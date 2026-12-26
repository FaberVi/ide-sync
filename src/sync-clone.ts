import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type * as vscode from "vscode";
import {
  GitError,
  githubHttpsUrl,
  gitCleanFd,
  gitResetHard,
  gitRevParse,
  normalizeGithubRemoteUrl,
  runGit,
} from "./git-cli.js";
import { GitHubRepoClient } from "./github-repo.js";
import { throwIfAborted } from "./sync-abort.js";
import { removePathWithRetry } from "./remove-path-with-retry.js";
import {
  ALL_HOST_BRANCHES,
  DEFAULT_REPO_BASE_PATH,
  DEFAULT_REPO_BRANCH,
  activeManifestHost,
  LEGACY_REPO_BASE_PATHS,
  cloneIdentityKey,
  effectiveSyncBranch,
  hostSyncBranch,
  previousHostRepoFolder,
  parseOwnerRepo,
  readDestinationSettings,
  repoIdentityId,
  normalizeBasePath,
} from "./remote/destination.js";
import { readSavedDestinationPath } from "./ide-config.js";
import { getLogger, loadSyncState, mutateSyncState } from "./diagnostics.js";
import { repairUnrelatedBranchIfPreserved } from "./sync-branch-repair.js";
import {
  activeSyncHostKind,
  manifestHostBlockReason,
} from "./manifest-host.js";
import { platformFoldsCase, SYNC_KEY_PREFIXES } from "./sync-prefixes.js";
import { writeAtomicFile } from "./atomic-file-write.js";
import { computeChecksum } from "./packaging.js";
import {
  canonicalManifestFiles,
  canonicalSyncKey,
  canonicalizeSyncKeyCase,
} from "./sync-key-canon.js";
import type { Manifest, ManifestFileEntry } from "./types.js";

export const SYNC_CLONE_DIR = "sync-repo";

export type RepoIdentity = {
  owner: string;
  repo: string;
  branch: string;
  basePath: string;
};

export type GitRelation = "equal" | "ahead" | "behind" | "diverged" | "empty";

export type EnsuredClone = {
  clonePath: string;
  identity: RepoIdentity;
  empty: boolean;
};

export function getSyncClonePath(context: vscode.ExtensionContext): string {
  return path.join(context.globalStorageUri.fsPath, SYNC_CLONE_DIR);
}

export function readRepoIdentity(migratedFor?: string): RepoIdentity | undefined {
  const settings = readDestinationSettings();
  const parsed = parseOwnerRepo(settings.repo);
  if (!parsed) {
    return undefined;
  }
  return {
    owner: parsed.owner,
    repo: parsed.repo,
    branch: effectiveSyncBranch(settings, migratedFor),
    basePath: settings.path || DEFAULT_REPO_BASE_PATH,
  };
}

export async function loadRepoIdentity(
  context: vscode.ExtensionContext
): Promise<RepoIdentity | undefined> {
  const state = await loadSyncState(context);
  const fromGlobal = context.globalState?.get<string>("mainBranchMigratedFor");
  const migrated = state?.mainBranchMigratedFor ?? fromGlobal;
  return readRepoIdentity(migrated);
}

export async function removeSyncClone(context: vscode.ExtensionContext): Promise<void> {
  const clonePath = getSyncClonePath(context);
  await removePathWithRetry(clonePath, { recursive: true });
}

export async function clearCompletedFileSyncOnIdentityChange(
  context: vscode.ExtensionContext,
  identity: RepoIdentity
): Promise<void> {
  const nextKey = cloneIdentityKey(identity);
  await mutateSyncState(context, (state) => {
    if (state && state.cloneIdentity && state.cloneIdentity !== nextKey) {
      return {
        ...state,
        completedFileSync: false,
        cloneIdentity: undefined,
      };
    }
    return undefined;
  });
}

async function dirExists(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    return st.isDirectory();
  } catch {
    return false;
  }
}

async function gitDirExists(clonePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(path.join(clonePath, ".git"));
    return st.isDirectory() || st.isFile();
  } catch {
    return false;
  }
}

async function remoteLsHeads(
  identity: RepoIdentity,
  pat: string
): Promise<string[]> {
  const url = githubHttpsUrl(identity.owner, identity.repo);
  const result = await runGit({
    args: ["ls-remote", "--heads", url],
    pat,
    timeoutMs: 60_000,
  });
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** True when an `ls-remote --heads` line set contains the branch. */
export function lsHeadsContainBranch(
  heads: readonly string[],
  branch: string
): boolean {
  return heads.some((line) => line.endsWith(`refs/heads/${branch}`));
}

/**
 * Recreate a host branch deleted on the remote as the empty
 * placeholder skeleton, so the normal clone/checkout/Push flow can
 * proceed. Only ever called from the Push preparation path.
 */
export async function recreateMissingHostBranch(
  identity: RepoIdentity,
  pat: string
): Promise<void> {
  const client = new GitHubRepoClient(pat, identity.owner, identity.repo);
  const login = await client.getAuthenticatedLogin();
  if (!login.ok) {
    throw new Error(
      `Remote branch ${identity.branch} is missing and could not be recreated: could not read the GitHub user (${login.error.message})`
    );
  }
  const created = await client.createEmptyBranch(identity.branch, login.data);
  if (!created.ok) {
    throw new Error(
      `Remote branch ${identity.branch} is missing and could not be recreated empty: ${created.error.message}`
    );
  }
  getLogger().appendLine(
    `[${new Date().toISOString()}] Recreated missing remote branch ${identity.branch} as an empty placeholder`
  );
}

async function configureCloneLocal(clonePath: string): Promise<void> {
  await runGit({ args: ["config", "core.autocrlf", "false"], cwd: clonePath });
}

async function setSparseCheckout(
  clonePath: string,
  basePath: string | readonly string[],
  pat?: string
): Promise<void> {
  const paths = typeof basePath === "string" ? [basePath] : [...basePath];
  await runGit({
    args: ["sparse-checkout", "set", "--cone", ...paths],
    cwd: clonePath,
    pat,
  });
}

async function originUrl(clonePath: string): Promise<string | undefined> {
  try {
    const result = await runGit({ args: ["remote", "get-url", "origin"], cwd: clonePath });
    return result.stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function refExists(
  clonePath: string,
  ref: string
): Promise<boolean> {
  try {
    await gitRevParse(clonePath, ref);
    return true;
  } catch {
    return false;
  }
}

/** Exported for tests. Prefers an existing local branch; otherwise tracks origin/<branch>. */
export async function checkoutBranch(
  clonePath: string,
  branch: string,
  pat?: string
): Promise<void> {
  if (await repairUnrelatedBranchIfPreserved(clonePath, branch, pat)) {
    return;
  }
  if (await refExists(clonePath, `refs/heads/${branch}`)) {
    await runGit({ args: ["checkout", branch], cwd: clonePath, pat });
    return;
  }
  if (await refExists(clonePath, `refs/remotes/origin/${branch}`)) {
    await runGit({
      args: ["checkout", "-B", branch, `refs/remotes/origin/${branch}`],
      cwd: clonePath,
      pat,
    });
    return;
  }
  await runGit({ args: ["checkout", "-B", branch], cwd: clonePath, pat });
}

export async function gitStatusPorcelain(
  clonePath: string,
  pat?: string
): Promise<string> {
  const result = await runGit({
    args: ["status", "--porcelain"],
    cwd: clonePath,
    pat,
  });
  return result.stdout.trim();
}

export async function fetchOrigin(clonePath: string, pat: string): Promise<void> {
  // --prune: branches deleted on the remote must lose their local
  // tracking refs too, or relationToOrigin compares HEAD against a
  // phantom tip forever ("behind" toward a branch that no longer
  // exists, surviving every refresh).
  await runGit({
    args: ["fetch", "--prune", "origin"],
    cwd: clonePath,
    pat,
    timeoutMs: 120_000,
  });
}

export async function currentHeadSha(clonePath: string): Promise<string | undefined> {
  try {
    return await gitRevParse(clonePath, "HEAD");
  } catch {
    return undefined;
  }
}

export async function resetCloneWorktree(
  clonePath: string,
  pat?: string
): Promise<void> {
  const sha = await currentHeadSha(clonePath);
  if (sha) {
    await gitResetHard(clonePath, "HEAD", { pat });
  }
  try {
    await gitCleanFd(clonePath);
  } catch {
    // empty repo has nothing to clean
  }
}

/**
 * Make an existing clone mirror a host branch that no longer exists
 * on the remote: HEAD on the host branch, empty index, empty
 * worktree. Local branch refs are preserved (their commits stay
 * reachable); only the disposable mirror state is cleared, so
 * read-only consumers that hash the worktree (status preview,
 * Synced indicator) stop presenting a stale checkout — or the
 * files of whatever branch HEAD happened to sit on — as remote
 * files of a branch that is gone. A later Push recreates the
 * branch and checks it out, restoring the worktree from the new
 * skeleton. Returns true when the index held entries (i.e. the
 * clear actually removed a stale checkout). Exported for tests.
 */
export async function clearCloneToEmptyRemote(
  clonePath: string,
  branch: string
): Promise<boolean> {
  const indexed = await runGit({ args: ["ls-files"], cwd: clonePath });
  const hadEntries = indexed.stdout.trim().length > 0;
  await runGit({
    args: ["symbolic-ref", "HEAD", `refs/heads/${branch}`],
    cwd: clonePath,
  });
  await runGit({ args: ["read-tree", "--empty"], cwd: clonePath });
  await runGit({ args: ["clean", "-fdx"], cwd: clonePath });
  return hadEntries;
}

export async function relationToOrigin(
  clonePath: string,
  branch: string
): Promise<GitRelation> {
  const head = await currentHeadSha(clonePath);
  let originSha: string | undefined;
  try {
    originSha = await gitRevParse(clonePath, `refs/remotes/origin/${branch}`);
  } catch (err) {
    // Only a genuinely missing ref reads as "no origin": abort/timeout/
    // corrupt-object failures propagate instead of masquerading as
    // ahead/behind/empty verdicts callers may act destructively on.
    if (err instanceof GitError && err.code === 128) {
      originSha = undefined;
    } else {
      throw err;
    }
  }

  if (!head && !originSha) {
    return "empty";
  }
  if (!originSha) {
    return "ahead";
  }
  if (!head) {
    return "behind";
  }
  if (head === originSha) {
    return "equal";
  }

  let base: string;
  try {
    const result = await runGit({
      args: ["merge-base", "HEAD", `refs/remotes/origin/${branch}`],
      cwd: clonePath,
    });
    base = result.stdout.trim();
  } catch (err) {
    // merge-base exits 1 with no merge base (genuinely diverged); every
    // other failure (abort, timeout, corrupt) propagates.
    if (err instanceof GitError && err.code === 1) {
      return "diverged";
    }
    throw err;
  }

  if (base === originSha) {
    return "ahead";
  }
  if (base === head) {
    return "behind";
  }
  return "diverged";
}

/**
 * Replay local commits (such as a deletion commit) onto origin.
 * On conflict the rebase is aborted and the clone is left on the pre-rebase commit.
 */
/** Git identity values interpolated into `-c user.name/email=` must be
 * present and free of control characters / angle brackets. */
export function assertGitIdentity(identity: {
  userName: string;
  userEmail: string;
}): void {
  for (const [label, value] of [
    ["userName", identity.userName],
    ["userEmail", identity.userEmail],
  ] as const) {
    if (
      typeof value !== "string" ||
      value.trim().length === 0 ||
      /[\u0000-\u001f\u007f<>]/.test(value)
    ) {
      throw new Error(`Invalid git ${label} for IDE Sync commits`);
    }
  }
}

export async function rebaseOntoOrigin(
  clonePath: string,
  branch: string,
  identity: { userName: string; userEmail: string },
  pat?: string
): Promise<void> {
  assertGitIdentity(identity);
  throwIfAborted();
  const preRebaseHead = await gitRevParse(clonePath, "HEAD").catch(() => undefined);
  try {
    await runGit({
      args: [
        "-c",
        `user.name=${identity.userName}`,
        "-c",
        `user.email=${identity.userEmail}`,
        // Extension commits are deliberately unsigned: a user-level
        // commit.gpgsign=true would otherwise make every sync commit
        // fail (or hang) on machines without a signing key configured.
        "-c",
        "commit.gpgsign=false",
        "rebase",
        `refs/remotes/origin/${branch}`,
      ],
      cwd: clonePath,
      pat,
    });
  } catch (err) {
    // Abort cleanup must run even when the failure cause is cancellation
    // (allowWhenAborted), and its own failure must surface instead of
    // being swallowed: reset --hard alone leaves sequencer state behind.
    // Only attempt cleanup when rebase state actually exists.
    let abortNote = "";
    const rebaseStateExists = [
      path.join(clonePath, ".git", "rebase-merge"),
      path.join(clonePath, ".git", "rebase-apply"),
    ];
    let hasRebaseState = false;
    for (const candidate of rebaseStateExists) {
      try {
        await fs.access(candidate);
        hasRebaseState = true;
        break;
      } catch {
        // not present
      }
    }
    if (hasRebaseState) {
      try {
        await runGit({
          args: ["rebase", "--abort"],
          cwd: clonePath,
          pat,
          allowWhenAborted: true,
        });
      } catch (abortErr) {
        const abortMessage =
          abortErr instanceof Error ? abortErr.message : String(abortErr);
        try {
          await runGit({
            args: ["rebase", "--quit"],
            cwd: clonePath,
            pat,
            allowWhenAborted: true,
          });
          // --quit drops sequencer state but leaves HEAD wherever the
          // replay stopped: verify against the pre-rebase HEAD and put
          // it back, so the next run never mistakes a moved HEAD for a
          // healthy clone. Unverifiable HEAD (before or after) is
          // reported loudly instead of passing silently.
          let quitNote = `rebase --abort failed (${abortMessage}); sequencer cleared with --quit`;
          if (!preRebaseHead) {
            quitNote += `; WARNING: pre-rebase HEAD could not be read, so HEAD position after --quit is unverified — verify the clone HEAD before relying on it`;
          } else {
            const headAfterQuit = await gitRevParse(clonePath, "HEAD").catch(() => undefined);
            if (headAfterQuit !== preRebaseHead) {
              try {
                await runGit({
                  args: ["reset", "--hard", preRebaseHead],
                  cwd: clonePath,
                  pat,
                  allowWhenAborted: true,
                });
                quitNote += `; HEAD had moved during the failed replay and was reset to the pre-rebase commit`;
              } catch {
                quitNote += `; WARNING: HEAD moved during the failed replay and the restore reset failed — reset the clone before relying on it`;
              }
            }
          }
          abortNote = ` (WARNING: ${quitNote})`;
        } catch (quitErr) {
          abortNote = ` (WARNING: rebase cleanup failed: abort: ${abortMessage}; quit: ${quitErr instanceof Error ? quitErr.message : String(quitErr)}; the clone may be left mid-rebase)`;
        }
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Local deletions could not be replayed onto origin (${message}). Nothing was pushed.${abortNote}`
    );
  }
}

export async function ffMergeFromOrigin(
  clonePath: string,
  branch: string,
  pat?: string
): Promise<void> {
  throwIfAborted();
  const relation = await relationToOrigin(clonePath, branch);
  if (relation === "equal" || relation === "ahead" || relation === "empty") {
    return;
  }
  if (relation === "diverged") {
    throw new Error(
      "Local clone and origin have diverged. Fix the clone manually, or use Reset to remote only if origin should overwrite this machine; Reset can delete local-only synced files."
    );
  }
  await runGit({
    args: ["merge", "--ff-only", `refs/remotes/origin/${branch}`],
    cwd: clonePath,
    pat,
  });
}

export async function resetHardToOrigin(
  clonePath: string,
  branch: string,
  pat: string
): Promise<void> {
  await fetchOrigin(clonePath, pat);
  const remoteRef = `refs/remotes/origin/${branch}`;
  if (!(await refExists(clonePath, remoteRef))) {
    const hostBranch = hostSyncBranch();
    throw new Error(
      `Remote branch origin/${branch} does not exist. After host-branch migration this repository publishes ${hostBranch}, not ${branch}.`
    );
  }
  await gitResetHard(clonePath, remoteRef, { pat });
  await gitCleanFd(clonePath);
}

async function originDefaultBranch(clonePath: string): Promise<string | undefined> {
  try {
    const result = await runGit({
      args: ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
      cwd: clonePath,
    });
    const short = result.stdout.trim();
    return short.startsWith("origin/") ? short.slice("origin/".length) : short;
  } catch {
    return undefined;
  }
}

async function remoteDefaultBranch(
  clonePath: string,
  pat?: string
): Promise<string | undefined> {
  try {
    const result = await runGit({
      args: ["ls-remote", "--symref", "origin", "HEAD"],
      cwd: clonePath,
      pat,
    });
    const match = /^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(result.stdout);
    if (match?.[1]) {
      return match[1];
    }
  } catch {
    // Fall back to the local origin/HEAD ref written by clone.
  }
  return originDefaultBranch(clonePath);
}

function isFleetHostBranch(branch: string): boolean {
  return (ALL_HOST_BRANCHES as readonly string[]).includes(branch);
}

/** Exported for tests and the push/pull guards. */
export async function readOriginDefaultBranch(
  clonePath: string,
  pat?: string
): Promise<string | undefined> {
  return remoteDefaultBranch(clonePath, pat);
}

/**
 * A new machine still has destination.branch = main (and no migration flag).
 * Adopt this IDE's host branch when origin/main is gone, or when GitHub's
 * default is already a host branch and a leftover/recreated main is not the
 * fleet branch. Persists the same migration flag Push uses.
 */
export async function maybeAdoptHostBranchWhenMainGone(
  context: vscode.ExtensionContext,
  clonePath: string,
  identity: RepoIdentity,
  pat?: string
): Promise<RepoIdentity> {
  if (identity.branch !== DEFAULT_REPO_BRANCH) {
    return identity;
  }
  const hostBranch = hostSyncBranch();
  if (hostBranch === identity.branch) {
    return identity;
  }
  // Only this IDE's host branch. Another host's ref (grok-build while this
  // machine is Devin, and the other way around) is not a stand-in for main.
  if (!(await refExists(clonePath, `refs/remotes/origin/${hostBranch}`))) {
    return identity;
  }
  const mainExists = await refExists(
    clonePath,
    `refs/remotes/origin/${identity.branch}`
  );
  if (mainExists) {
    const remoteDefault = await remoteDefaultBranch(clonePath, pat);
    if (!remoteDefault) {
      if (await anyFleetHostBranchExists(clonePath)) {
        throw new Error(
          `This repository already publishes ${hostBranch}, not ${DEFAULT_REPO_BRANCH}.`
        );
      }
      return identity;
    }
    if (remoteDefault === DEFAULT_REPO_BRANCH) {
      return identity;
    }
    if (!isFleetHostBranch(remoteDefault)) {
      return identity;
    }
  }
  const repoId = repoIdentityId(identity.owner, identity.repo);
  const { cloneHasOnlyPublishedCommits, rememberMigration } = await import(
    "./migrate-host-branch.js"
  );
  if (!(await cloneHasOnlyPublishedCommits(clonePath))) {
    // Adoption here only retargets identity and checks out the host branch.
    // It does not reclone, so unpublished local commits stay on their branch
    // and a later Push can publish them on the host branch.
    getLogger().appendLine(
      `[${new Date().toISOString()}] adopting ${hostBranch} with unpublished clone commits kept on their current branch`
    );
  }
  await rememberMigration(context, repoId, hostBranch);
  getLogger().appendLine(
    `[${new Date().toISOString()}] adopting host branch ${hostBranch} (origin/${identity.branch} is ${mainExists ? "a leftover default" : "gone"})`
  );
  return { ...identity, branch: hostBranch };
}

async function cloneHasManifest(
  clonePath: string,
  basePath: string,
  pat?: string
): Promise<boolean> {
  try {
    await runGit({
      args: ["cat-file", "-e", `HEAD:${basePath}/manifest.json`],
      cwd: clonePath,
      pat,
    });
    return true;
  } catch (err) {
    if (isMissingGitPath(err)) {
      return false;
    }
    throw err;
  }
}

function isMissingGitPath(err: unknown): boolean {
  if (!(err instanceof GitError)) {
    return false;
  }
  const text = `${err.stderr}\n${err.message}`;
  return (
    err.code === 1 ||
    /does not exist|exists on disk, but not in|bad file|invalid object name/i.test(
      text
    )
  );
}

async function worktreeHasManifest(
  clonePath: string,
  basePath: string
): Promise<boolean> {
  try {
    await fs.access(path.join(clonePath, basePath, "manifest.json"));
    return true;
  } catch {
    return false;
  }
}

/**
 * Folder whose worktree currently holds the backup. Status and other
 * read-only paths follow a leftover host folder until the next clone
 * update promotes it to `ide-sync/`.
 */
export async function resolveReadableCloneBasePath(
  clonePath: string,
  preferred: string
): Promise<string> {
  if (await worktreeHasManifest(clonePath, preferred)) {
    return preferred;
  }
  const hostPrev = previousHostRepoFolder();
  if (hostPrev !== preferred && (await worktreeHasManifest(clonePath, hostPrev))) {
    return hostPrev;
  }
  for (const legacy of LEGACY_REPO_BASE_PATHS) {
    if (
      legacy !== preferred &&
      legacy !== hostPrev &&
      (await worktreeHasManifest(clonePath, legacy))
    ) {
      return legacy;
    }
  }
  return preferred;
}

/** True when this machine already has a local clone with a backup folder. */
export async function localSyncFolderPresent(
  context: vscode.ExtensionContext
): Promise<boolean> {
  const clonePath = getSyncClonePath(context);
  if (!(await gitDirExists(clonePath))) {
    return false;
  }
  const identity = readRepoIdentity();
  const preferred = identity?.basePath || DEFAULT_REPO_BASE_PATH;
  const readable = await resolveReadableCloneBasePath(clonePath, preferred);
  return worktreeHasManifest(clonePath, readable);
}

async function mergeMissingTree(from: string, to: string): Promise<void> {
  await mergeTree(from, to, false);
}

/**
 * Richer leftover files replace overlapping stub copies. A later 3-file
 * host folder still has settings.json and extensions.json, so keeping the
 * live copy would hide the historical backup of those two files.
 */
async function mergeOverwriteTree(from: string, to: string): Promise<void> {
  await mergeTree(from, to, true);
}

async function mergeTree(
  from: string,
  to: string,
  overwrite: boolean
): Promise<void> {
  await fs.mkdir(to, { recursive: true });
  const entries = await fs.readdir(from, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) {
      await mergeTree(src, dest, overwrite);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    if (entry.name === "manifest.json" && overwrite) {
      continue;
    }
    if (!overwrite) {
      try {
        await fs.access(dest);
        continue;
      } catch {
        // dest missing
      }
    }
    await fs.copyFile(src, dest);
  }
}

function jsonObjectKeyCount(text: string): number | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    return Object.keys(parsed).length;
  } catch {
    return undefined;
  }
}

function jsonArrayLength(text: string): number | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.length : undefined;
  } catch {
    return undefined;
  }
}

async function fileRichness(abs: string, kind: "settings" | "extensions"): Promise<number> {
  try {
    const text = await fs.readFile(abs, "utf8");
    if (kind === "settings") {
      return jsonObjectKeyCount(text) ?? Buffer.byteLength(text);
    }
    return jsonArrayLength(text) ?? 0;
  } catch {
    return -1;
  }
}

/**
 * After prefix promotion, `grokbuild-user` may already hold the stub copies
 * while the richer leftover landed under `cursor-user`. Keep the richer
 * settings.json / extensions.json so the stub cannot hide the backup.
 */
async function preferRicherPrefixFile(
  fromAbs: string,
  toAbs: string,
  kind: "settings" | "extensions"
): Promise<void> {
  const fromScore = await fileRichness(fromAbs, kind);
  const toScore = await fileRichness(toAbs, kind);
  if (fromScore > toScore) {
    await fs.copyFile(fromAbs, toAbs);
    return;
  }
  if (fromScore < toScore) {
    return;
  }
  try {
    const fromSize = (await fs.stat(fromAbs)).size;
    const toSize = (await fs.stat(toAbs)).size;
    if (fromSize > toSize) {
      await fs.copyFile(fromAbs, toAbs);
    }
  } catch {
    // keep dest
  }
}

async function mergePrefixTree(from: string, to: string): Promise<void> {
  await fs.mkdir(to, { recursive: true });
  const entries = await fs.readdir(from, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) {
      await mergePrefixTree(src, dest);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    try {
      await fs.access(dest);
    } catch {
      await fs.copyFile(src, dest);
      continue;
    }
    if (entry.name === "settings.json") {
      await preferRicherPrefixFile(src, dest, "settings");
    } else if (entry.name === "extensions.json") {
      await preferRicherPrefixFile(src, dest, "extensions");
    }
  }
}

async function readFolderManifest(
  folderAbs: string
): Promise<Manifest | undefined> {
  try {
    const raw = await fs.readFile(path.join(folderAbs, "manifest.json"), "utf8");
    const parsed = JSON.parse(raw) as Manifest;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    if (!parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) {
      parsed.files = {};
    }
    parsed.files = canonicalManifestFiles(parsed.files);
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * Like readFolderManifest, but fail-closed when a manifest.json file
 * exists yet cannot be parsed/read: treating a torn manifest as
 * "no manifest" lets promotion attest over a foreign-host folder and
 * unblocks push/pull host gating against the wrong prefixes.
 */
/**
 * Read a manifest without ever following a swapped-in link.
 * POSIX offers O_NOFOLLOW at open; Windows does not, so there the
 * read is verified after the fact: a re-lstat must still show a
 * regular non-link file with the same identity/size the opened
 * handle reported.
 */
async function readManifestTextNoFollow(manifestPath: string): Promise<string> {
  const { constants } = await import("node:fs");
  const hasNoFollow = typeof constants.O_NOFOLLOW === "number";
  const flags =
    constants.O_RDONLY | (hasNoFollow ? constants.O_NOFOLLOW : 0);
  const handle = await fs.open(manifestPath, flags);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error(`Manifest is not a regular file: ${manifestPath}`);
    }
    const text = (await handle.readFile()).toString("utf8");
    if (!hasNoFollow) {
      const lst = await fs.lstat(manifestPath);
      if (
        lst.isSymbolicLink() ||
        !lst.isFile() ||
        lst.dev !== st.dev ||
        (lst.ino !== 0 && st.ino !== 0 && lst.ino !== st.ino) ||
        lst.size !== st.size
      ) {
        throw new Error(`Manifest changed during read: ${manifestPath}`);
      }
    }
    return text;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readUsableFolderManifest(
  folderAbs: string
): Promise<Manifest | undefined> {
  const manifestPath = path.join(folderAbs, "manifest.json");
  const unreadableError = (): Error =>
    new Error(
      `Sync folder manifest is present but unreadable: ${manifestPath}. Fix or delete manifest.json in that folder, then retry.`
    );
  let lst: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    lst = await fs.lstat(manifestPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // Genuinely absent: no manifest to gate on. Any other stat failure
    // (EACCES/EBUSY...) leaves presence unproven — fail closed with a
    // distinct error instead of treating the folder as manifest-less.
    if (code === "ENOENT" || code === "ENOTDIR") {
      return undefined;
    }
    throw new Error(
      `Sync folder manifest could not be checked (${code ?? "unknown error"}): ${manifestPath}. Fix permissions on that folder or remove manifest.json, then retry.`
    );
  }
  // A symlinked (or non-file) manifest.json is never usable: later
  // attestation writes would follow the link and clobber the target
  // outside the clone.
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw unreadableError();
  }
  let raw: string;
  try {
    raw = await readManifestTextNoFollow(manifestPath);
  } catch {
    throw unreadableError();
  }
  let parsed: Manifest;
  try {
    parsed = JSON.parse(raw) as Manifest;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("manifest is not an object");
    }
  } catch {
    throw unreadableError();
  }
  if (
    !parsed.files ||
    typeof parsed.files !== "object" ||
    Array.isArray(parsed.files)
  ) {
    parsed.files = {};
  }
  parsed.files = canonicalManifestFiles(parsed.files);
  return parsed;
}

async function writeFolderManifest(
  folderAbs: string,
  manifest: Manifest
): Promise<void> {
  await fs.mkdir(folderAbs, { recursive: true });
  // The folder itself must be a real directory, never a link: writing
  // inside a junctioned folder would land the manifest outside the
  // clone wherever the link points.
  const folderLst = await fs.lstat(folderAbs).catch(() => undefined);
  if (folderLst?.isSymbolicLink()) {
    throw new Error(
      `Refusing to write manifest inside a symlinked folder: ${folderAbs}. Replace the link with a real directory, then retry.`
    );
  }
  const manifestPath = path.join(folderAbs, "manifest.json");
  try {
    if ((await fs.lstat(manifestPath)).isSymbolicLink()) {
      throw new Error(
        `Refusing to write manifest through a symlink: ${manifestPath}. Replace the link with a regular file, then retry.`
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("Refusing to write manifest")) {
      throw err;
    }
    // Absent: writing a fresh regular file below is safe.
  }
  // Atomic temp+rename: a crash mid-write can never leave a torn
  // manifest, and a link swapped in after the check above is REPLACED
  // by the rename instead of followed.
  await writeAtomicFile(
    manifestPath,
    Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
    async (p) => {
      await fs.mkdir(path.dirname(p), { recursive: true });
    }
  );
}

function isHostlessManifest(manifest: Manifest | undefined): boolean {
  if (manifest === undefined) {
    return false;
  }
  const host = manifest.host as unknown;
  return (
    host === undefined ||
    host === null ||
    (typeof host === "string" && host.trim() === "")
  );
}

/**
 * True when a folder holds nothing but manifest/placeholder files.
 * Fail-closed walk on purpose: listFilesRecursive silently skips
 * symlinks and unreadable subtrees, which would read a folder with
 * hidden real content as placeholders-only and let the heal stamp a
 * host over it. Any link, special entry, or unreadable directory
 * reads false here. Placeholder matching folds case only on
 * case-folding filesystems, and `.gitkeep` counts at any depth.
 */
async function folderHasOnlyPlaceholders(abs: string): Promise<boolean> {
  let rootLst: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    rootLst = await fs.lstat(abs);
  } catch {
    return false;
  }
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    return false;
  }
  const rels: string[] = [];
  const walk = async (dir: string, relBase: string): Promise<boolean> => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        return false;
      }
      if (entry.isDirectory()) {
        if (!(await walk(path.join(dir, entry.name), rel))) {
          return false;
        }
      } else if (entry.isFile()) {
        rels.push(rel);
      } else {
        return false;
      }
    }
    return true;
  };
  if (!(await walk(abs, ""))) {
    return false;
  }
  const folds = platformFoldsCase();
  return rels.every((rel) => {
    const cmpRel = folds ? rel.toLowerCase() : rel;
    const base = cmpRel.split("/").pop() ?? "";
    return cmpRel === "manifest.json" || base === ".gitkeep";
  });
}

/**
 * Self-heal a hostless placeholder manifest this extension itself wrote
 * (pre-fix attestation of .gitkeep-only branches stamped no host):
 * stamp the active host instead of bricking every sync with a guard
 * whose advice the user cannot act on. Hostless manifests over real
 * sync content (attested files, or any non-placeholder entry) stay
 * blocked.
 */
async function healHostlessPlaceholderManifest(
  folderAbs: string,
  manifest: Manifest
): Promise<boolean> {
  const host = activeManifestHost();
  if (!host || !isHostlessManifest(manifest)) {
    return false;
  }
  // A manifest attesting real files is a genuine legacy backup, never
  // a placeholder artifact — even over a placeholders-only folder the
  // heal must not rewrite its file table's authority.
  if (Object.keys(manifest.files ?? {}).length > 0) {
    return false;
  }
  if (!(await folderHasOnlyPlaceholders(folderAbs))) {
    return false;
  }
  manifest.host = host;
  await writeFolderManifest(folderAbs, manifest);
  getLogger().appendLine(
    `[${new Date().toISOString()}] Stamped active host on placeholder manifest: ${folderAbs}`
  );
  return true;
}

/**
 * Copy leftover manifest entries for files that landed in the canonical
 * folder. Live host entries stay; missing leftover files would otherwise
 * fail pull closed because the stub manifest does not attest them.
 */
async function mergeMissingManifestEntries(
  fromAbs: string,
  toAbs: string,
  overwrite = false
): Promise<void> {
  const source = await readFolderManifest(fromAbs);
  if (!source) {
    return;
  }
  const dest =
    (await readFolderManifest(toAbs)) ??
    ({
      schemaVersion: 1,
      syncProfileName: source.syncProfileName ?? "default",
      createdAt: source.createdAt ?? new Date().toISOString(),
      sourceMachineId: source.sourceMachineId ?? "",
      sourceOS: source.sourceOS ?? (process.platform as Manifest["sourceOS"]),
      host: source.host,
      files: {},
    } satisfies Manifest);
  let changed = false;
  for (const [key, entry] of Object.entries(source.files)) {
    if (dest.files[key] && !overwrite) {
      continue;
    }
    dest.files[key] = entry;
    changed = true;
  }
  if (changed || !(await worktreeHasManifest(path.dirname(toAbs), path.basename(toAbs)))) {
    await writeFolderManifest(toAbs, dest);
  }
}

async function attestCanonicalCloneManifest(
  clonePath: string,
  basePath: string
): Promise<void> {
  const baseAbs = path.join(clonePath, basePath);
  const existingManifest = await readFolderManifest(baseAbs);
  if (existingManifest === undefined && activeManifestHost() === undefined) {
    // Unsupported host: never persist a fresh hostless manifest (it
    // reads as a legacy Grok Build backup and blocks other hosts).
    throw new Error(
      "IDE Sync: this host is unsupported, so no host-attested manifest can be created. Refusing to write a hostless manifest."
    );
  }
  const dest =
    existingManifest ??
    ({
      schemaVersion: 1,
      syncProfileName: "default",
      createdAt: new Date().toISOString(),
      sourceMachineId: "",
      sourceOS: process.platform as Manifest["sourceOS"],
      // A freshly attested manifest must name the active host: a hostless
      // manifest reads as a legacy Grok Build backup and blocks every
      // Devin/Antigravity run against this clone. Pre-existing hostless
      // manifests are left untouched (they may be genuine legacy backups).
      host: activeManifestHost(),
      files: {},
    } satisfies Manifest);
  dest.files = canonicalManifestFiles(dest.files);
  const files = await listFilesRecursive(baseAbs);
  const { gistFileNameToSyncKey } = await import("./paths.js");
  const { isLegacyDashedRelative } = await import("./remote/path-map.js");
  let changed = false;
  for (const abs of files) {
    const rel = path.relative(baseAbs, abs).split(path.sep).join("/");
    // `.gitkeep` placeholders (e.g. empty host branches) are not sync
    // content at ANY depth: attesting one would manufacture a
    // manifest — and, for non-Grok hosts, a permanent
    // hostless-manifest block — out of an otherwise empty placeholder
    // branch.
    const baseName = rel.split("/").pop() ?? "";
    if (
      !rel ||
      rel === "manifest.json" ||
      baseName.toLowerCase() === ".gitkeep"
    ) {
      continue;
    }
    // Dashed root files attest under their NESTED sync key: manifest
    // keys are nested-form everywhere else, and a dashed-form entry
    // would never match a nested lookup on read.
    const key = canonicalizeSyncKeyCase(
      !rel.includes("/") && isLegacyDashedRelative(rel)
        ? gistFileNameToSyncKey(rel)
        : rel
    );
    const existing = dest.files[key];
    const buf = await fs.readFile(abs);
    // Entries stored base64 attest the DECODED bytes. Rewriting the
    // checksum over the stored base64 text (and dropping `encoding`)
    // would make the next pull write base64 text over the local file
    // as if it were the binary content. Preserve `encoding` only
    // when the stored bytes still round-trip as canonical base64.
    const storedText = buf.toString("utf8").trim();
    const decoded =
      existing?.encoding === "base64" &&
      Buffer.from(storedText, "base64").toString("base64") === storedText
        ? Buffer.from(storedText, "base64")
        : buf;
    const checksum = computeChecksum(decoded);
    if (
      existing &&
      typeof existing.checksum === "string" &&
      existing.checksum === checksum &&
      existing.sizeBytes === decoded.length
    ) {
      continue;
    }
    const entry: ManifestFileEntry = {
      checksum,
      sizeBytes: decoded.length,
      ...(decoded !== buf ? { encoding: "base64" as const } : {}),
    };
    dest.files[key] = entry;
    changed = true;
  }
  if (changed) {
    await writeFolderManifest(baseAbs, dest);
  }
}

/**
 * Sync keys still stored on HEAD under leftover folders other than this
 * host's previous live folder. Those files are the historical backup a
 * stub `cursor-sync` / `devin-sync` / `antigravity-sync` must not hide.
 */
export async function listHeadRicherLeftoverSyncKeys(
  clonePath: string,
  pat?: string
): Promise<Set<string>> {
  const keys = new Set<string>();
  try {
    await gitRevParse(clonePath, "HEAD");
  } catch {
    return keys;
  }
  const hostPrev = previousHostRepoFolder();
  for (const legacy of LEGACY_REPO_BASE_PATHS) {
    if (legacy === hostPrev) {
      continue;
    }
    let listed: { stdout: string };
    try {
      listed = await runGit({
        args: ["ls-tree", "-r", "--name-only", "HEAD", legacy],
        cwd: clonePath,
        pat,
      });
    } catch (err) {
      if (isMissingGitPath(err)) {
        continue;
      }
      throw err;
    }
    const prefix = `${legacy}/`;
    for (const line of listed.stdout.split(/\r?\n/)) {
      const rel = line.trim();
      if (
        !rel.startsWith(prefix) ||
        rel.endsWith("/manifest.json") ||
        rel === `${legacy}/manifest.json`
      ) {
        continue;
      }
      keys.add(canonicalSyncKey(rel.slice(prefix.length)));
    }
  }
  return keys;
}

async function pathTrackedOrPresent(
  clonePath: string,
  relPath: string,
  pat?: string
): Promise<boolean> {
  if (await dirExists(path.join(clonePath, relPath))) {
    return true;
  }
  try {
    const listed = await runGit({
      args: ["ls-files", "--", relPath],
      cwd: clonePath,
    });
    if (listed.stdout.trim()) {
      return true;
    }
  } catch {
    // Fall through to HEAD.
  }
  try {
    await runGit({
      args: ["cat-file", "-e", `HEAD:${relPath}`],
      cwd: clonePath,
      pat,
    });
    return true;
  } catch (err) {
    if (isMissingGitPath(err)) {
      return false;
    }
    throw err;
  }
}

async function anyFleetHostBranchExists(clonePath: string): Promise<boolean> {
  for (const branch of ALL_HOST_BRANCHES) {
    if (await refExists(clonePath, `refs/remotes/origin/${branch}`)) {
      return true;
    }
  }
  return false;
}

export async function originHasFleetHostBranch(
  clonePath: string
): Promise<boolean> {
  return anyFleetHostBranchExists(clonePath);
}

function isSafeRepoFolderName(name: string): boolean {
  return (
    name.length > 0 &&
    !name.includes("/") &&
    !name.includes("\\") &&
    name !== "." &&
    name !== ".." &&
    name !== ".git"
  );
}

async function legacyFoldersToPromote(
  clonePath: string,
  pat?: string
): Promise<string[]> {
  const names = new Set<string>(LEGACY_REPO_BASE_PATHS);
  const saved = readSavedDestinationPath();
  if (saved) {
    const normalized = normalizeBasePath(saved);
    if (
      isSafeRepoFolderName(normalized) &&
      normalized !== DEFAULT_REPO_BASE_PATH
    ) {
      names.add(normalized);
    }
  }
  const hostPrev = previousHostRepoFolder();
  names.add(hostPrev);
  const ordered = [
    hostPrev,
    ...[...names].filter((name) => name !== hostPrev),
  ];
  const found: string[] = [];
  for (const name of ordered) {
    if (
      (await cloneHasManifest(clonePath, name, pat)) ||
      (await worktreeHasManifest(clonePath, name))
    ) {
      found.push(name);
    }
  }
  return found;
}

async function countCloneFolderFiles(
  clonePath: string,
  folder: string,
  pat?: string
): Promise<number> {
  try {
    const listed = await runGit({
      args: ["ls-tree", "-r", "--name-only", "HEAD", folder],
      cwd: clonePath,
      pat,
    });
    return listed.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(
        (line) =>
          line.length > 0 &&
          line !== `${folder}/manifest.json` &&
          !line.endsWith("/manifest.json")
      ).length;
  } catch {
    return 0;
  }
}

function pickPrimaryLegacyFolder(found: readonly string[]): string | undefined {
  const hostPrev = previousHostRepoFolder();
  if (found.includes(hostPrev)) {
    return hostPrev;
  }
  const saved = readSavedDestinationPath();
  if (saved) {
    const normalized = normalizeBasePath(saved);
    if (found.includes(normalized)) {
      return normalized;
    }
  }
  if (found.includes("sync-data")) {
    return "sync-data";
  }
  return found[0];
}

/**
 * Every host branch publishes `ide-sync/`. If this clone still has a legacy
 * folder (`sync-data`, `cursor-sync`, `devin-sync`, `antigravity-sync`),
 * merge it into `ide-sync` so the next Push writes the uniform layout.
 * The live host folder wins on overlapping files unless a leftover folder
 * is richer. A richer leftover such as `sync-data` replaces overlapping
 * stub copies and also contributes files the host folder does not have,
 * so a later 3-file `cursor-sync` cannot hide the full historical backup
 * of settings, extensions, skills, hooks, or MCP.
 */
export async function maybeDiscoverDestinationPath(
  clonePath: string,
  identity: RepoIdentity,
  pat?: string
): Promise<RepoIdentity> {
  const canonical = DEFAULT_REPO_BASE_PATH;
  const legacyFolders = await legacyFoldersToPromote(clonePath, pat);
  const folderCounts = new Map<string, number>();
  for (const name of legacyFolders) {
    folderCounts.set(name, await countCloneFolderFiles(clonePath, name, pat));
  }
  const primaryLegacy = pickPrimaryLegacyFolder(legacyFolders);
  const primaryCount = primaryLegacy ? (folderCounts.get(primaryLegacy) ?? 0) : 0;
  const richerLeftovers = legacyFolders.filter(
    (name) => name !== primaryLegacy && (folderCounts.get(name) ?? 0) > primaryCount
  );
  const canonicalAbs = path.join(clonePath, canonical);
  const canonicalHasManifest =
    (await cloneHasManifest(clonePath, canonical, pat)) ||
    (await worktreeHasManifest(clonePath, canonical));
  const canonicalReady = canonicalHasManifest || (await dirExists(canonicalAbs));
  const materialize = [canonical, ...legacyFolders];
  await setSparseCheckout(clonePath, [...new Set(materialize)], pat);
  // Host guard BEFORE any promotion mutation (rename/merge/rm/attest):
  // a clone whose canonical manifest belongs to another host — or, when
  // the canonical folder has no manifest yet, whose primary legacy backup
  // manifest does — is refused here instead of being promoted first and
  // blocked afterwards by the push/pull guard. Sparse materialization
  // above is git-tracked state only; no tracked file has been touched.
  // A correct canonical manifest does not bless foreign leftovers either:
  // every legacy folder merge/rm below must pass the guard on its own
  // manifest, so a foreign leftover with a blocking manifest stops the
  // sync until it is removed from the clone deliberately.
  const activeHost = activeSyncHostKind();
  const canonicalManifest = await readUsableFolderManifest(canonicalAbs);
  const canonicalBlock = manifestHostBlockReason(canonicalManifest, activeHost);
  if (canonicalBlock) {
    // Placeholder self-heal: a hostless manifest over a folder holding
    // only placeholders is this extension's own pre-fix artifact.
    const healed =
      canonicalManifest !== undefined &&
      (await healHostlessPlaceholderManifest(canonicalAbs, canonicalManifest));
    if (!healed) {
      throw new Error(canonicalBlock);
    }
  }
  // Every legacy folder promotion merges or removes below must pass
  // the host guard on its own manifest: a correct canonical manifest
  // does not bless a foreign leftover folder (e.g. devin-sync on a
  // Grok branch) that merge/rm would fold into ide-sync.
  for (const legacy of new Set([...legacyFolders, ...LEGACY_REPO_BASE_PATHS])) {
    const legacyAbs = path.join(clonePath, legacy);
    if (!(await dirExists(legacyAbs)) && !(await worktreeHasManifest(clonePath, legacy))) {
      continue;
    }
    const legacyManifest = await readUsableFolderManifest(legacyAbs);
    const legacyBlock = manifestHostBlockReason(legacyManifest, activeHost);
    if (legacyBlock) {
      // Same placeholder self-heal as the canonical folder, for ANY
      // legacy folder: the heal's own fail-closed criteria (hostless
      // manifest, empty file table, placeholders-only tree) already
      // restrict it to this extension's pre-fix attestation artifact,
      // so folder identity must not gate it — a Devin branch whose
      // only folder is `sync-data` would otherwise stay bricked.
      const healed =
        legacyManifest !== undefined &&
        (await healHostlessPlaceholderManifest(legacyAbs, legacyManifest));
      if (!healed) {
        throw new Error(legacyBlock);
      }
    }
  }
  let promotedByRename = false;
  if (!canonicalReady && primaryLegacy) {
    const legacyAbs = path.join(clonePath, primaryLegacy);
    if (!(await dirExists(legacyAbs))) {
      // Detected in the HEAD tree (cloneHasManifest) but not materialized
      // on disk: `git sparse-checkout set` above assumes index == HEAD, so
      // it does not repopulate an empty/stale index (e.g. after the probe
      // path cleared the mirror with clearCloneToEmptyRemote). A hard
      // reset repopulates index + worktree from HEAD respecting the
      // sparse patterns just set (legacy folder included).
      await resetCloneWorktree(clonePath, pat).catch(() => undefined);
    }
    if (await dirExists(legacyAbs)) {
      try {
        await fs.rename(legacyAbs, canonicalAbs);
        promotedByRename = true;
        getLogger().appendLine(
          `[${new Date().toISOString()}] promoted legacy sync folder ${primaryLegacy} to ${canonical}`
        );
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
        getLogger().appendLine(
          `[${new Date().toISOString()}] WARN legacy sync folder ${primaryLegacy} vanished before rename promotion; skipping rename (content remains in git history under ${primaryLegacy}/)`
        );
      }
    } else {
      getLogger().appendLine(
        `[${new Date().toISOString()}] WARN legacy sync folder ${primaryLegacy} detected in HEAD but not materialized on disk; skipping rename promotion (content remains in git history under ${primaryLegacy}/)`
      );
    }
  }
  if (!promotedByRename) {
    await fs.mkdir(canonicalAbs, { recursive: true });
    // The canonical folder (when present) is the live published layout, so
    // the primary legacy folder merges missing-only — including when the
    // primary is a sole leftover that is not this host's previous folder.
    // Skipping it here would strand its files: the folder is rm'd below
    // while only its manifest entries were carried over.
    const mergeFrom = primaryLegacy;
    if (mergeFrom) {
      const from = path.join(clonePath, mergeFrom);
      if (await dirExists(from)) {
        await mergeMissingTree(from, canonicalAbs);
        await mergeMissingManifestEntries(from, canonicalAbs);
        getLogger().appendLine(
          `[${new Date().toISOString()}] merged legacy sync folder ${mergeFrom} into ${canonical}`
        );
      }
    }
  }
  for (const extra of richerLeftovers) {
    const from = path.join(clonePath, extra);
    if (await dirExists(from)) {
      await mergeOverwriteTree(from, canonicalAbs);
      await mergeMissingManifestEntries(from, canonicalAbs, true);
      getLogger().appendLine(
        `[${new Date().toISOString()}] merged richer leftover sync folder ${extra} into ${canonical}`
      );
    }
  }
  if (primaryLegacy && canonicalReady) {
    const from = path.join(clonePath, primaryLegacy);
    if (await dirExists(from)) {
      await mergeMissingManifestEntries(from, canonicalAbs);
    }
  }
  for (const legacy of new Set([...legacyFolders, ...LEGACY_REPO_BASE_PATHS])) {
    await fs.rm(path.join(clonePath, legacy), { recursive: true, force: true });
  }
  await setSparseCheckout(clonePath, [canonical], pat);
  // Grok Build prefix promotion is cursor-host work: on Devin/Antigravity
  // branches cursor-user/ trees are foreign leftovers (allowlist-inert and
  // mirror-deleted on push), never renamed into this host's layout.
  if (activeHost === "cursor") {
    await promoteLegacyGrokBuildPrefixes(clonePath, canonical);
  }
  await attestCanonicalCloneManifest(clonePath, canonical);
  return { ...identity, basePath: canonical };
}

export async function rediscoverCloneLayout(
  clonePath: string,
  identity: RepoIdentity,
  pat?: string
): Promise<RepoIdentity> {
  return maybeDiscoverDestinationPath(clonePath, identity, pat);
}

async function promoteLegacyGrokBuildPrefixes(
  clonePath: string,
  basePath: string
): Promise<void> {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["cursor-user", "grokbuild-user"],
    ["dot-cursor", "dot-grokbuild"],
  ];
  for (const [legacy, canonical] of pairs) {
    const from = path.join(clonePath, basePath, legacy);
    const to = path.join(clonePath, basePath, canonical);
    try {
      await fs.access(from);
    } catch {
      continue;
    }
    if (await dirExists(to)) {
      await mergePrefixTree(from, to);
      await fs.rm(from, { recursive: true, force: true });
    } else {
      try {
        await fs.rename(from, to);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
        getLogger().appendLine(
          `[${new Date().toISOString()}] WARN legacy prefix folder ${legacy} vanished before rename; skipping (content remains in git history)`
        );
      }
    }
  }
}

async function assertHostBranchAdopted(
  clonePath: string,
  identity: RepoIdentity,
  pat?: string
): Promise<void> {
  if (identity.branch !== DEFAULT_REPO_BRANCH) {
    return;
  }
  const remoteDefault = await remoteDefaultBranch(clonePath, pat);
  if (!remoteDefault && (await anyFleetHostBranchExists(clonePath))) {
    throw new Error(
      `This repository already publishes ${hostSyncBranch()}, not ${DEFAULT_REPO_BRANCH}.`
    );
  }
  if (
    remoteDefault &&
    remoteDefault !== DEFAULT_REPO_BRANCH &&
    isFleetHostBranch(remoteDefault)
  ) {
    throw new Error(
      `This repository already publishes ${hostSyncBranch()}, not ${DEFAULT_REPO_BRANCH}.`
    );
  }
}

export async function hasNestedSyncFiles(
  clonePath: string,
  basePath: string
): Promise<boolean> {
  const roots = SYNC_KEY_PREFIXES.map((prefix) =>
    path.join(clonePath, ...basePath.split("/"), prefix.slice(0, -1))
  );
  for (const root of roots) {
    try {
      const files = await listFilesRecursive(root);
      if (files.length > 0) {
        return true;
      }
    } catch {
      // missing dir
    }
  }
  return false;
}

async function listFilesRecursive(absDir: string): Promise<string[]> {
  const files: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git") {
          continue;
        }
        await walk(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  }
  await walk(absDir);
  return files;
}

async function initEmptyClone(
  clonePath: string,
  identity: RepoIdentity
): Promise<void> {
  await fs.mkdir(clonePath, { recursive: true });
  await runGit({ args: ["init", "-b", identity.branch], cwd: clonePath });
  await runGit({
    args: ["remote", "add", "origin", githubHttpsUrl(identity.owner, identity.repo)],
    cwd: clonePath,
  });
  await configureCloneLocal(clonePath);
}

/** Exported for tests. */
export async function cloneNonEmpty(
  clonePath: string,
  identity: RepoIdentity,
  pat: string
): Promise<void> {
  const parent = path.dirname(clonePath);
  await fs.mkdir(parent, { recursive: true });
  // core.autocrlf=false must apply to the clone's own initial checkout: the
  // persistent config is only written afterwards by configureCloneLocal, so a
  // machine with global autocrlf=true would otherwise materialize root files
  // (README.md) as CRLF and leave them permanently "modified" — which then
  // blocks the branch checkout below when the target branch touches them.
  await runGit({
    args: [
      "-c",
      "core.autocrlf=false",
      "clone",
      "--filter=blob:none",
      "--sparse",
      githubHttpsUrl(identity.owner, identity.repo),
      clonePath,
    ],
    pat,
    timeoutMs: 180_000,
  });
  await configureCloneLocal(clonePath);
  await setSparseCheckout(clonePath, identity.basePath, pat);
  await checkoutBranch(clonePath, identity.branch, pat);
}

function originMatches(url: string | undefined, identity: RepoIdentity): boolean {
  if (!url) {
    return false;
  }
  const expected = normalizeGithubRemoteUrl(githubHttpsUrl(identity.owner, identity.repo));
  return normalizeGithubRemoteUrl(url) === expected;
}

export async function ensureSyncClone(
  context: vscode.ExtensionContext,
  pat: string,
  options?: { createMissingBranch?: boolean }
): Promise<EnsuredClone> {
  let identity = await loadRepoIdentity(context);
  if (!identity) {
    throw new Error("Repository destination is not configured (owner/name).");
  }

  await clearCompletedFileSyncOnIdentityChange(context, identity);

  const clonePath = getSyncClonePath(context);
  const logger = getLogger();
  const heads = await remoteLsHeads(identity, pat);
  let empty = heads.length === 0;
  if (!empty && !lsHeadsContainBranch(heads, identity.branch)) {
    if (options?.createMissingBranch) {
      await recreateMissingHostBranch(identity, pat);
    } else {
      // No recreation allowed on this path (probe/pull): report the
      // clone as empty so callers refuse instead of acting on stale
      // local state (a Pull must never mirror-delete toward a branch
      // that no longer exists remotely).
      empty = true;
    }
  }

  const hasGit = await gitDirExists(clonePath);
  const existingOrigin = hasGit ? await originUrl(clonePath) : undefined;
  const mustReclone = !hasGit || !originMatches(existingOrigin, identity);

  if (mustReclone) {
    if (await dirExists(clonePath)) {
      logger.appendLine(
        `[${new Date().toISOString()}] Replacing sync clone at ${clonePath}`
      );
      await fs.rm(clonePath, { recursive: true, force: true });
    }
    await mutateSyncState(context, (state) =>
      state?.completedFileSync
        ? { ...state, completedFileSync: false, cloneIdentity: undefined }
        : undefined
    );
    if (empty) {
      await initEmptyClone(clonePath, identity);
      return { clonePath, identity, empty: true };
    }
    await cloneNonEmpty(clonePath, identity, pat);
    const requestedBranch = identity.branch;
    identity = await maybeAdoptHostBranchWhenMainGone(
      context,
      clonePath,
      identity,
      pat
    );
    if (identity.branch !== requestedBranch) {
      await checkoutBranch(clonePath, identity.branch, pat);
    }
    identity = await maybeDiscoverDestinationPath(clonePath, identity, pat);
    await setSparseCheckout(clonePath, identity.basePath, pat);
    await assertHostBranchAdopted(clonePath, identity, pat);
    await clearCompletedFileSyncOnIdentityChange(context, identity);
    return { clonePath, identity, empty: false };
  }

  await configureCloneLocal(clonePath);

  // Fetch (with prune) even when reporting empty, so a deleted remote
  // branch loses its stale tracking ref instead of haunting relations.
  await fetchOrigin(clonePath, pat);
  if (empty) {
    // The host branch is gone remotely: mirror that locally too.
    // Returning empty with the old checkout still in place made
    // read-only consumers (status preview, Synced indicator) hash
    // the stale worktree and present its files as remote files of
    // the deleted branch.
    const cleared = await clearCloneToEmptyRemote(
      clonePath,
      identity.branch
    );
    if (cleared) {
      logger.appendLine(
        `[${new Date().toISOString()}] Cleared stale clone checkout: remote branch ${identity.branch} no longer exists`
      );
    }
    return { clonePath, identity, empty: true };
  }

  identity = await maybeAdoptHostBranchWhenMainGone(
    context,
    clonePath,
    identity,
    pat
  );
  await checkoutBranch(clonePath, identity.branch, pat);
  identity = await maybeDiscoverDestinationPath(clonePath, identity, pat);
  await setSparseCheckout(clonePath, identity.basePath, pat);
  await assertHostBranchAdopted(clonePath, identity, pat);
  await clearCompletedFileSyncOnIdentityChange(context, identity);
  return { clonePath, identity, empty: false };
}

export async function commitCloneChanges(options: {
  clonePath: string;
  basePath: string;
  userName: string;
  userEmail: string;
}): Promise<boolean> {
  assertGitIdentity(options);
  throwIfAborted();
  const candidates = [options.basePath, ...LEGACY_REPO_BASE_PATHS];
  const addPaths: string[] = [];
  const removePaths: string[] = [];
  for (const candidate of candidates) {
    if (await dirExists(path.join(options.clonePath, candidate))) {
      addPaths.push(candidate);
      continue;
    }
    if (await pathTrackedOrPresent(options.clonePath, candidate)) {
      removePaths.push(candidate);
    }
  }
  const stagedPaths = [...addPaths, ...removePaths];
  if (stagedPaths.length === 0) {
    return false;
  }
  if (addPaths.length > 0) {
    await runGit({
      args: ["add", "-A", "--sparse", "--", ...addPaths],
      cwd: options.clonePath,
    });
  }
  for (const legacy of removePaths) {
    // Sparse clones keep deleted legacy folders as skip-worktree index
    // entries. `git add` then fails with "pathspec did not match"; `git rm
    // --sparse --cached` stages the deletion so the next Push can drop them.
    await runGit({
      args: [
        "rm",
        "-r",
        "--sparse",
        "--cached",
        "--ignore-unmatch",
        "--",
        legacy,
      ],
      cwd: options.clonePath,
    });
  }
  const status = await runGit({
    args: ["status", "--porcelain", "--", ...stagedPaths],
    cwd: options.clonePath,
  });
  if (!status.stdout.trim()) {
    return false;
  }
  const host = os.hostname();
  const message = `ide-sync: sync from ${host}`;
  await runGit({
    args: [
      "-c",
      `user.name=${options.userName}`,
      "-c",
      `user.email=${options.userEmail}`,
      // Unsigned on purpose (see rebaseOntoOrigin): user-level
      // commit.gpgsign=true must not break or hang sync commits.
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      message,
    ],
    cwd: options.clonePath,
  });
  return true;
}

function isNonFastForwardPush(err: GitError): boolean {
  const text = `${err.message}\n${err.stderr}\n${err.stdout}`;
  return /non-fast-forward|\[rejected\]/i.test(text);
}

export async function pushClone(options: {
  clonePath: string;
  branch: string;
  pat: string;
  setUpstream: boolean;
}): Promise<void> {
  throwIfAborted();
  // git push has no --ff-only (that flag is merge/pull). Default push already
  // refuses non-fast-forward updates; never pass --force.
  const args = options.setUpstream
    ? ["push", "-u", "origin", options.branch]
    : ["push", "origin", options.branch];
  try {
    await runGit({
      args,
      cwd: options.clonePath,
      pat: options.pat,
      timeoutMs: 180_000,
    });
  } catch (err) {
    if (err instanceof GitError && isNonFastForwardPush(err)) {
      throw new Error(
        `git push rejected (fast-forward only): ${err.message}`
      );
    }
    throw err;
  }
}

export function divergedMessage(): string {
  return "Local clone and origin have diverged. Open the clone and repair git manually, or use Reset to remote only if origin should overwrite this machine; Reset can delete local-only synced files. Force-push is not available.";
}

export function originAheadMessage(): string {
  return "Origin is ahead of this machine. Use Sync Now to download remote updates without deleting local-only synced files, or Pull to fully mirror the remote.";
}

export const PENDING_CLONE_RESET_KEY = "cursorSync.pendingCloneReset";

export type PendingCloneReset = {
  clonePath: string;
  sha: string;
};

export async function persistPendingCloneReset(
  context: vscode.ExtensionContext,
  marker: PendingCloneReset
): Promise<void> {
  await context.globalState.update(PENDING_CLONE_RESET_KEY, marker);
}

export async function clearPendingCloneReset(
  context: vscode.ExtensionContext
): Promise<void> {
  await context.globalState.update(PENDING_CLONE_RESET_KEY, undefined);
}

export async function restorePendingCloneResetIfAny(
  context: vscode.ExtensionContext
): Promise<void> {
  const marker = context.globalState.get<PendingCloneReset>(PENDING_CLONE_RESET_KEY);
  if (!marker?.clonePath || !marker.sha) {
    return;
  }
  try {
    await gitResetHard(marker.clonePath, marker.sha);
    getLogger().appendLine(
      `[${new Date().toISOString()}] Restored clone to pending SHA ${marker.sha}`
    );
    await clearPendingCloneReset(context);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const permanent =
      /unknown revision|bad object|does not exist|not a git repository/i.test(msg);
    getLogger().appendLine(
      `[${new Date().toISOString()}] Pending clone reset failed: ${msg}${permanent ? " (permanent; clearing marker)" : " (marker kept for next activation)"}`
    );
    if (permanent) {
      await clearPendingCloneReset(context);
    }
  }
}

/**
 * Staged-deletion recovery marker: written when a Sync Now run aborts (or a
 * compensating clone reset fails) after deletions were staged as a commit
 * ahead of origin. Every trigger replays it through
 * replayStagedAbortMarkerIfNeeded before touching the clone with a push,
 * so the phantom commit can never be published by a later manual/scheduled
 * operation that never saw the abort.
 */
export const STAGED_ABORT_MARKER_KEY = "ideSync.stagedAbortMarker";

export type StagedAbortMarker = {
  clonePath: string;
  /** Full SHA the clone must reset to (the pre-stage commit). */
  preSha: string;
  /** Full SHA of the staged-deletion commit itself, when resolvable. */
  phantomSha?: string;
  branch?: string;
  basePath?: string;
  owner?: string;
  repo?: string;
};

const STAGED_SHA_RE = /^[0-9a-f]{40,64}$/i;

function sameSha(a?: string, b?: string): boolean {
  return Boolean(a && b) && a!.toLowerCase() === b!.toLowerCase();
}

export async function persistStagedAbortMarker(
  context: vscode.ExtensionContext,
  staged: { clonePath: string; preSha: string; branch: string }
): Promise<boolean> {
  const logger = getLogger();
  if (!STAGED_SHA_RE.test(staged.preSha)) {
    logger.appendLine(
      `[${new Date().toISOString()}] ERROR: refusing to persist staged-abort marker with non-SHA preSha '${staged.preSha}' for ${staged.clonePath}`
    );
    return false;
  }
  let phantomSha: string | undefined;
  try {
    phantomSha = await gitRevParse(staged.clonePath, "HEAD");
  } catch {
    phantomSha = undefined;
  }
  let identity: RepoIdentity | undefined;
  try {
    identity = await loadRepoIdentity(context);
  } catch {
    identity = undefined;
  }
  const marker: StagedAbortMarker = {
    clonePath: staged.clonePath,
    preSha: staged.preSha,
    phantomSha: phantomSha && STAGED_SHA_RE.test(phantomSha) ? phantomSha : undefined,
    branch: identity?.branch ?? staged.branch,
    basePath: identity?.basePath,
    owner: identity?.owner,
    repo: identity?.repo,
  };
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await context.globalState.update(STAGED_ABORT_MARKER_KEY, marker);
      return true;
    } catch (err) {
      lastErr = err;
    }
  }
  logger.appendLine(
    `[${new Date().toISOString()}] ERROR: could not persist staged-abort marker for ${staged.clonePath}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
  );
  return false;
}

export async function clearStagedAbortMarker(
  context: vscode.ExtensionContext,
  expected?: { clonePath: string; preSha: string; branch?: string }
): Promise<void> {
  const logger = getLogger();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (expected) {
        const current =
          context.globalState.get<StagedAbortMarker>(STAGED_ABORT_MARKER_KEY);
        if (
          !current ||
          current.clonePath !== expected.clonePath ||
          !sameSha(current.preSha, expected.preSha) ||
          (expected.branch && current.branch && current.branch !== expected.branch)
        ) {
          return;
        }
      }
      await context.globalState.update(STAGED_ABORT_MARKER_KEY, undefined);
      if (context.globalState.get(STAGED_ABORT_MARKER_KEY) === undefined) {
        return;
      }
    } catch (err) {
      logger.appendLine(
        `[${new Date().toISOString()}] Staged-abort marker clear failed (attempt ${attempt + 1}): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  logger.appendLine(
    `[${new Date().toISOString()}] ERROR: staged-abort marker could not be cleared for ${expected?.clonePath ?? "unknown clone"}`
  );
}

function isMissingObjectError(err: unknown): boolean {
  const text = err instanceof Error ? `${err.message} ${err instanceof GitError ? err.stderr : ""}` : String(err);
  return /unknown revision|bad object|ambiguous argument|invalid object/i.test(text);
}

/**
 * Replay a pending staged-abort clone reset before any push-bearing sync
 * touches the clone. Returns "stop" when the run must not proceed (marker
 * malformed, identity unresolvable, HEAD diverged, reset failed, or a
 * transient git error) — the marker is kept for the next attempt.
 */
export async function replayStagedAbortMarkerIfNeeded(
  context: vscode.ExtensionContext
): Promise<"proceeded" | "stop"> {
  const logger = getLogger();
  const marker =
    context.globalState.get<StagedAbortMarker>(STAGED_ABORT_MARKER_KEY);
  if (marker === undefined) {
    return "proceeded";
  }
  const shapeValid =
    Boolean(marker) &&
    typeof marker.clonePath === "string" &&
    marker.clonePath.length > 0 &&
    typeof marker.preSha === "string" &&
    STAGED_SHA_RE.test(marker.preSha);
  if (!shapeValid) {
    logger.appendLine(
      `[${new Date().toISOString()}] ERROR: staged-abort marker is malformed; refusing to sync until it is inspected (marker kept)`
    );
    return "stop";
  }
  const clonePathNow = getSyncClonePath(context);
  let identity: RepoIdentity | undefined;
  try {
    identity = await loadRepoIdentity(context);
  } catch {
    identity = undefined;
  }
  const legacy = !marker.owner && !marker.repo && !marker.basePath;
  const identityMatches =
    Boolean(identity) &&
    // Legacy markers carry only clonePath+preSha(+branch): the path match
    // alone lets a branch switch on the same clone replay another line's
    // preSha. A legacy marker WITHOUT a branch is unverifiable identity
    // (it takes the mismatch path below, where only HEAD===preSha can
    // clear it; anything else stops).
    (legacy
      ? Boolean(marker.branch) && marker.branch === identity!.branch
      : marker.owner === identity!.owner &&
        marker.repo === identity!.repo &&
        marker.branch === identity!.branch &&
        marker.basePath === identity!.basePath);
  if (marker.clonePath !== clonePathNow || !identityMatches) {
    // Foreign means a different REPOSITORY (or a legacy marker at a
    // different clone path, whose identity cannot be proven). A stale
    // clonePath with a FULL matching identity (globalStorage moved) is
    // not foreign: the phantom commit may sit on the CURRENT clone, so
    // it is evaluated against clonePathNow below instead of discarded.
    const fullIdentityMatches =
      Boolean(identity) &&
      Boolean(marker.owner && marker.repo) &&
      marker.owner === identity!.owner &&
      marker.repo === identity!.repo &&
      marker.branch === identity!.branch &&
      marker.basePath === identity!.basePath;
    const foreign =
      (marker.clonePath !== clonePathNow && !fullIdentityMatches) ||
      (Boolean(identity) &&
        Boolean(marker.owner || marker.repo) &&
        (marker.owner !== identity!.owner || marker.repo !== identity!.repo));
    if (foreign) {
      logger.appendLine(
        `[${new Date().toISOString()}] Discarding staged-abort marker for a different clone/repository (${marker.clonePath}) without resetting`
      );
      await clearStagedAbortMarker(context);
      return "proceeded";
    }
    // Identity mismatch (branch/basePath/path-only): evaluate HEAD on
    // the CURRENT clone path. Already at preSha → nothing to replay,
    // clear and proceed instead of stopping every future sync. HEAD on
    // the phantom → reset the current clone and clear. Anything else
    // still stops fail-closed.
    try {
      const headNow = await gitRevParse(clonePathNow, "HEAD");
      if (sameSha(headNow, marker.preSha)) {
        logger.appendLine(
          `[${new Date().toISOString()}] Staged-abort marker identity differs but clone HEAD is already the pre-stage SHA; clearing marker`
        );
        await clearStagedAbortMarker(context);
        return "proceeded";
      }
      if (marker.phantomSha && sameSha(headNow, marker.phantomSha)) {
        await gitResetHard(clonePathNow, marker.preSha);
        await clearStagedAbortMarker(context);
        logger.appendLine(
          `[${new Date().toISOString()}] Replayed staged-abort clone reset on current clone path to ${marker.preSha}`
        );
        return "proceeded";
      }
    } catch {
      // HEAD unreadable / reset failed: fall through to the stop.
    }
    logger.appendLine(
      `[${new Date().toISOString()}] Staged-abort marker identity cannot be verified against the current destination; refusing to sync (marker kept)`
    );
    return "stop";
  }
  const preSha = marker.preSha;
  let head: string | undefined;
  try {
    head = await gitRevParse(marker.clonePath, "HEAD");
  } catch (err) {
    logger.appendLine(
      `[${new Date().toISOString()}] Staged-abort replay cannot read clone HEAD: ${err instanceof Error ? err.message : String(err)} (marker kept)`
    );
    return "stop";
  }
  if (sameSha(head, preSha)) {
    logger.appendLine(
      `[${new Date().toISOString()}] Staged-abort clone already at pre-stage SHA; clearing marker`
    );
    await clearStagedAbortMarker(context);
    return "proceeded";
  }
  const resetToPreSha = async (): Promise<"proceeded" | "stop"> => {
    try {
      await gitResetHard(marker.clonePath, preSha);
      await clearStagedAbortMarker(context);
      logger.appendLine(
        `[${new Date().toISOString()}] Replayed staged-abort clone reset to ${preSha}`
      );
      return "proceeded";
    } catch (err) {
      logger.appendLine(
        `[${new Date().toISOString()}] Staged-abort clone reset replay failed for ${marker.clonePath}: ${err instanceof Error ? err.message : String(err)} (marker kept)`
      );
      return "stop";
    }
  };
  if (marker.phantomSha) {
    if (!sameSha(head, marker.phantomSha)) {
      logger.appendLine(
        `[${new Date().toISOString()}] Staged-abort replay diverged: HEAD ${head} is not the staged commit ${marker.phantomSha}; refusing to reset (marker kept)`
      );
      return "stop";
    }
    let parent: string | undefined;
    try {
      parent = await gitRevParse(marker.clonePath, "HEAD^");
    } catch {
      parent = undefined;
    }
    if (parent === undefined) {
      // HEAD^ unresolvable (shallow/orphan): fall back to a STRICT
      // one-commit check — phantom must be exactly one commit above
      // preSha, mirroring the parent proof on a full history. Any
      // wider ancestry (legit commits in between) fails closed.
      try {
        const count = await runGit({
          args: ["rev-list", "--count", `${preSha}..${marker.phantomSha}`],
          cwd: marker.clonePath,
        });
        if (count.stdout.trim() === "1") {
          return resetToPreSha();
        }
      } catch {
        // Count unavailable: fail closed below.
      }
    }
    if (!sameSha(parent, preSha)) {
      logger.appendLine(
        `[${new Date().toISOString()}] Staged-abort replay diverged: staged commit parent is not the pre-stage SHA; refusing to reset (marker kept)`
      );
      return "stop";
    }
    return resetToPreSha();
  }
  // Legacy marker without phantomSha: HEAD^ === preSha is the identity check.
  let parent: string | undefined;
  try {
    parent = await gitRevParse(marker.clonePath, "HEAD^");
  } catch {
    parent = undefined;
  }
  if (sameSha(parent, preSha)) {
    return resetToPreSha();
  }
  try {
    await gitRevParse(marker.clonePath, preSha);
  } catch (err) {
    if (isMissingObjectError(err)) {
      // Do NOT discard: HEAD may still sit on the phantom staged commit
      // (its parent object is gone, but the commit itself can be pushed
      // by the next sync). Stop with the marker kept for manual repair.
      logger.appendLine(
        `[${new Date().toISOString()}] ERROR: staged-abort pre-stage commit ${preSha} no longer exists in the clone but HEAD is not the pre-stage SHA; refusing to sync until the clone is inspected (marker kept)`
      );
      return "stop";
    }
    logger.appendLine(
      `[${new Date().toISOString()}] Staged-abort replay cannot verify pre-stage commit: ${err instanceof Error ? err.message : String(err)} (marker kept)`
    );
    return "stop";
  }
  logger.appendLine(
    `[${new Date().toISOString()}] Staged-abort replay diverged: HEAD ${head} is not the staged commit on ${preSha}; refusing to reset (marker kept)`
  );
  return "stop";
}
