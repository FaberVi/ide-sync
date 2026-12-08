import { gitCleanFd, gitRevParse, runGit } from "./git-cli.js";
import { getLogger } from "./diagnostics.js";
import {
  HOST_BRANCH_DEVIN,
  HOST_BRANCH_GROK_BUILD,
  otherHostSyncBranch,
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

function repairableHostBranch(branch: string): boolean {
  return branch === HOST_BRANCH_DEVIN || branch === HOST_BRANCH_GROK_BUILD;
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

  const otherBranch = otherHostSyncBranch(branch);
  const preservingRefs = [
    `refs/heads/${otherBranch}`,
    `refs/remotes/origin/${otherBranch}`,
  ];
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
  if (!preservedBy) {
    return false;
  }

  await gitCleanFd(clonePath);
  await runGit({
    args: ["checkout", "-f", "-B", branch, `origin/${branch}`],
    cwd: clonePath,
    pat,
  });
  getLogger().appendLine(
    `[${new Date().toISOString()}] Repaired unrelated local branch ${branch}: reset to origin/${branch}; previous HEAD ${localSha.slice(0, 12)} is preserved in ${preservedBy}`
  );
  return true;
}
