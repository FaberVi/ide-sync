import * as vscode from "vscode";
import { getToken } from "./auth.js";
import { getLogger, loadSyncState } from "./diagnostics.js";
import { GitHubRepoClient } from "./github-repo.js";
import { syncKeysFromDiffNameOnly } from "./pull-confirm.js";
import {
  DEFAULT_REPO_BASE_PATH,
  LEGACY_REPO_BASE_PATHS,
  effectiveSyncBranch,
  parseOwnerRepo,
  previousHostRepoFolder,
  readDestinationSettings,
} from "./remote/destination.js";
import { isFirstSyncUiPending } from "./sidebar/first-sync-ui.js";
import { t } from "./sidebar/i18n.js";

export type FirstSyncChoice = "reset" | "differences";
export type FirstSyncPath = FirstSyncChoice | "cancelled";

/**
 * Pure decision table for the first-sync fork:
 * - not pending (a sync already succeeded here): never interrupt, sync
 *   differences exactly as before;
 * - pending but the online backup holds no synced files: Reset would
 *   only delete this machine's files to mirror nothing, so it is not
 *   offered at all and the run falls through to a normal first sync;
 * - pending with a non-empty online backup: the user's choice decides,
 *   and dismissing the modal cancels the run.
 */
export function resolveFirstSyncPath(input: {
  pending: boolean;
  remoteHasSyncFiles: boolean;
  choice?: FirstSyncChoice;
}): FirstSyncPath {
  if (!input.pending || !input.remoteHasSyncFiles) {
    return "differences";
  }
  return input.choice ?? "cancelled";
}

/**
 * True when a recursive branch tree holds at least one synced file under
 * the canonical or any legacy repo folder. Placeholder skeletons
 * (`.gitkeep` trees), a lone README, and manifest-only trees (whose file
 * table is empty) all read as empty: there is nothing to reset *to*.
 */
export function treeHasSyncFiles(paths: readonly string[]): boolean {
  const bases = new Set<string>([
    DEFAULT_REPO_BASE_PATH,
    ...LEGACY_REPO_BASE_PATHS,
    previousHostRepoFolder(),
  ]);
  const joined = paths.join("\n");
  for (const base of bases) {
    if (syncKeysFromDiffNameOnly(joined, base).length > 0) {
      return true;
    }
  }
  return false;
}

function logLine(message: string): void {
  try {
    getLogger().appendLine(`[${new Date().toISOString()}] ${message}`);
  } catch {
    // Logging must not escape into the sync flow.
  }
}

/**
 * Read-only probe: does this host's online branch already hold synced
 * files? Any failure (not configured, no token, API error) reads as
 * "no" — Reset stays unavailable and the normal sync surfaces the real
 * error through its own path instead of a destructive choice built on
 * a guess.
 */
export async function probeRemoteHasSyncFiles(
  context: vscode.ExtensionContext
): Promise<boolean> {
  try {
    const settings = readDestinationSettings();
    const parsed = parseOwnerRepo(settings.repo);
    if (!parsed) {
      return false;
    }
    const token = await getToken(context).catch(() => undefined);
    if (!token) {
      return false;
    }
    const state = await loadSyncState(context).catch(() => undefined);
    const migratedFor =
      state?.mainBranchMigratedFor ??
      context.globalState?.get<string>("mainBranchMigratedFor");
    const branch = effectiveSyncBranch(settings, migratedFor);
    const client = new GitHubRepoClient(token, parsed.owner, parsed.repo);
    const shaResult = await client.getBranchSha(branch);
    if (!shaResult.ok) {
      logLine(
        `First sync probe: could not read branch ${branch} (${shaResult.error.message}); Reset to remote will not be offered.`
      );
      return false;
    }
    if (!shaResult.data) {
      logLine(
        `First sync probe: branch ${branch} does not exist online yet; Reset to remote will not be offered.`
      );
      return false;
    }
    const treeResult = await client.getTreePaths(shaResult.data);
    if (!treeResult.ok) {
      logLine(
        `First sync probe: could not list branch ${branch} tree (${treeResult.error.message}); Reset to remote will not be offered.`
      );
      return false;
    }
    return treeHasSyncFiles(treeResult.data);
  } catch (err) {
    logLine(
      `First sync probe failed (${err instanceof Error ? err.message : String(err)}); Reset to remote will not be offered.`
    );
    return false;
  }
}

/** Modal fork shown only on the first sync against a non-empty backup. */
export async function chooseFirstSyncAction(): Promise<
  FirstSyncChoice | undefined
> {
  const resetLabel = t("resetToRemote");
  const differencesLabel = t("firstSyncChoiceDifferences");
  const choice = await vscode.window.showWarningMessage(
    t("firstSyncChoiceMessage"),
    { modal: true },
    resetLabel,
    differencesLabel
  );
  if (choice === resetLabel) {
    return "reset";
  }
  if (choice === differencesLabel) {
    return "differences";
  }
  return undefined;
}

/**
 * Full first-sync decision for an interactive Sync Now run: no-op
 * ("differences") outside the pending-first-sync state or when the
 * online backup is empty/unreachable, otherwise the modal choice.
 */
export async function resolveFirstSyncPathForContext(
  context: vscode.ExtensionContext
): Promise<FirstSyncPath> {
  if (!(await isFirstSyncUiPending(context))) {
    return "differences";
  }
  const remoteHasSyncFiles = await probeRemoteHasSyncFiles(context);
  if (!remoteHasSyncFiles) {
    logLine(
      "First sync: online backup is empty or unreachable; Reset to remote is not offered, syncing differences only."
    );
    return "differences";
  }
  const choice = await chooseFirstSyncAction();
  const path = resolveFirstSyncPath({
    pending: true,
    remoteHasSyncFiles,
    choice,
  });
  logLine(`First sync: online backup has synced files; user chose ${path}.`);
  return path;
}
