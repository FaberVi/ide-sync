import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Manifest, ManifestFileEntry } from "./types.js";
import { computeChecksum, computeMachineId } from "./packaging.js";
import {
  gistFileNameToSyncKey,
  isToggleOffPreservedSyncKey,
  resolveSyncRoots,
} from "./paths.js";
import {
  enumerateActiveHostWithCompleteness,
  activeHostKind,
  resolveAntigravityLayout,
} from "./host-profile.js";
import { canonicalizeSyncKeyCase } from "./sync-key-canon.js";
import { UNSUPPORTED_IDE_MESSAGE } from "./product-display.js";
import {
  canonicalSkillSegmentKey,
  isSafeSkillFolderPath,
  partitionShadowBlockedKeys,
  intentionallyRemovedSkillPrefixes,
  isVacantSkillDirectory,
  keyUnderSkillPrefix,
  skillFolderAbsolutePaths,
  skillFolderPrefix,
} from "./sync-skill-folders.js";
import { getSyncFileJournal, throwIfAborted } from "./sync-abort.js";
import { transformForSyncRepository } from "./sync-transform.js";
import { isSensitiveSyncFileName } from "./scoped-sync-enumeration.js";
import { platformFoldsCase } from "./sync-prefixes.js";
import { getLogger } from "./diagnostics.js";
import { t } from "./sidebar/i18n.js";
import {
  MANIFEST_NAME,
  cloneAbsForSyncKey,
  cloneKeyInSyncSet,
  cloneManifestAbs,
  indexCloneSyncFiles,
  listFilesRelativePosix,
  readCloneBuffer,
  readCloneManifest,
  resolveCloneAbs,
  writeAtomic,
} from "./clone-sync-files.js";
import { syncKeyToAbsolutePaths } from "./sync-local-deletes.js";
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

/**
 * Partial-refill equivalence: a skill folder whose local files are a
 * strict subset of the clone's, byte-identical for every common
 * file. This is the residue of a vacant refill whose rollback could
 * not unlink a locked file: the folder is no longer "vacant", so
 * the plain vacant guard misses it and the next Push would
 * mirror-delete the not-yet-refilled clone keys. Treat it like a
 * vacant folder for mirror-delete purposes.
 */
async function skillDirIsCloneSubset(
  skillDir: string,
  prefix: string,
  index: Awaited<ReturnType<typeof indexCloneSyncFiles>>
): Promise<boolean> {
  let rels: string[];
  try {
    rels = await listFilesRelativePosix(skillDir);
  } catch {
    return false;
  }
  if (rels.length === 0) {
    return false;
  }
  const cloneKeyCount = [
    ...index.nested.keys(),
    ...index.dashed.keys(),
  ].filter((k) => keyUnderSkillPrefix(k, prefix)).length;
  if (cloneKeyCount <= rels.length) {
    return false;
  }
  for (const rel of rels) {
    const cloneAbs = resolveCloneAbs(index, `${prefix}/${rel}`);
    if (!cloneAbs) {
      return false;
    }
    try {
      const [localBuf, cloneBuf] = await Promise.all([
        fs.readFile(path.join(skillDir, ...rel.split("/"))),
        fs.readFile(cloneAbs),
      ]);
      if (!localBuf.equals(cloneBuf)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export async function copyCursorToClone(options: {
  clonePath: string;
  basePath: string;
  profileName: string;
  previousLocalChecksums?: Record<string, string>;
  pendingDeletions?: readonly string[];
}): Promise<CursorToCloneResult> {
  throwIfAborted();
  if (activeHostKind() === "unsupported") {
    throw new Error(UNSUPPORTED_IDE_MESSAGE);
  }
  const roots = resolveSyncRoots();
  const index = await indexCloneSyncFiles(options.clonePath, options.basePath);
  const { restoreVacantSkillFoldersFromClone } = await import(
    "./restore-vacant-skill-folders.js"
  );
  const vacantCreatedPaths: string[] = [];
  await restoreVacantSkillFoldersFromClone({
    clonePath: options.clonePath,
    basePath: options.basePath,
    roots,
    createdPaths: vacantCreatedPaths,
    previousLocalChecksums: options.previousLocalChecksums,
    pendingDeletions: options.pendingDeletions,
  });
  const journalAfterVacant = getSyncFileJournal();
  if (journalAfterVacant && vacantCreatedPaths.length > 0) {
    for (const absPath of vacantCreatedPaths) {
      if (!journalAfterVacant.createdPaths.includes(absPath)) {
        journalAfterVacant.createdPaths.push(absPath);
      }
    }
  }
  // Same roots snapshot as the refill/mapping above: a second
  // resolution could flip the canonical skills source (e.g. the
  // refill mounts the store) and mix entries from one source with
  // path mapping from the other.
  const enumeration = await enumerateActiveHostWithCompleteness(roots);
  if (enumeration.incompleteDirs.length > 0) {
    // Fail closed on truncated/skipped enumeration: the mirror-delete
    // below must never treat unenumerated trees as user deletions.
    throw new Error(
      `Push refused: enumeration is incomplete (linked, unreadable, or too-deep trees were skipped: ${enumeration.incompleteDirs.join(", ")}). Fix those paths, then push again.`
    );
  }
  const entries = enumeration.entries;
  // Antigravity legacy recheck: enumeration already marks an
  // unmigrated legacy folder incomplete, but the mirror-delete below
  // must not trust a plan-time verdict alone — re-probe the legacy
  // folder against the enumerated keys before any write/delete.
  if (activeHostKind() === "antigravity") {
    const legacyIdeUser = resolveAntigravityLayout().legacyIdeUser;
    if (legacyIdeUser) {
      const { legacyAntigravityHasUnmigratedContent } = await import(
        "./host-antigravity.js"
      );
      let unmigrated = false;
      try {
        unmigrated = await legacyAntigravityHasUnmigratedContent(
          legacyIdeUser,
          new Set(entries.map((entry) => entry.relativeSyncKey))
        );
      } catch {
        // Unreadable legacy folder: presence unproven, fail closed.
        unmigrated = true;
      }
      if (unmigrated) {
        throw new Error(
          "Push refused: the legacy Antigravity folder still holds files that were never migrated to the post-2.0 profile. Open the current Antigravity IDE once so it migrates them (or move them yourself), then push again."
        );
      }
    }
  }
  // Clone index loaded before vacant refill; reload manifest before writes.
  const previousManifest = await readCloneManifest(options.clonePath, options.basePath);
  const intentionalSkillRemovals = await intentionallyRemovedSkillPrefixes({
    cloneSkillPrefixes: [
      ...new Set(
        [...index.nested.keys(), ...index.dashed.keys()]
          .map((key) => skillFolderPrefix(key))
          .filter((p): p is string => p !== undefined)
      ),
    ],
    roots,
    previousLocalChecksums: options.previousLocalChecksums,
    pendingDeletions: options.pendingDeletions,
  });
  const cloneKeysAll = [...index.nested.keys(), ...index.dashed.keys()];
  // Case-variant twins / skipped link entries at sync-key paths make
  // the clone bytes ambiguous: refuse before writing (a write would
  // create a third spelling) and before mirror-delete could destroy
  // the indexed winner over the loser.
  const ambiguousCloneKeys = [
    ...index.collisions,
    ...index.unreadable,
  ].filter((key) => cloneKeyInSyncSet(key));
  if (ambiguousCloneKeys.length > 0) {
    throw new Error(
      `Push refused: the remote copy contains ambiguous files (${ambiguousCloneKeys.slice(0, 8).join(", ")}${ambiguousCloneKeys.length > 8 ? ", …" : ""}) — duplicate case-variant spellings or link entries at sync paths. Remove the extra case-variant spelling or link inside the clone at those paths, then push again. (Reset to remote only helps when the remote copy itself is clean.)`
    );
  }
  // Writes through a skipped clone ancestor (junctioned subtree or
  // scope dir) would land OUTSIDE the clone: refuse when any
  // enumerated key — or any manifest-attested key — sits under one.
  const underSkippedClonePrefix = (key: string): boolean =>
    index.skippedPrefixes.some(
      (p) => key === p || key.startsWith(`${p}/`)
    );
  const writesThroughLink = entries
    .map((e) => canonicalizeSyncKeyCase(e.relativeSyncKey))
    .filter((key) => underSkippedClonePrefix(key));
  const attestedUnderLink = previousManifest
    ? Object.keys(previousManifest.files)
        .map((k) => canonicalizeSyncKeyCase(k))
        .filter((key) => underSkippedClonePrefix(key))
    : [];
  if (writesThroughLink.length > 0 || attestedUnderLink.length > 0) {
    const shown = [...writesThroughLink, ...attestedUnderLink].slice(0, 8);
    throw new Error(
      `Push refused: the clone contains a link/junction in place of a synced folder, so writes would escape the clone (${shown.join(", ")}${shown.length > 8 ? ", …" : ""}). Remove the link inside the clone, then push again.`
    );
  }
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
    // Path comparison folds case on case-insensitive platforms: the
    // mapped path canonicalizes structural segments while enumeration
    // preserves on-disk casing, so exact strings miss there.
    const foldPath = (p: string): string =>
      platformFoldsCase() ? p.toLowerCase() : p;
    const oversizedSet = new Set(oversizedPaths.map(foldPath));
    const blockedKey = cloneKeysAll.find((key) =>
      syncKeyToAbsolutePaths(key, roots).some((localAbs) =>
        oversizedSet.has(foldPath(localAbs))
      )
    );
    if (blockedKey) {
      throw new Error(
        `Push refused: ${blockedKey} exceeds the sync size limit locally while the remote copy exists. Shrink or remove the local file (or delete the remote copy deliberately), then push again.`
      );
    }
    getLogger().appendLine(
      `[${new Date().toISOString()}] Push skipped ${oversizedPaths.length} oversized local file(s) with no remote copy: ${oversizedPaths.join(", ")}`
    );
  }
  // Shadow-copy guard: while the agent store is the canonical skills
  // source, `~/.cursor/skills` may still hold divergent leftovers. Block
  // only keys the store does NOT also hold: mirror-deletion below would
  // publish their loss from the remote. Keys with a store counterpart
  // are published from the store like any other entry, so a divergent
  // shadow copy alone must not refuse every Push forever (it would
  // already refuse correctly on the first Push after they land in the
  // clone — the steady state must converge, not deadlock).
  const shadowedSkillKeys = enumeration.shadowedSkillKeys ?? [];
  if (shadowedSkillKeys.length > 0) {
    const cloneKeySet = new Set(cloneKeysAll);
    // Case-folding enumeration preserves on-disk case: a shadow key
    // differing only by case from the clone key is the same logical
    // file and must still block the mirror-delete.
    const fold = (key: string): string =>
      platformFoldsCase() ? key.toLowerCase() : key;
    const cloneFolded = new Set(cloneKeysAll.map(fold));
    // Structural fold on every platform: canonicalization lowercases
    // the `skills` segment unconditionally, so a clone key spelled
    // `SKILLS/...` is the same logical file as the shadow's `skills/...`
    // even off win32.
    const cloneStructural = new Set(cloneKeysAll.map(canonicalSkillSegmentKey));
    const blockedShadow = shadowedSkillKeys.filter(
      (key) =>
        cloneKeySet.has(key) ||
        cloneFolded.has(fold(key)) ||
        cloneStructural.has(canonicalSkillSegmentKey(key))
    );
    const { missingStoreCounterpart } = partitionShadowBlockedKeys(
      blockedShadow,
      entries.map((entry) => entry.relativeSyncKey)
    );
    if (missingStoreCounterpart.length > 0) {
      throw new Error(
        `${t("pushShadowRefused", {
          n: missingStoreCounterpart.length,
          examples: `${missingStoreCounterpart.slice(0, 8).join(", ")}${missingStoreCounterpart.length > 8 ? ", …" : ""}`,
        })} ${t("pushShadowResolveHint")}`
      );
    }
    getLogger().appendLine(
      `[${new Date().toISOString()}] Push ignoring ${shadowedSkillKeys.length} divergent shadow skill file(s) in ~/.cursor/skills (agent-store copies publish instead; no remote-held key lacks a store counterpart)`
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
    const dest = cloneAbsForSyncKey(options.clonePath, options.basePath, entry.relativeSyncKey);
    let cloneBuf: Buffer | undefined;
    try {
      cloneBuf = await fs.readFile(dest);
    } catch {
      cloneBuf = undefined;
    }
    const stripped = transformForSyncRepository(buf, entry.relativeSyncKey, {
      roots,
      cloneBuf,
    });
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
        const stripped = transformForSyncRepository(buf, key, { roots });
        manifestFiles[key] = {
          ...entry,
          checksum: computeChecksum(buf),
          sizeBytes: buf.length,
        };
        checksums[key] = computeChecksum(stripped);
        keepRel.add(key);
      } catch (err) {
        // The clone bytes are still on disk (abs resolved above):
        // keep the previous attestation verbatim instead of dropping
        // the entry — a dropped entry bricks the next pull on the
        // missing-entry guard, while the verbatim entry fails closed
        // per-read if the bytes really are torn.
        manifestFiles[key] = { ...entry };
        getLogger().appendLine(
          `[${new Date().toISOString()}] Toggle-off manifest entry carried forward verbatim after a failed refresh for ${key}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }
  // Held-keys guard: toggle-off-preserved keys attested by the previous
  // manifest stay held even when the carry-forward read above failed
  // (torn/corrupt clone bytes). Mirror-delete must not destroy the only
  // copy of a preserved file merely because its entry could not refresh.
  if (previousManifest) {
    for (const key of Object.keys(previousManifest.files)) {
      const canonical = canonicalizeSyncKeyCase(key);
      if (isToggleOffPreservedSyncKey(canonical)) {
        keepRel.add(canonical);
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
    if (intentionalSkillRemovals.has(prefix)) {
      continue;
    }
    // A folder vacant in the canonical local copy (after the refill
    // above, only when the refill could not land) must not
    // mirror-delete clone keys. Same for a partial refill residue:
    // local files byte-identical to a strict subset of the clone.
    for (const skillDir of skillFolderAbsolutePaths(prefix, roots)) {
      if (!isSafeSkillFolderPath(skillDir, roots)) {
        continue;
      }
      if (
        (await isVacantSkillDirectory(skillDir)) ||
        (await skillDirIsCloneSubset(skillDir, prefix, index))
      ) {
        vacantPrefixes.push(prefix);
        break;
      }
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
