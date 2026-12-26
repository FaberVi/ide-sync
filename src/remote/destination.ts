import * as vscode from "vscode";
import { detectSyncHost } from "../host-kind.js";
import type { SyncDestination, SyncState } from "../types.js";
import { readSyncSetting, updateSyncSetting } from "../ide-config.js";

export const DEFAULT_REPO_BRANCH = "main";
export const DEFAULT_REPO_BASE_PATH = "ide-sync";
/** Older per-host or custom folders still readable until the next Push. */
export const LEGACY_REPO_BASE_PATHS = [
  "sync-data",
  "cursor-sync",
  "devin-sync",
  "antigravity-sync",
] as const;

/** Last per-host folder this IDE published before the uniform `ide-sync/` layout. */
export function previousHostRepoFolder(appName?: string): string {
  const host = detectSyncHost(appName ?? vscode.env.appName);
  switch (host) {
    case "devin":
      return "devin-sync";
    case "antigravity":
      return "antigravity-sync";
    case "cursor":
    case "unsupported":
      return "cursor-sync";
    default: {
      const exhaustive: never = host;
      throw new Error(`Unknown sync host kind: ${String(exhaustive)}`);
    }
  }
}
export const HOST_BRANCH_GROK_BUILD = "grok-build";
export const HOST_BRANCH_DEVIN = "devin";
export const HOST_BRANCH_ANTIGRAVITY = "antigravity";

/** Every host branch a repo may carry (one per supported IDE). */
export const ALL_HOST_BRANCHES = [
  HOST_BRANCH_GROK_BUILD,
  HOST_BRANCH_DEVIN,
  HOST_BRANCH_ANTIGRAVITY,
] as const;

export interface DestinationSettings {
  type: "repo";
  repo: string;
  branch: string;
  path: string;
}

/** Grok Build/Cursor-line use `grok-build`; Devin/Windsurf use `devin`; Antigravity uses `antigravity`. */
export function hostSyncBranch(appName?: string): string {
  const host = detectSyncHost(appName ?? vscode.env.appName);
  switch (host) {
    case "devin":
      return HOST_BRANCH_DEVIN;
    case "antigravity":
      return HOST_BRANCH_ANTIGRAVITY;
    case "cursor":
      return HOST_BRANCH_GROK_BUILD;
    case "unsupported":
      // Fail closed like activeManifestHost: an unsupported host owns
      // no fleet branch, so `grok-build` must never read as its own
      // branch (two opposite verdicts in one module). The default
      // branch is the only safe answer here.
      return DEFAULT_REPO_BRANCH;
    default: {
      const exhaustive: never = host;
      throw new Error(`Unknown sync host kind: ${String(exhaustive)}`);
    }
  }
}

/** Manifest `host` value for the active IDE (fresh manifests only). */
export function activeManifestHost(
  appName?: string
): "grokbuild" | "devin" | "antigravity" | undefined {
  switch (detectSyncHost(appName ?? vscode.env.appName)) {
    case "devin":
      return "devin";
    case "antigravity":
      return "antigravity";
    case "cursor":
      return "grokbuild";
    default:
      return undefined;
  }
}

/** All host branches other than the given one (N-way, for three or more hosts). */
export function otherHostSyncBranches(hostBranch: string): string[] {
  return ALL_HOST_BRANCHES.filter((branch) => branch !== hostBranch);
}

/** First other host branch; prefer `otherHostSyncBranches` for multi-host flows. */
export function otherHostSyncBranch(hostBranch: string): string {
  return otherHostSyncBranches(hostBranch)[0] ?? HOST_BRANCH_DEVIN;
}

/** GitHub owner/repo names are case-insensitive; one identity per repository. */
export function repoIdentityId(owner: string, repo: string): string {
  return `${owner}/${repo}`.toLowerCase();
}

/**
 * Saved branch until this repo is marked migrated. After that, the host branch.
 * Does not write `destination.branch`.
 */
/**
 * Normalize a stored migratedFor value through the same parsing as a fresh
 * destination, so legacy forms ('Foo/Bar.git', URL paste, whitespace) still
 * match the canonical repo identity instead of silently losing migration.
 */
export function normalizeMigratedFor(
  value: string | undefined
): string | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  // Broaden exotic stored forms before giving up: backslash separators,
  // scheme/host/port prefixes left over from a pasted URL.
  const candidates = [
    trimmed,
    trimmed.replace(/\\/g, "/"),
    trimmed
      .replace(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?(?:www\.)?github\.com(?::\d+)?\//i, "")
      .replace(/^(?:www\.)?github\.com(?::\d+)?\//i, ""),
  ];
  for (const candidate of candidates) {
    const parsed = parseOwnerRepo(candidate);
    if (parsed) {
      return repoIdentityId(parsed.owner, parsed.repo);
    }
  }
  return trimmed.toLowerCase();
}

/**
 * ASCII-only case fold for branch-name comparisons. Unicode
 * `toLowerCase()` maps e.g. `İ` (U+0130) to `i̇`, letting a
 * hand-edited `MA\u0130N` slip past the main/fleet guards and fork
 * the sync onto a lookalike branch (which then collides under
 * NTFS folding). GitHub branch names here are ASCII vocabulary.
 */
function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

export function effectiveSyncBranch(
  settings: DestinationSettings,
  migratedFor: string | undefined,
  appName?: string
): string {
  const parsed = parseOwnerRepo(settings.repo);
  const id = parsed ? repoIdentityId(parsed.owner, parsed.repo) : "";
  if (id && normalizeMigratedFor(migratedFor) === id) {
    return hostSyncBranch(appName);
  }
  const saved = settings.branch || DEFAULT_REPO_BRANCH;
  if (!isSafeSyncBranchName(saved)) {
    warnUnsafeBranchOnce(saved);
    return DEFAULT_REPO_BRANCH;
  }
  // A hand-edited destination.branch pointing at another IDE's fleet branch
  // must never be trusted pre-migration: the manifest guard alone cannot
  // stop a push onto an empty/hostless foreign branch, which would then
  // block the real owner. Fall back to the default branch (the migration
  // path splitting main into host branches remains available from there).
  const ownBranch = hostSyncBranch(appName);
  // Case variants count too (`Devin`, `GROK-BUILD`): isSafeSyncBranchName
  // accepts uppercase, and a lookalike branch would fragment the fleet
  // layout while skipping migration entirely.
  if (
    saved !== ownBranch &&
    (ALL_HOST_BRANCHES as readonly string[]).includes(asciiLower(saved))
  ) {
    warnForeignFleetBranchOnce(saved, ownBranch);
    return DEFAULT_REPO_BRANCH;
  }
  // Case variants of the default branch (`Main`, `MAIN`) are a
  // DIFFERENT branch on case-sensitive remotes: trusting the spelling
  // would silently fork the sync onto a lookalike branch no other
  // machine reads. Only the exact default spelling is trusted.
  if (
    asciiLower(saved) === DEFAULT_REPO_BRANCH &&
    saved !== DEFAULT_REPO_BRANCH
  ) {
    warnCaseVariantBranchOnce(saved);
    return DEFAULT_REPO_BRANCH;
  }
  return saved;
}

/**
 * Bounded warn-once: each set caps at 32 keys with LRU eviction of
 * the single oldest key (never a wholesale clear a settings-churn
 * cycle could turn into unbounded re-warnings), and a key is only
 * recorded after its log line actually landed — a failed log must
 * not permanently silence that value for the session.
 */
const WARN_ONCE_CAP = 32;

function warnBranchOnce(
  warned: Set<string>,
  key: string,
  logLine: () => string
): void {
  if (warned.has(key)) {
    return;
  }
  void import("../diagnostics.js")
    .then(({ getLogger }) => {
      getLogger().appendLine(logLine());
      if (!warned.has(key)) {
        if (warned.size >= WARN_ONCE_CAP) {
          const oldest = warned.values().next().value;
          if (oldest !== undefined) {
            warned.delete(oldest);
          }
        }
        warned.add(key);
      }
    })
    .catch(() => undefined);
}

function sanitizeBranchForLog(branch: string): string {
  return branch.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 80);
}

const warnedForeignBranches = new Set<string>();

function warnForeignFleetBranchOnce(saved: string, ownBranch: string): void {
  warnBranchOnce(
    warnedForeignBranches,
    `${asciiLower(saved)}->${ownBranch}`,
    () =>
      `[${new Date().toISOString()}] destination.branch "${sanitizeBranchForLog(saved)}" is another IDE's sync branch; using ${DEFAULT_REPO_BRANCH} instead of ${saved}. Fix destination.branch in settings.`
  );
}

const warnedCaseVariantBranches = new Set<string>();

function warnCaseVariantBranchOnce(saved: string): void {
  warnBranchOnce(warnedCaseVariantBranches, saved.toLowerCase(), () =>
    `[${new Date().toISOString()}] destination.branch "${sanitizeBranchForLog(saved)}" differs only by case from the default branch "${DEFAULT_REPO_BRANCH}"; using ${DEFAULT_REPO_BRANCH} instead. Fix destination.branch in settings.`
  );
}

/**
 * Branch names flow into git argv (checkout -B <branch>, refs/...): a
 * leading "-" would parse as an option, and ref-illegal characters would
 * corrupt refs. Anything unsafe falls back to the default branch.
 */
export function isSafeSyncBranchName(branch: string): boolean {
  if (
    branch.length === 0 ||
    branch.length > 255 ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch === "@" ||
    branch.includes("@{") ||
    /[\s\u0000-\u001f\u007f~^:?*[\\]/.test(branch)
  ) {
    return false;
  }
  // git check-ref-format, per component: no empty component, no
  // leading dot, no trailing `.lock` (a non-final `a/.lock/b` is
  // just as illegal as a final one).
  return branch
    .split("/")
    .every(
      (seg) =>
        seg.length > 0 && !seg.startsWith(".") && !seg.endsWith(".lock")
    );
}

const warnedUnsafeBranches = new Set<string>();

/** One-time-per-value warning when an unsafe branch falls back to the default. */
function warnUnsafeBranchOnce(branch: string): void {
  warnBranchOnce(warnedUnsafeBranches, branch, () =>
    `[${new Date().toISOString()}] destination.branch "${sanitizeBranchForLog(branch)}" is not a safe git branch name; using ${DEFAULT_REPO_BRANCH} instead. Fix destination.branch in settings.`
  );
}

export function readDestinationSettings(): DestinationSettings {
  const rawBranch =
    (readSyncSetting<string>("destination.branch") ?? DEFAULT_REPO_BRANCH).trim() ||
    DEFAULT_REPO_BRANCH;
  if (!isSafeSyncBranchName(rawBranch)) {
    warnUnsafeBranchOnce(rawBranch);
  }
  // Case-variant default branch: normalize here too, since settings
  // branch feeds identity resolution on paths that never consult
  // effectiveSyncBranch.
  const isCaseVariantDefault =
    asciiLower(rawBranch) === DEFAULT_REPO_BRANCH &&
    rawBranch !== DEFAULT_REPO_BRANCH;
  if (isCaseVariantDefault) {
    warnCaseVariantBranchOnce(rawBranch);
  }
  // Fleet guard at READ time too (same rule as effectiveSyncBranch):
  // a foreign-host branch or a case variant of any fleet branch —
  // including this host's own (`DEVIN` on Devin) — must not survive
  // into persisted state via consumers that read settings.branch
  // verbatim (e.g. migration rollback), where it would resurrect
  // the foreign branch as this host's destination.
  const ownBranch = hostSyncBranch();
  const isForeignFleetBranch =
    rawBranch !== ownBranch &&
    (ALL_HOST_BRANCHES as readonly string[]).includes(asciiLower(rawBranch));
  if (isForeignFleetBranch) {
    warnForeignFleetBranchOnce(rawBranch, ownBranch);
  }
  return {
    type: "repo",
    repo: (readSyncSetting<string>("destination.repo") ?? "").trim(),
    branch:
      isSafeSyncBranchName(rawBranch) &&
      !isCaseVariantDefault &&
      !isForeignFleetBranch
        ? rawBranch
        : DEFAULT_REPO_BRANCH,
    // Every host branch publishes the same `ide-sync/` folder. A leftover
    // destination.path only matters as a legacy folder to read once.
    path: DEFAULT_REPO_BASE_PATH,
  };
}

export function isLegacyGistConfigured(): boolean {
  const raw = readSyncSetting<unknown>("destination.type");
  const typeRaw = (typeof raw === "string" ? raw : "repo").trim();
  return typeRaw.toLowerCase() === "gist";
}

export function normalizeBasePath(path: string): string {
  const normalized = path
    .replace(/\\/g, "/")
    .trim()
    .replace(/^\/+|\/+$/g, "");
  if (!normalized) {
    return DEFAULT_REPO_BASE_PATH;
  }
  // Traversal or empty segments can never be a legitimate in-repo folder:
  // fall back to the default instead of escaping the intended prefix.
  if (
    normalized
      .split("/")
      .some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    return DEFAULT_REPO_BASE_PATH;
  }
  return normalized;
}

const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

export function parseOwnerRepo(
  repo: string
): { owner: string; repo: string } | undefined {
  const trimmed = repo.trim();
  let candidate = trimmed;
  let isUrlForm = false;
  let isScpForm = false;
  const sshScp = /^git@github\.com:(.+)$/i.exec(candidate);
  // http/https/ssh/git schemes with optional userinfo/port on (www.)github.com.
  const urlForm =
    /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?(?:www\.)?github\.com(?::\d+)?\/(.*)$/i.exec(
      candidate
    );
  const schemelessHost = /^(?:www\.)?github\.com(?::\d+)?\/(.*)$/i.exec(candidate);
  if (sshScp) {
    candidate = sshScp[1]!;
    isUrlForm = true;
    isScpForm = true;
  } else if (urlForm) {
    candidate = urlForm[1]!;
    isUrlForm = true;
  } else if (schemelessHost) {
    candidate = schemelessHost[1]!;
    isUrlForm = true;
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    // A non-GitHub URL can never identify this repository.
    return undefined;
  }
  // Query/fragment never identify the repository.
  candidate = candidate.split(/[?#]/)[0] ?? candidate;
  if (isScpForm && candidate.split("/").some((seg) => seg === "")) {
    return undefined;
  }
  const parts = candidate.split("/").filter(Boolean);
  // Pasted GitHub URLs may carry /tree/... or /blob/... suffix paths:
  // only the first two segments (owner/repo) identify the repository.
  // SCP-like SSH syntax has no suffix semantics: exactly two segments.
  if (isScpForm ? parts.length !== 2 : isUrlForm ? parts.length < 2 : parts.length !== 2) {
    return undefined;
  }
  const owner = parts[0]!;
  // Strip a single trailing ".git" from the repo segment only, so
  // "repo.git" (a repository literally named with one suffix) survives the
  // same way for URL and plain forms.
  let repoName = parts[1]!;
  if (/\.git$/i.test(repoName)) {
    repoName = repoName.slice(0, -4);
  }
  if (!GITHUB_OWNER_RE.test(owner) || owner.includes("--")) {
    return undefined;
  }
  if (!GITHUB_REPO_RE.test(repoName)) {
    return undefined;
  }
  // GitHub validly allows leading-dot names (owner/.github, .dotfiles);
  // only the bare dot segments are not repositories. A name that is only
  // hyphens or starts with '-' is invalid upstream.
  if (
    repoName === "." ||
    repoName === ".." ||
    repoName.startsWith("-") ||
    /^-+$/.test(repoName)
  ) {
    return undefined;
  }
  return { owner, repo: repoName };
}

export type DestinationSettingsPatch = Partial<{
  repo: string;
  branch: string;
  path: string;
}>;

/** Persist destination fields to global VS Code settings (normalizes path). */
export async function persistDestinationSettings(
  patch: DestinationSettingsPatch
): Promise<DestinationSettings> {
  const current = readDestinationSettings();

  if (patch.repo !== undefined) {
    const trimmed = patch.repo.trim();
    // Canonicalize parseable forms to owner/repo: a pasted credential-
    // bearing URL (https://ghp_xxx@github.com/...) must never be persisted
    // verbatim into plaintext settings.json.
    const parsed = parseOwnerRepo(trimmed);
    const repo = parsed ? `${parsed.owner}/${parsed.repo}` : trimmed;
    if (repo !== current.repo) {
      await updateSyncSetting("destination.repo", repo);
    }
  }
  if (patch.branch !== undefined) {
    const rawBranch = patch.branch.trim() || DEFAULT_REPO_BRANCH;
    // Persist only ref-safe names, canonicalizing like the readers:
    // a case-variant of `main` persists as `main`; a foreign-host
    // branch (or a case variant of any fleet branch, including this
    // host's own) is never written — the writer must not recreate
    // the exact values read/effective then neutralize per read.
    let branch = current.branch;
    if (isSafeSyncBranchName(rawBranch)) {
      const ownBranch = hostSyncBranch();
      if (asciiLower(rawBranch) === DEFAULT_REPO_BRANCH) {
        branch = DEFAULT_REPO_BRANCH;
      } else if (
        rawBranch !== ownBranch &&
        (ALL_HOST_BRANCHES as readonly string[]).includes(
          asciiLower(rawBranch)
        )
      ) {
        branch = current.branch;
      } else {
        branch = rawBranch;
      }
    }
    if (branch !== current.branch) {
      await updateSyncSetting("destination.branch", branch);
    }
  }
  if (patch.path !== undefined) {
    const path = normalizeBasePath(patch.path);
    if (path !== current.path) {
      await updateSyncSetting("destination.path", path);
    }
  }

  return readDestinationSettings();
}

export function cloneIdentityKey(dest: {
  owner: string;
  repo: string;
  branch: string;
  basePath: string;
}): string {
  return `${dest.owner}/${dest.repo}`.toLowerCase() + `@${dest.branch}:${dest.basePath}`;
}

export function applyRepoSettingsToSyncState(
  state: SyncState | undefined,
  settings: DestinationSettings
): SyncState | undefined {
  const parsed = parseOwnerRepo(settings.repo);
  if (!parsed || !state) {
    return state;
  }

  // After migration the effective branch is the host branch, not the saved
  // one: writing settings.branch here would regress destination.branch (and
  // the clone identity) back to the deleted main on every settings apply.
  const branch = effectiveSyncBranch(settings, state.mainBranchMigratedFor);
  const destination: SyncDestination = {
    type: "repo",
    owner: parsed.owner,
    repo: parsed.repo,
    branch,
    basePath: settings.path,
  };

  const identity = cloneIdentityKey({
    owner: parsed.owner,
    repo: parsed.repo,
    branch,
    basePath: settings.path,
  });
  const storedIdentity = state.cloneIdentity
    ? state.cloneIdentity.replace(/^([^@]+)@/, (_m, id: string) => `${id.toLowerCase()}@`)
    : undefined;
  const identityChanged = storedIdentity !== undefined && storedIdentity !== identity;

  return {
    ...state,
    destination,
    completedFileSync: identityChanged ? false : state.completedFileSync,
    cloneIdentity: identityChanged ? undefined : state.cloneIdentity,
  };
}

export function normalizeSyncStateDestination(
  state: SyncState,
  settings?: DestinationSettings
): SyncState {
  const destSettings = settings ?? readDestinationSettings();
  if (state.destination?.type === "repo" && state.destination.owner && state.destination.repo) {
    // Heal stale branch/basePath and non-canonical owner/repo forms
    // (case, trailing .git) instead of trusting the stored destination
    // verbatim forever.
    const storedParsed = parseOwnerRepo(
      `${state.destination.owner}/${state.destination.repo}`
    );
    const healed: SyncDestination = {
      type: "repo",
      owner: storedParsed?.owner ?? state.destination.owner,
      repo: storedParsed?.repo ?? state.destination.repo,
      branch: effectiveSyncBranch(destSettings, state.mainBranchMigratedFor),
      basePath: destSettings.path,
    };
    const unchanged =
      healed.owner === state.destination.owner &&
      healed.repo === state.destination.repo &&
      healed.branch === state.destination.branch &&
      healed.basePath === state.destination.basePath;
    return unchanged ? state : { ...state, destination: healed };
  }
  const parsed = parseOwnerRepo(destSettings.repo);
  if (!parsed) {
    return state;
  }
  return {
    ...state,
    destination: {
      type: "repo",
      owner: parsed.owner,
      repo: parsed.repo,
      branch: effectiveSyncBranch(destSettings, state.mainBranchMigratedFor),
      basePath: destSettings.path,
    },
  };
}

export function isRepoDestinationConfigured(): boolean {
  return parseOwnerRepo(readDestinationSettings().repo) !== undefined;
}

export function hasRemoteDestination(state: SyncState | undefined): boolean {
  if (!state) {
    return false;
  }
  const normalized = normalizeSyncStateDestination(state);
  return Boolean(
    normalized.destination?.type === "repo" &&
      normalized.destination.owner &&
      normalized.destination.repo
  );
}

export function destinationFromSettings(
  settings: DestinationSettings,
  migratedFor?: string
): SyncDestination | undefined {
  const parsed = parseOwnerRepo(settings.repo);
  if (!parsed) {
    return undefined;
  }
  return {
    type: "repo",
    owner: parsed.owner,
    repo: parsed.repo,
    // Never persist the pre-migration saved branch after migration.
    branch: effectiveSyncBranch(settings, migratedFor),
    basePath: settings.path,
  };
}

export function syncStateIdentity(state: SyncState): string {
  const normalized = normalizeSyncStateDestination(state);
  const d = normalized.destination;
  if (d?.owner && d.repo) {
    return (
      `${d.owner}/${d.repo}`.toLowerCase() + `@${d.branch ?? DEFAULT_REPO_BRANCH}`
    );
  }
  return "";
}

export function remoteUrlForState(state: SyncState): string | undefined {
  const normalized = normalizeSyncStateDestination(state);
  const d = normalized.destination;
  if (!d?.owner || !d.repo) {
    return undefined;
  }
  const branch = d.branch || DEFAULT_REPO_BRANCH;
  const base = d.basePath || readDestinationSettings().path;
  const encodeSegments = (value: string): string =>
    value
      .split("/")
      .map((seg) =>
        seg === "."
          ? "%2E"
          : seg === ".."
            ? "%2E%2E"
            : encodeURIComponent(seg)
      )
      .join("/");
  return `https://github.com/${encodeURIComponent(d.owner)}/${encodeURIComponent(d.repo)}/tree/${encodeSegments(branch)}/${encodeSegments(base)}`;
}

export function buildRepoSyncState(options: {
  previous?: SyncState;
  owner: string;
  repo: string;
  branch: string;
  basePath: string;
  checksums: Record<string, string>;
  direction: "push" | "pull";
  completedFileSync: boolean;
  pendingDeletions?: readonly string[];
}): SyncState {
  const identity = cloneIdentityKey({
    owner: options.owner,
    repo: options.repo,
    branch: options.branch,
    basePath: options.basePath,
  });
  const pendingDeletions =
    options.pendingDeletions !== undefined
      ? [...options.pendingDeletions].sort()
      : options.previous?.pendingDeletions;
  const repoId = repoIdentityId(options.owner, options.repo);
  const previousMigratedFor = options.previous?.mainBranchMigratedFor;
  const migratedFor =
    normalizeMigratedFor(previousMigratedFor) === repoId
      ? repoId
      : previousMigratedFor && parseOwnerRepo(previousMigratedFor.trim()) === undefined
        ? // Exotic-but-same-repo stored form we cannot parse: preserve the
          // marker verbatim instead of irreversibly un-migrating the repo.
          previousMigratedFor
        : undefined;
  return {
    lastSyncTimestamp: new Date().toISOString(),
    lastSyncDirection: options.direction,
    destination: {
      type: "repo",
      owner: options.owner,
      repo: options.repo,
      branch: options.branch,
      basePath: options.basePath,
    },
    localChecksums: options.checksums,
    remoteChecksums: options.checksums,
    completedFileSync: options.completedFileSync,
    cloneIdentity: options.completedFileSync ? identity : options.previous?.cloneIdentity,
    ...(pendingDeletions !== undefined ? { pendingDeletions } : {}),
    ...(migratedFor ? { mainBranchMigratedFor: migratedFor } : {}),
  };
}
