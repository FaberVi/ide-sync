import * as vscode from "vscode";
import { configureGithub, refreshConfiguredContext } from "./auth.js";
import { EXTENSION_LABEL } from "./extension-branding.js";
import { executePush } from "./push.js";
import { executePull, executeResetToRemote } from "./pull.js";
import { executeResetRemote } from "./reset-remote.js";
import { executeCancelSyncCommand } from "./sync-abort.js";
import { showStatus, getLogger, loadSyncState, stripLegacyChatSyncState } from "./diagnostics.js";
import { executeReset } from "./reset.js";
import { startScheduler, stopScheduler } from "./scheduler.js";
import { migrateAndLogSkillArtifacts } from "./skill-artifacts-migrate.js";
import { restoreVacantSkillFoldersFromClone } from "./restore-vacant-skill-folders.js";
import { unlinkCreatedFiles } from "./rollback.js";
import {
  getSyncClonePath,
  readRepoIdentity,
  resolveReadableCloneBasePath,
} from "./sync-clone.js";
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
import { enterSyncLock, leaveSyncLock, resetSyncLock } from "./sync-lock.js";
import { registerRemoteSyncKeyProvider } from "./sync-key-diff.js";
import { resolveDivergentShadowSkills } from "./status-preview.js";
import { executeFixMissingTools } from "./missing-tools-recovery.js";

export { executeSyncNow } from "./sync-now.js";

let configListener: vscode.Disposable | undefined;

/** Command handlers must never surface as unhandled promise rejections. */
async function runSafely<T>(
  label: string,
  fn: () => Promise<T>
): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    let message = "unknown error";
    try {
      message = err instanceof Error ? err.message : String(err);
    } catch {
      message = "unknown error";
    }
    try {
      getLogger().appendLine(
        `[${new Date().toISOString()}] ${label} failed: ${message}`
      );
    } catch {
      // Logging must never make runSafely itself reject.
    }
    try {
      void vscode.window
        .showErrorMessage(`${label} failed: ${message}`)
        .then(
          () => undefined,
          () => undefined
        );
    } catch {
      // A synchronous toast failure must not escape either.
    }
  }
}

function safeErrorMessage(err: unknown): string {
  try {
    return err instanceof Error ? err.message : String(err);
  } catch {
    return "unknown error";
  }
}

/** Best-effort activation steps must never abort activate() halfway. */
async function guardActivationStep(
  label: string,
  fn: () => Promise<void>
): Promise<void> {
  try {
    await fn();
  } catch (err) {
    try {
      getLogger().appendLine(
        `[${new Date().toISOString()}] Activation step ${label} failed: ${safeErrorMessage(err)}`
      );
    } catch {
      // Logging must not escape either.
    }
  }
}

const ACTIVATION_REFILL_KEY = "ideSync.activationRefillCreatedPaths";

/**
 * Vacant-skill refill at activation, awaited under the sync lock before the
 * scheduler starts: a push issued mid-refill would otherwise read a partial
 * folder as non-vacant and mirror-delete the unrestored clone files. On
 * failure the partial refill is unlinked back to the vacant state (with one
 * retry); paths that still cannot be removed are persisted so the next
 * activation cleans them before anything can push.
 */
async function runActivationRefill(
  context: vscode.ExtensionContext
): Promise<void> {
  const logger = getLogger();
  try {
    const prior = context.globalState.get<string[]>(ACTIVATION_REFILL_KEY);
    if (Array.isArray(prior) && prior.length > 0) {
      const cleaned = await unlinkCreatedFiles(prior);
      try {
        logger.appendLine(
          `[${new Date().toISOString()}] Cleaned ${cleaned.removed} leftover activation-refill file(s) from an interrupted previous run (${cleaned.failed} failed)`
        );
      } catch {
        // Logging must not escape.
      }
      await Promise.resolve(
        context.globalState.update(ACTIVATION_REFILL_KEY, undefined)
      ).catch(() => undefined);
    }
  } catch (err) {
    try {
      logger.appendLine(
        `[${new Date().toISOString()}] Leftover activation-refill cleanup failed: ${safeErrorMessage(err)}`
      );
    } catch {
      // Logging must not escape.
    }
  }

  const hold = enterSyncLock();
  if (hold === "busy") {
    return;
  }
  const createdPaths: string[] = [];
  try {
    if (activeHostKind() === "cursor") {
      await migrateAndLogSkillArtifacts();
    }
    const identity = readRepoIdentity();
    if (identity) {
      const clonePath = getSyncClonePath(context);
      const activationState = await loadSyncState(context);
      const restored = await restoreVacantSkillFoldersFromClone({
        clonePath,
        basePath: await resolveReadableCloneBasePath(clonePath, identity.basePath),
        createdPaths,
        previousLocalChecksums: activationState?.localChecksums,
        pendingDeletions: activationState?.pendingDeletions,
      });
      if (restored.length > 0) {
        try {
          logger.appendLine(
            `[${new Date().toISOString()}] Restored ${restored.length} skill file(s) from the clone into empty local folders`
          );
        } catch {
          // A logging failure must not convert a successful refill into a
          // rollback via the catch below.
        }
      }
    }
  } catch (err) {
    // Roll back FIRST, before any logging: a throwing message conversion
    // or logger must never skip the unlink that restores vacancy.
    if (createdPaths.length > 0) {
      let result = await unlinkCreatedFiles(createdPaths).catch(() => ({
        removed: 0,
        absent: 0,
        failed: createdPaths.length,
      }));
      if (result.failed > 0) {
        result = await unlinkCreatedFiles(createdPaths).catch(() => ({
          removed: 0,
          absent: 0,
          failed: createdPaths.length,
        }));
      }
      if (result.failed > 0) {
        await Promise.resolve(
          context.globalState.update(ACTIVATION_REFILL_KEY, [...createdPaths])
        ).catch(() => undefined);
        try {
          logger.appendLine(
            `[${new Date().toISOString()}] Activation refill rollback incomplete: ${result.failed} file(s) could not be removed and were recorded for next-activation cleanup`
          );
        } catch {
          // Logging must not escape.
        }
      }
    }
    try {
      logger.appendLine(
        `[${new Date().toISOString()}] Skill artifact migrate failed: ${safeErrorMessage(err)}`
      );
    } catch {
      // Logging must not escape.
    }
  } finally {
    leaveSyncLock(hold);
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const logger = getLogger();

  resetSyncLock();
  context.subscriptions.push(registerRemoteSyncKeyProvider(context));

  initializeStatusBar(context);
  await guardActivationStep("forgetChatSyncSecrets", () =>
    forgetChatSyncSecrets(context)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.configureGithub", () =>
      runSafely("configureGithub", () => configureGithub(context))
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.push", () =>
      runSafely("push", () => executePush(context))
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.pull", () =>
      runSafely("pull", () => executePull(context))
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.resetToRemote", () =>
      runSafely("resetToRemote", () => executeResetToRemote(context))
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.resetRemote", () =>
      runSafely("resetRemote", () => executeResetRemote(context))
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.openSyncClone", () =>
      runSafely("openSyncClone", () => executeOpenSyncClone(context))
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.cancelSync", () =>
      runSafely("cancelSync", async () => executeCancelSyncCommand())
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.showStatus", () =>
      runSafely("showStatus", () => showStatus(context))
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.reset", () =>
      runSafely("reset", () => executeReset(context))
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.resolveShadowSkills", () =>
      runSafely("resolveShadowSkills", () =>
        resolveDivergentShadowSkills(context)
      )
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.openCursorFolder", () =>
      runSafely("openCursorFolder", () => executeOpenCursorFolder({ pick: true }))
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.syncNow", () =>
      runSafely("syncNow", () => executeSyncNow(context))
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.refreshSyncStatus", () =>
      runSafely("refreshSyncStatus", () => executeRefreshSyncStatus(context))
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.fixMissingTools", () =>
      runSafely("fixMissingTools", () => executeFixMissingTools(context))
    )
  );

  const sidebarProvider = initializeSidebar(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("cursorSync.sidebar", sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("cursorSync.revealSidebar", () =>
      runSafely("revealSidebar", async () => {
        revealSidebar();
      })
    )
  );

  await guardActivationStep("updateConfiguredContext", () =>
    updateConfiguredContext(context)
  );
  await guardActivationStep("refreshFirstSyncUiContext", async () => {
    const { refreshFirstSyncUiContext } = await import("./sidebar/first-sync-ui.js");
    await refreshFirstSyncUiContext(context);
  });
  await guardActivationStep("restorePendingCloneResetIfAny", () =>
    restorePendingCloneResetIfAny(context)
  );
  // Awaited before the scheduler/remote-ahead watch start (and under the
  // sync lock): no sync may race the activation vacant-skill refill.
  await runActivationRefill(context);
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
    void (async () => {
      try {
        const choice = await vscode.window.showWarningMessage(
          "IDE Sync only supports a GitHub repository. Private Gist sync was removed. Connect a repository to continue.",
          "Connect repository"
        );
        if (choice === "Connect repository") {
          await runSafely("configureGithub", () => configureGithub(context));
        }
      } catch (err) {
        try {
          getLogger().appendLine(
            `[${new Date().toISOString()}] Legacy Gist warning failed: ${err instanceof Error ? err.message : String(err)}`
          );
        } catch {
          // Logging must not escape this fire-and-forget block either.
        }
      }
    })();
  }

  const commandNames = [
    "configureGithub",
    "push",
    "pull",
    "resetToRemote",
    "resetRemote",
    "openSyncClone",
    "cancelSync",
    "showStatus",
    "reset",
    "openCursorFolder",
    "syncNow",
    "refreshSyncStatus",
    "revealSidebar",
    "fixMissingTools",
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
