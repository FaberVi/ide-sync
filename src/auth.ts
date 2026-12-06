import * as vscode from "vscode";
import { withRetry } from "./retry.js";
import { getLogger, loadSyncState, saveSyncState } from "./diagnostics.js";
import { t } from "./sidebar/i18n.js";
import { updateStatusBar } from "./statusbar.js";
import { rebuildSidebar } from "./sidebar/index.js";
import { sendEvent } from "./analytics.js";
import {
  applyRepoSettingsToSyncState,
  parseOwnerRepo,
  readDestinationSettings,
} from "./remote/destination.js";
import { GitHubRepoClient } from "./github-repo.js";
import { ensureRepoExistsInteractive } from "./remote/ensure-repo.js";

const SECRET_KEY = "cursorSync.githubPAT";

export async function configureGithub(
  context: vscode.ExtensionContext
): Promise<void> {
  const logger = getLogger();
  let dest = readDestinationSettings();

  const pat = await vscode.window.showInputBox({
    prompt:
      "Enter your GitHub Personal Access Token (requires repo scope, or fine-grained access to the target repository)",
    password: true,
    ignoreFocusOut: true,
    placeHolder: "ghp_xxxxxxxxxxxx",
    validateInput: (value) => {
      if (!value || value.trim().length === 0) {
        return "Token cannot be empty";
      }
      return undefined;
    },
  });

  if (!pat) {
    return;
  }

  const token = pat.trim();
  const previousToken = await getToken(context);
  await context.secrets.store(SECRET_KEY, token);
  await refreshConfiguredContext(context);

  const parsed = parseOwnerRepo(dest.repo);
  if (!parsed) {
    vscode.window.showInformationMessage(t("tokenSavedPickRepo"));
    logger.appendLine(`[${new Date().toISOString()}] GitHub token configured`);
    rebuildSidebar();
    return;
  }

  const client = new GitHubRepoClient(token, parsed.owner, parsed.repo);
  const result = await ensureRepoExistsInteractive(client);
  if (!result.ok) {
    if (previousToken && previousToken !== token) {
      await context.secrets.store(SECRET_KEY, previousToken);
    } else if (!previousToken) {
      await context.secrets.delete(SECRET_KEY);
    }
    await refreshConfiguredContext(context);
    logger.appendLine(
      `[${new Date().toISOString()}] Token/repo validation failed: ${result.error.message}`
    );
    vscode.window.showErrorMessage(
      `GitHub repository validation failed: ${result.error.message}`
    );
    return;
  }

  const previous = await loadSyncState(context);
  const previousPath = previous?.destination?.basePath;
  const applied = applyRepoSettingsToSyncState(previous, dest);
  if (applied) {
    await saveSyncState(context, applied);
    if (previousPath && previousPath !== dest.path) {
      logger.appendLine(
        `[${new Date().toISOString()}] Repo sync path updated: ${previousPath} → ${dest.path}`
      );
      vscode.window.showInformationMessage(
        `Repository path updated to "${dest.path}". Next push/pull will use this folder.`
      );
    }
  }

  const syncState = await loadSyncState(context);
  const lastSync = syncState ? new Date(syncState.lastSyncTimestamp) : undefined;
  const { syncStatusBarWithRemoteAheadCache } = await import("./remote-ahead.js");
  syncStatusBarWithRemoteAheadCache(lastSync, { includeUnconfigured: true });

  vscode.window.showInformationMessage("GitHub token configured successfully.");
  logger.appendLine(`[${new Date().toISOString()}] GitHub token configured`);

  try {
    const access = await withRetry(() => client.validateAccess());
    sendEvent(context, "user_configured", {
      has_existing_remote: access.ok,
      destination_type: "repo",
    });
    if (access.ok) {
      vscode.window.showInformationMessage(
        "Repository accessible. You can now pull your settings."
      );
    }
    rebuildSidebar();
  } catch (err) {
    logger.appendLine(
      `[${new Date().toISOString()}] Error discovering existing remote: ${err instanceof Error ? err.message : String(err)}`
    );
    sendEvent(context, "user_configured", { has_existing_remote: false });
    rebuildSidebar();
  }
}

export async function refreshConfiguredContext(
  context: vscode.ExtensionContext
): Promise<boolean> {
  const token = await getToken(context);
  const configured = Boolean(token && parseOwnerRepo(readDestinationSettings().repo));
  await vscode.commands.executeCommand("setContext", "cursorSync.configured", configured);
  await vscode.commands.executeCommand("setContext", "ideSync.configured", configured);
  return configured;
}

export async function getToken(
  context: vscode.ExtensionContext
): Promise<string | undefined> {
  return context.secrets.get(SECRET_KEY);
}

export async function requireToken(
  context: vscode.ExtensionContext
): Promise<string | undefined> {
  const token = await getToken(context);
  if (!token) {
    const action = await vscode.window.showWarningMessage(
      "GitHub token not configured. Configure now?",
      "Configure"
    );
    if (action === "Configure") {
      await configureGithub(context);
      return getToken(context);
    }
    return undefined;
  }
  return token;
}

export async function clearToken(
  context: vscode.ExtensionContext
): Promise<void> {
  await context.secrets.delete(SECRET_KEY);
}

async function markTokenUnconfigured(): Promise<void> {
  await vscode.commands.executeCommand("setContext", "cursorSync.configured", false);
  await vscode.commands.executeCommand("setContext", "ideSync.configured", false);
  updateStatusBar("unconfigured");
}

export async function validateStoredToken(
  context: vscode.ExtensionContext,
  options?: { prompt?: boolean }
): Promise<boolean> {
  const token = await getToken(context);
  if (!token) {
    return false;
  }

  const dest = readDestinationSettings();
  const parsed = parseOwnerRepo(dest.repo);
  if (!parsed) {
    return true;
  }
  const client = new GitHubRepoClient(token, parsed.owner, parsed.repo);
  const result = await withRetry(() => client.validateAccess());
  if (result.ok) {
    return true;
  }
  if (result.error.category === "CANCELLED") {
    return false;
  }
  const authRejected =
    result.error.category === "AUTH_FAILED" ||
    result.error.statusCode === 401 ||
    result.error.statusCode === 403;
  if (!authRejected) {
    return true;
  }

  const prompt = options?.prompt !== false;
  if (prompt) {
    const action = await vscode.window.showErrorMessage(
      t("storedTokenRejected"),
      t("reconfigureToken")
    );
    if (action === t("reconfigureToken")) {
      await configureGithub(context);
      return validateStoredToken(context, { prompt: false });
    }
  }
  await markTokenUnconfigured();
  return false;
}
