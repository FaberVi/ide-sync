import * as vscode from "vscode";
import { executePush, isPushLocked } from "./push.js";
import { executePull, isPullLocked } from "./pull.js";
import { requireToken } from "./auth.js";
import { getLogger, addSyncHistoryEntry } from "./diagnostics.js";
import { notifySyncQuiet } from "./sync-notify.js";
import { sendEvent } from "./analytics.js";
import { getSyncConfiguration } from "./ide-config.js";
import { resolveScheduleInterval } from "./schedule-interval.js";
import { isRepoDestinationConfigured } from "./remote/destination.js";
import {
  noteScheduledFailureKey,
  resetScheduledFailureDedupe,
} from "./sync-prepare.js";
import { loadSyncState } from "./diagnostics.js";
import {
  ensureSyncClone,
  hasNestedSyncFiles,
  relationToOrigin,
} from "./sync-clone.js";
import { computeCursorDiffers, recordLocalDiffers } from "./cursor-differs.js";
import { decideSyncAction, type SyncAction } from "./sync-action.js";
import { GitNotFoundError } from "./git-cli.js";
import { isSyncLockStale, leaveSyncLock } from "./sync-lock.js";
import { acquireSyncOperationLock } from "./sync-lock-acquire.js";
import { beginSyncAbort, endSyncAbort } from "./sync-abort.js";

const MAX_JITTER_MS = 60_000;

let timer: ReturnType<typeof setInterval> | undefined;
let jitterTimeout: ReturnType<typeof setTimeout> | undefined;

export type { SyncAction } from "./sync-action.js";

export function startScheduler(context: vscode.ExtensionContext): void {
  const config = getSyncConfiguration();
  const resolved = resolveScheduleInterval(config);

  if (!resolved.enabled) {
    return;
  }

  const jitter = Math.floor(Math.random() * MAX_JITTER_MS);

  const logger = getLogger();
  logger.appendLine(
    `[${new Date().toISOString()}] Scheduler starting: interval=${resolved.displayValue}${resolved.unit === "seconds" ? "s" : "min"} (${resolved.intervalSeconds}s), jitter=${jitter}ms`
  );

  jitterTimeout = setTimeout(() => {
    scheduledTick(context);
    timer = setInterval(() => scheduledTick(context), resolved.intervalMs);
  }, jitter);
}

export function stopScheduler(): void {
  if (jitterTimeout) {
    clearTimeout(jitterTimeout);
    jitterTimeout = undefined;
  }
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
}

export async function determineSyncAction(
  context: vscode.ExtensionContext
): Promise<SyncAction> {
  const syncState = await loadSyncState(context);
  if (!isRepoDestinationConfigured()) {
    return { action: "error", reason: "not_configured" };
  }

  const token = await requireToken(context, { prompt: false });
  if (!token) {
    return { action: "error", reason: "no_token" };
  }

  try {
    const clone = await ensureSyncClone(context, token);
    const { blockReasonForClone } = await import("./manifest-host.js");
    const hostBlock = await blockReasonForClone(
      clone.clonePath,
      clone.identity.basePath
    );
    if (hostBlock) {
      return { action: "error", reason: hostBlock };
    }
    const relation = clone.empty
      ? "empty"
      : await relationToOrigin(clone.clonePath, clone.identity.branch);
    const cursorDiffers = await computeCursorDiffers(
      context,
      clone.clonePath,
      clone.identity.basePath
    );
    recordLocalDiffers(cursorDiffers);
    const { recordRemoteRelation } = await import("./remote-ahead.js");
    recordRemoteRelation({ relation });

    const nested = await hasNestedSyncFiles(clone.clonePath, clone.identity.basePath);
    return decideSyncAction({
      relation,
      cursorDiffers,
      completedFileSync: syncState?.completedFileSync === true,
      hasNestedRemoteFiles: nested,
    });
  } catch (err) {
    if (err instanceof GitNotFoundError) {
      return { action: "error", reason: err.message };
    }
    return {
      action: "error",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export const scheduledSyncActionResolver = {
  determineSyncAction,
};

let tickInFlight = false;
let lastScheduledErrorReason: string | undefined;

/**
 * One tick at a time in-process, regardless of lock staleness: stale-lock
 * recovery exists for crashed holders in OTHER scopes, never for a live
 * tick still running against the same clone/journal.
 */
export async function scheduledTick(
  context: vscode.ExtensionContext
): Promise<void> {
  if (tickInFlight) {
    try {
      getLogger().appendLine(
        `[${new Date().toISOString()}] Scheduled sync skipped: previous tick still running`
      );
    } catch {
      // Logging must not escape.
    }
    return;
  }
  tickInFlight = true;
  try {
    await scheduledTickInner(context);
  } catch (err) {
    const errMessage = err instanceof Error ? err.message : String(err);
    try {
      getLogger().appendLine(
        `[${new Date().toISOString()}] Scheduled sync failed during setup: ${errMessage}`
      );
    } catch {
      // Logging must not escape.
    }
    try {
      sendEvent(context, "scheduled_sync_failed", { reason: "exception" });
    } catch {
      // Telemetry must not escape either.
    }
  } finally {
    tickInFlight = false;
  }
}

async function scheduledTickInner(
  context: vscode.ExtensionContext
): Promise<void> {
  const logger = getLogger();
  const config = getSyncConfiguration();
  const resolved = resolveScheduleInterval(config);

  if (!resolved.enabled) {
    logger.appendLine(
      `[${new Date().toISOString()}] Scheduled sync skipped: schedule.enabled is false`
    );
    sendEvent(context, "scheduled_sync_skipped", { reason: "disabled" });
    stopScheduler();
    return;
  }

  if ((isPushLocked() || isPullLocked()) && !isSyncLockStale()) {
    logger.appendLine(
      `[${new Date().toISOString()}] Scheduled sync skipped: operation in progress`
    );
    sendEvent(context, "scheduled_sync_skipped", { reason: "in_progress" });
    return;
  }

  const { getPendingConflictCount } = await import("./conflict-panel.js");
  if (getPendingConflictCount() > 0) {
    logger.appendLine(
      `[${new Date().toISOString()}] Scheduled sync skipped: conflict panel pending`
    );
    sendEvent(context, "scheduled_sync_skipped", { reason: "conflicts_pending" });
    return;
  }

  const lockHold = await acquireSyncOperationLock(context);
  if (lockHold === "busy") {
    logger.appendLine(
      `[${new Date().toISOString()}] Scheduled sync skipped: operation in progress`
    );
    sendEvent(context, "scheduled_sync_skipped", { reason: "in_progress" });
    return;
  }

  logger.appendLine(`[${new Date().toISOString()}] Scheduled sync triggered`);

  beginSyncAbort();
  try {
    // Branch migration precedes the action decision: the pull/push/none
    // outcome is only meaningful once this host is on its own branch.
    // Non-interactive — adoption of a missing host branch completes on its
    // own, while moving main waits for an interactive sync.
    const { migrateMainBranchIfNeeded } = await import("./migrate-host-branch.js");
    const migration = await migrateMainBranchIfNeeded(context, { interactive: false });
    if (migration.status === "failed") {
      if (lastScheduledErrorReason !== migration.message) {
        lastScheduledErrorReason = migration.message ?? "migration_failed";
        logger.appendLine(
          `[${new Date().toISOString()}] Scheduled sync skipped: branch migration failed: ${migration.message ?? "unknown"}`
        );
        sendEvent(context, "scheduled_sync_skipped", { reason: "migration_failed" });
      }
      return;
    }

    const result = await scheduledSyncActionResolver.determineSyncAction(context);

    switch (result.action) {
      case "none":
        // A clean tick ends any deduped failure streak: a later
        // recurrence of the same failure must record again.
        resetScheduledFailureDedupe();
        logger.appendLine(
          `[${new Date().toISOString()}] Scheduled sync: already in sync, skipping`
        );
        sendEvent(context, "scheduled_sync_skipped", { reason: "already_in_sync" });
        break;

      case "pull": {
        const message =
          "Remote updates available. Use Sync Now to download them without deleting local-only files, or Pull to fully mirror the remote.";
        logger.appendLine(`[${new Date().toISOString()}] Scheduled sync skipped: ${message}`);
        sendEvent(context, "scheduled_sync_skipped", { reason: "pull_required" });
        // Same consecutive-identical dedupe as push/pull failures:
        // origin-ahead ticking every interval must not flood history.
        if (noteScheduledFailureKey("pull\npull_required\npull required")) {
          await addSyncHistoryEntry(context, {
            timestamp: new Date().toISOString(),
            direction: "pull",
            trigger: "scheduled",
            fileCount: 0,
            success: false,
            error: "pull required",
          });
        }
        notifySyncQuiet(message);
        break;
      }

      case "push": {
        logger.appendLine(
          `[${new Date().toISOString()}] Scheduled sync: local changes detected, pushing`
        );
        await executePush(context, {
          trigger: "scheduled",
          skipLock: true,
          quietAuthFailure: true,
        });
        break;
      }

      case "error": {
        if (result.reason === "not_configured") {
          logger.appendLine(
            `[${new Date().toISOString()}] Scheduled sync skipped: repository not configured`
          );
          sendEvent(context, "scheduled_sync_skipped", { reason: "not_configured" });
          break;
        }
        // Persistent conditions re-log once per distinct reason: an
        // unattended tick must never toast interactive actions every
        // interval (30s minimum) forever.
        if (lastScheduledErrorReason !== result.reason) {
          lastScheduledErrorReason = result.reason;
          logger.appendLine(
            `[${new Date().toISOString()}] Scheduled sync skipped: ${result.reason}`
          );
          sendEvent(context, "scheduled_sync_skipped", { reason: result.reason });
          // One history entry per distinct reason (pre-direction tick
          // failure; recorded under push as the tick's default op).
          try {
            await addSyncHistoryEntry(context, {
              timestamp: new Date().toISOString(),
              direction: "push",
              trigger: "scheduled",
              fileCount: 0,
              success: false,
              error: result.reason,
            });
          } catch (err) {
            logger.appendLine(
              `[${new Date().toISOString()}] Scheduled-sync error history write failed: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
        break;
      }
    }
  } catch (err) {
    const errMessage = err instanceof Error ? err.message : String(err);
    logger.appendLine(
      `[${new Date().toISOString()}] Scheduled sync failed: ${errMessage}`
    );
    sendEvent(context, "scheduled_sync_failed", { reason: "exception" });
    // Log-only: interactive debug/reconfigure offers from a background
    // tick would pile up unawaited toasts every interval.
  } finally {
    endSyncAbort();
    leaveSyncLock(lockHold);
    void import("./remote-ahead.js").then((mod) => mod.onSyncLockReleased(context));
  }
}
