import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { readSyncSetting } from "./ide-config.js";
import { detectSyncHost, type SyncHostKind } from "./host-kind.js";
import {
  enumerateSyncFilesWithCompleteness,
  isMcpSyncEnabled,
  resolveSyncRoots,
} from "./paths.js";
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
import {
  DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
  antigravitySkillDirectories,
  enumerateAntigravityEntriesWithCompleteness,
  isBlockedAntigravitySyncKey,
  resolveAntigravityLayout,
} from "./host-antigravity.js";

export {
  pathStaysInside,
  type ScopedEnumerationResult,
  type ScopedPathEntry,
} from "./scoped-sync-enumeration.js";
export {
  DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
  antigravitySkillDirectories,
  enumerateAntigravityEntries,
  isAntigravitySyncExcluded,
  isBlockedAntigravitySyncKey,
  parseAntigravityScopedPath,
  resolveAntigravityLayout,
  type AntigravityEnumOptions,
  type AntigravityLayout,
} from "./host-antigravity.js";

const DEVIN_SCOPES = new Set(["ide", "agent", "dot", "codeium", "dotagents"]);

const DEVIN_DENY_SEGMENTS = SCOPED_BASE_DENY_SEGMENTS;

export const DEFAULT_DEVIN_ENABLED_PATHS = [
  "ide:settings.json",
  "ide:keybindings.json",
  "ide:snippets/**",
  "ide:extensions.json",
  "ide:vsix/**",
  "agent:skills/**",
  "agent:agents/**",
  "agent:hooks.v1.json",
  "agent:hooks/**",
  "agent:config.json",
  "dot:rules/**",
  "codeium:windsurf/skills/**",
  "codeium:windsurf/memories/global_rules.md",
  "codeium:windsurf/rules/**",
  "codeium:windsurf/global_workflows/**",
  "dotagents:skills/**",
  "dotagents:.skill-lock.json",
];

const SCOPE_PREFIX: Record<string, string> = {
  ide: "devin-ide",
  agent: "devin-agent",
  dot: "dot-devin",
  codeium: "codeium-legacy",
  dotagents: "dot-agents",
};

export interface DevinLayout {
  ideUser: string;
  agentDir: string;
  dotDevin: string;
  codeium: string;
  dotAgents: string;
  installedExtensionsManifest: string;
}

export interface DevinEnumOptions {
  layout: DevinLayout;
  patterns: readonly string[];
  mcpEnabled: boolean;
  maxBytes: number;
  excludeGlobs?: readonly string[];
}

export function isDevinSyncExcluded(relativePath: string): boolean {
  const parts = relativePath.split("/").filter((part) => part.length > 0);
  if (parts.some((part) => part === "." || part === "..")) {
    return true;
  }
  if (parts.some((part) => DEVIN_DENY_SEGMENTS.has(part))) {
    return true;
  }
  const fileName = parts[parts.length - 1] ?? "";
  if (!fileName || fileName === "." || fileName === "..") {
    return true;
  }
  return isSensitiveSyncFileName(fileName);
}

const DEVIN_KEY_PREFIXES = [
  "devin-ide/",
  "devin-agent/",
  "dot-devin/",
  "codeium-legacy/",
  "dot-agents/",
];

/** A Devin sync key whose relative path is on the Devin denylist. Cursor keys are unchanged. */
export function isBlockedDevinSyncKey(syncKey: string): boolean {
  if (!DEVIN_KEY_PREFIXES.some((prefix) => syncKey.startsWith(prefix))) {
    return false;
  }
  return isDevinSyncExcluded(stripSyncKeyPrefix(syncKey));
}

export function parseDevinScopedPath(entry: string): ScopedPathEntry | undefined {
  return parseScopedPath(entry, DEVIN_SCOPES);
}

export function resolveDevinLayout(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): DevinLayout {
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
  const ideUser =
    platform === "win32"
      ? platPath.join(appData, "Devin", "User")
      : platform === "darwin"
        ? platPath.join(home, "Library", "Application Support", "Devin", "User")
        : platPath.join(home, ".config", "Devin", "User");
  const agentDir =
    platform === "win32" ? platPath.join(appData, "devin") : platPath.join(home, ".config", "devin");
  const dotDevin = platPath.join(home, ".devin");
  return {
    ideUser,
    agentDir,
    dotDevin,
    codeium: platPath.join(home, ".codeium"),
    dotAgents: platPath.join(home, ".agents"),
    installedExtensionsManifest: platPath.join(dotDevin, "extensions", "extensions.json"),
  };
}

function scopeBase(layout: DevinLayout, scope: string): string | undefined {
  if (scope === "ide") {
    return layout.ideUser;
  }
  if (scope === "agent") {
    return layout.agentDir;
  }
  if (scope === "dot") {
    return layout.dotDevin;
  }
  if (scope === "codeium") {
    return layout.codeium;
  }
  if (scope === "dotagents") {
    return layout.dotAgents;
  }
  return undefined;
}

function isDevinMcpFile(scope: string, relativeFile: string): boolean {
  if (scope === "agent") {
    return relativeFile === "mcp_config.json";
  }
  if (scope === "codeium") {
    return relativeFile === "mcp_config.json" || relativeFile === "windsurf/mcp_config.json";
  }
  return false;
}

export async function enumerateDevinEntries(
  options: DevinEnumOptions
): Promise<SyncFileEntry[]> {
  return (await enumerateDevinEntriesWithCompleteness(options)).entries;
}

export async function enumerateDevinEntriesWithCompleteness(
  options: DevinEnumOptions
): Promise<ScopedEnumerationResult> {
  const scopeBases: Record<string, string> = {};
  for (const scope of DEVIN_SCOPES) {
    const base = scopeBase(options.layout, scope);
    if (base) {
      scopeBases[scope] = base;
    }
  }
  return enumerateScopedEntriesWithCompleteness({
    patterns: options.patterns,
    mcpEnabled: options.mcpEnabled,
    maxBytes: options.maxBytes,
    scopes: DEVIN_SCOPES,
    scopeBases,
    scopePrefixes: SCOPE_PREFIX,
    mcpPatterns: [
      "agent:mcp_config.json",
      "codeium:mcp_config.json",
      "codeium:windsurf/mcp_config.json",
    ],
    isMcpFile: isDevinMcpFile,
    isExcluded: isDevinSyncExcluded,
    denySegments: DEVIN_DENY_SEGMENTS,
    excludeGlobs: options.excludeGlobs ?? [],
  });
}

/** Denylist check for the active scoped host (devin or antigravity); cursor-line keys pass. */
export function isBlockedActiveHostSyncKey(syncKey: string): boolean {
  const host = activeHostKind();
  if (host === "devin") {
    return isBlockedDevinSyncKey(syncKey);
  }
  if (host === "antigravity") {
    return isBlockedAntigravitySyncKey(syncKey);
  }
  return false;
}

export function activeHostKind(appName?: string): SyncHostKind {
  return detectSyncHost(appName ?? vscode.env.appName);
}

export async function enumerateActiveHostFiles(): Promise<SyncFileEntry[]> {
  return (await enumerateActiveHostWithCompleteness()).entries;
}

export async function enumerateActiveHostWithCompleteness(): Promise<ScopedEnumerationResult> {
  const host = activeHostKind();
  if (host === "cursor") {
    return enumerateSyncFilesWithCompleteness();
  }
  if (host !== "devin" && host !== "antigravity") {
    // An unsupported host must look incomplete, never legitimately empty:
    // push gates on incompleteDirs to refuse mirror-deleting everything.
    return { entries: [], incompleteDirs: ["(unsupported-host)"], absentPrefixes: [] };
  }
  const maxFileSizeKB = readSyncSetting<number>("maxFileSizeKB") ?? 512;
  const mcpEnabled = isMcpSyncEnabled();
  const excludeGlobs = readSyncSetting<string[]>("excludeGlobs") ?? [];
  if (host === "devin") {
    return enumerateDevinEntriesWithCompleteness({
      layout: resolveDevinLayout(),
      patterns: DEFAULT_DEVIN_ENABLED_PATHS,
      mcpEnabled,
      maxBytes: maxFileSizeKB * 1024,
      excludeGlobs,
    });
  }
  return enumerateAntigravityEntriesWithCompleteness({
    layout: resolveAntigravityLayout(),
    patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
    mcpEnabled,
    maxBytes: maxFileSizeKB * 1024,
    excludeGlobs,
  });
}

export function extensionListSyncKey(): string {
  const host = activeHostKind();
  if (host === "devin") {
    return "devin-ide/extensions.json";
  }
  if (host === "antigravity") {
    return "antigravity-user/extensions.json";
  }
  return "grokbuild-user/extensions.json";
}

export function extensionListAbsolutePath(): string {
  const host = activeHostKind();
  if (host === "devin") {
    return path.join(resolveDevinLayout().ideUser, "extensions.json");
  }
  if (host === "antigravity") {
    return path.join(resolveAntigravityLayout().ideUser, "extensions.json");
  }
  return path.join(resolveSyncRoots().cursorUser, "extensions.json");
}

export function installedExtensionsManifestPath(): string {
  const host = activeHostKind();
  if (host === "devin") {
    return resolveDevinLayout().installedExtensionsManifest;
  }
  if (host === "antigravity") {
    return resolveAntigravityLayout().installedExtensionsManifest;
  }
  return path.join(resolveSyncRoots().dotCursor, "extensions", "extensions.json");
}

/** Directory that receives packed private VSIX files for the active host. */
export function privateVsixRoot(): { packageRoot: string; extensionsRoot: string } {
  const host = activeHostKind();
  if (host === "devin") {
    const layout = resolveDevinLayout();
    return {
      packageRoot: layout.ideUser,
      extensionsRoot: layout.dotDevin,
    };
  }
  if (host === "antigravity") {
    const layout = resolveAntigravityLayout();
    return {
      packageRoot: layout.ideUser,
      extensionsRoot: layout.antigravityHome,
    };
  }
  const roots = resolveSyncRoots();
  return { packageRoot: roots.cursorUser, extensionsRoot: roots.dotCursor };
}

export function devinSkillDirectories(layout?: DevinLayout): string[] {
  let resolved: DevinLayout;
  try {
    resolved = layout ?? resolveDevinLayout();
  } catch {
    return [];
  }
  const joinSkills = (base: string, ...rest: string[]): string =>
    base.includes("\\")
      ? path.win32.join(base, ...rest)
      : path.posix.join(base, ...rest);
  return [
    joinSkills(resolved.agentDir, "skills"),
    joinSkills(resolved.dotDevin, "skills"),
    joinSkills(resolved.codeium, "windsurf", "skills"),
    joinSkills(resolved.dotAgents, "skills"),
  ];
}

/** All filesystem roots that hold synced content for the active scoped host. */
export function activeHostScopeRoots(): string[] {
  const host = activeHostKind();
  if (host === "devin") {
    const layout = resolveDevinLayout();
    return [layout.ideUser, layout.agentDir, layout.dotDevin, layout.codeium, layout.dotAgents];
  }
  if (host === "antigravity") {
    const layout = resolveAntigravityLayout();
    return [layout.ideUser, layout.geminiConfig, layout.geminiRoot, layout.dotAgents];
  }
  const roots = resolveSyncRoots();
  return [roots.cursorUser, roots.dotCursor];
}