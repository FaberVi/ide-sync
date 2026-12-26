import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { t } from "./sidebar/i18n.js";
import { resolveSyncRoots } from "./paths.js";
import { pathIsInsideDirectory } from "./rollback.js";
import {
  getSyncClonePath,
  readRepoIdentity,
  resolveReadableCloneBasePath,
} from "./sync-clone.js";
import { cloneAbsForSyncKey, cloneBaseAbs } from "./sync-copy.js";
import { syncKeyToAbsolutePaths } from "./sync-local-deletes.js";
import { activeHostKind, activeHostScopeRoots } from "./host-profile.js";
import type { FileChangeKind } from "./cursor-differs.js";

export type SyncKeyPreviewChange =
  | FileChangeKind
  | "incoming"
  | "created"
  | "updated"
  | "deleted";

export type SyncKeyPreviewEntry = {
  syncKey: string;
  change?: SyncKeyPreviewChange;
};

export function syncKeyChangeLabel(
  change: SyncKeyPreviewChange | undefined
): string | undefined {
  if (!change) {
    return undefined;
  }
  const key =
    change === "added"
      ? "fileChangeAdded"
      : change === "removed"
        ? "fileChangeRemoved"
        : change === "incoming"
          ? "fileChangeIncoming"
          : change === "created"
            ? "historyActionCreated"
            : change === "updated"
              ? "historyActionUpdated"
                : change === "deleted"
                  ? "historyActionDeleted"
                  : "fileChangeModified";
  return t(key);
}

/** CSS tone for status-preview row labels (matches summary count chips). */
export function syncKeyChangeTone(
  change: SyncKeyPreviewChange | undefined
): string | undefined {
  if (!change) {
    return undefined;
  }
  if (change === "added" || change === "created") {
    return "added";
  }
  if (change === "removed" || change === "deleted") {
    return "removed";
  }
  if (change === "updated") {
    return "incoming";
  }
  if (change === "incoming") {
    return "incoming";
  }
  return "modified";
}

function isConfinedSyncPath(candidate: string, roots: readonly string[]): string | undefined {
  const resolved = path.resolve(candidate);
  if (!roots.some((root) => pathIsInsideDirectory(resolved, root))) {
    return undefined;
  }
  return resolved;
}

/** Local Cursor file first, then the same path inside the sync clone. */
export function syncKeyOpenCandidates(
  syncKey: string,
  roots: {
    cursorUser: string;
    dotCursor: string;
    agentStoreFiles?: string;
    agentStoreSkillsCanonical?: boolean;
  },
  clone?: { clonePath: string; basePath: string }
): string[] {
  if (syncKey.split("/").includes("..")) {
    return [];
  }
  // Host-scoped roots only (cursor host returns its roots from
  // activeHostScopeRoots): unconditional cursor roots would widen the
  // perimeter on Devin/Antigravity.
  let allowed: string[] = [];
  try {
    allowed = [...activeHostScopeRoots()];
  } catch {
    // Layout resolution failed: on scoped hosts there is no safe
    // fallback perimeter (cursor roots would wrongly admit
    // cursor-user candidates); only the cursor host falls back to
    // them. Unsupported hosts get NO fallback either: opening
    // ~/.cursor files is outside every supported perimeter there.
    let host: string | undefined;
    try {
      host = activeHostKind();
    } catch {
      host = undefined;
    }
    allowed = host === "cursor" ? [roots.cursorUser, roots.dotCursor] : [];
  }
  if (clone) {
    try {
      allowed.push(cloneBaseAbs(clone.clonePath, clone.basePath));
    } catch {
      // Unsafe basePath (traversal segments): clone candidates are refused
      // below as well; local candidates still apply.
    }
  }
  const raw: string[] = [];
  try {
    // The single canonical skill copy is openable (agent store while
    // cloud sync holds skills there, otherwise ~/.cursor), confined by
    // the same scope-root check below.
    raw.push(...syncKeyToAbsolutePaths(syncKey, roots, { readOnly: true }));
  } catch {
    // Layout resolution failure: no local candidate.
  }
  if (clone && !syncKey.split("/").some((seg) => seg.includes(":"))) {
    try {
      raw.push(cloneAbsForSyncKey(clone.clonePath, clone.basePath, syncKey));
    } catch {
      // Unsafe sync key (traversal segments): no clone candidate.
    }
  }
  const confined: string[] = [];
  for (const candidate of raw) {
    const safe = isConfinedSyncPath(candidate, allowed);
    if (safe) {
      confined.push(safe);
    }
  }
  return confined;
}

async function showFileInEditor(absolutePath: string): Promise<void> {
  const uri = vscode.Uri.file(absolutePath);
  const options = {
    viewColumn: vscode.ViewColumn.One,
    preview: true,
    preserveFocus: false,
  };
  try {
    await vscode.window.showTextDocument(uri, options);
  } catch {
    await vscode.commands.executeCommand("vscode.open", uri, options);
  }
}

/** Open a listed sync file in the main editor. Falls back to the clone copy. */
export async function openSyncKeyFile(
  syncKey: string,
  context?: vscode.ExtensionContext
): Promise<void> {
  const identity = context ? readRepoIdentity() : undefined;
  const clone =
    context && identity
      ? {
          clonePath: getSyncClonePath(context),
          basePath: await resolveReadableCloneBasePath(
            getSyncClonePath(context),
            identity.basePath
          ),
        }
      : undefined;
  const candidates = syncKeyOpenCandidates(syncKey, resolveSyncRoots(), clone);
  let sawOutsideRoots = false;
  for (const candidate of candidates) {
    let realCandidate: string;
    try {
      // Resolve first, then stat/check/open the REAL path only: stat-ing
      // the lexical candidate first leaves a TOCTOU window where a swap
      // between the two awaits changes what gets opened.
      realCandidate = await fs.realpath(candidate);
      const st = await fs.stat(realCandidate);
      if (!st.isFile()) {
        continue;
      }
    } catch {
      continue;
    }
    // Realpath confinement for existing files: a junction inside a synced
    // folder must not let the picker open targets outside the roots. The
    // checked real path is the one opened (no lexical re-resolution gap).
    let confined = false;
    try {
      let allowedRoots: string[] = [];
      try {
        allowedRoots = [...activeHostScopeRoots()];
      } catch {
        // Layout resolution failed: on scoped hosts there is no safe
        // fallback perimeter (cursor roots would wrongly admit
        // cursor-user keys); only the cursor host falls back to them.
        const host = activeHostKind();
        allowedRoots =
          host === "devin" || host === "antigravity"
            ? []
            : [resolveSyncRoots().cursorUser, resolveSyncRoots().dotCursor];
      }
      if (clone) {
        try {
          allowedRoots.push(cloneBaseAbs(clone.clonePath, clone.basePath));
        } catch {
          // Unsafe clone basePath: clone candidates were already refused
          // during candidate building; local candidates still apply.
        }
      }
      for (const root of allowedRoots) {
        // Fail closed per root: a root whose realpath cannot be read
        // grants no confinement (a lexical fallback could widen the
        // perimeter through a linked root).
        let realRoot: string;
        try {
          realRoot = await fs.realpath(root);
        } catch {
          continue;
        }
        if (pathIsInsideDirectory(realCandidate, realRoot)) {
          confined = true;
          break;
        }
      }
    } catch {
      continue;
    }
    if (!confined) {
      sawOutsideRoots = true;
      continue;
    }
    try {
      await showFileInEditor(realCandidate);
      return;
    } catch {
      continue;
    }
  }
  void vscode.window.showWarningMessage(
    sawOutsideRoots
      ? t("fileOutsideSyncRoots", { path: syncKey })
      : t("historyFileNotFound", { path: syncKey })
  );
}

