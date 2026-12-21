import * as fs from "node:fs/promises";
import * as path from "node:path";
import type * as vscode from "vscode";
import { getLogger } from "./diagnostics.js";
import { isExcludedSyncKey } from "./paths.js";
import {
  activeHostKind,
  activeHostScopeRoots,
  pathStaysInside,
  resolveAntigravityLayout,
  resolveDevinLayout,
} from "./host-profile.js";
import { createBackup, type BackupEntry } from "./rollback.js";
import { removePathResolvingLocks } from "./path-lock-recovery.js";
import { findContainingRoot, pathCrossesLink } from "./path-link-guard.js";
import { hasMalformedSyncKeySegment } from "./sync-prefixes.js";

export type LocalDeleteMode = "mirror" | "remoteRemoved";

export function isProtectedLocalDeleteKey(syncKey: string): boolean {
  return isExcludedSyncKey(syncKey);
}

/**
 * Plan local sync keys to delete.
 * - mirror: every local key absent from current remote (except keepLocal / protected)
 * - remoteRemoved: only keys that were on the previous remote and are gone now
 */
export function planLocalDeletes(options: {
  mode: LocalDeleteMode;
  localSyncKeys: string[];
  remoteChecksums: Record<string, string>;
  previousRemoteChecksums: Record<string, string>;
  keepLocalKeys: ReadonlySet<string>;
}): string[] {
  const remoteKeys = new Set(Object.keys(options.remoteChecksums));
  const planned: string[] = [];

  for (const key of options.localSyncKeys) {
    if (options.keepLocalKeys.has(key)) {
      continue;
    }
    if (isProtectedLocalDeleteKey(key)) {
      continue;
    }
    if (remoteKeys.has(key)) {
      continue;
    }

    if (options.mode === "mirror") {
      planned.push(key);
      continue;
    }

    // remoteRemoved: never-synced local-new must survive for push
    if (Object.prototype.hasOwnProperty.call(options.previousRemoteChecksums, key)) {
      planned.push(key);
    }
  }

  return planned.sort();
}

export async function pruneEmptyAncestors(
  startFilePath: string,
  stopRoots: string[]
): Promise<void> {
  const resolvedStops = stopRoots.map((r) => path.resolve(r));
  const foldStop = (p: string): string =>
    process.platform === "win32" ? p.toLowerCase() : p;
  const normalizedStops = new Set(resolvedStops.map(foldStop));
  const strictlyInsideStop = (dir: string): boolean => {
    const fold = (p: string): string =>
      process.platform === "win32" ? p.toLowerCase() : p;
    const foldedDir = fold(dir);
    return resolvedStops.some((root) => {
      const foldedRoot = fold(root);
      const prefix = foldedRoot.endsWith(path.sep)
        ? foldedRoot
        : foldedRoot + path.sep;
      return foldedDir.length > foldedRoot.length && foldedDir.startsWith(prefix);
    });
  };
  let dir = path.dirname(path.resolve(startFilePath));

  while (dir && !normalizedStops.has(foldStop(dir)) && strictlyInsideStop(dir)) {
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    try {
      const entries = await fs.readdir(dir);
      if (entries.length > 0) {
        break;
      }
      await removePathResolvingLocks(dir, { emptyDir: true });
    } catch {
      break;
    }
    dir = parent;
  }
}

function joinInside(base: string, relative: string): string | undefined {
  if (relative.split("/").some(hasMalformedSyncKeySegment)) {
    return undefined;
  }
  const absolute = path.join(base, ...relative.split("/"));
  return pathStaysInside(base, absolute) ? absolute : undefined;
}

export function syncKeyToAbsolutePath(
  syncKey: string,
  roots: { cursorUser: string; dotCursor: string },
  options?: { readOnly?: boolean }
): string | undefined {
  const host = activeHostKind();
  // Read-only display paths (picker/diff) may resolve cursor prefixes on
  // any host; the delete path stays host-gated below.
  if (options?.readOnly) {
    if (syncKey.startsWith("grokbuild-user/") || syncKey.startsWith("cursor-user/")) {
      const prefix = syncKey.startsWith("grokbuild-user/")
        ? "grokbuild-user/"
        : "cursor-user/";
      return joinInside(roots.cursorUser, syncKey.slice(prefix.length));
    }
    if (syncKey.startsWith("dot-grokbuild/") || syncKey.startsWith("dot-cursor/")) {
      const prefix = syncKey.startsWith("dot-grokbuild/")
        ? "dot-grokbuild/"
        : "dot-cursor/";
      return joinInside(roots.dotCursor, syncKey.slice(prefix.length));
    }
    if (host === "unsupported") {
      return undefined;
    }
  }
  // Host-gate every prefix, legacy ones included: a cursor-/dot-cursor key
  // arriving in a Devin/Antigravity delete plan must never resolve into
  // Cursor/Grok Build folders (callers pass Cursor roots unconditionally).
  if (host === "cursor") {
    if (syncKey.startsWith("grokbuild-user/") || syncKey.startsWith("cursor-user/")) {
      const prefix = syncKey.startsWith("grokbuild-user/")
        ? "grokbuild-user/"
        : "cursor-user/";
      return joinInside(roots.cursorUser, syncKey.slice(prefix.length));
    }
    if (syncKey.startsWith("dot-grokbuild/") || syncKey.startsWith("dot-cursor/")) {
      const prefix = syncKey.startsWith("dot-grokbuild/")
        ? "dot-grokbuild/"
        : "dot-cursor/";
      return joinInside(roots.dotCursor, syncKey.slice(prefix.length));
    }
    return undefined;
  }
  if (host !== "devin" && host !== "antigravity") {
    return undefined;
  }
  let bases: Array<[string, string]>;
  if (host === "devin") {
    const layout = resolveDevinLayout();
    bases = [
      ["devin-ide/", layout.ideUser],
      ["devin-agent/", layout.agentDir],
      ["dot-devin/", layout.dotDevin],
      ["codeium-legacy/", layout.codeium],
      ["dot-agents/", layout.dotAgents],
    ];
  } else {
    const layout = resolveAntigravityLayout();
    bases = [
      ["antigravity-user/", layout.ideUser],
      ["dot-gemini/", layout.geminiConfig],
      ["dot-gemini-root/", layout.geminiRoot],
      ["dot-agents/", layout.dotAgents],
    ];
  }
  for (const [prefix, base] of bases) {
    if (syncKey.startsWith(prefix)) {
      return joinInside(base, syncKey.slice(prefix.length));
    }
  }
  return undefined;
}

export interface ApplyLocalDeletesResult {
  deletedKeys: string[];
  backupEntries: BackupEntry[];
  /** Planned keys that were not deleted (unmappable or link-skipped). */
  skippedKeys: string[];
}

export class PartialLocalDeleteError extends Error {
  readonly deletedKeys: string[];
  readonly backupEntries: BackupEntry[];
  readonly failedKey: string;

  constructor(
    message: string,
    opts: {
      deletedKeys: string[];
      backupEntries: BackupEntry[];
      failedKey: string;
      cause?: unknown;
    }
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "PartialLocalDeleteError";
    this.deletedKeys = opts.deletedKeys;
    this.backupEntries = opts.backupEntries;
    this.failedKey = opts.failedKey;
  }
}

/**
 * Backup then delete planned sync keys; prune empty parent dirs.
 * On mid-loop failure throws PartialLocalDeleteError with progress so callers can rollback.
 */
export async function applyLocalDeletes(
  context: vscode.ExtensionContext,
  syncKeys: string[],
  roots: { cursorUser: string; dotCursor: string },
  options?: { backupEntries?: BackupEntry[] }
): Promise<ApplyLocalDeletesResult> {
  const logger = getLogger();
  const absolutePaths: string[] = [];
  const keyToAbs = new Map<string, string>();

  const skippedKeys: string[] = [];
  for (const key of syncKeys) {
    let abs: string | undefined;
    try {
      abs = syncKeyToAbsolutePath(key, roots);
    } catch (err) {
      skippedKeys.push(key);
      logger.appendLine(
        `[${new Date().toISOString()}] Local delete skipped: cannot resolve ${key}: ${err instanceof Error ? err.message : String(err)}`
      );
      continue;
    }
    if (!abs) {
      skippedKeys.push(key);
      logger.appendLine(
        `[${new Date().toISOString()}] Local delete skipped: unmappable sync key: ${key}`
      );
      continue;
    }
    keyToAbs.set(key, abs);
    absolutePaths.push(abs);
  }

  let backupEntries = options?.backupEntries ?? [];
  if (!options?.backupEntries && absolutePaths.length > 0) {
    const created = await createBackup(context, absolutePaths);
    backupEntries = created.entries;
  }

  const deletedKeys: string[] = [];
  const stopRoots = [roots.cursorUser, roots.dotCursor, ...activeHostScopeRoots()];

  for (const key of syncKeys) {
    const abs = keyToAbs.get(key);
    if (!abs) {
      continue;
    }
    const containingRoot = findContainingRoot(abs, stopRoots);
    let crossesLink = false;
    try {
      crossesLink =
        !containingRoot || (await pathCrossesLink(abs, containingRoot));
    } catch (err) {
      // Fail closed per key: never let a link-check throw escape as a raw
      // error (losing delete progress) or fall through to the delete.
      logger.appendLine(
        `[${new Date().toISOString()}] Local delete skipped: link check failed for ${abs}: ${err instanceof Error ? err.message : String(err)}`
      );
      skippedKeys.push(key);
      continue;
    }
    if (crossesLink) {
      logger.appendLine(
        `[${new Date().toISOString()}] Local delete skipped: path crosses a symlink or junction: ${abs}`
      );
      skippedKeys.push(key);
      continue;
    }
    try {
      await removePathResolvingLocks(abs);
      deletedKeys.push(key);
      await pruneEmptyAncestors(abs, stopRoots);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.appendLine(
        `[${new Date().toISOString()}] Failed to delete ${key} (${abs}): ${msg}`
      );
      throw new PartialLocalDeleteError(`Failed to delete ${key}: ${msg}`, {
        deletedKeys: [...deletedKeys],
        backupEntries,
        failedKey: key,
        cause: err,
      });
    }
  }

  return { deletedKeys, backupEntries, skippedKeys };
}
