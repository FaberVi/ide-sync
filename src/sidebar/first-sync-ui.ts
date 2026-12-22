import * as vscode from "vscode";
import { loadSyncState } from "../diagnostics.js";
import { localSyncFolderPresent } from "../sync-clone.js";
import type { SyncState } from "../types.js";

/** A successful Push/Pull recorded on this machine. */
export function firstSyncSucceeded(state: SyncState | undefined): boolean {
  return state?.completedFileSync === true || Boolean(state?.lastSyncTimestamp);
}

/**
 * Virgin / unfinished first sync: hide Push, Pull, Reset, and folder
 * shortcuts until the local sync folder exists and a sync has succeeded.
 */
export async function isFirstSyncUiPending(
  context: vscode.ExtensionContext
): Promise<boolean> {
  const [folderPresent, syncState] = await Promise.all([
    localSyncFolderPresent(context),
    loadSyncState(context),
  ]);
  return !folderPresent || !firstSyncSucceeded(syncState);
}

export async function refreshFirstSyncUiContext(
  context: vscode.ExtensionContext
): Promise<boolean> {
  const pending = await isFirstSyncUiPending(context);
  const complete = !pending;
  await vscode.commands.executeCommand(
    "setContext",
    "cursorSync.firstSyncComplete",
    complete
  );
  await vscode.commands.executeCommand(
    "setContext",
    "ideSync.firstSyncComplete",
    complete
  );
  return pending;
}
