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
import { platformFoldsCase } from "./sync-prefixes.js";
import {
  agentStoreCanonicalUnresolved,
  agentStoreIsCanonicalSkillsRoot,
} from "./agent-store.js";
import {
  activeHostKind,
  activeHostScopeRoots,
  antigravitySkillDirectories,
  devinSkillDirectories,
  enumerateActiveHostFiles,
  resolveAntigravityLayout,
  resolveDevinLayout,
} from "./host-profile.js";
import {
  findContainingRoot,
  normalizeForContainment,
  pathCrossesLink,
  resolveLinkTargetPath,
  targetInsideOrEqual,
} from "./path-link-guard.js";
import {
  SYNC_KEY_PREFIXES,
  hasMalformedSyncKeySegment,
} from "./sync-prefixes.js";
import { getLogger } from "./diagnostics.js";

export type SkillFolderWipePlan = {
  replace: string[];
  deleteLocalOnly: string[];
};

export type SkillConflictWarning = {
  prefix: string;
  extraCount: number;
};

/**
 * Sync-key prefix of a live skill folder (`dot-cursor/skills/foo`), or undefined
 * for non-skills, artifacts, and malformed names. Uses the shared sync-key
 * prefix list and malformed-segment predicate so planning and mapping
 * agree on what a key is.
 */
export function skillFolderPrefix(syncKey: string): string | undefined {
  const prefix = SYNC_KEY_PREFIXES.find((candidate) =>
    syncKey.startsWith(candidate)
  );
  if (!prefix) {
    return undefined;
  }
  let rest = syncKey.slice(prefix.length);
  let keyPrefix: string = prefix;
  if (prefix === "codeium-legacy/" && rest.startsWith("windsurf/")) {
    rest = rest.slice("windsurf/".length);
    keyPrefix = "codeium-legacy/windsurf/";
  }
  if (rest.split("/").some(hasMalformedSyncKeySegment)) {
    return undefined;
  }
  if (isSkillSyncArtifact(rest)) {
    return undefined;
  }
  const parts = rest.split("/");
  if (parts[0]?.toLowerCase() !== "skills" || parts.length < 3) {
    return undefined;
  }
  const name = parts[1];
  if (!name || name === "." || name === "..") {
    return undefined;
  }
  return `${keyPrefix}skills/${name}`;
}

/**
 * Canonical comparison form for skill keys: fold the known prefix head
 * (and the `windsurf` segment under `codeium-legacy/`) plus the
 * structural `skills` segment to their canonical spelling, at their
 * STRUCTURAL positions only (index 1 after the prefix head — or after
 * an optional leading `ide-sync/` clone folder — and index 2 under
 * `codeium-legacy/windsurf/`). Unknown structures are returned
 * unfolded: a stray `skills` segment elsewhere must never make two
 * distinct paths compare equal. The skill folder NAME folds only on
 * win32: it is the one platform where differently-cased spellings are
 * provably the same directory; APFS may be case-sensitive, so folding
 * there could merge two distinct skills.
 */
export function canonicalSkillSegmentKey(key: string): string {
  const segments = key.split("/");
  let idx = 0;
  if (segments[0]?.toLowerCase() === "ide-sync") {
    idx = 1;
  }
  const head = segments[idx]?.toLowerCase();
  const prefix = SYNC_KEY_PREFIXES.find(
    (p) => p.slice(0, -1).toLowerCase() === head
  );
  if (!prefix) {
    return key;
  }
  if (idx === 1) {
    segments[0] = "ide-sync";
  }
  segments[idx] = prefix.slice(0, -1);
  idx += 1;
  if (
    prefix === "codeium-legacy/" &&
    segments[idx]?.toLowerCase() === "windsurf"
  ) {
    segments[idx] = "windsurf";
    idx += 1;
  }
  if (segments[idx]?.toLowerCase() !== "skills") {
    return segments.join("/");
  }
  segments[idx] = "skills";
  // Folder-name fold follows the same volume rule as every other
  // structural predicate (probe-backed on macOS): folding on a
  // case-sensitive volume would merge distinct skill folders.
  if (platformFoldsCase() && segments[idx + 1]) {
    segments[idx + 1] = segments[idx + 1]!.toLowerCase();
  }
  return segments.join("/");
}

/** Exact folder match: `prefix` itself or `prefix/...`, never `prefix-workspace`. */
export function keyUnderSkillPrefix(key: string, prefix: string): boolean {
  const canonicalKey = canonicalSkillSegmentKey(key);
  const canonicalPrefix = canonicalSkillSegmentKey(prefix);
  return (
    canonicalKey === canonicalPrefix ||
    canonicalKey.startsWith(`${canonicalPrefix}/`)
  );
}

export function skillFolderDisplayName(prefix: string): string {
  const parts = prefix.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? prefix;
}

export function skillFolderAbsolutePath(
  prefix: string,
  roots: {
    cursorUser: string;
    dotCursor: string;
    agentStoreFiles?: string;
    agentStoreSkillsCanonical?: boolean;
    agentStoreBlocked?: boolean;
  }
): string | undefined {
  const dummy = syncKeyToAbsolutePath(`${prefix}/SKILL.md`, roots);
  return dummy ? path.dirname(dummy) : undefined;
}

/**
 * The ONE local directory holding this skill folder: the canonical
 * skills source only (agent store while cloud sync holds skills there,
 * otherwise `~/.cursor`). The non-canonical shadow copy is never wiped,
 * refilled, or read as sync content.
 */
export function skillFolderAbsolutePaths(
  prefix: string,
  roots: {
    cursorUser: string;
    dotCursor: string;
    agentStoreFiles?: string;
    agentStoreSkillsCanonical?: boolean;
    agentStoreBlocked?: boolean;
  }
): string[] {
  const dir = skillFolderAbsolutePath(prefix, roots);
  return dir ? [dir] : [];
}

/**
 * True only for `{cursorUser|canonicalSkillsRoot}/skills/{name}` —
 * never the sync roots or the `skills/` parent, and never the
 * non-canonical shadow skills root.
 */
export function isSafeSkillFolderPath(
  absDir: string,
  roots: {
    cursorUser: string;
    dotCursor: string;
    agentStoreFiles?: string;
    agentStoreSkillsCanonical?: boolean;
    agentStoreBlocked?: boolean;
  }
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
  const skillsStore = roots.agentStoreFiles
    ? path.resolve(roots.agentStoreFiles, "skills")
    : undefined;
  const name = path.basename(resolved);
  if (!name || name === "." || name === "..") {
    return false;
  }
  if (activeHostKind() === "devin") {
    return devinSkillDirectories().some(
      (skillsDir) => parent === path.resolve(skillsDir)
    );
  }
  if (activeHostKind() === "antigravity") {
    return antigravitySkillDirectories().some(
      (skillsDir) => parent === path.resolve(skillsDir)
    );
  }
  const storeIsCanonical = agentStoreIsCanonicalSkillsRoot(roots);
  // A claimed-but-unresolvable canonical store makes the shadow dot
  // container unsafe too: wiping/replacing there would destroy the
  // non-canonical copy while the real skills location is unknown.
  const unresolved = agentStoreCanonicalUnresolved(roots);
  return (
    parent === skillsUser ||
    (!storeIsCanonical && !unresolved && parent === skillsDot) ||
    (storeIsCanonical && skillsStore !== undefined && parent === skillsStore)
  );
}

export function planSkillFolderWipes(options: {
  remoteKeys: readonly string[];
  localKeys: readonly string[];
  keepLocalKeys: ReadonlySet<string>;
}): SkillFolderWipePlan {
  // Index prefixes by canonical comparison form so case-variant
  // spellings of the same folder (win32) dedupe into ONE plan entry
  // instead of a replace plus a deleteLocalOnly for the same
  // directory. Inputs are sorted first so the surviving exact
  // spelling is deterministic; plan outputs keep real prefixes.
  const indexPrefixes = (
    keys: Iterable<string>
  ): Map<string, string> => {
    const byCanonical = new Map<string, string>();
    for (const key of [...keys].sort()) {
      const prefix = skillFolderPrefix(key);
      if (!prefix) {
        continue;
      }
      const canonical = canonicalSkillSegmentKey(prefix);
      if (!byCanonical.has(canonical)) {
        byCanonical.set(canonical, prefix);
      }
    }
    return byCanonical;
  };
  const keepPrefixes = indexPrefixes(options.keepLocalKeys);
  const remotePrefixes = indexPrefixes(options.remoteKeys);
  const localPrefixes = indexPrefixes(options.localKeys);

  const replace: string[] = [];
  for (const [canonical, prefix] of remotePrefixes) {
    if (!keepPrefixes.has(canonical)) {
      replace.push(prefix);
    }
  }

  const deleteLocalOnly: string[] = [];
  for (const [canonical, prefix] of localPrefixes) {
    if (remotePrefixes.has(canonical) || keepPrefixes.has(canonical)) {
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
  // Canonical-form comparison: a conflict key spelled with different
  // folder case than the enumerated local key is the same file, not
  // an "extra" the wipe would destroy.
  const conflictKeys = new Set(
    options.conflicts.map((c) => canonicalSkillSegmentKey(c.relativeSyncKey))
  );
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
      if (conflictKeys.has(canonicalSkillSegmentKey(key))) {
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

/** True when sync state attests this skill prefix was published before. */
export function skillPrefixHadSyncedFiles(
  prefix: string,
  previousLocalChecksums: Record<string, string> | undefined,
  pendingDeletions?: readonly string[]
): boolean {
  if (pendingDeletions?.some((key) => keyUnderSkillPrefix(key, prefix))) {
    return true;
  }
  if (!previousLocalChecksums) {
    return false;
  }
  return Object.keys(previousLocalChecksums).some((key) =>
    keyUnderSkillPrefix(key, prefix)
  );
}

/**
 * Skill prefixes the user removed while sync was offline: the canonical
 * local folder is gone or vacant, but sync state still attests the prefix.
 * Do not refill these from the clone on push/pull, and do not treat a
 * vacant shell as mirror-delete protection.
 */
export async function intentionallyRemovedSkillPrefixes(options: {
  cloneSkillPrefixes: Iterable<string>;
  roots: SyncRoots;
  previousLocalChecksums?: Record<string, string>;
  pendingDeletions?: readonly string[];
}): Promise<Set<string>> {
  const out = new Set<string>();
  for (const prefix of options.cloneSkillPrefixes) {
    if (
      !skillPrefixHadSyncedFiles(
        prefix,
        options.previousLocalChecksums,
        options.pendingDeletions
      )
    ) {
      continue;
    }
    const dirs = skillFolderAbsolutePaths(prefix, options.roots);
    if (dirs.length === 0) {
      continue;
    }
    let removed = false;
    for (const skillDir of dirs) {
      if (!isSafeSkillFolderPath(skillDir, options.roots)) {
        continue;
      }
      if (await isVacantSkillDirectory(skillDir)) {
        removed = true;
        break;
      }
      try {
        await fs.stat(skillDir);
      } catch {
        removed = true;
        break;
      }
    }
    if (removed) {
      out.add(prefix);
    }
  }
  return out;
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
  // Leftover exclusive-create temps from an interrupted refill do not make
  // the folder non-vacant: the next restore cleans them up and retries.
  return (
    files.filter(
      (f) => !/\.restore-tmp-\d+-\d+(\.tmp)?$/.test(f.split("/").pop() ?? "")
    ).length === 0
  );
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
    for (const abs of skillFolderAbsolutePaths(prefix, resolved)) {
      const rels = await listFilesRelativePosix(abs);
      for (const rel of rels) {
        localKeys.add(`${prefix}/${rel}`);
      }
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
  // Links are only "internal" when their target is actually enumerated by
  // the active host. On devin/antigravity the hardcoded cursor roots would
  // exempt junctions into ~/.cursor that this host never publishes.
  if (activeHostKind() === "antigravity") {
    // Only the enumerated skill containers count as internal: junctions
    // into non-enumerated ~/.gemini subtrees (legacy antigravity/,
    // projects/, config/tmp) must not be exempted, since their content
    // would never be published through a synced prefix.
    // Fail closed: an unresolvable layout throws, and assertNoLinkedSkillPaths
    // turns that into a refused sync instead of an empty-roots free pass.
    const layout = resolveAntigravityLayout();
    // Parent scope roots (like Devin's agentDir/dotAgents), NOT the skills
    // containers themselves: a junctioned/repointed container must classify
    // against the parent perimeter, or it exempts itself as "internal".
    return [layout.geminiConfig, layout.dotAgents];
  }
  if (activeHostKind() === "devin") {
    return activeHostScopeRoots();
  }
  return [
    resolved.cursorUser,
    resolved.dotCursor,
    ...(resolved.agentStoreFiles && agentStoreIsCanonicalSkillsRoot(resolved)
      ? [resolved.agentStoreFiles]
      : []),
    ...activeHostScopeRoots(),
  ];
}

export async function findLinkedSkillPaths(roots?: SyncRoots): Promise<string[]> {
  return (await findLinkedSkillPathsDetailed(roots)).linked;
}

export async function findLinkedSkillPathsDetailed(
  roots?: SyncRoots
): Promise<{ linked: string[]; truncated: string[] }> {
  const resolved = roots ?? resolveSyncRoots();
  const containers: string[] = [];
  let scopeRoots: string[];
  let canonicalStoreUnresolved = false;
  try {
    scopeRoots = skillScopeRoots(resolved);
    if (activeHostKind() === "devin") {
      containers.push(...devinSkillDirectories(resolveDevinLayout()));
    } else if (activeHostKind() === "antigravity") {
      containers.push(...antigravitySkillDirectories(resolveAntigravityLayout()));
    } else {
      containers.push(path.join(resolved.cursorUser, "skills"));
      // Only the canonical skills container is scanned; links inside the
      // non-canonical shadow copy are outside the sync perimeter by
      // definition and must not block sync.
      const storeIsCanonical = agentStoreIsCanonicalSkillsRoot(resolved);
      if (agentStoreCanonicalUnresolved(resolved)) {
        canonicalStoreUnresolved = true;
      }
      containers.push(
        path.join(
          storeIsCanonical && resolved.agentStoreFiles
            ? resolved.agentStoreFiles
            : resolved.dotCursor,
          "skills"
        )
      );
    }
  } catch (err) {
    // Layout/home resolution failed: fail closed like the unresolved
    // canonical store below. Returning "no links" would let a caller
    // relying on this guard alone proceed past unverified skill
    // content; the refusal names the cause in the log.
    getLogger().appendLine(
      `[${new Date().toISOString()}] ERROR: skill link check refused (layout resolution failed): ${err instanceof Error ? err.message : String(err)}`
    );
    return { linked: ["<agent-store-skills-unresolved>"], truncated: [] };
  }
  if (canonicalStoreUnresolved) {
    // Canonical store claimed but unresolvable: scanning only the
    // shadow container and reporting "no links" would fail open past
    // unverified linked skill folders. Refuse like a linked path.
    return { linked: ["<agent-store-skills-unresolved>"], truncated: [] };
  }

  const linked = new Set<string>();
  const truncated = new Set<string>();
  for (const container of containers) {
    const containing = findContainingRoot(container, scopeRoots) ?? path.dirname(container);
    if (await pathCrossesLink(container, containing)) {
      linked.add(container);
      continue;
    }
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 12) {
        // Truncation is tracked separately: assertNoLinkedSkillPaths
        // refuses on it regardless of where the subtree resolves, instead
        // of proceeding past unscanned content.
        truncated.add(dir);
        return;
      }
      if (linked.size >= 25) {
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
  return { linked: [...linked].sort(), truncated: [...truncated].sort() };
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
  const target = await resolveLinkTargetPath(linkedPath);
  if (!target) {
    return false;
  }
  const normalized = normalizeForContainment(target);
  return rootsReal.some((root) => targetInsideOrEqual(normalized, root));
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
  const detailed = await findLinkedSkillPathsDetailed(roots);
  if (detailed.truncated.length > 0) {
    const shown = detailed.truncated
      .slice(0, 10)
      .map((p) => ` - ${p}`)
      .join("\n");
    throw new Error(
      `Sync refused: skill folders are nested too deeply to verify for links. Flatten or remove these subtrees, then retry:\n${shown}`
    );
  }
  const linked = detailed.linked;
  if (linked.length === 0) {
    return;
  }
  if (linked.includes("<agent-store-skills-unresolved>")) {
    throw new Error(
      "Sync refused: the agent store skills root could not be resolved; restart the IDE or remove the stale sync roots, then retry."
    );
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

/**
 * Split divergent shadow skill keys by whether the canonical agent
 * store holds its own copy of the key. Keys WITH a store counterpart
 * are safe for Push to publish from the store (the shadow copy is a
 * stale duplicate the store supersedes); keys WITHOUT one exist only
 * in the shadow and possibly the remote, so a Push mirror-delete
 * would publish their loss — those are the ones that must block.
 * Matching mirrors the Push guard: exact, case-folding-platform
 * whole-key fold, and structural `skills`-segment fold everywhere.
 */
export function partitionShadowBlockedKeys(
  blockedKeys: readonly string[],
  storeSyncKeys: readonly string[]
): { deletable: string[]; missingStoreCounterpart: string[] } {
  const foldKey = (key: string): string =>
    platformFoldsCase() ? key.toLowerCase() : key;
  const exact = new Set(storeSyncKeys);
  const folded = new Set(storeSyncKeys.map(foldKey));
  const structural = new Set(storeSyncKeys.map(canonicalSkillSegmentKey));
  const deletable: string[] = [];
  const missingStoreCounterpart: string[] = [];
  for (const key of blockedKeys) {
    if (
      exact.has(key) ||
      folded.has(foldKey(key)) ||
      structural.has(canonicalSkillSegmentKey(key))
    ) {
      deletable.push(key);
    } else {
      missingStoreCounterpart.push(key);
    }
  }
  return { deletable, missingStoreCounterpart };
}
