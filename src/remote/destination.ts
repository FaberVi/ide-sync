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
      // Callers guard unsupported hosts before syncing; keep the historic
      // default so status/read paths stay total.
      return HOST_BRANCH_GROK_BUILD;
    default: {
      const exhaustive: never = host;
      throw new Error(`Unknown sync host kind: ${String(exhaustive)}`);
    }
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
  return saved;
}

/**
 * Branch names flow into git argv (checkout -B <branch>, refs/...): a
 * leading "-" would parse as an option, and ref-illegal characters would
 * corrupt refs. Anything unsafe falls back to the default branch.
 */
export function isSafeSyncBranchName(branch: string): boolean {
  return (
    branch.length > 0 &&
    branch.length <= 255 &&
    !branch.startsWith("-") &&
    !branch.startsWith("/") &&
    !branch.endsWith("/") &&
    !branch.endsWith(".") &&
    !branch.endsWith(".lock") &&
    !branch.includes("..") &&
    !branch.includes("//") &&
    !/[\s\u0000-\u001f\u007f~^:?*[\\]/.test(branch)
  );
}

const warnedUnsafeBranches = new Set<string>();

/** One-time-per-value warning when an unsafe branch falls back to the default. */
function warnUnsafeBranchOnce(branch: string): void {
  if (warnedUnsafeBranches.has(branch)) {
    return;
  }
  warnedUnsafeBranches.add(branch);
  void import("../diagnostics.js")
    .then(({ getLogger }) => {
      getLogger().appendLine(
        `[${new Date().toISOString()}] destination.branch "${branch.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 80)}" is not a safe git branch name; using ${DEFAULT_REPO_BRANCH} instead. Fix destination.branch in settings.`
      );
    })
    .catch(() => undefined);
}

export function readDestinationSettings(): DestinationSettings {
  const rawBranch =
    (readSyncSetting<string>("destination.branch") ?? DEFAULT_REPO_BRANCH).trim() ||
    DEFAULT_REPO_BRANCH;
  if (!isSafeSyncBranchName(rawBranch)) {
    warnUnsafeBranchOnce(rawBranch);
  }
  return {
    type: "repo",
    repo: (readSyncSetting<string>("destination.repo") ?? "").trim(),
    branch: isSafeSyncBranchName(rawBranch) ? rawBranch : DEFAULT_REPO_BRANCH,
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
    // Persist only ref-safe names: anything else would read back as the
    // default branch while settings.json shows a different name.
    const branch = isSafeSyncBranchName(rawBranch) ? rawBranch : current.branch;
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
