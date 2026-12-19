import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { stripSyncKeyPrefix } from "./sync-prefixes.js";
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
  const envAbs = (v: string | undefined): string | undefined =>
    v && platPath.isAbsolute(v) ? v : undefined;
  const homeFallback = (): string => {
    const hd = os.homedir();
    if (platPath.isAbsolute(hd) || path.isAbsolute(hd)) {
      return hd;
    }
    try {
      const uiHome = os.userInfo().homedir;
      if (platPath.isAbsolute(uiHome) || path.isAbsolute(uiHome)) {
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
  return {
    ideUser,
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

export function isAntigravitySyncExcluded(relativePath: string): boolean {
  const parts = relativePath.split("/").filter((part) => part.length > 0);
  if (parts.some((part) => part === "." || part === "..")) {
    return true;
  }
  // Case-insensitive filesystems (Windows/macOS) must not bypass the deny
  // list with casing variants such as Projects/ or PLUGINS/.
  const lowerParts = parts.map((p) => p.toLowerCase());
  if (lowerParts.some((part) => SCOPED_BASE_DENY_SEGMENTS_LOWER.has(part))) {
    return true;
  }
  if (
    lowerParts[0] !== undefined &&
    ANTIGRAVITY_ROOT_DENY_SEGMENTS.has(lowerParts[0])
  ) {
    return true;
  }
  const fileName = parts[parts.length - 1] ?? "";
  if (!fileName || fileName === "." || fileName === "..") {
    return true;
  }
  // Local migration/state markers and machine-bound registries, never sync content.
  if (fileName === ".migrated" || fileName === "argv.json" || fileName === "projects.json") {
    return true;
  }
  return isSensitiveSyncFileName(fileName);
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
  // stripSyncKeyPrefix, which is host-scoped to the active host.
  const rel = syncKey.slice(prefix.length);
  if (isAntigravitySyncExcluded(rel)) {
    return true;
  }
  // dot-gemini-root keys re-rooted under config/ resolve inside
  // ~/.gemini/config: apply the same exclusion to the un-rooted path.
  if (prefix === "dot-gemini-root/" && rel.toLowerCase().startsWith("config/")) {
    return isAntigravitySyncExcluded(rel.slice("config/".length));
  }
  return false;
}

export function parseAntigravityScopedPath(entry: string): ScopedPathEntry | undefined {
  return parseScopedPath(entry, ANTIGRAVITY_SCOPES);
}

function isAntigravityMcpFile(scope: string, relativeFile: string): boolean {
  return scope === "geminiconfig" && relativeFile === "mcp_config.json";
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
  return { ...result, entries };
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
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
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
  const ordered = [...entries].sort((a, b) =>
    a.relativeSyncKey.localeCompare(b.relativeSyncKey)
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
