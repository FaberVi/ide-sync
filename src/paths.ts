import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as vscode from "vscode";
import { minimatch } from "minimatch";
import { readSyncSetting } from "./ide-config.js";
import {
  hasMalformedSyncKeySegment,
  isSkillArtifactSegment,
  platformFoldsCase,
  stripSyncKeyPrefixForClassification,
  win32TrimSegment,
} from "./sync-prefixes.js";
export { isSkillArtifactSegment, win32TrimSegment };
import { canonicalizeSyncKeyCase } from "./sync-key-canon.js";
import { isSensitiveSyncFileName } from "./scoped-sync-enumeration.js";
import { isUsableHomePath } from "./home-path.js";
import {
  agentStoreBasePath,
  agentStoreCanonicalUnresolved,
  agentStoreFilesRootHasSkills,
  agentStoreIsCanonicalSkillsRoot,
  agentStoreLooseShadowAmbiguous,
  resolveAgentStoreScan,
} from "./agent-store.js";
import { computeChecksum } from "./packaging.js";
import { excludeJsonKeysForSyncKey } from "./json-key-filter.js";
import { transformForSyncRepository } from "./sync-transform.js";
import type { SyncFileEntry } from "./types.js";

export interface SyncRoots {
  cursorUser: string;
  dotCursor: string;
  /**
   * Personal agent store `files/` root (skills under `skills/`), when the
   * store could be identified unambiguously. It is the canonical skills
   * source only while `agentStoreSkillsCanonical` holds (store mounted
   * with skills — the observable equivalent of Cursor's "Sync Skills for
   * Cloud Agents" being on); otherwise `~/.cursor/skills` is canonical
   * and the store is ignored entirely. Exactly one root is ever read or
   * written for `skills/**` keys.
   */
  agentStoreFiles?: string;
  /** True when the agent store above is the canonical skills source. */
  agentStoreSkillsCanonical?: boolean;
  /**
   * True when a personal-named agent store exists but was rejected for
   * link-shaped components (see personalAgentStoreBaseBlocked):
   * enumeration then reports incomplete instead of falling back to the
   * shadow `~/.cursor/skills` copy.
   */
  agentStoreBlocked?: boolean;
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

const MAX_SYNC_VSIX_BYTES = 50 * 1024 * 1024;

// `isSkillArtifactSegment` is defined in sync-prefixes.ts (shared
// with the agent-store probes without an import cycle) and
// re-exported above for existing importers.

function isSkillCreatorActivitySegment(name: string): boolean {
  // Case-fold only where the filesystem does: on Linux `Outputs/` or
  // `Iteration-1/` under a `-workspace` folder are legitimate names.
  const checked = platformFoldsCase() ? name.toLowerCase() : name;
  return (
    checked.startsWith("iteration-") ||
    checked.startsWith("eval-") ||
    checked === "outputs"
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
  const head = platformFoldsCase() ? parts[0]?.toLowerCase() : parts[0];
  if (head !== "skills" || parts.length < 2) {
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
  // Mirror the enumeration matchers exactly (dot segments and win32 nocase),
  // so a glob excludes the same keys at push enumeration and at pull restore.
  return globs.some((g) =>
    minimatch(rel, g, { dot: true, nocase: platformFoldsCase() })
  );
}

/** Sync keys under `dot-cursor/skills/` that are skill-creator artifacts. */
export function listSkillArtifactSyncKeys(
  manifestFiles: Record<string, unknown>
): string[] {
  return Object.keys(manifestFiles).filter((key) =>
    isSkillSyncArtifact(stripSyncKeyPrefixForClassification(key))
  );
}

export { isUsableHomePath } from "./home-path.js";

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
    if (envHome !== undefined && envHome !== "") {
      throw new Error("Cannot determine an absolute home directory for IDE Sync layouts");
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
  // One atomic scan: blocked and the files root come from the same
  // filesystem instant (splitting them across scans let a swapped
  // component produce a stale blocked=false + no-root snapshot).
  // Blocked propagates even when a valid root was also found (one
  // valid candidate plus a link-shaped candidate is ambiguous: the
  // valid root must not silently win). A blocked verdict suppresses
  // the store root in the snapshot entirely: consumers must never see
  // a usable root next to the blocked flag.
  const scan = resolveAgentStoreScan(platform);
  let agentStoreBlocked = scan.blocked;
  let storeFiles = agentStoreBlocked ? undefined : scan.filesRoot;
  // Folder-aware canonical verdict (see agentStoreIsCanonicalSkillsRoot):
  // a store holding only loose files does not displace real skill
  // folders under ~/.cursor/skills. When BOTH sides hold countable
  // content (store loose files, shadow folders) neither source can
  // win wholesale: mark blocked so skills fail closed instead of
  // mirror-deleting the losing side's remote keys.
  const applyAmbiguity = (dotCursor: string): void => {
    if (
      storeFiles &&
      agentStoreLooseShadowAmbiguous(storeFiles, dotCursor)
    ) {
      agentStoreBlocked = true;
      storeFiles = undefined;
    }
  };
  const canonicalFor = (dotCursor: string): boolean | undefined =>
    storeFiles
      ? agentStoreIsCanonicalSkillsRoot({
          dotCursor,
          agentStoreFiles: storeFiles,
          agentStoreBlocked,
        })
      : undefined;
  if (platform === "win32") {
    const appData = envAbs(process.env["APPDATA"]) || platPath.join(homeFallback(), "AppData", "Roaming");
    const userProfile = envAbs(process.env["USERPROFILE"]) || homeFallback();
    const dotCursor = platPath.join(userProfile, ".cursor");
    applyAmbiguity(dotCursor);
    return {
      cursorUser: platPath.join(appData, "Cursor", "User"),
      dotCursor,
      agentStoreFiles: storeFiles,
      agentStoreSkillsCanonical: canonicalFor(dotCursor),
      agentStoreBlocked,
    };
  }

  if (platform === "darwin") {
    const home = homeFallback();
    const dotCursor = platPath.join(home, ".cursor");
    applyAmbiguity(dotCursor);
    return {
      cursorUser: platPath.join(home, "Library", "Application Support", "Cursor", "User"),
      dotCursor,
      agentStoreFiles: storeFiles,
      agentStoreSkillsCanonical: canonicalFor(dotCursor),
      agentStoreBlocked,
    };
  }

  const configHome = envAbs(process.env["XDG_CONFIG_HOME"]) || platPath.join(homeFallback(), ".config");
  const dotCursor = platPath.join(homeFallback(), ".cursor");
  applyAmbiguity(dotCursor);
  return {
    cursorUser: platPath.join(configHome, "Cursor", "User"),
    dotCursor,
    agentStoreFiles: storeFiles,
    agentStoreSkillsCanonical: canonicalFor(dotCursor),
    agentStoreBlocked,
  };
}

export function isMcpSyncEnabled(): boolean {
  return readSyncSetting<boolean>("mcp.syncEnabled") ?? true;
}

/**
 * Root-only MCP config files (`dot-cursor/mcp.json` and `cursor-user/mcp.json`).
 * Case-insensitive: win32 enumeration matches globs nocase and preserves
 * on-disk case, so a pushed `MCP.JSON` key must still read as an MCP key
 * (toggle-off preservation) on every machine.
 */
export function isMcpSyncKey(syncKey: string): boolean {
  const key = syncKey.toLowerCase();
  return (
    key === "dot-grokbuild/mcp.json" ||
    key === "grokbuild-user/mcp.json" ||
    key === "dot-cursor/mcp.json" ||
    key === "cursor-user/mcp.json" ||
    key === "devin-agent/mcp_config.json" ||
    key === "codeium-legacy/mcp_config.json" ||
    key === "codeium-legacy/windsurf/mcp_config.json" ||
    key === "dot-gemini/mcp_config.json"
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
  /**
   * `dot-grokbuild/skills/**` keys present in the NON-canonical
   * `~/.cursor/skills` copy (while the agent store is canonical) whose
   * canonical-store counterpart is missing or has different stripped
   * content. Identical shadow copies are not listed. Push refuses when
   * the clone holds any of these keys, because mirror-deletion would
   * otherwise publish their loss; the files themselves are never read
   * as sync entries, written, or deleted by sync.
   */
  shadowedSkillKeys?: string[];
}

export async function enumerateSyncFiles(
  roots?: SyncRoots
): Promise<SyncFileEntry[]> {
  return (await enumerateSyncFilesWithCompleteness(roots)).entries;
}

async function strippedEntryChecksum(entry: SyncFileEntry): Promise<string | undefined> {
  try {
    const buf = await fs.readFile(entry.absolutePath);
    return computeChecksum(
      transformForSyncRepository(buf, entry.relativeSyncKey)
    );
  } catch {
    return undefined;
  }
}

/**
 * Keys whose non-canonical `~/.cursor/skills` copy diverges from the
 * canonical agent-store copy (missing there, unreadable, or a different
 * stripped checksum). Identical shadow copies are harmless leftovers of
 * the pre-migration layout and are not reported.
 */
async function divergentShadowedSkillKeys(
  shadow: readonly SyncFileEntry[],
  canonical: readonly SyncFileEntry[]
): Promise<string[]> {
  // Enumeration on case-folding platforms preserves on-disk case, so
  // a shadow key may differ only by case from its canonical twin.
  const foldKey = (key: string): string =>
    platformFoldsCase() ? key.toLowerCase() : key;
  const canonicalByKey = new Map(
    canonical.map((entry) => [foldKey(entry.relativeSyncKey), entry])
  );
  const divergent: string[] = [];
  for (const shadowEntry of shadow) {
    const canonicalEntry = canonicalByKey.get(foldKey(shadowEntry.relativeSyncKey));
    if (!canonicalEntry) {
      divergent.push(shadowEntry.relativeSyncKey);
      continue;
    }
    // Size pre-check: different sizes diverge without reading either
    // file (the common case for stale shadow copies). Only valid when
    // the key has no excluded JSON keys — stripping changes raw size,
    // so strippable keys always go through the checksum comparison.
    // Stripping can only change files that are JSON and have excluded
    // keys configured; every other file's raw size is decisive.
    const strippable =
      excludeJsonKeysForSyncKey(shadowEntry.relativeSyncKey).length > 0 &&
      /\.json$/i.test(shadowEntry.relativeSyncKey);
    if (!strippable) {
      let sameSize = false;
      try {
        const [shadowStat, canonicalStat] = await Promise.all([
          fs.stat(shadowEntry.absolutePath),
          fs.stat(canonicalEntry.absolutePath),
        ]);
        sameSize = shadowStat.size === canonicalStat.size;
      } catch {
        sameSize = false;
      }
      if (!sameSize) {
        divergent.push(shadowEntry.relativeSyncKey);
        continue;
      }
    }
    const [shadowHash, canonicalHash] = await Promise.all([
      strippedEntryChecksum(shadowEntry),
      strippedEntryChecksum(canonicalEntry),
    ]);
    if (shadowHash === undefined || shadowHash !== canonicalHash) {
      divergent.push(shadowEntry.relativeSyncKey);
    }
  }
  return divergent;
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
  // Exactly one skills source is canonical (see agent-store.ts): when the
  // personal agent store holds skills it replaces `~/.cursor/skills`
  // wholesale; the shadow copy is never enumerated as sync entries.
  const storeIsCanonical =
    resolved.agentStoreFiles !== undefined &&
    agentStoreIsCanonicalSkillsRoot(resolved);
  // Hand-built roots may omit the blocked flag: the derivation in
  // agentStoreCanonicalUnresolved (blocked base / loose-vs-shadow
  // ambiguity) must fail closed here exactly like an explicit flag.
  const skillsUnresolved =
    resolved.agentStoreBlocked === true ||
    agentStoreCanonicalUnresolved(resolved);
  if (skillsUnresolved) {
    // A personal store exists but is link-shaped: enumerating the
    // shadow ~/.cursor/skills as canonical would mirror-delete the
    // store-served skills on Push. Mark incomplete so Push refuses.
    incompleteDirs.push(
      `agent-store-unusable:${agentStoreBasePath() ?? resolved.dotCursor}`
    );
  }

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
    storeIsCanonical || skillsUnresolved
      ? [...excludeGlobs, "skills/**"]
      : excludeGlobs,
    maxBytes,
    entries,
    incompleteDirs,
    absentPrefixes,
    oversizedPaths
  );

  let shadowedSkillKeys: string[] = [];
  if (storeIsCanonical) {
    // Skills only: the store root holds unrelated trees (rules, scripts,
    // canvases, a possible root mcp.json/settings.json) that must never
    // enter the `dot-grokbuild/` sync set through this pass.
    const storeEntries: SyncFileEntry[] = [];
    const storeIncomplete: string[] = [];
    const storeAbsent: string[] = [];
    await collectFiles(
      resolved.agentStoreFiles!,
      "dot-grokbuild",
      ["skills/**"],
      excludeGlobs,
      maxBytes,
      storeEntries,
      storeIncomplete,
      storeAbsent,
      oversizedPaths
    );
    incompleteDirs.push(...storeIncomplete);
    // A missing store root is an absent prefix like any other: Push's
    // absent-root guard must refuse instead of mirror-deleting every
    // skill key the clone still holds. Scope the absence to skills
    // only: the dotCursor walk already enumerated the rest of
    // dot-grokbuild successfully.
    absentPrefixes.push(
      ...storeAbsent.map((prefix) =>
        prefix === "dot-grokbuild" ? "dot-grokbuild/skills" : prefix
      )
    );
    entries.push(...storeEntries);

    // The shadow `~/.cursor/skills` copy contributes no entries, but a
    // divergent shadow key that the clone still holds would be
    // mirror-deleted by Push: report those keys so Push can refuse.
    const shadowEntries: SyncFileEntry[] = [];
    const shadowIncomplete: string[] = [];
    const shadowAbsent: string[] = [];
    const shadowOversized: string[] = [];
    await collectFiles(
      resolved.dotCursor,
      "dot-grokbuild",
      ["skills/**"],
      excludeGlobs,
      maxBytes,
      shadowEntries,
      shadowIncomplete,
      shadowAbsent,
      shadowOversized
    );
    if (shadowIncomplete.length > 0) {
      incompleteDirs.push(
        `noncanonical-skills-incomplete:${path.join(resolved.dotCursor, "skills")}`
      );
    }
    shadowedSkillKeys = await divergentShadowedSkillKeys(
      shadowEntries,
      storeEntries
    );
    // Oversized shadow files never reach divergentShadowedSkillKeys:
    // surface them as divergent too, or Push mirror-deletes the remote
    // copy of a key whose only local copy sits oversized in the shadow.
    for (const abs of shadowOversized) {
      const rel = path
        .relative(resolved.dotCursor, abs)
        .split(path.sep)
        .join("/");
      const key = `dot-grokbuild/${rel}`;
      if (!shadowedSkillKeys.includes(key)) {
        shadowedSkillKeys.push(key);
      }
    }
  }

  return {
    entries: entries.sort((a, b) => a.relativeSyncKey.localeCompare(b.relativeSyncKey)),
    incompleteDirs,
    absentPrefixes,
    oversizedPaths,
    shadowedSkillKeys:
      shadowedSkillKeys.length > 0 ? shadowedSkillKeys : undefined,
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

  // Segment-prefix test between a rel path and an include glob's static
  // (pre-wildcard) segments, either direction: `hooks` is a prefix of
  // `hooks/**`, `agents/sub` sits under `agents/**/*.md`'s static root.
  const staticSegsOf = (glob: string): string[] => {
    const segs: string[] = [];
    for (const seg of glob.split("/")) {
      if (/[*?[{]/.test(seg)) {
        break;
      }
      segs.push(seg);
    }
    return segs;
  };
  const foldSeg = (seg: string): string =>
    platformFoldsCase() ? seg.toLowerCase() : seg;
  const segPrefixEitherWay = (a: string[], b: string[]): boolean => {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i += 1) {
      if (foldSeg(a[i]!) !== foldSeg(b[i]!)) {
        return false;
      }
    }
    return true;
  };
  const includeStatics = includeGlobs.map(staticSegsOf);
  // A container counts as user-excluded only when a glob covers it
  // ENTIRELY: the glob matches the container itself, or every
  // remaining segment after the container prefix is `**` (a tree
  // glob like `skills/**`). A deeper wildcard (`skills/**/*.md`)
  // excludes only some files below — the container must stay
  // included so a linked container still flags incomplete instead
  // of silently mirror-deleting the non-matching remote keys.
  const globFullyCoversContainer = (g: string, segs: string[]): boolean => {
    if (minimatch(segs.join("/"), g, { dot: true, nocase: platformFoldsCase() })) {
      return true;
    }
    const gsegs = g.split("/");
    if (gsegs.length <= segs.length) {
      return false;
    }
    for (let i = 0; i < segs.length; i += 1) {
      const gseg = gsegs[i]!;
      if (/[*?[{]/.test(gseg) || foldSeg(gseg) !== foldSeg(segs[i]!)) {
        return false;
      }
    }
    return gsegs.slice(segs.length).every((s) => s === "**");
  };
  const isIncludedContainerRel = (rel: string): boolean => {
    // Denylisted / skill-artifact containers prune silently exactly
    // like their real-directory equivalents; containerRel (and its
    // incomplete flag for links) applies only to classes excluded
    // merely for being outside the include globs.
    if (isDenylisted(rel) || isSkillSyncArtifact(rel)) {
      return false;
    }
    const segs = rel.split("/");
    // User-excluded trees stay silently pruned, exactly like files.
    if (excludeGlobs.some((g) => globFullyCoversContainer(g, segs))) {
      return false;
    }
    return includeStatics.some((stat) => segPrefixEitherWay(stat, segs));
  };

  const allFiles = await walkDirectory(
    rootDir,
    {
      rootDirs: includedRootDirectories(includeGlobs),
      rootDir,
      isIncludedContainerRel,
      isExcludedRel: (rel: string) =>
        isDenylisted(rel) ||
        isSkillSyncArtifact(rel) ||
        !includeGlobs.some((g) =>
          minimatch(rel, g, { dot: true, nocase: platformFoldsCase() })
        ) ||
        excludeGlobs.some((g) =>
          minimatch(rel, g, { dot: true, nocase: platformFoldsCase() })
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

    if (rel.toLowerCase() === "mcp.json" && !isMcpSyncEnabled()) {
      continue;
    }

    const matchesInclude = includeGlobs.some((g) =>
      minimatch(rel, g, { dot: true, nocase: platformFoldsCase() })
    );
    if (!matchesInclude) {
      continue;
    }

    const matchesExclude = excludeGlobs.some((g) =>
      minimatch(rel, g, { dot: true, nocase: platformFoldsCase() })
    );
    if (matchesExclude) {
      continue;
    }

    // Publish-side malformed gate: a key every read side rejects
    // (reserved device names, illegal Win32 characters, trailing
    // dot/space segments) must never enter the clone/manifest — on
    // Windows the clone checkout would fail outright, elsewhere the
    // key strands forever. Skip + incomplete so Push refuses.
    if (rel.split("/").some(hasMalformedSyncKeySegment)) {
      incompleteDirs.push(absPath);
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
      // One canonical key spelling everywhere: structural segments are
      // folded so a win32 `SKILLS/`/`SETTINGS.JSON` on disk publishes
      // under the exact key every other machine plans against.
      relativeSyncKey: canonicalizeSyncKeyCase(`${prefix}/${rel}`),
    });
  }
}

function segmentInList(list: readonly string[], seg: string): boolean {
  const trimmed = win32TrimSegment(seg);
  if (platformFoldsCase()) {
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
      if (minimatch(fileName, glob, { nocase: platformFoldsCase() })) {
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
  /**
   * True when the rel could CONTAIN included files (it is a segment
   * prefix of an include glob's static prefix, or sits under one).
   * A symlinked container (`hooks` -> junction) never matches a file
   * glob itself; without this it pruned silently and enumeration
   * reported complete while Push mirror-deleted the whole tree.
   */
  isIncludedContainerRel?: (relPosix: string) => boolean;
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
    platformFoldsCase() ? win32TrimSegment(seg).toLowerCase() : seg;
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
    if (platformFoldsCase()) {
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
      // symlink (settings.json, a skills folder) flags incomplete. A
      // symlinked CONTAINER (hooks/, skills/, agents/) never matches a
      // file glob, so the prefix-aware container check flags it too.
      const containerRel =
        rootDir && options?.isIncludedContainerRel
          ? options.isIncludedContainerRel(relOf(fullPath))
          : false;
      if (!classifyExcluded(fullPath, entry.name) || containerRel) {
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
