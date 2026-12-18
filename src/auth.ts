import * as vscode from "vscode";
import { withRetry } from "./retry.js";
import { getLogger, loadSyncState, mutateSyncState } from "./diagnostics.js";
import { t } from "./sidebar/i18n.js";
import { updateStatusBar } from "./statusbar.js";
import { rebuildSidebar } from "./sidebar/index.js";
import { sendEvent } from "./analytics.js";
import { getSyncAbortSignal } from "./sync-abort.js";
import {
  applyRepoSettingsToSyncState,
  parseOwnerRepo,
  readDestinationSettings,
} from "./remote/destination.js";
import { GitHubRepoClient } from "./github-repo.js";
import { ensureRepoExistsInteractive } from "./remote/ensure-repo.js";
import type { ApiError } from "./types.js";

const SECRET_KEY = "cursorSync.githubPAT";

export type ConfigureGithubOutcome =
  | "stored-valid"
  | "stored-pending"
  | "rejected"
  | "cancelled";

/** Serializes configure flows: concurrent callers share one prompt/operation. */
let configureInFlight: Promise<ConfigureGithubOutcome> | undefined;

/**
 * Every SecretStorage mutation (configure stores, pending stores, rejected
 * compare-and-delete, clearToken) runs through this one chain, performing
 * its read-compare-write inside the lock so a concurrent configure/store
 * can never be deleted or resurrected across another mutation's window.
 */
let secretMutationChain: Promise<void> = Promise.resolve();
function withSecretLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = secretMutationChain.then(fn, fn);
  secretMutationChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

interface ValidatedTokenCacheEntry {
  key: string;
  atMs: number;
}
/** Last token proven valid, keyed by token+repo with a TTL; requireToken reuses it. */
let lastValidatedCache: ValidatedTokenCacheEntry | undefined;
const VALIDATED_CACHE_TTL_MS = 10 * 60_000;

function validatedCacheKey(token: string, owner: string, repo: string): string {
  return `${token}\u0000${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

function rememberValidatedToken(token: string, owner: string, repo: string): void {
  lastValidatedCache = { key: validatedCacheKey(token, owner, repo), atMs: Date.now() };
}

function forgetValidatedToken(): void {
  lastValidatedCache = undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isCancelled(error?: ApiError): boolean {
  // Category only: a global sync abort must not reclassify an auth/transient
  // error from an unrelated in-flight validation as a user cancellation.
  return error?.category === "CANCELLED";
}

function isRateLimited(error: ApiError): boolean {
  return (
    error.category === "RATE_LIMITED" ||
    /rate limit|secondary rate|too many requests/i.test(error.message)
  );
}

function isAuthFailure(error: ApiError): boolean {
  // Only an explicit bad-credentials verdict (401) is a deletable rejection.
  // 403 (FORBIDDEN / rate-limit) never proves the credential itself dead.
  return error.category === "AUTH_FAILED" || error.statusCode === 401;
}

async function syncStatusBarAfterConfigure(
  context: vscode.ExtensionContext
): Promise<void> {
  try {
    const syncState = await loadSyncState(context);
    const lastSync = syncState
      ? new Date(syncState.lastSyncTimestamp)
      : undefined;
    const { syncStatusBarWithRemoteAheadCache } = await import("./remote-ahead.js");
    syncStatusBarWithRemoteAheadCache(lastSync, { includeUnconfigured: true });
  } catch (err) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Status bar sync after configure failed: ${errorMessage(err)}`
    );
  }
}

async function storePendingToken(
  context: vscode.ExtensionContext,
  token: string,
  reason: string
): Promise<ConfigureGithubOutcome> {
  return withSecretLock(async (): Promise<ConfigureGithubOutcome> => {
    const current = await getToken(context);
    // "Proven valid" means the FULL cache check other paths use: same
    // token, same destination repo, within TTL. A cache entry for a
    // previous destination (or a stale one) must not promote this store
    // to stored-valid.
    const destParsed = parseOwnerRepo(readDestinationSettings().repo);
    const cacheSnapshot = lastValidatedCache;
    const cacheProvesCurrent =
      Boolean(current) &&
      Boolean(destParsed) &&
      cacheSnapshot !== undefined &&
      cacheSnapshot !== null &&
      cacheSnapshot.key ===
        validatedCacheKey(current!, destParsed!.owner, destParsed!.repo) &&
      Date.now() - cacheSnapshot.atMs < VALIDATED_CACHE_TTL_MS;
    if (current && token === current && cacheProvesCurrent) {
      // Revalidating the SAME proven-valid token: a transient failure must
      // never overwrite it with an unproven entry. (A DIFFERENT entered
      // token is an explicit replacement request and is stored pending
      // below instead of being silently discarded while the UI claims
      // it was saved.)
      getLogger().appendLine(
        `[${new Date().toISOString()}] Keeping the previously validated token; transient validation failure for the entered token (${reason})`
      );
      await refreshConfiguredContext(context);
      await syncStatusBarAfterConfigure(context);
      rebuildSidebar();
      // The kept secret IS the proven-valid token: reporting
      // stored-pending would mislabel a fully valid state.
      return "stored-valid";
    }
    await context.secrets.store(SECRET_KEY, token);
    forgetValidatedToken();
    await refreshConfiguredContext(context);
    await syncStatusBarAfterConfigure(context);
    rebuildSidebar();
    getLogger().appendLine(
      `[${new Date().toISOString()}] GitHub token stored pending validation (${reason})`
    );
    return "stored-pending";
  });
}

export function configureGithub(
  context: vscode.ExtensionContext
): Promise<ConfigureGithubOutcome> {
  if (!configureInFlight) {
    configureInFlight = configureGithubUnlocked(context).finally(() => {
      configureInFlight = undefined;
    });
  }
  return configureInFlight;
}

async function configureGithubUnlocked(
  context: vscode.ExtensionContext
): Promise<ConfigureGithubOutcome> {
  // Never reject: post-store UI/state failures degrade to the stored
  // outcome; pre-store unexpected failures map to "rejected".
  let storedOutcome: ConfigureGithubOutcome | undefined;
  try {
    return await configureGithubInner(context, (outcome) => {
      storedOutcome = outcome;
    });
  } catch (err) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] GitHub configure failed unexpectedly: ${errorMessage(err)}`
    );
    if (storedOutcome) {
      await refreshConfiguredContext(context).catch(() => undefined);
      await syncStatusBarAfterConfigure(context);
      return storedOutcome;
    }
    return "rejected";
  }
}

async function configureGithubInner(
  context: vscode.ExtensionContext,
  markStored: (outcome: ConfigureGithubOutcome) => void
): Promise<ConfigureGithubOutcome> {
  const logger = getLogger();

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
    return "cancelled";
  }

  const token = pat.trim();
  // Re-read after the prompt: the snapshot taken before a long modal
  // interaction may name a repository the user has since changed.
  let dest = readDestinationSettings();

  const rejectEntered = async (message: string): Promise<ConfigureGithubOutcome> => {
    await refreshConfiguredContext(context);
    await syncStatusBarAfterConfigure(context);
    logger.appendLine(
      `[${new Date().toISOString()}] Token/repo validation failed: ${message}`
    );
    vscode.window.showErrorMessage(
      `GitHub repository validation failed: ${message}`
    );
    rebuildSidebar();
    return "rejected";
  };

  const parsed = parseOwnerRepo(dest.repo);
  if (!parsed) {
    // No repo yet: validate the token itself against /user before storing,
    // so a mistyped token cannot clobber a previously working one.
    const userClient = new GitHubRepoClient(token, "", "");
    const login = await withRetry(() => userClient.getAuthenticatedLogin());
    if (!login.ok) {
      if (isCancelled(login.error)) {
        return "cancelled";
      }
      if (isAuthFailure(login.error)) {
        return rejectEntered(login.error.message);
      }
      const outcome = await storePendingToken(context, token, "transient");
      markStored(outcome);
      vscode.window.showWarningMessage(
        "Token saved; validation was deferred and will be retried on the next sync."
      );
      return outcome;
    }
    await withSecretLock(async () => {
      await context.secrets.store(SECRET_KEY, token);
      forgetValidatedToken();
    });
    // Secret persisted: markStored precedes every later await, so a
    // post-store throw degrades to this outcome, never "rejected".
    markStored("stored-valid");
    await refreshConfiguredContext(context);
    await syncStatusBarAfterConfigure(context);
    vscode.window.showInformationMessage(t("tokenSavedPickRepo"));
    logger.appendLine(`[${new Date().toISOString()}] GitHub token configured`);
    rebuildSidebar();
    return "stored-valid";
  }

  // Validate the entered token in memory before persisting it: a scheduled
  // or sidebar sync racing this prompt must never pick up an unvalidated
  // token, and an auth rejection must not clobber the previous token.
  const client = new GitHubRepoClient(token, parsed.owner, parsed.repo);
  const access = await withRetry(() => client.validateAccess());
  let repoAccessible = access.ok;
  if (!access.ok && access.error.statusCode !== 404) {
    if (isCancelled(access.error)) {
      return "cancelled";
    }
    if (isAuthFailure(access.error)) {
      return rejectEntered(access.error.message);
    }
    // Transient failure (network/429/5xx/rate-limit): keep the entered
    // token pending the next validation instead of rolling back to a
    // previously rejected token.
    const outcome = await storePendingToken(context, token, access.error.message);
    markStored(outcome);
    if (outcome === "stored-valid") {
      // Keep-branch: the entered token IS the stored, proven-valid one.
      vscode.window.showInformationMessage(
        "Token unchanged — it was already validated and remains in use."
      );
    } else if (access.error.category === "FORBIDDEN") {
      // The credential itself authenticated, but it cannot access this
      // repository (yet): saying "validation deferred" would be a lie.
      vscode.window.showWarningMessage(
        `Token saved, but it does not have access to ${parsed.owner}/${parsed.repo} yet. Grant access or pick another repository, then sync again.`
      );
    } else {
      vscode.window.showWarningMessage(
        "Token saved; validation was deferred and will be retried on the next sync."
      );
    }
    return outcome;
  }

  if (!access.ok) {
    const ensured = await ensureRepoExistsInteractive(client);
    if (!ensured.ok) {
      if (isCancelled(ensured.error)) {
        return "cancelled";
      }
      if (isAuthFailure(ensured.error)) {
        return rejectEntered(ensured.error.message);
      }
      const outcome = await storePendingToken(context, token, ensured.error.message);
      markStored(outcome);
      if (outcome === "stored-valid") {
        vscode.window.showInformationMessage(
          "Token unchanged — it was already validated and remains in use."
        );
      } else if (ensured.error.category === "REPO_CREATE_DECLINED") {
        vscode.window.showInformationMessage(
          "Token saved. The repository was not created; create it later from Settings."
        );
      } else {
        vscode.window.showErrorMessage(
          `GitHub repository validation failed: ${ensured.error.message}`
        );
      }
      return outcome;
    }
    repoAccessible = true;
  }

  // Re-read again: repo creation (and the modal before it) is another long
  // window in which the destination may have changed. The token was only
  // validated against the original target: a changed destination cannot
  // inherit the verdict, so abort without storing.
  dest = readDestinationSettings();
  const destParsed = parseOwnerRepo(dest.repo);
  if (
    !destParsed ||
    destParsed.owner.toLowerCase() !== parsed.owner.toLowerCase() ||
    destParsed.repo.toLowerCase() !== parsed.repo.toLowerCase()
  ) {
    logger.appendLine(
      `[${new Date().toISOString()}] GitHub configure aborted: destination repository changed during the prompt; token not stored`
    );
    return "cancelled";
  }
  await withSecretLock(async () => {
    await context.secrets.store(SECRET_KEY, token);
    rememberValidatedToken(token, parsed.owner, parsed.repo);
  });
  // The secret is persisted from here on: any later failure must degrade
  // to a stored outcome, never report "rejected" for a saved token.
  markStored("stored-pending");
  await refreshConfiguredContext(context);

  // Mark stored only AFTER the destination apply persists: if the mutate
  // throws, the outer guard must not claim "stored-valid" for a token
  // whose destination was never applied to sync state.
  let previousPath: string | undefined;
  let savedApplied = false;
  await mutateSyncState(context, (previous) => {
    previousPath = previous?.destination?.basePath;
    const applied = applyRepoSettingsToSyncState(previous, dest);
    savedApplied = applied !== undefined;
    return applied;
  });
  markStored("stored-valid");
  if (savedApplied) {
    if (previousPath && previousPath !== dest.path) {
      logger.appendLine(
        `[${new Date().toISOString()}] Repo sync path updated: ${previousPath} → ${dest.path}`
      );
      vscode.window.showInformationMessage(
        `Repository path updated to "${dest.path}". Next push/pull will use this folder.`
      );
    }
  }

  await syncStatusBarAfterConfigure(context);
  vscode.window.showInformationMessage("GitHub token configured successfully.");
  logger.appendLine(`[${new Date().toISOString()}] GitHub token configured`);
  sendEvent(context, "user_configured", {
    has_existing_remote: repoAccessible,
    destination_type: "repo",
  });
  if (repoAccessible) {
    vscode.window.showInformationMessage(
      "Repository accessible. You can now pull your settings."
    );
  }
  rebuildSidebar();
  return "stored-valid";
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
  context: vscode.ExtensionContext,
  options?: { prompt?: boolean }
): Promise<string | undefined> {
  const token = await getToken(context);
  if (!token) {
    if (options?.prompt === false) {
      return undefined;
    }
    const action = await vscode.window.showWarningMessage(
      "GitHub token not configured. Configure now?",
      "Configure"
    );
    if (action === "Configure") {
      const outcome = await configureGithub(context);
      if (outcome === "cancelled" || outcome === "rejected") {
        return undefined;
      }
      return getToken(context);
    }
    return undefined;
  }
  const destParsed = parseOwnerRepo(readDestinationSettings().repo);
  if (
    destParsed &&
    lastValidatedCache &&
    lastValidatedCache.key === validatedCacheKey(token, destParsed.owner, destParsed.repo) &&
    Date.now() - lastValidatedCache.atMs < VALIDATED_CACHE_TTL_MS
  ) {
    return token;
  }
  // Return the exact token string that validation approved, never a
  // re-read value that may have rotated during the validation await.
  const detailed = await validateStoredTokenDetailed(context, {
    prompt: options?.prompt !== false,
  });
  return detailed.outcome === "valid" ? detailed.token ?? token : undefined;
}

export async function clearToken(
  context: vscode.ExtensionContext
): Promise<void> {
  await withSecretLock(async () => {
    forgetValidatedToken();
    await context.secrets.delete(SECRET_KEY);
  });
  await refreshConfiguredContext(context);
  await syncStatusBarAfterConfigure(context);
}

/**
 * Compare-and-delete cleanup for a rejected token: only the exact rejected
 * secret is removed, so a fresh token stored by a concurrent configure
 * during the prompt/validation window is never deleted under it.
 */
async function cleanupRejectedToken(
  context: vscode.ExtensionContext,
  rejectedToken: string
): Promise<void> {
  // Compare-and-delete inside the secret mutex: a configure store landing
  // between the compare and the delete can never be deleted under us.
  await withSecretLock(async () => {
    const logger = getLogger();
    const stored = await getToken(context);
    if (stored !== rejectedToken) {
      logger.appendLine(
        `[${new Date().toISOString()}] Rejected token cleanup: stored token rotated during validation; keeping current secret`
      );
      return;
    }
    try {
      await context.secrets.delete(SECRET_KEY);
      forgetValidatedToken();
    } catch (err) {
      logger.appendLine(
        `[${new Date().toISOString()}] Failed to delete rejected token from SecretStorage: ${errorMessage(err)}`
      );
    }
  });
  // Re-derive both signals from the actual secret afterwards: if a fresh
  // token is present now, configured reflects it; only a confirmed-absent
  // secret shows unconfigured.
  const remaining = await getToken(context);
  if (remaining) {
    await refreshConfiguredContext(context);
    await syncStatusBarAfterConfigure(context);
  } else {
    await vscode.commands.executeCommand("setContext", "cursorSync.configured", false);
    await vscode.commands.executeCommand("setContext", "ideSync.configured", false);
    updateStatusBar("unconfigured");
  }
}

export type TokenValidationOutcome =
  | "valid"
  | "rejected"
  | "cancelled"
  | "forbidden"
  | "repo-missing";

export interface TokenValidationResult {
  outcome: TokenValidationOutcome;
  /** The exact stored token that was validated (present when outcome is valid). */
  token?: string;
}

export interface ValidateStoredTokenOptions {
  prompt?: boolean;
  /**
   * When false, a rejection is reported without deleting the secret or
   * touching UI state (read-only probes, e.g. Sync Now staging checks).
   * Defaults to true for interactive/quiet sync validation.
   */
  cleanupOnReject?: boolean;
}

export async function validateStoredTokenDetailed(
  context: vscode.ExtensionContext,
  options?: ValidateStoredTokenOptions
): Promise<TokenValidationResult> {
  // Budget of 2 rotation retries: a secret flapping twice during one
  // validation (concurrent configure + clear) still converges instead
  // of reporting cancelled.
  return validateStoredTokenAttempt(context, options ?? {}, 2);
}

async function validateStoredTokenAttempt(
  context: vscode.ExtensionContext,
  options: ValidateStoredTokenOptions,
  attemptsLeft: number
): Promise<TokenValidationResult> {
  const token = await getToken(context);
  if (!token) {
    return { outcome: "rejected" };
  }

  const dest = readDestinationSettings();
  const parsed = parseOwnerRepo(dest.repo);
  if (!parsed) {
    // No repository configured yet: verify the credential itself against
    // /user instead of blindly trusting a never-validated pending token.
    // A success is deliberately NOT cached: no repo verdict exists to
    // reuse for a later destination.
    const login = await withRetry(
      () => new GitHubRepoClient(token, "", "").getAuthenticatedLogin()
    );
    if (login.ok) {
      // Same anti-rotation guard as the repo branch: never return a
      // token string that is no longer the stored secret.
      const current = await getToken(context);
      if (current !== token) {
        if (!current || attemptsLeft <= 0) {
          return { outcome: "cancelled" };
        }
        return validateStoredTokenAttempt(context, options, attemptsLeft - 1);
      }
      return { outcome: "valid", token };
    }
    if (isCancelled(login.error)) {
      return { outcome: "cancelled" };
    }
    if (isAuthFailure(login.error)) {
      forgetValidatedToken();
      if (options.cleanupOnReject !== false) {
        await cleanupRejectedToken(context, token);
      }
      return { outcome: "rejected" };
    }
    // Transient: legacy degraded-accept (the next sync revalidates) —
    // still never hand back a rotated-away token string.
    const current = await getToken(context);
    if (current !== token) {
      if (!current || attemptsLeft <= 0) {
        return { outcome: "cancelled" };
      }
      return validateStoredTokenAttempt(context, options, attemptsLeft - 1);
    }
    return { outcome: "valid", token };
  }
  if (
    lastValidatedCache &&
    lastValidatedCache.key === validatedCacheKey(token, parsed.owner, parsed.repo) &&
    Date.now() - lastValidatedCache.atMs < VALIDATED_CACHE_TTL_MS
  ) {
    return { outcome: "valid", token };
  }
  const client = new GitHubRepoClient(token, parsed.owner, parsed.repo);
  const result = await withRetry(() => client.validateAccess());
  if (result.ok) {
    // Re-read after the await: a clear/rotation during validation wins
    // over the in-flight verdict; revalidate a rotated token once.
    const current = await getToken(context);
    if (current !== token) {
      if (!current || attemptsLeft <= 0) {
        return { outcome: "cancelled" };
      }
      return validateStoredTokenAttempt(context, options, attemptsLeft - 1);
    }
    rememberValidatedToken(token, parsed.owner, parsed.repo);
    return { outcome: "valid", token };
  }
  if (isCancelled(result.error)) {
    return { outcome: "cancelled" };
  }
  if (result.error.statusCode === 404) {
    // Repo missing or concealed from this token: never valid-cache, never
    // delete. Prepare's ensure step owns creation prompts.
    return { outcome: "repo-missing", token };
  }
  if (result.error.category === "FORBIDDEN" || result.error.statusCode === 403) {
    // Valid-looking credential without access to this repo/org: keep the
    // secret (it may work after settings/SSO fixes), never cache-validate.
    // A prior valid cache for this token+repo is void now: drop it.
    forgetValidatedToken();
    return { outcome: "forbidden", token };
  }
  if (!isAuthFailure(result.error)) {
    // Transient (network/5xx/rate-limit): legacy degraded-accept, the next
    // sync revalidates. The token is not marked validated — but the secret
    // may have rotated during the await: never return a stale string as
    // "the validated token".
    const current = await getToken(context);
    if (current !== token) {
      if (!current || attemptsLeft <= 0) {
        return { outcome: "cancelled" };
      }
      return validateStoredTokenAttempt(context, options, attemptsLeft - 1);
    }
    return { outcome: "valid", token };
  }
  // Auth failure proven: invalidate the validated cache NOW, before any
  // prompt/cleanup window during which requireToken could still ride it.
  forgetValidatedToken();

  const cleanup = async (): Promise<void> => {
    if (options.cleanupOnReject !== false) {
      await cleanupRejectedToken(context, token);
    }
  };
  const prompt = options.prompt !== false;
  if (!prompt) {
    await cleanup();
    return { outcome: "rejected" };
  }
  const reconfigureLabel = t("reconfigureToken");
  const action = await vscode.window.showErrorMessage(
    t("storedTokenRejected"),
    reconfigureLabel
  );
  if (action !== reconfigureLabel) {
    await cleanup();
    return { outcome: "rejected" };
  }
  const configureOutcome = await configureGithub(context);
  if (configureOutcome === "cancelled") {
    // The user only cancelled replacing the token: revalidating the old
    // token here would reject and delete a credential they never meant
    // to discard in this flow.
    return { outcome: "cancelled" };
  }
  if (configureOutcome === "stored-valid" || configureOutcome === "stored-pending") {
    const fresh = await getToken(context);
    if (!fresh) {
      return { outcome: "cancelled" };
    }
    if (fresh === token) {
      // Pending store kept the proven-valid previous token (transient
      // reconfigure): that token was just proven rejected here.
      await cleanup();
      return { outcome: "rejected" };
    }
    // Validate the exact fresh token (cache may already cover stored-valid).
    return validateStoredTokenAttempt(
      context,
      { prompt: false, cleanupOnReject: options.cleanupOnReject },
      attemptsLeft
    );
  }
  // Configure rejected the entered token (previous secret untouched): the
  // rejection verdict from THIS validation still stands — compare-delete
  // the old token instead of revalidating it into a possible transient pass.
  await cleanup();
  return { outcome: "rejected" };
}

export async function validateStoredToken(
  context: vscode.ExtensionContext,
  options?: ValidateStoredTokenOptions
): Promise<boolean> {
  const outcome = (await validateStoredTokenDetailed(context, options)).outcome;
  // forbidden/repo-missing keep the secret and let later steps surface the
  // precise failure; only a proven rejection (or cancellation) is false.
  return outcome === "valid" || outcome === "forbidden" || outcome === "repo-missing";
}
