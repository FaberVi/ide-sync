import * as vscode from "vscode";
import { configureGithub, refreshConfiguredContext } from "./auth.js";
import { EXTENSION_LABEL } from "./extension-branding.js";
import { executePush } from "./push.js";
import { executePull, executeResetToRemote } from "./pull.js";
import { executeCancelSyncCommand } from "./sync-abort.js";
import { showStatus, getLogger, loadSyncState, stripLegacyChatSyncState } from "./diagnostics.js";
import { executeReset } from "./reset.js";
import { startScheduler, stopScheduler } from "./scheduler.js";
import { migrateAndLogSkillArtifacts } from "./skill-artifacts-migrate.js";
import { restoreVacantSkillFoldersFromClone } from "./restore-vacant-skill-folders.js";
import { getSyncClonePath, readRepoIdentity } from "./sync-clone.js";
import { initializeSidebar, revealSidebar } from "./sidebar/index.js";
import { initializeStatusBar, updateStatusBar } from "./statusbar.js";
import { getOrCreateClientId } from "./analytics.js";
import { executeOpenCursorFolder } from "./open-cursor-folder.js";
import { executeOpenSyncClone } from "./open-sync-clone.js";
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

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const logger = getLogger();

  resetSyncLock();
  context.subscriptions.push(registerRemoteSyncKeyProvider(context));

  initializeStatusBar(context);
  await forgetChatSyncSecrets(context);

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
    vscode.commands.registerCommand("cursorSync.syncNow", () => executeSyncNow(context))
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.refreshSyncStatus", () =>
      executeRefreshSyncStatus(context)
    )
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
    "configureGithub",
    "push",
    "pull",
    "resetToRemote",
    "openSyncClone",
    "cancelSync",
    "showStatus",
    "reset",
    "openCursorFolder",
    "syncNow",
    "refreshSyncStatus",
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
  stopScheduler();
  stopRemoteAheadWatch();
  resetSyncLock();
}

async function forgetChatSyncSecrets(context: vscode.ExtensionContext): Promise<void> {
  await context.secrets.delete("cursorSync.chatEncryption.password");
  await context.globalState.update("cursorSync.chatSyncLocalFingerprint", undefined);
  await context.globalState.update("cursorSync.chatImports", undefined);
  await stripLegacyChatSyncState(context);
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
