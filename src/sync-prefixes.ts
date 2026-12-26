import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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

/**
 * Probe a directory's volume for case-insensitive resolution: create
 * `CaseProbe`, then look it up under a different case. Returns
 * undefined when the probe cannot run (unwritable dir, races) so
 * callers can fall back to the platform default.
 */
export function probeCaseFoldingInDir(dir: string): boolean | undefined {
  let probeDir = "";
  try {
    probeDir = fs.mkdtempSync(path.join(dir, ".ide-sync-caseprobe-"));
    fs.writeFileSync(path.join(probeDir, "CaseProbe"), "");
    return fs.existsSync(path.join(probeDir, "caseprobe"));
  } catch {
    return undefined;
  } finally {
    if (probeDir) {
      try {
        fs.rmSync(probeDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup: a leftover empty probe dir is harmless.
      }
    }
  }
}

let darwinCaseFoldingCache: boolean | undefined;

/** Test seam: forget the cached darwin probe verdict. */
export function __resetCaseFoldingProbeForTests(): void {
  darwinCaseFoldingCache = undefined;
}

function probeDarwinCaseFolding(): boolean {
  if (darwinCaseFoldingCache !== undefined) {
    return darwinCaseFoldingCache;
  }
  // The synced trees live under the home directory, so the home volume
  // is the one that matters; tmpdir is the fallback. Default macOS
  // APFS is case-insensitive, so an inconclusive probe folds.
  darwinCaseFoldingCache =
    probeCaseFoldingInDir(os.homedir()) ??
    probeCaseFoldingInDir(os.tmpdir()) ??
    true;
  return darwinCaseFoldingCache;
}

/**
 * True on platforms whose default filesystems resolve paths
 * case-insensitively. Case folding of structural segment names is
 * only safe there: on Linux `History` and `history` are distinct,
 * legitimate folders. Windows always folds (the synced trees never
 * sit in a case-sensitive directory). macOS APFS may be created
 * case-sensitive, so the HOST platform probes the home volume once
 * (cached); an explicit non-host platform argument keeps the table
 * default (darwin folds) so unit tests stay deterministic everywhere.
 */
export function platformFoldsCase(platform?: NodeJS.Platform): boolean {
  const target = platform ?? process.platform;
  if (target === "win32") {
    return true;
  }
  if (target === "darwin") {
    return platform === undefined || platform === process.platform
      ? probeDarwinCaseFolding()
      : true;
  }
  return false;
}

const SKILL_BACKUP_SEGMENT_RE = /^skill-.+-backup$/;

/** True for skill-creator snapshot/backup directory names. */
export function isSkillArtifactSegment(name: string): boolean {
  // Fold case only on platforms whose filesystems fold it: on Linux
  // `Skill-Snapshot-Tools` is a legitimate, distinct folder name.
  const checked = platformFoldsCase() ? name.toLowerCase() : name;
  return (
    checked === "skill-snapshot" ||
    checked.startsWith("skill-snapshot-") ||
    SKILL_BACKUP_SEGMENT_RE.test(checked)
  );
}

/** The cross-vendor ~/.agents scope exists on every host. */
const SHARED_PREFIXES = ["dot-agents/"] as const;

/**
 * One malformed-segment predicate for sync keys, shared by classification
 * stripping and delete-path joining: empty, dot, backslash, colon,
 * control/NUL, dot-only-with-spaces, and trailing dot/space segments
 * (Win32 normalization hazards) can never appear in a canonical key.
 */
const RESERVED_DEVICE_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

/** Win32 APIs strip trailing dots/spaces: match denylist checks on the
 * normalized name so `secret.pem.` / `api.key ` cannot smuggle secrets. */
export function win32TrimSegment(seg: string): string {
  return process.platform === "win32" ? seg.replace(/[. ]+$/, "") : seg;
}

export function hasMalformedSyncKeySegment(seg: string): boolean {
  // Reserved Win32 device names (with or without extension) and
  // illegal Win32 filename characters cannot round-trip on Windows.
  const baseName = seg
    .split(".")[0]!
    .toLowerCase()
    .replace(/[. ]+$/, "");
  if (RESERVED_DEVICE_NAMES.has(baseName)) {
    return true;
  }
  if (/[<>:"|?*]/.test(seg)) {
    return true;
  }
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
