import * as vscode from "vscode";
import { detectSyncHost, type SyncHostKind } from "./host-kind.js";

export const SYNC_KEY_PREFIXES = [
  "grokbuild-user/",
  "dot-grokbuild/",
  "cursor-user/",
  "dot-cursor/",
  "devin-ide/",
  "devin-agent/",
  "dot-devin/",
  "codeium-legacy/",
  "dot-agents/",
  "antigravity-user/",
  "dot-gemini-root/",
  "dot-gemini/",
] as const;

const HOST_PREFIXES: Record<Exclude<SyncHostKind, "unsupported">, readonly string[]> = {
  cursor: ["grokbuild-user/", "dot-grokbuild/", "cursor-user/", "dot-cursor/"],
  devin: ["devin-ide/", "devin-agent/", "dot-devin/", "codeium-legacy/"],
  antigravity: ["antigravity-user/", "dot-gemini-root/", "dot-gemini/"],
};

/** The cross-vendor ~/.agents scope exists on every host. */
const SHARED_PREFIXES = ["dot-agents/"] as const;

/**
 * One malformed-segment predicate for sync keys, shared by classification
 * stripping and delete-path joining: empty, dot, backslash, colon,
 * control/NUL, dot-only-with-spaces, and trailing dot/space segments
 * (Win32 normalization hazards) can never appear in a canonical key.
 */
export function hasMalformedSyncKeySegment(seg: string): boolean {
  return (
    seg === "" ||
    seg === "." ||
    seg === ".." ||
    seg.includes("\\") ||
    seg.includes(":") ||
    seg.includes("\0") ||
    /[\u0000-\u001f\u007f]/.test(seg) ||
    /^\.+[ ]*$/.test(seg) ||
    /[. ]+$/.test(seg)
  );
}

function restIsMalformed(rest: string): boolean {
  return rest === "" || rest.split("/").some(hasMalformedSyncKeySegment);
}

function stripFromCandidates(
  syncKey: string,
  candidates: readonly string[]
): string {
  for (const prefix of candidates) {
    if (!syncKey.startsWith(prefix)) {
      continue;
    }
    let rest = syncKey.slice(prefix.length);
    if (restIsMalformed(rest)) {
      return syncKey;
    }
    if (prefix === "codeium-legacy/" && rest.startsWith("windsurf/")) {
      rest = rest.slice("windsurf/".length);
      if (restIsMalformed(rest)) {
        return syncKey;
      }
    }
    return rest;
  }
  return syncKey;
}

/**
 * Drop the active host's sync prefix. Foreign-host prefixes are NOT
 * stripped (fail closed): a stale or hand-edited manifest from another
 * host must not smuggle keys into this host's roots. Case-variant
 * prefixes are malformed on every platform (generated keys are lowercase).
 * Codeium skill checks use the path under `windsurf/`.
 */
export function stripSyncKeyPrefix(syncKey: string): string {
  const host = detectSyncHost(vscode.env.appName);
  const candidates: readonly string[] = [
    ...(host === "unsupported" ? [] : HOST_PREFIXES[host]),
    ...SHARED_PREFIXES,
  ];
  return stripFromCandidates(syncKey, candidates);
}

/**
 * Classification strip for denylist/skill-artifact/exclude-glob predicates:
 * any known host prefix strips, regardless of the active host, so foreign
 * keys in mixed manifests are still classified root-relative. Malformed
 * rests and case-variant prefixes stay raw (fail closed downstream).
 */
export function stripSyncKeyPrefixForClassification(syncKey: string): string {
  return stripFromCandidates(syncKey, SYNC_KEY_PREFIXES);
}
