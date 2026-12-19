import * as fs from "node:fs/promises";
import * as path from "node:path";
import type * as vscode from "vscode";
import { getLogger } from "./diagnostics.js";
import {
  isSkillArtifactSegment,
  resolveSyncRoots,
} from "./paths.js";
import {
  collectSkillFileEntries,
  isDisposableSkillWorkspace,
  isSkillCreatorWorkspaceDir,
  listMissingSnapshotFiles,
  mergeAllArtifactSources,
  mergeMissingFromSnapshot,
  safeWorkspaceSkillName,
  snapshotFullyMergedInto,
  workspaceSkillTarget,
} from "./skill-artifact-promote.js";

export {
  findPromoteSource,
  isDisposableSkillWorkspace,
  isSkillCreatorWorkspaceDir,
  mergeMissingFromSnapshot,
} from "./skill-artifact-promote.js";

export interface SkillArtifactMigrationResult {
  promoted: Array<{ from: string; to: string }>;
  removed: string[];
  /** `skills/<name>` dirs that received recovered/merged content and must be published. */
  recoveredSkillDirs: string[];
}

/**
 * Promote skill-creator workspace snapshots to real skill folders and delete
 * disposable eval artifacts so Cursor no longer registers skills named
 * "skill-snapshot".
 *
 * Safety rules:
 * - Always merge-missing from artifact sources into the real skill before any rm.
 * - Always remove `skill-snapshot` / `skill-*-backup` dirs (Cursor names skills
 *   after the parent of SKILL.md — leaving those dirs registers "skill-snapshot").
 * - Only delete whole workspaces when disposable (artifact dirs only; no files
 *   at root, no iteration/eval/outputs/other dirs). Active forge workspaces keep
 *   iteration/eval trees and root files.
 * - Top-level `skills/skill-snapshot/` is relocated under
 *   `skills/_orphaned-snapshots/recovered-<ts>/`, never destroyed.
 */
export async function migrateSkillSyncArtifacts(
  dotCursorRoot: string
): Promise<SkillArtifactMigrationResult> {
  const promoted: Array<{ from: string; to: string }> = [];
  const removed: string[] = [];
  const recoveredSkillDirs: string[] = [];
  const skillsRoot = path.join(dotCursorRoot, "skills");

  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(skillsRoot, { withFileTypes: true });
  } catch {
    return { promoted, removed, recoveredSkillDirs };
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const dirPath = path.join(skillsRoot, entry.name);
    const relDir = path.posix.join("skills", entry.name);

    if (isSkillArtifactSegment(entry.name)) {
      const recoveredRel = await relocateOrphanedArtifactDir(skillsRoot, entry.name);
      if (recoveredRel) {
        removed.push(relDir);
        recoveredSkillDirs.push(recoveredRel);
      }
      continue;
    }

    if (entry.name.endsWith("-workspace")) {
      if (!(await isSkillCreatorWorkspaceDir(dirPath))) {
        continue;
      }

      const baseName = safeWorkspaceSkillName(entry.name);
      const targetDir = baseName
        ? await workspaceSkillTarget(skillsRoot, entry.name)
        : undefined;
      let fullyMerged = false;
      if (baseName && targetDir) {
        const targetRel = path.posix.join("skills", baseName);
        const mergedFrom = await mergeAllArtifactSources(dirPath, targetDir);
        for (const sourceName of mergedFrom) {
          promoted.push({
            from: path.posix.join(relDir, sourceName),
            to: targetRel,
          });
        }
        if (mergedFrom.length > 0) {
          recoveredSkillDirs.push(targetRel);
        }
        fullyMerged = await workspaceArtifactsFullyMerged(dirPath, targetDir);
      }

      if (!fullyMerged) {
        // Never destroy unmerged content: when the merge was refused
        // (unsafe workspace name, junctioned target) or left publishable
        // files uncopied, the artifact dirs hold the only copies. Keep the
        // workspace in place; the next run retries after the block is
        // resolved, and merge-missing makes the retry idempotent.
        if (await workspaceHasArtifactDirs(dirPath)) {
          getLogger().appendLine(
            `[${new Date().toISOString()}] Skill artifact migrate: keeping ${relDir} — snapshot content is not fully merged into the live skill`
          );
        }
        continue;
      }

      if (await isDisposableSkillWorkspace(dirPath)) {
        await fs.rm(dirPath, { recursive: true, force: true });
        removed.push(relDir);
      } else {
        // Keep active forge workspaces (iteration-*, root files, fixtures), but
        // always strip snapshot/backup dirs so Cursor stops listing skill-snapshot.
        await removeArtifactSegmentDirs(dirPath, relDir, removed);
      }
      continue;
    }

    await removeNestedArtifactDirs(dirPath, relDir, removed, recoveredSkillDirs);
  }

  return {
    promoted,
    removed,
    recoveredSkillDirs: [...new Set(recoveredSkillDirs)],
  };
}

/** Run migration against the live `~/.cursor` root and log any changes. */
export async function migrateAndLogSkillArtifacts(
  dotCursorRoot?: string
): Promise<SkillArtifactMigrationResult> {
  const root = dotCursorRoot ?? resolveSyncRoots().dotCursor;
  const result = await migrateSkillSyncArtifacts(root);
  const logger = getLogger();

  if (
    result.promoted.length === 0 &&
    result.removed.length === 0 &&
    result.recoveredSkillDirs.length === 0
  ) {
    return result;
  }

  for (const item of result.promoted) {
    logger.appendLine(
      `[${new Date().toISOString()}] Skill artifact migrate: promoted ${item.from} → ${item.to}`
    );
  }
  for (const rel of result.removed) {
    logger.appendLine(
      `[${new Date().toISOString()}] Skill artifact migrate: removed ${rel}`
    );
  }
  for (const rel of result.recoveredSkillDirs) {
    logger.appendLine(
      `[${new Date().toISOString()}] Skill artifact migrate: recovered ${rel}`
    );
  }
  logger.appendLine(
    `[${new Date().toISOString()}] Skill artifact migrate: ${result.promoted.length} promoted, ${result.removed.length} removed, ${result.recoveredSkillDirs.length} recovered`
  );

  return result;
}

/**
 * Publish recovered skill files and delete only skill-creator artifact keys
 * from the remote in one write. Never uploads unrelated settings.
 */
/**
 * Publish recovered skill files on the next Push (clone extra-delete).
 * Remote Git Data / Gist writes were removed in 2.0.
 */
export async function purgeRemoteSkillArtifacts(
  _context: vscode.ExtensionContext,
  _migration?: SkillArtifactMigrationResult
): Promise<number> {
  return 0;
}

/** Artifact segment dirs a workspace merge draws from (same filter as the merge). */
async function listWorkspaceArtifactDirs(workspaceDir: string): Promise<string[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(workspaceDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && isSkillArtifactSegment(entry.name))
    .map((entry) => entry.name);
}

async function workspaceHasArtifactDirs(workspaceDir: string): Promise<boolean> {
  return (await listWorkspaceArtifactDirs(workspaceDir)).length > 0;
}

/**
 * Post-merge completeness for every artifact source of the workspace:
 * true only when no publishable snapshot file is still missing at the
 * live skill. Anything less means deletion would destroy the only copy.
 */
async function workspaceArtifactsFullyMerged(
  workspaceDir: string,
  targetDir: string
): Promise<boolean> {
  for (const name of await listWorkspaceArtifactDirs(workspaceDir)) {
    if (!(await snapshotFullyMergedInto(path.join(workspaceDir, name), targetDir))) {
      return false;
    }
  }
  return true;
}

async function removeArtifactSegmentDirs(
  parentDir: string,
  relParentDir: string,
  removed: string[]
): Promise<void> {
  let children: import("node:fs").Dirent[];
  try {
    children = await fs.readdir(parentDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const child of children) {
    if (!child.isDirectory() || !isSkillArtifactSegment(child.name)) {
      continue;
    }
    const abs = path.join(parentDir, child.name);
    await fs.rm(abs, { recursive: true, force: true });
    removed.push(path.posix.join(relParentDir, child.name));
  }
}

async function removeNestedArtifactDirs(
  skillDir: string,
  relSkillDir: string,
  removed: string[],
  recoveredSkillDirs: string[]
): Promise<void> {
  let children: import("node:fs").Dirent[];
  try {
    children = await fs.readdir(skillDir, { withFileTypes: true });
  } catch {
    return;
  }

  let mergedAny = false;
  for (const child of children) {
    if (!child.isDirectory() || !isSkillArtifactSegment(child.name)) {
      continue;
    }
    const abs = path.join(skillDir, child.name);
    const copied = await mergeMissingFromSnapshot(abs, skillDir);
    if (copied > 0) {
      mergedAny = true;
    }
    // Delete only when the merge is verifiably complete for this dir:
    // a publishable file still missing at the live skill (junction-blocked
    // or failed copy) means the artifact holds the only copy.
    if (await snapshotFullyMergedInto(abs, skillDir)) {
      await fs.rm(abs, { recursive: true, force: true });
      removed.push(path.posix.join(relSkillDir, child.name));
    } else {
      getLogger().appendLine(
        `[${new Date().toISOString()}] Skill artifact migrate: keeping ${path.posix.join(relSkillDir, child.name)} — snapshot content is not fully merged into the live skill`
      );
    }
  }
  if (mergedAny) {
    recoveredSkillDirs.push(relSkillDir);
  }
}

/**
 * Move top-level artifact-named dirs (e.g. skills/skill-snapshot) to a unique
 * recovered path Cursor will not register as "skill-snapshot".
 */
/**
 * Remove symlinks/junctions and hard-linked files under `dir` before the
 * tree joins the published skill space. A relocated symlink would sit inside
 * a synced tree and trip the enumeration link guard (every push refused);
 * a relocated hard-linked file would publish content that hard-link
 * protection deliberately keeps out of skills. Neither removal destroys
 * content: symlink targets and the other hard-link paths are untouched.
 */
async function stripLinksBeforeRelocate(dir: string): Promise<void> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      await fs.rm(full, { force: true });
      continue;
    }
    if (entry.isDirectory()) {
      await stripLinksBeforeRelocate(full);
      continue;
    }
    if (entry.isFile()) {
      try {
        const st = await fs.lstat(full);
        if (st.isSymbolicLink() || (typeof st.nlink === "number" && st.nlink > 1)) {
          await fs.rm(full, { force: true });
        }
      } catch {
        // Unreadable entries stay: the enumeration decides them later.
      }
    }
  }
}

async function relocateOrphanedArtifactDir(
  skillsRoot: string,
  entryName: string
): Promise<string | undefined> {
  const src = path.join(skillsRoot, entryName);
  const stamp = Date.now();
  const recoveredName = `recovered-${stamp}`;
  const recoveredRel = path.posix.join(
    "skills",
    "_orphaned-snapshots",
    recoveredName
  );
  const dest = path.join(skillsRoot, "_orphaned-snapshots", recoveredName);
  try {
    await stripLinksBeforeRelocate(src);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.rename(src, dest);
    return recoveredRel;
  } catch (err) {
    const logger = getLogger();
    const msg = err instanceof Error ? err.message : String(err);
    logger.appendLine(
      `[${new Date().toISOString()}] Skill artifact migrate: failed to relocate ${entryName}: ${msg}`
    );
    return undefined;
  }
}

export interface PredictedSkillFile {
  /** Posix path relative to `~/.cursor` (`skills/...`). */
  relativePath: string;
  sourceAbs: string;
}

export interface SkillForgeSyncDelta {
  /** Files migration would add under the live skill tree. */
  added: PredictedSkillFile[];
  /** `skills/<dir>` prefixes migration would delete entirely. */
  removedRelativePrefixes: string[];
}

/**
 * What {@link migrateSkillSyncArtifacts} would add and drop, without writing.
 * Relocated orphan snapshots use a stable dry-run folder name; only the
 * count of those files matters to the sidebar.
 */
export async function predictSkillForgeSyncDelta(
  dotCursorRoot: string
): Promise<SkillForgeSyncDelta> {
  const skillsRoot = path.join(dotCursorRoot, "skills");
  const added: PredictedSkillFile[] = [];
  const removedRelativePrefixes: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(skillsRoot, { withFileTypes: true });
  } catch {
    return { added, removedRelativePrefixes };
  }
  let recoverIndex = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      continue;
    }
    const dirPath = path.join(skillsRoot, entry.name);
    if (isSkillArtifactSegment(entry.name)) {
      const files = await listRegularFiles(dirPath);
      for (const abs of files) {
        const relInside = path.relative(dirPath, abs).split(path.sep).join("/");
        added.push({
          relativePath: `skills/_orphaned-snapshots/recover-dry-run/${recoverIndex}/${relInside}`,
          sourceAbs: abs,
        });
      }
      recoverIndex += 1;
      continue;
    }
    if (entry.name.endsWith("-workspace")) {
      if (!(await isSkillCreatorWorkspaceDir(dirPath))) {
        continue;
      }
      const baseName = safeWorkspaceSkillName(entry.name);
      const targetDir = baseName
        ? await workspaceSkillTarget(skillsRoot, entry.name)
        : undefined;
      if (baseName && targetDir) {
        const sources = await listWorkspaceArtifactDirs(dirPath);
        for (const sourceName of sources) {
          const missing = await listMissingSnapshotFiles(
            path.join(dirPath, sourceName),
            targetDir
          );
          for (const item of missing) {
            added.push({
              relativePath: `skills/${baseName}/${item.relativePath}`,
              sourceAbs: item.sourceAbs,
            });
          }
        }
      }
      // Mirror the real migration: the workspace is deleted only when the
      // merge would be complete. Absent-but-copyable files count as merged
      // here because the prediction describes the post-merge state.
      let wouldFullyMerge = false;
      if (baseName && targetDir) {
        wouldFullyMerge = true;
        for (const sourceName of await listWorkspaceArtifactDirs(dirPath)) {
          if (
            !(await snapshotFullyMergedInto(path.join(dirPath, sourceName), targetDir, {
              assumeCopyableMissing: true,
            }))
          ) {
            wouldFullyMerge = false;
            break;
          }
        }
      }
      if ((await isDisposableSkillWorkspace(dirPath)) && wouldFullyMerge) {
        removedRelativePrefixes.push(`skills/${entry.name}`);
      }
      continue;
    }
    let children: import("node:fs").Dirent[];
    try {
      children = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (
        child.isSymbolicLink() ||
        !child.isDirectory() ||
        !isSkillArtifactSegment(child.name)
      ) {
        continue;
      }
      const missing = await listMissingSnapshotFiles(
        path.join(dirPath, child.name),
        dirPath
      );
      for (const item of missing) {
        added.push({
          relativePath: `skills/${entry.name}/${item.relativePath}`,
          sourceAbs: item.sourceAbs,
        });
      }
    }
  }
  return { added, removedRelativePrefixes };
}

async function listRegularFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Nested artifact segments exist on disk after relocation but the
      // enumeration excludes them: counting them would overstate the keys.
      if (isSkillArtifactSegment(entry.name)) {
        continue;
      }
      results.push(...(await listRegularFiles(full)));
    } else if (entry.isFile()) {
      try {
        const st = await fs.lstat(full);
        if (
          st.isSymbolicLink() ||
          !st.isFile() ||
          (typeof st.nlink === "number" && st.nlink > 1)
        ) {
          continue;
        }
      } catch {
        continue;
      }
      results.push(full);
    }
  }
  return results;
}
