import { isToggleOffPreservedSyncKey } from "./paths.js";
import { stripSyncKeyPrefix } from "./sync-prefixes.js";
import type { PullReplacePlan } from "./sync-copy.js";
import type {
  ConflictEntry,
  ConflictKind,
  ConflictResolution,
  ResolvedConflict,
} from "./types.js";

function checksumOf(
  map: Record<string, string>,
  key: string
): string {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] ?? "" : "";
}

const LEGACY_CHAT_CHECKSUM_KEYS = new Set([
  "dot-grokbuild/cursor-chat.json",
  "dot-grokbuild/chat-bundles.json",
  "dot-cursor/cursor-chat.json",
  "dot-cursor/chat-bundles.json",
]);

export function isConflictExcludedKey(key: string): boolean {
  return LEGACY_CHAT_CHECKSUM_KEYS.has(key) || isToggleOffPreservedSyncKey(key);
}

export function conflictDisplayPath(syncKey: string): string {
  return stripSyncKeyPrefix(syncKey);
}

export function classifyPullConflicts(input: {
  localChecksums: Record<string, string>;
  remoteChecksums: Record<string, string>;
  baseChecksums: Record<string, string>;
}): {
  conflicts: ConflictEntry[];
  autoKeepRemote: string[];
  autoKeepLocal: string[];
} {
  const keys = new Set([
    ...Object.keys(input.localChecksums),
    ...Object.keys(input.remoteChecksums),
    ...Object.keys(input.baseChecksums),
  ]);
  const conflicts: ConflictEntry[] = [];
  const autoKeepRemote: string[] = [];
  const autoKeepLocal: string[] = [];

  for (const key of [...keys].sort()) {
    if (isConflictExcludedKey(key)) {
      continue;
    }
    const local = checksumOf(input.localChecksums, key);
    const remote = checksumOf(input.remoteChecksums, key);
    const base = checksumOf(input.baseChecksums, key);

    if (local === remote) {
      continue;
    }

    if (!base) {
      if (local && remote) {
        conflicts.push(entry(key, local, remote, base, "bothModified"));
      } else if (local) {
        autoKeepLocal.push(key);
      } else if (remote) {
        autoKeepRemote.push(key);
      }
      continue;
    }

    const localChanged = local !== base;
    const remoteChanged = remote !== base;

    if (!localChanged && remoteChanged) {
      autoKeepRemote.push(key);
      continue;
    }
    if (localChanged && !remoteChanged) {
      autoKeepLocal.push(key);
      continue;
    }
    if (!localChanged && !remoteChanged) {
      continue;
    }

    let kind: ConflictKind = "bothModified";
    if (remote === "" && local !== "") {
      kind = "deletedRemote";
    } else if (local === "" && remote !== "") {
      kind = "deletedLocal";
    }
    conflicts.push(entry(key, local, remote, base, kind));
  }

  return { conflicts, autoKeepRemote, autoKeepLocal };
}

function entry(
  relativeSyncKey: string,
  localChecksum: string,
  remoteChecksum: string,
  baseChecksum: string,
  kind: ConflictKind
): ConflictEntry {
  return {
    relativeSyncKey,
    localChecksum,
    remoteChecksum,
    baseChecksum,
    kind,
  };
}

export function overlayPlanWithResolutions(
  plan: PullReplacePlan,
  resolutions: readonly ResolvedConflict[]
): PullReplacePlan {
  // Fail closed: only an explicit keepRemote may write/delete. A "skip" or
  // unknown resolution (e.g. a caller that bypassed allConflictsResolved)
  // is treated exactly like keepLocal, so an undecided conflict can never
  // silently overwrite the local file.
  const planKeys = new Set<string>([
    ...plan.filesToWrite.map((f) => f.syncKey),
    ...plan.keysToDelete,
    ...Object.keys(plan.remoteChecksums),
    ...plan.skillReplace,
    ...plan.skillDeleteLocalOnly,
  ]);
  const wipePrefixes = [...plan.skillReplace, ...plan.skillDeleteLocalOnly];
  const keepLocal = new Set(
    resolutions
      .filter((row) => row.resolution !== "keepRemote")
      .map((row) => row.relativeSyncKey)
      .filter(
        (key) =>
          planKeys.has(key) ||
          wipePrefixes.some(
            (prefix) => key === prefix || key.startsWith(`${prefix}/`)
          )
      )
  );
  if (keepLocal.size === 0) {
    return plan;
  }
  const underKeepLocalPrefix = (prefix: string): boolean =>
    [...keepLocal].some((key) => key === prefix || key.startsWith(`${prefix}/`));
  const remoteChecksums = { ...plan.remoteChecksums };
  for (const key of keepLocal) {
    delete remoteChecksums[key];
  }
  return {
    ...plan,
    remoteChecksums,
    filesToWrite: plan.filesToWrite.filter((file) => !keepLocal.has(file.syncKey)),
    keysToDelete: plan.keysToDelete.filter((key) => !keepLocal.has(key)),
    // Defense in depth: a skill replace clears the whole folder first, so
    // keeping one local file under a wipe prefix must keep the wipe (and
    // the local-only delete wipe) from destroying it. Today resolutions
    // only exist in preserveLocalOnly mode where planCloneToCursor already
    // empties both wipe lists, but the overlay must stay safe for any
    // mirror-shaped plan a future wiring change could pass it.
    skillReplace: plan.skillReplace.filter((prefix) => !underKeepLocalPrefix(prefix)),
    skillDeleteLocalOnly: plan.skillDeleteLocalOnly.filter(
      (prefix) => !underKeepLocalPrefix(prefix)
    ),
  };
}

export function applyKeepLocalChecksums(
  checksums: Record<string, string>,
  previous: Record<string, string>,
  keepLocalKeys: readonly string[]
): Record<string, string> {
  const next = { ...checksums };
  for (const key of keepLocalKeys) {
    if (Object.prototype.hasOwnProperty.call(previous, key)) {
      next[key] = previous[key]!;
    } else {
      delete next[key];
    }
  }
  return next;
}

export function allConflictsResolved(
  conflicts: readonly ConflictEntry[],
  resolutions: Readonly<Record<string, ConflictResolution | undefined>>
): boolean {
  return conflicts.every((row) => {
    const chosen = resolutions[row.relativeSyncKey];
    return chosen === "keepLocal" || chosen === "keepRemote";
  });
}

export function resolutionsFromMap(
  conflicts: readonly ConflictEntry[],
  resolutions: Readonly<Record<string, ConflictResolution | undefined>>
): ResolvedConflict[] {
  return conflicts.map((row) => ({
    relativeSyncKey: row.relativeSyncKey,
    resolution: resolutions[row.relativeSyncKey] ?? "skip",
  }));
}

export function keepLocalKeysFromResolutions(
  resolutions: readonly ResolvedConflict[]
): string[] {
  // Aligned with the fail-closed overlay: anything not explicitly
  // keepRemote is treated as kept local (skip/unknown included), so the
  // previous base checksum is restored for exactly the blocked set.
  return resolutions
    .filter((row) => row.resolution !== "keepRemote")
    .map((row) => row.relativeSyncKey);
}
