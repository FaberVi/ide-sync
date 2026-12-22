import type * as vscode from "vscode";
import { resolveReadableCloneBasePath, type GitRelation } from "./sync-clone.js";
import { ensureExtensionsJsonOnDisk } from "./extensions.js";
import { hashCloneSyncFiles, hashCursorSyncFiles } from "./sync-copy.js";

export type SyncCardStatus =
  | "synced"
  | "not-synced"
  | "syncing"
  | "error"
  | "loading"
  | "behind"
  | "diverged";

export type FileChangeKind = "added" | "modified" | "removed";

export type SyncKeyChange = {
  syncKey: string;
  change: FileChangeKind;
};

export function listHashDiffs(
  local: Record<string, string>,
  clone: Record<string, string>
): SyncKeyChange[] {
  const keys = [...new Set([...Object.keys(local), ...Object.keys(clone)])].sort();
  const out: SyncKeyChange[] = [];
  for (const syncKey of keys) {
    const left = local[syncKey];
    const right = clone[syncKey];
    if (left === right) {
      continue;
    }
    if (left && !right) {
      out.push({ syncKey, change: "added" });
    } else if (!left && right) {
      out.push({ syncKey, change: "removed" });
    } else {
      out.push({ syncKey, change: "modified" });
    }
  }
  return out;
}

export function removedSyncKeys(
  local: Record<string, string>,
  clone: Record<string, string>
): string[] {
  return listHashDiffs(local, clone)
    .filter((change) => change.change === "removed")
    .map((change) => change.syncKey);
}

let localDiffers: boolean | undefined;

export function getLocalDiffersCache(): boolean | undefined {
  return localDiffers;
}

export function recordLocalDiffers(value: boolean): void {
  localDiffers = value;
}

export function __resetLocalDiffersForTests(): void {
  localDiffers = undefined;
}

/**
 * Compare enumerated sync files to the clone.
 * Hash failures count as differs so the UI never claims Synced on error.
 */
export async function computeCursorDiffers(
  _context: vscode.ExtensionContext,
  clonePath: string,
  basePath: string
): Promise<boolean> {
  await ensureExtensionsJsonOnDisk();
  const localHashes = await hashCursorSyncFiles();
  const readableBasePath = await resolveReadableCloneBasePath(clonePath, basePath);
  const cloneHashes = await hashCloneSyncFiles(clonePath, readableBasePath);
  return listHashDiffs(localHashes, cloneHashes).length > 0;
}

export function resolveSyncCardStatus(input: {
  status: SyncCardStatus;
  relation: GitRelation | undefined;
  hasSyncState: boolean;
  cursorDiffers: boolean | undefined;
}): SyncCardStatus {
  if (
    input.status === "loading" ||
    input.status === "syncing" ||
    input.status === "error"
  ) {
    return input.status;
  }
  if (input.relation === "diverged") {
    return "diverged";
  }
  if (input.relation === "behind") {
    return "behind";
  }
  if (
    !input.hasSyncState ||
    input.cursorDiffers !== false ||
    input.relation === "ahead" ||
    input.relation === "empty"
  ) {
    return "not-synced";
  }
  return "synced";
}
