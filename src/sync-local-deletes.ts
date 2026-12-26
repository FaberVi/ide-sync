import * as fs from "node:fs/promises";
import * as path from "node:path";
import type * as vscode from "vscode";
import { getLogger } from "./diagnostics.js";
import { isExcludedSyncKey } from "./paths.js";
import {
  agentStoreCanonicalUnresolved,
  agentStoreIsCanonicalSkillsRoot,
} from "./agent-store.js";
import {
  activeHostKind,
  pathStaysInside,
  resolveAntigravityLayout,
  resolveDevinLayout,
} from "./host-profile.js";
import { createBackup, type BackupEntry } from "./rollback.js";
import { removePathResolvingLocks } from "./path-lock-recovery.js";
import { findContainingRoot, pathCrossesLink } from "./path-link-guard.js";
import {
  hasMalformedSyncKeySegment,
  platformFoldsCase,
} from "./sync-prefixes.js";
import {
  canonicalizeCursorRest,
  canonicalizeScopedRest,
} from "./sync-key-canon.js";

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
    platformFoldsCase() ? p.toLowerCase() : p;
  const normalizedStops = new Set(resolvedStops.map(foldStop));
  const strictlyInsideStop = (dir: string): boolean => {
    const fold = (p: string): string =>
      platformFoldsCase() ? p.toLowerCase() : p;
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

/**
 * Resolve a `dot-grokbuild/`/`dot-cursor/` key against the ONE canonical
 * skills source: `skills/**` keys land in the personal agent store while
 * it is canonical (cloud sync on), otherwise in `~/.cursor`. All other
 * `dot-*` keys always live in `~/.cursor`.
 */
function cursorKeyToAbsolutePath(
  syncKey: string,
  prefix: string,
  roots: {
    dotCursor: string;
    agentStoreFiles?: string;
    agentStoreSkillsCanonical?: boolean;
    agentStoreBlocked?: boolean;
  }
): string | undefined {
  const rest = canonicalizeCursorRest(syncKey.slice(prefix.length));
  // Claimed-canonical but unresolvable/blocked store: never fall back to
  // the shadow copy for skills keys (fail closed as unmappable instead).
  // This check precedes the canonical branch so a snapshot carrying both
  // a files root and the blocked flag cannot write into the store.
  if (rest.startsWith("skills/") && agentStoreCanonicalUnresolved(roots)) {
    return undefined;
  }
  if (
    rest.startsWith("skills/") &&
    roots.agentStoreFiles &&
    agentStoreIsCanonicalSkillsRoot(roots)
  ) {
    return joinInside(roots.agentStoreFiles, rest);
  }
  return joinInside(roots.dotCursor, rest);
}

export function syncKeyToAbsolutePath(
  syncKey: string,
  roots: {
    cursorUser: string;
    dotCursor: string;
    agentStoreFiles?: string;
    agentStoreSkillsCanonical?: boolean;
    agentStoreBlocked?: boolean;
  },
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
      return joinInside(
        roots.cursorUser,
        canonicalizeCursorRest(syncKey.slice(prefix.length))
      );
    }
    if (syncKey.startsWith("dot-grokbuild/") || syncKey.startsWith("dot-cursor/")) {
      const prefix = syncKey.startsWith("dot-grokbuild/")
        ? "dot-grokbuild/"
        : "dot-cursor/";
      return cursorKeyToAbsolutePath(syncKey, prefix, roots);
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
      return joinInside(
        roots.cursorUser,
        canonicalizeCursorRest(syncKey.slice(prefix.length))
      );
    }
    if (syncKey.startsWith("dot-grokbuild/") || syncKey.startsWith("dot-cursor/")) {
      const prefix = syncKey.startsWith("dot-grokbuild/")
        ? "dot-grokbuild/"
        : "dot-cursor/";
      return cursorKeyToAbsolutePath(syncKey, prefix, roots);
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
      return joinInside(
        base,
        canonicalizeScopedRest(syncKey.slice(prefix.length), prefix)
      );
    }
  }
  return undefined;
}

/**
 * The single local destination for a sync key (skills resolve against
 * the canonical skills source, see `cursorKeyToAbsolutePath`). Kept as a
 * list-returning helper for callers that map over destinations; it never
 * returns more than one path.
 */
export function syncKeyToAbsolutePaths(
  syncKey: string,
  roots: {
    cursorUser: string;
    dotCursor: string;
    agentStoreFiles?: string;
    agentStoreSkillsCanonical?: boolean;
    agentStoreBlocked?: boolean;
  },
  options?: { readOnly?: boolean }
): string[] {
  const primary = syncKeyToAbsolutePath(syncKey, roots, options);
  return primary ? [primary] : [];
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
  roots: {
    cursorUser: string;
    dotCursor: string;
    agentStoreFiles?: string;
    agentStoreSkillsCanonical?: boolean;
    agentStoreBlocked?: boolean;
  },
  options?: { backupEntries?: BackupEntry[] }
): Promise<ApplyLocalDeletesResult> {
  const logger = getLogger();
  const absolutePaths: string[] = [];
  const keyToAbsList = new Map<string, string[]>();

  const skippedKeys: string[] = [];
  for (const key of syncKeys) {
    let absList: string[];
    try {
      absList = syncKeyToAbsolutePaths(key, roots);
    } catch (err) {
      skippedKeys.push(key);
      logger.appendLine(
        `[${new Date().toISOString()}] Local delete skipped: cannot resolve ${key}: ${err instanceof Error ? err.message : String(err)}`
      );
      continue;
    }
    if (absList.length === 0) {
      skippedKeys.push(key);
      logger.appendLine(
        `[${new Date().toISOString()}] Local delete skipped: unmappable sync key: ${key}`
      );
      continue;
    }
    keyToAbsList.set(key, absList);
    absolutePaths.push(...absList);
  }

  let backupEntries = options?.backupEntries ?? [];
  if (!options?.backupEntries && absolutePaths.length > 0) {
    const created = await createBackup(context, absolutePaths);
    backupEntries = created.entries;
  }

  const deletedKeys: string[] = [];
  // Stop roots derive from the caller's snapshot and the deterministic
  // scoped layouts ONLY — never a fresh activeHostScopeRoots(): its
  // cursor branch re-resolves store canonicality, which could disagree
  // with the snapshot (a store that mounted/vanished mid-sync) and let
  // pruning remove the canonical skills directory itself. The scoped
  // layout bases are pure functions of env/home, so resolving them
  // here cannot flip mid-sync; they are the same bases
  // syncKeyToAbsolutePath maps keys onto.
  const hostKind = activeHostKind();
  const scopedStopRoots: string[] = [];
  if (hostKind === "devin") {
    const layout = resolveDevinLayout();
    scopedStopRoots.push(
      layout.ideUser,
      layout.agentDir,
      layout.dotDevin,
      layout.codeium,
      layout.dotAgents
    );
  } else if (hostKind === "antigravity") {
    const layout = resolveAntigravityLayout();
    scopedStopRoots.push(
      layout.ideUser,
      layout.geminiConfig,
      layout.geminiRoot,
      layout.dotAgents
    );
  }
  const stopRoots = [
    roots.cursorUser,
    roots.dotCursor,
    ...(roots.agentStoreFiles &&
    agentStoreIsCanonicalSkillsRoot(roots)
      ? // `files/` FIRST: findContainingRoot takes the first match, so
        // the link check for skills keys starts at `files/` and covers
        // the `skills` component itself (a junctioned `files/skills`
        // must be caught, not treated as the trusted root). The
        // `files/skills` stop still protects the container from prune.
        [roots.agentStoreFiles, path.join(roots.agentStoreFiles, "skills")]
      : []),
    ...scopedStopRoots,
  ];

  for (const key of syncKeys) {
    const absList = keyToAbsList.get(key);
    if (!absList) {
      continue;
    }
    // The single canonical destination must pass the link check before
    // anything is deleted.
    let skipKey = false;
    for (const abs of absList) {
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
        skipKey = true;
        break;
      }
      if (crossesLink) {
        logger.appendLine(
          `[${new Date().toISOString()}] Local delete skipped: path crosses a symlink or junction: ${abs}`
        );
        skipKey = true;
        break;
      }
    }
    if (skipKey) {
      skippedKeys.push(key);
      continue;
    }
    for (const abs of absList) {
      try {
        await removePathResolvingLocks(abs);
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
    // Record the deletion only after EVERY path for the key is gone:
    // callers advance base checksums from this list, so a key whose
    // second path failed must not be reported deleted.
    if (!deletedKeys.includes(key)) {
      deletedKeys.push(key);
    }
    // Pruning is best-effort once the files are gone: a prune failure
    // must neither fail the (completed) deletion nor drop the key.
    for (const abs of absList) {
      try {
        await pruneEmptyAncestors(abs, stopRoots);
      } catch (err) {
        logger.appendLine(
          `[${new Date().toISOString()}] Prune failed after deleting ${key} (${abs}): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  return { deletedKeys, backupEntries, skippedKeys };
}
