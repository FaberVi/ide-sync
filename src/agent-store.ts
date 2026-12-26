import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isUsableHomePath } from "./home-path.js";
import {
  isSkillArtifactSegment,
  platformFoldsCase,
  win32TrimSegment,
} from "./sync-prefixes.js";

/**
 * Discovery of the Grok Build/Cursor personal agent store
 * (`<AgentStores>/cursor_agent_stores/<storeId>/files`), whose `skills/`
 * subtree holds user-installed skills once "Sync Skills for Cloud Agents"
 * has moved them out of `~/.cursor/skills` into synced storage.
 *
 * The stores directory also contains one UUID-named store per agent
 * session plus `.control`; those must never be read as user skills. The
 * personal store is identified conservatively: directory name
 * `u<userId>` (individual) or `t<teamId>-u<userId>` (team account), a
 * `.sync/` marker directory, and an existing `files/skills/` subtree.
 * Anything ambiguous (zero or multiple matches) resolves to `undefined`
 * and sync keeps the legacy `~/.cursor` behavior.
 *
 * Canonical-source rule: Cursor's cloud-sync toggle itself is a
 * server-side account setting (fetched via the dashboard client, gated
 * by the `private_skills_user_store` experiment) with no local file or
 * `settings.json` key an extension can read. What IS observable — and
 * what Cursor's own skill-creation root resolution keys on — is a
 * mounted personal store holding skills. So the store is the canonical
 * skills source only while `files/skills/` actually holds entries;
 * otherwise `~/.cursor/skills` stays canonical. Exactly one of the two
 * roots is ever read or written for `skills/**` keys.
 */

const PERSONAL_STORE_DIR_RE = /^(?:t[1-9][0-9]*-)?u[1-9][0-9]*$/;

function homeFallback(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv
): string | undefined {
  const envAbs = (v: string | undefined): string | undefined =>
    isUsableHomePath(v, platform) ? v : undefined;
  const envHome =
    platform === "win32" ? env["USERPROFILE"] : env["HOME"];
  const fromEnv = envAbs(envHome);
  if (fromEnv) {
    return fromEnv;
  }
  const hd = os.homedir();
  if (isUsableHomePath(hd, platform)) {
    return hd;
  }
  try {
    const uiHome = os.userInfo().homedir;
    if (isUsableHomePath(uiHome, platform)) {
      return uiHome;
    }
  } catch {
    // No passwd entry (arbitrary-uid container): fail closed below.
  }
  return undefined;
}

/** Base directory that holds every agent store (session UUIDs + personal). */
export function agentStoreBasePath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const platPath = platform === "win32" ? path.win32 : path.posix;
  const envAbs = (v: string | undefined): string | undefined =>
    isUsableHomePath(v, platform) ? v : undefined;
  if (platform === "win32") {
    const localAppData =
      envAbs(env["LOCALAPPDATA"]) ??
      (() => {
        const home = homeFallback(platform, env);
        return home ? platPath.join(home, "AppData", "Local") : undefined;
      })();
    if (!localAppData) {
      return undefined;
    }
    return platPath.join(
      localAppData,
      "Cursor",
      "AgentStores",
      "cursor_agent_stores"
    );
  }
  if (platform === "darwin") {
    const home = homeFallback(platform, env);
    if (!home) {
      return undefined;
    }
    return platPath.join(
      home,
      "Library",
      "Application Support",
      "Cursor",
      "AgentStores",
      "cursor_agent_stores"
    );
  }
  if (platform === "linux") {
    // Agent stores live under the XDG state home on Linux:
    // `${XDG_STATE_HOME:-~/.local/state}/cursor/agent-stores/cursor_agent_stores`.
    const stateHome =
      envAbs(env["XDG_STATE_HOME"]) ??
      (() => {
        const home = homeFallback(platform, env);
        return home ? platPath.join(home, ".local", "state") : undefined;
      })();
    if (!stateHome) {
      return undefined;
    }
    return platPath.join(
      stateHome,
      "cursor",
      "agent-stores",
      "cursor_agent_stores"
    );
  }
  return undefined;
}

/**
 * One link policy for every store component: only real directories
 * count. `statSync` follows junctions, so a junctioned `.sync` or
 * `files/skills` inside a real store directory was accepted while a
 * junctioned store directory itself was rejected — apply `lstat`
 * uniformly instead.
 */
/**
 * Tri-state probe for a store component: a real directory, a link,
 * anything else, absent, or an fs error that is NOT mere absence.
 * Errors must stay distinguishable from absence — swallowing EACCES
 * into "not a directory" made an unreadable component read as "no
 * store" and silently fell back to the shadow skills copy.
 */
type ComponentProbe = "dir" | "link" | "other" | "absent" | "error";

function probeComponent(abs: string): ComponentProbe {
  let st: import("node:fs").Stats;
  try {
    st = fs.lstatSync(abs);
  } catch (err) {
    return isAbsentError(err) ? "absent" : "error";
  }
  if (st.isSymbolicLink()) {
    return "link";
  }
  return st.isDirectory() ? "dir" : "other";
}

/**
 * Single-pass scan of the personal-store base. `filesRoot` is set only
 * on exactly one fully-valid candidate. `blocked` is true when the
 * fallback to ~/.cursor would be unsafe: more than one valid candidate
 * (ambiguity), or a candidate that looks like a mounted store under
 * stat-follow evidence (`.sync` + `files` + `files/skills`) but was
 * rejected because some component is a symlink/junction. A stray
 * personal-named link with no store evidence never blocks.
 */
type DirEntryKind = "dir" | "file" | "link" | "other";

/**
 * Dirent kind with an lstat fallback for DT_UNKNOWN entries (network
 * shares, some FUSE mounts report no type at all): without it a real
 * store directory reads as neither directory nor symlink and sync
 * silently falls back to the shadow skills copy.
 */
function direntKind(entry: import("node:fs").Dirent, abs: string): DirEntryKind {
  if (entry.isDirectory()) {
    return "dir";
  }
  if (entry.isSymbolicLink()) {
    return "link";
  }
  if (entry.isFile()) {
    return "file";
  }
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) {
      return "link";
    }
    if (st.isDirectory()) {
      return "dir";
    }
    if (st.isFile()) {
      return "file";
    }
  } catch (err) {
    // A non-absence error (EACCES/EBUSY) is not "other": degrade nothing,
    // let the caller fail closed instead of guessing a kind.
    if (!isAbsentError(err)) {
      throw err;
    }
    return "other";
  }
  return "other";
}

function isAbsentError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function scanPersonalAgentStores(baseAbs: string): {
  filesRoot?: string;
  blocked: boolean;
} {
  let entries: import("node:fs").Dirent[];
  try {
    entries = fs.readdirSync(baseAbs, { withFileTypes: true });
  } catch (err) {
    // Genuinely absent base: not blocked. Any other read failure
    // (EACCES/EBUSY while an indexer/AV holds the tree) must fail
    // closed as blocked, never as "no store" (shadow fallback).
    return { blocked: !isAbsentError(err) };
  }
  const valid: string[] = [];
  let blocked = false;
  for (const entry of entries) {
    // On case-folding filesystems a hand-renamed `U111` IS the same
    // directory name as `u111` (they cannot coexist), so test the
    // folded name: renamed stores must enter the probe/blocked logic
    // instead of being silently skipped as look-alikes.
    const candidateName = platformFoldsCase()
      ? entry.name.toLowerCase()
      : entry.name;
    if (!PERSONAL_STORE_DIR_RE.test(candidateName)) {
      continue;
    }
    const storeDir = path.join(baseAbs, entry.name);
    const syncDir = path.join(storeDir, ".sync");
    const filesDir = path.join(storeDir, "files");
    const skillsDir = path.join(filesDir, "skills");
    const syncProbe = probeComponent(syncDir);
    const filesProbe = probeComponent(filesDir);
    const skillsProbe = probeComponent(skillsDir);
    if (
      syncProbe === "error" ||
      filesProbe === "error" ||
      skillsProbe === "error"
    ) {
      // An unreadable component is never "no store": block this candidate
      // instead of letting sync fall back to the shadow `.cursor/skills`.
      blocked = true;
      continue;
    }
    let kind: DirEntryKind;
    try {
      kind = direntKind(entry, storeDir);
    } catch {
      blocked = true;
      continue;
    }
    if (
      kind === "dir" &&
      syncProbe === "dir" &&
      filesProbe === "dir" &&
      skillsProbe === "dir"
    ) {
      valid.push(filesDir);
      continue;
    }
    // Rejected candidate: blocked when store evidence is present. Any
    // non-absent component (a real dir, a link, or a stray file where a
    // directory belongs) means a store is mounted here but unusable —
    // never fall back to the shadow copy. A bare empty `u<id>` dir with
    // no components is just an unused shell: not blocked.
    const hasComponentEvidence =
      syncProbe !== "absent" || filesProbe !== "absent" || skillsProbe !== "absent";
    if (hasComponentEvidence) {
      blocked = true;
    }
  }
  if (valid.length > 1) {
    blocked = true;
  }
  return {
    filesRoot: valid.length === 1 ? valid[0] : undefined,
    blocked,
  };
}

/**
 * Scan `baseAbs` for the personal store and return its `files` root.
 * Symlinked store directories are never accepted (Dirent reports them as
 * symlinks, not directories), and exactly one match is required.
 */
export function findPersonalAgentStoreFilesRoot(
  baseAbs: string
): string | undefined {
  const scan = scanPersonalAgentStores(baseAbs);
  // A blocked scan (ambiguous store, unreadable/link-shaped component)
  // must never hand out a root: callers treat a present root as usable
  // even alongside the blocked flag.
  return scan.blocked ? undefined : scan.filesRoot;
}

/**
 * True when a personal-named store directory exists but had to be
 * rejected because a component is a symlink/junction. Falling back to
 * `~/.cursor/skills` then would silently mirror-delete store-served
 * skills on Push, so enumeration marks itself incomplete instead of
 * treating the shadow copy as canonical.
 */
export function personalAgentStoreBaseBlocked(baseAbs: string): boolean {
  return scanPersonalAgentStores(baseAbs).blocked;
}

/**
 * Segment names that can never be a syncable skill entry (mirrors the
 * paths.ts denylist path segments). A store holding only these does
 * not count as holding skills.
 */
const SKILLS_DENY_SEGMENTS = new Set(["__pycache__", "node_modules", ".git"]);

/**
 * Only entries sync could actually publish count toward "the store
 * holds skills": real folders/files. Symlinked entries never count
 * (enumeration flags linked skill folders incomplete instead of
 * following them; a store holding only links falls back to
 * `~/.cursor/skills`). Skill-artifact and denylisted names never
 * count either: a store holding only `skill-snapshot/` backups must
 * not displace real folders under `~/.cursor/skills`.
 */
function isCountableSkillsEntry(name: string): boolean {
  if (isSkillArtifactSegment(name)) {
    return false;
  }
  // Match segmentInList semantics: case-fold (and win32 trim) only on
  // platforms whose filesystems actually fold case. On Linux a real
  // `NODE_MODULES` folder is a legitimate, syncable name.
  if (!platformFoldsCase()) {
    return !SKILLS_DENY_SEGMENTS.has(name);
  }
  const folded = (
    process.platform === "win32" ? win32TrimSegment(name) : name
  ).toLowerCase();
  return !SKILLS_DENY_SEGMENTS.has(folded);
}

/**
 * True when the store's `skills/` subtree holds at least one
 * countable entry (see `isCountableSkillsEntry`). Absent skills dir
 * reads false; other read errors throw so callers can lean
 * unresolved instead of silently falling back to the shadow copy.
 */
export function agentStoreFilesRootHasSkills(filesRoot: string): boolean {
  const skillsDir = path.join(filesRoot, "skills");
  let entries: import("node:fs").Dirent[];
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch (err) {
    if (isAbsentError(err)) {
      return false;
    }
    throw err;
  }
  return entries.some((entry) => {
    if (!isCountableSkillsEntry(entry.name)) {
      return false;
    }
    const kind = direntKind(entry, path.join(skillsDir, entry.name));
    // A symlinked entry never counts: enumeration flags symlinked skill
    // folders incomplete instead of following them, so a store holding
    // only links must not displace real folders under ~/.cursor/skills.
    return kind === "dir" || kind === "file";
  });
}

function skillsDirHasSkillFolder(skillsDir: string): boolean {
  let entries: import("node:fs").Dirent[];
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch (err) {
    if (isAbsentError(err)) {
      return false;
    }
    throw err;
  }
  return entries.some((entry) => {
    if (!isCountableSkillsEntry(entry.name)) {
      return false;
    }
    const kind = direntKind(entry, path.join(skillsDir, entry.name));
    // Same rule as agentStoreFilesRootHasSkills: only real directories
    // are skill folders; symlinked entries do not count.
    return kind === "dir";
  });
}

export interface CanonicalSkillsRoots {
  dotCursor: string;
  agentStoreFiles?: string;
  /**
   * Set by `resolveSyncRoots()` when it resolves the store, so per-key
   * mapping never rescans the directory. Manually built roots (tests)
   * may omit it; the filesystem check then decides.
   */
  agentStoreSkillsCanonical?: boolean;
  /**
   * True when a personal store exists but is link-shaped or ambiguous
   * and had to be rejected (see `personalAgentStoreBaseBlocked`).
   * Skills then have NO safe local source: consumers fail closed
   * instead of falling back to the shadow copy.
   */
  agentStoreBlocked?: boolean;
}

/**
 * Whether the personal agent store is THE canonical skills source (the
 * observable equivalent of Cursor's "Sync Skills for Cloud Agents" being
 * on with the store mounted). When false, `~/.cursor/skills` is canonical
 * and the store is ignored entirely.
 */
/**
 * True when the canonical skills source cannot be used: either roots
 * claim the store is canonical (explicit flag) but no store files root
 * is present, or the store is blocked (link-shaped/ambiguous).
 * Consumers must fail closed for skills keys instead of silently
 * falling back to the shadow copy.
 */
/**
 * True when `child` is `base` or lives under it, comparing
 * normalized absolute forms: forward slashes, trailing separators,
 * `.`/`..` segments, 8.3 short names (via realpath when the path
 * exists) and case on case-folding platforms must not defeat the
 * under-base test that gates the blocked derivation below.
 */
function storePathIsUnderBase(child: string, base: string): boolean {
  const plat = process.platform === "win32" ? path.win32 : path.posix;
  const norm = (p: string): string => {
    let r = p;
    try {
      r = fs.realpathSync.native(r);
    } catch {
      // Nonexistent/hand-built path: fall back to lexical resolution.
    }
    // realpathSync.native may return an extended-length `\\?\` prefix.
    if (r.startsWith("\\\\?\\") || r.startsWith("\\\\.\\")) {
      r = r.slice(4);
      if (r.startsWith("UNC\\")) {
        r = "\\\\" + r.slice(4);
      }
    }
    r = plat.resolve(r);
    const sep = plat.sep;
    while (r.length > sep.length && r.endsWith(sep)) {
      r = r.slice(0, -1);
    }
    return platformFoldsCase() ? r.toLowerCase() : r;
  };
  const c = norm(child);
  const b = norm(base);
  return c === b || c.startsWith(b + plat.sep);
}

function skillsDirHasCountableFile(skillsDir: string): boolean {
  let entries: import("node:fs").Dirent[];
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch (err) {
    if (isAbsentError(err)) {
      return false;
    }
    throw err;
  }
  return entries.some((entry) => {
    if (!isCountableSkillsEntry(entry.name)) {
      return false;
    }
    return direntKind(entry, path.join(skillsDir, entry.name)) === "file";
  });
}

/**
 * Loose-file vs shadow-folder ambiguity: the store holds countable
 * loose files but NO skill folder, while the shadow holds a real
 * folder. Neither side can win wholesale without hiding the other's
 * content (the store's loose keys would mirror-delete from the
 * clone), so skills have no single canonical source: fail closed.
 * An unreadable store is NOT ambiguous here (the lean-canonical path
 * owns it); an unreadable shadow counts as holding folders, matching
 * the verdict in `agentStoreIsCanonicalSkillsRoot`.
 */
export function agentStoreLooseShadowAmbiguous(
  filesRoot: string,
  dotCursor: string
): boolean {
  const storeSkills = path.join(filesRoot, "skills");
  try {
    if (skillsDirHasSkillFolder(storeSkills)) {
      return false;
    }
    if (!skillsDirHasCountableFile(storeSkills)) {
      return false;
    }
  } catch {
    return false;
  }
  try {
    return skillsDirHasSkillFolder(path.join(dotCursor, "skills"));
  } catch {
    return true;
  }
}

/**
 * True when the store's `skills/` holds any countable entry at all,
 * including symlinked ones. A store holding ONLY linked skill
 * folders still "holds skills": treating it as skill-less would
 * silently fall back to the shadow copy and mirror-delete the
 * linked keys the remote clone holds.
 */
function agentStoreSkillsDirHasAnyCountableEntry(filesRoot: string): boolean {
  const skillsDir = path.join(filesRoot, "skills");
  let entries: import("node:fs").Dirent[];
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch (err) {
    if (isAbsentError(err)) {
      return false;
    }
    throw err;
  }
  return entries.some((entry) => isCountableSkillsEntry(entry.name));
}

export function agentStoreCanonicalUnresolved(roots: CanonicalSkillsRoots): boolean {
  if (roots.agentStoreBlocked === true) {
    return true;
  }
  if (roots.agentStoreBlocked === undefined && roots.agentStoreFiles) {
    // Hand-built roots (tests, picker fallbacks) that never set the flag:
    // derive it from the filesystem when the store root is under the real
    // base, so the skills sentinel cannot be bypassed by omitting the flag.
    const base = agentStoreBasePath(process.platform, process.env);
    if (
      base &&
      storePathIsUnderBase(roots.agentStoreFiles, base) &&
      personalAgentStoreBaseBlocked(base)
    ) {
      return true;
    }
    if (
      agentStoreLooseShadowAmbiguous(roots.agentStoreFiles, roots.dotCursor)
    ) {
      return true;
    }
  }
  return roots.agentStoreSkillsCanonical === true && !roots.agentStoreFiles;
}

export function agentStoreIsCanonicalSkillsRoot(roots: CanonicalSkillsRoots): boolean {
  // Blocked wins over every other signal: a blocked store must never be
  // treated as canonical while its root is still present in the snapshot.
  if (roots.agentStoreBlocked === true) {
    return false;
  }
  if (!roots.agentStoreFiles) {
    return false;
  }
  // Hand-built roots may omit the blocked flag while claiming the
  // store canonical: never honor that shortcut when the filesystem
  // derivation (blocked base / loose-vs-shadow ambiguity) says the
  // store cannot be the single canonical source. The two exported
  // predicates must not diverge on blocked.
  if (
    roots.agentStoreBlocked === undefined &&
    agentStoreCanonicalUnresolved(roots)
  ) {
    return false;
  }
  if (typeof roots.agentStoreSkillsCanonical === "boolean") {
    return roots.agentStoreSkillsCanonical;
  }
  let storeHasSkills: boolean;
  try {
    storeHasSkills = agentStoreFilesRootHasSkills(roots.agentStoreFiles);
  } catch {
    // Unreadable store tree (not merely absent): lean canonical.
    // Enumeration of the store then surfaces the failure as incomplete
    // instead of silently falling back to the shadow copy.
    return true;
  }
  if (!storeHasSkills) {
    // No REAL countable entry — but a store holding only linked skill
    // entries still possesses skills. Declare it canonical so the
    // store enumeration pass flags the links incomplete (Push
    // refuses) instead of falling back to the shadow copy, whose
    // publication would mirror-delete the linked remote keys.
    try {
      return agentStoreSkillsDirHasAnyCountableEntry(roots.agentStoreFiles);
    } catch {
      return true;
    }
  }
  // Loose files alone in the store (no skill folder) must not displace
  // real skill folders still under ~/.cursor/skills: wholesale canonical
  // treatment would make those folders invisible to sync. When neither
  // side holds a folder, the store's loose files are the only skills
  // content and the store stays canonical. Store-side and shadow-side
  // read failures lean in OPPOSITE directions: an unreadable store
  // stays canonical (fail closed), an unreadable shadow counts as
  // holding folders (never hide it behind the store).
  let storeHasFolder: boolean;
  try {
    storeHasFolder = skillsDirHasSkillFolder(
      path.join(roots.agentStoreFiles, "skills")
    );
  } catch {
    return true;
  }
  if (storeHasFolder) {
    return true;
  }
  try {
    return !skillsDirHasSkillFolder(path.join(roots.dotCursor, "skills"));
  } catch {
    return false;
  }
}

/**
 * The single root whose `skills/` subtree sync may read or write.
 * `undefined` when the canonical source is unresolved (blocked
 * store, or canonical claimed without a root): callers must fail
 * closed for `skills/**` instead of writing the shadow copy in
 * exactly the states where every other consumer refuses.
 */
export function canonicalSkillsFilesRoot(
  roots: CanonicalSkillsRoots
): string | undefined {
  if (agentStoreCanonicalUnresolved(roots)) {
    return undefined;
  }
  return roots.agentStoreFiles && agentStoreIsCanonicalSkillsRoot(roots)
    ? roots.agentStoreFiles
    : roots.dotCursor;
}

const cacheByBase = new Map<string, string | undefined>();

/**
 * Cached resolution per base directory. The scan touches one small
 * directory; caching keeps `resolveSyncRoots()` cheap on sidebar refresh
 * paths. Keying by base (not platform) keeps env changes — USERPROFILE /
 * LOCALAPPDATA redirection in tests, for example — from ever serving a
 * stale store. A store created mid-session at the same base is picked up
 * after an extension-host restart (or {@link __resetAgentStoreCacheForTests}).
 */
/**
 * One atomic scan of the store base: `filesRoot` and `blocked` from
 * the SAME filesystem instant. Splitting the two questions across
 * separate scans (root here, blocked there) let a component swapped
 * between them produce a stale snapshot (blocked=false with no
 * root, shadow declared canonical). Only hits are cached; a fresh
 * scan every call also revalidates cached roots against junction
 * swaps and second-store ambiguity, as the previous cache did.
 */
export function resolveAgentStoreScan(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): { filesRoot?: string; blocked: boolean } {
  const base = agentStoreBasePath(platform, env);
  if (!base) {
    return { blocked: false };
  }
  const scan = scanPersonalAgentStores(base);
  if (scan.blocked) {
    cacheByBase.delete(base);
    return { blocked: true };
  }
  // Only cache hits: an undefined verdict must not pin the legacy
  // ~/.cursor fallback for the host's lifetime when cloud skill sync
  // creates the personal store mid-session.
  if (scan.filesRoot !== undefined) {
    cacheByBase.set(base, scan.filesRoot);
  }
  return { filesRoot: scan.filesRoot, blocked: false };
}

export function resolveAgentStoreFilesRoot(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const scan = resolveAgentStoreScan(platform, env);
  return scan.blocked ? undefined : scan.filesRoot;
}

export function __resetAgentStoreCacheForTests(): void {
  cacheByBase.clear();
}
