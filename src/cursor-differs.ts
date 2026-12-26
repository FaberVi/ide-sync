import type * as vscode from "vscode";
import { resolveReadableCloneBasePath, type GitRelation } from "./sync-clone.js";
import { ensureExtensionsJsonOnDisk } from "./extensions.js";
import {
  hashCloneSyncFilesDetailed,
  hashCursorSyncFilesWithFailures,
} from "./sync-copy.js";
import { enumerateActiveHostWithCompleteness } from "./host-profile.js";
import {
  canonicalSkillSegmentKey,
  partitionShadowBlockedKeys,
} from "./sync-skill-folders.js";
import { platformFoldsCase } from "./sync-prefixes.js";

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
  // One enumeration feeds both hashes. Skills come from the single
  // canonical source (agent store while cloud sync holds skills there,
  // otherwise ~/.cursor); a divergent shadow copy the clone still
  // holds blocks Push, so it must also read as not-synced below.
  const enumeration = await enumerateActiveHostWithCompleteness();
  const readableBasePath = await resolveReadableCloneBasePath(clonePath, basePath);
  const { checksums: localHashes, failures } =
    await hashCursorSyncFilesWithFailures(enumeration.entries, undefined, {
      clonePath,
      basePath: readableBasePath,
    });
  // Incomplete enumeration means some local files were skipped: their
  // absence from the hashes proves nothing, so report differs instead
  // of claiming Synced for a tree Push would refuse to publish.
  if (failures.length > 0 || enumeration.incompleteDirs.length > 0) {
    return true;
  }
  const detailed = await hashCloneSyncFilesDetailed(clonePath, readableBasePath);
  if (detailed.degraded) {
    return true;
  }
  // An unreadable or entry-less clone file is absent from `checksums`:
  // if the local copy is also absent, the hash diff would read empty
  // and falsely claim Synced while the clone still holds the file
  // unverified. Like degraded, it must read as differs.
  if (
    detailed.unreadableKeys.length > 0 ||
    detailed.missingEntryKeys.length > 0
  ) {
    return true;
  }
  const cloneHashes = detailed.checksums;
  // Divergent shadow skills the clone holds make Push refuse only
  // when the store has no copy of the key (mirrors the Push guard):
  // never claim Synced while that state persists. Keys the store also
  // holds converge through the hash diff below instead.
  const shadowed = enumeration.shadowedSkillKeys ?? [];
  if (shadowed.length > 0) {
    const held = new Set([
      ...Object.keys(cloneHashes),
      ...detailed.unreadableKeys,
      ...detailed.missingEntryKeys,
    ]);
    const fold = (key: string): string =>
      platformFoldsCase() ? key.toLowerCase() : key;
    const heldFolded = new Set([...held].map(fold));
    const heldStructural = new Set([...held].map(canonicalSkillSegmentKey));
    const shadowHeld = shadowed.filter(
      (key) =>
        held.has(key) ||
        heldFolded.has(fold(key)) ||
        heldStructural.has(canonicalSkillSegmentKey(key))
    );
    if (
      partitionShadowBlockedKeys(
        shadowHeld,
        Object.keys(localHashes)
      ).missingStoreCounterpart.length > 0
    ) {
      return true;
    }
  }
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
