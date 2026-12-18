import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { runGit } from "./git-cli.js";
import { resolveSyncRoots } from "./paths.js";
import { t } from "./sidebar/i18n.js";
import { getSyncClonePath, loadRepoIdentity } from "./sync-clone.js";
import { cloneAbsForSyncKey } from "./sync-copy.js";
import { openSyncKeyFile, syncKeyOpenCandidates } from "./sync-key-picker.js";
import { syncKeyToAbsolutePath } from "./sync-local-deletes.js";
import { cloneBaseAbs } from "./clone-sync-files.js";
import { pathIsInsideDirectory } from "./rollback.js";
import { activeHostKind, activeHostScopeRoots } from "./host-profile.js";

export const REMOTE_SYNC_KEY_SCHEME = "cursor-sync-remote";

/** Origin blobs larger than this stay out of the text diff. */
export const REMOTE_BLOB_MAX_BYTES = 1_048_576;

const REMOTE_TEXT_CACHE_TTL_MS = 60_000;

const remoteTextByUri = new Map<string, { text: string; atMs: number }>();

export function __resetRemoteSyncKeyCacheForTests(): void {
  remoteTextByUri.clear();
}

/**
 * Canonical form for URI-derived sync keys: percent-decoding, separator
 * and duplicate-slash normalization, so the provider, the cache key, and
 * the blob pathspec all agree on one key per file.
 */
function normalizeSyncKeyFromUriPath(rawPath: string): string {
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    // Malformed percent-encoding: keep the raw form (blob read will miss).
  }
  return decoded
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+/, "");
}

function hasDotDot(value: string): boolean {
  return value.split(/[/\\]/).includes("..");
}

/** `origin/<branch>:<basePath>/<syncKey>`, or undefined when the path is unsafe. */
export function originBlobPathspec(
  branch: string,
  basePath: string,
  syncKey: string
): string | undefined {
  if (hasDotDot(branch) || hasDotDot(basePath) || hasDotDot(syncKey)) {
    return undefined;
  }
  const base = basePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const key = syncKey.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!branch || !base || !key || branch.includes(":") || key.includes(":")) {
    return undefined;
  }
  return `origin/${branch}:${base}/${key}`;
}

export async function readOriginBlob(
  clonePath: string,
  branch: string,
  basePath: string,
  syncKey: string
): Promise<{ ok: true; text: string } | { ok: false }> {
  const pathspec = originBlobPathspec(branch, basePath, syncKey);
  if (!pathspec) {
    return { ok: false };
  }
  let stdout: string;
  try {
    const result = await runGit({
      args: ["show", pathspec],
      cwd: clonePath,
    });
    stdout = result.stdout;
  } catch {
    // A missing blob is a git error. The caller opens the on-disk file instead.
    return { ok: false };
  }
  if (stdout.includes("\0") || Buffer.byteLength(stdout, "utf8") > REMOTE_BLOB_MAX_BYTES) {
    return { ok: false };
  }
  return { ok: true, text: stdout };
}

function uriCacheKey(uri: vscode.Uri): string {
  const query = "query" in uri && typeof uri.query === "string" ? uri.query : "";
  return `${uri.scheme}:${normalizeSyncKeyFromUriPath(uri.path)}?${query}`;
}

export function remoteSyncKeyUri(syncKey: string, ref: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: REMOTE_SYNC_KEY_SCHEME,
    path: `/${syncKey}`,
    query: `ref=${encodeURIComponent(ref)}`,
  });
}

const REMOTE_TEXT_CACHE_MAX = 50;

function rememberRemoteText(cacheKey: string, text: string): void {
  remoteTextByUri.set(cacheKey, { text, atMs: Date.now() });
  while (remoteTextByUri.size > REMOTE_TEXT_CACHE_MAX) {
    const oldest = remoteTextByUri.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    remoteTextByUri.delete(oldest);
  }
}

async function cloneHeadShort(context: vscode.ExtensionContext): Promise<string> {
  try {
    const result = await runGit({
      args: ["rev-parse", "HEAD"],
      cwd: getSyncClonePath(context),
    });
    return result.stdout.trim().slice(0, 12);
  } catch {
    return "";
  }
}

function remoteCacheKey(
  identity: { owner: string; repo: string; branch: string; basePath: string },
  uri: vscode.Uri,
  headSha: string
): string {
  return `${identity.owner}/${identity.repo}@${identity.branch}:${identity.basePath}\u0000${headSha}\u0000${uriCacheKey(uri)}`;
}

export async function provideRemoteSyncKeyText(
  uri: vscode.Uri,
  context: vscode.ExtensionContext
): Promise<string> {
  const identity = await loadRepoIdentity(context);
  const syncKey = normalizeSyncKeyFromUriPath(uri.path);
  if (!identity) {
    throw new Error(t("remoteBlobUnavailable"));
  }
  // Validate the pathspec before any git call: a climbing path must
  // never reach git at all.
  if (!originBlobPathspec(identity.branch, identity.basePath, syncKey)) {
    throw new Error(t("remoteBlobUnavailable"));
  }
  const headSha = await cloneHeadShort(context);
  // Cache key includes the resolved identity: a destination switch reusing
  // the same branch/base label must never serve the previous repo's blob.
  // Entries expire quickly: after a pull the origin blob changes under
  // the same key, and a stale diff side must never masquerade as current.
  const cacheKey = remoteCacheKey(identity, uri, headSha);
  let cached = remoteTextByUri.get(cacheKey);
  if (cached === undefined && headSha === "") {
    // HEAD unreadable right now: an entry remembered under a known HEAD
    // for this identity+URI is still better than a refetch; reuse it
    // (TTL below still applies).
    const prefix = `${identity.owner}/${identity.repo}@${identity.branch}:${identity.basePath}\u0000`;
    const suffix = `\u0000${uriCacheKey(uri)}`;
    for (const [key, entry] of remoteTextByUri) {
      if (key.startsWith(prefix) && key.endsWith(suffix)) {
        cached = entry;
        break;
      }
    }
  }
  if (cached !== undefined) {
    if (Date.now() - cached.atMs < REMOTE_TEXT_CACHE_TTL_MS) {
      return cached.text;
    }
    remoteTextByUri.delete(cacheKey);
  }
  const blob = await readOriginBlob(
    getSyncClonePath(context),
    identity.branch,
    identity.basePath,
    syncKey
  );
  if (!blob.ok) {
    throw new Error(t("remoteBlobUnavailable"));
  }
  rememberRemoteText(cacheKey, blob.text);
  return blob.text;
}

export function registerRemoteSyncKeyProvider(
  context: vscode.ExtensionContext
): vscode.Disposable {
  return vscode.workspace.registerTextDocumentContentProvider(REMOTE_SYNC_KEY_SCHEME, {
    provideTextDocumentContent: (uri) => provideRemoteSyncKeyText(uri, context),
  });
}

function syncKeyFileName(syncKey: string): string {
  const parts = syncKey.split("/");
  return parts[parts.length - 1] || syncKey;
}

async function fileExists(absPath: string): Promise<boolean> {
  try {
    return (await fs.stat(absPath)).isFile();
  } catch {
    return false;
  }
}

function confinedSyncPath(
  candidate: string | undefined,
  allowed: readonly string[]
): string | undefined {
  if (!candidate) {
    return undefined;
  }
  const resolved = path.resolve(candidate);
  return allowed.includes(resolved) ? resolved : undefined;
}

/**
 * Realpath confinement (mirrors openSyncKeyFile): lexical containment is
 * not enough — a junction under a sync root can point the diff's local
 * side at files outside every sync root. Returns the realpath only when
 * it lands inside one of the allowed roots' realpaths.
 */
async function confinedRealSyncPath(
  candidate: string | undefined,
  allowedRoots: readonly string[]
): Promise<string | undefined> {
  if (!candidate) {
    return undefined;
  }
  let realCandidate: string;
  try {
    realCandidate = await fs.realpath(candidate);
  } catch {
    return undefined;
  }
  for (const root of allowedRoots) {
    let realRoot: string;
    try {
      realRoot = await fs.realpath(root);
    } catch {
      continue;
    }
    if (pathIsInsideDirectory(realCandidate, realRoot)) {
      return realCandidate;
    }
  }
  return undefined;
}

async function showDiff(
  left: vscode.Uri,
  right: vscode.Uri,
  syncKey: string
): Promise<void> {
  await vscode.commands.executeCommand(
    "vscode.diff",
    left,
    right,
    t("syncKeyDiffTitle", { name: syncKeyFileName(syncKey) }),
    { preview: true, viewColumn: vscode.ViewColumn.One }
  );
}

/**
 * Open a remote-versus-local diff when both sides exist.
 * A missing side, or an origin blob that is missing, binary, or over 1 MiB,
 * opens the on-disk file instead and never uses the remote scheme.
 */
export async function openSyncKeyComparison(
  syncKey: string,
  context: vscode.ExtensionContext,
  kind: "local" | "incoming" | "diverged"
): Promise<void> {
  const identity = await loadRepoIdentity(context);
  if (!identity) {
    await openSyncKeyFile(syncKey, context);
    return;
  }
  const clone = {
    clonePath: getSyncClonePath(context),
    basePath: identity.basePath,
  };
  const roots = resolveSyncRoots();
  const allowed = syncKeyOpenCandidates(syncKey, roots, clone);
  let cursorAbs: string | undefined;
  try {
    cursorAbs = confinedSyncPath(
      syncKeyToAbsolutePath(syncKey, roots, { readOnly: true }),
      allowed
    );
  } catch {
    cursorAbs = undefined;
  }
  let cloneAbs: string | undefined;
  try {
    cloneAbs = confinedSyncPath(
      cloneAbsForSyncKey(clone.clonePath, clone.basePath, syncKey),
      allowed
    );
  } catch {
    cloneAbs = undefined;
  }
  // Realpath confinement on both sides before any Uri.file reaches the
  // diff editor (the lexical candidate check above is not sufficient).
  // Local roots are the HOST scope roots (same set the picker trusts),
  // not just the cursor pair: Devin/Antigravity live files sit under
  // their own roots and must confine against those.
  let localRoots: string[];
  try {
    localRoots = [...activeHostScopeRoots()];
  } catch {
    const host = activeHostKind();
    localRoots =
      host === "devin" || host === "antigravity"
        ? []
        : [roots.cursorUser, roots.dotCursor];
  }
  cursorAbs = await confinedRealSyncPath(cursorAbs, localRoots);
  let cloneBaseRoots: string[] = [];
  try {
    cloneBaseRoots = [cloneBaseAbs(clone.clonePath, clone.basePath)];
  } catch {
    // Unsafe basePath: no clone root is trustworthy; confinedRealSyncPath
    // with no roots confines nothing, and the caller falls back to the
    // picker's own handling.
  }
  cloneAbs = await confinedRealSyncPath(cloneAbs, cloneBaseRoots);

  if (kind === "local") {
    if (
      cursorAbs &&
      cloneAbs &&
      (await fileExists(cursorAbs)) &&
      (await fileExists(cloneAbs))
    ) {
      await showDiff(vscode.Uri.file(cloneAbs), vscode.Uri.file(cursorAbs), syncKey);
      return;
    }
    await openSyncKeyFile(syncKey, context);
    return;
  }

  let localSide: string | undefined;
  if (cursorAbs && (await fileExists(cursorAbs))) {
    localSide = cursorAbs;
  } else if (cloneAbs && (await fileExists(cloneAbs))) {
    localSide = cloneAbs;
  }
  if (!localSide) {
    await openSyncKeyFile(syncKey, context);
    return;
  }
  const blob = await readOriginBlob(
    clone.clonePath,
    identity.branch,
    identity.basePath,
    syncKey
  );
  if (!blob.ok) {
    await openSyncKeyFile(syncKey, context);
    return;
  }
  const remoteUri = remoteSyncKeyUri(syncKey, `origin/${identity.branch}`);
  rememberRemoteText(
    remoteCacheKey(identity, remoteUri, await cloneHeadShort(context)),
    blob.text
  );
  await showDiff(remoteUri, vscode.Uri.file(localSide), syncKey);
}
