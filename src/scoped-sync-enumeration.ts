import * as fs from "node:fs/promises";
import * as path from "node:path";
import { minimatch } from "minimatch";
import { pathCrossesLink } from "./path-link-guard.js";
import type { SyncFileEntry } from "./types.js";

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

type ScopedTree = { kind: "tree"; scope: string; child: string };
type ScopedFile = { kind: "file"; scope: string; relativeFile: string };
type ScopedEntry = ScopedTree | ScopedFile;

export type ScopedPathEntry = ScopedEntry;

export function pathStaysInside(base: string, candidate: string): boolean {
  const root = path.resolve(base);
  const target = path.resolve(candidate);
  const relative = path.relative(root, target);
  if (relative === "") {
    return false;
  }
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function hasDotSegment(relative: string): boolean {
  return relative.split("/").some((part) => part === "" || part === "." || part === "..");
}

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

export function parseScopedPath(
  entry: string,
  scopes: ReadonlySet<string>
): ScopedEntry | undefined {
  const colon = entry.indexOf(":");
  if (colon <= 0) {
    return undefined;
  }
  const scope = entry.slice(0, colon);
  const pattern = entry.slice(colon + 1);
  if (!scopes.has(scope) || !pattern || hasDotSegment(pattern.replace(/\/\*\*$/, ""))) {
    return undefined;
  }
  if (pattern.endsWith("/**")) {
    const child = pattern.slice(0, -3);
    if (!child || child.endsWith("/")) {
      return undefined;
    }
    return { kind: "tree", scope, child };
  }
  if (pattern.includes("*")) {
    return undefined;
  }
  return { kind: "file", scope, relativeFile: pattern };
}

async function listFiles(
  dir: string,
  denySegments: ReadonlySet<string>,
  incompleteDirs: string[]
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
  for (const entry of entries) {
    if (denySegments.has(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      incompleteDirs.push(full);
      continue;
    }
    if (entry.isDirectory()) {
      const nested = await listFiles(full, denySegments, incompleteDirs);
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
          const nested = await listFiles(full, denySegments, incompleteDirs);
          for (const file of nested) {
            results.push(file);
          }
        } else {
          // Symlink (race replacement) or any other special file: record
          // incomplete instead of silently dropping the entry.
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
  const incompleteDirs: string[] = [];
  const absentPrefixes: string[] = [];
  const oversizedPaths: string[] = [];
  const checkedScopes = new Set<string>();
  const absentScopes = new Set<string>();
  const reportedMissingScopes = new Set<string>();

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
        incompleteDirs.push(absolutePath);
        continue;
      }
      const relativeSyncKey = `${prefix}/${scoped.relativeFile}`;
      await pushFile(entries, seen, absolutePath, relativeSyncKey, scoped.relativeFile, config, incompleteDirs, oversizedPaths);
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
      incompleteDirs.push(childAbs);
      continue;
    }
    const files = await listFiles(childAbs, config.denySegments, incompleteDirs);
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
        `${prefix}/${keyRel}`,
        keyRel,
        config,
        incompleteDirs,
        oversizedPaths
      );
    }
  }

  return {
    entries: entries.sort((a, b) => a.relativeSyncKey.localeCompare(b.relativeSyncKey)),
    incompleteDirs,
    absentPrefixes,
    oversizedPaths,
  };
}

async function pushFile(
  entries: SyncFileEntry[],
  seen: Set<string>,
  absolutePath: string,
  relativeSyncKey: string,
  denyRelative: string,
  config: Pick<ScopedEnumConfig, "isExcluded" | "maxBytes" | "excludeGlobs">,
  incompleteDirs: string[],
  oversizedPaths: string[]
): Promise<void> {
  if (seen.has(relativeSyncKey) || config.isExcluded(denyRelative)) {
    return;
  }
  if (config.excludeGlobs?.some((glob) => minimatch(denyRelative, glob))) {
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
  if (lst.isSymbolicLink() || !lst.isFile()) {
    incompleteDirs.push(absolutePath);
    return;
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
