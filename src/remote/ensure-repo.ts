import * as vscode from "vscode";
import type { ApiResult } from "../types.js";
import { withRetry } from "../retry.js";
import { getLogger } from "../diagnostics.js";
import type { GitHubRepoClient } from "../github-repo.js";

/**
 * Validate repo access; if missing (404), ask the user whether to create it.
 */
export async function ensureRepoExistsInteractive(
  client: GitHubRepoClient
): Promise<ApiResult<boolean>> {
  const logger = getLogger();
  const result = await withRetry(() => client.validateAccess());
  if (result.ok) {
    return result;
  }

  if (result.error.statusCode !== 404) {
    return result;
  }

  const identity = client.getIdentity();
  const choice = await vscode.window.showWarningMessage(
    `Repository ${identity} does not exist. Create it on GitHub?`,
    { modal: true },
    "Create private",
    "Create public",
    "Cancel"
  );

  if (choice !== "Create private" && choice !== "Create public") {
    return {
      ok: false,
      error: {
        category: "REPO_CREATE_DECLINED",
        message: `Repository ${identity} does not exist.`,
        statusCode: 404,
      },
    };
  }

  const created = await client.createRepository({
    isPrivate: choice === "Create private",
  });
  if (!created.ok && created.error.statusCode === 422) {
    // Create race: another actor created the repo between our 404 check
    // and the create call. If it is visible now, proceed as success.
    const recheck = await withRetry(() => client.validateAccess());
    if (recheck.ok) {
      vscode.window.showInformationMessage(
        `Repository ${identity} now exists.`
      );
      return { ok: true, data: true };
    }
  }
  if (!created.ok) {
    logger.appendLine(
      `[${new Date().toISOString()}] Repo create failed: ${created.error.message}`
    );
    return created;
  }

  logger.appendLine(
    `[${new Date().toISOString()}] Created repository ${created.data.full_name} (${created.data.html_url})`
  );
  vscode.window.showInformationMessage(
    `Created ${choice === "Create private" ? "private" : "public"} repository ${created.data.full_name}.`
  );
  return { ok: true, data: true };
}
