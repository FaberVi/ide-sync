import * as vscode from "vscode";
import { configureGithub, refreshConfiguredContext } from "./auth.js";
import { EXTENSION_LABEL } from "./extension-branding.js";
import { executePush } from "./push.js";
import { executePull, executeResetToRemote } from "./pull.js";
import { executeCancelSyncCommand } from "./sync-abort.js";
import {
  executeSaveChatLocal,
  executeLoadChatLocal,
  executeImportChatBundle,
  executeExportChatBundle,
  executeExportCurrentChatBundle,
  executeImportChatBundleActivate,
  executeVerifyChatImport,
} from "./chat-persistence.js";
import { executeValidateChatBackups } from "./chat-backup-validate.js";
import { executeSetChatEncryptionPassword } from "./chat-encryption-auth.js";
import { showStatus } from "./diagnostics.js";
import { executeReset } from "./reset.js";
import { startScheduler, stopScheduler } from "./scheduler.js";
import { getLogger, loadSyncState } from "./diagnostics.js";
import { migrateAndLogSkillArtifacts } from "./skill-artifacts-migrate.js";
import { restoreVacantSkillFoldersFromClone } from "./restore-vacant-skill-folders.js";
import { getSyncClonePath, readRepoIdentity } from "./sync-clone.js";
import { initializeSidebar, revealSidebar } from "./sidebar/index.js";
import { initializeStatusBar, updateStatusBar } from "./statusbar.js";
import { getOrCreateClientId } from "./analytics.js";
import {
  executeFinalizeStateReconciliation,
  executePrepareStateReconciliation,
  notifyPendingStateBundleIfAny,
} from "./state-reconciliation.js";
import { executePrepareSyncFromLandingZone } from "./sync-engine.js";
import { executeOpenCursorFolder } from "./open-cursor-folder.js";
import { executeOpenSyncClone } from "./open-sync-clone.js";
import {
  disposeActivationWatcher,
  registerActivationWatcher,
} from "./chat-import-activate-watcher.js";
import { flushPendingSidebarWriteback } from "./chat-import-sidebar-writeback.js";
import { activeHostKind } from "./host-profile.js";
import { executeSyncNow } from "./sync-now.js";
import { executeRefreshSyncStatus } from "./refresh-sync-status.js";
import { isLegacyGistConfigured } from "./remote/destination.js";
import { restorePendingCloneResetIfAny } from "./sync-clone.js";
import {
  startRemoteAheadWatch,
  stopRemoteAheadWatch,
  syncStatusBarWithRemoteAheadCache,
} from "./remote-ahead.js";
import { resetSyncLock } from "./sync-lock.js";
import { registerRemoteSyncKeyProvider } from "./sync-key-diff.js";

export { executeSyncNow } from "./sync-now.js";

let configListener: vscode.Disposable | undefined;

function chatsBlocked(): boolean {
  if (activeHostKind() === "cursor") {
    return false;
  }
  void vscode.window.showInformationMessage(
    "Chat sync is available in Cursor. This IDE does not read or write chat databases."
  );
  return true;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const logger = getLogger();

  resetSyncLock();
  context.subscriptions.push(registerRemoteSyncKeyProvider(context));

  initializeStatusBar(context);

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.refreshImportedTranscripts", () => {
      vscode.window.showInformationMessage(
        `Imported Transcripts moved to the Chats tab of the ${EXTENSION_LABEL} sidebar.`
      );
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.openImportedTranscript", () => {
      vscode.window.showInformationMessage(
        `Imported Transcripts moved to the Chats tab of the ${EXTENSION_LABEL} sidebar.`
      );
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.revealImportedTranscriptInExplorer", () => {
      vscode.window.showInformationMessage(
        `Imported Transcripts moved to the Chats tab of the ${EXTENSION_LABEL} sidebar.`
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.configureGithub", () =>
      configureGithub(context)
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.push", () => executePush(context))
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.pull", () => executePull(context))
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.resetToRemote", () =>
      executeResetToRemote(context)
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.openSyncClone", () =>
      executeOpenSyncClone(context)
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.cancelSync", () =>
      executeCancelSyncCommand()
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.showStatus", () => showStatus(context))
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.reset", () => executeReset(context))
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.openCursorFolder", () =>
      executeOpenCursorFolder({ pick: true })
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.saveChatLocal", () => {
      if (chatsBlocked()) {
        return;
      }
      return executeSaveChatLocal(context);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.loadChatLocal", () => {
      if (chatsBlocked()) {
        return;
      }
      return executeLoadChatLocal(context);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.importChatBundle", (bundlePath?: string) => {
      if (chatsBlocked()) {
        return;
      }
      return executeImportChatBundle(context, bundlePath);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.exportChatBundle", () => {
      if (chatsBlocked()) {
        return;
      }
      return executeExportChatBundle(context);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.exportCurrentChatBundle", (target) => {
      if (chatsBlocked()) {
        return;
      }
      return executeExportCurrentChatBundle(context, target);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.importChatBundleActivate", () => {
      if (chatsBlocked()) {
        return;
      }
      return executeImportChatBundleActivate(context);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.verifyChatImport", () => {
      if (chatsBlocked()) {
        return;
      }
      return executeVerifyChatImport(context);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.validateChatBackups", () => {
      if (chatsBlocked()) {
        return;
      }
      return executeValidateChatBackups(context);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.setChatEncryptionPassword", () => {
      if (chatsBlocked()) {
        return;
      }
      return executeSetChatEncryptionPassword(context);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.syncNow", () => executeSyncNow(context))
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.refreshSyncStatus", () =>
      executeRefreshSyncStatus(context)
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.prepareStateReconciliation", () => {
      if (chatsBlocked()) {
        return;
      }
      return executePrepareStateReconciliation(context);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.finalizeStateReconciliation", () => {
      if (chatsBlocked()) {
        return;
      }
      return executeFinalizeStateReconciliation(context);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.prepareSyncFromLandingZone", () => {
      if (chatsBlocked()) {
        return;
      }
      return executePrepareSyncFromLandingZone(context);
    })
  );

  const sidebarProvider = initializeSidebar(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("cursorSync.sidebar", sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.revealSidebar", () => {
      revealSidebar();
    })
  );

  await updateConfiguredContext(context);
  await restorePendingCloneResetIfAny(context);
  const host = activeHostKind();
  if (host !== "unsupported") {
    startRemoteAheadWatch(context);
    startScheduler(context);
  }
  getOrCreateClientId(context);

  configListener = vscode.workspace.onDidChangeConfiguration((e) => {
    if (
      e.affectsConfiguration("cursorSync.schedule") ||
      e.affectsConfiguration("ideSync.schedule")
    ) {
      stopScheduler();
      if (activeHostKind() !== "unsupported") {
        startScheduler(context);
      }
    }
  });
  context.subscriptions.push(configListener);

  if (host === "cursor") {
    void notifyPendingStateBundleIfAny(context);

    void flushPendingSidebarWriteback(context).then((applied) => {
      if (applied) {
        logger.appendLine(
          `[${new Date().toISOString()}] Applied pending chat import sidebar write-back after reload`
        );
      }
    });

    registerActivationWatcher(context);
  }

  if (isLegacyGistConfigured()) {
    void vscode.window
      .showWarningMessage(
        "IDE Sync only supports a GitHub repository. Private Gist sync was removed. Connect a repository to continue.",
        "Connect repository"
      )
      .then((choice) => {
        if (choice === "Connect repository") {
          return configureGithub(context);
        }
        return undefined;
      });
  }

  void (async () => {
    try {
      if (activeHostKind() === "cursor") {
        await migrateAndLogSkillArtifacts();
      }
      const identity = readRepoIdentity();
      if (identity) {
        const restored = await restoreVacantSkillFoldersFromClone({
          clonePath: getSyncClonePath(context),
          basePath: identity.basePath,
        });
        if (restored.length > 0) {
          logger.appendLine(
            `[${new Date().toISOString()}] Restored ${restored.length} skill file(s) from the clone into empty local folders`
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.appendLine(
        `[${new Date().toISOString()}] Skill artifact migrate failed: ${msg}`
      );
    }
  })();

  const commandNames = [
    "refreshImportedTranscripts",
    "openImportedTranscript",
    "revealImportedTranscriptInExplorer",
    "configureGithub",
    "push",
    "pull",
    "resetToRemote",
    "openSyncClone",
    "cancelSync",
    "showStatus",
    "reset",
    "openCursorFolder",
    "saveChatLocal",
    "loadChatLocal",
    "importChatBundle",
    "exportChatBundle",
    "exportCurrentChatBundle",
    "importChatBundleActivate",
    "verifyChatImport",
    "validateChatBackups",
    "setChatEncryptionPassword",
    "syncNow",
    "refreshSyncStatus",
    "prepareStateReconciliation",
    "finalizeStateReconciliation",
    "prepareSyncFromLandingZone",
    "revealSidebar",
  ];
  for (const name of commandNames) {
    context.subscriptions.push(
      vscode.commands.registerCommand(`ideSync.${name}`, async (...args: unknown[]) =>
        vscode.commands.executeCommand(`cursorSync.${name}`, ...args)
      )
    );
  }

  logger.appendLine(`[${new Date().toISOString()}] ${EXTENSION_LABEL} activated`);
}

export function deactivate(): void {
  disposeActivationWatcher();
  stopScheduler();
  stopRemoteAheadWatch();
  resetSyncLock();
}

async function updateConfiguredContext(
  context: vscode.ExtensionContext
): Promise<void> {
  const isConfigured = await refreshConfiguredContext(context);

  if (isConfigured) {
    const syncState = await loadSyncState(context);
    const lastSync = syncState ? new Date(syncState.lastSyncTimestamp) : undefined;
    syncStatusBarWithRemoteAheadCache(lastSync, { includeUnconfigured: true });
  } else {
    updateStatusBar("unconfigured");
  }
}
