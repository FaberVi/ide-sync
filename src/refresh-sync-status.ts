import type * as vscode from "vscode";
import { loadSyncState } from "./diagnostics.js";
import { refreshSidebarAndWait } from "./sidebar/index.js";
import {
  probeRemoteAhead,
  syncStatusBarWithRemoteAheadCache,
} from "./remote-ahead.js";

/** Re-read local/remote sync indicators and refresh the sidebar UI (no push/pull). */
export async function executeRefreshSyncStatus(
  context: vscode.ExtensionContext
): Promise<void> {
  // Manual refresh also fast-forwards a behind clone's worktree (clean
  // trees only) so previews reflect the remote instead of the stale
  // checkout; machine files are never touched by a refresh.
  await probeRemoteAhead(context, {
    waitIfBusy: true,
    updateCloneOnBehind: true,
  });
  await refreshSidebarAndWait();
  const syncState = await loadSyncState(context);
  const lastSync = syncState
    ? new Date(syncState.lastSyncTimestamp)
    : undefined;
  syncStatusBarWithRemoteAheadCache(lastSync, { includeError: true });
}
