import * as fs from "node:fs/promises";
import * as path from "node:path";
import { minimatch } from "minimatch";
import { pathCrossesLink } from "./path-link-guard.js";
import {
  collectPublishedSyncTargets,
  linkedTargetIsPublished,
} from "./scoped-sync-link-targets.js";
import { parseScopedPath, pathStaysInside } from "./scoped-sync-patterns.js";
import { canonicalizeSyncKeyCase } from "./sync-key-canon.js";
import {
  hasMalformedSyncKeySegment,
  platformFoldsCase,
  win32TrimSegment,
} from "./sync-prefixes.js";
import type { SyncFileEntry } from "./types.js";

export {
  parseScopedPath,
  pathStaysInside,
  type ScopedPathEntry,
} from "./scoped-sync-patterns.js";

const MAX_SYNC_VSIX_BYTES = 50 * 1024 * 1024;

/** Segments never descended into by scoped hosts (Devin base set; Antigravity extends it). */
export const SCOPED_BASE_DENY_SEGMENTS = new Set([
  "globalStorage",
  "workspaceStorage",
  "History",
  "acp-messages",
  "cli",
  "bin",
  "logs",
  "CachedExtensions",
  "extensions",
  "__pycache__",
  "node_modules",
  ".git",
]);

const SENSITIVE_FILE_NAME = /(?:^|[-_.])(?:token|secret|credentials?)(?:[-_.]|$)/i;

export function isSensitiveSyncFileName(fileName: string): boolean {
  if (/\.restore-tmp-\d+-\d+(\.tmp)?$/.test(fileName)) {
    return true;
  }
  if (fileName.includes(".local.")) {
    return true;
  }
  if (SENSITIVE_FILE_NAME.test(fileName)) {
    return true;
  }
  if (
    fileName === "credentials.toml" ||
    fileName === "user_settings.pb" ||
    fileName === "sessions.db" ||
    fileName === "state.vscdb"
  ) {
    return true;
  }
  const lower = fileName.toLowerCase();
  if (
    lower.startsWith(".env") ||
    lower === "id_rsa" ||
    lower === "id_ed25519" ||
    lower === "id_ecdsa" ||
    lower === "id_dsa"
  ) {
    return true;
  }
  return (
    lower.endsWith(".db") ||
    lower.endsWith(".vscdb") ||
    lower.endsWith(".db-journal") ||
    lower.endsWith(".db-wal") ||
    lower.endsWith(".log") ||
    lower.endsWith(".pem") ||
    lower.endsWith(".key") ||
    lower.endsWith(".p12") ||
    lower.endsWith(".pfx") ||
    lower.endsWith(".ppk")
  );
}

async function listFiles(
  dir: string,
  denySegments: ReadonlySet<string>,
  incompleteDirs: string[],
  isPublishedLinkTarget: (linkedPath: string) => Promise<boolean>
): Promise<string[]> {
  const results: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return results;
    }
    // ENOTDIR (tree root replaced by a file) and any other read failure:
    // record incomplete and return the accumulated partial list instead
    // of throwing wholesale — push still fails closed via the incomplete
    // gate, while read-only consumers degrade per-path like the cursor walk.
    incompleteDirs.push(dir);
    return results;
  }
  // Case-insensitive filesystems (Windows/macOS) must not bypass the deny
  // list with casing variants such as HISTORY/ or NODE_MODULES/ (the
  // per-file exclusion predicates lowercase too; the walk just avoids
  // descending into denied trees in the first place). On case-sensitive
  // filesystems matching stays exact: `History` is a legitimate folder.
  const foldDeny = platformFoldsCase();
  const deniedLower = foldDeny
    ? new Set([...denySegments].map((s) => s.toLowerCase()))
    : undefined;
  for (const entry of entries) {
    if (
      deniedLower
        ? deniedLower.has(win32TrimSegment(entry.name).toLowerCase())
        : denySegments.has(win32TrimSegment(entry.name))
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      if (!(await isPublishedLinkTarget(full))) {
        incompleteDirs.push(full);
      }
      continue;
    }
    if (entry.isDirectory()) {
      const nested = await listFiles(full, denySegments, incompleteDirs, isPublishedLinkTarget);
      for (const file of nested) {
        results.push(file);
      }
    } else if (entry.isFile()) {
      results.push(full);
    } else {
      try {
        const st = await fs.lstat(full);
        if (st.isFile()) {
          results.push(full);
        } else if (st.isDirectory()) {
          const nested = await listFiles(full, denySegments, incompleteDirs, isPublishedLinkTarget);
          for (const file of nested) {
            results.push(file);
          }
        } else if (!st.isSymbolicLink() || !(await isPublishedLinkTarget(full))) {
          // A symlink race replacement is safe to drop only when its target
          // is published through another sync path; special files never are.
          incompleteDirs.push(full);
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          incompleteDirs.push(full);
        }
      }
    }
  }
  return results;
}

export interface ScopedEnumConfig {
  patterns: readonly string[];
  mcpEnabled: boolean;
  maxBytes: number;
  scopes: ReadonlySet<string>;
  scopeBases: Record<string, string>;
  scopePrefixes: Record<string, string>;
  mcpPatterns: readonly string[];
  isMcpFile: (scope: string, relativeFile: string) => boolean;
  isExcluded: (denyRelative: string) => boolean;
  denySegments: ReadonlySet<string>;
  /** User `excludeGlobs`, matched against the scope-relative path (same string the denylist sees). */
  excludeGlobs?: readonly string[];
  includeTreeFile?: (scope: string, child: string, rel: string) => boolean;
}

export interface ScopedEnumerationResult {
  entries: SyncFileEntry[];
  /** Roots/files skipped for link or stat reasons; enumeration is incomplete. */
  incompleteDirs: string[];
  /** Sync-key prefixes whose configured base directory does not exist. */
  absentPrefixes?: string[];
  /** Present-but-oversized files; refuse only when the clone holds them. */
  oversizedPaths?: string[];
  /** Cursor-host shadow skills keys; scoped hosts never set it. */
  shadowedSkillKeys?: string[];
}

export async function enumerateScopedEntries(
  config: ScopedEnumConfig
): Promise<SyncFileEntry[]> {
  return (await enumerateScopedEntriesWithCompleteness(config)).entries;
}

export async function enumerateScopedEntriesWithCompleteness(
  config: ScopedEnumConfig
): Promise<ScopedEnumerationResult> {
  const patterns = [...config.patterns];
  if (config.mcpEnabled) {
    patterns.push(...config.mcpPatterns);
  }
  const entries: SyncFileEntry[] = [];
  const seen = new Set<string>();
  const pairCandidates: Array<{
    key: string;
    counterpart: string;
    dev: number;
    ino: number;
    absolutePath: string;
  }> = [];
  const incompleteDirs: string[] = [];
  const absentPrefixes: string[] = [];
  const oversizedPaths: string[] = [];
  const checkedScopes = new Set<string>();
  const absentScopes = new Set<string>();
  const reportedMissingScopes = new Set<string>();
  const publishedTargets = await collectPublishedSyncTargets(patterns, config);
  const isPublishedLinkTarget = (linkedPath: string): Promise<boolean> =>
    linkedTargetIsPublished(linkedPath, publishedTargets, config);

  for (const raw of patterns) {
    const scoped = parseScopedPath(raw, config.scopes);
    if (!scoped) {
      continue;
    }
    if (
      !config.mcpEnabled &&
      config.isMcpFile(scoped.scope, scoped.kind === "file" ? scoped.relativeFile : "")
    ) {
      continue;
    }
    const base = config.scopeBases[scoped.scope];
    const prefix = config.scopePrefixes[scoped.scope];
    if (!base || !prefix) {
      // A configured scope without a base/prefix is a programming/config
      // error: fail closed (incomplete) instead of silently dropping the
      // whole scope, which mirror-delete would read as mass deletion.
      if (!reportedMissingScopes.has(scoped.scope)) {
        reportedMissingScopes.add(scoped.scope);
        incompleteDirs.push(`missing-scope:${scoped.scope}`);
      }
      continue;
    }
    if (!checkedScopes.has(scoped.scope)) {
      checkedScopes.add(scoped.scope);
      try {
        await fs.stat(base);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          absentScopes.add(scoped.scope);
          absentPrefixes.push(prefix);
        } else {
          incompleteDirs.push(base);
          absentScopes.add(scoped.scope);
        }
      }
    }
    if (absentScopes.has(scoped.scope)) {
      continue;
    }
    if (scoped.kind === "file") {
      if (config.isMcpFile(scoped.scope, scoped.relativeFile) && !config.mcpEnabled) {
        continue;
      }
      const absolutePath = path.resolve(base, ...scoped.relativeFile.split("/"));
      if (!pathStaysInside(base, absolutePath)) {
        incompleteDirs.push(absolutePath);
        continue;
      }
      if (await pathCrossesLink(absolutePath, base)) {
        if (!(await isPublishedLinkTarget(absolutePath))) {
          incompleteDirs.push(absolutePath);
        }
        continue;
      }
      const relativeSyncKey = canonicalizeSyncKeyCase(
        `${prefix}/${scoped.relativeFile}`
      );
      await pushFile(entries, seen, absolutePath, relativeSyncKey, scoped.relativeFile, config, incompleteDirs, oversizedPaths, isPublishedLinkTarget, pairCandidates);
      continue;
    }
    const childAbs = path.resolve(base, ...scoped.child.split("/"));
    if (!pathStaysInside(base, childAbs)) {
      incompleteDirs.push(childAbs);
      continue;
    }
    // (Scope-base absence is handled once per scope above; a missing tree
    // child here is simply an empty tree.)
    // A junctioned tree root must not publish outside files under forged keys.
    if (await pathCrossesLink(childAbs, base)) {
      if (!(await isPublishedLinkTarget(childAbs))) {
        incompleteDirs.push(childAbs);
      }
      continue;
    }
    const files = await listFiles(childAbs, config.denySegments, incompleteDirs, isPublishedLinkTarget);
    for (const absolutePath of files) {
      const rel = path.relative(childAbs, absolutePath).split(path.sep).join("/");
      if (config.includeTreeFile && !config.includeTreeFile(scoped.scope, scoped.child, rel)) {
        continue;
      }
      const keyRel = `${scoped.child}/${rel}`;
      if (!config.mcpEnabled && config.isMcpFile(scoped.scope, keyRel)) {
        continue;
      }
      await pushFile(
        entries,
        seen,
        absolutePath,
        canonicalizeSyncKeyCase(`${prefix}/${keyRel}`),
        keyRel,
        config,
        incompleteDirs,
        oversizedPaths,
        isPublishedLinkTarget,
        pairCandidates
      );
    }
  }

  // Two-pass hardlink-pair validation: an AGENTS.md/GEMINI.md pair
  // key with nlink > 1 was tentatively accepted; it stays only when
  // its config↔root counterpart was enumerated with the SAME
  // dev+ino (the IDE's legitimate hardlink). A sensitive file merely
  // hardlinked under the pair name has no such counterpart (or a
  // different inode) and is expelled to incomplete.
  for (const candidate of pairCandidates) {
    const counterpart = entries.find(
      (e) => e.relativeSyncKey === candidate.counterpart
    );
    let verified = false;
    if (counterpart) {
      try {
        const st = await fs.lstat(counterpart.absolutePath);
        verified = st.dev === candidate.dev && st.ino === candidate.ino;
      } catch {
        verified = false;
      }
    }
    if (!verified) {
      const at = entries.findIndex((e) => e.relativeSyncKey === candidate.key);
      if (at >= 0) {
        entries.splice(at, 1);
      }
      seen.delete(candidate.key);
      incompleteDirs.push(candidate.absolutePath);
    }
  }

  return {
    entries: entries.sort((a, b) => a.relativeSyncKey.localeCompare(b.relativeSyncKey)),
    incompleteDirs,
    absentPrefixes,
    oversizedPaths,
  };
}

/** config↔root hardlink pair counterparts for the AGENTS/GEMINI exemption. */
const HARDLINK_PAIR_COUNTERPART: Record<string, string> = {
  "dot-gemini/AGENTS.md": "dot-gemini-root/AGENTS.md",
  "dot-gemini-root/AGENTS.md": "dot-gemini/AGENTS.md",
  "dot-gemini/GEMINI.md": "dot-gemini-root/GEMINI.md",
  "dot-gemini-root/GEMINI.md": "dot-gemini/GEMINI.md",
};

type HardlinkPairCandidate = {
  key: string;
  counterpart: string;
  dev: number;
  ino: number;
  absolutePath: string;
};

async function pushFile(
  entries: SyncFileEntry[],
  seen: Set<string>,
  absolutePath: string,
  relativeSyncKey: string,
  denyRelative: string,
  config: Pick<ScopedEnumConfig, "isExcluded" | "maxBytes" | "excludeGlobs">,
  incompleteDirs: string[],
  oversizedPaths: string[],
  isPublishedLinkTarget: (linkedPath: string) => Promise<boolean>,
  pairCandidates: HardlinkPairCandidate[]
): Promise<void> {
  if (seen.has(relativeSyncKey) || config.isExcluded(denyRelative)) {
    return;
  }
  // User-excluded paths skip silently BEFORE the malformed gate: an
  // excluded file with a malformed segment must not poison every Push
  // as incomplete.
  if (config.excludeGlobs?.some((glob) => minimatch(denyRelative, glob))) {
    return;
  }
  // Publish-side malformed gate (mirrors collectFiles): never publish
  // a key every read side rejects; mark incomplete so Push refuses.
  if (denyRelative.split("/").some(hasMalformedSyncKeySegment)) {
    incompleteDirs.push(absolutePath);
    return;
  }
  let lst: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    lst = await fs.lstat(absolutePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") {
      incompleteDirs.push(absolutePath);
    }
    return;
  }
  // One lstat drives symlink rejection, file check and size: a stat()
  // follow-up would re-open a check-then-publish TOCTOU on swapped links.
  if (lst.isSymbolicLink()) {
    if (!(await isPublishedLinkTarget(absolutePath))) {
      incompleteDirs.push(absolutePath);
    }
    return;
  }
  if (!lst.isFile()) {
    incompleteDirs.push(absolutePath);
    return;
  }
  // Hard-link firewall (parity with paths collectFiles): a file
  // hard-linked from outside the sync roots carries foreign bytes
  // under an innocent name; realpath cannot detect it. Extension
  // payloads legitimately hardlink inside extensions/; anywhere else
  // nlink > 1 reads as incomplete, never as content. Sole exemption:
  // the Antigravity AGENTS.md/GEMINI.md pair, which the IDE legitimately
  // hardlinks between ~/.gemini/config and ~/.gemini root. The pair
  // exemption is NOT by name alone: the entry is accepted
  // tentatively here and expelled after enumeration unless its
  // counterpart key was enumerated with the same dev+ino.
  // The extensions check looks at the scope-RELATIVE first segment
  // (denyRelative), matching paths parity — the prefixed sync key's
  // first segment is the scope prefix, never "extensions".
  const denyFirstSegment = denyRelative.split("/")[0] ?? "";
  const isExtensionsPayload = platformFoldsCase()
    ? win32TrimSegment(denyFirstSegment).toLowerCase() === "extensions"
    : denyFirstSegment === "extensions";
  const pairCounterpart = HARDLINK_PAIR_COUNTERPART[relativeSyncKey];
  if (
    typeof lst.nlink === "number" &&
    lst.nlink > 1 &&
    !isExtensionsPayload
  ) {
    if (pairCounterpart === undefined) {
      incompleteDirs.push(absolutePath);
      return;
    }
    pairCandidates.push({
      key: relativeSyncKey,
      counterpart: pairCounterpart,
      dev: lst.dev,
      ino: lst.ino,
      absolutePath,
    });
  }
  const limit = relativeSyncKey.toLowerCase().endsWith(".vsix")
    ? MAX_SYNC_VSIX_BYTES
    : config.maxBytes;
  if (lst.size > limit) {
    oversizedPaths.push(absolutePath);
    return;
  }
  seen.add(relativeSyncKey);
  entries.push({ absolutePath, relativeSyncKey });
}
