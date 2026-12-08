import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { readSyncSetting } from "./ide-config.js";
import { detectSyncHost, type SyncHostKind } from "./host-kind.js";
import { enumerateSyncFiles, isMcpSyncEnabled, resolveSyncRoots } from "./paths.js";
import { stripSyncKeyPrefix } from "./sync-prefixes.js";
import type { SyncFileEntry } from "./types.js";

const MAX_SYNC_VSIX_BYTES = 50 * 1024 * 1024;

const DEVIN_SCOPES = new Set(["ide", "agent", "dot", "codeium", "dotagents"]);

const DEVIN_DENY_SEGMENTS = new Set([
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

const SENSITIVE_FILE_NAME = /token|secret|credential/i;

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
  "dot:skills/**",
  "dot:rules/**",
  "dot:plans/**",
  "codeium:windsurf/skills/**",
  "codeium:windsurf/memories/**",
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
}

type ScopedTree = { kind: "tree"; scope: string; child: string };
type ScopedFile = { kind: "file"; scope: string; relativeFile: string };
type ScopedEntry = ScopedTree | ScopedFile;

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

export function parseDevinScopedPath(entry: string): ScopedEntry | undefined {
  const colon = entry.indexOf(":");
  if (colon <= 0) {
    return undefined;
  }
  const scope = entry.slice(0, colon);
  const pattern = entry.slice(colon + 1);
  if (!DEVIN_SCOPES.has(scope) || !pattern || hasDotSegment(pattern.replace(/\/\*\*$/, ""))) {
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

export function resolveDevinLayout(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): DevinLayout {
  const home =
    platform === "win32"
      ? env["USERPROFILE"] || os.homedir()
      : env["HOME"] || os.homedir();
  const appData =
    platform === "win32"
      ? env["APPDATA"] || path.join(home, "AppData", "Roaming")
      : "";
  const ideUser =
    platform === "win32"
      ? path.join(appData, "Devin", "User")
      : platform === "darwin"
        ? path.join(home, "Library", "Application Support", "Devin", "User")
        : path.join(home, ".config", "Devin", "User");
  const agentDir =
    platform === "win32" ? path.join(appData, "devin") : path.join(home, ".config", "devin");
  const dotDevin = path.join(home, ".devin");
  return {
    ideUser,
    agentDir,
    dotDevin,
    codeium: path.join(home, ".codeium"),
    dotAgents: path.join(home, ".agents"),
    installedExtensionsManifest: path.join(dotDevin, "extensions", "extensions.json"),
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

async function listFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (DEVIN_DENY_SEGMENTS.has(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await listFiles(full);
      for (const file of nested) {
        results.push(file);
      }
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function isMcpFile(scope: string, relativeFile: string): boolean {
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
  const patterns = [...options.patterns];
  if (options.mcpEnabled) {
    patterns.push(
      "agent:mcp_config.json",
      "codeium:mcp_config.json",
      "codeium:windsurf/mcp_config.json"
    );
  }
  const entries: SyncFileEntry[] = [];
  const seen = new Set<string>();

  for (const raw of patterns) {
    const scoped = parseDevinScopedPath(raw);
    if (!scoped) {
      continue;
    }
    if (!options.mcpEnabled && isMcpFile(scoped.scope, scoped.kind === "file" ? scoped.relativeFile : "")) {
      continue;
    }
    const base = scopeBase(options.layout, scoped.scope);
    const prefix = SCOPE_PREFIX[scoped.scope];
    if (!base || !prefix) {
      continue;
    }
    if (scoped.kind === "file") {
      if (isMcpFile(scoped.scope, scoped.relativeFile) && !options.mcpEnabled) {
        continue;
      }
      const absolutePath = path.resolve(base, ...scoped.relativeFile.split("/"));
      if (!pathStaysInside(base, absolutePath)) {
        continue;
      }
      const relativeSyncKey = `${prefix}/${scoped.relativeFile}`;
      await pushFile(entries, seen, absolutePath, relativeSyncKey, scoped.relativeFile, options.maxBytes);
      continue;
    }
    const childAbs = path.resolve(base, ...scoped.child.split("/"));
    if (!pathStaysInside(base, childAbs)) {
      continue;
    }
    const files = await listFiles(childAbs);
    for (const absolutePath of files) {
      const rel = path.relative(childAbs, absolutePath).split(path.sep).join("/");
      const keyRel = `${scoped.child}/${rel}`;
      await pushFile(
        entries,
        seen,
        absolutePath,
        `${prefix}/${keyRel}`,
        keyRel,
        options.maxBytes
      );
    }
  }

  return entries.sort((a, b) => a.relativeSyncKey.localeCompare(b.relativeSyncKey));
}

async function pushFile(
  entries: SyncFileEntry[],
  seen: Set<string>,
  absolutePath: string,
  relativeSyncKey: string,
  denyRelative: string,
  maxBytes: number
): Promise<void> {
  if (seen.has(relativeSyncKey) || isDevinSyncExcluded(denyRelative)) {
    return;
  }
  try {
    const stat = await fs.stat(absolutePath);
    if (!stat.isFile()) {
      return;
    }
    const limit = relativeSyncKey.toLowerCase().endsWith(".vsix")
      ? MAX_SYNC_VSIX_BYTES
      : maxBytes;
    if (stat.size > limit) {
      return;
    }
  } catch {
    return;
  }
  seen.add(relativeSyncKey);
  entries.push({ absolutePath, relativeSyncKey });
}

export function activeHostKind(appName?: string): SyncHostKind {
  return detectSyncHost(appName ?? vscode.env.appName);
}

export async function enumerateActiveHostFiles(): Promise<SyncFileEntry[]> {
  const host = activeHostKind();
  if (host === "cursor") {
    return enumerateSyncFiles();
  }
  if (host !== "devin") {
    return [];
  }
  const patterns = DEFAULT_DEVIN_ENABLED_PATHS;
  const maxFileSizeKB = readSyncSetting<number>("maxFileSizeKB") ?? 512;
  const mcpEnabled = isMcpSyncEnabled();
  return enumerateDevinEntries({
    layout: resolveDevinLayout(),
    patterns,
    mcpEnabled,
    maxBytes: maxFileSizeKB * 1024,
  });
}

export function extensionListSyncKey(): string {
  return activeHostKind() === "devin"
    ? "devin-ide/extensions.json"
    : "cursor-user/extensions.json";
}

export function extensionListAbsolutePath(): string {
  if (activeHostKind() === "devin") {
    return path.join(resolveDevinLayout().ideUser, "extensions.json");
  }
  return path.join(resolveSyncRoots().cursorUser, "extensions.json");
}

export function installedExtensionsManifestPath(): string {
  if (activeHostKind() === "devin") {
    return resolveDevinLayout().installedExtensionsManifest;
  }
  return path.join(resolveSyncRoots().dotCursor, "extensions", "extensions.json");
}

/** Directory that receives packed private VSIX files for the active host. */
export function privateVsixRoot(): { packageRoot: string; extensionsRoot: string } {
  if (activeHostKind() === "devin") {
    const layout = resolveDevinLayout();
    return {
      packageRoot: layout.ideUser,
      extensionsRoot: layout.dotDevin,
    };
  }
  const roots = resolveSyncRoots();
  return { packageRoot: roots.cursorUser, extensionsRoot: roots.dotCursor };
}

export function devinSkillDirectories(layout: DevinLayout = resolveDevinLayout()): string[] {
  return [
    path.join(layout.agentDir, "skills"),
    path.join(layout.dotDevin, "skills"),
    path.join(layout.codeium, "windsurf", "skills"),
    path.join(layout.dotAgents, "skills"),
  ];
}
