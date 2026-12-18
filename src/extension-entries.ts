import type * as vscode from "vscode";
import { activeHostKind } from "./host-profile.js";

export interface ExtensionEntry {
  id: string;
  version: string;
  /** `gallery` reinstalls from the store. `vsix` reinstalls from the synced package. */
  source?: "gallery" | "vsix";
  /** Path relative to Cursor User, e.g. `vsix/publisher.name-1.0.0.vsix`. */
  package?: string;
}

export type ExtensionSyncLogger = { appendLine: (value: string) => void };

type ExtensionPackageJson = {
  version?: string;
  isBuiltin?: boolean;
  isUserBuiltin?: boolean;
};

export type SyncableExtension = {
  id: string;
  extensionPath?: string;
  extensionUri?: { fsPath?: string };
  packageJSON?: ExtensionPackageJson;
};

/** Product-bundled Cursor helpers that appear in remote lists without packageJSON flags. */
export function isLikelyProductBuiltinId(id: string): boolean {
  const lower = id.toLowerCase();
  if (lower.startsWith("vscode.")) {
    return true;
  }
  // Bundled Cursor helpers (not marketplace anysphere.remote-* / anysphere.cursorpyright).
  if (lower.startsWith("anysphere.cursor-")) {
    return true;
  }
  if (lower.startsWith("cursor.cursor-")) {
    return true;
  }
  if (
    lower === "ms-vscode.js-debug" ||
    lower === "ms-vscode.js-debug-companion" ||
    lower === "ms-vscode.vscode-js-profile-table"
  ) {
    return true;
  }
  if (lower === "everysphere.worktree-textmate") {
    return true;
  }
  if (lower === "undefined_publisher.cursor-themes") {
    return true;
  }
  if (activeHostKind() === "devin") {
    if (lower.startsWith("windsurf.") || lower.startsWith("devin.")) {
      return true;
    }
  }
  if (activeHostKind() === "antigravity") {
    // App-bundled Antigravity extensions ship under resources/app/extensions
    // (caught by path); this catches product ids listed without that path.
    // Deliberately not `google.*`: Google marketplace extensions are legit
    // user installs and must stay syncable.
    if (lower.startsWith("antigravity.")) {
      return true;
    }
  }
  return false;
}

function isBuiltinByExtensionPath(ext: SyncableExtension): boolean {
  const raw = ext.extensionPath || ext.extensionUri?.fsPath || "";
  if (!raw) {
    return false;
  }
  const normalized = raw.replace(/\\/g, "/").toLowerCase();
  return normalized.includes("/resources/app/extensions/");
}

/** User-installed extensions only — excludes VS Code/Cursor builtins. */
export function isSyncableExtension(ext: SyncableExtension): boolean {
  if (ext.id.startsWith("vscode.")) {
    return false;
  }
  const pkg = ext.packageJSON;
  if (pkg?.isBuiltin === true || pkg?.isUserBuiltin === true) {
    return false;
  }
  if (isBuiltinByExtensionPath(ext)) {
    return false;
  }
  if (isLikelyProductBuiltinId(ext.id)) {
    return false;
  }
  return true;
}

/** Marketplace-style id: Publisher.extension-name (rejects path-like / URL-like values). */
const MARKETPLACE_EXTENSION_ID_RE =
  /^[A-Za-z0-9][A-Za-z0-9_-]*\.[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function isValidMarketplaceExtensionId(id: string): boolean {
  return MARKETPLACE_EXTENSION_ID_RE.test(id);
}

/** Remote entries safe to auto-install (excludes product builtins still listed on old remotes). */
export function isInstallCandidateExtensionId(id: string): boolean {
  if (!isValidMarketplaceExtensionId(id)) {
    return false;
  }
  return !isLikelyProductBuiltinId(id);
}

/** True when publisher is allowed (empty allowlist = all publishers). */
export function isPublisherAllowed(
  extensionId: string,
  allowedPublishers: readonly string[]
): boolean {
  if (allowedPublishers.length === 0) {
    return true;
  }
  const publisher = extensionId.split(".")[0]?.toLowerCase();
  if (!publisher) {
    return false;
  }
  const allowed = new Set(allowedPublishers.map((p) => p.toLowerCase()));
  return allowed.has(publisher);
}

export function extensionSourceFromMetadata(
  source: unknown
): "gallery" | "vsix" | undefined {
  if (source === "gallery" || source === "vsix") {
    return source;
  }
  return undefined;
}

function readExtensionPackage(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.replace(/\\/g, "/");
  if (!/^vsix\/[A-Za-z0-9][A-Za-z0-9._-]*\.vsix$/i.test(normalized)) {
    return undefined;
  }
  if (normalized.includes("..")) {
    return undefined;
  }
  return normalized;
}

export interface ParsedExtensionEntries {
  entries: ExtensionEntry[];
  /**
   * False when any element was dropped (invalid id, unknown source, vsix
   * without a package, malformed version, non-object item, or the 512 cap
   * truncating the list). A partial list must never drive mass-uninstall:
   * an installed extension whose entry was dropped looks "extra".
   */
  complete: boolean;
}

/** Valid `{ id, version }[]`; non-array or non-object items are rejected. */
export function parseExtensionEntriesDetailed(
  raw: unknown
): ParsedExtensionEntries | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const entries: ExtensionEntry[] = [];
  const seenIds = new Set<string>();
  let complete = true;
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      complete = false;
      continue;
    }
    const id = (item as { id?: unknown }).id;
    const version = (item as { version?: unknown }).version;
    if (typeof id !== "string" || !isValidMarketplaceExtensionId(id)) {
      complete = false;
      continue;
    }
    const dedupeKey = id.toLowerCase();
    if (seenIds.has(dedupeKey)) {
      // A duplicated id means the remote list is not authoritative
      // (which version wins is a guess): mark the parse incomplete.
      complete = false;
      continue;
    }
    if (entries.length >= 512) {
      complete = false;
      break;
    }
    const rawSource = (item as { source?: unknown }).source;
    const source = extensionSourceFromMetadata(rawSource);
    // An unrecognized non-empty source must not silently downgrade to a
    // gallery install: a mistyped vsix-only entry would otherwise install
    // a same-id gallery build. Drop it instead.
    if (typeof rawSource === "string" && rawSource.trim() !== "" && source === undefined) {
      complete = false;
      continue;
    }
    const packagePath = readExtensionPackage(
      (item as { package?: unknown }).package
    );
    if (source === "vsix" && !packagePath) {
      complete = false;
      continue;
    }
    // Version must look like a version; fabricating "0.0.0" made entries
    // compare as ancient and re-prompt installs forever.
    if (
      typeof version !== "string" ||
      version.length === 0 ||
      version.length > 64 ||
      !/^[0-9]+(\.[0-9]+)*([-.+][0-9A-Za-z-.+]*)?$/.test(version)
    ) {
      complete = false;
      continue;
    }
    // Mark seen only after the entry fully validated: an invalid first
    // occurrence must not block a later valid duplicate of the same id.
    seenIds.add(dedupeKey);
    const entry: ExtensionEntry = {
      id,
      version,
    };
    if (source) {
      entry.source = source;
    }
    if (source === "vsix" && packagePath) {
      entry.package = packagePath;
    }
    entries.push(entry);
  }
  return { entries, complete };
}

export function parseExtensionEntries(raw: unknown): ExtensionEntry[] | undefined {
  return parseExtensionEntriesDetailed(raw)?.entries;
}

export function parseRemoteExtensionsFileContent(
  content: string
): ExtensionEntry[] | undefined {
  try {
    return parseExtensionEntries(JSON.parse(content));
  } catch {
    return undefined;
  }
}

export const LAST_REMOTE_EXTENSIONS_STATE_KEY = "cursorSync.lastRemoteExtensions";

export async function cacheLastRemoteExtensions(
  context: vscode.ExtensionContext,
  entries: ExtensionEntry[]
): Promise<void> {
  await context.globalState.update(LAST_REMOTE_EXTENSIONS_STATE_KEY, entries);
}

export async function clearLastRemoteExtensions(
  context: vscode.ExtensionContext
): Promise<void> {
  await context.globalState.update(LAST_REMOTE_EXTENSIONS_STATE_KEY, undefined);
}

export function readLastRemoteExtensions(
  context: vscode.ExtensionContext
): ExtensionEntry[] {
  return (
    parseExtensionEntries(context.globalState.get(LAST_REMOTE_EXTENSIONS_STATE_KEY)) ??
    []
  );
}
