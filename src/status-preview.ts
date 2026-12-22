import type * as vscode from "vscode";
import { loadSyncState } from "./diagnostics.js";
import { ensureExtensionsJsonOnDisk } from "./extensions.js";
import { runGit } from "./git-cli.js";
import {
  listLocalOnlyKeys,
  readOriginTreeSyncKeys,
  syncKeysFromDiffNameOnly,
} from "./pull-confirm.js";
import { getRemoteAheadCache } from "./remote-ahead.js";
import {
  getSyncClonePath,
  loadRepoIdentity,
  resolveReadableCloneBasePath,
} from "./sync-clone.js";
import { hashCloneSyncFiles, hashCursorSyncFiles } from "./sync-copy.js";
import {
  listHashDiffs,
} from "./cursor-differs.js";
import type { SyncKeyPreviewEntry } from "./sync-key-picker.js";

export const STATUS_PREVIEW_KINDS = ["local", "incoming", "localOnly", "diverged"] as const;

export type StatusPreviewKind = (typeof STATUS_PREVIEW_KINDS)[number];

export function isStatusPreviewKind(value: string | undefined): value is StatusPreviewKind {
  return (STATUS_PREVIEW_KINDS as readonly string[]).includes(value ?? "");
}

async function gitDiffSyncKeys(
  clonePath: string,
  basePath: string,
  range: string
): Promise<string[]> {
  const diff = await runGit({
    args: ["diff", "--name-only", range],
    cwd: clonePath,
  });
  return syncKeysFromDiffNameOnly(diff.stdout, basePath);
}

async function listUnpushedEntries(
  clonePath: string,
  basePath: string,
  branch: string
): Promise<SyncKeyPreviewEntry[]> {
  try {
    const keys = await gitDiffSyncKeys(clonePath, basePath, `origin/${branch}...HEAD`);
    return keys.map((syncKey) => ({ syncKey, change: "modified" as const }));
  } catch {
    return [];
  }
}

export async function listStatusPreviewEntries(
  context: vscode.ExtensionContext,
  kind: StatusPreviewKind
): Promise<SyncKeyPreviewEntry[]> {
  const identity = await loadRepoIdentity(context);
  if (!identity) {
    return [];
  }
  const clonePath = getSyncClonePath(context);
  const basePath = await resolveReadableCloneBasePath(
    clonePath,
    identity.basePath
  );
  const originRef = `origin/${identity.branch}`;

  if (kind === "incoming") {
    try {
      const keys = await gitDiffSyncKeys(
        clonePath,
        basePath,
        `HEAD...${originRef}`
      );
      return keys.map((syncKey) => ({
        syncKey,
        change: "incoming" as const,
      }));
    } catch {
      return [];
    }
  }

  if (kind === "diverged") {
    try {
      const diff = await runGit({
        args: ["diff", "--name-only", "HEAD", originRef],
        cwd: clonePath,
      });
      return syncKeysFromDiffNameOnly(diff.stdout, basePath).map((syncKey) => ({
        syncKey,
        change: "modified" as const,
      }));
    } catch {
      return [];
    }
  }

  await ensureExtensionsJsonOnDisk();
  const localHashes = await hashCursorSyncFiles();
  const cloneHashes = await hashCloneSyncFiles(clonePath, basePath);

  if (kind === "localOnly") {
    const syncState = await loadSyncState(context);
    const originKeys = await readOriginTreeSyncKeys({
      clonePath,
      basePath,
      branch: identity.branch,
    });
    const remoteChecksums: Record<string, string> = { ...cloneHashes };
    for (const key of originKeys ?? []) {
      remoteChecksums[key] = remoteChecksums[key] ?? "origin";
    }
    return listLocalOnlyKeys({
      localKeys: Object.keys(localHashes),
      remoteChecksums,
      previousRemoteChecksums: syncState?.localChecksums ?? {},
    }).map((syncKey) => ({ syncKey, change: "added" as const }));
  }

  const diffs: SyncKeyPreviewEntry[] = listHashDiffs(localHashes, cloneHashes);
  if (diffs.length > 0) {
    return diffs;
  }
  const relation = getRemoteAheadCache()?.relation;
  if (relation === "ahead" || relation === "empty") {
    return listUnpushedEntries(clonePath, basePath, identity.branch);
  }
  return diffs;
}

export async function showStatusPreview(
  context: vscode.ExtensionContext,
  kind: StatusPreviewKind
): Promise<void> {
  const { openStatusPreviewPanel } = await import("./status-preview-panel.js");
  await openStatusPreviewPanel(context, kind);
}
