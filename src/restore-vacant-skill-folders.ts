import * as fs from "node:fs/promises";
import * as path from "node:path";
import { writeAtomicFile } from "./atomic-file-write.js";
import { getLogger } from "./diagnostics.js";
import { activeHostScopeRoots } from "./host-profile.js";
import { platformFoldsCase } from "./sync-prefixes.js";
import { findContainingRoot, pathCrossesLink } from "./path-link-guard.js";
import { isExcludedSyncKey, resolveSyncRoots, type SyncRoots } from "./paths.js";
import { syncKeyToAbsolutePath } from "./sync-local-deletes.js";
import {
  indexCloneSyncFiles,
  readCloneBuffer,
  readCloneManifest,
  resolveCloneAbs,
} from "./sync-copy.js";
import {
  intentionallyRemovedSkillPrefixes,
  isSafeSkillFolderPath,
  isVacantSkillDirectory,
  keyUnderSkillPrefix,
  skillFolderAbsolutePaths,
  skillFolderPrefix,
} from "./sync-skill-folders.js";
import { ensureParentDirectory } from "./rollback.js";

async function cleanupStaleRestoreTemps(dir: string): Promise<void> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory()) {
      await cleanupStaleRestoreTemps(full);
      continue;
    }
    const tmpMatch = entry.name.match(/\.restore-tmp-(\d+)-(\d+)(\.tmp)?$/);
    if (entry.isFile() && tmpMatch) {
      // Age guard: a concurrent extension host (another window, or a second
      // IDE sharing ~/.agents) may be between writeAtomicFile and fs.link
      // right now; only reap temps nobody is actively writing. Age comes
      // from the creation timestamp embedded in the temp name (immune to
      // mtime skew/touch), falling back to mtime for foreign formats.
      // Own-pid temps are reaped too once aged out: the write->link window
      // is milliseconds, so a >60s own-pid temp is a leak from an operation
      // whose finally-cleanup already failed (locked file) — skipping it
      // forever would leak it for the whole session.
      let ageMs: number;
      const nameTs = Number(tmpMatch[2]);
      if (Number.isFinite(nameTs) && nameTs > 0) {
        ageMs = Date.now() - nameTs;
      } else {
        try {
          const st = await fs.stat(full);
          ageMs = Date.now() - st.mtimeMs;
        } catch {
          continue;
        }
      }
      if (ageMs < 60_000) {
        continue;
      }
      await fs.unlink(full).catch(() => undefined);
    }
  }
}
import { cloneKeyInSyncSet } from "./clone-sync-files.js";
import { getSyncFileJournal, throwIfAborted } from "./sync-abort.js";

/**
 * Copy clone skill files back into a local skill directory that exists but
 * has no files. A missing directory stays missing (the user removed the skill).
 * An empty shell must not be pushed as a deletion of the clone copy.
 */
export async function restoreVacantSkillFoldersFromClone(options: {
  clonePath: string;
  basePath: string;
  roots?: SyncRoots;
  /**
   * When provided, absolute paths of files created by this restore are
   * pushed here so the caller can journal them: cancelling the operation
   * that triggered the restore must undo the refill, not leave local
   * files written before a later confirmation was given.
   */
  createdPaths?: string[];
  /** Sync-state checksums before this run; enables offline-deletion detection. */
  previousLocalChecksums?: Record<string, string>;
  pendingDeletions?: readonly string[];
}): Promise<string[]> {
  const roots = options.roots ?? resolveSyncRoots();
  const index = await indexCloneSyncFiles(options.clonePath, options.basePath);
  const manifest = await readCloneManifest(options.clonePath, options.basePath);
  const byPrefix = new Map<string, string[]>();
  for (const key of new Set([...index.nested.keys(), ...index.dashed.keys()])) {
    // Refill only what the sync set would publish/pull today: pre-denylist
    // sensitive files or skill artifacts in the clone must not come back.
    if (!cloneKeyInSyncSet(key)) {
      continue;
    }
    const prefix = skillFolderPrefix(key);
    if (!prefix) {
      continue;
    }
    const keys = byPrefix.get(prefix) ?? [];
    keys.push(key);
    byPrefix.set(prefix, keys);
  }

  const skipRefillPrefixes = await intentionallyRemovedSkillPrefixes({
    cloneSkillPrefixes: byPrefix.keys(),
    roots,
    previousLocalChecksums: options.previousLocalChecksums,
    pendingDeletions: options.pendingDeletions,
  });

  const scopeRoots = [
    roots.cursorUser,
    roots.dotCursor,
    ...(roots.agentStoreFiles ? [roots.agentStoreFiles] : []),
    ...activeHostScopeRoots(),
  ];

  const restored: string[] = [];
  for (const [prefix, keys] of byPrefix) {
    if (skipRefillPrefixes.has(prefix)) {
      continue;
    }
   for (const skillDir of skillFolderAbsolutePaths(prefix, roots)) {
    if (!isSafeSkillFolderPath(skillDir, roots)) {
      continue;
    }
    const containing = findContainingRoot(skillDir, scopeRoots) ?? path.dirname(skillDir);
    if (await pathCrossesLink(skillDir, containing)) {
      continue;
    }
    if (!(await isVacantSkillDirectory(skillDir))) {
      continue;
    }
    await cleanupStaleRestoreTemps(skillDir);
    const folderCreated: string[] = [];
    const restoredStart = restored.length;
    const journalCreate = (localAbs: string): void => {
      if (options.createdPaths && !options.createdPaths.includes(localAbs)) {
        options.createdPaths.push(localAbs);
      }
      const journal = getSyncFileJournal();
      if (journal && !journal.createdPaths.includes(localAbs)) {
        journal.createdPaths.push(localAbs);
      }
    };
    const samePath = (a: string, b: string): boolean =>
      platformFoldsCase() ? a.toLowerCase() === b.toLowerCase() : a === b;
    const journalUncreate = (localAbs: string): void => {
      // Mutate in place (never reassign): callers may hold the same array
      // as both sink and journal list, and identity must be preserved.
      const removeFrom = (arr: string[]): void => {
        for (let i = arr.length - 1; i >= 0; i--) {
          if (samePath(arr[i]!, localAbs)) {
            arr.splice(i, 1);
          }
        }
      };
      if (options.createdPaths) {
        removeFrom(options.createdPaths);
      }
      const journal = getSyncFileJournal();
      if (journal) {
        removeFrom(journal.createdPaths);
      }
    };
    /**
     * Undo this folder's refill writes back to the vacant state. A path is
     * un-journaled only after its unlink actually succeeded (or it is
     * already gone): a failed unlink keeps journal/sink ownership so the
     * caller's rollback can retry instead of stranding a partial folder.
     */
    const rollbackFolderFiles = async (): Promise<void> => {
      const failedPaths: string[] = [];
      for (const createdPath of [...folderCreated]) {
        try {
          await fs.unlink(createdPath);
          journalUncreate(createdPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
            journalUncreate(createdPath);
          } else {
            failedPaths.push(createdPath);
            getLogger().appendLine(
              `[${new Date().toISOString()}] Vacant refill rollback unlink failed for ${createdPath}: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
      }
      if (failedPaths.length > 0) {
        // A partially rolled-back folder is no longer vacant: returning
        // normally would let the next push enumerate the partial refill
        // and mirror-delete the unrefilled clone files. Fail the whole
        // restore instead — files still journal-owned stay owned for
        // the caller's rollback, but sync must not proceed past here.
        throw new Error(
          `Vacant skill refill rollback incomplete for ${prefix}: could not remove ${failedPaths.join(", ")}. Sync aborted so the partial folder is never published.`
        );
      }
      restored.length = restoredStart;
    };
    // With an active sync journal, created files stay journal-owned for
    // the caller's rollback; without one (activation-time refill) this
    // restore must undo its own partial writes before propagating.
    const rollbackIfUnjournaled = async (): Promise<void> => {
      if (!getSyncFileJournal()) {
        await rollbackFolderFiles();
      }
    };
    for (const key of keys.sort()) {
      try {
        throwIfAborted();
      } catch (err) {
        await rollbackIfUnjournaled();
        throw err;
      }
      if (!keyUnderSkillPrefix(key, prefix)) {
        continue;
      }
      const cloneAbs = resolveCloneAbs(index, key);
      // Destination inside the skill dir being refilled: the loop runs
      // over skillFolderAbsolutePaths, which yields the single canonical
      // skills directory (agent store while canonical, else ~/.cursor).
      const localAbs = path.join(
        skillDir,
        ...key.slice(prefix.length + 1).split("/")
      );
      if (!cloneAbs) {
        continue;
      }
      // Never write through a junctioned subfolder inside the skill dir.
      // If earlier files of this folder already landed, roll them back:
      // a partial refill is no longer vacant and the next push would
      // mirror-delete the unrefilled clone files.
      if (await pathCrossesLink(localAbs, containing)) {
        if (folderCreated.length > 0) {
          await rollbackFolderFiles();
          break;
        }
        continue;
      }
      let content: Buffer;
      try {
        content = await readCloneBuffer(cloneAbs, key, manifest);
      } catch (err) {
        getLogger().appendLine(
          `[${new Date().toISOString()}] Vacant refill aborted for ${prefix} at ${key}: ${err instanceof Error ? err.message : String(err)}`
        );
        // Abort this folder's refill and roll its writes back to the vacant
        // state: a partial refill is no longer vacant, and the next push
        // would mirror-delete the unrefilled clone files instead of
        // retrying the refill.
        await rollbackFolderFiles();
        break;
      }
      // Exclusive create: never overwrite a file that appeared after the
      // vacant check. Write via a unique temp + hard link; EEXIST means skip.
      const tmp = `${localAbs}.restore-tmp-${process.pid}-${Date.now()}`;
      let cleanupFailure: unknown;
      try {
        await writeAtomicFile(tmp, content, ensureParentDirectory);
        let created = false;
        try {
          await fs.link(tmp, localAbs);
          created = true;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === "EEXIST") {
            created = false;
          } else if (code === "ENOENT") {
            // Temp vanished between write and link (reaped by a concurrent
            // host despite the age guard, AV sweep): recreate once and
            // retry the exclusive link instead of failing the folder.
            await writeAtomicFile(tmp, content, ensureParentDirectory);
            await fs.link(tmp, localAbs);
            created = true;
          } else if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EBUSY") {
            // Filesystem without hardlink support: exclusive-create write.
            // Journal BEFORE the wx write so a mid-write failure's partial
            // file is owned by rollback instead of stranded unjournaled.
            // Remember whether THIS call added the journal entry: an EEXIST
            // below must only un-create ownership this call added, never a
            // prior legitimate creation's.
            const sinkHadBefore =
              options.createdPaths?.some((p) => samePath(p, localAbs)) ?? false;
            const journalHadBefore =
              getSyncFileJournal()?.createdPaths.some((p) =>
                samePath(p, localAbs)
              ) ?? false;
            journalCreate(localAbs);
            try {
              await fs.writeFile(localAbs, content, { flag: "wx" });
              created = true;
            } catch (fallbackErr) {
              if ((fallbackErr as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
                if (!sinkHadBefore && !journalHadBefore) {
                  journalUncreate(localAbs);
                }
              } else {
                // wx created the destination before failing mid-write:
                // remove the truncation we own so it is never published.
                // Branch on the outcome: unlink success/ENOENT releases
                // journal ownership (a later rollback must not delete a
                // file the user creates at this path meanwhile); a failed
                // unlink keeps ownership so rollback can retry.
                try {
                  await fs.unlink(localAbs);
                  journalUncreate(localAbs);
                } catch (unlinkErr) {
                  if ((unlinkErr as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
                    journalUncreate(localAbs);
                  } else {
                    getLogger().appendLine(
                      `[${new Date().toISOString()}] Vacant refill partial-file unlink failed for ${localAbs} (journal retains ownership): ${unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)}`
                    );
                  }
                }
                throw fallbackErr;
              }
            }
          } else {
            throw err;
          }
        }
        if (created) {
          // Journal as we write: a later failure/cancel (including a temp
          // cleanup failure below) must be able to undo this file.
          journalCreate(localAbs);
          folderCreated.push(localAbs);
          restored.push(key);
        }
      } catch (err) {
        // Any other write failure after earlier files landed in this
        // folder: roll the folder back to vacant before propagating when
        // no journal owns the writes (activation path); with a journal,
        // leave them owned for the caller's rollback.
        await rollbackIfUnjournaled();
        throw err;
      } finally {
        for (const stale of [tmp, `${tmp}.tmp`]) {
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await fs.unlink(stale);
              break;
            } catch (err) {
              if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
                break;
              }
              if (attempt === 2) {
                cleanupFailure ??= err;
                getLogger().appendLine(
                  `[${new Date().toISOString()}] Vacant refill temp cleanup failed for ${stale}: ${err instanceof Error ? err.message : String(err)}`
                );
              } else {
                await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
              }
            }
          }
        }
      }
      if (cleanupFailure && getSyncFileJournal()) {
        // With an active journal the caller can roll back the created
        // files. Without one (activation-time refill) keep the journaled
        // content and let the logged temp leftover ride along: temps are
        // enumeration-excluded, and aborting here would strand a partial
        // non-vacant folder for the next push mirror-delete.
        await rollbackIfUnjournaled();
        throw cleanupFailure instanceof Error
          ? cleanupFailure
          : new Error(String(cleanupFailure));
      }
    }
   }
  }

  const dedupedRestored = [...new Set(restored)];
  restored.length = 0;
  restored.push(...dedupedRestored);
  if (restored.length > 0) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Restored ${restored.length} file(s) into empty skill folders from the clone`
    );
  }
  return restored.sort();
}

/**
 * Sync keys {@link restoreVacantSkillFoldersFromClone} would copy into empty
 * local skill directories. Reads the clone and does not write.
 */
export async function listVacantSkillRestoreKeys(options: {
  clonePath: string;
  basePath: string;
  roots?: SyncRoots;
  previousLocalChecksums?: Record<string, string>;
  pendingDeletions?: readonly string[];
}): Promise<string[]> {
  const roots = options.roots ?? resolveSyncRoots();
  let index: Awaited<ReturnType<typeof indexCloneSyncFiles>>;
  try {
    index = await indexCloneSyncFiles(options.clonePath, options.basePath);
  } catch {
    return [];
  }
  let manifest: Awaited<ReturnType<typeof readCloneManifest>>;
  try {
    manifest = await readCloneManifest(options.clonePath, options.basePath);
  } catch {
    return [];
  }
  const byPrefix = new Map<string, string[]>();
  for (const key of new Set([...index.nested.keys(), ...index.dashed.keys()])) {
    if (!cloneKeyInSyncSet(key)) {
      continue;
    }
    const prefix = skillFolderPrefix(key);
    if (!prefix) {
      continue;
    }
    const keys = byPrefix.get(prefix) ?? [];
    keys.push(key);
    byPrefix.set(prefix, keys);
  }
  const skipRefillPrefixes = await intentionallyRemovedSkillPrefixes({
    cloneSkillPrefixes: byPrefix.keys(),
    roots,
    previousLocalChecksums: options.previousLocalChecksums,
    pendingDeletions: options.pendingDeletions,
  });
  const scopeRoots = [
    roots.cursorUser,
    roots.dotCursor,
    ...(roots.agentStoreFiles ? [roots.agentStoreFiles] : []),
    ...activeHostScopeRoots(),
  ];
  const restored: string[] = [];
  for (const [prefix, keys] of byPrefix) {
    if (skipRefillPrefixes.has(prefix)) {
      continue;
    }
   for (const skillDir of skillFolderAbsolutePaths(prefix, roots)) {
    if (!isSafeSkillFolderPath(skillDir, roots)) {
      continue;
    }
    const containing = findContainingRoot(skillDir, scopeRoots) ?? path.dirname(skillDir);
    if (await pathCrossesLink(skillDir, containing)) {
      continue;
    }
    if (!(await isVacantSkillDirectory(skillDir))) {
      continue;
    }
    const folderKeys: string[] = [];
    let aborted = false;
    for (const key of keys.sort()) {
      if (!keyUnderSkillPrefix(key, prefix)) {
        continue;
      }
      const cloneAbs = resolveCloneAbs(index, key);
      const localAbs = syncKeyToAbsolutePath(key, roots);
      if (!cloneAbs || !localAbs) {
        continue;
      }
      if (await pathCrossesLink(localAbs, containing)) {
        continue;
      }
      try {
        await readCloneBuffer(cloneAbs, key, manifest);
      } catch {
        aborted = true;
        break;
      }
      // The refill copies verbatim, but the following enumeration drops
      // excluded keys (artifact segments, denylist, MCP gating, user globs):
      // counting them would overstate what the next push writes.
      if (!isExcludedSyncKey(key)) {
        folderKeys.push(key);
      }
    }
    if (!aborted) {
      restored.push(...folderKeys);
    }
   }
  }
  return [...new Set(restored)].sort();
}
