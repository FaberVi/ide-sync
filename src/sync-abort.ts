import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as vscode from "vscode";
import {
  rollbackFromBackup,
  unlinkCreatedFiles,
  restoreSkillDirectories,
  pathIsInsideDirectory,
  type BackupEntry,
  type DirectoryRestore,
} from "./rollback.js";
import { saveSyncState, addSyncHistoryEntry, getLogger } from "./diagnostics.js";
import type { SyncState } from "./types.js";

export class SyncCancelledError extends Error {
  readonly category = "CANCELLED" as const;

  constructor(message = "cancelled") {
    super(message);
    this.name = "SyncCancelledError";
  }
}

export type CloneResetSpec = {
  clonePath: string;
  sha: string;
};

export type SyncFileJournal = {
  backupEntries: BackupEntry[];
  createdPaths: string[];
  directoryRestores?: DirectoryRestore[];
  previousSyncState?: SyncState;
  previousSyncStateWritten?: boolean;
  cloneReset?: CloneResetSpec;
};

let abortRefCount = 0;
let controller: AbortController | undefined;
let journal: SyncFileJournal | undefined;

let cloneResetFailed = false;
let rollbackWasPartial = false;

/** Whether the last journal rollback failed to reset the clone (best-effort step). */
export function lastRollbackCloneResetFailed(): boolean {
  return cloneResetFailed;
}

/** Whether the last journal rollback left any file unrestored or unremoved. */
export function lastRollbackWasPartial(): boolean {
  return rollbackWasPartial;
}
const liveChildren = new Set<ChildProcess>();

export function beginSyncAbort(): AbortSignal {
  if (abortRefCount === 0 || !controller) {
    controller = new AbortController();
    // Scope rollback-outcome flags to one operation.
    cloneResetFailed = false;
    rollbackWasPartial = false;
  }
  abortRefCount += 1;
  return controller.signal;
}

export function endSyncAbort(): void {
  abortRefCount = Math.max(0, abortRefCount - 1);
  if (abortRefCount === 0) {
    controller = undefined;
    journal = undefined;
    liveChildren.clear();
  }
}

export function getSyncAbortSignal(): AbortSignal | undefined {
  return controller?.signal;
}

export function isSyncAborted(): boolean {
  return controller?.signal.aborted === true;
}

export function isAbortError(err: unknown): boolean {
  if (err instanceof SyncCancelledError) {
    return true;
  }
  if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
    return true;
  }
  return false;
}

export function throwIfAborted(): void {
  if (controller?.signal.aborted) {
    throw new SyncCancelledError();
  }
}

/** True when every sync abort scope ended; false on timeout (still running). */
export async function waitForSyncAbortIdle(timeoutMs = 5000): Promise<boolean> {
  const started = Date.now();
  while (abortRefCount > 0 && Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return abortRefCount <= 0;
}

export function requestSyncCancel(): boolean {
  if (!controller || abortRefCount <= 0) {
    return false;
  }
  if (!controller.signal.aborted) {
    controller.abort();
  }
  killLiveChildren();
  return true;
}

export function executeCancelSyncCommand(): void {
  if (!requestSyncCancel()) {
    vscode.window.showInformationMessage("No sync in progress.");
  }
}

export function setSyncFileJournal(next: SyncFileJournal): void {
  journal = next;
}

export function getSyncFileJournal(): SyncFileJournal | undefined {
  return journal;
}

export function commitSyncFileJournal(): void {
  journal = undefined;
}

export function markJournalStateWritten(): void {
  if (journal) {
    journal.previousSyncStateWritten = true;
  }
}

export async function rollbackSyncFileJournal(
  context?: vscode.ExtensionContext
): Promise<number> {
  const current = journal;
  journal = undefined;
  // Flags always describe THIS rollback, even on the no-journal path
  // (nested Sync Now scopes must not inherit a previous operation's flags).
  cloneResetFailed = false;
  rollbackWasPartial = false;
  if (!current) {
    return 0;
  }
  // Let cancelled git children actually exit before touching the worktree:
  // a dying git can still hold index/worktree locks mid-rollback.
  let childExitTimeout = false;
  if (pendingChildExits.size > 0) {
    await Promise.race([
      Promise.allSettled([...pendingChildExits]),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    if (pendingChildExits.size > 0) {
      childExitTimeout = true;
      getLogger().appendLine(
        `[${new Date().toISOString()}] Rollback proceeding while ${pendingChildExits.size} cancelled child process(es) have not exited yet`
      );
      pendingChildExits.clear();
    }
  }
  if (current.cloneReset) {
    try {
      const { gitResetHard, gitCleanFd } = await import("./git-cli.js");
      // Rollback runs BECAUSE the operation was cancelled: the reset/clean
      // must proceed under the fired abort signal or it can never run.
      await gitResetHard(current.cloneReset.clonePath, current.cloneReset.sha, {
        allowWhenAborted: true,
      });
      await gitCleanFd(current.cloneReset.clonePath, { allowWhenAborted: true });
    } catch (err) {
      cloneResetFailed = true;
      // Clone reset is best-effort; the file journal rollback still runs,
      // but a failed clone reset must be visible, not silent.
      getLogger().appendLine(
        `[${new Date().toISOString()}] Clone rollback failed for ${current.cloneReset.clonePath} @ ${current.cloneReset.sha}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  // Each restore step is individually guarded: a throw in one step must
  // mark partial rollback and let the remaining steps (and the caller's
  // reporting) still run, never escape as the operation's error.
  let stepFailed = false;
  let restoredDirs: Awaited<ReturnType<typeof restoreSkillDirectories>>;
  try {
    restoredDirs = await restoreSkillDirectories(current.directoryRestores ?? []);
  } catch (err) {
    stepFailed = true;
    restoredDirs = [];
    getLogger().appendLine(
      `[${new Date().toISOString()}] Skill-directory rollback step failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (restoredDirs.length < (current.directoryRestores?.length ?? 0)) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Partial rollback: restored ${restoredDirs.length}/${current.directoryRestores?.length ?? 0} skill directorie(s); some skill folders may differ from the pre-sync state`
    );
  }
  const skipPath = (absPath: string): boolean =>
    restoredDirs.some((entry) => pathIsInsideDirectory(absPath, entry.absolutePath));
  const fileBackups = current.backupEntries.filter((entry) => !skipPath(entry.absolutePath));
  const createdPaths = current.createdPaths.filter((absPath) => !skipPath(absPath));
  let restoredFiles = 0;
  try {
    restoredFiles = await rollbackFromBackup(fileBackups);
  } catch (err) {
    stepFailed = true;
    getLogger().appendLine(
      `[${new Date().toISOString()}] File rollback step failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (restoredFiles < fileBackups.length) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Partial rollback: restored ${restoredFiles}/${fileBackups.length} backed-up file(s); some local files may differ from the pre-sync state`
    );
  }
  let unlinkResult = { removed: 0, absent: 0, failed: 0 };
  try {
    unlinkResult = await unlinkCreatedFiles(createdPaths);
  } catch (err) {
    stepFailed = true;
    getLogger().appendLine(
      `[${new Date().toISOString()}] Created-file unlink step failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (unlinkResult.failed > 0) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Partial rollback: removed ${unlinkResult.removed}/${createdPaths.length} created file(s) (${unlinkResult.absent} already absent, ${unlinkResult.failed} could not be removed); some new files may remain on disk`
    );
  }
  let stateRestoreFailed = false;
  if (context && current.previousSyncStateWritten && current.previousSyncState) {
    try {
      await saveSyncState(context, current.previousSyncState);
    } catch (err) {
      // Never let a failed state restore escape rollback: local files are
      // already rolled back, and the caller must still complete normally.
      stateRestoreFailed = true;
      getLogger().appendLine(
        `[${new Date().toISOString()}] Partial rollback: previous sync state could not be restored: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  rollbackWasPartial =
    restoredFiles < fileBackups.length ||
    unlinkResult.failed > 0 ||
    restoredDirs.length < (current.directoryRestores?.length ?? 0) ||
    cloneResetFailed ||
    stateRestoreFailed ||
    stepFailed ||
    childExitTimeout;
  return restoredFiles + unlinkResult.removed + restoredDirs.length;
}

export async function finishCancelledOperation(
  context: vscode.ExtensionContext,
  direction: "push" | "pull",
  trigger: "manual" | "scheduled" | "syncNow"
): Promise<number> {
  const restored = await rollbackSyncFileJournal(context);
  const cloneResetWasFailed = lastRollbackCloneResetFailed();
  const rollbackWasPartialNow = lastRollbackWasPartial();
  await addSyncHistoryEntry(context, {
    timestamp: new Date().toISOString(),
    direction,
    trigger,
    fileCount: 0,
    success: false,
    error: "cancelled",
    files: [],
  });
  vscode.window.showWarningMessage(
    `Sync stopped; ${restored} local file(s) restored.${rollbackWasPartialNow ? " Some files could not be restored; see the output log." : ""}${cloneResetWasFailed ? " The local clone could not be reset; reset it manually." : ""}`
  );
  return restored;
}

export function registerLivePythonProcess(proc: ChildProcess | undefined): void {
  registerLiveChildProcess(proc);
}

export function registerLiveChildProcess(proc: ChildProcess | undefined): void {
  if (!proc) {
    return;
  }
  liveChildren.add(proc);
  const drop = (): void => {
    liveChildren.delete(proc);
  };
  proc.once("exit", drop);
  proc.once("close", drop);
}

const pendingChildExits = new Set<Promise<void>>();

export function killChildProcess(proc: ChildProcess): void {
  if (proc.killed) {
    liveChildren.delete(proc);
    return;
  }
  // Track the exit so rollback can wait (bounded) for the child to die
  // instead of racing its locks over the worktree.
  if (proc.exitCode !== null || proc.signalCode !== null) {
    liveChildren.delete(proc);
    return;
  }
  const exited = new Promise<void>((resolve) => {
    proc.once("exit", () => resolve());
    proc.once("close", () => resolve());
  });
  pendingChildExits.add(exited);
  void exited.then(() => {
    pendingChildExits.delete(exited);
  });
  try {
    proc.kill();
  } catch {
    // ignore
  }
  if (process.platform === "win32" && proc.pid) {
    const taskkillDone = new Promise<void>((resolve) => {
      execFile("taskkill", ["/PID", String(proc.pid), "/T", "/F"], () => resolve());
    });
    pendingChildExits.add(taskkillDone);
    void taskkillDone.then(() => {
      pendingChildExits.delete(taskkillDone);
    });
  }
}

function killLiveChildren(): void {
  for (const proc of [...liveChildren]) {
    killChildProcess(proc);
  }
}

export const cancelledApiError = {
  category: "CANCELLED" as const,
  message: "cancelled",
};
