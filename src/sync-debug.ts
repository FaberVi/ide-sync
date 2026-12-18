import { EXTENSION_LABEL } from "./extension-branding.js";
import { t } from "./sidebar/i18n.js";
import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { getLogger } from "./diagnostics.js";
import { readExtensionVersion } from "./extension-version.js";
import { detectSyncHost } from "./host-kind.js";
import {
  ANTIGRAVITY_PRODUCT_NAME,
  DEVIN_DESKTOP_PRODUCT_NAME,
  GROK_BUILD_PRODUCT_NAME,
} from "./product-display.js";

export { readExtensionVersion } from "./extension-version.js";

export type SyncDebugOperation = "syncNow" | "push" | "pull" | "scheduler";
export type SyncDebugDirection = "push" | "pull";
export type SyncDebugTrigger = "manual" | "scheduled" | "syncNow";

export type SyncDebugFailure = {
  operation: SyncDebugOperation;
  direction?: SyncDebugDirection;
  trigger: SyncDebugTrigger;
  message: string;
  category?: string;
  statusCode?: number;
  conflictCount?: number;
  extensionVersion: string;
  platform: string;
};

const CREATE_COMPOSER_COMMAND_ID = "composer.createComposer";
const COMPOSER_GET_HANDLE_COMMAND_ID = "composer.getComposerHandleById";
const OPEN_COMPOSER_COMMAND_ID = "composer.openComposer";
const FOCUS_COMPOSER_COMMAND_ID = "composer.focusComposer";

async function composerCommandAvailable(commandId: string): Promise<boolean> {
  const commands = await vscode.commands.getCommands(true);
  return commands.includes(commandId);
}

function parseComposerIdFromCommandResult(result: unknown, fallbackComposerId: string): string {
  if (typeof result === "string" && result.trim()) {
    return result.trim();
  }
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const composerId = (result as Record<string, unknown>).composerId;
    if (typeof composerId === "string" && composerId.trim()) {
      return composerId.trim();
    }
  }
  return fallbackComposerId.trim();
}

export const DEBUG_WITH_GROK_BUILD_ACTION = "Debug with Grok Build";

function activeDebugHostName(): string {
  const host = detectSyncHost(vscode.env.appName);
  if (host === "antigravity") {
    return ANTIGRAVITY_PRODUCT_NAME;
  }
  if (host !== "devin") {
    return GROK_BUILD_PRODUCT_NAME;
  }
  return /devin/i.test(vscode.env.appName) ? DEVIN_DESKTOP_PRODUCT_NAME : vscode.env.appName;
}

export function debugWithActiveHostAction(): string {
  return t("debugWithHost", { host: activeDebugHostName() });
}

function debugClipboardFallbackMessage(): string {
  return t("debugClipboardFallback", { host: activeDebugHostName() });
}

function debugClipboardFailureMessage(): string {
  return t("debugClipboardFailure", { host: activeDebugHostName() });
}

const AUTH_MESSAGE_PATTERN =
  /(?:authentication[_ ]?failed|unauthenticated|unauthori[sz]ed|invalid token|invalid credentials|bad credentials|token (?:expired|revoked|invalid)|permission denied\s*\(\s*(?:publickey|password)|could not read username|returned error:\s*40[13]\b|\b40[13]\s+(?:forbidden|unauthorized)\b|http\s*[:=]?\s*40[13]\b|\b(?:auth|status|error|http)[^\n]{0,24}?\(\s*40[13]\s*\)|\b40[13]\b[^\n]{0,40}\b(?:auth|token|credentials?|forbidden)\b)/i;

const RATE_LIMIT_MESSAGE_PATTERN =
  /rate[_ ]?limit|secondary rate|too many requests|\b429\b|quota exceeded/i;

export function offersTokenReconfigure(failure: SyncDebugFailure): boolean {
  // Structured category decides first: RATE_LIMITED never offers a token
  // reconfigure, whatever the free-text message claims.
  if (failure.category === "RATE_LIMITED") {
    return false;
  }
  if (failure.category === "AUTH_FAILED") {
    return !RATE_LIMIT_MESSAGE_PATTERN.test(failure.message);
  }
  if (failure.category === "FORBIDDEN") {
    // Structured 403 from GitHub: reconfigure helps when the failure is
    // about the token's grants (SSO/SAML/pat access), not plain repo
    // permissions. Rate-limit wording still suppresses.
    return (
      !RATE_LIMIT_MESSAGE_PATTERN.test(failure.message) &&
      /token|grant|sso|saml|credential|access denied|permission/i.test(failure.message)
    );
  }
  if (failure.statusCode === 401) {
    // A bare status code is not proof of auth failure: require the
    // auth-shaped message (statusCodeFromMessage already gates on it,
    // but structured callers can pass a spurious code) and no rate-limit
    // wording.
    return (
      !RATE_LIMIT_MESSAGE_PATTERN.test(failure.message) &&
      AUTH_MESSAGE_PATTERN.test(failure.message)
    );
  }
  if (failure.statusCode === 403 && !RATE_LIMIT_MESSAGE_PATTERN.test(failure.message)) {
    return AUTH_MESSAGE_PATTERN.test(failure.message);
  }
  if (RATE_LIMIT_MESSAGE_PATTERN.test(failure.message)) {
    return false;
  }
  return AUTH_MESSAGE_PATTERN.test(failure.message);
}

/** Extract an HTTP 401/403 status from free-form error text, when present. */
export function statusCodeFromMessage(message: string): number | undefined {
  if (!AUTH_MESSAGE_PATTERN.test(message)) {
    return undefined;
  }
  // Derive from the same construct that proved authentication, choosing
  // the EARLIEST match in the message rather than a fixed pattern order;
  // a bare parenthesized code counts only near auth/status wording.
  const patterns = [
    /returned error:\s*(40[13])\b/i,
    /\b(40[13])\s+(?:forbidden|unauthorized)\b/i,
    /https?\s*[:=]?\s*(40[13])\b/i,
    /\b(?:auth|status|error|http)[^\n]{0,24}?\(\s*(40[13])\s*\)/i,
    /\b(40[13])\b[^\n]{0,40}\b(?:auth|token|credentials?)\b/i,
  ];
  let bestIndex = Number.POSITIVE_INFINITY;
  let bestCode: number | undefined;
  for (const pattern of patterns) {
    const match = pattern.exec(message);
    if (match && match.index < bestIndex) {
      // For adjacency patterns the code group may sit after the keyword;
      // index of the whole match still orders correctly enough here.
      bestIndex = match.index;
      bestCode = Number(match[1]);
    }
  }
  return bestCode;
}

const DEFAULT_CREATE_COMPOSER_OPTIONS = { openInNewTab: true, view: "editor" };

const GITHUB_TOKEN_PATTERN = /(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g;
// Userinfo with or without a password (token-only userinfo included).
const URL_USERINFO_PATTERN = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"']+@/gi;
// Any Authorization scheme (Basic/Bearer/Token/Digest/...), plus bare
// scheme tokens that look like credentials (length/structure-gated so
// ordinary prose like "basic configuration" is not eaten).
const AUTHORIZATION_PATTERN =
  /(authorization["']?\s*:\s*)(?:\S+\s+)?[^\s"',;]+/gi;
const BARE_SCHEME_PATTERN =
  /\b(basic|bearer|token|apikey)\s+([A-Za-z0-9_\-+/=.]{8,})/gi;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+={0,2}\b/g;
const SECRET_LABEL =
  "(?:access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?token|client[_-]?secret|api[_-]?key|access[_-]?key|private[_-]?key|token|secret|password|passwd|passphrase|credentials?)";
// Labelled with a separator (covers KEY=value, "label": "value",
// MY_SECRET=, and quoted passphrase values).
const LABELLED_SECRET_PATTERN = new RegExp(
  `(${SECRET_LABEL}\\s*["']?\\s*[:=]\\s*)(?:"([^"\\r\\n]*)"|'([^'\\r\\n]*)'|([^\\s"',;]{4,}))`,
  "gi"
);
// Space-separated labelled value: any non-space run of 8+ chars (symbol
// passwords included); prose stoplisted values are kept by the replacer.
const LABELLED_SPACE_PATTERN = new RegExp(
  `\\b(${SECRET_LABEL})\\s+([^\\s"',;]{8,})`,
  "gi"
);

// Words that follow auth labels in ordinary prose; never credentials.
const PROSE_VALUE_STOPLIST = new Set([
  "authentication",
  "configuration",
  "instructions",
  "required",
  "failed",
  "failure",
  "expired",
  "revoked",
  "invalid",
  "denied",
]);

function isProseValue(value: string): boolean {
  // Exact prose words only: an alpha-only unknown word after Bearer/Basic
  // is far more likely a base64 credential than prose, so the stoplist —
  // not letter shape — decides.
  return PROSE_VALUE_STOPLIST.has(value.toLowerCase());
}
const HEX_SECRET_PATTERN = /\b[0-9a-f]{32,}\b/gi;
const QUOTED_PATH_PATTERN = /(["'])((?:[A-Za-z]:[\\/]|~[\\/]|\/|\\\\)[^"']*)\1/g;
const UNC_PATH_PATTERN = /\\\\[^\s"'`,;:]+(?:[\\/][^\s"'`,;:]+)*/g;
const ENV_PATH_PATTERN =
  /(?:\$(?:env:)?(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)|%(?:[A-Za-z_][A-Za-z0-9_]*)%)(?:[\\/][^\s"'`,;:]+)+/gi;
// The tail must NOT stop at ':' — file:///C:/... would otherwise leak
// everything after the drive colon.
const FILE_URL_PATTERN = /\bfile:\/\/(?:[^\s"'`,;]*)/gi;
const TILDE_PATH_PATTERN = /~(?![0-9])(?:[A-Za-z0-9._-]+)?(?:[\\/][^\s"'`,;:]+)+/g;
const BARE_TILDE_USER_PATTERN = /~[A-Za-z][A-Za-z0-9._-]*/g;
// Root must end at a segment boundary (no /database, /homeless), and the
// leading slash must not be part of a URL (lookbehind excludes word chars,
// '/', ':' and '.' before it) or a //host/path network path is handled too.
const ABSOLUTE_PATH_PATTERN =
  /(?<![\w/:.])(\/(?:home|Users|usr|root|etc|tmp|var|opt|private|Volumes|srv|workspace|workspaces|github|mnt|data|media|Library|Applications|System)(?![A-Za-z])(?:\/[^\s"'`,;:]+)*|\/\/[^\s"'`,;:]+(?:\/[^\s"'`,;:]+)+)/g;
// Drive letters need a boundary so "https://…" can never match as "s:…":
// any preceding char except a letter or '/' is fine (=, :, [, {, ;, ,, <).
const DRIVE_PATH_PATTERN = /(?<![A-Za-z/])((?:[A-Za-z]:[\\/])[^\s"'`,;:]+)/g;
// Follow-up pass: extends a redacted drive/UNC path across space-containing
// segments ("C:\Users\John Doe\file" redacts up to the first space first).
// The final segment must look path-like (contain a dot) so ordinary prose
// after a redacted path ("… failed and/or locked") is not swallowed.
const SPACE_PATH_TAIL_PATTERN =
  /\[REDACTED_PATH\]((?: [^\s"'`,;:]+)*[\\/][^\s"'`,;:]*\.[^\s"'`,;:]+)+/g;

function redactHexSecrets(message: string): string {
  return message.replace(
    HEX_SECRET_PATTERN,
    (match: string, offset: number, full: string) => {
      // Bare git SHAs and labelled checksums are diagnostic currency, not
      // secrets: keep 40-hex in commit context and 64-hex when labelled.
      const before24 = full.slice(Math.max(0, offset - 24), offset);
      if (
        match.length === 40 &&
        (/\b(?:commit|sha|object|version|build|head)s?\b[^ \n]{0,12}$/i.test(before24 + " ") ||
          /\bgit\s+(?:commit|sha|rev-parse)\b[^ \n]*$/i.test(before24))
      ) {
        return match;
      }
      const before16 = full.slice(Math.max(0, offset - 16), offset);
      if (match.length === 64 && /\b(?:checksum|sha256|hash)\s*[:#]?\s*$/i.test(before16)) {
        return match;
      }
      return "[REDACTED_TOKEN]";
    }
  );
}

export function buildSyncDebugFailure(
  operation: SyncDebugOperation,
  trigger: SyncDebugTrigger,
  message: string,
  extra?: Partial<
    Pick<SyncDebugFailure, "direction" | "category" | "statusCode" | "conflictCount">
  >
): SyncDebugFailure {
  const withStatus: Partial<SyncDebugFailure> = { ...extra };
  if (withStatus.statusCode === undefined) {
    const derived = statusCodeFromMessage(message);
    if (derived !== undefined) {
      withStatus.statusCode = derived;
    }
  }
  return {
    operation,
    trigger,
    message,
    extensionVersion: readExtensionVersion(),
    platform: process.platform,
    ...withStatus,
  };
}

const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const DIGEST_PARAM_PATTERN =
  /(\b(?:response|nonce|signature|password|cnonce)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"',;]+))/gi;
const AUTHORIZATION_DIGEST_HEADER_PATTERN = /(authorization\s*[:=]\s*Digest\s+)[^\n]*/i;

export function sanitizeSyncDebugMessage(message: string): string {
  let out = message
    .replace(PEM_PRIVATE_KEY_PATTERN, "[REDACTED_TOKEN]")
    .replace(URL_USERINFO_PATTERN, "$1[REDACTED_TOKEN]@")
    .replace(AUTHORIZATION_DIGEST_HEADER_PATTERN, "$1[REDACTED_TOKEN]")
    .replace(
      DIGEST_PARAM_PATTERN,
      (
        _m: string,
        label: string,
        doubleQuoted?: string,
        singleQuoted?: string
      ) =>
        // Digest params are credentials by construction: always redact,
        // whatever the value spells (a nonce literally named "missing"
        // is still a nonce).
        label +
        (doubleQuoted !== undefined
          ? '"[REDACTED_TOKEN]"'
          : singleQuoted !== undefined
            ? "'[REDACTED_TOKEN]'"
            : "[REDACTED_TOKEN]")
    )
    .replace(AUTHORIZATION_PATTERN, "$1[REDACTED_TOKEN]")
    .replace(BARE_SCHEME_PATTERN, (m: string, scheme: string, value: string) =>
      isProseValue(value) ? m : `${scheme} [REDACTED_TOKEN]`
    )
    .replace(JWT_PATTERN, "[REDACTED_TOKEN]")
    .replace(
      LABELLED_SECRET_PATTERN,
      (
        _m: string,
        prefix: string,
        doubleQuoted?: string,
        singleQuoted?: string
      ) =>
        prefix +
        (doubleQuoted !== undefined
          ? '"[REDACTED_TOKEN]"'
          : singleQuoted !== undefined
            ? "'[REDACTED_TOKEN]'"
            : "[REDACTED_TOKEN]")
    )
    .replace(LABELLED_SPACE_PATTERN, (m: string, label: string, value: string) =>
      isProseValue(value) ? m : `${label} [REDACTED_TOKEN]`
    )
    .replace(GITHUB_TOKEN_PATTERN, "[REDACTED_TOKEN]");
  out = redactHexSecrets(out);
  out = out
    .replace(FILE_URL_PATTERN, "file:///[REDACTED_PATH]")
    .replace(QUOTED_PATH_PATTERN, "$1[REDACTED_PATH]$1")
    .replace(UNC_PATH_PATTERN, "[REDACTED_PATH]")
    .replace(ENV_PATH_PATTERN, "[REDACTED_PATH]")
    .replace(TILDE_PATH_PATTERN, "[REDACTED_PATH]")
    .replace(BARE_TILDE_USER_PATTERN, "[REDACTED_PATH]")
    .replace(ABSOLUTE_PATH_PATTERN, "[REDACTED_PATH]")
    .replace(DRIVE_PATH_PATTERN, "[REDACTED_PATH]");
  // Extend redaction across space-containing path segments until stable.
  for (let i = 0; i < 5; i++) {
    const next = out.replace(SPACE_PATH_TAIL_PATTERN, "[REDACTED_PATH]");
    if (next === out) {
      break;
    }
    out = next;
  }
  return out;
}

function triggerDescription(trigger: SyncDebugTrigger): string {
  if (trigger === "scheduled") {
    return "This failure occurred during a scheduled background sync.";
  }
  return "This failure occurred during a manual sync initiated by the user.";
}

export function buildSyncDebugPrompt(failure: SyncDebugFailure): string {
  const sanitizedMessage = sanitizeSyncDebugMessage(failure.message);
  const lines = [
    `${EXTENSION_LABEL} failed. Please diagnose why this sync operation failed and help resolve it.`,
    "",
    "## Failure context",
    `- operation: ${failure.operation}`,
    `- trigger: ${failure.trigger}`,
    triggerDescription(failure.trigger),
  ];

  if (failure.direction) {
    lines.push(`- direction: ${failure.direction}`);
  }
  if (failure.category) {
    lines.push(`- category: ${sanitizeSyncDebugMessage(failure.category)}`);
  }
  if (failure.statusCode !== undefined) {
    lines.push(`- statusCode: ${failure.statusCode}`);
  }
  if (failure.conflictCount !== undefined) {
    lines.push(`- conflictCount: ${failure.conflictCount}`);
  }

  lines.push(
    `- message: ${sanitizedMessage}`,
    `- platform: ${failure.platform}`,
    `- extensionVersion: ${failure.extensionVersion}`,
    "",
    "## What to inspect",
    `Review the ${EXTENSION_LABEL} implementation and local state, including:`,
    "- src/push.ts",
    "- src/pull.ts",
    "- src/scheduler.ts",
    "- src/sync-clone.ts",
    "- src/sync-branch-repair.ts",
    "- src/git-cli.ts",
    "- src/extension.ts",
    "- src/diagnostics.ts",
    `- ${EXTENSION_LABEL} output channel`,
    "- sync history JSON in extension global storage",
    "",
    "## Expected outcome",
    "Prefer a permanent code or configuration fix when appropriate.",
    "If no code fix applies, explain the exact user action required.",
    "Do not include or request secrets such as GitHub tokens or private file paths unless the user explicitly provides them."
  );

  return lines.join("\n");
}

function logSyncDebug(message: string): void {
  try {
    // Error text from composer/clipboard calls can carry paths or secret
    // fragments: the debug log gets the sanitized form only.
    getLogger().appendLine(sanitizeSyncDebugMessage(message));
  } catch {
    // swallow
  }
}

async function tryOpenComposer(
  composerId: string,
  view: string = "editor"
): Promise<boolean> {
  const openOpts = { openInNewTab: true, view };

  if (await composerCommandAvailable(OPEN_COMPOSER_COMMAND_ID)) {
    try {
      await vscode.commands.executeCommand(
        OPEN_COMPOSER_COMMAND_ID,
        composerId,
        openOpts
      );
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logSyncDebug(`composer.openComposer failed: ${message}`);
      try {
        await vscode.commands.executeCommand(
          OPEN_COMPOSER_COMMAND_ID,
          composerId
        );
        return true;
      } catch (err2) {
        const message2 = err2 instanceof Error ? err2.message : String(err2);
        logSyncDebug(`composer.openComposer (id only) failed: ${message2}`);
      }
    }
  }

  if (await composerCommandAvailable(FOCUS_COMPOSER_COMMAND_ID)) {
    try {
      await vscode.commands.executeCommand(
        FOCUS_COMPOSER_COMMAND_ID,
        composerId
      );
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logSyncDebug(`composer.focusComposer failed: ${message}`);
    }
  }

  return false;
}

async function clipboardFallback(prompt: string): Promise<void> {
  let copied = true;
  try {
    await vscode.env.clipboard.writeText(prompt);
  } catch (err) {
    copied = false;
    const message = err instanceof Error ? err.message : String(err);
    logSyncDebug(`clipboard.writeText failed: ${message}`);
  }
  try {
    if (copied) {
      await vscode.window.showInformationMessage(debugClipboardFallbackMessage());
    } else {
      await vscode.window.showErrorMessage(debugClipboardFailureMessage());
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logSyncDebug(`clipboard fallback notification failed: ${message}`);
  }
}

async function tryOpenEmptyComposer(): Promise<void> {
  if (!(await composerCommandAvailable(CREATE_COMPOSER_COMMAND_ID))) {
    return;
  }
  try {
    const composerId = randomUUID();
    const result = await vscode.commands.executeCommand(
      CREATE_COMPOSER_COMMAND_ID,
      { composerId },
      DEFAULT_CREATE_COMPOSER_OPTIONS
    );
    const resolvedId = parseComposerIdFromCommandResult(result, composerId);
    await tryOpenComposer(resolvedId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logSyncDebug(`empty composer.createComposer failed: ${message}`);
  }
}

async function anyComposerCommandAvailable(): Promise<boolean> {
  if (await composerCommandAvailable(CREATE_COMPOSER_COMMAND_ID)) {
    return true;
  }
  if (await composerCommandAvailable(OPEN_COMPOSER_COMMAND_ID)) {
    return true;
  }
  if (await composerCommandAvailable(FOCUS_COMPOSER_COMMAND_ID)) {
    return true;
  }
  if (await composerCommandAvailable(COMPOSER_GET_HANDLE_COMMAND_ID)) {
    return true;
  }
  return false;
}

export async function openComposerWithPrefilledPrompt(prompt: string): Promise<void> {
  try {
    const hostKind = detectSyncHost(vscode.env.appName);
    if (hostKind === "devin" || hostKind === "antigravity") {
      await clipboardFallback(prompt);
      return;
    }
    if (await composerCommandAvailable(CREATE_COMPOSER_COMMAND_ID)) {
      try {
        const composerId = randomUUID();
        const partialState = { composerId, text: prompt };
        const result = await vscode.commands.executeCommand(
          CREATE_COMPOSER_COMMAND_ID,
          partialState,
          DEFAULT_CREATE_COMPOSER_OPTIONS
        );
        const resolvedId = parseComposerIdFromCommandResult(result, composerId);
        if (await tryOpenComposer(resolvedId)) {
          return;
        }
        logSyncDebug(
          "Composer prefill created but open/focus failed; falling back to clipboard"
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logSyncDebug(`composer.createComposer failed: ${message}`);
      }

      await clipboardFallback(prompt);
      await tryOpenEmptyComposer();
      return;
    }

    await clipboardFallback(prompt);
    if (await anyComposerCommandAvailable()) {
      await tryOpenEmptyComposer();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logSyncDebug(`openComposerWithPrefilledPrompt failed: ${message}`);
  }
}

export async function showSyncFailureWithDebug(
  _context: vscode.ExtensionContext,
  failure: SyncDebugFailure,
  options?: { level?: "error" | "warning"; title?: string }
): Promise<void> {
  if (failure.category === "CANCELLED") {
    return;
  }
  const prompt = buildSyncDebugPrompt(failure);
  // The toast is the first surface the user sees: sanitize it exactly
  // like the debug prompt (raw git/API errors routinely embed tokens
  // and local paths).
  const message = sanitizeSyncDebugMessage(options?.title ?? failure.message);
  const level = options?.level ?? "error";
  const showMessage =
    level === "warning"
      ? vscode.window.showWarningMessage.bind(vscode.window)
      : vscode.window.showErrorMessage.bind(vscode.window);

  const actions: string[] = [];
  if (offersTokenReconfigure(failure)) {
    actions.push(t("reconfigureToken"));
  }
  const debugAction = debugWithActiveHostAction();
  actions.push(debugAction);

  const selection = await showMessage(message, ...actions);
  if (selection === t("reconfigureToken")) {
    await vscode.commands.executeCommand("cursorSync.configureGithub");
    return;
  }
  if (selection === debugAction) {
    await openComposerWithPrefilledPrompt(prompt);
  }
}
