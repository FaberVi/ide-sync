import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Manifest, ManifestFileEntry } from "./types.js";
import { computeChecksum, computeMachineId } from "./packaging.js";
import {
  gistFileNameToSyncKey,
  isToggleOffPreservedSyncKey,
  resolveSyncRoots,
} from "./paths.js";
import { enumerateActiveHostWithCompleteness, activeHostKind } from "./host-profile.js";
import { UNSUPPORTED_IDE_MESSAGE } from "./product-display.js";
import {
  isSafeSkillFolderPath,
  isVacantSkillDirectory,
  keyUnderSkillPrefix,
  skillFolderAbsolutePath,
  skillFolderPrefix,
} from "./sync-skill-folders.js";
import { getSyncFileJournal, throwIfAborted } from "./sync-abort.js";
import {
  excludeJsonKeysForSyncKey,
  stripExcludedJsonKeys,
} from "./json-key-filter.js";
import { isSensitiveSyncFileName } from "./scoped-sync-enumeration.js";
import { getLogger } from "./diagnostics.js";
import {
  MANIFEST_NAME,
  cloneAbsForSyncKey,
  cloneKeyInSyncSet,
  cloneManifestAbs,
  indexCloneSyncFiles,
  readCloneBuffer,
  readCloneManifest,
  resolveCloneAbs,
  writeAtomic,
} from "./clone-sync-files.js";
import { syncKeyToAbsolutePath } from "./sync-local-deletes.js";
import { leftoverPrivateVsixReplacedLocally } from "./extension-packages.js";

export {
  cloneAbsForSyncKey,
  cloneBaseAbs,
  cloneManifestAbs,
  hashCloneSyncFiles,
  hashCloneSyncFilesDetailed,
  type CloneHashResult,
  hashCursorSyncFiles,
  hashCursorSyncFilesWithFailures,
  indexCloneSyncFiles,
  readCloneBuffer,
  readCloneManifest,
  resolveCloneAbs,
  syncKeysDiffer,
  type CloneFileIndex,
} from "./clone-sync-files.js";
export {
  applyCloneToCursor,
  checksumsExcludingSkipped,
  planCloneToCursor,
  pullConfirmCounts,
  type ApplyCloneToCursorResult,
  type PullCloneToCursorOptions,
  type PullReplacePlan,
} from "./pull-clone-apply.js";

async function deleteLegacyGrokBuildCloneTrees(
  clonePath: string,
  basePath: string
): Promise<void> {
  if (activeHostKind() !== "cursor") {
    return;
  }
  const { cloneBaseAbs } = await import("./clone-sync-files.js");
  const baseAbs = cloneBaseAbs(clonePath, basePath);
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["cursor-user", "grokbuild-user"],
    ["dot-cursor", "dot-grokbuild"],
  ];
  for (const [legacy, canonical] of pairs) {
    throwIfAborted();
    const from = path.join(baseAbs, legacy);
    const to = path.join(baseAbs, canonical);
    try {
      await fs.access(from);
    } catch {
      continue;
    }
    await fs.mkdir(to, { recursive: true });
    await mergeMissingCloneTree(from, to);
    await fs.rm(from, { recursive: true, force: true });
  }
}

async function mergeMissingCloneTree(from: string, to: string): Promise<void> {
  const entries = await fs.readdir(from, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) {
      await fs.mkdir(dest, { recursive: true });
      await mergeMissingCloneTree(src, dest);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    try {
      await fs.access(dest);
    } catch {
      await fs.copyFile(src, dest);
    }
  }
}

function manifestHostForActiveKind(): Manifest["host"] {
  switch (activeHostKind()) {
    case "devin":
      return "devin";
    case "antigravity":
      return "antigravity";
    default:
      return "grokbuild";
  }
}

export type CursorToCloneResult = {
  writtenKeys: string[];
  createdKeys: string[];
  deletedKeys: string[];
  checksums: Record<string, string>;
};

export async function copyCursorToClone(options: {
  clonePath: string;
  basePath: string;
  profileName: string;
}): Promise<CursorToCloneResult> {
  throwIfAborted();
  if (activeHostKind() === "unsupported") {
    throw new Error(UNSUPPORTED_IDE_MESSAGE);
  }
  const roots = resolveSyncRoots();
  const { restoreVacantSkillFoldersFromClone } = await import(
    "./restore-vacant-skill-folders.js"
  );
  const vacantCreatedPaths: string[] = [];
  await restoreVacantSkillFoldersFromClone({
    clonePath: options.clonePath,
    basePath: options.basePath,
    roots,
    createdPaths: vacantCreatedPaths,
  });
  const journalAfterVacant = getSyncFileJournal();
  if (journalAfterVacant && vacantCreatedPaths.length > 0) {
    for (const absPath of vacantCreatedPaths) {
      if (!journalAfterVacant.createdPaths.includes(absPath)) {
        journalAfterVacant.createdPaths.push(absPath);
      }
    }
  }
  const enumeration = await enumerateActiveHostWithCompleteness();
  if (enumeration.incompleteDirs.length > 0) {
    // Fail closed on truncated/skipped enumeration: the mirror-delete
    // below must never treat unenumerated trees as user deletions.
    throw new Error(
      `Push refused: enumeration is incomplete (linked, unreadable, or too-deep trees were skipped: ${enumeration.incompleteDirs.join(", ")}). Fix those paths, then push again.`
    );
  }
  const entries = enumeration.entries;
  // Clone index + previous manifest load BEFORE any writes: every refusal
  // below (absent root, oversized-with-clone-copy, corrupt manifest) must
  // fail the push with the clone and its manifest untouched.
  const index = await indexCloneSyncFiles(options.clonePath, options.basePath);
  const previousManifest = await readCloneManifest(options.clonePath, options.basePath);
  const cloneKeysAll = [...index.nested.keys(), ...index.dashed.keys()];
  const { listHeadRicherLeftoverSyncKeys } = await import("./sync-clone.js");
  const leftoverKeys = await listHeadRicherLeftoverSyncKeys(options.clonePath);
  if (leftoverKeys.size > 0) {
    const localKeys = new Set(entries.map((entry) => entry.relativeSyncKey));
    const unrestored = [...leftoverKeys].filter(
      (key) =>
        cloneKeyInSyncSet(key) &&
        !localKeys.has(key) &&
        !isToggleOffPreservedSyncKey(key) &&
        !leftoverPrivateVsixReplacedLocally(key, localKeys)
    );
    if (unrestored.length > 0) {
      throw new Error(
        `Push refused: the remote still has a leftover backup with files that are not on this machine (${unrestored.slice(0, 8).join(", ")}${unrestored.length > 8 ? ", …" : ""}). Pull or Reset to remote first.`
      );
    }
  }
  const absentPrefixes = enumeration.absentPrefixes ?? [];
  if (absentPrefixes.length > 0) {
    const blockedPrefix = absentPrefixes.find((prefix) =>
      cloneKeysAll.some((key) => key.startsWith(`${prefix}/`))
    );
    if (blockedPrefix) {
      throw new Error(
        `Push refused: the local root for ${blockedPrefix} does not exist while the clone still holds files under it. Restore the folder or remove the clone copy deliberately, then push again.`
      );
    }
  }
  const oversizedPaths = enumeration.oversizedPaths ?? [];
  if (oversizedPaths.length > 0) {
    const oversizedSet = new Set(oversizedPaths);
    const blockedKey = cloneKeysAll.find((key) => {
      const localAbs = syncKeyToAbsolutePath(key, roots);
      return localAbs !== undefined && oversizedSet.has(localAbs);
    });
    if (blockedKey) {
      throw new Error(
        `Push refused: ${blockedKey} exceeds the sync size limit locally while the remote copy exists. Shrink or remove the local file (or delete the remote copy deliberately), then push again.`
      );
    }
    getLogger().appendLine(
      `[${new Date().toISOString()}] Push skipped ${oversizedPaths.length} oversized local file(s) with no remote copy: ${oversizedPaths.join(", ")}`
    );
  }
  const keepRel = new Set<string>([MANIFEST_NAME]);
  const checksums: Record<string, string> = {};
  const writtenKeys: string[] = [];
  const createdKeys: string[] = [];
  const manifestFiles: Record<string, ManifestFileEntry> = {};

  for (const entry of entries) {
    throwIfAborted();
    const buf = await fs.readFile(entry.absolutePath);
    const stripped = stripExcludedJsonKeys(buf, excludeJsonKeysForSyncKey(entry.relativeSyncKey));
    const dest = cloneAbsForSyncKey(options.clonePath, options.basePath, entry.relativeSyncKey);
    let existed = true;
    try {
      await fs.access(dest);
    } catch {
      existed = false;
    }
    await writeAtomic(dest, stripped);
    if (!existed) {
      createdKeys.push(entry.relativeSyncKey);
    }
    const checksum = computeChecksum(stripped);
    checksums[entry.relativeSyncKey] = checksum;
    writtenKeys.push(entry.relativeSyncKey);
    keepRel.add(entry.relativeSyncKey);
    manifestFiles[entry.relativeSyncKey] = {
      checksum,
      sizeBytes: stripped.length,
    };
  }

  // Carry forward manifest entries for toggle-off-preserved clone files
  // (e.g. MCP configs kept in the clone while MCP sync is off): without
  // them, re-enabling MCP would brick pulls on the missing-entry guard.
  // Existence resolves through the clone index (nested wins, dashed
  // fallback), and checksum/size are recomputed from the actual clone
  // bytes so a torn or edited clone file cannot carry a stale verdict.
  if (previousManifest) {
    for (const [key, entry] of Object.entries(previousManifest.files)) {
      if (!isToggleOffPreservedSyncKey(key) || key in manifestFiles) {
        continue;
      }
      const abs = resolveCloneAbs(index, key);
      if (!abs) {
        continue;
      }
      try {
        const buf = await readCloneBuffer(abs, key, previousManifest);
        // The clone bytes stay exactly as stored, so the carried manifest
        // checksum must be over those stored bytes (readCloneBuffer now
        // verifies over the stored form). Re-stripping here would write a
        // checksum no future pull can reproduce. The returned checksums
        // map keeps the comparison form (stripped with this machine's
        // list), matching hashCursorSyncFiles for enumerated files.
        const stripped = stripExcludedJsonKeys(buf, excludeJsonKeysForSyncKey(key));
        manifestFiles[key] = {
          ...entry,
          checksum: computeChecksum(buf),
          sizeBytes: buf.length,
        };
        checksums[key] = computeChecksum(stripped);
        keepRel.add(key);
      } catch (err) {
        getLogger().appendLine(
          `[${new Date().toISOString()}] Toggle-off manifest entry not carried forward for ${key}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }
  const sensitiveSkipped = [
    ...[...index.nested.keys()].filter(
      (key) =>
        !keepRel.has(key) &&
        isSensitiveSyncFileName(key.split("/").pop() ?? "")
    ),
    // Dashed keys: the sensitive marker can sit in any converted segment
    // (e.g. token--old.txt becomes .../token/old.txt).
    ...[...index.dashed.keys()].filter(
      (key) =>
        !keepRel.has(key) &&
        key.split("/").some((segment) => isSensitiveSyncFileName(segment))
    ),
  ];
  if (sensitiveSkipped.length > 0) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Push mirror-delete will remove ${sensitiveSkipped.length} previously synced file(s) now excluded as secret-material: ${sensitiveSkipped.join(", ")}`
    );
  }
  const vacantPrefixes: string[] = [];
  const seenPrefixes = new Set<string>();
  for (const key of new Set([...index.nested.keys(), ...index.dashed.keys()])) {
    const prefix = skillFolderPrefix(key);
    if (!prefix || seenPrefixes.has(prefix)) {
      continue;
    }
    seenPrefixes.add(prefix);
    const skillDir = skillFolderAbsolutePath(prefix, roots);
    if (
      skillDir &&
      isSafeSkillFolderPath(skillDir, roots) &&
      (await isVacantSkillDirectory(skillDir))
    ) {
      vacantPrefixes.push(prefix);
    }
  }
  const toDelete: string[] = [];
  const deletedKeys: string[] = [];
  for (const [key, abs] of index.nested) {
    if (keepRel.has(key) || isToggleOffPreservedSyncKey(key)) {
      continue;
    }
    if (vacantPrefixes.some((prefix) => keyUnderSkillPrefix(key, prefix))) {
      continue;
    }
    toDelete.push(abs);
    deletedKeys.push(key);
  }
  for (const [name, abs] of index.dashed) {
    const dashedKey = gistFileNameToSyncKey(name);
    // Toggle-off dashed copies survive only without a nested twin: with
    // one, the dashed duplicate is stale (nested wins) and must go.
    if (
      isToggleOffPreservedSyncKey(dashedKey) &&
      !index.nested.has(dashedKey)
    ) {
      continue;
    }
    if (vacantPrefixes.some((prefix) => keyUnderSkillPrefix(dashedKey, prefix))) {
      continue;
    }
    toDelete.push(abs);
    deletedKeys.push(dashedKey);
  }
  for (const [name, abs] of index.special) {
    if (name === MANIFEST_NAME) {
      continue;
    }
    toDelete.push(abs);
    deletedKeys.push(name);
  }

  for (const abs of toDelete) {
    throwIfAborted();
    await fs.rm(abs, { force: true });
  }

  await deleteLegacyGrokBuildCloneTrees(options.clonePath, options.basePath);

  // Manifest written LAST: a refused/aborted push leaves the previous
  // manifest (and its entries for not-yet-deleted files) intact.
  const manifest: Manifest = {
    schemaVersion: 1,
    syncProfileName: options.profileName,
    createdAt: new Date().toISOString(),
    sourceMachineId: computeMachineId(),
    sourceOS: process.platform as Manifest["sourceOS"],
    host: manifestHostForActiveKind(),
    files: manifestFiles,
  };
  await writeAtomic(
    cloneManifestAbs(options.clonePath, options.basePath),
    Buffer.from(JSON.stringify(manifest, null, 2), "utf8")
  );

  return { writtenKeys, createdKeys, deletedKeys, checksums };
}
