import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type * as vscode from "vscode";
import { getLogger } from "./diagnostics.js";
import {
  clearDirectoryChildren,
  removePathWithRetry,
} from "./remove-path-with-retry.js";

const MAX_BACKUPS = 3;

export interface BackupEntry {
  absolutePath: string;
  backupPath: string;
}

export interface DirectoryRestore {
  absolutePath: string;
  backupPath: string;
}

/** Strip extended-length spellings so containment matches fs.realpath on Windows. */
function stripExtendedLengthPath(p: string): string {
  let r = p.trim();
  if (process.platform !== "win32") {
    return r;
  }
  if (r.startsWith("\\\\?\\")) {
    r = r.slice(4);
    if (r.startsWith("UNC\\")) {
      r = "\\\\" + r.slice(4);
    }
  } else if (r.startsWith("\\\\.\\")) {
    r = r.slice(4);
  }
  return r;
}

function resolveForContainment(p: string): string {
  return path.resolve(stripExtendedLengthPath(p));
}

export function pathIsInsideDirectory(absPath: string, dir: string): boolean {
  const resolvedPath = resolveForContainment(absPath);
  const resolvedDir = resolveForContainment(dir);
  if (resolvedPath === resolvedDir) {
    return true;
  }
  const prefix = resolvedDir.endsWith(path.sep) ? resolvedDir : resolvedDir + path.sep;
  if (process.platform === "win32") {
    return resolvedPath.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return resolvedPath.startsWith(prefix);
}

export function createBackupDirectory(context: vscode.ExtensionContext): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(context.globalStorageUri.fsPath, "backups", timestamp);
}

export async function createBackup(
  context: vscode.ExtensionContext,
  filePaths: string[],
  existingBackupDir?: string
): Promise<{ backupDir: string; entries: BackupEntry[] }> {
  if (filePaths.length === 0) {
    return { backupDir: existingBackupDir ?? "", entries: [] };
  }

  const backupDir = existingBackupDir ?? createBackupDirectory(context);
  await fs.mkdir(backupDir, { recursive: true });

  const entries: BackupEntry[] = [];

  for (const absPath of filePaths) {
    let st: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      st = await fs.lstat(absPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        // File doesn't exist yet, no backup needed
        continue;
      }
      // Fail closed: overwriting a file we could not even inspect would
      // leave a cancel with nothing to restore.
      throw new Error(
        `Backup aborted: cannot access ${absPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!st.isFile()) {
      throw new Error(
        `Backup aborted: ${absPath} is a directory, not a file; back it up as a directory instead`
      );
    }
    // Injective backup name: hash prefix prevents flattening collisions
    // (a--b/c vs a/b--c) from silently overwriting another file's backup.
    const digest = createHash("sha256").update(absPath).digest("hex").slice(0, 12);
    const leaf = path.basename(absPath).replace(/[^A-Za-z0-9._-]/g, "_");
    const backupPath = path.join(backupDir, `${digest}-${leaf}`);
    let copied = false;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3 && !copied; attempt++) {
      try {
        await fs.copyFile(absPath, backupPath);
        copied = true;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          // Vanished between lstat and copy (atomic-save editors): absent
          // now, nothing to back up.
          copied = true;
          break;
        }
        if (attempt < 2) {
          await new Promise((resolve) =>
            setTimeout(resolve, 100 * (attempt + 1) * (attempt + 1))
          );
        }
      }
    }
    if (!copied) {
      // Fail closed: without this entry a later cancel cannot restore the
      // file that is about to be overwritten.
      throw new Error(
        `Backup aborted: cannot copy ${absPath}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
      );
    }
    entries.push({ absolutePath: absPath, backupPath });
  }

  return { backupDir, entries };
}

/**
 * Recursive copy of existing skill folders for Mirror wipe rollback.
 * Missing local dirs are skipped (nothing to restore).
 */
export async function backupSkillDirectories(
  absDirs: string[],
  backupDir: string
): Promise<DirectoryRestore[]> {
  const directoryRestores: DirectoryRestore[] = [];
  if (absDirs.length === 0) {
    return directoryRestores;
  }
  await fs.mkdir(backupDir, { recursive: true });
  const failedDirs: string[] = [];
  for (const absDir of absDirs) {
    const resolved = path.resolve(absDir);
    try {
      const st = await fs.lstat(resolved);
      if (!st.isDirectory()) {
        continue;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        continue;
      }
      // Any other lstat failure (EPERM on a locked folder) means this tree
      // would be wiped without a backup: record it as failed below.
      getLogger().appendLine(
        `[${new Date().toISOString()}] Skill-folder backup cannot inspect ${resolved}: ${err instanceof Error ? err.message : String(err)}`
      );
      failedDirs.push(resolved);
      continue;
    }
    const dest = path.join(
      backupDir,
      "skill-folders",
      path.resolve(absDir).replace(/[<>:"/\\|?*]/g, "--")
    );
    let copied = false;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2 && !copied; attempt++) {
      try {
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.cp(resolved, dest, { recursive: true });
        copied = true;
      } catch (err) {
        lastErr = err;
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
    }
    if (!copied) {
      // Per-directory isolation for the copies already taken, but the
      // caller must learn this folder has NO backup before wiping it.
      getLogger().appendLine(
        `[${new Date().toISOString()}] Skill-folder backup failed for ${resolved} (no rollback entry): ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
      );
      failedDirs.push(resolved);
      continue;
    }
    directoryRestores.push({ absolutePath: resolved, backupPath: dest });
  }
  if (failedDirs.length > 0) {
    throw new Error(
      `Skill folder backup failed for: ${failedDirs.join(", ")} (refusing to wipe folders without a rollback copy)`
    );
  }
  return directoryRestores;
}

/** Copy the backup back into the existing skill directory. The directory itself stays. */
export async function restoreSkillDirectories(
  restores: DirectoryRestore[]
): Promise<DirectoryRestore[]> {
  const logger = getLogger();
  const restored: DirectoryRestore[] = [];
  for (const entry of restores) {
    await fs.mkdir(entry.absolutePath, { recursive: true }).catch(() => undefined);
    let clearFailed = false;
    try {
      await clearDirectoryChildren(entry.absolutePath, (child) =>
        removePathWithRetry(child, { recursive: true })
      );
    } catch (err) {
      // Even after a partial clear failure, attempt the copy back: leaving
      // the live folder emptied is strictly worse than a best-effort cp.
      // But the entry must NOT count as restored: untouched children after
      // the failing one survive the cp merge, so the tree is not the
      // backup. The caller flags partial rollback and still runs
      // file-level rollback/unlinks under this directory.
      clearFailed = true;
      logger.appendLine(
        `[${new Date().toISOString()}] Skill-folder rollback clear failed for ${entry.absolutePath} (copy-back still attempted): ${err instanceof Error ? err.message : String(err)}`
      );
    }
    try {
      await fs.cp(entry.backupPath, entry.absolutePath, { recursive: true });
      if (!clearFailed) {
        restored.push(entry);
      }
    } catch (err) {
      logger.appendLine(
        `[${new Date().toISOString()}] Skill-folder rollback failed for ${entry.absolutePath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  return restored;
}

/** Ensures the parent directory exists and is writable (replaces broken symlinks/junctions). */
export async function ensureParentDirectory(absolutePath: string): Promise<void> {
  const dir = path.dirname(absolutePath);
  try {
    const stat = await fs.lstat(dir);
    if (stat.isSymbolicLink()) {
      try {
        const followed = await fs.stat(dir);
        if (followed.isDirectory()) {
          return;
        }
      } catch {
        // Broken symlink/junction: replace with a real directory.
      }
      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir, { recursive: true });
      return;
    }
    if (stat.isDirectory()) {
      return;
    }
    await fs.unlink(dir);
    await fs.mkdir(dir, { recursive: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      await fs.mkdir(dir, { recursive: true });
      return;
    }
    throw err;
  }
}

/** Returns how many entries were restored; a shortfall means partial rollback. */
export async function rollbackFromBackup(entries: BackupEntry[]): Promise<number> {
  const logger = getLogger();
  let restored = 0;
  let tmpFailed = 0;
  for (const entry of entries) {
    let copied = false;
    try {
      await ensureParentDirectory(entry.absolutePath);
      // Restore via temp+rename: a failed restore must leave the
      // destination untouched (neither new nor torn), never half-copied.
      const tmpPath = `${entry.absolutePath}.tmp`;
      await fs.copyFile(entry.backupPath, tmpPath);
      try {
        await fs.rename(tmpPath, entry.absolutePath);
      } catch (renameErr) {
        if (process.platform === "win32") {
          // Locked destination: fall back to copy-over (still counted only
          // on full success) and clean the temp best-effort.
          await fs.copyFile(tmpPath, entry.absolutePath);
          await fs.unlink(tmpPath).catch(() => undefined);
        } else {
          throw renameErr;
        }
      }
      restored += 1;
      copied = true;
    } catch (err) {
      logger.appendLine(
        `[${new Date().toISOString()}] Rollback failed for ${entry.absolutePath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    // A leftover `.tmp` is not enumeration-excluded and could be published
    // by the next push, so a failed temp unlink counts against THIS entry
    // only when its copy succeeded (never netted against other entries).
    if (copied && (await unlinkIfExists(`${entry.absolutePath}.tmp`)) === "failed") {
      tmpFailed += 1;
    }
  }
  return Math.max(0, restored - tmpFailed);
}

export interface UnlinkCreatedFilesResult {
  /** Files actually unlinked during this rollback. */
  removed: number;
  /** Files already absent (goal state, but not credited as restored). */
  absent: number;
  /** Files that could not be removed (logged per file). */
  failed: number;
}

/** Remove files created in this run (no pre-existing backup) and leftover `.tmp` writes. */
export async function unlinkCreatedFiles(
  paths: string[]
): Promise<UnlinkCreatedFilesResult> {
  let removed = 0;
  let absent = 0;
  let failed = 0;
  for (const absPath of paths) {
    const outcome = await unlinkIfExists(absPath);
    const tmpOutcome = await unlinkIfExists(`${absPath}.tmp`);
    if (outcome === "removed") {
      removed += 1;
    } else if (outcome === "absent") {
      absent += 1;
    } else {
      failed += 1;
    }
    if (tmpOutcome === "failed") {
      failed += 1;
    }
  }
  return { removed, absent, failed };
}

async function unlinkIfExists(
  absPath: string
): Promise<"removed" | "absent" | "failed"> {
  try {
    await fs.unlink(absPath);
    return "removed";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return "absent";
    }
    getLogger().appendLine(
      `[${new Date().toISOString()}] Rollback unlink failed for ${absPath}: ${err instanceof Error ? err.message : String(err)}`
    );
    return "failed";
  }
}

export async function pruneOldBackups(
  context: vscode.ExtensionContext
): Promise<void> {
  const backupsRoot = path.join(context.globalStorageUri.fsPath, "backups");

  let dirs: string[];
  try {
    dirs = await fs.readdir(backupsRoot);
  } catch {
    return;
  }

  dirs.sort();

  if (dirs.length <= MAX_BACKUPS) {
    return;
  }

  const toDelete = dirs.slice(0, dirs.length - MAX_BACKUPS);
  for (const dir of toDelete) {
    try {
      await fs.rm(path.join(backupsRoot, dir), { recursive: true, force: true });
    } catch {}
  }
}
