import * as vscode from "vscode";
import * as crypto from "node:crypto";
import { getLogger } from "./diagnostics.js";

const CLIENT_ID_KEY = "cursorSync.analytics.clientId";

/**
 * The GA4 Measurement Protocol secret must not ship inside the VSIX/source:
 * anyone extracting the package could impersonate the property. Events are
 * therefore recorded to the output channel only until a server-side proxy
 * (which holds the rotated secret) fronts the collect endpoint. Rotate the
 * previously published secret in the GA console before re-enabling transport.
 */
export function getOrCreateClientId(
  context: vscode.ExtensionContext
): string {
  try {
    let clientId = context.globalState.get<string>(CLIENT_ID_KEY);
    if (!clientId) {
      clientId = crypto.randomUUID();
      void Promise.resolve(context.globalState.update(CLIENT_ID_KEY, clientId)).catch(
        () => undefined
      );
    }
    return clientId;
  } catch {
    // Synchronous globalState throws (disposed context) must not abort
    // activation or sync callers; identity is best-effort only.
    return "";
  }
}

const SAFE_TELEMETRY_REASONS = new Set([
  "already_in_sync",
  "AUTH_FAILED",
  "cancelled",
  "CANCELLED",
  "CONFLICT",
  "conflicts_pending",
  "disabled",
  "exception",
  "FILE_SYSTEM_ERROR",
  "git_not_found",
  "in_progress",
  "NETWORK_ERROR",
  "no_token",
  "not_configured",
  "pull_required",
  "RATE_LIMITED",
  "unknown_error",
]);

/**
 * Map a free-form failure reason (may contain local paths, git output, or
 * host messages) to a small enumerated code safe to send to telemetry or log.
 * Known codes pass through; git-missing shapes map to `git_not_found`;
 * everything else collapses to `unknown_error`.
 */
export function sanitizeTelemetryReason(reason: string): string {
  if (SAFE_TELEMETRY_REASONS.has(reason)) {
    return reason;
  }
  const lower = reason.toLowerCase();
  if (
    /\bgit\b/.test(lower) &&
    (lower.includes("not found") ||
      lower.includes("enoent") ||
      lower.includes("spawn"))
  ) {
    return "git_not_found";
  }
  return "unknown_error";
}

/**
 * Records an event locally without leaving sensitive data in the log: param
 * values are never written, only names; a `reason` param is reduced to an
 * enumerated code. Never throws. No network transport while the GA4 secret
 * has no server-side proxy (see module comment).
 */
const TELEMETRY_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const TELEMETRY_PARAM_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_TELEMETRY_PARAMS = 25;

export function sendEvent(
  context: vscode.ExtensionContext,
  name: string,
  params: Record<string, string | number | boolean | undefined>
): void {
  void context;
  try {
    // The client id is minted lazily by whoever enables a real transport;
    // minting (and discarding) one per event only wrote dead state.
    // Names and param keys are validated before logging: a stray control
    // character or unbounded key set must never reach the log verbatim.
    // Invalid names collapse to a sanitized diagnostic tag (charset +
    // length capped) so distinct bad call sites stay distinguishable in
    // the local log without echoing raw input.
    const safeName = TELEMETRY_NAME_RE.test(name)
      ? name
      : `invalid_${name.replace(/[^a-z0-9_]/gi, "_").slice(0, 24)}`;
    const keys = Object.entries(params)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key]) => key)
      .filter((key) => TELEMETRY_PARAM_KEY_RE.test(key))
      .slice(0, MAX_TELEMETRY_PARAMS);
    const reason =
      typeof params.reason === "string"
        ? sanitizeTelemetryReason(params.reason)
        : undefined;
    getLogger().appendLine(
      `[Analytics] Event: ${safeName}${reason ? ` reason=${reason}` : ""} params=[${keys.join(",")}]`
    );
  } catch {
    // Never throw into sync callers (e.g. a disposed output channel).
  }
}
