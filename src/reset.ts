import * as vscode from "vscode";
import { EXTENSION_LABEL } from "./extension-branding.js";
import { clearToken } from "./auth.js";
import { clearSyncState } from "./diagnostics.js";
import { clearLastRemoteExtensions } from "./extensions.js";
import { updateStatusBar } from "./statusbar.js";
import { notifySidebarSettingsResetRefresh, refreshSidebar } from "./sidebar/index.js";
import { removeSyncClone } from "./sync-clone.js";
import {
  getSyncFileJournal,
  lastRollbackWasPartial,
  requestSyncCancel,
  rollbackSyncFileJournal,
  waitForSyncAbortIdle,
} from "./sync-abort.js";
import { getLogger } from "./diagnostics.js";
import { releaseSyncLockIfGeneration, resetSyncLock } from "./sync-lock.js";
import { RESET_CONFIG_KEYS } from "./reset-config-keys.js";

export async function executeReset(context: vscode.ExtensionContext): Promise<void> {
  const confirmation = await vscode.window.showWarningMessage(
    `Are you sure you want to reset ${EXTENSION_LABEL}? This will remove your GitHub token, sync state, local git clone, and reset extension settings to their defaults.`,
    { modal: true },
    "Reset"
  );

  if (confirmation !== "Reset") {
    return;
  }

  requestSyncCancel();
  const generation = resetSyncLock();

  try {
    const idle = await waitForSyncAbortIdle();
    if (!idle) {
      vscode.window.showErrorMessage(
        `${EXTENSION_LABEL}: a sync operation is still finishing; reset aborted. Try again in a moment.`
      );
      return;
    }
    // An armed journal means a cancelled sync may still own files it
    // wrote: roll it back before clearing state/clone under it. The
    // rollback never throws, so partiality is checked via its flag: a
    // partial rollback aborts the reset (clearing state over a
    // half-rolled-back pull would strand files with no baseline).
    if (getSyncFileJournal()) {
      try {
        await rollbackSyncFileJournal(context);
      } catch (err) {
        getLogger().appendLine(
          `[${new Date().toISOString()}] Reset: pre-reset journal rollback failed: ${err instanceof Error ? err.message : String(err)}`
        );
        vscode.window.showErrorMessage(
          `${EXTENSION_LABEL}: a cancelled sync could not be rolled back, so reset was aborted. Try again, or run Reset to remote from the sidebar.`
        );
        return;
      }
      if (lastRollbackWasPartial()) {
        getLogger().appendLine(
          `[${new Date().toISOString()}] Reset: pre-reset journal rollback was partial; aborting reset`
        );
        vscode.window.showErrorMessage(
          `${EXTENSION_LABEL}: a cancelled sync was only partially rolled back, so reset was aborted. Check the output log, then try again.`
        );
        return;
      }
    }
    await clearToken(context);
    await clearSyncState(context);
    await clearLastRemoteExtensions(context);
    await removeSyncClone(context);

    for (const section of ["cursorSync", "ideSync"] as const) {
      const config = vscode.workspace.getConfiguration(section);
      for (const key of RESET_CONFIG_KEYS) {
        await config.update(key, undefined, vscode.ConfigurationTarget.Global);
      }
    }

    await vscode.commands.executeCommand("setContext", "cursorSync.configured", false);
    await vscode.commands.executeCommand("setContext", "ideSync.configured", false);
    await vscode.commands.executeCommand("setContext", "cursorSync.firstSyncComplete", false);
    await vscode.commands.executeCommand("setContext", "ideSync.firstSyncComplete", false);
    updateStatusBar("unconfigured");
    refreshSidebar();
    notifySidebarSettingsResetRefresh();

    vscode.window.showInformationMessage(`${EXTENSION_LABEL} has been fully reset.`);
  } finally {
    releaseSyncLockIfGeneration(generation);
  }
}
