import * as vscode from "vscode";
import {
  getToken,
  requireToken,
  validateStoredTokenDetailed,
} from "./auth.js";
import { GitHubRepoClient, githubCommitIdentity } from "./github-repo.js";
import { ensureRepoExistsInteractive } from "./remote/ensure-repo.js";
import { parseOwnerRepo, readDestinationSettings } from "./remote/destination.js";
import {
  clearPendingCloneReset,
  clearStagedAbortMarker,
  divergedMessage,
  ensureSyncClone,
  originAheadMessage,
  relationToOrigin,
  removeSyncClone,
  replayStagedAbortMarkerIfNeeded,
  type EnsuredClone,
  type GitRelation,
} from "./sync-clone.js";
import {
  buildSyncDebugFailure,
  showSyncFailureWithDebug,
} from "./sync-debug.js";
import { addSyncHistoryEntry, getLogger } from "./diagnostics.js";
import { getSyncAbortSignal } from "./sync-abort.js";
import { sendEvent } from "./analytics.js";
import type { SyncProgressReport } from "./sync-progress-events.js";

export type SyncOpTrigger = "manual" | "scheduled" | "syncNow";

export type PreparedRepoSync = {
  token: string;
  clone: EnsuredClone;
  relation: GitRelation;
  userName: string;
  userEmail: string;
};

/** One abort policy for every helper: record the run as cancelled (never
 * as a failure) so cancelled runs are visible but distinguishable. */
async function recordAbortedHistory(
  context: vscode.ExtensionContext,
  direction: "push" | "pull",
  trigger: SyncOpTrigger,
  message: string
): Promise<void> {
  // A cancelled run is not a recorded failure: the same failure
  // recurring after an abort must not stay deduped forever.
  resetScheduledFailureDedupe();
  try {
    await addSyncHistoryEntry(context, {
      timestamp: new Date().toISOString(),
      direction,
      trigger,
      fileCount: 0,
      success: false,
      error: message,
      outcome: "cancelled",
    });
  } catch (err) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Aborted-run history write failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Shared failure recording for every sync exit path (failSync, failAuth
 * non-abort branch, and the executePush/executePull catch blocks):
 * history + telemetry record the run; the failure toast shows only
 * for non-scheduled triggers (a permanent scheduled failure would
 * otherwise error-dialog every tick forever). Exactly one log line
 * per recorded failure. Consecutive IDENTICAL scheduled failures
 * dedupe (a permanent failure ticking every interval must not flood
 * history/telemetry with copies); the dedupe key resets on any
 * non-scheduled failure, on abort, and on a successful run
 * ({@link resetScheduledFailureDedupe} callers), so a failure that
 * recurs after a recovery is recorded again. Recording itself never
 * throws: a history-write failure must not mask the original error
 * or escape a catch block that already rolled back. Callers handle
 * the abort case themselves (recordAbortedHistory) before here.
 */
let lastScheduledFailureKey: string | undefined;

/** Clear the scheduled-failure dedupe (call after a successful or cancelled run). */
export function resetScheduledFailureDedupe(): void {
  lastScheduledFailureKey = undefined;
}

/**
 * Dedupes scheduler-level scheduled conditions (pull-required,
 * persistent tick errors) against the same consecutive-identical
 * discipline as {@link recordSyncFailure}. Returns true when the key
 * is new (the caller should record/log it this tick).
 */
export function noteScheduledFailureKey(key: string): boolean {
  if (key === lastScheduledFailureKey) {
    return false;
  }
  lastScheduledFailureKey = key;
  return true;
}

export async function recordSyncFailure(
  context: vscode.ExtensionContext,
  direction: "push" | "pull",
  trigger: SyncOpTrigger,
  message: string,
  category = "UNKNOWN",
  options?: { suppressToast?: boolean }
): Promise<false> {
  if (trigger === "scheduled") {
    const key = `${direction}\n${category}\n${message}`;
    if (!noteScheduledFailureKey(key)) {
      return false;
    }
  } else {
    lastScheduledFailureKey = undefined;
    if (!options?.suppressToast) {
      void showSyncFailureWithDebug(
        context,
        buildSyncDebugFailure(
          direction,
          trigger === "syncNow" ? "manual" : trigger,
          message,
          { direction, category }
        ),
        { title: `${direction === "push" ? "Push" : "Pull"} failed: ${message}` }
      );
    }
  }
  getLogger().appendLine(
    `[${new Date().toISOString()}] ${direction} failed: ${message}`
  );
  try {
    await addSyncHistoryEntry(context, {
      timestamp: new Date().toISOString(),
      direction,
      trigger,
      fileCount: 0,
      success: false,
      error: message,
    });
    sendEvent(context, "sync_failed", { direction, reason: category, trigger });
  } catch (err) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Failure recording failed for ${direction} (${message}): ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return false;
}

export async function failAuth(
  context: vscode.ExtensionContext,
  direction: "push" | "pull",
  trigger: SyncOpTrigger,
  message: string
): Promise<false> {
  if (getSyncAbortSignal()?.aborted) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] ${direction} aborted during auth (${message})`
    );
    await recordAbortedHistory(context, direction, trigger, message);
    return false;
  }
  return recordSyncFailure(context, direction, trigger, message, "AUTH_FAILED");
}

export async function failSync(
  context: vscode.ExtensionContext,
  direction: "push" | "pull",
  trigger: SyncOpTrigger,
  message: string,
  category = "UNKNOWN"
): Promise<false> {
  if (getSyncAbortSignal()?.aborted) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] ${direction} aborted (${message})`
    );
    // Still record the run in history: an abort racing a real error must
    // not make the run invisible. No toast (the user cancelled).
    await recordAbortedHistory(context, direction, trigger, message);
    return false;
  }
  return recordSyncFailure(context, direction, trigger, message, category);
}

export async function prepareRepoSync(
  context: vscode.ExtensionContext,
  direction: "push" | "pull",
  trigger: SyncOpTrigger,
  progress: vscode.Progress<SyncProgressReport>,
  options?: { quietAuthFailure?: boolean; freshClone?: boolean }
): Promise<PreparedRepoSync | undefined> {
  const authFailedMessage = "GitHub token not configured. Configure your token to sync.";
  const tokenRejectedMessage = "GitHub token was rejected by GitHub. Reconfigure your token to sync.";

  progress.report({ message: "Checking GitHub token…" });
  const storedToken = await getToken(context);
  let quietValidated = false;
  // The exact token string proven by validation, threaded to the end so
  // requireToken never re-validates (or re-prompts) a second time.
  let validatedToken: string | undefined;
  const quietAcceptable = (outcome: string): boolean =>
    outcome === "valid" || outcome === "forbidden" || outcome === "repo-missing";
  if (options?.quietAuthFailure) {
    // Internal stage probe: never prompt, never record history/telemetry,
    // and NEVER delete the secret — a repo-scoped rejection here (repo
    // transferred, wrong destination configured) must not destroy a
    // credential the interactive prepare may still need.
    const probe = storedToken
      ? await validateStoredTokenDetailed(context, {
          prompt: false,
          cleanupOnReject: false,
        })
      : undefined;
    if (!storedToken || !probe || !quietAcceptable(probe.outcome)) {
      getLogger().appendLine(
        `[${new Date().toISOString()}] ${direction} staging skipped: stored token missing or rejected (quiet)`
      );
      return undefined;
    }
    quietValidated = true;
  }
  if (!storedToken) {
    validatedToken = await requireToken(context);
    if (!validatedToken) {
      await failAuth(context, direction, trigger, authFailedMessage);
      return undefined;
    }
  } else if (!quietValidated) {
    const detailed = await validateStoredTokenDetailed(context);
    if (detailed.outcome === "cancelled") {
      // User cancelled the reconfigure flow (or aborted mid-validation):
      // not a rejection — no AUTH_FAILED history, no toast.
      getLogger().appendLine(
        `[${new Date().toISOString()}] ${direction} aborted during token validation`
      );
      return undefined;
    }
    if (detailed.outcome === "rejected") {
      // The rejection dialog already offered reconfigure. Do not continue
      // with the rejected token and raise a second 401 toast — but do record
      // the failure (through the shared recorder: scheduled ticks dedupe
      // instead of flooding history every interval, and an abort racing
      // the rejection still lands as a cancelled run).
      if (getSyncAbortSignal()?.aborted) {
        await recordAbortedHistory(context, direction, trigger, tokenRejectedMessage);
      } else {
        await recordSyncFailure(
          context,
          direction,
          trigger,
          tokenRejectedMessage,
          "AUTH_FAILED",
          { suppressToast: true }
        );
      }
      return undefined;
    }
    // valid / forbidden / repo-missing: proceed with the exact token the
    // detailed validation approved; later steps surface precise failures.
    validatedToken = detailed.token;
  }

  if (quietValidated) {
    // Loop until the re-read token is the exact token validation approved:
    // a rotation during the validation await must be revalidated itself,
    // never used stale.
    let expectedToken = storedToken;
    validatedToken = undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await getToken(context);
      if (!current) {
        getLogger().appendLine(
          `[${new Date().toISOString()}] ${direction} staging skipped: stored token disappeared after quiet validation`
        );
        return undefined;
      }
      if (current === expectedToken) {
        validatedToken = current;
        break;
      }
      expectedToken = current;
      const rotated = await validateStoredTokenDetailed(context, {
        prompt: false,
        cleanupOnReject: false,
      });
      if (!quietAcceptable(rotated.outcome)) {
        getLogger().appendLine(
          `[${new Date().toISOString()}] ${direction} staging skipped: rotated token failed quiet validation`
        );
        return undefined;
      }
    }
    if (!validatedToken) {
      getLogger().appendLine(
        `[${new Date().toISOString()}] ${direction} staging skipped: token kept rotating during quiet validation`
      );
      return undefined;
    }
  }
  const token = validatedToken ?? (await requireToken(context));
  if (!token) {
    await failAuth(context, direction, trigger, authFailedMessage);
    return undefined;
  }

  const failPrepare = async (
    message: string,
    category: string
  ): Promise<undefined> => {
    if (getSyncAbortSignal()?.aborted) {
      getLogger().appendLine(
        `[${new Date().toISOString()}] ${direction} aborted during prepare (${message})`
      );
      await recordAbortedHistory(context, direction, trigger, message);
      return undefined;
    }
    if (options?.quietAuthFailure) {
      getLogger().appendLine(
        `[${new Date().toISOString()}] ${direction} staging skipped: ${message} (quiet)`
      );
      return undefined;
    }
    await failSync(context, direction, trigger, message, category);
    return undefined;
  };

  const dest = readDestinationSettings();
  const parsed = parseOwnerRepo(dest.repo);
  if (!parsed) {
    return failPrepare(
      "Repository is not configured (cursorSync.destination.repo as owner/name).",
      "not_configured"
    );
  }

  const client = new GitHubRepoClient(token, parsed.owner, parsed.repo);
  if (trigger === "manual" && !options?.quietAuthFailure) {
    progress.report({ message: "Verifying repository…" });
    const ensured = await ensureRepoExistsInteractive(client);
    if (!ensured.ok) {
      return failPrepare(ensured.error.message, ensured.error.category);
    }
  }

  progress.report({ message: "Resolving GitHub user…" });
  const loginResult = await client.getAuthenticatedLogin();
  if (!loginResult.ok) {
    return failPrepare(
      `Could not read GitHub user for commit identity: ${loginResult.error.message}`,
      loginResult.error.category
    );
  }
  const identity = githubCommitIdentity(loginResult.data);

  // A staged-deletion commit left ahead by an aborted Sync Now must be
  // replayed/reset before ANY trigger (manual or scheduled push included)
  // can publish it. Quiet staging probes also stop here (log-only path).
  // Reset to remote discards the local clone, so recovery against that
  // clone is skipped and the marker is cleared with the wipe.
  if (options?.freshClone) {
    await clearStagedAbortMarker(context);
    await clearPendingCloneReset(context);
    progress.report({ message: "Removing local git clone…" });
    getLogger().appendLine(
      `[${new Date().toISOString()}] Reset to remote: removing local git clone before recloning`
    );
    await removeSyncClone(context);
  } else {
    const replay = await replayStagedAbortMarkerIfNeeded(context);
    if (replay === "stop") {
      return failPrepare(
        "Staged deletion recovery required: a previous Sync Now left a staged deletion commit in the clone that could not be verified or reset. Run Sync Now to replay the recovery, or inspect the clone manually.",
        "UNKNOWN"
      );
    }
  }

  progress.report({ message: "Updating local git clone…" });
  let clone: Awaited<ReturnType<typeof ensureSyncClone>>;
  let relation: GitRelation;
  try {
    clone = await ensureSyncClone(context, token, {
      // A Push after a manual remote-branch deletion recreates the
      // empty placeholder branch; Pull/probe paths never write to the
      // remote and instead report the clone as empty.
      createMissingBranch: direction === "push",
    });
    relation = clone.empty
      ? "empty"
      : await relationToOrigin(clone.clonePath, clone.identity.branch);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return failPrepare(
      `Could not update local git clone: ${message}`,
      /401|403|auth/i.test(message)
        ? "AUTH_FAILED"
        : /ENOENT|EPERM|EBUSY|EACCES|ENOSPC|ENOTDIR|EISDIR/i.test(message)
          ? "FILE_SYSTEM_ERROR"
          : "NETWORK_ERROR"
    );
  }

  return {
    token,
    clone,
    relation,
    userName: identity.name,
    userEmail: identity.email,
  };
}

export function blockOnRelation(
  relation: GitRelation,
  mode: "push" | "pull"
): string | undefined {
  if (relation === "diverged") {
    return divergedMessage();
  }
  if (mode === "push" && relation === "behind") {
    return originAheadMessage();
  }
  return undefined;
}
