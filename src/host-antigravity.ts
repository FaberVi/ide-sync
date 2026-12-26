import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { platformFoldsCase, stripSyncKeyPrefix } from "./sync-prefixes.js";
import { win32TrimSegment } from "./paths.js";
import { isUsableHomePath } from "./home-path.js";
import type { SyncFileEntry } from "./types.js";
import {
  SCOPED_BASE_DENY_SEGMENTS,
  enumerateScopedEntriesWithCompleteness,
  isSensitiveSyncFileName,
  parseScopedPath,
  type ScopedEnumerationResult,
  type ScopedPathEntry,
} from "./scoped-sync-enumeration.js";

// Antigravity IDE (post-2.0 layout only)

const ANTIGRAVITY_SCOPES = new Set(["user", "geminiconfig", "geminiroot", "dotagents"]);

const ANTIGRAVITY_SCOPE_PREFIX: Record<string, string> = {
  user: "antigravity-user",
  geminiconfig: "dot-gemini",
  geminiroot: "dot-gemini-root",
  dotagents: "dot-agents",
};

// Antigravity-specific local-only trees, anchored to the scope root
// (first segment) only: a legit nested folder such as
// `skills/antigravity/SKILL.md` must not be dropped.
const ANTIGRAVITY_ROOT_DENY_SEGMENTS = new Set([
  "builtin",
  "history",
  "tmp",
  "projects",
  ".skills-repo-cache",
  "plugins",
  "antigravity",
  "antigravity-cli",
  "antigravity-ide",
  "skills-disabled",
]);

export const DEFAULT_ANTIGRAVITY_ENABLED_PATHS = [
  "user:settings.json",
  "user:keybindings.json",
  "user:snippets/**",
  "user:extensions.json",
  "user:vsix/**",
  "geminiconfig:skills/**",
  "geminiconfig:rules/**",
  "geminiconfig:agents/**",
  "geminiconfig:hooks.json",
  "geminiconfig:config.json",
  "geminiconfig:AGENTS.md",
  "geminiconfig:GEMINI.md",
  "geminiroot:AGENTS.md",
  "geminiroot:GEMINI.md",
  "dotagents:skills/**",
  "dotagents:.skill-lock.json",
];

export interface AntigravityLayout {
  ideUser: string;
  /**
   * Pre-2.0 `Antigravity/User` folder (never synced). Only used to fail
   * closed when a machine has the legacy layout but no post-2.0 one, so a
   * legacy install cannot push an empty antigravity-user profile.
   */
  legacyIdeUser?: string;
  geminiConfig: string;
  geminiRoot: string;
  dotAgents: string;
  /** `~/.antigravity-ide` (parent of `extensions/`), product dataFolderName. */
  antigravityHome: string;
  installedExtensionsManifest: string;
}

export interface AntigravityEnumOptions {
  layout: AntigravityLayout;
  patterns: readonly string[];
  mcpEnabled: boolean;
  maxBytes: number;
  excludeGlobs?: readonly string[];
}

export function resolveAntigravityLayout(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): AntigravityLayout {
  const platPath = platform === "win32" ? path.win32 : path.posix;
  // Same validation as the Grok Build roots: on win32 a drive-less rooted
  // path is absolute per path.win32 but would resolve against the current
  // drive when joined, so only drive-absolute or UNC values are usable.
  const envAbs = (v: string | undefined): string | undefined =>
    isUsableHomePath(v, platform) ? v : undefined;
  const homeFallback = (): string => {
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
  const home =
    platform === "win32"
      ? envAbs(env["USERPROFILE"]) || homeFallback()
      : envAbs(env["HOME"]) || homeFallback();
  const appData =
    platform === "win32"
      ? envAbs(env["APPDATA"]) || platPath.join(home, "AppData", "Roaming")
      : "";
  const configHome =
    platform !== "win32"
      ? envAbs(env["XDG_CONFIG_HOME"]) || platPath.join(home, ".config")
      : "";
  const ideUser =
    platform === "win32"
      ? platPath.join(appData, "Antigravity IDE", "User")
      : platform === "darwin"
        ? platPath.join(home, "Library", "Application Support", "Antigravity IDE", "User")
        : platPath.join(configHome, "Antigravity IDE", "User");
  const geminiRoot = platPath.join(home, ".gemini");
  const antigravityHome = platPath.join(home, ".antigravity-ide");
  const legacyIdeUser =
    platform === "win32"
      ? platPath.join(appData, "Antigravity", "User")
      : platform === "darwin"
        ? platPath.join(home, "Library", "Application Support", "Antigravity", "User")
        : platPath.join(configHome, "Antigravity", "User");
  return {
    ideUser,
    legacyIdeUser,
    geminiConfig: platPath.join(geminiRoot, "config"),
    geminiRoot,
    dotAgents: platPath.join(home, ".agents"),
    antigravityHome,
    installedExtensionsManifest: platPath.join(antigravityHome, "extensions", "extensions.json"),
  };
}

function antigravityScopeBase(
  layout: AntigravityLayout,
  scope: string
): string | undefined {
  if (scope === "user") {
    return layout.ideUser;
  }
  if (scope === "geminiconfig") {
    return layout.geminiConfig;
  }
  if (scope === "geminiroot") {
    return layout.geminiRoot;
  }
  if (scope === "dotagents") {
    return layout.dotAgents;
  }
  return undefined;
}

const SCOPED_BASE_DENY_SEGMENTS_LOWER = new Set(
  [...SCOPED_BASE_DENY_SEGMENTS].map((s) => s.toLowerCase())
);

function isAntigravitySyncExcludedCore(
  relativePath: string,
  forceFold: boolean
): boolean {
  const parts = relativePath.split("/").filter((part) => part.length > 0);
  if (parts.some((part) => part === "." || part === "..")) {
    return true;
  }
  // Case-insensitive filesystems (Windows/macOS) must not bypass the deny
  // list with casing variants such as Projects/ or PLUGINS/. On
  // case-sensitive filesystems LOCAL matching stays exact.
  // Publish/read symmetry: the any-depth SCOPED_BASE deny segments
  // use PLATFORM semantics even for sync keys — folding them on a
  // Linux read would block (and mirror-delete) folders that the
  // exact local enumeration legitimately published (`history/` vs
  // the exact `History` entry). forceFold applies only to the
  // root-anchored deny segments and the filename markers below: a
  // case-variant `Projects/` pushed from a folding machine must
  // stay blocked on every host, because keys cross machines.
  // Trailing dot/space segments are trimmed on win32 first (Win32
  // normalization would land them in the denied tree anyway).
  const folds = forceFold || platformFoldsCase();
  const platformFolds = platformFoldsCase();
  const denyParts = platformFolds
    ? parts.map((p) => win32TrimSegment(p).toLowerCase())
    : parts;
  const denySet = platformFolds
    ? SCOPED_BASE_DENY_SEGMENTS_LOWER
    : SCOPED_BASE_DENY_SEGMENTS;
  if (denyParts.some((part) => denySet.has(part))) {
    return true;
  }
  const firstPart = parts[0];
  if (
    firstPart !== undefined &&
    ANTIGRAVITY_ROOT_DENY_SEGMENTS.has(
      folds ? win32TrimSegment(firstPart).toLowerCase() : firstPart
    )
  ) {
    return true;
  }
  const fileName = parts[parts.length - 1] ?? "";
  if (!fileName || fileName === "." || fileName === "..") {
    return true;
  }
  // Local migration/state markers and machine-bound registries, never sync content.
  const lowerFileName = folds
    ? win32TrimSegment(fileName).toLowerCase()
    : fileName;
  if (
    lowerFileName === ".migrated" ||
    lowerFileName === "argv.json" ||
    lowerFileName === "projects.json"
  ) {
    return true;
  }
  return isSensitiveSyncFileName(fileName);
}

export function isAntigravitySyncExcluded(relativePath: string): boolean {
  return isAntigravitySyncExcludedCore(relativePath, false);
}

const ANTIGRAVITY_KEY_PREFIXES = [
  "antigravity-user/",
  "dot-gemini/",
  "dot-gemini-root/",
  "dot-agents/",
];

/** An Antigravity sync key whose relative path is on the Antigravity denylist. */
export function isBlockedAntigravitySyncKey(syncKey: string): boolean {
  const prefix = ANTIGRAVITY_KEY_PREFIXES.find((item) => syncKey.startsWith(item));
  if (!prefix) {
    return false;
  }
  // Pure predicate over Antigravity keys: strip locally instead of via
  // stripSyncKeyPrefix, which is host-scoped to the active host. Keys
  // cross machines, so the deny check folds case on every platform
  // (forceFold): `Projects/` pushed from win32 stays blocked on Linux.
  const rel = syncKey.slice(prefix.length);
  if (isAntigravitySyncExcludedCore(rel, true)) {
    return true;
  }
  // dot-gemini-root keys re-rooted under config/ resolve inside
  // ~/.gemini/config: apply the same exclusion to the un-rooted path.
  if (prefix === "dot-gemini-root/" && rel.toLowerCase().startsWith("config/")) {
    return isAntigravitySyncExcludedCore(rel.slice("config/".length), true);
  }
  return false;
}

export function parseAntigravityScopedPath(entry: string): ScopedPathEntry | undefined {
  return parseScopedPath(entry, ANTIGRAVITY_SCOPES);
}

function isAntigravityMcpFile(scope: string, relativeFile: string): boolean {
  return scope === "geminiconfig" && relativeFile === "mcp_config.json";
}

async function listLegacyTreeFiles(absDir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, relBase: string): Promise<void> => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return;
      }
      throw err;
    }
    for (const entry of entries) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), rel);
      } else {
        // Files AND links/specials: any entry without a post-2.0
        // enumerated counterpart is unmigrated content (fail closed).
        out.push(rel);
      }
    }
  };
  await walk(absDir, "");
  return out;
}

/**
 * True when the pre-2.0 legacy folder holds publishable content whose
 * post-2.0 counterpart was never migrated. Per-file and per-tree-file
 * counterpart checks (not mere tree presence): a legacy snippets tree
 * whose every file already exists post-2.0 is fully migrated. Legacy
 * file probing is case-insensitive (folded listing match): a
 * case-exact stat on Linux misses `Settings.json` and would let Push
 * mirror-delete the post-2.0 profile. Unreadable legacy trees throw so
 * callers fail closed. Exported for the sync-copy mirror-delete
 * recheck, which must not trust a plan-time enumeration alone.
 */
export async function legacyAntigravityHasUnmigratedContent(
  legacyIdeUser: string,
  enumeratedKeys: ReadonlySet<string>
): Promise<boolean> {
  const prefix = ANTIGRAVITY_SCOPE_PREFIX.user;
  const foldName = (name: string): string =>
    win32TrimSegment(name).toLowerCase();
  let names: string[];
  try {
    names = await fs.readdir(legacyIdeUser);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // No legacy folder: nothing unmigrated. Any other failure leaves
    // presence unproven — propagate so the caller fails closed.
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    throw err;
  }
  const foldedNames = new Set(names.map(foldName));
  for (const file of ["settings.json", "keybindings.json", "extensions.json"]) {
    if (enumeratedKeys.has(`${prefix}/${file}`)) {
      continue;
    }
    if (foldedNames.has(foldName(file))) {
      return true;
    }
  }
  // Tree counterparts compare folded too: a legacy `Demo.json`
  // migrated as `demo.json` post-2.0 must not block Push forever.
  const foldedKeys = new Set(
    [...enumeratedKeys].map((k) => k.split("/").map(foldName).join("/"))
  );
  for (const tree of ["snippets", "vsix"]) {
    const rels = await listLegacyTreeFiles(path.join(legacyIdeUser, tree));
    for (const rel of rels) {
      const foldedRel = rel.split("/").map(foldName).join("/");
      if (!foldedKeys.has(`${prefix}/${tree}/${foldedRel}`)) {
        return true;
      }
    }
  }
  return false;
}

export async function enumerateAntigravityEntries(
  options: AntigravityEnumOptions
): Promise<SyncFileEntry[]> {
  return (await enumerateAntigravityEntriesWithCompleteness(options)).entries;
}

export async function enumerateAntigravityEntriesWithCompleteness(
  options: AntigravityEnumOptions
): Promise<ScopedEnumerationResult> {
  const scopeBases: Record<string, string> = {};
  for (const scope of ANTIGRAVITY_SCOPES) {
    const base = antigravityScopeBase(options.layout, scope);
    if (base) {
      scopeBases[scope] = base;
    }
  }
  const result = await enumerateScopedEntriesWithCompleteness({
    patterns: options.patterns,
    mcpEnabled: options.mcpEnabled,
    maxBytes: options.maxBytes,
    scopes: ANTIGRAVITY_SCOPES,
    scopeBases,
    scopePrefixes: ANTIGRAVITY_SCOPE_PREFIX,
    mcpPatterns: ["geminiconfig:mcp_config.json"],
    isMcpFile: isAntigravityMcpFile,
    isExcluded: isAntigravitySyncExcluded,
    denySegments: SCOPED_BASE_DENY_SEGMENTS,
    excludeGlobs: options.excludeGlobs ?? [],
    // geminiroot is root AGENTS.md / GEMINI.md only. A tree under that scope
    // (including config/) belongs to dot-gemini/, never dot-gemini-root/.
    // Custom agents are markdown definitions; other files under agents/ are local assets.
    includeTreeFile: (scope, child, rel) => {
      if (scope === "geminiroot") {
        return false;
      }
      return !(
        scope === "geminiconfig" &&
        child === "agents" &&
        !rel.toLowerCase().endsWith(".md")
      );
    },
  });
  const entries = await dedupeAgentsGeminiByRealpath(
    result.entries.filter((entry) => isGeminiRootFileKey(entry.relativeSyncKey))
  );
  const incompleteDirs = [...result.incompleteDirs];
  // Legacy-carryover machines must fail closed: pre-2.0 Antigravity/User
  // holds publishable files whose post-2.0 counterparts were never
  // migrated (folder absent OR present-but-empty/partial). Gating on
  // post-2.0 absence alone misses the upgraded-but-not-migrated case,
  // where Push would mirror-delete every antigravity-user/* clone key.
  // Push refuses on incomplete enumeration; pull still degrades safely
  // (local deletes skipped) so a user migrating versions can populate
  // the post-2.0 folder.
  const legacyIdeUser = options.layout.legacyIdeUser;
  if (legacyIdeUser) {
    try {
      const st = await fs.stat(legacyIdeUser);
      if (!st.isDirectory()) {
        incompleteDirs.push(legacyIdeUser);
      } else if (
        await legacyAntigravityHasUnmigratedContent(
          legacyIdeUser,
          new Set(result.entries.map((e) => e.relativeSyncKey))
        )
      ) {
        incompleteDirs.push(legacyIdeUser);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      // No legacy folder either: a plain absent post-2.0 profile. Any
      // other stat failure leaves presence unproven: fail closed.
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        incompleteDirs.push(legacyIdeUser);
      }
    }
  }
  return { ...result, entries, incompleteDirs };
}

const GEMINI_ROOT_FILES = new Set(["AGENTS.md", "GEMINI.md"]);

/** dot-gemini-root publishes only the two root instruction files. */
function isGeminiRootFileKey(syncKey: string): boolean {
  if (!syncKey.startsWith("dot-gemini-root/")) {
    return true;
  }
  return GEMINI_ROOT_FILES.has(syncKey.slice("dot-gemini-root/".length));
}

function isAgentsOrGeminiPairKey(syncKey: string): boolean {
  return (
    syncKey === "dot-gemini/AGENTS.md" ||
    syncKey === "dot-gemini/GEMINI.md" ||
    syncKey === "dot-gemini-root/AGENTS.md" ||
    syncKey === "dot-gemini-root/GEMINI.md"
  );
}

function realpathIdentity(real: string): string {
  const resolved = path.resolve(real);
  return platformFoldsCase() ? resolved.toLowerCase() : resolved;
}

/**
 * Content identity for same-file detection. `fs.realpath` canonicalizes
 * symlinks and junctions but does NOT detect hard links: two hard-linked
 * paths resolve to themselves. The inode pair (dev+ino, which Node exposes
 * on Windows too) is the only reliable hard-link identity, so it is the
 * primary key and realpath is the fallback when stat or a meaningful ino
 * is unavailable.
 */
async function sameFileIdentity(abs: string): Promise<string | undefined> {
  try {
    const st = await fs.stat(abs);
    if (typeof st.ino === "number" && st.ino > 0) {
      return `ino:${st.dev}:${st.ino}`;
    }
  } catch {
    // Fall through to the realpath identity below.
  }
  try {
    return `real:${realpathIdentity(await fs.realpath(abs))}`;
  } catch {
    return undefined;
  }
}

/**
 * Config and root copies that are the same inode (hard link, or a junction
 * the walk already followed) count as one sync key. Distinct files stay two.
 */
async function dedupeAgentsGeminiByRealpath(
  entries: SyncFileEntry[]
): Promise<SyncFileEntry[]> {
  const seen = new Map<string, string>();
  const drop = new Set<string>();
  // Codepoint order, not locale collation: the survivor of a hard-linked
  // pair must be the same on every machine and locale.
  const ordered = [...entries].sort((a, b) =>
    a.relativeSyncKey < b.relativeSyncKey
      ? -1
      : a.relativeSyncKey > b.relativeSyncKey
        ? 1
        : 0
  );
  for (const entry of ordered) {
    if (!isAgentsOrGeminiPairKey(entry.relativeSyncKey)) {
      continue;
    }
    const identity0 = await sameFileIdentity(entry.absolutePath);
    if (!identity0) {
      continue;
    }
    const identity = `${entry.relativeSyncKey.endsWith("/GEMINI.md") ? "gemini" : "agents"}:${identity0}`;
    const previous = seen.get(identity);
    if (previous && previous !== entry.relativeSyncKey) {
      drop.add(entry.relativeSyncKey);
    } else {
      seen.set(identity, entry.relativeSyncKey);
    }
  }
  if (drop.size === 0) {
    return entries;
  }
  return entries.filter((entry) => !drop.has(entry.relativeSyncKey));
}

/** Skill containers Antigravity IDE actually reads (App scope; CLI-only dirs excluded). */
export function antigravitySkillDirectories(
  layout?: AntigravityLayout
): string[] {
  let resolved: AntigravityLayout;
  try {
    resolved = layout ?? resolveAntigravityLayout();
  } catch {
    return [];
  }
  const joinSkills = (base: string): string =>
    base.includes("\\") ? path.win32.join(base, "skills") : path.posix.join(base, "skills");
  return [joinSkills(resolved.geminiConfig), joinSkills(resolved.dotAgents)];
}
