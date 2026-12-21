import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathCrossesLink } from "./path-link-guard.js";
import { isSkillArtifactSegment } from "./paths.js";
import type { SyncFileEntry } from "./types.js";

const WORKSPACE_SUFFIX = "-workspace";

function isSingleSafeSegment(segment: string): boolean {
  if (!segment || segment === "." || segment === "..") {
    return false;
  }
  if (segment.includes("/") || segment.includes("\\") || segment.includes("\0")) {
    return false;
  }
  // Win32 strips trailing dots and spaces, so `foo.` and `foo ` are `foo`.
  const trimmed =
    process.platform === "win32" ? segment.replace(/[. ]+$/, "") : segment;
  return trimmed === segment && trimmed !== "." && trimmed !== "..";
}

/**
 * Folder name derived from `<name>-workspace`, when `<name>` is one path
 * segment that cannot resolve outside `skills/`.
 */
export function safeWorkspaceSkillName(workspaceName: string): string | undefined {
  if (!workspaceName.endsWith(WORKSPACE_SUFFIX)) {
    return undefined;
  }
  const baseName = workspaceName.slice(0, -WORKSPACE_SUFFIX.length);
  return isSingleSafeSegment(baseName) ? baseName : undefined;
}

/**
 * Absolute directory a workspace would promote into. Undefined when the
 * name escapes `skillsRoot` or any component is a symlink or junction.
 */
export async function workspaceSkillTarget(
  skillsRoot: string,
  workspaceName: string
): Promise<string | undefined> {
  const baseName = safeWorkspaceSkillName(workspaceName);
  if (!baseName) {
    return undefined;
  }
  const root = path.resolve(skillsRoot);
  const target = path.resolve(root, baseName);
  const relative = path.relative(root, target);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).includes("..")
  ) {
    return undefined;
  }
  try {
    if (await pathCrossesLink(target, root)) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return target;
}

/** Regular file that is not a symlink and not a hard link (nlink > 1). */
async function isPublishableSnapshotFile(abs: string): Promise<boolean> {
  try {
    const st = await fs.lstat(abs);
    if (st.isSymbolicLink() || !st.isFile()) {
      return false;
    }
    return !(typeof st.nlink === "number" && st.nlink > 1);
  } catch {
    return false;
  }
}

/**
 * False when `dest` resolves outside `destDir` or any component is a
 * symlink or junction. Missing final components are allowed.
 */
async function destinationStaysInDir(dest: string, destDir: string): Promise<boolean> {
  const root = path.resolve(destDir);
  const target = path.resolve(dest);
  const relative = path.relative(root, target);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return false;
  }
  try {
    return !(await pathCrossesLink(target, root));
  } catch {
    return false;
  }
}

/** True when nothing exists at `abs`, including a symlink or junction. */
async function destinationIsAbsent(abs: string): Promise<boolean> {
  try {
    await fs.lstat(abs);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  }
}

/** True when dir looks like a skill-creator/skill-forge workspace. */
export async function isSkillCreatorWorkspaceDir(
  dirPath: string
): Promise<boolean> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some(
    (entry) =>
      entry.isDirectory() &&
      (isSkillArtifactSegment(entry.name) ||
        entry.name.startsWith("iteration-") ||
        entry.name.startsWith("eval-") ||
        entry.name === "outputs")
  );
}

/**
 * Disposable = only artifact snapshot/backup dirs (no active eval trees,
 * no loose files at workspace root).
 */
export async function isDisposableSkillWorkspace(
  dirPath: string
): Promise<boolean> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }

  let hasArtifact = false;
  for (const entry of entries) {
    if (entry.isFile()) {
      return false;
    }
    if (entry.isDirectory()) {
      if (isSkillArtifactSegment(entry.name)) {
        hasArtifact = true;
        continue;
      }
      return false;
    }
  }
  return hasArtifact;
}

/**
 * Among artifact dirs with SKILL.md, prefer the newest SKILL.md mtime
 * (recovers the most recent content when the live skill is incomplete/missing).
 */
export async function findPromoteSource(
  workspaceDir: string
): Promise<string | undefined> {
  const candidates = await listArtifactSourcesWithSkillMd(workspaceDir);
  if (candidates.length === 0) {
    return undefined;
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]!.name;
}

export async function mergeAllArtifactSources(
  workspaceDir: string,
  targetDir: string
): Promise<string[]> {
  const candidates = await listArtifactSources(workspaceDir);
  // Newest first so the first file written for each path is the newest content.
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const mergedFrom: string[] = [];
  for (const candidate of candidates) {
    const sourceDir = path.join(workspaceDir, candidate.name);
    const copied = await mergeMissingFromSnapshot(sourceDir, targetDir);
    if (copied > 0) {
      mergedFrom.push(candidate.name);
    }
  }
  return mergedFrom;
}

async function listArtifactSources(
  workspaceDir: string
): Promise<Array<{ name: string; mtimeMs: number }>> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(workspaceDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const result: Array<{ name: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSkillArtifactSegment(entry.name)) {
      continue;
    }
    const abs = path.join(workspaceDir, entry.name);
    const skillMd = path.join(abs, "SKILL.md");
    let mtimeMs = 0;
    try {
      const st = await fs.stat((await pathExists(skillMd)) ? skillMd : abs);
      mtimeMs = st.mtimeMs;
    } catch {
      mtimeMs = 0;
    }
    result.push({ name: entry.name, mtimeMs });
  }
  return result;
}

async function listArtifactSourcesWithSkillMd(
  workspaceDir: string
): Promise<Array<{ name: string; mtimeMs: number }>> {
  const all = await listArtifactSources(workspaceDir);
  const withSkill: Array<{ name: string; mtimeMs: number }> = [];
  for (const item of all) {
    const skillMd = path.join(workspaceDir, item.name, "SKILL.md");
    if (!(await pathExists(skillMd))) {
      continue;
    }
    try {
      const st = await fs.stat(skillMd);
      withSkill.push({ name: item.name, mtimeMs: st.mtimeMs });
    } catch {
      withSkill.push(item);
    }
  }
  return withSkill;
}

/**
 * Files {@link mergeMissingFromSnapshot} would copy, without writing.
 * Relative paths use `/`.
 */
export async function listMissingSnapshotFiles(
  srcDir: string,
  destDir: string,
  prefix = ""
): Promise<Array<{ relativePath: string; sourceAbs: string }>> {
  const found: Array<{ relativePath: string; sourceAbs: string }> = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(srcDir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const src = path.join(srcDir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    let st: import("node:fs").Stats;
    try {
      st = await fs.lstat(src);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      continue;
    }
    const dest = path.join(destDir, entry.name);
    if (!(await destinationStaysInDir(dest, destDir))) {
      continue;
    }
    if (st.isDirectory()) {
      const nested = await listMissingSnapshotFiles(src, dest, rel);
      found.push(...nested);
    } else if (await isPublishableSnapshotFile(src)) {
      if (await destinationIsAbsent(dest)) {
        found.push({ relativePath: rel, sourceAbs: src });
      }
    }
  }
  return found;
}

/**
 * True when no publishable file under `srcDir` is missing at `destDir` —
 * the post-merge completeness oracle. A publishable file still absent at
 * the destination (junction-blocked copy, IO failure, or a merge that was
 * never attempted) means the artifact still holds the only copy and must
 * not be deleted. Symlinked and hard-linked sources are intentional skips
 * (their content lives at the link target or the other hard-link path) and
 * never block cleanup; files already present at the destination are the
 * merge-missing winner by design. With `assumeCopyableMissing`, files that
 * are absent but safely copyable count as merged — the dry-run prediction
 * of the post-merge state.
 */
export async function snapshotFullyMergedInto(
  srcDir: string,
  destDir: string,
  options?: { assumeCopyableMissing?: boolean }
): Promise<boolean> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(srcDir, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    let st: import("node:fs").Stats;
    try {
      st = await fs.lstat(src);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      continue;
    }
    if (st.isDirectory()) {
      if (!(await snapshotFullyMergedInto(src, dest, options))) {
        return false;
      }
      continue;
    }
    if (!(await isPublishableSnapshotFile(src))) {
      continue;
    }
    if (!(await destinationIsAbsent(dest))) {
      continue;
    }
    if (
      options?.assumeCopyableMissing &&
      (await destinationStaysInDir(dest, destDir))
    ) {
      continue;
    }
    return false;
  }
  return true;
}

/** Copy only files that do not already exist at the destination. */
export async function mergeMissingFromSnapshot(
  srcDir: string,
  destDir: string
): Promise<number> {
  let copied = 0;
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(srcDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  let createdDest = false;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    let st: import("node:fs").Stats;
    try {
      st = await fs.lstat(src);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      continue;
    }
    if (!(await destinationStaysInDir(dest, destDir))) {
      continue;
    }
    if (st.isDirectory()) {
      copied += await mergeMissingFromSnapshot(src, dest);
    } else if (await isPublishableSnapshotFile(src)) {
      if (!(await destinationIsAbsent(dest))) {
        continue;
      }
      if (!createdDest) {
        await fs.mkdir(destDir, { recursive: true });
        createdDest = true;
      }
      await fs.copyFile(src, dest);
      copied += 1;
    }
  }
  return copied;
}

export async function collectSkillFileEntries(
  dotCursorRoot: string,
  skillDirs: string[]
): Promise<SyncFileEntry[]> {
  const entries: SyncFileEntry[] = [];
  for (const relDir of skillDirs) {
    const absDir = path.join(dotCursorRoot, ...relDir.split("/"));
    const files = await walkFiles(absDir);
    for (const absFile of files) {
      const relFile = path.relative(dotCursorRoot, absFile).split(path.sep).join("/");
      entries.push({
        absolutePath: absFile,
        relativeSyncKey: `dot-grokbuild/${relFile}`,
      });
    }
  }
  return entries;
}

async function walkFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (isSkillArtifactSegment(entry.name)) {
        continue;
      }
      results.push(...(await walkFiles(full)));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
