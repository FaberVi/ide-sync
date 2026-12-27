import * as vscode from "vscode";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  getLogger,
  addSyncHistoryEntry,
  saveSyncState,
  loadSyncState,
  syncHistoryFromOperations,
} from "./diagnostics.js";
import { notifySyncQuiet } from "./sync-notify.js";
import { updateStatusBar, restoreStatusBarAfterCancel } from "./statusbar.js";
import { recordLocalDiffers, removedSyncKeys } from "./cursor-differs.js";
import { syncStatusBarWithRemoteAheadCache } from "./remote-ahead.js";
import { refreshSidebar } from "./sidebar/index.js";
import { sendEvent } from "./analytics.js";
import {
  assertNoLinkedSkillPaths,
  canonicalSkillSegmentKey,
  isVacantSkillDirectory,
  skillFolderAbsolutePath,
  skillFolderPrefix,
} from "./sync-skill-folders.js";
import {
  isToggleOffPreservedSyncKey,
  resolveSyncRoots,
} from "./paths.js";
import { syncKeyToAbsolutePath } from "./sync-local-deletes.js";
import { platformFoldsCase } from "./sync-prefixes.js";
import { createSidebarSyncProgress } from "./sync-progress-events.js";
import type { SyncProgressReport } from "./sync-progress-events.js";
import { formatElapsedPrecise } from "./elapsed.js";
import {
  beginSyncAbort,
  commitSyncFileJournal,
  endSyncAbort,
  finishCancelledOperation,
  getSyncFileJournal,
  isAbortError,
  isSyncAborted,
  markJournalStateWritten,
  rollbackSyncFileJournal,
  setSyncFileJournal,
  throwIfAborted,
} from "./sync-abort.js";
import { createBackup } from "./rollback.js";
import {
  extensionListAbsolutePath,
  activeHostKind,
  enumerateActiveHostWithCompleteness,
} from "./host-profile.js";
import { blockReasonForClone } from "./manifest-host.js";
import { readSyncSetting } from "./ide-config.js";
import {
  cacheLastRemoteExtensions,
  ensureExtensionsJsonOnDisk,
  parseExtensionEntries,
  prepareExtensionsJsonForSync,
  writeExtensionsFile,
} from "./extensions.js";
import { migrateAndLogSkillArtifacts } from "./skill-artifacts-migrate.js";
import { pushGoalsFromSyncKeys } from "./push-history-goals.js";
import { productNameForHostKind } from "./product-display.js";
import {
  cloneAbsForSyncKey,
  copyCursorToClone,
  hashCloneSyncFiles,
  hashCloneSyncFilesDetailed,
  hashCursorSyncFiles,
  hashCursorSyncFilesWithFailures,
} from "./sync-copy.js";
import { pendingDeletionsAfterPush } from "./intentional-deletions.js";
import {
  commitCloneChanges,
  currentHeadSha,
  pushClone,
  originHasFleetHostBranch,
  readOriginDefaultBranch,
  rebaseOntoOrigin,
  relationToOrigin,
  resetCloneWorktree,
  rediscoverCloneLayout,
} from "./sync-clone.js";
import {
  ALL_HOST_BRANCHES,
  DEFAULT_REPO_BRANCH,
  buildRepoSyncState,
  hostSyncBranch,
} from "./remote/destination.js";
import { shouldStageDeletionsBeforePull } from "./sync-action.js";
import { readOriginTreeSyncKeys } from "./pull-confirm.js";
import { gitResetHard } from "./git-cli.js";
import { blockOnRelation, failSync, prepareRepoSync, recordSyncFailure, resetScheduledFailureDedupe, type SyncOpTrigger } from "./sync-prepare.js";
import { isSyncLocked, leaveSyncLock } from "./sync-lock.js";
import { acquireSyncOperationLock } from "./sync-lock-acquire.js";

export type PushTrigger = SyncOpTrigger;

export type PushOptions = {
  trigger?: PushTrigger;
  skipLock?: boolean;
  /** Scheduled ticks: auth failures log-and-skip instead of prompting. */
  quietAuthFailure?: boolean;
};

export function isPushLocked(): boolean {
  return isSyncLocked();
}

export async function executePush(
  context: vscode.ExtensionContext,
  options?: PushOptions
): Promise<boolean> {
  const trigger = options?.trigger ?? "manual";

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
  const progress = createSidebarSyncProgress("push");
  const startedAt = Date.now();
  try {
    progress.report({ message: "Starting push…" });
    const success = await doPush(context, trigger, progress, options);
    if (!success && isSyncAborted()) {
      await finishCancelledOperation(context, "push", trigger);
      progress.complete(false);
      restoreStatusBarAfterCancel();
      refreshSidebar();
      return false;
    }
    if (success) {
      commitSyncFileJournal();
    } else {
      await rollbackSyncFileJournal(context);
    }
    progress.complete(success);
    getLogger().appendLine(
      `[${new Date().toISOString()}] Push finished in ${formatElapsedPrecise(Date.now() - startedAt)} (${success ? "ok" : "failed"}).`
    );
    if (success) {
      recordLocalDiffers(false);
      syncStatusBarWithRemoteAheadCache(new Date(), { includeSyncing: true });
    } else {
      updateStatusBar("error", new Date());
    }
    refreshSidebar();
    return success;
  } catch (err) {
    progress.complete(false);
    getLogger().appendLine(
      `[${new Date().toISOString()}] Push finished in ${formatElapsedPrecise(Date.now() - startedAt)} (failed).`
    );
    if (isAbortError(err) || isSyncAborted()) {
      await finishCancelledOperation(context, "push", trigger);
      restoreStatusBarAfterCancel();
      refreshSidebar();
      return false;
    }
    await rollbackSyncFileJournal(context);
    updateStatusBar("error", new Date());
    refreshSidebar();
    const errMessage = err instanceof Error ? err.message : String(err);
    // Shared failure recording: history + telemetry always, toast only
    // for non-scheduled triggers (see recordSyncFailure).
    await recordSyncFailure(context, "push", trigger, errMessage);
    return false;
  } finally {
    leaveSyncLock(lockHold);
    endSyncAbort();
    void import("./remote-ahead.js").then((mod) => mod.onSyncLockReleased(context));
  }
}

async function doPush(
  context: vscode.ExtensionContext,
  trigger: PushTrigger = "manual",
  progress: vscode.Progress<SyncProgressReport> & { percent?: number } = {
    report: () => {},
  },
  options?: PushOptions
): Promise<boolean> {
  const logger = getLogger();
  logger.appendLine(`[${new Date().toISOString()}] Push started`);

  await assertNoLinkedSkillPaths();

  // Sync Now already ran the migration interactively before deciding the
  // action; every other trigger checks it here. Scheduled pushes run it
  // non-interactively so a host branch missing on an already-migrated
  // repository is created and adopted instead of recreating main.
  if (trigger !== "syncNow") {
    const { migrateMainBranchIfNeeded } = await import("./migrate-host-branch.js");
    const migration = await migrateMainBranchIfNeeded(context, {
      interactive: trigger === "manual",
    });
    if (migration.status === "cancelled" || migration.status === "failed") {
      return false;
    }
  }

  const prepared = await prepareRepoSync(context, "push", trigger, progress, {
    quietAuthFailure: options?.quietAuthFailure ?? trigger === "scheduled",
  });
  if (!prepared) {
    return false;
  }
  const hostBlock = await blockReasonForClone(
    prepared.clone.clonePath,
    prepared.clone.identity.basePath
  );
  if (hostBlock) {
    return failSync(context, "push", trigger, hostBlock, "not_configured");
  }

  if (prepared.clone.identity.branch === DEFAULT_REPO_BRANCH) {
    const remoteDefault = await readOriginDefaultBranch(
      prepared.clone.clonePath,
      prepared.token
    );
    const fleetDefault =
      remoteDefault !== undefined &&
      remoteDefault !== DEFAULT_REPO_BRANCH &&
      (ALL_HOST_BRANCHES as readonly string[]).includes(remoteDefault);
    const unresolvedFleet =
      !remoteDefault &&
      (await originHasFleetHostBranch(prepared.clone.clonePath));
    if (fleetDefault || unresolvedFleet) {
      return failSync(
        context,
        "push",
        trigger,
        `This repository already publishes ${hostSyncBranch()}, not ${DEFAULT_REPO_BRANCH}.`,
        "UNKNOWN"
      );
    }
  }

  const blocked = blockOnRelation(prepared.relation, "push");
  if (blocked) {
    return failSync(context, "push", trigger, blocked, "CONFLICT");
  }

  const { clone, token } = prepared;
  const preSha = (await currentHeadSha(clone.clonePath)) ?? "HEAD";
  await resetCloneWorktree(clone.clonePath, token);
  clone.identity = await rediscoverCloneLayout(clone.clonePath, clone.identity, token);
  const previousState = await loadSyncState(context);
  setSyncFileJournal({
    backupEntries: [],
    createdPaths: [],
    previousSyncState: previousState,
    cloneReset: { clonePath: clone.clonePath, sha: preSha },
  });

  progress.report({ message: "Preparing local files…" });
  await writeLocalExtensionsJson(context);
  if (activeHostKind() === "cursor") {
    await migrateAndLogSkillArtifacts();
  }

  throwIfAborted();
  const profileName = readSyncSetting<string>("syncProfileName") ?? "default";
  progress.report({ message: "Copying into git clone…" });
  const copied = await copyCursorToClone({
    clonePath: clone.clonePath,
    basePath: clone.identity.basePath,
    profileName,
    previousLocalChecksums: previousState?.localChecksums,
    pendingDeletions: previousState?.pendingDeletions,
  });

  progress.report({ message: "Committing…" });
  const committed = await commitCloneChanges({
    clonePath: clone.clonePath,
    basePath: clone.identity.basePath,
    userName: prepared.userName,
    userEmail: prepared.userEmail,
  });

  const relationAfterCommit = await relationToOrigin(clone.clonePath, clone.identity.branch);
  if (committed || relationAfterCommit === "ahead") {
    progress.report({ message: "Pushing to origin…" });
    await pushClone({
      clonePath: clone.clonePath,
      branch: clone.identity.branch,
      pat: token,
      setUpstream: clone.empty || prepared.relation === "empty",
    });
  }
  // Keep cloneReset in the journal until the new sync state is saved: if
  // saving state fails, rollback must still be able to reset the clone
  // instead of leaving it ahead of the saved base state. The boundary is
  // the state save below — a later history-write failure rolls back the
  // file journal but does not (and must not) reset an already-saved push.
  const cloneChecksums = await hashCloneSyncFiles(clone.clonePath, clone.identity.basePath);
  const next = buildRepoSyncState({
    previous: previousState,
    owner: clone.identity.owner,
    repo: clone.identity.repo,
    branch: clone.identity.branch,
    basePath: clone.identity.basePath,
    checksums: copied.checksums,
    direction: "push",
    completedFileSync: true,
    pendingDeletions: pendingDeletionsAfterPush({
      pending: previousState?.pendingDeletions,
      writtenChecksums: copied.checksums,
      cloneChecksums,
    }),
  });
  await saveSyncState(context, next);
  markJournalStateWritten();
  // Disarm the journal entirely: the state is saved and the push is on the
  // remote, so a throw in the post-save steps below (history/telemetry/
  // notify) must not roll back local files or the saved state.
  commitSyncFileJournal();

  const createdOnPush = new Set(copied.createdKeys);
  const historyFiles = syncHistoryFromOperations({
    created: copied.createdKeys,
    updated: copied.writtenKeys.filter((key) => !createdOnPush.has(key)),
    deleted: copied.deletedKeys,
  });
  const pushedFileCount = copied.writtenKeys.length;
  const hostKind = activeHostKind();
  const historyHost =
    hostKind === "cursor" || hostKind === "devin" || hostKind === "antigravity"
      ? hostKind
      : undefined;
  try {
    await addSyncHistoryEntry(context, {
      timestamp: next.lastSyncTimestamp,
      direction: "push",
      trigger,
      fileCount: pushedFileCount,
      totalFileCount: pushedFileCount,
      success: true,
      files: historyFiles.files,
      operations: historyFiles.operations,
      host: historyHost,
      hostLabel: historyHost ? productNameForHostKind(historyHost) : undefined,
      goals: pushGoalsFromSyncKeys(copied.writtenKeys),
    });
  } catch (err) {
    // State is saved and cloneReset cleared: a history failure must not
    // roll back local files against the completed push.
    getLogger().appendLine(
      `[${new Date().toISOString()}] Push history write failed (push already saved): ${err instanceof Error ? err.message : String(err)}`
    );
  }
  try {
    sendEvent(context, "sync_completed", {
      direction: "push",
      trigger,
      file_count: historyFiles.fileCount,
    });
    if (trigger === "manual" || trigger === "scheduled" || trigger === "syncNow") {
      notifySyncQuiet(
        committed
          ? `Pushed ${copied.writtenKeys.length} file(s).`
          : "Push complete: already in sync."
      );
    }
    const { recordRemoteRelation } = await import("./remote-ahead.js");
    recordRemoteRelation({ relation: "equal" });
  } catch (err) {
    // Push is saved and remote: cosmetic post-save failures log only.
    getLogger().appendLine(
      `[${new Date().toISOString()}] Push post-save notification failed (push already saved): ${err instanceof Error ? err.message : String(err)}`
    );
  }
  // A successful run ends any scheduled-failure dedupe streak: the
  // same failure recurring later must be recorded again.
  resetScheduledFailureDedupe();
  return true;
}

export type StagedDeletions =
  | { status: "skipped" }
  | {
      status: "staged";
      clonePath: string;
      branch: string;
      token: string;
      preSha: string;
      /** Sync keys whose deletion was staged; carried into the pull's pending deletions. */
      removedKeys: string[];
    };

/**
 * When origin is ahead and Cursor deleted synced files, commit that deletion
 * on the current clone HEAD and rebase it onto origin before any pull copies
 * files back. Does not push and does not update sync state.
 */
export async function stageDeletionsAndRebase(
  context: vscode.ExtensionContext,
  progress: vscode.Progress<SyncProgressReport>
): Promise<StagedDeletions> {
  await assertNoLinkedSkillPaths();
  const prepared = await prepareRepoSync(context, "push", "syncNow", progress, {
    quietAuthFailure: true,
  });
  if (!prepared || prepared.clone.empty) {
    return { status: "skipped" };
  }
  await ensureExtensionsJsonOnDisk();
  // Journal the stage refill so a later cancel at the pull confirmation
  // (which starts its own journal in doPull) can still undo it: doPull
  // merges the prior journal instead of discarding it.
  if (!getSyncFileJournal()) {
    let previousSyncState: Awaited<ReturnType<typeof loadSyncState>>;
    try {
      previousSyncState = await loadSyncState(context);
    } catch {
      previousSyncState = undefined;
    }
    setSyncFileJournal({
      backupEntries: [],
      createdPaths: [],
      previousSyncState,
    });
  }
  const { restoreVacantSkillFoldersFromClone } = await import(
    "./restore-vacant-skill-folders.js"
  );
  const stageCreatedPaths: string[] = [];
  // One roots snapshot for the whole staging pass — resolved BEFORE the
  // vacant refill so the refill writes into the same canonical skills
  // source the enumeration below reads (a fresh resolve inside restore
  // could disagree if the store mounts/unmounts between the two).
  const stageRoots = resolveSyncRoots();
  let stagePreviousState: Awaited<ReturnType<typeof loadSyncState>>;
  try {
    stagePreviousState = await loadSyncState(context);
  } catch {
    stagePreviousState = undefined;
  }
  try {
    await restoreVacantSkillFoldersFromClone({
      clonePath: prepared.clone.clonePath,
      basePath: prepared.clone.identity.basePath,
      roots: stageRoots,
      createdPaths: stageCreatedPaths,
      previousLocalChecksums: stagePreviousState?.localChecksums,
      pendingDeletions: stagePreviousState?.pendingDeletions,
    });
  } catch (err) {
    // Restore rolls back its own writes only when NO journal owns them;
    // here the stage journal exists, so undo this refill explicitly and
    // skip staging instead of stranding a partial non-vacant folder.
    if (stageCreatedPaths.length > 0) {
      const { unlinkCreatedFiles } = await import("./rollback.js");
      const result = await unlinkCreatedFiles(stageCreatedPaths).catch(() => ({
        removed: 0,
        absent: 0,
        failed: stageCreatedPaths.length,
      }));
      const journalNow = getSyncFileJournal();
      if (journalNow && result.failed === 0) {
        for (const p of stageCreatedPaths) {
          journalNow.createdPaths = journalNow.createdPaths.filter(
            (existing) => existing !== p
          );
        }
      }
    }
    getLogger().appendLine(
      `[${new Date().toISOString()}] Sync Now: deletion staging skipped; vacant-skill refill failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return { status: "skipped" };
  }
  const stageJournal = getSyncFileJournal();
  if (stageJournal) {
    for (const p of stageCreatedPaths) {
      if (!stageJournal.createdPaths.includes(p)) {
        stageJournal.createdPaths.push(p);
      }
    }
  }
  // Deletion staging must never run on a partial enumeration: an
  // unreadable synced file would otherwise be staged as a local deletion
  // and pushed to origin after the pull.
  // Enumeration, vacant checks, absence proofs and the TOCTOU recheck
  // all use the stageRoots snapshot resolved above (before the refill).
  const {
    entries: stageEntries,
    incompleteDirs: stageIncomplete,
    absentPrefixes: stageAbsentPrefixes,
    shadowedSkillKeys: stageShadowedSkillKeys,
  } = await enumerateActiveHostWithCompleteness(stageRoots);
  if (stageIncomplete.length > 0) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Sync Now: deletion staging skipped; local enumeration incomplete (${stageIncomplete.length} subtree(s))`
    );
    return { status: "skipped" };
  }
  const { checksums: localHashes, failures: stageHashFailures } =
    await hashCursorSyncFilesWithFailures(stageEntries, stageRoots, {
      clonePath: prepared.clone.clonePath,
      basePath: prepared.clone.identity.basePath,
    });
  if (stageHashFailures.length > 0) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Sync Now: deletion staging skipped; ${stageHashFailures.length} local file(s) could not be read`
    );
    return { status: "skipped" };
  }
  const cloneDetailed = await hashCloneSyncFilesDetailed(
    prepared.clone.clonePath,
    prepared.clone.identity.basePath
  );
  const cloneHashes: Record<string, string> = { ...cloneDetailed.checksums };
  for (const key of cloneDetailed.missingEntryKeys) {
    // Present in the clone but entry-less: still a remote file whose local
    // absence is a deletion to stage, not a silent pass.
    cloneHashes[key] = "";
  }
  // Shadow-divergence guard, mirroring copyCursorToClone on plain Push:
  // a divergent shadow skill file the clone still holds must never be
  // staged as a deletion (its canonical path merely looks absent).
  {
    const cloneHeldKeys = new Set([
      ...Object.keys(cloneHashes),
      ...cloneDetailed.unreadableKeys,
    ]);
    const fold = (key: string): string =>
      platformFoldsCase() ? key.toLowerCase() : key;
    const cloneHeldFolded = new Set([...cloneHeldKeys].map(fold));
    const cloneHeldStructural = new Set(
      [...cloneHeldKeys].map(canonicalSkillSegmentKey)
    );
    const shadowBlocked = (stageShadowedSkillKeys ?? []).filter(
      (key) =>
        cloneHeldKeys.has(key) ||
        cloneHeldFolded.has(fold(key)) ||
        cloneHeldStructural.has(canonicalSkillSegmentKey(key))
    );
    if (shadowBlocked.length > 0) {
      getLogger().appendLine(
        `[${new Date().toISOString()}] Sync Now: deletion staging skipped; ${shadowBlocked.length} shadow skill file(s) diverge from the canonical copy and exist remotely (${shadowBlocked.slice(0, 8).join(", ")})`
      );
      return { status: "skipped" };
    }
  }
  // An absent local root must never stage as mass deletion while the clone
  // still holds that prefix.
  if (
    stageAbsentPrefixes?.some((prefix) =>
      Object.keys(cloneHashes).some((key) => key.startsWith(`${prefix}/`))
    )
  ) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Sync Now: deletion staging skipped; a local sync root is absent while the clone holds its files`
    );
    return { status: "skipped" };
  }
  // No skill folder may remain vacant after the refill above: a silently
  // skipped refill would stage the whole skill as a deletion.
  {
    const prefixes = new Set<string>();
    for (const key of Object.keys(cloneHashes)) {
      const prefix = skillFolderPrefix(key);
      if (prefix) {
        prefixes.add(prefix);
      }
    }
    for (const prefix of prefixes) {
      const abs = skillFolderAbsolutePath(prefix, stageRoots);
      if (abs && (await isVacantSkillDirectory(abs))) {
        getLogger().appendLine(
          `[${new Date().toISOString()}] Sync Now: deletion staging skipped; skill folder still vacant after refill: ${abs}`
        );
        return { status: "skipped" };
      }
    }
  }
  let removed = removedSyncKeys(localHashes, cloneHashes);
  // Only keys genuinely absent on disk are deletions: enumeration merely
  // excluding a present file (oversize, denylist, toggle-off MCP) must
  // never stage its clone copy for deletion.
  {
    const trulyRemoved: string[] = [];
    let stagingUncertain = false;
    for (const key of removed) {
      if (isToggleOffPreservedSyncKey(key)) {
        continue;
      }
      const localAbs = syncKeyToAbsolutePath(key, stageRoots);
      if (!localAbs) {
        // Unresolvable key: cannot prove absence, fail closed.
        stagingUncertain = true;
        break;
      }
      try {
        await fs.lstat(localAbs);
        continue;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          // Absent on disk: a genuine local deletion.
          trulyRemoved.push(key);
        } else {
          // Present-but-unstatable (EACCES/EPERM/ELOOP): absence unproven.
          stagingUncertain = true;
          break;
        }
      }
    }
    if (stagingUncertain) {
      getLogger().appendLine(
        `[${new Date().toISOString()}] Sync Now: deletion staging skipped; a candidate deletion could not be proven absent on disk`
      );
      return { status: "skipped" };
    }
    removed = trulyRemoved;
  }
  if (prepared.relation === "behind" && removed.length > 0) {
    const originKeys = await readOriginTreeSyncKeys({
      clonePath: prepared.clone.clonePath,
      basePath: prepared.clone.identity.basePath,
      branch: prepared.clone.identity.branch,
    });
    if (originKeys) {
      removed = removed.filter((key) => originKeys.has(key));
    } else {
      // Fail closed: without the origin tree we cannot prove these
      // deletions still exist remotely; staging them could publish
      // deletions of files the remote still has.
      getLogger().appendLine(
        `[${new Date().toISOString()}] Sync Now: deletion staging skipped; origin tree unreadable while behind`
      );
      return { status: "skipped" };
    }
  }
  if (!shouldStageDeletionsBeforePull(prepared.relation, removed.length)) {
    return { status: "skipped" };
  }

  const resolvedPreSha = await currentHeadSha(prepared.clone.clonePath);
  if (!resolvedPreSha) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Sync Now: deletion staging skipped; cannot resolve the clone HEAD to anchor a rollback`
    );
    return { status: "skipped" };
  }
  const preSha = resolvedPreSha;
  await resetCloneWorktree(prepared.clone.clonePath, prepared.token);
  prepared.clone.identity = await rediscoverCloneLayout(
    prepared.clone.clonePath,
    prepared.clone.identity,
    prepared.token
  );
  progress.report({ message: "Recording local deletions…" });
  // TOCTOU recheck immediately before deleting: a file recreated locally
  // during staging must not be committed as a deletion and mirrored away.
  {
    for (const syncKey of removed) {
      const localAbs = syncKeyToAbsolutePath(syncKey, stageRoots);
      if (!localAbs) {
        getLogger().appendLine(
          `[${new Date().toISOString()}] Sync Now: deletion staging aborted; cannot resolve ${syncKey} locally`
        );
        return { status: "skipped" };
      }
      try {
        await fs.lstat(localAbs);
        getLogger().appendLine(
          `[${new Date().toISOString()}] Sync Now: deletion staging aborted; ${syncKey} reappeared locally`
        );
        return { status: "skipped" };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          getLogger().appendLine(
            `[${new Date().toISOString()}] Sync Now: deletion staging aborted; cannot prove ${syncKey} absent locally`
          );
          return { status: "skipped" };
        }
        // Still absent: proceed.
      }
    }
  }
  for (const syncKey of removed) {
    const abs = cloneAbsForSyncKey(
      prepared.clone.clonePath,
      prepared.clone.identity.basePath,
      syncKey
    );
    await fs.rm(abs, { force: true });
  }
  const committed = await commitCloneChanges({
    clonePath: prepared.clone.clonePath,
    basePath: prepared.clone.identity.basePath,
    userName: prepared.userName,
    userEmail: prepared.userEmail,
  });
  if (!committed) {
    // Symmetrically with the other stage failure exits: discard the
    // uncommitted clone deletions so the worktree is not left dirty.
    await gitResetHard(prepared.clone.clonePath, preSha, {
      pat: prepared.token,
    }).catch(() => undefined);
    return { status: "skipped" };
  }
  try {
    progress.report({ message: "Replaying local deletions onto origin…" });
    await rebaseOntoOrigin(
      prepared.clone.clonePath,
      prepared.clone.identity.branch,
      {
        userName: prepared.userName,
        userEmail: prepared.userEmail,
      },
      prepared.token
    );
  } catch {
    await gitResetHard(prepared.clone.clonePath, preSha, {
      pat: prepared.token,
    });
    return { status: "skipped" };
  }
  const relationAfterRebase = await relationToOrigin(
    prepared.clone.clonePath,
    prepared.clone.identity.branch
  );
  if (relationAfterRebase !== "ahead") {
    await gitResetHard(prepared.clone.clonePath, preSha, {
      pat: prepared.token,
    });
    return { status: "skipped" };
  }
  return {
    status: "staged",
    clonePath: prepared.clone.clonePath,
    branch: prepared.clone.identity.branch,
    token: prepared.token,
    preSha,
    removedKeys: removed,
  };
}

async function writeLocalExtensionsJson(context: vscode.ExtensionContext): Promise<void> {
  const extensionsJson = await prepareExtensionsJsonForSync();
  try {
    const parsed = parseExtensionEntries(JSON.parse(extensionsJson));
    if (parsed) {
      await cacheLastRemoteExtensions(context, parsed);
    }
  } catch {
    // best-effort
  }
  const extensionsPath = extensionListAbsolutePath();
  const { entries: extBackups } = await createBackup(context, [extensionsPath]);
  let createdPaths: string[] = [];
  try {
    await fs.access(extensionsPath);
  } catch {
    createdPaths = [extensionsPath];
  }
  const journal = (await import("./sync-abort.js")).getSyncFileJournal();
  // Preserve the whole existing journal (directoryRestores and the
  // state-written flag included) instead of rebuilding it field by field.
  setSyncFileJournal({
    ...journal,
    backupEntries: [...(journal?.backupEntries ?? []), ...extBackups],
    createdPaths: [...(journal?.createdPaths ?? []), ...createdPaths],
  });
  await writeExtensionsFile(path.dirname(extensionsPath), extensionsJson);
}
