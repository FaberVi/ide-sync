import * as vscode from "vscode";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { EXTENSION_LABEL } from "./extension-branding.js";
import type {
  SyncHistoryAction,
  SyncHistoryEntry,
  SyncHistoryOperation,
  SyncState,
} from "./types.js";
import { remoteUrlForState, syncStateIdentity } from "./remote/destination.js";
import { canonicalSyncKey } from "./sync-key-canon.js";
import { writeAtomicFile } from "./atomic-file-write.js";
import { randomUUID } from "node:crypto";

const MAX_HISTORY_ENTRIES = 50;

let outputChannel: vscode.OutputChannel | undefined;

export function getLogger(): vscode.OutputChannel {
  if (!outputChannel) {
    outputChannel = vscode.window.createOutputChannel(EXTENSION_LABEL);
  }
  return outputChannel;
}

export async function showStatus(
  context: vscode.ExtensionContext
): Promise<void> {
  const syncState = await loadSyncState(context);
  const items: vscode.QuickPickItem[] = [];

  if (!syncState) {
    items.push({ label: "Status", description: "No sync performed yet" });
    vscode.window.showQuickPick(items, { title: `${EXTENSION_LABEL} Status` });
    return;
  }

  items.push({
    label: "Last Sync",
    description: syncState.lastSyncTimestamp,
  });
  items.push({
    label: "Direction",
    description: syncState.lastSyncDirection,
  });
  const identity = syncStateIdentity(syncState);
  const url = remoteUrlForState(syncState);
  items.push({
    label: "Repository",
    description: identity || "Not linked",
  });
  if (url) {
    items.push({
      label: "Remote URL",
      description: url,
    });
  }
  items.push({
    label: "Files Synced",
    description: String(Object.keys(syncState.localChecksums).length),
  });

  vscode.window.showQuickPick(items, { title: `${EXTENSION_LABEL} Status` });
}

export function getSyncStatePath(context: vscode.ExtensionContext): string {
  return path.join(
    context.globalStorageUri.fsPath,
    "sync-state.json"
  );
}

const quarantineFailureLogged = new Set<string>();

/**
 * Move a corrupt file aside, but only if its content is still exactly what
 * was read as corrupt: a concurrent save landing in between must not be
 * quarantined as if it were the corrupt bytes. Returns false when the
 * content changed under us (caller should reload instead).
 */
async function quarantineCorruptFile(
  filePath: string,
  originalData: string,
  reason: string
): Promise<boolean> {
  try {
    const current = await fs.readFile(filePath, "utf-8");
    if (current !== originalData) {
      return false;
    }
  } catch {
    // Vanished or unreadable since the read: still attempt the rename so
    // the corrupt bytes cannot be re-read as fresh state forever.
  }
  const target = `${filePath}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}`;
  try {
    await fs.rename(filePath, target);
  } catch (err) {
    // Log once per path: a persistently failing rename (locked file) must
    // not spam the log on every load. The corrupt file stays, but callers
    // still get undefined/[] and the next save overwrites it atomically.
    if (!quarantineFailureLogged.has(filePath)) {
      quarantineFailureLogged.add(filePath);
      getLogger().appendLine(
        `[${new Date().toISOString()}] ${reason}; quarantine rename failed for ${filePath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    return true;
  }
  quarantineFailureLogged.delete(filePath);
  getLogger().appendLine(
    `[${new Date().toISOString()}] ${reason}; quarantined to ${target}`
  );
  // Keep only the newest few quarantine files per source file.
  try {
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    const names = (await fs.readdir(dir)).filter((name) =>
      name.startsWith(`${base}.corrupt-`)
    );
    if (names.length > 3) {
      const withTimes = await Promise.all(
        names.map(async (name) => {
          try {
            const st = await fs.stat(path.join(dir, name));
            return { name, mtimeMs: st.mtimeMs };
          } catch {
            return { name, mtimeMs: 0 };
          }
        })
      );
      withTimes.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
      for (const old of withTimes.slice(3)) {
        await fs.unlink(path.join(dir, old.name)).catch(() => undefined);
      }
    }
  } catch {
    // Pruning is best-effort.
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonicalizeChecksumRecord(
  record: Record<string, string>
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    const canonical = canonicalSyncKey(key);
    if (next[canonical] === undefined || key === canonical) {
      next[canonical] = value;
    }
  }
  return next;
}

/**
 * Entry-level problems (one non-string checksum, one bad pendingDeletions
 * entry, a malformed destination) drop only the bad entries and keep the
 * rest of the state usable. Only structural failures — not an object, or
 * checksum maps that are not objects at all — return undefined and send
 * the file to quarantine.
 */
function sanitizeSyncState(parsed: unknown): SyncState | undefined {
  if (!isRecord(parsed)) {
    return undefined;
  }
  const state = parsed as unknown as SyncState;
  if (!isRecord(state.localChecksums) || !isRecord(state.remoteChecksums)) {
    return undefined;
  }
  let dropped = 0;
  const cleanRecord = (record: Record<string, unknown>): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === "string") {
        out[key] = value;
      } else {
        dropped += 1;
      }
    }
    return out;
  };
  state.localChecksums = canonicalizeChecksumRecord(
    cleanRecord(state.localChecksums)
  );
  state.remoteChecksums = canonicalizeChecksumRecord(
    cleanRecord(state.remoteChecksums)
  );
  if (state.pendingDeletions !== undefined) {
    if (Array.isArray(state.pendingDeletions)) {
      const before = state.pendingDeletions.length;
      state.pendingDeletions = [
        ...new Set(
          state.pendingDeletions
            .filter((entry) => typeof entry === "string")
            .map((entry) => canonicalSyncKey(entry))
        ),
      ];
      dropped += before - state.pendingDeletions.length;
    } else {
      delete state.pendingDeletions;
      dropped += 1;
    }
  }
  if (
    state.destination !== undefined &&
    (!isRecord(state.destination) ||
      typeof (state.destination as { owner?: unknown }).owner !== "string" ||
      typeof (state.destination as { repo?: unknown }).repo !== "string")
  ) {
    delete state.destination;
    dropped += 1;
  }
  if (dropped > 0) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Sync state contained ${dropped} malformed entr${dropped === 1 ? "y" : "ies"}; dropped them and kept the rest`
    );
  }
  return state;
}

async function loadSyncStateAttempt(
  context: vscode.ExtensionContext,
  attemptsLeft: number,
  allowQuarantine: boolean
): Promise<SyncState | undefined> {
  const filePath = getSyncStatePath(context);
  let data: string;
  try {
    data = await fs.readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return undefined;
    }
    getLogger().appendLine(
      `[${new Date().toISOString()}] Sync state load failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch {
    parsed = undefined;
  }
  const sanitized = sanitizeSyncState(parsed);
  if (sanitized === undefined) {
    if (!allowQuarantine) {
      // Chain-internal load: the pending write overwrites the file anyway.
      return undefined;
    }
    // Serialize the quarantine against concurrent saves: a save landing
    // between this read and the rename must not be quarantined. The
    // compare-and-rename inside runs on the same chain as every save.
    const quarantined = await enqueueSyncStateWrite(() =>
      quarantineCorruptFile(filePath, data, "Sync state is corrupt")
    );
    if (!quarantined && attemptsLeft > 0) {
      // A concurrent save replaced the corrupt bytes: load the fresh state.
      return loadSyncStateAttempt(context, attemptsLeft - 1, allowQuarantine);
    }
    return undefined;
  }
  // Heal the branch-migration flag from globalState: rememberMigration
  // writes both stores, but a whole-object save built from a snapshot
  // loaded before the migration can lose the state-file copy while the
  // globalState copy survives. Operations keep working through
  // loadRepoIdentity's globalState fallback, yet every state-file-only
  // reader (sidebar destination label, buildRepoSyncState's previous
  // state) then keeps deriving the pre-migration saved branch ("main")
  // forever, and nothing re-persists the flag. Refilling on load makes
  // the next save whole again; a flag for a different repo is inert
  // (effectiveSyncBranch compares it against the current repo id).
  if (!sanitized.mainBranchMigratedFor) {
    try {
      const stored = context.globalState?.get<string>("mainBranchMigratedFor");
      if (typeof stored === "string" && stored.length > 0) {
        sanitized.mainBranchMigratedFor = stored;
      }
    } catch {
      // globalState unavailable: the flag simply stays unset.
    }
  }
  return sanitized;
}

export async function loadSyncState(
  context: vscode.ExtensionContext
): Promise<SyncState | undefined> {
  return loadSyncStateAttempt(context, 2, true);
}

/** Serializes load-modify-save cycles so concurrent writers cannot
 * lost-update each other through stale snapshots. */
let syncStateWriteChain: Promise<void> = Promise.resolve();

function enqueueSyncStateWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = syncStateWriteChain.then(fn, fn);
  syncStateWriteChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function writeSyncStateFile(
  context: vscode.ExtensionContext,
  state: SyncState
): Promise<void> {
  const filePath = getSyncStatePath(context);
  await writeAtomicFile(
    filePath,
    Buffer.from(JSON.stringify(state, null, 2), "utf-8"),
    async (p) => {
      await fs.mkdir(path.dirname(p), { recursive: true });
    }
  );
}

export async function saveSyncState(
  context: vscode.ExtensionContext,
  state: SyncState
): Promise<void> {
  return enqueueSyncStateWrite(() => writeSyncStateFile(context, state));
}

/**
 * Atomic load-modify-save on the write chain: the mutator sees the state
 * as of THIS queued operation, never a stale snapshot read earlier. The
 * mutator returns the next state to persist, or undefined for no change.
 * Use this for every small load-modify-save (configure, migration flags,
 * identity clearing) instead of separate loadSyncState + saveSyncState
 * calls that can lose updates against a concurrent completion save.
 */
export async function mutateSyncState(
  context: vscode.ExtensionContext,
  mutator: (state: SyncState | undefined) => SyncState | undefined
): Promise<void> {
  return enqueueSyncStateWrite(async () => {
    // The mutator runs even with no state file yet (first configure):
    // it decides whether to bootstrap a state or no-op.
    const state = await loadSyncStateAttempt(context, 0, false);
    const next = mutator(state);
    if (next) {
      await writeSyncStateFile(context, next);
    }
  });
}

const LEGACY_CHAT_CHECKSUM_KEYS = [
  "dot-grokbuild/cursor-chat.json",
  "dot-grokbuild/chat-bundles.json",
  "dot-cursor/cursor-chat.json",
  "dot-cursor/chat-bundles.json",
] as const;

/** Drop chat collection checksums left by older builds. Does not log values. */
export async function stripLegacyChatSyncState(
  context: vscode.ExtensionContext
): Promise<void> {
  // Via mutateSyncState: same serialized chain + internal load as every
  // other load-modify-save, so no stale snapshot can lose updates.
  try {
    await mutateSyncState(context, (state) => {
      if (!state) {
        return undefined;
      }
      let changed = false;
      for (const key of LEGACY_CHAT_CHECKSUM_KEYS) {
        if (Object.prototype.hasOwnProperty.call(state.localChecksums, key)) {
          delete state.localChecksums[key];
          changed = true;
        }
        if (Object.prototype.hasOwnProperty.call(state.remoteChecksums, key)) {
          delete state.remoteChecksums[key];
          changed = true;
        }
      }
      if (state.pendingDeletions?.some((key) => (LEGACY_CHAT_CHECKSUM_KEYS as readonly string[]).includes(key))) {
        state.pendingDeletions = state.pendingDeletions.filter(
          (key) => !(LEGACY_CHAT_CHECKSUM_KEYS as readonly string[]).includes(key)
        );
        changed = true;
      }
      return changed ? state : undefined;
    });
  } catch (err) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Legacy chat sync-state strip save failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export async function clearSyncState(
  context: vscode.ExtensionContext
): Promise<void> {
  const filePath = getSyncStatePath(context);
  // On the same chain as saves: a queued save must not resurrect cleared
  // state after the unlink.
  return enqueueSyncStateWrite(async () => {
    try {
      await fs.unlink(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        getLogger().appendLine(
          `[${new Date().toISOString()}] Clear sync state failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  });
}

function getSyncHistoryPath(context: vscode.ExtensionContext): string {
  return path.join(context.globalStorageUri.fsPath, "sync-history.json");
}

function sanitizeHistoryEntries(parsed: unknown[]): SyncHistoryEntry[] {
  const kept: SyncHistoryEntry[] = [];
  let dropped = 0;
  for (const entry of parsed) {
    if (isRecord(entry) && typeof entry.timestamp === "string") {
      kept.push(entry as unknown as SyncHistoryEntry);
    } else {
      dropped += 1;
    }
  }
  if (dropped > 0) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Sync history contained ${dropped} malformed entr${dropped === 1 ? "y" : "ies"}; dropped them`
    );
  }
  return kept;
}

async function loadSyncHistoryAttempt(
  context: vscode.ExtensionContext,
  attemptsLeft: number,
  allowQuarantine: boolean
): Promise<SyncHistoryEntry[]> {
  const filePath = getSyncHistoryPath(context);
  let data: string;
  try {
    data = await fs.readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return [];
    }
    // A locked/unreadable history file must not brick sidebar rendering:
    // degrade to empty and log (the write chain logs its own failures).
    getLogger().appendLine(
      `[${new Date().toISOString()}] Sync history load failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch {
    parsed = undefined;
  }
  if (!Array.isArray(parsed)) {
    if (!allowQuarantine) {
      return [];
    }
    // Content corruption quarantines like sync state, serialized against
    // history writes so a concurrent save is never renamed away.
    const run = historyWriteChain.then(
      () => quarantineCorruptFile(filePath, data, "Sync history is corrupt"),
      () => quarantineCorruptFile(filePath, data, "Sync history is corrupt")
    );
    historyWriteChain = run.then(
      () => undefined,
      () => undefined
    );
    const quarantined = await run;
    if (!quarantined && attemptsLeft > 0) {
      return loadSyncHistoryAttempt(context, attemptsLeft - 1, allowQuarantine);
    }
    return [];
  }
  return sanitizeHistoryEntries(parsed);
}

export async function loadSyncHistory(
  context: vscode.ExtensionContext
): Promise<SyncHistoryEntry[]> {
  return loadSyncHistoryAttempt(context, 2, true);
}

/** Chain-internal load: no quarantine enqueue (would deadlock). */
async function loadSyncHistoryInternal(
  context: vscode.ExtensionContext
): Promise<SyncHistoryEntry[]> {
  return loadSyncHistoryAttempt(context, 0, false);
}

let historyWriteChain: Promise<void> = Promise.resolve();

async function writeSyncHistoryFile(
  context: vscode.ExtensionContext,
  history: SyncHistoryEntry[]
): Promise<void> {
  const filePath = getSyncHistoryPath(context);
  await writeAtomicFile(
    filePath,
    Buffer.from(JSON.stringify(history, null, 2), "utf-8"),
    async (p) => {
      await fs.mkdir(path.dirname(p), { recursive: true });
    }
  );
}

export function syncHistoryFromOperations(input: {
  created?: readonly string[];
  updated?: readonly string[];
  deleted?: readonly string[];
}): Pick<SyncHistoryEntry, "files" | "operations" | "fileCount"> {
  const rows: Array<{ syncKey: string; action: SyncHistoryAction }> = [];
  const seen = new Set<string>();
  const push = (keys: readonly string[] | undefined, action: SyncHistoryAction): void => {
    for (const syncKey of keys ?? []) {
      if (!syncKey || seen.has(syncKey)) {
        continue;
      }
      seen.add(syncKey);
      rows.push({ syncKey, action });
    }
  };
  push(input.created, "created");
  push(input.updated, "updated");
  push(input.deleted, "deleted");
  rows.sort((a, b) => a.syncKey.localeCompare(b.syncKey));
  const operations: SyncHistoryOperation[] = rows;
  return {
    files: operations.map((row) => row.syncKey),
    operations,
    fileCount: operations.length,
  };
}

function logHistoryWriteFailure(err: unknown): void {
  try {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Sync history write failed: ${err instanceof Error ? err.message : String(err)}`
    );
  } catch {
    // Logging must never reject the chain: later writes depend on it resolving.
  }
}

export async function addSyncHistoryEntry(
  context: vscode.ExtensionContext,
  entry: SyncHistoryEntry
): Promise<void> {
  const run = historyWriteChain.then(async () => {
    const history = await loadSyncHistoryInternal(context);
    history.unshift(entry);
    if (history.length > MAX_HISTORY_ENTRIES) {
      history.length = MAX_HISTORY_ENTRIES;
    }
    await writeSyncHistoryFile(context, history);
  });
  historyWriteChain = run.then(
    () => undefined,
    logHistoryWriteFailure
  );
  await run.catch(() => undefined);
}

export async function removeSyncHistoryEntry(
  context: vscode.ExtensionContext,
  timestamp: string
): Promise<boolean> {
  let removed = false;
  const run = historyWriteChain.then(async () => {
    const history = await loadSyncHistoryInternal(context);
    const next = history.filter((e) => e.timestamp !== timestamp);
    if (next.length === history.length) {
      return;
    }
    await writeSyncHistoryFile(context, next);
    // Only report removal once the write actually landed.
    removed = true;
  });
  historyWriteChain = run.then(
    () => undefined,
    logHistoryWriteFailure
  );
  await run.catch(() => undefined);
  return removed;
}

export async function clearSyncHistory(
  context: vscode.ExtensionContext
): Promise<void> {
  const run = historyWriteChain.then(async () => {
    await writeSyncHistoryFile(context, []);
  });
  historyWriteChain = run.then(
    () => undefined,
    logHistoryWriteFailure
  );
  await run.catch(() => undefined);
}
