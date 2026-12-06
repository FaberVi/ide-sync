import * as vscode from "vscode";
import { getToken } from "./auth.js";
import { getLogger, loadSyncState, saveSyncState } from "./diagnostics.js";
import { GitHubRepoClient } from "./github-repo.js";
import {
  effectiveSyncBranch,
  hostSyncBranch,
  otherHostSyncBranch,
  parseOwnerRepo,
  readDestinationSettings,
  repoIdentityId,
} from "./remote/destination.js";
import { t } from "./sidebar/i18n.js";
import {
  ensureSyncClone,
  fetchOrigin,
  getSyncClonePath,
  gitStatusPorcelain,
  relationToOrigin,
  removeSyncClone,
} from "./sync-clone.js";
import { gitRevParse } from "./git-cli.js";
import * as fs from "node:fs/promises";

export type MigrationStatus = "skipped" | "done" | "cancelled" | "failed";

export interface MigrationResult {
  status: MigrationStatus;
  message?: string;
  /** True after the user confirmed and this attempt rolled back. */
  notify?: boolean;
}

type StepResult = { ok: true } | { ok: false; message: string };
type ShaResult = { ok: true; sha: string | undefined } | { ok: false; message: string };

export interface MainBranchMigrationDeps {
  savedBranch: string;
  hostBranch: string;
  otherBranch: string;
  repoId: string;
  migratedFor: string | undefined;
  getBranchSha: (branch: string) => Promise<ShaResult>;
  createBranch: (branch: string, sha: string) => Promise<StepResult>;
  createEmptyBranch: (branch: string) => Promise<StepResult>;
  setDefaultBranch: (branch: string) => Promise<StepResult>;
  readDefaultBranch: () => Promise<{ ok: true; branch: string } | { ok: false; message: string }>;
  deleteBranch: (branch: string) => Promise<StepResult>;
  cloneExists: () => Promise<boolean>;
  assertAlignedWithMain: () => Promise<StepResult>;
  /** Used only after `main` is already gone. Refuses a clone that is not that SHA. */
  assertCloneMatchesSha: (sha: string) => Promise<StepResult>;
  confirm: () => Promise<boolean>;
  reclone: () => Promise<StepResult>;
}

const KEPT = "main was kept";

function failed(message: string): MigrationResult {
  return { status: "failed", message };
}

/** GitHub was not changed, so Push and Sync Now continue on the saved branch. */
function postponed(message: string, notify = false): MigrationResult {
  return { status: "skipped", message, notify };
}

/**
 * Move `main` onto the host branch, create the other IDE branch empty, then delete `main`.
 * A refusal before any write leaves `main` in place and lets sync continue.
 * If a later GitHub step fails, branches created in this attempt are removed and sync continues.
 */
export async function runMainBranchMigration(
  deps: MainBranchMigrationDeps
): Promise<MigrationResult> {
  if (deps.migratedFor === deps.repoId) {
    return { status: "skipped" };
  }
  if (deps.savedBranch !== "main") {
    return { status: "skipped" };
  }

  const mainRef = await deps.getBranchSha("main");
  if (!mainRef.ok) {
    return postponed(`${KEPT}: ${mainRef.message}`);
  }
  const hostRef = await deps.getBranchSha(deps.hostBranch);
  if (!hostRef.ok) {
    return postponed(`${KEPT}: ${hostRef.message}`);
  }

  if (!mainRef.sha) {
    if (!hostRef.sha) {
      return postponed(
        `${KEPT}: main is missing and ${deps.hostBranch} does not exist yet.`
      );
    }
    if (await deps.cloneExists()) {
      const matches = await deps.assertCloneMatchesSha(hostRef.sha);
      if (!matches.ok) {
        // Continuing would push the saved branch and can recreate `main`.
        return failed(matches.message);
      }
    }
    const accepted = await deps.confirm();
    if (!accepted) {
      return { status: "cancelled" };
    }
    if (await deps.cloneExists()) {
      const matchesAgain = await deps.assertCloneMatchesSha(hostRef.sha);
      if (!matchesAgain.ok) {
        return failed(matchesAgain.message);
      }
    }
    const recloned = await deps.reclone();
    if (!recloned.ok) {
      return failed(recloned.message);
    }
    return { status: "done" };
  }

  const mainSha = mainRef.sha;
  if (hostRef.sha && hostRef.sha !== mainSha) {
    return postponed(
      `${KEPT}: ${deps.hostBranch} already exists and does not match main.`
    );
  }

  const otherRef = await deps.getBranchSha(deps.otherBranch);
  if (!otherRef.ok) {
    return postponed(`${KEPT}: ${otherRef.message}`);
  }
  if (otherRef.sha && hostRef.sha !== mainSha) {
    return postponed(`${KEPT}: ${deps.otherBranch} already exists and was not replaced.`);
  }

  if (await deps.cloneExists()) {
    const aligned = await deps.assertAlignedWithMain();
    if (!aligned.ok) {
      return postponed(aligned.message);
    }
  }

  const accepted = await deps.confirm();
  if (!accepted) {
    return { status: "cancelled" };
  }

  let createdHost = false;
  let createdOther = false;
  let defaultMoved = false;
  const rollbackCreated = async (): Promise<void> => {
    if (defaultMoved) {
      await deps.setDefaultBranch("main");
      defaultMoved = false;
    }
    if (createdOther) {
      await deps.deleteBranch(deps.otherBranch);
    }
    if (createdHost) {
      const still = await deps.getBranchSha(deps.hostBranch);
      if (still.ok && still.sha === mainSha) {
        await deps.deleteBranch(deps.hostBranch);
      }
    }
  };

  if (!hostRef.sha) {
    const created = await deps.createBranch(deps.hostBranch, mainSha);
    if (!created.ok) {
      return postponed(`${KEPT}: ${created.message}`, true);
    }
    createdHost = true;
  }

  if (!otherRef.sha) {
    const empty = await deps.createEmptyBranch(deps.otherBranch);
    if (!empty.ok) {
      await rollbackCreated();
      return postponed(`${KEPT}: ${empty.message}`, true);
    }
    createdOther = true;
  }

  const hostAfter = await deps.getBranchSha(deps.hostBranch);
  if (!hostAfter.ok || hostAfter.sha !== mainSha) {
    await rollbackCreated();
    return postponed(`${KEPT}: ${deps.hostBranch} does not point at the main commit.`, true);
  }

  if (await deps.cloneExists()) {
    const stillAligned = await deps.assertAlignedWithMain();
    if (!stillAligned.ok) {
      await rollbackCreated();
      return postponed(stillAligned.message, true);
    }
  }

  const switched = await deps.setDefaultBranch(deps.hostBranch);
  if (!switched.ok) {
    await rollbackCreated();
    return postponed(`${KEPT}: ${switched.message}`, true);
  }
  defaultMoved = true;
  const currentDefault = await deps.readDefaultBranch();
  if (!currentDefault.ok || currentDefault.branch !== deps.hostBranch) {
    await rollbackCreated();
    return postponed(`${KEPT}: GitHub default branch is not ${deps.hostBranch}.`, true);
  }

  const stillMain = await deps.getBranchSha("main");
  const stillHost = await deps.getBranchSha(deps.hostBranch);
  if (!stillMain.ok || !stillHost.ok || stillMain.sha !== mainSha || stillHost.sha !== mainSha) {
    await rollbackCreated();
    return postponed(`${KEPT}: main and ${deps.hostBranch} no longer match.`, true);
  }

  if (await deps.cloneExists()) {
    const alignedBeforeDelete = await deps.assertAlignedWithMain();
    if (!alignedBeforeDelete.ok) {
      await rollbackCreated();
      return postponed(alignedBeforeDelete.message, true);
    }
  }

  const deleted = await deps.deleteBranch("main");
  if (!deleted.ok) {
    await rollbackCreated();
    return postponed(`${KEPT}: ${deleted.message}`, true);
  }

  const recloned = await deps.reclone();
  if (!recloned.ok) {
    return failed(recloned.message);
  }
  return { status: "done" };
}

async function dirExists(target: string): Promise<boolean> {
  try {
    const stat = await fs.stat(target);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function rememberMigration(
  context: vscode.ExtensionContext,
  repoId: string,
  hostBranch: string
): Promise<void> {
  await context.globalState.update("mainBranchMigratedFor", repoId);
  const state = await loadSyncState(context);
  if (!state) {
    return;
  }
  const destination = state.destination
    ? { ...state.destination, branch: hostBranch }
    : state.destination;
  await saveSyncState(context, {
    ...state,
    mainBranchMigratedFor: repoId,
    destination,
  });
}

/** Drop the flag when the clone could not be rebuilt, so the next Push can try again. */
async function forgetMigration(
  context: vscode.ExtensionContext,
  repoId: string
): Promise<void> {
  const current = context.globalState?.get<string>("mainBranchMigratedFor");
  if (current === repoId) {
    await context.globalState.update("mainBranchMigratedFor", undefined);
  }
  const state = await loadSyncState(context);
  if (!state || state.mainBranchMigratedFor !== repoId) {
    return;
  }
  const savedBranch = readDestinationSettings().branch || "main";
  const destination = state.destination
    ? { ...state.destination, branch: savedBranch }
    : state.destination;
  await saveSyncState(context, {
    ...state,
    mainBranchMigratedFor: undefined,
    destination,
  });
}

/** Push and Sync Now only. Scheduled sync never calls this. */
export async function migrateMainBranchIfNeeded(
  context: vscode.ExtensionContext
): Promise<MigrationResult> {
  const settings = readDestinationSettings();
  const parsed = parseOwnerRepo(settings.repo);
  const token = await getToken(context);
  if (!parsed || !token) {
    return { status: "skipped" };
  }

  const state = await loadSyncState(context);
  const migratedFor =
    state?.mainBranchMigratedFor ??
    context.globalState?.get<string>("mainBranchMigratedFor");
  const repoId = repoIdentityId(parsed.owner, parsed.repo);
  const hostBranch = hostSyncBranch();
  const savedBranch = effectiveSyncBranch(settings, undefined);
  const client = new GitHubRepoClient(token, parsed.owner, parsed.repo);
  const clonePath = getSyncClonePath(context);
  const logger = getLogger();

  const step = async <T>(
    result: { ok: true; data: T } | { ok: false; error: { message: string } }
  ): Promise<{ ok: true; data: T } | { ok: false; message: string }> => {
    if (!result.ok) {
      return { ok: false, message: result.error.message };
    }
    return { ok: true, data: result.data };
  };

  const result = await runMainBranchMigration({
    savedBranch,
    hostBranch,
    otherBranch: otherHostSyncBranch(hostBranch),
    repoId,
    migratedFor,
    getBranchSha: async (branch) => {
      const sha = await step(await client.getBranchSha(branch));
      if (!sha.ok) {
        return sha;
      }
      return { ok: true, sha: sha.data };
    },
    createBranch: async (branch, sha) => {
      const created = await step(await client.createBranch(branch, sha));
      return created.ok ? { ok: true } : created;
    },
    createEmptyBranch: async (branch) => {
      const login = await step(await client.getAuthenticatedLogin());
      if (!login.ok) {
        return login;
      }
      const created = await step(await client.createEmptyBranch(branch, login.data));
      return created.ok ? { ok: true } : created;
    },
    setDefaultBranch: async (branch) => {
      const updated = await step(await client.setDefaultBranch(branch));
      return updated.ok ? { ok: true } : updated;
    },
    readDefaultBranch: async () => {
      const repo = await step(await client.getRepository());
      if (!repo.ok) {
        return repo;
      }
      return { ok: true, branch: repo.data.default_branch };
    },
    deleteBranch: async (branch) => {
      const deleted = await step(await client.deleteBranch(branch));
      return deleted.ok ? { ok: true } : deleted;
    },
    cloneExists: () => dirExists(clonePath),
    assertCloneMatchesSha: async (sha) => {
      try {
        await fetchOrigin(clonePath, token);
        const head = await gitRevParse(clonePath, "HEAD");
        const dirty = await gitStatusPorcelain(clonePath);
        if (head !== sha || dirty.length > 0) {
          return { ok: false, message: t("migrateCloneNotHost", { branch: hostBranch }) };
        }
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          message: `${t("migrateCloneNotHost", { branch: hostBranch })} ${message}`,
        };
      }
    },
    assertAlignedWithMain: async () => {
      try {
        await fetchOrigin(clonePath, token);
        const head = await gitRevParse(clonePath, "HEAD");
        const originMain = await gitRevParse(clonePath, "origin/main");
        const relation = await relationToOrigin(clonePath, "main");
        const dirty = await gitStatusPorcelain(clonePath);
        if (head !== originMain || relation !== "equal" || dirty.length > 0) {
          return { ok: false, message: t("migrateNotAligned") };
        }
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, message: t("migrateNotAligned") + ` ${message}` };
      }
    },
    confirm: async () => {
      const choice = await vscode.window.showWarningMessage(
        t("migrateMainConfirm", { host: hostBranch, other: otherHostSyncBranch(hostBranch) }),
        { modal: true },
        t("migrateMainProceed")
      );
      return choice === t("migrateMainProceed");
    },
    reclone: async () => {
      try {
        await rememberMigration(context, repoId, hostBranch);
        await removeSyncClone(context);
        await ensureSyncClone(context, token);
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        try {
          await forgetMigration(context, repoId);
        } catch {
          // The clone error is the one the caller needs.
        }
        return { ok: false, message };
      }
    },
  });

  if (result.message && (result.status === "failed" || result.status === "skipped")) {
    logger.appendLine(`[${new Date().toISOString()}] Branch migration: ${result.message}`);
  }
  if (result.notify && result.message) {
    vscode.window.showWarningMessage(result.message);
  }
  if (result.status === "failed" && result.message) {
    vscode.window.showErrorMessage(result.message);
  }
  if (result.status === "done") {
    logger.appendLine(
      `[${new Date().toISOString()}] Branch migration finished for ${repoId} on ${hostBranch}`
    );
  }
  return result;
}
