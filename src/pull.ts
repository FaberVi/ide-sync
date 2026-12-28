import * as vscode from "vscode";
import {
  getLogger,
  addSyncHistoryEntry,
  saveSyncState,
  loadSyncState,
  syncHistoryFromOperations,
} from "./diagnostics.js";
import { notifySyncQuiet, notifySyncActionRequired } from "./sync-notify.js";
import {
  missingToolsCount,
  notifyPullCompletionWithMissingTools,
  recordPullMissingTools,
} from "./missing-tools-recovery.js";
import { updateStatusBar, restoreStatusBarAfterCancel } from "./statusbar.js";
import { refreshSidebar } from "./sidebar/index.js";
import { sendEvent } from "./analytics.js";
import { createSidebarSyncProgress } from "./sync-progress-events.js";
import { assertNoLinkedSkillPaths } from "./sync-skill-folders.js";
import type { SyncProgressReport } from "./sync-progress-events.js";
import { formatElapsedPrecise } from "./elapsed.js";
import {
  beginSyncAbort,
  commitSyncFileJournal,
  endSyncAbort,
  getSyncFileJournal,
  finishCancelledOperation,
  isAbortError,
  isSyncAborted,
  markJournalStateWritten,
  rollbackSyncFileJournal,
  setSyncFileJournal,
  throwIfAborted,
} from "./sync-abort.js";
import { t } from "./sidebar/i18n.js";
import { migrateAndLogSkillArtifacts } from "./skill-artifacts-migrate.js";
import { ensureExtensionsJsonOnDisk, syncExtensionsFromRemoteFiles } from "./extensions.js";
import {
  applyCloneToCursor,
  checksumsExcludingSkipped,
  hashCursorSyncFiles,
  hashCursorSyncFilesWithFailures,
  planCloneToCursor,
  pullConfirmCounts,
  type PullReplacePlan,
} from "./sync-copy.js";
import {
  currentHeadSha,
  ensureSyncClone,
  ffMergeFromOrigin,
  persistPendingCloneReset,
  clearPendingCloneReset,
  relationToOrigin,
  resetCloneWorktree,
  resetHardToOrigin,
  rediscoverCloneLayout,
} from "./sync-clone.js";
import { buildRepoSyncState } from "./remote/destination.js";
import { blockOnRelation, failSync, prepareRepoSync, recordSyncFailure, resetScheduledFailureDedupe, type SyncOpTrigger } from "./sync-prepare.js";
import { isSyncLocked, leaveSyncLock } from "./sync-lock.js";
import { acquireSyncOperationLock } from "./sync-lock-acquire.js";
import { classifyPullConflicts, overlayPlanWithResolutions, applyKeepLocalChecksums, keepLocalKeysFromResolutions } from "./sync-conflicts.js";
import {
  checksumsWithoutDeletions,
  conflictsWithoutDeletions,
  omitIntentionalDeletions,
  resolveIntentionalDeletions,
  withoutDeletionKeys,
} from "./intentional-deletions.js";
import { openConflictPanel } from "./conflict-panel.js";
import {
  buildSyncConfirmModel,
  listLocalOnlyKeys,
  readIncomingCommitSummary,
  splitNewAndUpdateWriteKeys,
} from "./pull-confirm.js";
import { openSyncConfirmPanel } from "./sync-confirm-panel.js";
import {
  recordRemoteRelation,
  onSyncLockReleased,
  getRemoteAheadCache,
  syncStatusBarWithRemoteAheadCache,
} from "./remote-ahead.js";
import { enumerateActiveHostFiles, extensionListSyncKey, activeHostKind } from "./host-profile.js";
import { productNameForHostKind } from "./product-display.js";
import { blockReasonForClone } from "./manifest-host.js";

export type PullTrigger = SyncOpTrigger;

export type PullOptions = {
  trigger?: PullTrigger;
  /** Discard local clone commits and match origin, then copy into Cursor. */
  resetToRemote?: boolean;
  skipLock?: boolean;
  /** Deletion keys staged by Sync Now; merged into pendingDeletions on save. */
  extraPendingDeletions?: readonly string[];
};

export function isPullLocked(): boolean {
  return isSyncLocked();
}

export async function executePull(
  context: vscode.ExtensionContext,
  options?: PullOptions
): Promise<boolean> {
  const trigger = options?.trigger ?? "manual";
  const resetToRemote = options?.resetToRemote === true;

  const lockHold = await acquireSyncOperationLock(context, { skipLock: options?.skipLock });
  if (lockHold === "busy") {
    vscode.window.showWarningMessage("A sync operation is already in progress.");
    return false;
  }

  if (trigger === "manual") {
    const { confirmUnsyncedBulkProceed } = await import("./unsynced-bulk.js");
    if (!(await confirmUnsyncedBulkProceed("manual"))) {
      leaveSyncLock(lockHold);
      return false;
    }
  }

  updateStatusBar("syncing");
  beginSyncAbort();
  const progress = createSidebarSyncProgress("pull");
  const startedAt = Date.now();
  try {
    progress.report({
      message: resetToRemote ? "Starting reset to remote…" : "Starting pull…",
    });
    const success = await doPull(
      context,
      trigger,
      progress,
      resetToRemote,
      options?.extraPendingDeletions ?? []
    );
    if (!success && isSyncAborted()) {
      await finishCancelledOperation(context, "pull", trigger);
      await clearPendingCloneReset(context);
      progress.complete(false);
      restoreStatusBarAfterCancel();
      refreshSidebar();
      return false;
    }
    if (success) {
      commitSyncFileJournal();
      progress.complete(true);
      syncStatusBarWithRemoteAheadCache(new Date(), { includeSyncing: true });
    } else {
      await rollbackSyncFileJournal(context);
      await clearPendingCloneReset(context);
      progress.complete(false);
      const ahead = getRemoteAheadCache()?.relation;
      if (isSyncAborted()) {
        restoreStatusBarAfterCancel();
      } else if (ahead === "behind" || ahead === "diverged") {
        syncStatusBarWithRemoteAheadCache();
      } else {
        updateStatusBar("error", new Date());
      }
    }
    getLogger().appendLine(
      `[${new Date().toISOString()}] Pull finished in ${formatElapsedPrecise(Date.now() - startedAt)} (${success ? "ok" : "failed"}).`
    );
    refreshSidebar();
    return success;
  } catch (err) {
    progress.complete(false);
    const errMessage = err instanceof Error ? err.message : String(err);
    getLogger().appendLine(
      `[${new Date().toISOString()}] Pull finished in ${formatElapsedPrecise(Date.now() - startedAt)} (failed): ${errMessage}`
    );
    if (isAbortError(err) || isSyncAborted()) {
      await finishCancelledOperation(context, "pull", trigger);
      await clearPendingCloneReset(context);
      restoreStatusBarAfterCancel();
      refreshSidebar();
      return false;
    }
    await rollbackSyncFileJournal(context);
    await clearPendingCloneReset(context);
    updateStatusBar("error", new Date());
    refreshSidebar();
    // Shared failure recording: history + telemetry always, toast only
    // for non-scheduled triggers (see recordSyncFailure). Previously
    // this catch toasted unconditionally, scheduled pulls included.
    await recordSyncFailure(context, "pull", trigger, errMessage);
    return false;
  } finally {
    leaveSyncLock(lockHold);
    endSyncAbort();
    void onSyncLockReleased(context);
  }
}

export async function executeResetToRemote(
  context: vscode.ExtensionContext
): Promise<boolean> {
  return executePull(context, { trigger: "manual", resetToRemote: true });
}

/**
 * Post-save cosmetics after the journal is disarmed: a failure here must
 * be logged, never thrown into the rollback path of a completed pull.
 */
async function clearPendingResetAfterSuccess(
  context: vscode.ExtensionContext
): Promise<void> {
  try {
    await clearPendingCloneReset(context);
  } catch (err) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Pull succeeded but pending-reset cleanup failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

function recordRemoteRelationSafely(): void {
  try {
    recordRemoteRelation({ relation: "equal" });
  } catch (err) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Pull succeeded but remote-relation record failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

async function doPull(
  context: vscode.ExtensionContext,
  trigger: PullTrigger,
  progress: vscode.Progress<SyncProgressReport> & { percent?: number },
  resetToRemote: boolean,
  extraPendingDeletions: readonly string[] = []
): Promise<boolean> {
  const logger = getLogger();
  logger.appendLine(
    `[${new Date().toISOString()}] Pull started (trigger=${trigger}, reset=${resetToRemote})`
  );

  await assertNoLinkedSkillPaths();

  // Sync Now already ran the migration interactively; a bare Pull (or Reset
  // to Remote) checks it here. Mirroring from the wrong branch must never
  // start while this host still resolves to the legacy saved branch on an
  // already-migrated repository. Reset to Remote is already a "take remote"
  // action: adopt a missing host branch on its own (main is already gone)
  // instead of blocking a virgin machine on the same modal Push uses. Moving
  // and deleting main still waits for an interactive Push / Sync Now.
  const runMigration = async (): Promise<boolean> => {
    const { migrateMainBranchIfNeeded } = await import("./migrate-host-branch.js");
    const migration = await migrateMainBranchIfNeeded(context, {
      // Pull and Reset only need the non-destructive adopt path on a
      // machine whose saved branch is still main. Moving and deleting
      // main stays on interactive Push / Sync Now.
      interactive: false,
    });
    if (migration.status === "cancelled") {
      return false;
    }
    if (migration.status === "failed") {
      await failSync(
        context,
        "pull",
        trigger,
        migration.message ?? "Branch migration failed.",
        "UNKNOWN"
      );
      return false;
    }
    return true;
  };

  // Reset to remote must not inspect a dirty leftover clone: wipe and
  // reclone first, then adopt the host branch on the fresh clone.
  if (trigger !== "syncNow" && !resetToRemote) {
    if (!(await runMigration())) {
      return false;
    }
  }

  const prepared = await prepareRepoSync(context, "pull", trigger, progress, {
    freshClone: resetToRemote,
  });
  if (!prepared) {
    return false;
  }
  if (trigger !== "syncNow" && resetToRemote) {
    if (!(await runMigration())) {
      return false;
    }
    try {
      prepared.clone = await ensureSyncClone(context, prepared.token);
      prepared.relation = prepared.clone.empty
        ? "empty"
        : await relationToOrigin(
            prepared.clone.clonePath,
            prepared.clone.identity.branch
          );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return failSync(
        context,
        "pull",
        trigger,
        `Could not update local git clone: ${message}`,
        /401|403|auth/i.test(message)
          ? "AUTH_FAILED"
          : /ENOENT|EPERM|EBUSY|EACCES|ENOSPC|ENOTDIR|EISDIR/i.test(message)
            ? "FILE_SYSTEM_ERROR"
            : "NETWORK_ERROR"
      );
    }
  }
  const hostBlock = await blockReasonForClone(
    prepared.clone.clonePath,
    prepared.clone.identity.basePath
  );
  if (hostBlock) {
    return failSync(context, "pull", trigger, hostBlock, "not_configured");
  }

  if (!resetToRemote) {
    const blocked = blockOnRelation(prepared.relation, "pull");
    if (blocked) {
      return failSync(context, "pull", trigger, blocked, "CONFLICT");
    }
  }

  const { clone, token } = prepared;
  if (clone.empty && !resetToRemote) {
    return failSync(
      context,
      "pull",
      trigger,
      "Remote repository has no commits yet. Push first.",
      "not_configured"
    );
  }

  const preSha = (await currentHeadSha(clone.clonePath)) ?? "HEAD";
  await resetCloneWorktree(clone.clonePath, token);
  clone.identity = await rediscoverCloneLayout(clone.clonePath, clone.identity, token);
  const priorJournal = getSyncFileJournal();
  setSyncFileJournal({
    backupEntries: priorJournal?.backupEntries ?? [],
    createdPaths: priorJournal?.createdPaths ?? [],
    previousSyncState: priorJournal?.previousSyncState ?? (await loadSyncState(context)),
    cloneReset: { clonePath: clone.clonePath, sha: preSha },
  });

  if (resetToRemote) {
    progress.report({ message: "Resetting clone to origin…" });
    await resetHardToOrigin(clone.clonePath, clone.identity.branch, token);
  } else {
    progress.report({ message: "Fast-forwarding clone…" });
    await ffMergeFromOrigin(clone.clonePath, clone.identity.branch, token);
  }
  clone.identity = await rediscoverCloneLayout(clone.clonePath, clone.identity, token);

  await persistPendingCloneReset(context, {
    clonePath: clone.clonePath,
    sha: preSha,
  });

  progress.report({
    message: `Comparing clone to ${productNameForHostKind(activeHostKind())} folders…`,
  });
  await ensureExtensionsJsonOnDisk();
  const previousState = await loadSyncState(context);
  const { restoreVacantSkillFoldersFromClone } = await import(
    "./restore-vacant-skill-folders.js"
  );
  const vacantCreatedPaths: string[] = [];
  await restoreVacantSkillFoldersFromClone({
    clonePath: clone.clonePath,
    basePath: clone.identity.basePath,
    createdPaths: vacantCreatedPaths,
    previousLocalChecksums: previousState?.localChecksums,
    pendingDeletions: previousState?.pendingDeletions,
  });
  // Journal the refill: cancelling at the confirm panel (or later) rolls
  // back through rollbackSyncFileJournal, which must also undo files this
  // restore wrote before any confirmation.
  const journalAfterVacant = getSyncFileJournal();
  if (journalAfterVacant && vacantCreatedPaths.length > 0) {
    for (const absPath of vacantCreatedPaths) {
      if (!journalAfterVacant.createdPaths.includes(absPath)) {
        journalAfterVacant.createdPaths.push(absPath);
      }
    }
  }
  const previousChecksums = previousState?.localChecksums ?? {};
  const preserveLocalOnly = trigger === "syncNow" && !resetToRemote;
  let plan = await planCloneToCursor(clone.clonePath, clone.identity.basePath, {
    preserveLocalOnly,
    previousRemoteChecksums: previousChecksums,
  });
  const localHashes = plan.localHashes ?? (await hashCursorSyncFiles());
  const localEntries = plan.localEntries ?? (await enumerateActiveHostFiles());
  const localKeys = localEntries.map((entry) => entry.relativeSyncKey);
  const detectedDeletions = resolveIntentionalDeletions({
    resetToRemote,
    localChecksums: previousChecksums,
    pendingDeletions: previousState?.pendingDeletions,
    localHashes,
    localKeys,
    cloneChecksums: plan.remoteChecksums,
    // Fallback enumerations above carry no completeness signal: treat
    // them as incomplete rather than inferring deletions from absence.
    enumerationComplete: plan.localEnumerationComplete ?? false,
    absentPrefixes: plan.localAbsentPrefixes ?? [],
  });
  const deletionKeys = [...new Set([...detectedDeletions, ...extraPendingDeletions])];
  if (deletionKeys.length > 0) {
    plan = omitIntentionalDeletions(plan, deletionKeys);
  }
  const classifiedRaw = preserveLocalOnly
    ? classifyPullConflicts({
        localChecksums: localHashes,
        remoteChecksums: plan.remoteChecksums,
        baseChecksums: previousChecksums,
      })
    : { conflicts: [], autoKeepRemote: [] as string[], autoKeepLocal: [] as string[] };
  const classified = {
    ...classifiedRaw,
    conflicts: conflictsWithoutDeletions(classifiedRaw.conflicts, deletionKeys),
    autoKeepLocal: withoutDeletionKeys(classifiedRaw.autoKeepLocal, deletionKeys),
  };
  let keepLocalKeys = [...classified.autoKeepLocal];
  if (keepLocalKeys.length > 0) {
    plan = overlayPlanWithResolutions(
      plan,
      keepLocalKeys.map((relativeSyncKey) => ({
        relativeSyncKey,
        resolution: "keepLocal" as const,
      }))
    );
  }
  const counts = pullConfirmCounts(plan);
  const incoming = await readIncomingCommitSummary({
    clonePath: clone.clonePath,
    basePath: clone.identity.basePath,
    preSha,
  });
  const localOnlyKeys = listLocalOnlyKeys({
    localKeys,
    remoteChecksums: plan.remoteChecksums,
    previousRemoteChecksums: previousChecksums,
  });

  if (
    counts.n === 0 &&
    counts.m === 0 &&
    counts.k === 0 &&
    classified.conflicts.length === 0 &&
    deletionKeys.length === 0
  ) {
    await saveCompletedState(
      context,
      clone.identity,
      checksumsExcludingSkipped(plan.remoteChecksums, {
        linkedSkillPrefixes: [],
        undeletedKeys: [],
        skippedKeys: plan.skippedKeys ?? [],
      }),
      "pull",
      resetToRemote ? [] : deletionKeys
    );
    markJournalStateWritten();
    commitSyncFileJournal();
    await clearPendingResetAfterSuccess(context);
    recordRemoteRelationSafely();
    if (trigger === "manual" || trigger === "syncNow") {
      notifySyncQuiet("Pull complete: already in sync.");
    }
    try {
      await addSyncHistoryEntry(context, {
        timestamp: new Date().toISOString(),
        direction: "pull",
        trigger,
        fileCount: 0,
        success: true,
        files: [],
      });
    } catch (err) {
      logger.appendLine(
        `[${new Date().toISOString()}] Pull (already in sync) completed but history recording failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    resetScheduledFailureDedupe();
    return true;
  }

  if (trigger === "manual" || trigger === "syncNow") {
    const model = buildSyncConfirmModel({
      mode: preserveLocalOnly
        ? "syncNow"
        : resetToRemote
          ? "resetMirror"
          : "pullMirror",
      incoming,
      writeKeys: plan.filesToWrite.map((file) => file.syncKey),
      // Files absent on this machine yet are created on Proceed, not
      // updated — the panel labels them separately from overwrites.
      newKeys: splitNewAndUpdateWriteKeys(
        plan.filesToWrite.map((file) => file.syncKey),
        localHashes
      ).newKeys,
      deleteKeys: plan.keysToDelete,
      localOnlyKeys,
      conflictKeys: classified.conflicts.map((row) => row.relativeSyncKey),
      n: counts.n,
      m: counts.m,
      k: counts.k,
      intentionalDeletionKeys: deletionKeys,
    });
    const confirmed = await openSyncConfirmPanel({ context, model });
    if (!confirmed) {
      logger.appendLine(`[${new Date().toISOString()}] Pull cancelled by user`);
      sendEvent(context, "sync_failed", { direction: "pull", reason: "cancelled", trigger });
      await clearPendingCloneReset(context);
      return false;
    }
  }

  if (preserveLocalOnly && classified.conflicts.length > 0) {
    const panelPromise = openConflictPanel({
      context,
      conflicts: classified.conflicts,
      clonePath: clone.clonePath,
      basePath: clone.identity.basePath,
    });
    void (async () => {
      const openTab = t("openConflictTab");
      const choice = await notifySyncActionRequired(
        t("conflictsResolveToast"),
        openTab
      );
      if (choice === openTab) {
        const { revealConflictPanel } = await import("./conflict-panel.js");
        revealConflictPanel();
      }
    })();
    const resolved = await panelPromise;
    if (!resolved) {
      logger.appendLine(`[${new Date().toISOString()}] Pull cancelled during conflicts`);
      sendEvent(context, "sync_failed", { direction: "pull", reason: "cancelled", trigger });
      await clearPendingCloneReset(context);
      return false;
    }
    plan = overlayPlanWithResolutions(plan, resolved);
    keepLocalKeys = [
      ...keepLocalKeys,
      ...keepLocalKeysFromResolutions(resolved),
    ];
  }

  // Revalidate local state after the (potentially long) confirmation
  // panels: the IDE keeps writing settings while the user decides, and
  // applying a stale plan would silently overwrite those edits. Loop
  // (bounded) until local hashes are stable; if the write/delete/skillwipe
  // sets or the conflict classification moved, abort and let the user
  // re-run pull against the new reality.
  {
    const sameSet = (a: string[], b: string[]): boolean => {
      const setA = new Set(a);
      return setA.size === b.length && b.every((key) => setA.has(key));
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      const freshEntries = await enumerateActiveHostFiles();
      const { checksums: freshHashes } = await hashCursorSyncFilesWithFailures(
        freshEntries,
        plan.roots,
        plan.cloneChecksumContext
      );
      const plannedHashes = plan.localHashes ?? {};
      let localChanged = false;
      for (const key of new Set([
        ...Object.keys(plannedHashes),
        ...Object.keys(freshHashes),
      ])) {
        if (freshHashes[key] !== plannedHashes[key]) {
          localChanged = true;
          break;
        }
      }
      if (!localChanged) {
        break;
      }
      if (attempt === 2) {
        throw new Error(
          "Local files kept changing while the confirmation was open. Run pull again."
        );
      }
      let replanned = await planCloneToCursor(
        clone.clonePath,
        clone.identity.basePath,
        { preserveLocalOnly, previousRemoteChecksums: previousChecksums }
      );
      // Re-apply the same intentional-deletion omission and keep-local
      // overlay the confirmed plan went through, so the comparison below
      // measures only genuine plan drift, not the filtering itself.
      if (deletionKeys.length > 0) {
        replanned = omitIntentionalDeletions(replanned, deletionKeys);
      }
      if (keepLocalKeys.length > 0) {
        replanned = overlayPlanWithResolutions(
          replanned,
          keepLocalKeys.map((relativeSyncKey) => ({
            relativeSyncKey,
            resolution: "keepLocal" as const,
          }))
        );
      }
      const sameWrites = sameSet(
        replanned.filesToWrite.map((f) => f.syncKey),
        plan.filesToWrite.map((f) => f.syncKey)
      );
      const sameDeletes = sameSet(replanned.keysToDelete, plan.keysToDelete);
      const sameSkills =
        sameSet(replanned.skillReplace, plan.skillReplace) &&
        sameSet(replanned.skillDeleteLocalOnly, plan.skillDeleteLocalOnly);
      let sameConflicts = true;
      if (preserveLocalOnly && replanned.localHashes) {
        const reclassified = classifyPullConflicts({
          localChecksums: replanned.localHashes,
          remoteChecksums: replanned.remoteChecksums,
          baseChecksums: previousChecksums,
        });
        sameConflicts =
          sameSet(
            reclassified.conflicts.map((row) => row.relativeSyncKey),
            classified.conflicts.map((row) => row.relativeSyncKey)
          ) &&
          sameSet(reclassified.autoKeepLocal, classified.autoKeepLocal) &&
          sameSet(reclassified.autoKeepRemote, classified.autoKeepRemote);
      }
      if (!sameWrites || !sameDeletes || !sameSkills || !sameConflicts) {
        throw new Error(
          "Local files changed while the confirmation was open. Run pull again."
        );
      }
      plan = replanned;
    }
  }

  throwIfAborted();
  progress.report({
    message: `Writing ${productNameForHostKind(activeHostKind())} files…`,
  });
  const applied = await applyCloneToCursor(context, plan);
  const journal = (await import("./sync-abort.js")).getSyncFileJournal();
  const seenBackups = new Set((journal?.backupEntries ?? []).map((entry) => entry.absolutePath));
  const seenCreated = new Set(journal?.createdPaths ?? []);
  const seenDirs = new Set(
    (journal?.directoryRestores ?? []).map((entry) => entry.absolutePath)
  );
  // Mutate the existing journal instead of rebuilding it field by field,
  // so fields like previousSyncStateWritten/directoryRestores survive.
  if (journal) {
    journal.backupEntries.push(
      ...applied.backupEntries.filter((entry) => !seenBackups.has(entry.absolutePath))
    );
    journal.createdPaths.push(
      ...applied.createdPaths.filter((absPath) => !seenCreated.has(absPath))
    );
    journal.directoryRestores = [
      ...(journal.directoryRestores ?? []),
      ...applied.directoryRestores.filter(
        (entry) => !seenDirs.has(entry.absolutePath)
      ),
    ];
  } else {
    setSyncFileJournal({
      backupEntries: applied.backupEntries,
      createdPaths: applied.createdPaths,
      directoryRestores: applied.directoryRestores,
      previousSyncState: previousState,
    });
  }

  const migration =
    activeHostKind() === "cursor" ? await migrateAndLogSkillArtifacts() : undefined;
  await applyExtensionsFromClone(context, clone.clonePath, clone.identity.basePath, logger);

  const checksums = checksumsWithoutDeletions(
    applyKeepLocalChecksums(applied.checksums, previousChecksums, [
      ...keepLocalKeys,
      ...applied.undeletedKeys,
    ]),
    deletionKeys
  );
  if (migration) {
    // The artifact migration mutates skill files on disk AFTER apply:
    // its promoted/removed/recovered keys must not keep the clone-side
    // checksums from `applied`, or the saved state claims disk==remote
    // where they differ. Drop them; the next sync re-plans honestly.
    for (const rel of migration.removed) {
      delete checksums[`dot-grokbuild/${rel}`];
      delete checksums[`dot-cursor/${rel}`];
    }
    for (const promoted of migration.promoted) {
      delete checksums[`dot-grokbuild/${promoted.from}`];
      delete checksums[`dot-grokbuild/${promoted.to}`];
      delete checksums[`dot-cursor/${promoted.from}`];
      delete checksums[`dot-cursor/${promoted.to}`];
    }
    for (const dir of migration.recoveredSkillDirs) {
      for (const key of Object.keys(checksums)) {
        if (
          key === `dot-grokbuild/${dir}` ||
          key.startsWith(`dot-grokbuild/${dir}/`) ||
          key === `dot-cursor/${dir}` ||
          key.startsWith(`dot-cursor/${dir}/`)
        ) {
          delete checksums[key];
        }
      }
    }
  }
  const next = await saveCompletedState(
    context,
    clone.identity,
    checksums,
    "pull",
    resetToRemote ? [] : deletionKeys
  );
  markJournalStateWritten();
  // Disarm like push: state is saved, so post-save cosmetic steps must not
  // roll back a completed pull.
  commitSyncFileJournal();
  await clearPendingResetAfterSuccess(context);
  recordRemoteRelationSafely();

  const historyFiles = syncHistoryFromOperations({
    created: applied.createdKeys,
    updated: applied.updatedKeys,
    deleted: applied.removedKeys,
  });
  try {
    await addSyncHistoryEntry(context, {
      timestamp: next.lastSyncTimestamp,
      direction: "pull",
      trigger,
      fileCount: historyFiles.fileCount,
      totalFileCount: Math.max(Object.keys(applied.checksums).length, historyFiles.fileCount),
      success: true,
      files: historyFiles.files,
      operations: historyFiles.operations,
    });
    sendEvent(context, "sync_completed", {
      direction: "pull",
      trigger,
      file_count: historyFiles.fileCount,
    });
  } catch (err) {
    // State is saved and the journal disarmed: a history/telemetry
    // failure must not report a completed pull as failed (and must
    // never enter the rollback path with nothing to roll back).
    logger.appendLine(
      `[${new Date().toISOString()}] Pull completed but history recording failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const adaptDiagnostics = plan.machineAdaptDiagnostics ?? {
    skippedHooks: [],
    skippedMcpServers: [],
    adaptedPaths: 0,
    missingTools: [],
  };
  await recordPullMissingTools(context, adaptDiagnostics, {
    owner: clone.identity.owner,
    repo: clone.identity.repo,
    branch: clone.identity.branch,
  });
  if (trigger === "manual" || trigger === "syncNow") {
    const n = missingToolsCount(adaptDiagnostics);
    if (n === 0) {
      notifySyncQuiet(`Pulled ${applied.writtenKeys.length} file(s).`);
    } else {
      await notifyPullCompletionWithMissingTools(applied.writtenKeys.length, adaptDiagnostics);
    }
  }
  resetScheduledFailureDedupe();
  return true;
}

async function saveCompletedState(
  context: vscode.ExtensionContext,
  identity: {
    owner: string;
    repo: string;
    branch: string;
    basePath: string;
  },
  checksums: Record<string, string>,
  direction: "push" | "pull",
  pendingDeletions: readonly string[]
) {
  const next = buildRepoSyncState({
    previous: await loadSyncState(context),
    owner: identity.owner,
    repo: identity.repo,
    branch: identity.branch,
    basePath: identity.basePath,
    checksums,
    direction,
    completedFileSync: true,
    pendingDeletions,
  });
  await saveSyncState(context, next);
  return next;
}

async function applyExtensionsFromClone(
  context: vscode.ExtensionContext,
  clonePath: string,
  basePath: string,
  logger: vscode.OutputChannel
): Promise<void> {
  const { indexCloneSyncFiles, resolveCloneAbs, readCloneBuffer } = await import(
    "./clone-sync-files.js"
  );
  const index = await indexCloneSyncFiles(clonePath, basePath);
  const key = extensionListSyncKey();
  const abs = resolveCloneAbs(index, key);
  if (!abs) {
    return;
  }
  let content: string | undefined;
  try {
    content = (await readCloneBuffer(abs, key, undefined)).toString("utf8");
  } catch {
    content = undefined;
  }
  if (!content) {
    return;
  }
  await syncExtensionsFromRemoteFiles(context, { [key]: content }, logger);
}

export function isEmptyPullPlan(plan: PullReplacePlan): boolean {
  const c = pullConfirmCounts(plan);
  return c.n === 0 && c.m === 0 && c.k === 0;
}
