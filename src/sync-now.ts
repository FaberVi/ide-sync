import * as vscode from "vscode";
import { executePush, stageDeletionsAndRebase } from "./push.js";
import { executePull } from "./pull.js";
import {
  clearStagedAbortMarker,
  divergedMessage,
  persistStagedAbortMarker,
  pushClone,
  replayStagedAbortMarkerIfNeeded,
} from "./sync-clone.js";
import { gitResetHard } from "./git-cli.js";
import { determineSyncAction } from "./scheduler.js";
import { getLogger } from "./diagnostics.js";
import { notifySyncQuiet } from "./sync-notify.js";
import {
  promptAndInstallMissingExtensions,
  readLastRemoteExtensions,
} from "./extensions.js";
import {
  buildSyncDebugFailure,
  showSyncFailureWithDebug,
} from "./sync-debug.js";
import { createSidebarSyncProgress } from "./sync-progress-events.js";
import { getToken } from "./auth.js";
import {
  beginSyncAbort,
  endSyncAbort,
  getSyncAbortSignal,
  isAbortError,
} from "./sync-abort.js";
import { leaveSyncLock } from "./sync-lock.js";
import { acquireSyncOperationLock } from "./sync-lock-acquire.js";

type StagedDeletionsLike = {
  clonePath: string;
  preSha: string;
  branch: string;
};

/** Compensating clone reset; returns false (logged) instead of throwing. */
async function resetStagedClone(
  staged: StagedDeletionsLike,
  contextLabel: string
): Promise<boolean> {
  try {
    await gitResetHard(staged.clonePath, staged.preSha);
    return true;
  } catch (err) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Sync Now: clone reset ${contextLabel} failed for ${staged.clonePath}: ${err instanceof Error ? err.message : String(err)}`
    );
    return false;
  }
}

export async function executeSyncNow(
  context: vscode.ExtensionContext
): Promise<void> {
  const logger = getLogger();
  logger.appendLine(`[${new Date().toISOString()}] Sync Now triggered`);

  let lockHold = await acquireSyncOperationLock(context, { forceRecover: true });
  if (lockHold === "busy") {
    vscode.window.showWarningMessage("A sync operation is already in progress.");
    const { executeRefreshSyncStatus } = await import("./refresh-sync-status.js");
    await executeRefreshSyncStatus(context);
    return;
  }

  const { confirmUnsyncedBulkProceed } = await import("./unsynced-bulk.js");
  if (!(await confirmUnsyncedBulkProceed("syncNow"))) {
    leaveSyncLock(lockHold);
    return;
  }

  const progress = createSidebarSyncProgress("syncNow");
  beginSyncAbort();
  try {
    // Replay a staged-deletion clone reset skipped by a previous abort
    // (shared with prepareRepoSync so manual/scheduled pushes can never
    // publish the phantom commit either). A failed replay stops the run.
    const replay = await replayStagedAbortMarkerIfNeeded(context);
    if (replay === "stop") {
      void showSyncFailureWithDebug(
        context,
        buildSyncDebugFailure(
          "syncNow",
          "manual",
          "Staged deletion recovery required: a previous Sync Now left a staged deletion commit in the clone that could not be verified or reset. Inspect the clone manually, then retry.",
          {}
        ),
        { title: "Sync failed: staged deletion recovery required" }
      );
      progress.complete(false);
      return;
    }
    progress.report({ message: "Checking repository branch…" });
    const { migrateMainBranchIfNeeded } = await import("./migrate-host-branch.js");
    const migration = await migrateMainBranchIfNeeded(context);
    if (migration.status === "cancelled" || migration.status === "failed") {
      progress.complete(false);
      return;
    }

    // First sync on this machine against a non-empty online backup: let
    // the user choose between mirroring the remote (Reset) and syncing
    // only the differences. An empty/unreachable remote never offers
    // Reset (it would only delete this machine's files), and machines
    // with a completed sync never see the choice.
    const { resolveFirstSyncPathForContext } = await import(
      "./first-sync-choice.js"
    );
    const firstSyncPath = await resolveFirstSyncPathForContext(context);
    if (firstSyncPath === "cancelled") {
      progress.complete(false);
      return;
    }
    if (firstSyncPath === "reset") {
      progress.report({ message: "Resetting to remote…" });
      progress.complete(
        await executePull(context, {
          trigger: "syncNow",
          skipLock: true,
          resetToRemote: true,
        })
      );
      return;
    }

    progress.report({ message: "Determining sync action…" });
    const result = await determineSyncAction(context);
    switch (result.action) {
      case "none":
        progress.report({ message: "Checking extensions…" });
        await promptAndInstallMissingExtensions(
          readLastRemoteExtensions(context),
          logger
        );
        notifySyncQuiet("Already in sync, nothing to do.");
        progress.complete(true);
        break;
      case "pull": {
        const staged = await stageDeletionsAndRebase(context, progress);
        progress.report({ message: "Pulling…" });
        const pulled = await executePull(context, {
          trigger: "syncNow",
          skipLock: true,
          ...(staged.status === "staged"
            ? { extraPendingDeletions: staged.removedKeys }
            : {}),
        });
        if (!pulled) {
          if (staged.status === "staged") {
            if (getSyncAbortSignal()?.aborted) {
              logger.appendLine(
                `[${new Date().toISOString()}] Sync Now aborted; staged deletion commit left ahead in ${staged.clonePath} for the next sync`
              );
              await persistStagedAbortMarker(context, staged);
            } else if (!(await resetStagedClone(staged, "after failed pull"))) {
              // Transient reset failure (e.g. index lock): record the
              // marker so the next Sync Now replays the reset instead of
              // syncing over the phantom deletion commit.
              await persistStagedAbortMarker(context, staged);
            }
          }
          progress.complete(false);
          break;
        }
        if (staged.status === "staged") {
          progress.report({ message: "Pushing local deletions…" });
          try {
            const freshToken = await getToken(context).catch(() => undefined);
            await pushClone({
              clonePath: staged.clonePath,
              branch: staged.branch,
              pat: freshToken ?? staged.token,
              setUpstream: false,
            });
            await clearStagedAbortMarker(context, staged);
          } catch (err) {
            // The pull already aligned local files with the remote; leaving
            // the staged deletion commit in the clone would make the next
            // sync see a phantom "ahead" clone. Reset to the pre-stage SHA
            // (deletions stay pending locally via sync state) and surface
            // the push failure through the outer handler.
            if (getSyncAbortSignal()?.aborted) {
              logger.appendLine(
                `[${new Date().toISOString()}] Sync Now aborted; staged deletion commit left ahead in ${staged.clonePath} for the next sync`
              );
              await persistStagedAbortMarker(context, staged);
            } else if (
              !(await resetStagedClone(staged, "after failed deletion push"))
            ) {
              await persistStagedAbortMarker(context, staged);
            }
            throw err;
          }
        }
        const followUp = await determineSyncAction(context);
        if (followUp.action === "push") {
          progress.report({ message: "Pushing…" });
          progress.complete(
            await executePush(context, { skipLock: true, trigger: "syncNow" })
          );
          break;
        }
        if (followUp.action === "error") {
          const displayReason =
            followUp.reason === "diverged" ? divergedMessage() : followUp.reason;
          const errorMessage = `Sync failed: ${displayReason}`;
          void showSyncFailureWithDebug(
            context,
            buildSyncDebugFailure("syncNow", "manual", displayReason, {
              category: followUp.reason,
            }),
            { title: errorMessage }
          );
          progress.complete(false);
          break;
        }
        progress.complete(true);
        break;
      }
      case "push":
        progress.report({ message: "Pushing…" });
        progress.complete(await executePush(context, { skipLock: true, trigger: "syncNow" }));
        break;
      case "error": {
        const displayReason =
          result.reason === "diverged" ? divergedMessage() : result.reason;
        const errorMessage = `Sync failed: ${displayReason}`;
        void showSyncFailureWithDebug(
          context,
          buildSyncDebugFailure("syncNow", "manual", displayReason, {
            category: result.reason,
          }),
          { title: errorMessage }
        );
        progress.complete(false);
        break;
      }
      default:
        progress.complete(false);
        break;
    }
  } catch (err) {
    const errMessage = err instanceof Error ? err.message : String(err);
    logger.appendLine(
      `[${new Date().toISOString()}] Sync Now failed: ${errMessage}`
    );
    if (!isAbortError(err) && !getSyncAbortSignal()?.aborted) {
      const errorMessage = `Sync failed: ${errMessage}`;
      void showSyncFailureWithDebug(
        context,
        buildSyncDebugFailure("syncNow", "manual", errMessage),
        { title: errorMessage }
      );
    }
    progress.complete(false);
  } finally {
    endSyncAbort();
    leaveSyncLock(lockHold);
  }
}
