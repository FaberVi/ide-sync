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
  void showSyncFailureWithDebug(
    context,
    buildSyncDebugFailure(direction, trigger === "syncNow" ? "manual" : trigger, message, {
      direction,
      category: "AUTH_FAILED",
    }),
    { title: message }
  );
  getLogger().appendLine(`[${new Date().toISOString()}] ${direction} failed: AUTH_FAILED`);
  await addSyncHistoryEntry(context, {
    timestamp: new Date().toISOString(),
    direction,
    trigger,
    fileCount: 0,
    success: false,
    error: message,
  });
  sendEvent(context, "sync_failed", { direction, reason: "AUTH_FAILED", trigger });
  return false;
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
  void showSyncFailureWithDebug(
    context,
    buildSyncDebugFailure(direction, trigger === "syncNow" ? "manual" : trigger, message, {
      direction,
      category,
    }),
    { title: `${direction === "push" ? "Push" : "Pull"} failed: ${message}` }
  );
  getLogger().appendLine(`[${new Date().toISOString()}] ${direction} failed: ${message}`);
  await addSyncHistoryEntry(context, {
    timestamp: new Date().toISOString(),
    direction,
    trigger,
    fileCount: 0,
    success: false,
    error: message,
  });
  sendEvent(context, "sync_failed", { direction, reason: category, trigger });
  return false;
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
      // the failure so history/telemetry do not show a silent no-op.
      getLogger().appendLine(
        `[${new Date().toISOString()}] ${direction} failed: AUTH_FAILED (stored token rejected)`
      );
      if (!getSyncAbortSignal()?.aborted) {
        await addSyncHistoryEntry(context, {
          timestamp: new Date().toISOString(),
          direction,
          trigger,
          fileCount: 0,
          success: false,
          error: tokenRejectedMessage,
        });
        sendEvent(context, "sync_failed", { direction, reason: "AUTH_FAILED", trigger });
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
    clone = await ensureSyncClone(context, token);
    relation = clone.empty
      ? "empty"
      : await relationToOrigin(clone.clonePath, clone.identity.branch);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return failPrepare(
      `Could not update local git clone: ${message}`,
      /401|403|auth/i.test(message) ? "AUTH_FAILED" : "NETWORK_ERROR"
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
