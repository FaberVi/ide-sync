import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  enumerateSyncFiles,
  isExcludedSyncKey,
  isSkillSyncArtifact,
  resolveSyncRoots,
  type SyncRoots,
} from "./paths.js";
import { syncKeyToAbsolutePath } from "./sync-local-deletes.js";
import { activeHostKind, devinSkillDirectories, enumerateActiveHostFiles, resolveDevinLayout } from "./host-profile.js";
import { findContainingRoot, pathCrossesLink } from "./path-link-guard.js";

const DOT_PREFIX = "dot-cursor/";
const USER_PREFIX = "cursor-user/";

export type SkillFolderWipePlan = {
  replace: string[];
  deleteLocalOnly: string[];
};

export type SkillConflictWarning = {
  prefix: string;
  extraCount: number;
};

function stripSyncRoot(syncKey: string): { prefix: string; rest: string } | undefined {
  if (syncKey.startsWith(DOT_PREFIX)) {
    return { prefix: DOT_PREFIX, rest: syncKey.slice(DOT_PREFIX.length) };
  }
  if (syncKey.startsWith(USER_PREFIX)) {
    return { prefix: USER_PREFIX, rest: syncKey.slice(USER_PREFIX.length) };
  }
  const known = [
    "devin-ide/",
    "devin-agent/",
    "dot-devin/",
    "codeium-legacy/",
    "dot-agents/",
  ] as const;
  for (const prefix of known) {
    if (syncKey.startsWith(prefix)) {
      return { prefix, rest: syncKey.slice(prefix.length) };
    }
  }
  return undefined;
}

/**
 * Sync-key prefix of a live skill folder (`dot-cursor/skills/foo`), or undefined
 * for non-skills, artifacts, and malformed names.
 */
export function skillFolderPrefix(syncKey: string): string | undefined {
  const stripped = stripSyncRoot(syncKey);
  if (!stripped) {
    return undefined;
  }
  let rest = stripped.rest;
  let keyPrefix = stripped.prefix;
  if (stripped.prefix === "codeium-legacy/" && rest.startsWith("windsurf/")) {
    rest = rest.slice("windsurf/".length);
    keyPrefix = "codeium-legacy/windsurf/";
  }
  if (isSkillSyncArtifact(rest)) {
    return undefined;
  }
  const parts = rest.split("/").filter(Boolean);
  if (parts[0] !== "skills" || parts.length < 3) {
    return undefined;
  }
  const name = parts[1];
  if (!name || name === "." || name === "..") {
    return undefined;
  }
  return `${keyPrefix}skills/${name}`;
}

/** Exact folder match: `prefix` itself or `prefix/...`, never `prefix-workspace`. */
export function keyUnderSkillPrefix(key: string, prefix: string): boolean {
  return key === prefix || key.startsWith(`${prefix}/`);
}

export function skillFolderDisplayName(prefix: string): string {
  const parts = prefix.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? prefix;
}

export function skillFolderAbsolutePath(
  prefix: string,
  roots: { cursorUser: string; dotCursor: string }
): string | undefined {
  const dummy = syncKeyToAbsolutePath(`${prefix}/SKILL.md`, roots);
  return dummy ? path.dirname(dummy) : undefined;
}

/**
 * True only for `{cursorUser|dotCursor}/skills/{name}` — never the sync roots
 * or the `skills/` parent.
 */
export function isSafeSkillFolderPath(
  absDir: string,
  roots: { cursorUser: string; dotCursor: string }
): boolean {
  const resolved = path.resolve(absDir);
  const userRoot = path.resolve(roots.cursorUser);
  const dotRoot = path.resolve(roots.dotCursor);
  if (resolved === userRoot || resolved === dotRoot) {
    return false;
  }
  const parent = path.resolve(path.dirname(resolved));
  const skillsUser = path.resolve(userRoot, "skills");
  const skillsDot = path.resolve(dotRoot, "skills");
  const name = path.basename(resolved);
  if (!name || name === "." || name === "..") {
    return false;
  }
  if (activeHostKind() === "devin") {
    return devinSkillDirectories().some(
      (skillsDir) => parent === path.resolve(skillsDir)
    );
  }
  return parent === skillsUser || parent === skillsDot;
}

export function planSkillFolderWipes(options: {
  remoteKeys: readonly string[];
  localKeys: readonly string[];
  keepLocalKeys: ReadonlySet<string>;
}): SkillFolderWipePlan {
  const keepPrefixes = new Set<string>();
  for (const key of options.keepLocalKeys) {
    const prefix = skillFolderPrefix(key);
    if (prefix) {
      keepPrefixes.add(prefix);
    }
  }

  const remotePrefixes = new Set<string>();
  for (const key of options.remoteKeys) {
    const prefix = skillFolderPrefix(key);
    if (prefix) {
      remotePrefixes.add(prefix);
    }
  }

  const localPrefixes = new Set<string>();
  for (const key of options.localKeys) {
    const prefix = skillFolderPrefix(key);
    if (prefix) {
      localPrefixes.add(prefix);
    }
  }

  const replace: string[] = [];
  for (const prefix of remotePrefixes) {
    if (!keepPrefixes.has(prefix)) {
      replace.push(prefix);
    }
  }

  const deleteLocalOnly: string[] = [];
  for (const prefix of localPrefixes) {
    if (remotePrefixes.has(prefix) || keepPrefixes.has(prefix)) {
      continue;
    }
    deleteLocalOnly.push(prefix);
  }

  return {
    replace: replace.sort(),
    deleteLocalOnly: deleteLocalOnly.sort(),
  };
}

export function keysCoveredBySkillFolders(
  keys: readonly string[],
  prefixes: readonly string[]
): string[] {
  if (prefixes.length === 0) {
    return [];
  }
  return keys.filter((key) => prefixes.some((prefix) => keyUnderSkillPrefix(key, prefix)));
}

export function missingRemoteSkillFiles(options: {
  replacePrefixes: readonly string[];
  remoteKeys: readonly string[];
  remoteFileNames: ReadonlySet<string>;
  syncKeyToGistFileName: (syncKey: string) => string;
}): string[] {
  if (options.replacePrefixes.length === 0) {
    return [];
  }
  const missing: string[] = [];
  for (const key of options.remoteKeys) {
    if (!options.replacePrefixes.some((prefix) => keyUnderSkillPrefix(key, prefix))) {
      continue;
    }
    if (skillFolderPrefix(key) === undefined) {
      continue;
    }
    if (isExcludedSyncKey(key)) {
      continue;
    }
    const gistName = options.syncKeyToGistFileName(key);
    if (!options.remoteFileNames.has(gistName)) {
      missing.push(key);
    }
  }
  return missing.sort();
}

export function skillConflictExtraLocalFiles(options: {
  conflicts: readonly { relativeSyncKey: string }[];
  localSkillFileKeys: readonly string[];
}): SkillConflictWarning[] {
  const conflictKeys = new Set(options.conflicts.map((c) => c.relativeSyncKey));
  const prefixes = new Set<string>();
  for (const conflict of options.conflicts) {
    const prefix = skillFolderPrefix(conflict.relativeSyncKey);
    if (prefix) {
      prefixes.add(prefix);
    }
  }

  const warnings: SkillConflictWarning[] = [];
  for (const prefix of [...prefixes].sort()) {
    const extras = new Set<string>();
    for (const key of options.localSkillFileKeys) {
      if (!keyUnderSkillPrefix(key, prefix)) {
        continue;
      }
      if (conflictKeys.has(key)) {
        continue;
      }
      extras.add(key);
    }
    if (extras.size > 0) {
      warnings.push({ prefix, extraCount: extras.size });
    }
  }
  return warnings;
}

/**
 * True when the skill directory exists and contains no files.
 * A missing directory is a real removal, not a vacant shell.
 */
export async function isVacantSkillDirectory(absDir: string): Promise<boolean> {
  try {
    const stat = await fs.stat(absDir);
    if (!stat.isDirectory()) {
      return false;
    }
  } catch {
    return false;
  }
  const files = await listFilesRelativePosix(absDir);
  return files.length === 0;
}

async function listFilesRelativePosix(absDir: string): Promise<string[]> {
  const resolvedRoot = path.resolve(absDir);
  const files: string[] = [];

  async function walk(dir: string): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const rel = path.relative(resolvedRoot, fullPath).split(path.sep).join("/");
        if (!rel || rel.startsWith("..")) {
          continue;
        }
        files.push(rel);
      }
    }
  }

  await walk(resolvedRoot);
  return files;
}

export async function collectSkillConflictWarnings(
  conflicts: readonly { relativeSyncKey: string }[],
  roots?: SyncRoots
): Promise<SkillConflictWarning[]> {
  if (conflicts.length === 0) {
    return [];
  }
  const prefixes = [
    ...new Set(
      conflicts
        .map((c) => skillFolderPrefix(c.relativeSyncKey))
        .filter((p): p is string => Boolean(p))
    ),
  ];
  if (prefixes.length === 0) {
    return [];
  }

  const resolved = roots ?? resolveSyncRoots();
  const localKeys = new Set<string>();

  const enumerated = roots
    ? await enumerateSyncFiles(roots)
    : await enumerateActiveHostFiles();
  for (const entry of enumerated) {
    if (prefixes.some((prefix) => keyUnderSkillPrefix(entry.relativeSyncKey, prefix))) {
      localKeys.add(entry.relativeSyncKey);
    }
  }

  for (const prefix of prefixes) {
    const abs = skillFolderAbsolutePath(prefix, resolved);
    if (!abs) {
      continue;
    }
    const rels = await listFilesRelativePosix(abs);
    for (const rel of rels) {
      localKeys.add(`${prefix}/${rel}`);
    }
  }

  return skillConflictExtraLocalFiles({
    conflicts,
    localSkillFileKeys: [...localKeys],
  });
}

/**
 * Skill paths that are reachable through a symlink or junction: the link can
 * point outside the sync perimeter, and destructive sync operations must
 * never follow it. The scan covers the skill containers of the active host
 * and any linked entry inside them, without following links.
 */
function skillScopeRoots(resolved: SyncRoots): string[] {
  const scopeRoots = [resolved.cursorUser, resolved.dotCursor];
  if (activeHostKind() === "devin") {
    const layout = resolveDevinLayout();
    scopeRoots.push(
      layout.ideUser,
      layout.agentDir,
      layout.dotDevin,
      layout.codeium,
      layout.dotAgents
    );
  }
  return scopeRoots;
}

export async function findLinkedSkillPaths(roots?: SyncRoots): Promise<string[]> {
  const resolved = roots ?? resolveSyncRoots();
  const containers: string[] = [];
  const scopeRoots = skillScopeRoots(resolved);
  if (activeHostKind() === "devin") {
    containers.push(...devinSkillDirectories(resolveDevinLayout()));
  } else {
    containers.push(
      path.join(resolved.cursorUser, "skills"),
      path.join(resolved.dotCursor, "skills")
    );
  }

  const linked = new Set<string>();
  for (const container of containers) {
    const containing = findContainingRoot(container, scopeRoots) ?? path.dirname(container);
    if (await pathCrossesLink(container, containing)) {
      linked.add(container);
      continue;
    }
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 12 || linked.size >= 25) {
        return;
      }
      let dirents;
      try {
        dirents = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const dirent of dirents) {
        const child = path.join(dir, dirent.name);
        if (dirent.isSymbolicLink()) {
          linked.add(child);
        } else if (dirent.isDirectory()) {
          await walk(child, depth + 1);
        }
      }
    };
    await walk(container, 0);
  }
  return [...linked].sort();
}

/**
 * Fail-closed guard: refuse the whole sync operation when skill content is
 * reachable through links. A partial sync around linked folders would corrupt
 * the three-way state, publish external content, or delete remote skills, so
 * the operation stops with an actionable message instead.
 */
function normalizeForContainment(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function targetInsideRoot(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/**
 * Final target path of a link chain, following readlink hops without
 * requiring the target to exist. Returns undefined on resolution loops.
 * Relative link targets resolve against the link's parent directory.
 */
async function resolveLinkChainPath(linkedPath: string): Promise<string | undefined> {
  let current = path.resolve(linkedPath);
  for (let hop = 0; hop < 40; hop += 1) {
    let rawTarget: string;
    try {
      rawTarget = await fs.readlink(current);
    } catch {
      // EINVAL/ENOENT: the chain ends here, at an existing real entry or at
      // a not-yet-created target path. Either way this is the final path.
      return current;
    }
    current = path.resolve(path.dirname(current), rawTarget);
  }
  return undefined;
}

/**
 * True when the linked path resolves to a target inside one of the sync
 * scope roots. A link's safety depends on where it points, not on whether
 * the target exists yet: installers create junctions before populating
 * targets, and a dangling link can never escape the perimeter if its target
 * path is inside it. Existing targets go through realpath so intermediate
 * symlinks resolve; dangling ones classify by their final chain path.
 * Loops and unresolvable chains are never internal.
 */
async function linkTargetIsInternal(linkedPath: string, rootsReal: string[]): Promise<boolean> {
  let target: string | undefined;
  try {
    target = await fs.realpath(linkedPath);
  } catch {
    target = await resolveLinkChainPath(linkedPath);
  }
  if (!target) {
    return false;
  }
  const normalized = normalizeForContainment(target);
  return rootsReal.some((root) => targetInsideRoot(normalized, root));
}

/**
 * Fail-closed guard: refuse the whole sync operation when skill content is
 * reachable through links that escape the sync perimeter. A partial sync
 * around such linked folders would corrupt the three-way state, publish
 * external content, or delete remote skills. Links whose target lives inside
 * the synced scope roots are exempt: their content is already enumerated and
 * published through the real folder, so the operation proceeds and the
 * linked entries are skipped by enumeration instead.
 */
export async function assertNoLinkedSkillPaths(roots?: SyncRoots): Promise<void> {
  const linked = await findLinkedSkillPaths(roots);
  if (linked.length === 0) {
    return;
  }
  const resolved = roots ?? resolveSyncRoots();
  const rootsReal = await Promise.all(
    skillScopeRoots(resolved).map(async (root) => {
      try {
        return normalizeForContainment(await fs.realpath(root));
      } catch {
        return normalizeForContainment(root);
      }
    })
  );
  const dangerous: string[] = [];
  for (const linkedPath of linked) {
    if (!(await linkTargetIsInternal(linkedPath, rootsReal))) {
      dangerous.push(linkedPath);
    }
  }
  if (dangerous.length === 0) {
    return;
  }
  const shown = dangerous.slice(0, 10).map((p) => ` - ${p}`).join("\n");
  const extra = dangerous.length > 10 ? `\n - …and ${dangerous.length - 10} more` : "";
  throw new Error(
    `Sync refused: skill content is reachable through symlinks or junctions, which sync cannot safely update. Remove the linked entries or replace them with real folders, then retry:\n${shown}${extra}`
  );
}
