import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { getToken } from "./auth.js";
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
import {
  hashCloneSyncFiles,
  hashCloneSyncFilesDetailed,
  hashCursorSyncFilesWithFailures,
} from "./sync-copy.js";
import { resolveSyncRoots } from "./paths.js";
import { syncKeyToAbsolutePaths } from "./sync-local-deletes.js";
import {
  canonicalSkillSegmentKey,
  partitionShadowBlockedKeys,
} from "./sync-skill-folders.js";

export { partitionShadowBlockedKeys };
import {
  hasMalformedSyncKeySegment,
  platformFoldsCase,
} from "./sync-prefixes.js";
import { agentStoreIsCanonicalSkillsRoot } from "./agent-store.js";
import { removePathResolvingLocks } from "./path-lock-recovery.js";
import { t } from "./sidebar/i18n.js";
import { enumerateActiveHostWithCompleteness } from "./host-profile.js";
import {
  listHashDiffs,
} from "./cursor-differs.js";
import type { SyncKeyPreviewEntry } from "./sync-key-picker.js";

export const STATUS_PREVIEW_KINDS = ["local", "incoming", "localOnly", "diverged"] as const;

export type StatusPreviewKind = (typeof STATUS_PREVIEW_KINDS)[number];

export function isStatusPreviewKind(value: string | undefined): value is StatusPreviewKind {
  return (STATUS_PREVIEW_KINDS as readonly string[]).includes(value ?? "");
}

/** Preview refused because the evidence is partial. Carries the
 *  divergent-shadow count so the panel can offer the resolution action
 *  instead of only describing the blockage. */
export class PreviewUnavailableError extends Error {
  readonly shadowBlockedCount: number;
  constructor(message: string, shadowBlockedCount: number) {
    super(message);
    this.name = "PreviewUnavailableError";
    this.shadowBlockedCount = shadowBlockedCount;
  }
}

type CloneDetailedHashes = {
  checksums: Record<string, string>;
  unreadableKeys: string[];
  missingEntryKeys: string[];
};

/** Shadow skill keys the remote still holds (the Push-guard predicate,
 *  shared by the preview gate and the resolution action). */
export function computeShadowBlockedKeys(
  shadowedSkillKeys: readonly string[] | undefined,
  cloneDetailed: CloneDetailedHashes
): string[] {
  if (!shadowedSkillKeys || shadowedSkillKeys.length === 0) {
    return [];
  }
  const cloneHeldKeys = new Set([
    ...Object.keys(cloneDetailed.checksums),
    ...cloneDetailed.unreadableKeys,
    ...cloneDetailed.missingEntryKeys,
  ]);
  // Mirror the Push guard (sync-copy.ts): exact, case-folding-platform
  // whole-key fold, and structural `skills`-segment fold everywhere.
  const foldKey = (key: string): string =>
    platformFoldsCase() ? key.toLowerCase() : key;
  const cloneHeldFolded = new Set([...cloneHeldKeys].map(foldKey));
  const cloneHeldStructural = new Set(
    [...cloneHeldKeys].map(canonicalSkillSegmentKey)
  );
  return shadowedSkillKeys.filter(
    (key) =>
      cloneHeldKeys.has(key) ||
      cloneHeldFolded.has(foldKey(key)) ||
      cloneHeldStructural.has(canonicalSkillSegmentKey(key))
  );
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
    // No destination in settings: the remote state is unknowable.
    // Returning an empty diff here made a deleted settings file
    // present the last clone snapshot as current remote truth.
    throw new PreviewUnavailableError(
      `${t("previewUnavailable")}: ${t("previewNotConfigured")}.`,
      0
    );
  }
  const token = await getToken(context).catch(() => undefined);
  if (!token) {
    throw new PreviewUnavailableError(
      `${t("previewUnavailable")}: ${t("previewTokenMissing")}.`,
      0
    );
  }
  if (getRemoteAheadCache()?.probeError) {
    // The last remote check failed: diffing against the clone now
    // would present a stale snapshot as current remote truth.
    throw new PreviewUnavailableError(
      `${t("previewUnavailable")}: ${t("previewProbeFailed")}.`,
      0
    );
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
  // One roots snapshot for the whole preview: enumeration and the
  // oversized path mapping below must agree on the canonical skills
  // source (resolving twice could flip if the store mounts between).
  const previewRoots = resolveSyncRoots();
  const enumeration = await enumerateActiveHostWithCompleteness(previewRoots);
  const cloneDetailed = await hashCloneSyncFilesDetailed(clonePath, basePath);
  const cloneHashes = cloneDetailed.checksums;
  const cloneChecksumContext = { clonePath, basePath };
  const cloneHeldKeys = new Set([
    ...Object.keys(cloneHashes),
    ...cloneDetailed.unreadableKeys,
    ...cloneDetailed.missingEntryKeys,
  ]);
  const shadowBlockedAll = computeShadowBlockedKeys(
    enumeration.shadowedSkillKeys,
    cloneDetailed
  );
  const { checksums: localHashes, failures } =
    await hashCursorSyncFilesWithFailures(
      enumeration.entries,
      previewRoots,
      cloneChecksumContext
    );
  // Only divergent shadow keys with NO successfully hashed agent-store
  // counterpart block the preview (mirroring the Push guard): their
  // mirror-deletion would publish a loss. Keys the store also holds
  // are published from the store by Push, so a divergent shadow copy
  // alone must not make the preview unavailable forever after a
  // successful Push.
  const shadowBlocked = partitionShadowBlockedKeys(
    shadowBlockedAll,
    Object.keys(localHashes)
  ).missingStoreCounterpart;
  // Predicate matches the Push guard exactly (`startsWith(prefix + "/")`
  // over clone keys). The KEY SET differs deliberately: preview uses
  // the sync-set-filtered held keys (hashes + unreadable + missing),
  // Push the full clone index — a prefix holding ONLY foreign keys
  // blocks Push but shows a normal diff here. That direction is
  // safe (preview under-warns, Push still refuses), so it is
  // documented rather than aligned.
  const absentBlocked = (enumeration.absentPrefixes ?? []).filter((prefix) =>
    [...cloneHeldKeys].some((key) => key.startsWith(`${prefix}/`))
  );
  // Case-folded path comparison on case-folding platforms like the
  // Push guard. Count DISTINCT oversized paths, not keys: two clone
  // keys mapping to one oversized local file are one blocked file.
  const foldPath = (p: string): string =>
    platformFoldsCase() ? p.toLowerCase() : p;
  const oversizedFolded = new Set(
    (enumeration.oversizedPaths ?? []).map(foldPath)
  );
  const oversizedBlockedPaths = new Set<string>();
  for (const key of cloneHeldKeys) {
    for (const abs of syncKeyToAbsolutePaths(key, previewRoots)) {
      const folded = foldPath(abs);
      if (oversizedFolded.has(folded)) {
        oversizedBlockedPaths.add(folded);
      }
    }
  }
  const oversizedBlocked = oversizedBlockedPaths.size;
  if (
    failures.length > 0 ||
    enumeration.incompleteDirs.length > 0 ||
    cloneDetailed.degraded ||
    cloneDetailed.unreadableKeys.length > 0 ||
    cloneDetailed.missingEntryKeys.length > 0 ||
    absentBlocked.length > 0 ||
    oversizedBlocked > 0 ||
    shadowBlocked.length > 0
  ) {
    // Partial evidence on either side would report skipped clone-held
    // keys as removed/added and inflate counts; surface an error state
    // instead (the panel renders thrown errors) and name only the
    // problems that actually fired — zero-count parts would drown the
    // actionable one (e.g. a lone shadow divergence).
    const parts = [
      failures.length > 0
        ? t("previewHashFailures", { n: failures.length })
        : null,
      enumeration.incompleteDirs.length > 0
        ? t("previewSkippedPaths", { n: enumeration.incompleteDirs.length })
        : null,
      cloneDetailed.degraded ? t("previewCloneDegraded") : null,
      cloneDetailed.unreadableKeys.length > 0
        ? t("previewCloneUnreadable", { n: cloneDetailed.unreadableKeys.length })
        : null,
      cloneDetailed.missingEntryKeys.length > 0
        ? t("previewCloneMissingEntry", {
            n: cloneDetailed.missingEntryKeys.length,
          })
        : null,
      oversizedBlocked > 0
        ? t("previewOversizedBlocked", { n: oversizedBlocked })
        : null,
      absentBlocked.length > 0
        ? t("previewAbsentRoots", { prefixes: absentBlocked.join(", ") })
        : null,
      shadowBlocked.length > 0
        ? t("previewShadowBlocked", { n: shadowBlocked.length })
        : null,
      shadowBlocked.length > 0 ? t("previewShadowResolveHint") : null,
    ].filter((part): part is string => part !== null);
    throw new PreviewUnavailableError(
      `${t("previewUnavailable")}: ${parts.join("; ")}.`,
      shadowBlocked.length
    );
  }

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

/**
 * Absolute shadow path for a skills sync key, or undefined when the
 * key is not a well-formed `skills/**` key. Segment casing below
 * `skills/` is preserved (on-disk shadow spelling); containment under
 * `<dotCursor>/skills` is enforced by the caller-visible shape here.
 */
export function shadowAbsForKey(
  key: string,
  dotCursor: string
): string | undefined {
  const segments = key.split("/");
  const skillsIdx = segments.findIndex(
    (seg) => seg.toLowerCase() === "skills"
  );
  if (skillsIdx < 0) {
    return undefined;
  }
  const rest = segments.slice(skillsIdx + 1);
  if (rest.length === 0 || rest.some((seg) => hasMalformedSyncKeySegment(seg))) {
    return undefined;
  }
  return path.join(dotCursor, "skills", ...rest);
}

/**
 * Delete the divergent shadow skill files for `keys` and prune the
 * skill folders they empty (a missing folder is a real deletion for
 * sync; an empty one would be refilled from the clone as "vacant").
 * Symlinks are unlinked, never followed; directories are never
 * deleted recursively here. Returns per-key outcomes for reporting.
 */
export async function removeDivergentShadowFiles(
  keys: readonly string[],
  dotCursor: string
): Promise<{ removed: string[]; failed: string[] }> {
  const skillsRoot = path.join(dotCursor, "skills");
  const removed: string[] = [];
  const failed: string[] = [];
  for (const key of keys) {
    const abs = shadowAbsForKey(key, dotCursor);
    if (!abs) {
      failed.push(key);
      continue;
    }
    const rel = path.relative(skillsRoot, abs);
    if (
      rel === "" ||
      rel === ".." ||
      rel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rel)
    ) {
      failed.push(key);
      continue;
    }
    let stat;
    try {
      stat = await fs.lstat(abs);
    } catch {
      // Already gone (concurrent cleanup, manual removal): resolved.
      removed.push(key);
      continue;
    }
    if (stat.isDirectory()) {
      failed.push(key);
      continue;
    }
    try {
      await removePathResolvingLocks(abs);
    } catch {
      failed.push(key);
      continue;
    }
    removed.push(key);
    // Prune folders emptied by this deletion, up to (not including)
    // the skills root itself.
    let dir = path.dirname(abs);
    while (dir !== skillsRoot && dir.startsWith(skillsRoot + path.sep)) {
      let entries: string[];
      try {
        // Never prune through (or remove) a linked folder: the prune
        // only reclaims plain directories the deletions emptied.
        if ((await fs.lstat(dir)).isSymbolicLink()) {
          break;
        }
        entries = await fs.readdir(dir);
      } catch {
        break;
      }
      if (entries.length > 0) {
        break;
      }
      try {
        await fs.rmdir(dir);
      } catch {
        break;
      }
      dir = path.dirname(dir);
    }
  }
  return { removed, failed };
}

/**
 * User-invoked resolution for the shadow-divergence Push block: the
 * agent store is canonical, so divergent shadow copies in
 * `~/.cursor/skills` are stale duplicates — but only where the store
 * holds its own copy. Blocked keys with no store counterpart exist
 * solely in the shadow and the remote; removing the shadow copy
 * would let the next Push mirror-delete the remote one too, so they
 * are kept and the user is told to Pull first (which imports the
 * remote copy into the store and unblocks a later resolution).
 * Returns true when at least one file was removed (callers refresh).
 */
export async function resolveDivergentShadowSkills(
  context: vscode.ExtensionContext
): Promise<boolean> {
  const identity = await loadRepoIdentity(context);
  if (!identity) {
    return false;
  }
  const roots = resolveSyncRoots();
  if (
    !roots.agentStoreFiles ||
    roots.agentStoreBlocked === true ||
    !agentStoreIsCanonicalSkillsRoot(roots)
  ) {
    void vscode.window.showWarningMessage(t("shadowResolveUnavailable"));
    return false;
  }
  const clonePath = getSyncClonePath(context);
  const basePath = await resolveReadableCloneBasePath(
    clonePath,
    identity.basePath
  );
  const enumeration = await enumerateActiveHostWithCompleteness(roots);
  const cloneDetailed = await hashCloneSyncFilesDetailed(clonePath, basePath);
  const keys = computeShadowBlockedKeys(
    enumeration.shadowedSkillKeys,
    cloneDetailed
  );
  if (keys.length === 0) {
    void vscode.window.showInformationMessage(t("shadowResolveNone"));
    return false;
  }
  const { deletable, missingStoreCounterpart } = partitionShadowBlockedKeys(
    keys,
    enumeration.entries.map((entry) => entry.relativeSyncKey)
  );
  if (deletable.length === 0) {
    void vscode.window.showWarningMessage(
      t("shadowResolvePullFirst", { n: missingStoreCounterpart.length })
    );
    return false;
  }
  const choice = await vscode.window.showWarningMessage(
    t("shadowResolveConfirmTitle"),
    {
      modal: true,
      detail:
        missingStoreCounterpart.length > 0
          ? t("shadowResolveConfirmDetailPartial", {
              n: deletable.length,
              m: missingStoreCounterpart.length,
            })
          : t("shadowResolveConfirmDetail", { n: deletable.length }),
    },
    t("shadowResolveConfirmOk")
  );
  if (choice !== t("shadowResolveConfirmOk")) {
    return false;
  }
  const { removed, failed } = await removeDivergentShadowFiles(
    deletable,
    roots.dotCursor
  );
  if (removed.length > 0) {
    void vscode.window.showInformationMessage(
      t("shadowResolveDone", { n: removed.length })
    );
  }
  if (failed.length > 0) {
    void vscode.window.showErrorMessage(
      t("shadowResolveFailed", { n: failed.length })
    );
  }
  if (missingStoreCounterpart.length > 0) {
    void vscode.window.showWarningMessage(
      t("shadowResolvePullFirst", { n: missingStoreCounterpart.length })
    );
  }
  return removed.length > 0;
}

export async function showStatusPreview(
  context: vscode.ExtensionContext,
  kind: StatusPreviewKind
): Promise<void> {
  const { openStatusPreviewPanel } = await import("./status-preview-panel.js");
  await openStatusPreviewPanel(context, kind);
}
