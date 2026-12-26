import * as fs from "node:fs/promises";
import * as path from "node:path";
import type * as vscode from "vscode";
import { getToken } from "./auth.js";
import { getLogger, loadSyncState } from "./diagnostics.js";
import { sanitizeLogInline } from "./clone-sync-files.js";
import { runGit } from "./git-cli.js";
import { isRepoDestinationConfigured } from "./remote/destination.js";
import {
  clearCloneToEmptyRemote,
  ensureSyncClone,
  fetchOrigin,
  getSyncClonePath,
  loadRepoIdentity,
  refExists,
  relationToOrigin,
  type GitRelation,
} from "./sync-clone.js";
import { isSyncLocked } from "./sync-lock.js";
import { notifySyncQuiet } from "./sync-notify.js";
import { getStatusBarState, updateStatusBar } from "./statusbar.js";
import { statusWarningPlain } from "./sidebar/i18n.js";
import { getPendingConflictCount } from "./conflict-panel.js";
import { getLocalDiffersCache } from "./cursor-differs.js";

export const REMOTE_AHEAD_INTERVAL_MS = 300_000;

export type RemoteAheadCache = {
  relation: GitRelation;
  originSha?: string;
  behindCount?: number;
  checkedAt: number;
  /**
   * Set when the latest probe failed (network, authentication,
   * invalid token): the relation above is then stale snapshot data,
   * and UI surfaces must say so instead of presenting it as current.
   * Cleared by the next successful probe (recordRemoteRelation
   * rebuilds the cache without it).
   */
  probeError?: string;
};

let cache: RemoteAheadCache | undefined;
let toastedEpisode: "behind" | "diverged" | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let probeInFlight: Promise<void> | undefined;

export function getRemoteAheadCache(): RemoteAheadCache | undefined {
  return cache;
}

export function __resetRemoteAheadForTests(): void {
  cache = undefined;
  toastedEpisode = undefined;
  probeInFlight = undefined;
  stopRemoteAheadWatch();
}

export function recordRemoteRelation(
  partial: Partial<RemoteAheadCache> & { relation: GitRelation }
): void {
  cache = {
    relation: partial.relation,
    originSha: partial.originSha ?? cache?.originSha,
    behindCount: partial.behindCount ?? cache?.behindCount,
    checkedAt: Date.now(),
  };
  if (partial.relation !== "behind" && partial.relation !== "diverged") {
    toastedEpisode = undefined;
    cache.behindCount = undefined;
  }
  void refreshSidebarSafe();
  syncStatusBarWithRemoteAheadCache();
}

export async function probeRemoteAhead(
  context: vscode.ExtensionContext,
  options?: { waitIfBusy?: boolean; updateCloneOnBehind?: boolean }
): Promise<void> {
  while (probeInFlight) {
    if (!options?.waitIfBusy) {
      return;
    }
    await probeInFlight.catch(() => undefined);
  }
  const run = runProbeRemoteAhead(context, options);
  probeInFlight = run;
  try {
    await run;
  } finally {
    if (probeInFlight === run) {
      probeInFlight = undefined;
    }
  }
}

/**
 * Manual-refresh path only: when the clone is behind, fast-forward its
 * worktree to origin so previews stop presenting the stale checkout as
 * the remote copy. The clone is a disposable mirror — machine files are
 * never touched here — and the update is skipped entirely when the
 * worktree is dirty. "Behind" guarantees HEAD is an ancestor of origin,
 * so the reset cannot discard committed local history.
 */
async function fastForwardCloneWorktree(
  clonePath: string,
  branch: string,
  pat: string,
  relation: GitRelation
): Promise<GitRelation> {
  try {
    const status = await runGit({
      args: ["status", "--porcelain"],
      cwd: clonePath,
    });
    if (status.stdout.trim().length > 0) {
      getLogger().appendLine(
        `[${new Date().toISOString()}] remote-ahead refresh: clone worktree is dirty, skipping fast-forward`
      );
      return relation;
    }
    await runGit({
      args: ["reset", "--hard", `origin/${branch}`],
      cwd: clonePath,
      pat,
    });
    const after = await relationToOrigin(clonePath, branch);
    getLogger().appendLine(
      `[${new Date().toISOString()}] remote-ahead refresh: fast-forwarded clone worktree to origin/${branch} (relation now ${after})`
    );
    return after;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().appendLine(
      `[${new Date().toISOString()}] remote-ahead refresh: clone fast-forward failed: ${msg}`
    );
    return relation;
  }
}

async function runProbeRemoteAhead(
  context: vscode.ExtensionContext,
  options?: { updateCloneOnBehind?: boolean }
): Promise<void> {
  if (!isRepoDestinationConfigured()) {
    return;
  }
  if (isSyncLocked()) {
    return;
  }
  const token = await getToken(context);
  if (!token) {
    return;
  }
  if (getPendingConflictCount() > 0) {
    return;
  }

  try {
    const identity = await loadRepoIdentity(context);
    if (!identity) {
      return;
    }
    const clonePath = getSyncClonePath(context);
    const hasGit = await cloneGitExists(clonePath);
    if (hasGit) {
      await fetchOrigin(clonePath, token);
      // Fetch prunes tracking refs of branches deleted remotely.
      // When this host's ref is gone the branch no longer exists:
      // mirror that locally (the same clearing ensureSyncClone
      // performs on its empty path) or previews keep presenting
      // the stale checkout as remote files of a deleted branch.
      // Only reachable after a successful fetch, so a transient
      // network failure never clears the mirror.
      if (
        !(await refExists(clonePath, `refs/remotes/origin/${identity.branch}`))
      ) {
        await clearCloneToEmptyRemote(clonePath, identity.branch);
      }
    } else {
      await ensureSyncClone(context, token);
    }
    let relation = await relationToOrigin(clonePath, identity.branch);
    if (relation === "behind" && options?.updateCloneOnBehind) {
      relation = await fastForwardCloneWorktree(
        clonePath,
        identity.branch,
        token,
        relation
      );
    }
    let originSha: string | undefined;
    try {
      const parsed = await runGit({
        args: ["rev-parse", `origin/${identity.branch}`],
        cwd: clonePath,
      });
      originSha = parsed.stdout.trim() || undefined;
    } catch {
      originSha = undefined;
    }
    let behindCount: number | undefined;
    try {
      const counted = await runGit({
        args: ["rev-list", "--count", `HEAD..origin/${identity.branch}`],
        cwd: clonePath,
      });
      const n = Number.parseInt(counted.stdout.trim(), 10);
      if (Number.isFinite(n)) {
        behindCount = n;
      }
    } catch {
      behindCount = undefined;
    }
    recordRemoteRelation({ relation, originSha, behindCount });
    await maybeToastRemoteAhead();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().appendLine(
      `[${new Date().toISOString()}] remote-ahead probe failed: ${msg}`
    );
    // Record the failure as UI evidence: banner, status bar and
    // preview must not keep presenting the last snapshot as current
    // truth while every probe is failing.
    cache = {
      relation: cache?.relation ?? "empty",
      originSha: cache?.originSha,
      behindCount: cache?.behindCount,
      checkedAt: Date.now(),
      probeError: sanitizeLogInline(msg).slice(0, 200),
    };
    void refreshSidebarSafe();
    syncStatusBarWithRemoteAheadCache();
  }
}

export async function maybeToastRemoteAhead(): Promise<void> {
  const rel = cache?.relation;
  if (rel !== "behind" && rel !== "diverged") {
    toastedEpisode = undefined;
    return;
  }
  if (toastedEpisode === rel) {
    return;
  }
  if (isSyncLocked()) {
    return;
  }
  toastedEpisode = rel;
  const message =
    rel === "diverged"
      ? statusWarningPlain("diverged")
      : statusWarningPlain("behind");
  notifySyncQuiet(message);
}

export function syncStatusBarWithRemoteAheadCache(
  lastSync?: Date,
  options?: {
    includeUnconfigured?: boolean;
    includeSyncing?: boolean;
    includeError?: boolean;
  }
): void {
  const bar = getStatusBarState();
  if (bar === "error" && !options?.includeError) {
    return;
  }
  if (bar === "syncing" && !options?.includeSyncing) {
    return;
  }
  if (bar === "unconfigured" && !options?.includeUnconfigured) {
    return;
  }
  if (!isRepoDestinationConfigured()) {
    // Without a destination in settings the remote state is
    // unknowable: never paint OK/not-synced from the last persisted
    // clone snapshot. The gear state routes clicks to setup.
    updateStatusBar("unconfigured");
    return;
  }
  if (cache?.probeError) {
    // The relation below is stale snapshot data: show a non-OK
    // state carrying the failure instead of painting from it.
    updateStatusBar("not-synced", lastSync, cache.probeError);
    return;
  }
  const rel = cache?.relation;
  if (rel === "behind" || rel === "diverged") {
    updateStatusBar(
      "behind",
      lastSync,
      rel === "diverged" ? statusWarningPlain("diverged") : statusWarningPlain("behind")
    );
    return;
  }
  if (rel === "ahead" || rel === "empty" || getLocalDiffersCache() !== false) {
    updateStatusBar("not-synced", lastSync);
    return;
  }
  if (rel === "equal") {
    updateStatusBar("ok", lastSync);
  }
}

export async function onSyncLockReleased(
  context: vscode.ExtensionContext
): Promise<void> {
  const bar = getStatusBarState();
  if (bar !== "syncing" && bar !== "error" && bar !== "unconfigured") {
    const syncState = await loadSyncState(context);
    const lastSync = syncState
      ? new Date(syncState.lastSyncTimestamp)
      : undefined;
    syncStatusBarWithRemoteAheadCache(lastSync);
  }
  await maybeToastRemoteAhead();
}

export function startRemoteAheadWatch(context: vscode.ExtensionContext): void {
  stopRemoteAheadWatch();
  void probeRemoteAhead(context);
  timer = setInterval(() => {
    void probeRemoteAhead(context);
  }, REMOTE_AHEAD_INTERVAL_MS);
}

export function stopRemoteAheadWatch(): void {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
}

async function cloneGitExists(clonePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(path.join(clonePath, ".git"));
    return st.isDirectory() || st.isFile();
  } catch {
    return false;
  }
}

async function refreshSidebarSafe(): Promise<void> {
  const { refreshSidebar } = await import("./sidebar/index.js");
  refreshSidebar();
}
