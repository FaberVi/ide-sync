import * as fs from "node:fs/promises";
import * as path from "node:path";
import type * as vscode from "vscode";
import { resolveSyncRoots } from "./paths.js";
import {
  enumerateActiveHostWithCompleteness,
  activeHostKind,
  activeHostScopeRoots,
} from "./host-profile.js";
import { UNSUPPORTED_IDE_MESSAGE } from "./product-display.js";
import { syncKeyToAbsolutePath, planLocalDeletes, applyLocalDeletes } from "./sync-local-deletes.js";
import {
  isSafeSkillFolderPath,
  keyUnderSkillPrefix,
  keysCoveredBySkillFolders,
  planSkillFolderWipes,
  skillFolderAbsolutePath,
  skillFolderPrefix,
} from "./sync-skill-folders.js";
import {
  backupSkillDirectories,
  createBackup,
  createBackupDirectory,
  pruneOldBackups,
  type BackupEntry,
  type DirectoryRestore,
} from "./rollback.js";
import type { SyncFileEntry } from "./types.js";
import { getSyncFileJournal, throwIfAborted } from "./sync-abort.js";
import {
  excludeJsonKeysForSyncKey,
  restoreExcludedJsonKeys,
  stripExcludedJsonKeys,
} from "./json-key-filter.js";
import { computeChecksum } from "./packaging.js";
import { getLogger } from "./diagnostics.js";
import { removePathResolvingLocks } from "./path-lock-recovery.js";
import { findContainingRoot, pathCrossesLink } from "./path-link-guard.js";
import {
  clearDirectoryChildren,
  tryRemoveEmptyDirectory,
} from "./remove-path-with-retry.js";
import {
  cloneKeyInSyncSet,
  hashCloneSyncFilesDetailed,
  hashCursorSyncFilesWithFailures,
  indexCloneSyncFiles,
  listFilesRelativePosix,
  readCloneBuffer,
  readCloneManifest,
  resolveCloneAbs,
  writeAtomic,
} from "./clone-sync-files.js";

export type PullReplacePlan = {
  filesToWrite: Array<{
    syncKey: string;
    absolutePath: string;
    content: Buffer;
  }>;
  keysToDelete: string[];
  skillReplace: string[];
  skillDeleteLocalOnly: string[];
  remoteChecksums: Record<string, string>;
  /** Local enumeration captured at plan time (gated); doPull reuses it. */
  localEntries?: SyncFileEntry[];
  /** Local hashes captured at plan time; doPull reuses them. */
  localHashes?: Record<string, string>;
  /**
   * False when the local enumeration or hashing was incomplete: absence
   * of a key then proves nothing, so intentional-deletion detection must
   * not infer deletions from it.
   */
  localEnumerationComplete?: boolean;
  /**
   * Scope prefixes whose local root was absent at plan time. Their files
   * count as "not enumerated", never as intentional deletions.
   */
  localAbsentPrefixes?: string[];
  /**
   * Remote keys that could not be planned (unresolvable clone/local path or
   * unreadable clone buffer). Their checksums must never advance into the
   * saved base state, or the file reads as synced when it was never written.
   */
  skippedKeys?: string[];
};

export type PullCloneToCursorOptions = {
  preserveLocalOnly?: boolean;
  previousRemoteChecksums?: Record<string, string>;
};

export async function planCloneToCursor(
  clonePath: string,
  basePath: string,
  options: PullCloneToCursorOptions = {}
): Promise<PullReplacePlan> {
  const roots = resolveSyncRoots();
  const enumeration = await enumerateActiveHostWithCompleteness();
  if (enumeration.incompleteDirs.length > 0) {
    // Pull does not refuse on incomplete enumeration: apply guards every
    // write/wipe per item (link checks, safe-folder checks), and refusing
    // would block pulls for common dotfiles setups (linked snippets/skills).
    // Push keeps the hard gate because mirror-deletion is destructive.
    getLogger().appendLine(
      `[${new Date().toISOString()}] Pull enumeration incomplete (${enumeration.incompleteDirs.length} path(s) skipped): ${enumeration.incompleteDirs.join(", ")}`
    );
  }
  const localEntries = enumeration.entries;
  const localSyncKeys = localEntries.map((e) => e.relativeSyncKey);
  const index = await indexCloneSyncFiles(clonePath, basePath);
  const manifest = await readCloneManifest(clonePath, basePath);
  const detailed = await hashCloneSyncFilesDetailed(clonePath, basePath);
  if (detailed.unreadableKeys.length > 0 || detailed.missingEntryKeys.length > 0) {
    // A clone file that cannot be read/decoded/verified — or has no usable
    // manifest entry — must never feed mirror-delete planning as if the
    // remote copy were gone: its local counterpart would be deleted.
    const unverified = [...detailed.unreadableKeys, ...detailed.missingEntryKeys];
    throw new Error(
      `Pull refused: clone files could not be read or verified (${unverified.join(", ")}). Repair the clone (Reset to remote) or remove those files, then pull again.`
    );
  }
  const remoteChecksums = detailed.checksums;
  const preserveLocalOnly = options.preserveLocalOnly === true;
  const previousRemoteChecksums = options.previousRemoteChecksums ?? {};

  const remoteKeys = [...new Set([...index.nested.keys(), ...index.dashed.keys()])].filter(
    cloneKeyInSyncSet
  );
  if (manifest === undefined && remoteKeys.length > 0) {
    // No manifest.json: nothing attests the clone bytes (no encoding, no
    // checksum), so reads would be unverified raw content. Refuse rather
    // than write unattested files over local settings. A push from any
    // machine rewrites the folder with a manifest.
    throw new Error(
      "Pull refused: the clone has synced files but no manifest.json, so their contents cannot be verified. Push once from a synced machine (or Reset to remote) to create the manifest, then pull again."
    );
  }
  const folderPlan = preserveLocalOnly
    ? { replace: [] as string[], deleteLocalOnly: [] as string[] }
    : planSkillFolderWipes({
        remoteKeys,
        localKeys: localSyncKeys,
        keepLocalKeys: new Set(),
      });
  const wipePrefixes = [...folderPlan.replace, ...folderPlan.deleteLocalOnly];

  // Hash the exact entries enumerated above (no second enumeration window);
  // read failures are reported like other incompleteness.
  const { checksums: localHashes, failures: hashFailures } =
    await hashCursorSyncFilesWithFailures(localEntries);
  if (hashFailures.length > 0) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Pull local hashing incomplete (${hashFailures.length} file(s) unreadable): ${hashFailures.join(", ")}`
    );
  }
  const filesToWrite: PullReplacePlan["filesToWrite"] = [];
  const skippedKeys: string[] = [];
  for (const key of remoteKeys) {
    const abs = resolveCloneAbs(index, key);
    if (!abs) {
      skippedKeys.push(key);
      getLogger().appendLine(
        `[${new Date().toISOString()}] Skipping clone file with no resolvable clone path: ${key}`
      );
      continue;
    }
    const cursorAbs = syncKeyToAbsolutePath(key, roots);
    if (!cursorAbs) {
      skippedKeys.push(key);
      getLogger().appendLine(
        `[${new Date().toISOString()}] Skipping clone file with no local destination: ${key}`
      );
      continue;
    }
    let cloneBuf: Buffer;
    try {
      cloneBuf = await readCloneBuffer(abs, key, manifest);
    } catch (err) {
      skippedKeys.push(key);
      getLogger().appendLine(
        `[${new Date().toISOString()}] Skipping clone file with unreadable or entry-less manifest data: ${key}: ${err instanceof Error ? err.message : String(err)}`
      );
      continue;
    }
    const underReplace = folderPlan.replace.some((prefix) =>
      key === prefix || key.startsWith(`${prefix}/`)
    );
    if (!underReplace && localHashes[key] === remoteChecksums[key]) {
      continue;
    }
    let localBuf = Buffer.alloc(0);
    try {
      localBuf = await fs.readFile(cursorAbs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        // Unreadable local file (locked/permissions): merging clone content
        // over an empty buffer would drop machine-local excluded keys, and
        // planning deletes around it is unsafe. Skip without advancing.
        skippedKeys.push(key);
        getLogger().appendLine(
          `[${new Date().toISOString()}] Skipping clone file whose local copy could not be read: ${key}: ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }
      localBuf = Buffer.alloc(0);
    }
    const content = restoreExcludedJsonKeys(cloneBuf, localBuf, excludeJsonKeysForSyncKey(key));
    filesToWrite.push({ syncKey: key, absolutePath: cursorAbs, content });
  }

  const rawKeysToDelete = planLocalDeletes({
    mode: preserveLocalOnly ? "remoteRemoved" : "mirror",
    localSyncKeys,
    remoteChecksums,
    previousRemoteChecksums: preserveLocalOnly ? previousRemoteChecksums : {},
    keepLocalKeys: new Set(),
  });
  // Skill-folder wipes clear whole directories: under an incomplete
  // enumeration (or unreadable local files), unlisted local files inside
  // a skill folder would be destroyed without ever appearing in the
  // confirmation counts. Defer wipes (individual planned writes still
  // apply) until a complete pull — and per-file deletes under those
  // prefixes must NOT be suppressed as "covered by the wipe", or
  // remote-removed skill files would silently survive.
  const enumerationIncomplete =
    enumeration.incompleteDirs.length > 0 || hashFailures.length > 0;
  const effectiveWipePrefixes = enumerationIncomplete ? [] : wipePrefixes;
  if (enumerationIncomplete && wipePrefixes.length > 0) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Pull: deferring ${wipePrefixes.length} skill-folder wipe(s) because local enumeration was incomplete`
    );
  }
  const coveredDeletes = new Set(
    keysCoveredBySkillFolders(rawKeysToDelete, effectiveWipePrefixes)
  );
  const keysToDelete = rawKeysToDelete.filter((key) => !coveredDeletes.has(key));
  return {
    filesToWrite,
    keysToDelete,
    skillReplace: enumerationIncomplete ? [] : folderPlan.replace,
    skillDeleteLocalOnly: enumerationIncomplete ? [] : folderPlan.deleteLocalOnly,
    remoteChecksums,
    localEntries,
    localHashes,
    localEnumerationComplete:
      enumeration.incompleteDirs.length === 0 && hashFailures.length === 0,
    localAbsentPrefixes: enumeration.absentPrefixes ?? [],
    skippedKeys,
  };
}

/**
 * Checksums must never advance for keys the apply step skipped (linked skill
 * folders, undeleted keys): the saved base would claim the local disk matches
 * the remote when it does not. Dropped keys stay out of the base so the next
 * sync re-plans them (or surfaces a conflict instead of false equality).
 */
export function checksumsExcludingSkipped(
  checksums: Record<string, string>,
  options: {
    linkedSkillPrefixes: readonly string[];
    undeletedKeys: readonly string[];
    skippedKeys?: readonly string[];
  }
): Record<string, string> {
  const undeleted = new Set(options.undeletedKeys);
  const skipped = new Set(options.skippedKeys ?? []);
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(checksums)) {
    if (undeleted.has(key) || skipped.has(key)) {
      continue;
    }
    if (
      options.linkedSkillPrefixes.some((prefix) => keyUnderSkillPrefix(key, prefix))
    ) {
      continue;
    }
    next[key] = value;
  }
  return next;
}

export type ApplyCloneToCursorResult = {
  writtenKeys: string[];
  createdKeys: string[];
  updatedKeys: string[];
  removedKeys: string[];
  deletedKeys: string[];
  /** Keys whose local delete was skipped (linked path): keep previous checksum. */
  undeletedKeys: string[];
  checksums: Record<string, string>;
  backupEntries: BackupEntry[];
  createdPaths: string[];
  directoryRestores: DirectoryRestore[];
};

export async function applyCloneToCursor(
  context: vscode.ExtensionContext,
  plan: PullReplacePlan
): Promise<ApplyCloneToCursorResult> {
  throwIfAborted();
  if (activeHostKind() === "unsupported") {
    throw new Error(UNSUPPORTED_IDE_MESSAGE);
  }
  const roots = resolveSyncRoots();
  const toSkillDir = (prefix: string): string | undefined => {
    const abs = skillFolderAbsolutePath(prefix, roots);
    if (!abs || !isSafeSkillFolderPath(abs, roots)) {
      return undefined;
    }
    return abs;
  };
  const replaceAbs = plan.skillReplace
    .map(toSkillDir)
    .filter((p): p is string => typeof p === "string");
  const deleteAbs = plan.skillDeleteLocalOnly
    .map(toSkillDir)
    .filter((p): p is string => typeof p === "string");

  const skillScopeRoots = [roots.cursorUser, roots.dotCursor, ...activeHostScopeRoots()];
  const linkedSkillPrefixes = new Set<string>();
  const linkedSkillAbs = new Set<string>();
  for (const prefix of [...plan.skillReplace, ...plan.skillDeleteLocalOnly]) {
    const abs = toSkillDir(prefix);
    if (!abs) {
      continue;
    }
    const containing = findContainingRoot(abs, skillScopeRoots) ?? path.dirname(abs);
    if (await pathCrossesLink(abs, containing)) {
      linkedSkillPrefixes.add(prefix);
      linkedSkillAbs.add(abs);
      getLogger().appendLine(
        `[${new Date().toISOString()}] Skill folder skipped: the path crosses a symlink or junction: ${abs}`
      );
    }
  }

  const backupDir = createBackupDirectory(context);
  const writePaths = plan.filesToWrite.map((f) => f.absolutePath);
  const deletePaths = plan.keysToDelete
    .map((key) => syncKeyToAbsolutePath(key, roots))
    .filter((p): p is string => Boolean(p));
  const { entries: backupEntries } = await createBackup(
    context,
    [...writePaths, ...deletePaths],
    backupDir
  );
  const directoryRestores = await backupSkillDirectories(
    [...replaceAbs, ...deleteAbs],
    backupDir
  );
  const journal = getSyncFileJournal();
  if (journal) {
    journal.backupEntries.push(...backupEntries);
    journal.directoryRestores = [
      ...(journal.directoryRestores ?? []),
      ...directoryRestores,
    ];
  }

  const presentBefore = new Set<string>();
  for (const file of plan.filesToWrite) {
    try {
      await fs.access(file.absolutePath);
      presentBefore.add(file.syncKey);
    } catch {
      // The write creates this file.
    }
  }
  const removedBySkill = new Set<string>();
  for (const prefix of [...plan.skillReplace, ...plan.skillDeleteLocalOnly]) {
    const abs = toSkillDir(prefix);
    if (!abs || linkedSkillAbs.has(abs)) {
      continue;
    }
    let rels: string[];
    try {
      rels = await listFilesRelativePosix(abs);
    } catch (err) {
      getLogger().appendLine(
        `[${new Date().toISOString()}] Removed-by-skill accounting skipped for ${abs}: ${err instanceof Error ? err.message : String(err)}`
      );
      continue;
    }
    for (const rel of rels) {
      removedBySkill.add(`${prefix}/${rel}`);
    }
  }

  const createdPaths: string[] = [];
  const writtenKeys: string[] = [];
  const createdKeys: string[] = [];
  const updatedKeys: string[] = [];
  const checksums: Record<string, string> = { ...plan.remoteChecksums };

  const removeChild = (child: string): Promise<void> =>
    removePathResolvingLocks(child, { recursive: true });

  // Precompute per-file link skips BEFORE clearing any skill folder: a
  // planned write under a junctioned subfolder must spare the whole wipe
  // for its prefix, or the clear destroys content we then refuse to write.
  for (const file of plan.filesToWrite) {
    const containing = findContainingRoot(file.absolutePath, skillScopeRoots);
    if (!containing) {
      getLogger().appendLine(
        `[${new Date().toISOString()}] Pull write skipped: no containing sync root for ${file.absolutePath}`
      );
      const prefix = skillFolderPrefix(file.syncKey);
      if (prefix) {
        linkedSkillPrefixes.add(prefix);
        const abs = toSkillDir(prefix);
        if (abs) {
          linkedSkillAbs.add(abs);
        }
      }
      continue;
    }
    if (!(await pathCrossesLink(file.absolutePath, containing))) {
      continue;
    }
    getLogger().appendLine(
      `[${new Date().toISOString()}] Pull write skipped: path crosses a symlink or junction: ${file.absolutePath}`
    );
    const prefix = skillFolderPrefix(file.syncKey);
    if (prefix) {
      linkedSkillPrefixes.add(prefix);
      const abs = toSkillDir(prefix);
      if (abs) {
        linkedSkillAbs.add(abs);
      }
    }
  }

  for (const abs of replaceAbs) {
    throwIfAborted();
    if (linkedSkillAbs.has(abs)) {
      continue;
    }
    await clearDirectoryChildren(abs, removeChild);
  }

  for (const abs of deleteAbs) {
    throwIfAborted();
    if (linkedSkillAbs.has(abs)) {
      continue;
    }
    await clearDirectoryChildren(abs, removeChild);
    const outcome = await tryRemoveEmptyDirectory(abs);
    if (outcome === "kept") {
      getLogger().appendLine(
        `[${new Date().toISOString()}] Skill folder left in place after empty rmdir failed: ${abs}`
      );
    }
  }

  const skippedFiles: string[] = [];
  for (const file of plan.filesToWrite) {
    throwIfAborted();
    let underLinkedSkill = false;
    for (const prefix of linkedSkillPrefixes) {
      if (keyUnderSkillPrefix(file.syncKey, prefix)) {
        underLinkedSkill = true;
        break;
      }
    }
    if (underLinkedSkill) {
      skippedFiles.push(file.syncKey);
      continue;
    }
    // Per-file link guard for non-skill writes: a linked file (or linked
    // parent below the scope root) must never be written through.
    const containing = findContainingRoot(file.absolutePath, skillScopeRoots);
    if (!containing || (await pathCrossesLink(file.absolutePath, containing))) {
      skippedFiles.push(file.syncKey);
      getLogger().appendLine(
        `[${new Date().toISOString()}] Pull write skipped: path crosses a symlink or junction: ${file.absolutePath}`
      );
      continue;
    }
    // Last-moment drift check: the file may have been edited after the
    // post-confirmation revalidation (or that revalidation may not have
    // covered this key). Never overwrite content that is neither the
    // planned local version nor already the remote version.
    const plannedLocalHash = plan.localHashes?.[file.syncKey];
    let writeContent = file.content;
    {
      // Always re-read when the file is readable, even if the plan has
      // no hash for this key (hash failure at plan time): drift and
      // excluded-key edits are then still caught at write time.
      let currentBuf: Buffer | undefined;
      let currentHash: string | undefined;
      try {
        currentBuf = await fs.readFile(file.absolutePath);
        currentHash = computeChecksum(
          stripExcludedJsonKeys(currentBuf, excludeJsonKeysForSyncKey(file.syncKey))
        );
      } catch {
        currentBuf = undefined;
        currentHash = undefined;
      }
      if (
        currentHash !== undefined &&
        currentHash !== plannedLocalHash &&
        currentHash !== plan.remoteChecksums[file.syncKey]
      ) {
        skippedFiles.push(file.syncKey);
        getLogger().appendLine(
          `[${new Date().toISOString()}] Pull write skipped: file changed on disk after confirmation: ${file.syncKey}`
        );
        continue;
      }
      if (currentBuf) {
        // The stripped-hash comparison cannot see edits limited to
        // machine-local excluded keys: re-merge those from the CURRENT
        // local file instead of writing the plan-time restored values.
        writeContent = restoreExcludedJsonKeys(
          writeContent,
          currentBuf,
          excludeJsonKeysForSyncKey(file.syncKey)
        );
      }
    }
    let existed = true;
    try {
      await fs.access(file.absolutePath);
    } catch {
      existed = false;
    }
    await writeAtomic(file.absolutePath, writeContent);
    if (!existed) {
      createdPaths.push(file.absolutePath);
      journal?.createdPaths.push(file.absolutePath);
    }
    writtenKeys.push(file.syncKey);
    if (presentBefore.has(file.syncKey)) {
      updatedKeys.push(file.syncKey);
    } else {
      createdKeys.push(file.syncKey);
    }
  }

  const deleteResult = await applyLocalDeletes(context, plan.keysToDelete, roots, {
    backupEntries: [],
  });
  const deletedSet = new Set(deleteResult.deletedKeys);
  const writtenSet = new Set(writtenKeys);
  const undeletedKeys = [
    ...plan.keysToDelete.filter(
      (key) => !deletedSet.has(key) && !writtenSet.has(key)
    ),
    ...skippedFiles,
  ];
  const finalChecksums = checksumsExcludingSkipped(checksums, {
    linkedSkillPrefixes: [...linkedSkillPrefixes],
    undeletedKeys,
    skippedKeys: plan.skippedKeys ?? [],
  });
  const skippedChecksumCount =
    Object.keys(checksums).length - Object.keys(finalChecksums).length;
  if (skippedChecksumCount > 0 || undeletedKeys.length > 0) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Pull left ${skippedChecksumCount} checksum(s) unadvanced and ${undeletedKeys.length} delete(s) unapplied (linked paths); local state will re-plan them next sync`
    );
  }
  const written = new Set(writtenKeys);
  const removedKeys: string[] = [];
  for (const key of removedBySkill) {
    if (!written.has(key)) {
      removedKeys.push(key);
    }
  }
  for (const key of deleteResult.deletedKeys) {
    if (!written.has(key) && !removedBySkill.has(key)) {
      removedKeys.push(key);
    }
  }

  await pruneOldBackups(context);

  return {
    writtenKeys,
    createdKeys,
    updatedKeys,
    removedKeys,
    deletedKeys: deleteResult.deletedKeys,
    undeletedKeys,
    checksums: finalChecksums,
    backupEntries,
    createdPaths,
    directoryRestores,
  };
}

export function pullConfirmCounts(plan: PullReplacePlan): {
  n: number;
  m: number;
  k: number;
} {
  return {
    n: plan.filesToWrite.length,
    m: plan.keysToDelete.length,
    k: plan.skillReplace.length + plan.skillDeleteLocalOnly.length,
  };
}
