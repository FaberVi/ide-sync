import * as vscode from "vscode";
import { getToken } from "./auth.js";
import { getLogger } from "./diagnostics.js";
import { GitHubRepoClient } from "./github-repo.js";
import {
  activeHostKind,
  enumerateActiveHostWithCompleteness,
} from "./host-profile.js";
import { resolveSyncRoots } from "./paths.js";
import { productNameForHostKind } from "./product-display.js";
import { executePush } from "./push.js";
import { t } from "./sidebar/i18n.js";
import { computeShadowBlockedKeys } from "./status-preview.js";
import {
  getSyncClonePath,
  loadRepoIdentity,
} from "./sync-clone.js";
import { hashCloneSyncFilesDetailed } from "./sync-copy.js";
import { leaveSyncLock } from "./sync-lock.js";
import { acquireSyncOperationLock } from "./sync-lock-acquire.js";
import { prepareRepoSync } from "./sync-prepare.js";

/**
 * Full remote reset for the active host: delete the host branch on
 * GitHub, recreate it as the empty placeholder skeleton, discard the
 * local clone, and publish this machine's files from scratch via the
 * normal Push flow. The inverse direction of Reset to remote.
 *
 * Safety order matters: every preflight that could make the final
 * Push refuse (incomplete enumeration, absent roots, blocked agent
 * store) runs BEFORE the branch deletion, which is the point of no
 * return. Local user files are never modified; a Push failure after
 * deletion leaves an empty branch that a plain Push Now republishes.
 */
export async function executeResetRemote(
  context: vscode.ExtensionContext
): Promise<boolean> {
  const logger = getLogger();
  const lockHold = await acquireSyncOperationLock(context);
  if (lockHold === "busy") {
    void vscode.window.showWarningMessage(t("syncInProgress"));
    return false;
  }
  try {
    const identity = await loadRepoIdentity(context);
    const token = identity ? await getToken(context) : undefined;
    if (!identity || !token) {
      void vscode.window.showWarningMessage(t("resetRemoteNotConfigured"));
      return false;
    }
    const branch = identity.branch;
    const client = new GitHubRepoClient(token, identity.owner, identity.repo);

    const repoInfo = await client.getRepository();
    if (!repoInfo.ok) {
      void vscode.window.showErrorMessage(
        t("resetRemoteApiFailed", { error: repoInfo.error.message })
      );
      return false;
    }
    if (repoInfo.data.default_branch === branch) {
      void vscode.window.showWarningMessage(
        t("resetRemoteDefaultBranchRefused", { branch })
      );
      return false;
    }

    const roots = resolveSyncRoots();
    if (roots.agentStoreBlocked === true) {
      logger.appendLine(
        `[${new Date().toISOString()}] Reset remote aborted: agent store resolution is blocked`
      );
      void vscode.window.showWarningMessage(t("resetRemoteIncomplete"));
      return false;
    }
    const enumeration = await enumerateActiveHostWithCompleteness(roots);
    if (
      enumeration.incompleteDirs.length > 0 ||
      (enumeration.absentPrefixes?.length ?? 0) > 0
    ) {
      logger.appendLine(
        `[${new Date().toISOString()}] Reset remote aborted before deletion: incompleteDirs=${enumeration.incompleteDirs.join(",")} absentPrefixes=${(enumeration.absentPrefixes ?? []).join(",")}`
      );
      void vscode.window.showWarningMessage(t("resetRemoteIncomplete"));
      return false;
    }
    const fileCount = enumeration.entries.length;

    // Informational only: shadow divergence cannot block the fresh
    // Push (the new clone holds nothing to mirror-delete), but the
    // user should know those shadow copies stay behind, ignored.
    let shadowCount = 0;
    try {
      const cloneDetailed = await hashCloneSyncFilesDetailed(
        getSyncClonePath(context),
        identity.basePath
      );
      shadowCount = computeShadowBlockedKeys(
        enumeration.shadowedSkillKeys,
        cloneDetailed
      ).length;
    } catch (err) {
      logger.appendLine(
        `[${new Date().toISOString()}] Reset remote: shadow divergence count unavailable: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const product = productNameForHostKind(activeHostKind());
    const detail =
      t("resetRemoteConfirmDetail", { branch, product, n: fileCount }) +
      (shadowCount > 0
        ? ` ${t("resetRemoteShadowNote", { n: shadowCount })}`
        : "");
    const entered = await vscode.window.showInputBox({
      prompt: `${detail} ${t("resetRemoteConfirmPrompt", { branch })}`,
      placeHolder: branch,
      ignoreFocusOut: true,
      validateInput: (value) =>
        value === branch
          ? undefined
          : t("resetRemoteTypeMismatch", { branch }),
    });
    if (entered !== branch) {
      logger.appendLine(
        `[${new Date().toISOString()}] Reset remote aborted: typed confirmation did not match branch ${branch}`
      );
      return false;
    }

    logger.appendLine(
      `[${new Date().toISOString()}] Reset remote: deleting remote branch ${branch} (${fileCount} local files to upload)`
    );
    const deleted = await client.deleteBranch(branch);
    if (!deleted.ok && deleted.error.statusCode !== 404) {
      void vscode.window.showErrorMessage(
        t("resetRemoteDeleteFailed", {
          branch,
          error: deleted.error.message,
        })
      );
      return false;
    }

    const loginResult = await client.getAuthenticatedLogin();
    if (!loginResult.ok) {
      void vscode.window.showErrorMessage(
        t("resetRemoteRecreateFailed", {
          branch,
          error: loginResult.error.message,
        })
      );
      return false;
    }
    const recreated = await client.createEmptyBranch(branch, loginResult.data);
    if (!recreated.ok) {
      void vscode.window.showErrorMessage(
        t("resetRemoteRecreateFailed", {
          branch,
          error: recreated.error.message,
        })
      );
      return false;
    }

    const prepared = await prepareRepoSync(
      context,
      "push",
      "manual",
      { report: () => {} },
      { freshClone: true }
    );
    if (!prepared) {
      void vscode.window.showErrorMessage(t("resetRemotePushFailed"));
      return false;
    }
    const pushed = await executePush(context, {
      trigger: "manual",
      skipLock: true,
    });
    if (!pushed) {
      void vscode.window.showErrorMessage(t("resetRemotePushFailed"));
      return false;
    }
    void vscode.window.showInformationMessage(
      t("resetRemoteDone", { branch, n: fileCount })
    );
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.appendLine(
      `[${new Date().toISOString()}] Reset remote failed: ${message}`
    );
    void vscode.window.showErrorMessage(
      t("resetRemoteFailed", { error: message })
    );
    return false;
  } finally {
    leaveSyncLock(lockHold);
  }
}
