import { gitCleanFd, gitRevParse, runGit } from "./git-cli.js";
import { getLogger } from "./diagnostics.js";
import {
  ALL_HOST_BRANCHES,
  otherHostSyncBranches,
} from "./remote/destination.js";
import { throwIfAborted } from "./sync-abort.js";

async function resolveRefSha(clonePath: string, ref: string): Promise<string | undefined> {
  try {
    return await gitRevParse(clonePath, ref);
  } catch {
    return undefined;
  }
}

function isGitExitCode(error: unknown, code: number): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

async function hasMergeBase(
  clonePath: string,
  leftSha: string,
  rightSha: string
): Promise<boolean> {
  try {
    await runGit({ args: ["merge-base", leftSha, rightSha], cwd: clonePath });
    return true;
  } catch (error) {
    if (isGitExitCode(error, 1)) {
      return false;
    }
    throw error;
  }
}

async function isAncestor(
  clonePath: string,
  ancestorSha: string,
  descendantRef: string
): Promise<boolean> {
  try {
    await runGit({
      args: ["merge-base", "--is-ancestor", ancestorSha, descendantRef],
      cwd: clonePath,
    });
    return true;
  } catch (error) {
    if (isGitExitCode(error, 1)) {
      return false;
    }
    throw error;
  }
}

/**
 * True only for the empty placeholder skeleton this extension creates
 * (`README.md` plus `ide-sync/.gitkeep`, a root commit with no parents):
 * the remote holds no synced files, so adopting it over an unrelated
 * local branch loses nothing remotely — Push republishes this
 * machine's files onto it. Any real content (manifest, sync keys,
 * legacy folders) makes this false and the divergence stays blocked.
 */
async function isEmptyPlaceholderTree(
  clonePath: string,
  sha: string,
  pat?: string
): Promise<boolean> {
  try {
    const top = await runGit({
      args: ["ls-tree", "--name-only", sha],
      cwd: clonePath,
      pat,
    });
    const topEntries = top.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (!topEntries.includes("ide-sync")) {
      return false;
    }
    if (topEntries.some((entry) => entry !== "README.md" && entry !== "ide-sync")) {
      return false;
    }
    const inner = await runGit({
      args: ["ls-tree", "--name-only", `${sha}:ide-sync`],
      cwd: clonePath,
      pat,
    });
    const innerEntries = inner.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    return innerEntries.every((entry) => entry === ".gitkeep");
  } catch {
    return false;
  }
}

function repairableHostBranch(branch: string): boolean {
  return (ALL_HOST_BRANCHES as readonly string[]).includes(branch);
}

export async function repairUnrelatedBranchIfPreserved(
  clonePath: string,
  branch: string,
  pat?: string
): Promise<boolean> {
  throwIfAborted();
  if (!repairableHostBranch(branch)) {
    return false;
  }
  const localRef = `refs/heads/${branch}`;
  const remoteRef = `refs/remotes/origin/${branch}`;
  const localSha = await resolveRefSha(clonePath, localRef);
  const originSha = await resolveRefSha(clonePath, remoteRef);
  if (!localSha || !originSha || localSha === originSha) {
    return false;
  }
  if (await hasMergeBase(clonePath, localSha, originSha)) {
    return false;
  }

  const preservingRefs = otherHostSyncBranches(branch).flatMap((otherBranch) => [
    `refs/heads/${otherBranch}`,
    `refs/remotes/origin/${otherBranch}`,
  ]);
  let preservedBy: string | undefined;
  for (const ref of preservingRefs) {
    if (!(await resolveRefSha(clonePath, ref))) {
      continue;
    }
    if (await isAncestor(clonePath, localSha, ref)) {
      preservedBy = ref;
      break;
    }
  }
  // Second adoptable case: the remote branch was deleted and recreated
  // as the empty placeholder (a fresh root commit) while this clone
  // still holds the unrelated local branch from before the deletion.
  // The placeholder holds no synced files, so resetting the local
  // branch to it (old tip preserved below) only unblocks the first
  // Push, which republishes this machine's files. A non-placeholder
  // unrelated origin stays diverged and blocked.
  let adoptNote = preservedBy ? `also reachable via ${preservedBy}` : undefined;
  if (!preservedBy) {
    if (!(await isEmptyPlaceholderTree(clonePath, originSha, pat))) {
      return false;
    }
    adoptNote = "origin is an empty placeholder branch with no synced files";
  }

  // Durable local preserve ref first: remote-tracking refs are volatile
  // (prune/force-push), so they alone must not be the only evidence of the
  // about-to-be-reset local branch tip. Non-branch namespace (never pushed
  // by a manual push --all), one ref per branch.
  const preserveRef = `refs/ide-sync/preserve/${branch}`;
  await runGit({
    args: ["update-ref", preserveRef, localSha],
    cwd: clonePath,
    pat,
  });
  // Status first: if it fails, abort BEFORE cleaning anything.
  let untrackedCount = 0;
  try {
    const untracked = await runGit({
      args: ["status", "--porcelain", "-uall"],
      cwd: clonePath,
      pat,
    });
    untrackedCount = untracked.stdout
      .split("\n")
      .filter((line) => line.startsWith("??")).length;
  } catch (err) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Branch repair for ${branch} aborted before clean: status failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return false;
  }
  if (untrackedCount > 0) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Branch repair for ${branch} will clean ${untrackedCount} untracked entr${untrackedCount === 1 ? "y" : "ies"} in the clone worktree`
    );
  }
  // CAS: move the branch ref only if it still points at the checked
  // localSha. A concurrent move aborts the repair instead of discarding
  // the new tip with -f.
  try {
    await runGit({
      args: ["update-ref", localRef, originSha, localSha],
      cwd: clonePath,
      pat,
    });
  } catch (err) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Branch repair for ${branch} aborted: branch moved concurrently (${err instanceof Error ? err.message : String(err)})`
    );
    return false;
  }
  await gitCleanFd(clonePath);
  await runGit({
    args: ["checkout", "-f", "-B", branch, remoteRef],
    cwd: clonePath,
    pat,
  });
  getLogger().appendLine(
    `[${new Date().toISOString()}] Repaired unrelated local branch ${branch}: reset to ${remoteRef}; previous HEAD ${localSha.slice(0, 12)} is preserved in ${preserveRef}${adoptNote ? ` (${adoptNote})` : ""}`
  );
  return true;
}
