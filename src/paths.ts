import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as vscode from "vscode";
import { minimatch } from "minimatch";
import { readSyncSetting } from "./ide-config.js";
import { stripSyncKeyPrefixForClassification } from "./sync-prefixes.js";
import { isSensitiveSyncFileName } from "./scoped-sync-enumeration.js";
import type { SyncFileEntry } from "./types.js";

export interface SyncRoots {
  cursorUser: string;
  dotCursor: string;
}

const DENYLIST_DIRS = [
  "extensions",
  "logs",
  "CachedData",
  "CachedExtensions",
  "CachedProfilesData",
  "Crashpad",
  "DawnCache",
  "GPUCache",
  "blob_storage",
  "Local Storage",
  "Session Storage",
  "Network",
  "shared_proto_db",
  "databases",
];

const DENYLIST_FILES = ["TransportSecurity"];

const DENYLIST_GLOBS = [
  "Cookies*",
  "*.db",
  "*.db-journal",
  "*.db-wal",
  "*.log",
  "*.pyc",
];

/** Path segments that must never be synced (matched anywhere in the relative path). */
const DENYLIST_PATH_SEGMENTS = ["__pycache__", "node_modules", ".git"];

/** skill-creator / skill-forge backup folder names (matched as path segments). */
const SKILL_BACKUP_SEGMENT_RE = /^skill-.+-backup$/;

const MAX_SYNC_VSIX_BYTES = 50 * 1024 * 1024;

/** True for skill-creator snapshot/backup directory names. */
export function isSkillArtifactSegment(name: string): boolean {
  return (
    name === "skill-snapshot" ||
    name.startsWith("skill-snapshot-") ||
    SKILL_BACKUP_SEGMENT_RE.test(name)
  );
}

function isSkillCreatorActivitySegment(name: string): boolean {
  return (
    name.startsWith("iteration-") ||
    name.startsWith("eval-") ||
    name === "outputs"
  );
}

/**
 * skill-creator/skill-forge eval workspaces nest SKILL.md under skill-snapshot/
 * (or skill-*-backup/). Cursor names skills after the immediate parent folder, so
 * syncing those artifacts registers bogus skills named "skill-snapshot".
 *
 * A legitimate skill whose folder name ends with `-workspace` (e.g.
 * `skills/my-agent-workspace/SKILL.md`) is still synced — only skill-creator
 * layouts (artifact / iteration / eval / outputs segments) are excluded.
 */
export function isSkillSyncArtifact(relativePath: string): boolean {
  const parts = relativePath.split("/").filter(Boolean);
  if (parts[0] !== "skills" || parts.length < 2) {
    return false;
  }

  if (parts.some((part) => isSkillArtifactSegment(part))) {
    return true;
  }

  // Top-level directory is itself an artifact name (bogus skill folder).
  if (isSkillArtifactSegment(parts[1]!)) {
    return true;
  }

  if (parts[1]!.endsWith("-workspace")) {
    return parts.some((part) => isSkillCreatorActivitySegment(part));
  }

  return false;
}

/**
 * True when a sync key must not be pushed or restored (hard denylist + user excludeGlobs).
 * Accepts full keys (`dot-cursor/skills/...`) or root-relative paths (`skills/...`).
 */
export function isExcludedSyncKey(
  syncKey: string,
  excludeGlobs?: string[]
): boolean {
  const rel = stripSyncKeyPrefixForClassification(syncKey);

  if (isDenylisted(rel) || isSkillSyncArtifact(rel)) {
    return true;
  }

  if (isMcpSyncKey(syncKey) && !isMcpSyncEnabled()) {
    return true;
  }

  const globs =
    excludeGlobs ??
    readSyncSetting<string[]>("excludeGlobs") ??
    [];
  return globs.some((g) => minimatch(rel, g));
}

/** Sync keys under `dot-cursor/skills/` that are skill-creator artifacts. */
export function listSkillArtifactSyncKeys(
  manifestFiles: Record<string, unknown>
): string[] {
  return Object.keys(manifestFiles).filter((key) =>
    isSkillSyncArtifact(stripSyncKeyPrefixForClassification(key))
  );
}

/** One home/env validation for every source (env vars, homedir(),
 * userInfo()): platform-absolute, and on win32 drive-absolute or UNC
 * (`\\host\share` or `//host/share`) — never a drive-less rooted path,
 * which path.join would resolve against the current drive. */
export function isUsableHomePath(
  v: string | undefined,
  platform: NodeJS.Platform = process.platform
): v is string {
  if (!v) {
    return false;
  }
  const platPath = platform === "win32" ? path.win32 : path.posix;
  if (!platPath.isAbsolute(v)) {
    return false;
  }
  if (platform !== "win32") {
    return true;
  }
  return (
    /^[A-Za-z]:[\\/]/.test(v) || v.startsWith("\\\\") || /^\/\/[^/]/.test(v)
  );
}

export function resolveSyncRoots(
  platform: NodeJS.Platform = process.platform
): SyncRoots {
  const platPath = platform === "win32" ? path.win32 : path.posix;
  const envAbs = (v: string | undefined): string | undefined =>
    isUsableHomePath(v, platform) ? v : undefined;
  const homeFallback = (): string => {
    // Only the requested platform's path rules count: a host-absolute home
    // for a foreign platform would build mixed-separator hybrid roots.
    const envHome =
      platform === "win32" ? process.env["USERPROFILE"] : process.env["HOME"];
    if (isUsableHomePath(envHome, platform)) {
      return envHome;
    }
    const hd = os.homedir();
    if (isUsableHomePath(hd, platform)) {
      return hd;
    }
    try {
      const uiHome = os.userInfo().homedir;
      if (isUsableHomePath(uiHome, platform)) {
        return uiHome;
      }
    } catch {
      // No passwd entry (arbitrary-uid container): fail closed below.
    }
    throw new Error("Cannot determine an absolute home directory for IDE Sync layouts");
  };
  if (platform === "win32") {
    const appData = envAbs(process.env["APPDATA"]) || platPath.join(homeFallback(), "AppData", "Roaming");
    const userProfile = envAbs(process.env["USERPROFILE"]) || homeFallback();
    return {
      cursorUser: platPath.join(appData, "Cursor", "User"),
      dotCursor: platPath.join(userProfile, ".cursor"),
    };
  }

  if (platform === "darwin") {
    const home = homeFallback();
    return {
      cursorUser: platPath.join(home, "Library", "Application Support", "Cursor", "User"),
      dotCursor: platPath.join(home, ".cursor"),
    };
  }

  const configHome = envAbs(process.env["XDG_CONFIG_HOME"]) || platPath.join(homeFallback(), ".config");
  return {
    cursorUser: platPath.join(configHome, "Cursor", "User"),
    dotCursor: platPath.join(homeFallback(), ".cursor"),
  };
}

export function isMcpSyncEnabled(): boolean {
  return readSyncSetting<boolean>("mcp.syncEnabled") ?? true;
}

/** Root-only MCP config files (`dot-cursor/mcp.json` and `cursor-user/mcp.json`). */
export function isMcpSyncKey(syncKey: string): boolean {
  return (
    syncKey === "dot-grokbuild/mcp.json" ||
    syncKey === "grokbuild-user/mcp.json" ||
    syncKey === "dot-cursor/mcp.json" ||
    syncKey === "cursor-user/mcp.json" ||
    syncKey === "devin-agent/mcp_config.json" ||
    syncKey === "codeium-legacy/mcp_config.json" ||
    syncKey === "codeium-legacy/windsurf/mcp_config.json" ||
    syncKey === "dot-gemini/mcp_config.json"
  );
}

export const MCP_PRESERVE_SYNC_KEYS = [
  "dot-grokbuild/mcp.json",
  "grokbuild-user/mcp.json",
  "dot-cursor/mcp.json",
  "cursor-user/mcp.json",
  "devin-agent/mcp_config.json",
  "codeium-legacy/mcp_config.json",
  "codeium-legacy/windsurf/mcp_config.json",
  "dot-gemini/mcp_config.json",
] as const;

/** Clone/remote copies kept when the matching sync toggle is off (not deleted, not pulled). */
export function isToggleOffPreservedSyncKey(syncKey: string): boolean {
  return isMcpSyncKey(syncKey) && !isMcpSyncEnabled();
}

export interface SyncEnumerationResult {
  entries: SyncFileEntry[];
  /** Subtrees skipped because they exceeded the walk depth cap. */
  incompleteDirs: string[];
  /**
   * Sync-key prefixes whose root directory does not exist at all. An absent
   * root enumerates as legitimately empty, which destructive consumers must
   * not mirror-delete against when the clone still holds that prefix.
   */
  absentPrefixes?: string[];
  /**
   * Present-but-oversized files skipped by the size cap. Destructive
   * consumers refuse only when the clone holds those keys (a never-synced
   * oversized file must not brick bootstrap pushes).
   */
  oversizedPaths?: string[];
}

export async function enumerateSyncFiles(
  roots?: SyncRoots
): Promise<SyncFileEntry[]> {
  return (await enumerateSyncFilesWithCompleteness(roots)).entries;
}

export async function enumerateSyncFilesWithCompleteness(
  roots?: SyncRoots
): Promise<SyncEnumerationResult> {
  const resolved = roots ?? resolveSyncRoots();
  let enabledPaths = getDefaultEnabledPaths();
  const excludeGlobs = readSyncSetting<string[]>("excludeGlobs") ?? [];
  const maxFileSizeKB = readSyncSetting<number>("maxFileSizeKB") ?? 512;
  const maxBytes = maxFileSizeKB * 1024;

  if (isMcpSyncEnabled() && !enabledPaths.includes("mcp.json")) {
    enabledPaths = [...enabledPaths, "mcp.json"];
  }

  const entries: SyncFileEntry[] = [];
  const incompleteDirs: string[] = [];
  const absentPrefixes: string[] = [];
  const oversizedPaths: string[] = [];

  await collectFiles(
    resolved.cursorUser,
    "grokbuild-user",
    enabledPaths,
    excludeGlobs,
    maxBytes,
    entries,
    incompleteDirs,
    absentPrefixes,
    oversizedPaths
  );
  await collectFiles(
    resolved.dotCursor,
    "dot-grokbuild",
    enabledPaths,
    excludeGlobs,
    maxBytes,
    entries,
    incompleteDirs,
    absentPrefixes,
    oversizedPaths
  );

  return {
    entries: entries.sort((a, b) => a.relativeSyncKey.localeCompare(b.relativeSyncKey)),
    incompleteDirs,
    absentPrefixes,
    oversizedPaths,
  };
}

async function collectFiles(
  rootDir: string,
  prefix: string,
  includeGlobs: string[],
  excludeGlobs: string[],
  maxBytes: number,
  result: SyncFileEntry[],
  incompleteDirs: string[],
  absentPrefixes: string[],
  oversizedPaths: string[]
): Promise<void> {
  let rootStat: import("node:fs").Stats;
  try {
    rootStat = await fs.stat(rootDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      absentPrefixes.push(prefix);
      return;
    }
    // Unreadable root: treat as incomplete, never as legitimately absent.
    incompleteDirs.push(rootDir);
    return;
  }
  if (!rootStat.isDirectory()) {
    // A regular file (or broken symlink target) at the root must not read
    // as a legitimately empty enumeration: push would mirror-delete all.
    incompleteDirs.push(rootDir);
    return;
  }

  const allFiles = await walkDirectory(
    rootDir,
    {
      rootDirs: includedRootDirectories(includeGlobs),
      rootDir,
      isExcludedRel: (rel: string) =>
        isDenylisted(rel) ||
        isSkillSyncArtifact(rel) ||
        !includeGlobs.some((g) =>
          minimatch(rel, g, { dot: true, nocase: process.platform === "win32" })
        ) ||
        excludeGlobs.some((g) =>
          minimatch(rel, g, { dot: true, nocase: process.platform === "win32" })
        ),
    },
    0,
    incompleteDirs
  );
  for (const absPath of allFiles) {
    const rel = path.relative(rootDir, absPath).split(path.sep).join("/");

    if (isDenylisted(rel)) {
      continue;
    }

    if (rel === "mcp.json" && !isMcpSyncEnabled()) {
      continue;
    }

    const matchesInclude = includeGlobs.some((g) =>
      minimatch(rel, g, { dot: true, nocase: process.platform === "win32" })
    );
    if (!matchesInclude) {
      continue;
    }

    const matchesExclude = excludeGlobs.some((g) =>
      minimatch(rel, g, { dot: true, nocase: process.platform === "win32" })
    );
    if (matchesExclude) {
      continue;
    }

    try {
      const stat = await fs.stat(absPath);
      const sizeLimit = rel.toLowerCase().endsWith(".vsix")
        ? MAX_SYNC_VSIX_BYTES
        : maxBytes;
      if (stat.size > sizeLimit) {
        oversizedPaths.push(absPath);
        continue;
      }
      // Hard-link firewall: a file hard-linked from OUTSIDE the sync
      // roots (e.g. skills/notes.md -> ~/.ssh/id_rsa) carries foreign
      // bytes under an innocent name; realpath cannot detect it.
      // Extension payloads legitimately hardlink inside extensions/;
      // anywhere else, nlink > 1 reads as incomplete, never as content.
      if (
        typeof stat.nlink === "number" &&
        stat.nlink > 1 &&
        rel.split("/")[0] !== "extensions"
      ) {
        incompleteDirs.push(absPath);
        continue;
      }
    } catch {
      // Vanished or unreadable between listing and stat: incomplete, so
      // destructive consumers refuse instead of reading it as deleted.
      incompleteDirs.push(absPath);
      continue;
    }

    result.push({
      absolutePath: absPath,
      relativeSyncKey: `${prefix}/${rel}`,
    });
  }
}

/** Win32 APIs strip trailing dots/spaces: match denylist checks on the
 * normalized name so `secret.pem.` / `api.key ` cannot smuggle secrets. */
export function win32TrimSegment(seg: string): string {
  return process.platform === "win32" ? seg.replace(/[. ]+$/, "") : seg;
}

function segmentInList(list: readonly string[], seg: string): boolean {
  const trimmed = win32TrimSegment(seg);
  if (process.platform === "win32") {
    const folded = trimmed.toLowerCase();
    return list.some((item) => item.toLowerCase() === folded);
  }
  return list.includes(trimmed);
}

/** Exact secret-material directory segment (not merely token/secret-flavored). */
function isExactSecretSegment(seg: string): boolean {
  const clean = win32TrimSegment(seg);
  return (
    // .envrc (direnv) matches too: it commonly holds exported secrets.
    /^\.env(rc)?($|\.)/i.test(clean) ||
    // Double extensions too: key.pem.md / cert.pem.backup are key
    // material with a documentation suffix, not documents.
    /\.(pem|key|p12|pfx|ppk)(\.|$)/i.test(clean) ||
    /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/i.test(clean)
  );
}

/** Well-known secret container directories, blocked at any depth. A skill
 * literally named "token-auth" is not in this set and still syncs. */
const SECRET_CONTAINER_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  "credentials",
  "credential-store",
  "secrets",
]);

function isDenylisted(relativePath: string): boolean {
  const parts = relativePath.split("/");
  const topDir = parts[0];

  if (topDir && segmentInList(DENYLIST_DIRS, topDir)) {
    return true;
  }

  if (parts.some((part) => segmentInList(DENYLIST_PATH_SEGMENTS, part))) {
    return true;
  }

  if (isSkillSyncArtifact(relativePath)) {
    return true;
  }

  const rawFileName = parts[parts.length - 1];
  const fileName = rawFileName ? win32TrimSegment(rawFileName) : rawFileName;
  if (fileName && segmentInList(DENYLIST_FILES, fileName)) {
    return true;
  }

  if (fileName) {
    for (const glob of DENYLIST_GLOBS) {
      if (minimatch(fileName, glob, { nocase: process.platform === "win32" })) {
        return true;
      }
    }
  }
  // Same secret-material posture as the scoped hosts: `.env*`, key files,
  // `*token*`/`*secret*`/`*credential*` names never sync from either root.
  // Intermediate directory segments block on exact secret material and on
  // well-known secret containers (.ssh, .aws, credentials, ...): a skill
  // literally named "token-auth" still syncs, but secrets parked under an
  // innocuous-looking directory name do not.
  if (fileName && isSensitiveSyncFileName(fileName)) {
    return true;
  }
  // Exact secret material as the LEAF name too (id_rsa.backup, cert.pem
  // variants the extension-based checks miss): intermediate-only checks
  // let a doubled-extension key file slip into the sync set.
  if (fileName && isExactSecretSegment(fileName)) {
    return true;
  }
  if (
    parts
      .slice(0, -1)
      .some(
        (seg) =>
          isExactSecretSegment(seg) ||
          SECRET_CONTAINER_SEGMENTS.has(win32TrimSegment(seg).toLowerCase())
      )
  ) {
    return true;
  }

  return false;
}

/**
 * Root directory names an include glob can enter.
 * `undefined` means a pattern starts with a wildcard, so every root directory
 * may match and the walk cannot prune.
 */
export function includedRootDirectories(includeGlobs: string[]): Set<string> | undefined {
  const dirs = new Set<string>();
  for (const glob of includeGlobs) {
    const slash = glob.indexOf("/");
    const first = slash === -1 ? glob : glob.slice(0, slash);
    if (!first || first.includes("*") || first.includes("?") || first.includes("[")) {
      return undefined;
    }
    if (slash !== -1) {
      dirs.add(first);
    }
  }
  return dirs;
}

/** Append without spreading. A large directory exceeds the argument limit and throws. */
export function appendWalkedFiles(target: string[], extra: readonly string[]): void {
  for (const file of extra) {
    target.push(file);
  }
}

const MAX_WALK_DEPTH = 64;

interface WalkOptions {
  rootDirs?: Set<string>;
  rootDir?: string;
  /** True when the root-relative posix path is outside the sync set
   * (denylisted / skill artifact / not included / user-excluded). */
  isExcludedRel?: (relPosix: string) => boolean;
}

async function walkDirectory(
  dir: string,
  options: WalkOptions | undefined,
  depth: number,
  incompleteDirs: string[]
): Promise<string[]> {
  if (depth > MAX_WALK_DEPTH) {
    // Skip only this too-deep subtree and mark the enumeration incomplete:
    // push refuses to mirror-delete against a partial enumeration, while
    // unrelated shallow files remain enumerated for read-only uses.
    incompleteDirs.push(dir);
    return [];
  }
  const results: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    // Vanished/unreadable mid-walk (including the root): incomplete, never
    // a legitimately empty subtree.
    incompleteDirs.push(dir);
    return results;
  }
  const atRoot = depth === 0;
  const rootDirs = options?.rootDirs;
  const rootDir = options?.rootDir;
  const fold = (seg: string): string =>
    process.platform === "win32" ? win32TrimSegment(seg).toLowerCase() : seg;
  const rootDirPruned = (name: string): boolean => {
    if (!atRoot) {
      return false;
    }
    if (segmentInList(DENYLIST_DIRS, name)) {
      return true;
    }
    if (rootDirs === undefined) {
      return false;
    }
    if (process.platform === "win32") {
      const folded = fold(name);
      return ![...rootDirs].some((d) => fold(d) === folded);
    }
    return !rootDirs.has(name);
  };
  const relOf = (fullPath: string): string =>
    rootDir
      ? path.relative(rootDir, fullPath).split(path.sep).join("/")
      : path.basename(fullPath);
  const classifyExcluded = (fullPath: string, name: string): boolean => {
    if (options?.isExcludedRel && rootDir) {
      return options.isExcludedRel(relOf(fullPath));
    }
    return (
      segmentInList(DENYLIST_PATH_SEGMENTS, name) || rootDirPruned(name)
    );
  };
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      // Classify through the same predicate collectFiles uses: a symlink
      // whose would-be key is outside the sync set (e.g. the common
      // ~/.cursor/extensions junction) is pruned silently; an included
      // symlink (settings.json, a skills folder) flags incomplete.
      if (!classifyExcluded(fullPath, entry.name)) {
        incompleteDirs.push(fullPath);
      }
      continue;
    }
    if (entry.isDirectory()) {
      if (segmentInList(DENYLIST_PATH_SEGMENTS, entry.name)) {
        continue;
      }
      if (rootDirPruned(entry.name)) {
        continue;
      }
      const sub = await walkDirectory(
        fullPath,
        options ? { ...options, rootDirs: undefined } : undefined,
        depth + 1,
        incompleteDirs
      );
      appendWalkedFiles(results, sub);
    } else if (entry.isFile()) {
      results.push(fullPath);
    } else {
      // FIFO/socket/block device or an unknown Dirent type (some
      // filesystems report DT_UNKNOWN): resolve via lstat instead of
      // silently dropping the entry from a "complete" enumeration.
      try {
        const st = await fs.lstat(fullPath);
        if (st.isFile()) {
          results.push(fullPath);
        } else if (st.isDirectory()) {
          // DT_UNKNOWN filesystem: recurse like an explicit directory, or
          // the whole subtree vanishes from a "complete" enumeration.
          if (segmentInList(DENYLIST_PATH_SEGMENTS, entry.name)) {
            continue;
          }
          if (rootDirPruned(entry.name)) {
            continue;
          }
          const sub = await walkDirectory(
            fullPath,
            options ? { ...options, rootDirs: undefined } : undefined,
            depth + 1,
            incompleteDirs
          );
          appendWalkedFiles(results, sub);
        } else if (!classifyExcluded(fullPath, entry.name)) {
          incompleteDirs.push(fullPath);
        }
      } catch {
        if (!classifyExcluded(fullPath, entry.name)) {
          incompleteDirs.push(fullPath);
        }
      }
    }
  }
  return results;
}

export function getDefaultEnabledPaths(): string[] {
  return [
    "settings.json",
    "keybindings.json",
    "snippets/**",
    "extensions.json",
    "vsix/**",
    "hooks.json",
    "hooks/**",
    "agents/**/*.md",
    "skills/**",
  ];
}

export function syncKeyToGistFileName(syncKey: string): string {
  return syncKey.replace(/\//g, "--");
}

export function gistFileNameToSyncKey(gistFileName: string): string {
  return gistFileName.replace(/--/g, "/");
}
