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

export async function loadSyncState(
  context: vscode.ExtensionContext
): Promise<SyncState | undefined> {
  const filePath = getSyncStatePath(context);
  try {
    const data = await fs.readFile(filePath, "utf-8");
    return JSON.parse(data) as SyncState;
  } catch {
    return undefined;
  }
}

export async function saveSyncState(
  context: vscode.ExtensionContext,
  state: SyncState
): Promise<void> {
  const filePath = getSyncStatePath(context);
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(state, null, 2), "utf-8");
}

const LEGACY_CHAT_CHECKSUM_KEYS = [
  "dot-cursor/cursor-chat.json",
  "dot-cursor/chat-bundles.json",
] as const;

/** Drop chat collection checksums left by older builds. Does not log values. */
export async function stripLegacyChatSyncState(
  context: vscode.ExtensionContext
): Promise<void> {
  const state = await loadSyncState(context);
  if (!state) {
    return;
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
  if (changed) {
    await saveSyncState(context, state);
  }
}

export async function clearSyncState(
  context: vscode.ExtensionContext
): Promise<void> {
  const filePath = getSyncStatePath(context);
  try {
    await fs.unlink(filePath);
  } catch {
    // Ignore if file doesn't exist
  }
}

function getSyncHistoryPath(context: vscode.ExtensionContext): string {
  return path.join(context.globalStorageUri.fsPath, "sync-history.json");
}

export async function loadSyncHistory(
  context: vscode.ExtensionContext
): Promise<SyncHistoryEntry[]> {
  const filePath = getSyncHistoryPath(context);
  try {
    const data = await fs.readFile(filePath, "utf-8");
    return JSON.parse(data) as SyncHistoryEntry[];
  } catch {
    return [];
  }
}

let historyWriteChain: Promise<void> = Promise.resolve();

async function writeSyncHistoryFile(
  context: vscode.ExtensionContext,
  history: SyncHistoryEntry[]
): Promise<void> {
  const filePath = getSyncHistoryPath(context);
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(history, null, 2), "utf-8");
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

export async function addSyncHistoryEntry(
  context: vscode.ExtensionContext,
  entry: SyncHistoryEntry
): Promise<void> {
  const run = historyWriteChain.then(async () => {
    const history = await loadSyncHistory(context);
    history.unshift(entry);
    if (history.length > MAX_HISTORY_ENTRIES) {
      history.length = MAX_HISTORY_ENTRIES;
    }
    await writeSyncHistoryFile(context, history);
  });
  historyWriteChain = run.then(
    () => undefined,
    () => undefined
  );
  await run;
}

export async function removeSyncHistoryEntry(
  context: vscode.ExtensionContext,
  timestamp: string
): Promise<boolean> {
  let removed = false;
  const run = historyWriteChain.then(async () => {
    const history = await loadSyncHistory(context);
    const next = history.filter((e) => e.timestamp !== timestamp);
    removed = next.length < history.length;
    if (!removed) {
      return;
    }
    await writeSyncHistoryFile(context, next);
  });
  historyWriteChain = run.then(
    () => undefined,
    () => undefined
  );
  await run;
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
    () => undefined
  );
  await run;
}
