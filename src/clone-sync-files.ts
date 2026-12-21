import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Manifest, SyncFileEntry } from "./types.js";
import { computeChecksum } from "./packaging.js";
import {
  enumerateSyncFiles,
  gistFileNameToSyncKey,
  isToggleOffPreservedSyncKey,
  isExcludedSyncKey,
  type SyncRoots,
} from "./paths.js";
import { enumerateActiveHostFiles, isBlockedActiveHostSyncKey } from "./host-profile.js";
import { isActiveAllowlistedSyncKey } from "./allowlisted-sync-key.js";
import { isLegacyDashedRelative } from "./remote/path-map.js";
import {
  excludeJsonKeysForSyncKey,
  stripExcludedJsonKeys,
} from "./json-key-filter.js";
import { writeAtomicFile } from "./atomic-file-write.js";
import { getLogger } from "./diagnostics.js";
import { ensureParentDirectory } from "./rollback.js";
import {
  canonicalManifestFiles,
  canonicalManifestHost,
  canonicalSyncKey,
} from "./sync-key-canon.js";

export const MANIFEST_NAME = "manifest.json";
const CURSOR_CHAT_ROOT_FILE = "cursor-chat.json";
const CHAT_BUNDLES_ROOT_FILE = "chat-bundles.json";
const SPECIAL_ROOT_FILES = new Set([
  MANIFEST_NAME,
  CURSOR_CHAT_ROOT_FILE,
  CHAT_BUNDLES_ROOT_FILE,
]);

function assertContainedSegments(segments: string[], what: string): void {
  // On POSIX, backslash and colon are legal filename characters
  // (`a:b.txt`, `a\b.txt`): rejecting them would abort a whole push/pull
  // over one odd-but-harmless local filename. On Windows they are
  // separators/drive syntax and must stay rejected.
  const posixNames = process.platform !== "win32";
  for (const seg of segments) {
    if (
      seg === "" ||
      seg === "." ||
      seg === ".." ||
      seg.includes("\0") ||
      (!posixNames && (seg.includes("\\") || /^[A-Za-z]:/.test(seg)))
    ) {
      throw new Error(`Refusing ${what} with unsafe segment: ${seg}`);
    }
  }
}

export function cloneBaseAbs(clonePath: string, basePath: string): string {
  const segments = basePath.split("/").filter(Boolean);
  assertContainedSegments(segments, "clone base path");
  if (segments.length === 0) {
    // An empty base would put the manifest at the clone root, colliding
    // with other hosts sharing the repo. Destination normalization maps
    // empty to the host default upstream, so empty here is a bug.
    throw new Error("Refusing empty clone base path");
  }
  return path.join(clonePath, ...segments);
}

export function cloneAbsForSyncKey(
  clonePath: string,
  basePath: string,
  syncKey: string
): string {
  const segments = syncKey.split("/");
  assertContainedSegments(segments, "sync key");
  const base = cloneBaseAbs(clonePath, basePath);
  const resolved = path.resolve(base, ...segments);
  const resolvedBase = path.resolve(base);
  if (
    resolved !== resolvedBase &&
    !resolved.startsWith(resolvedBase + path.sep)
  ) {
    throw new Error(`Refusing sync key escaping the clone base: ${syncKey}`);
  }
  return resolved;
}

export function cloneManifestAbs(clonePath: string, basePath: string): string {
  return path.join(cloneBaseAbs(clonePath, basePath), MANIFEST_NAME);
}

export async function writeAtomic(absPath: string, content: Buffer): Promise<void> {
  await writeAtomicFile(absPath, content, ensureParentDirectory);
}

export async function listFilesRelativePosix(absDir: string): Promise<string[]> {
  const resolvedRoot = path.resolve(absDir);
  const files: string[] = [];

  async function walk(dir: string, depth = 0): Promise<void> {
    // Cap aligns with the local walk cap (64) plus the sync-key prefix
    // level and margin, so locally-complete files are always indexable.
    if (depth > 66) {
      throw new Error(`Clone subtree too deep to index (>66 levels): ${dir}`);
    }
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        // Vanished between listings (or missing base at the root): empty.
        return;
      }
      throw err;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        // Symlinks and Windows junctions (Dirent reports junctions as
        // symlinks) are never followed while indexing the clone: a
        // junction planted inside the clone tree cannot redirect reads
        // or writes outside it through this walk.
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git") {
          continue;
        }
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const rel = path.relative(resolvedRoot, fullPath).split(path.sep).join("/");
        // `..foo` is a legitimate filename; only a real parent reference
        // (".." alone or "../...") escapes the root.
        if (!rel || rel === ".." || rel.startsWith("../")) {
          continue;
        }
        files.push(rel);
      }
    }
  }

  await walk(resolvedRoot);
  return files;
}

export type CloneFileIndex = {
  /** Nested layout wins: cursor-user/settings.json */
  nested: Map<string, string>;
  /** Leftover dashed at basePath root: cursor-user--settings.json */
  dashed: Map<string, string>;
  special: Map<string, string>;
};

export async function indexCloneSyncFiles(
  clonePath: string,
  basePath: string
): Promise<CloneFileIndex> {
  const baseAbs = cloneBaseAbs(clonePath, basePath);
  const nested = new Map<string, string>();
  const dashed = new Map<string, string>();
  const special = new Map<string, string>();
  const rels = await listFilesRelativePosix(baseAbs);

  for (const rel of rels) {
    const abs = path.join(baseAbs, ...rel.split("/"));
    if (!rel.includes("/")) {
      if (SPECIAL_ROOT_FILES.has(rel)) {
        special.set(rel, abs);
        continue;
      }
      if (isLegacyDashedRelative(rel)) {
        const dashedKey = canonicalSyncKey(gistFileNameToSyncKey(rel));
        if (!dashed.has(dashedKey) || gistFileNameToSyncKey(rel) === dashedKey) {
          dashed.set(dashedKey, abs);
        }
        continue;
      }
      continue;
    }
    const nestedKey = canonicalSyncKey(rel);
    if (!nested.has(nestedKey) || rel === nestedKey) {
      nested.set(nestedKey, abs);
    }
  }

  return { nested, dashed, special };
}

/** Nested path wins over leftover dashed for the same sync key. */
export function resolveCloneAbs(index: CloneFileIndex, syncKey: string): string | undefined {
  const key = canonicalSyncKey(syncKey);
  return index.nested.get(key) ?? index.dashed.get(key);
}

/**
 * Read a regular file without following a symlink swapped in after any
 * check: open once (O_NOFOLLOW where the platform offers it), fstat the
 * handle, then read from that handle.
 */
async function readRegularFileNoFollow(absPath: string, what: string): Promise<Buffer> {
  const { constants } = await import("node:fs");
  const flags =
    constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  const handle = await fs.open(absPath, flags);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error(`${what} is not a regular file: ${absPath}`);
    }
    const buf = await handle.readFile();
    // Post-read identity check (matters where O_NOFOLLOW is unavailable,
    // e.g. Windows): the path must still denote the opened file.
    const after = await fs.lstat(absPath).catch(() => undefined);
    if (
      after &&
      ((typeof st.dev === "number" && typeof after.dev === "number" && st.dev !== after.dev) ||
        (typeof st.ino === "number" &&
          typeof after.ino === "number" &&
          st.ino !== 0 &&
          after.ino !== 0 &&
          st.ino !== after.ino))
    ) {
      throw new Error(`${what} changed during read: ${absPath}`);
    }
    return buf;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Error text for log lines: strip control chars, cap length (log forging/flooding guard). */
function sanitizeLogInline(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 500);
}

export async function readCloneManifest(
  clonePath: string,
  basePath: string
): Promise<Manifest | undefined> {
  const manifestAbs = cloneManifestAbs(clonePath, basePath);
  let raw: string;
  try {
    // No-follow fd read: a junctioned/swapped manifest must not smuggle
    // outside content in as the attestation root.
    raw = (await readRegularFileNoFollow(manifestAbs, "Clone manifest")).toString("utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
  let parsed: Manifest;
  try {
    parsed = JSON.parse(raw) as Manifest;
  } catch {
    throw new Error(
      `Clone manifest is present but unparsable: ${cloneManifestAbs(clonePath, basePath)}`
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Clone manifest is present but malformed: ${cloneManifestAbs(clonePath, basePath)}`
    );
  }
  // Keep the parsed manifest for host gating even when `files` is missing
  // or malformed; consumers read entries defensively (see readCloneBuffer).
  if (!parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) {
    parsed.files = {};
  }
  // Drop malformed entries instead of carrying them verbatim into the next
  // written manifest (where later pulls would fail closed on that key).
  // Logged, never silent: a dropped entry makes the key unreadable downstream
  // (fail-closed), and the log is the only trace of why.
  const droppedKeys: string[] = [];
  for (const [key, entry] of Object.entries(parsed.files)) {
    const checksum = (
      entry as { checksum?: unknown } | null | undefined
    )?.checksum;
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      typeof checksum !== "string" ||
      checksum.length === 0
    ) {
      delete parsed.files[key];
      droppedKeys.push(key);
    }
  }
  parsed.files = canonicalManifestFiles(parsed.files);
  const canonicalHost = canonicalManifestHost(
    typeof parsed.host === "string" ? parsed.host : undefined
  );
  if (canonicalHost) {
    parsed.host = canonicalHost;
  }
  if (droppedKeys.length > 0) {
    // Keys come from synced data: strip control chars (log forging) and
    // cap the list so a manifest full of junk keys cannot flood the log.
    const shown = droppedKeys
      .slice(0, 10)
      .map((key) => key.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 200));
    const suffix =
      droppedKeys.length > shown.length ? ` (+${droppedKeys.length - shown.length} more)` : "";
    getLogger().appendLine(
      `[${new Date().toISOString()}] Clone manifest has ${droppedKeys.length} malformed file entr${droppedKeys.length === 1 ? "y" : "ies"} dropped (missing/invalid checksum): ${shown.join(", ")}${suffix}`
    );
  }
  return parsed;
}

export async function readCloneBuffer(
  absPath: string,
  syncKey: string,
  manifest: Manifest | undefined
): Promise<Buffer> {
  // Never follow a symlink/junction planted in the clone tree: the walk
  // skips links, and this fd read refuses a file swapped after indexing
  // (fstat on the opened handle, O_NOFOLLOW where available).
  const buf = await readRegularFileNoFollow(absPath, `Clone file ${syncKey}`);
  const entry = manifest?.files?.[syncKey];
  if (manifest !== undefined && (entry === undefined || typeof entry !== "object" || entry === null || Array.isArray(entry))) {
    if (entry === undefined && isToggleOffPreservedSyncKey(syncKey)) {
      // Toggle-off preserved clone file whose manifest entry was dropped
      // by a push made while MCP sync was off: stored raw. Verify it
      // really is raw text before trusting it: a base64-stored legacy
      // file would otherwise be written back as-is. JSON keys must
      // parse; other keys must decode as strict UTF-8.
      if (syncKey.endsWith(".json")) {
        try {
          JSON.parse(buf.toString("utf8"));
        } catch {
          throw new Error(`Toggle-preserved clone file is not raw JSON: ${syncKey}`);
        }
      } else {
        try {
          new TextDecoder("utf-8", { fatal: true }).decode(buf);
        } catch {
          throw new Error(`Toggle-preserved clone file is not raw UTF-8: ${syncKey}`);
        }
      }
      return buf;
    }
    // A manifest exists but has no usable entry for this file: raw vs
    // base64 storage cannot be disambiguated, so fail closed instead of
    // writing possibly-encoded text over the local file.
    throw new Error(`Clone file has no manifest entry: ${syncKey}`);
  }
  const encoding = manifest?.files?.[syncKey]?.encoding;
  const decoded =
    encoding === "base64"
      ? Buffer.from(buf.toString("utf8").replace(/\s+/g, ""), "base64")
      : buf;
  // Verify against the manifest checksum over the STORED form exactly as
  // decoded: push checksums the stripped bytes it writes, so re-stripping
  // here with this machine's exclude list would manufacture mismatches
  // whenever the two machines' lists diverge. A present entry without a
  // usable checksum must fail closed, never skip verification.
  const expectedChecksum = manifest?.files?.[syncKey]?.checksum;
  if (manifest !== undefined && entry !== undefined) {
    if (typeof expectedChecksum !== "string" || expectedChecksum.length === 0) {
      throw new Error(`Clone manifest entry without a checksum: ${syncKey}`);
    }
    const actual = computeChecksum(decoded);
    if (actual !== expectedChecksum) {
      throw new Error(
        `Clone file checksum mismatch (corrupt clone?): ${syncKey}`
      );
    }
  }
  return decoded;
}

export async function hashCursorSyncFiles(
  roots?: SyncRoots
): Promise<Record<string, string>> {
  const entries = roots ? await enumerateSyncFiles(roots) : await enumerateActiveHostFiles();
  const out: Record<string, string> = {};
  for (const entry of entries) {
    try {
      const buf = await fs.readFile(entry.absolutePath);
      out[entry.relativeSyncKey] = computeChecksum(
        stripExcludedJsonKeys(buf, excludeJsonKeysForSyncKey(entry.relativeSyncKey))
      );
    } catch {
      // skip unreadable
    }
  }
  return out;
}

/**
 * Strict hashing for deletion staging: every enumerated entry must hash,
 * otherwise its key would look locally deleted and be pushed as a deletion.
 */
export async function hashCursorSyncFilesWithFailures(
  entries: readonly SyncFileEntry[]
): Promise<{ checksums: Record<string, string>; failures: string[] }> {
  const checksums: Record<string, string> = {};
  const failures: string[] = [];
  for (const entry of entries) {
    try {
      const buf = await fs.readFile(entry.absolutePath);
      checksums[entry.relativeSyncKey] = computeChecksum(
        stripExcludedJsonKeys(buf, excludeJsonKeysForSyncKey(entry.relativeSyncKey))
      );
    } catch {
      failures.push(entry.relativeSyncKey);
    }
  }
  return { checksums, failures };
}

export function cloneKeyInSyncSet(key: string): boolean {
  return (
    isActiveAllowlistedSyncKey(key) &&
    !isToggleOffPreservedSyncKey(key) &&
    !isExcludedSyncKey(key) &&
    !isBlockedActiveHostSyncKey(key)
  );
}

export interface CloneHashResult {
  checksums: Record<string, string>;
  /** Allowlisted clone files present on disk but without a manifest entry. */
  missingEntryKeys: string[];
  /**
   * Allowlisted clone files present on disk whose read/decode/checksum
   * verification failed. Absence from `checksums` must never be read as a
   * remote deletion: destructive consumers fail closed on these keys.
   */
  unreadableKeys: string[];
  /**
   * True when the clone could not be indexed/read at all and `checksums`
   * is an empty degradation, NOT evidence of an empty clone. Read-only
   * consumers must surface this instead of "everything differs".
   */
  degraded?: boolean;
}

export async function hashCloneSyncFilesDetailed(
  clonePath: string,
  basePath: string
): Promise<CloneHashResult> {
  let index: Awaited<ReturnType<typeof indexCloneSyncFiles>>;
  try {
    index = await indexCloneSyncFiles(clonePath, basePath);
  } catch (err) {
    // Unindexable clone tree (e.g. depth cap): degrade like the manifest
    // path below for read-only consumers. Destructive pull planning uses
    // indexCloneSyncFiles directly and still fails closed on the throw.
    getLogger().appendLine(
      `[${new Date().toISOString()}] Clone indexing degraded: ${sanitizeLogInline(err)}`
    );
    return { checksums: {}, missingEntryKeys: [], unreadableKeys: [], degraded: true };
  }
  let manifest: Manifest | undefined;
  try {
    manifest = await readCloneManifest(clonePath, basePath);
  } catch (err) {
    // Present-but-unreadable manifest: degrade to "everything differs"
    // instead of throwing out of read-only status/hash paths. Destructive
    // paths (pull plan, host gating) fail closed on their own reads.
    getLogger().appendLine(
      `[${new Date().toISOString()}] Clone manifest read degraded: ${sanitizeLogInline(err)}`
    );
    return { checksums: {}, missingEntryKeys: [], unreadableKeys: [], degraded: true };
  }
  const keys = new Set([...index.nested.keys(), ...index.dashed.keys()]);
  // Manifest-less clone with synced files: checksums below are computed
  // over unattested bytes. Flag degraded so read-only consumers cannot
  // present them as verified (pull refuses outright).
  const manifestLessDegraded =
    manifest === undefined && [...keys].some((key) => cloneKeyInSyncSet(key));
  const out: Record<string, string> = {};
  const missingEntryKeys: string[] = [];
  const unreadableKeys: string[] = [];
  for (const key of keys) {
    if (!cloneKeyInSyncSet(key)) {
      continue;
    }
    const abs = resolveCloneAbs(index, key);
    if (!abs) {
      continue;
    }
    try {
      const buf = await readCloneBuffer(abs, key, manifest);
      out[key] = computeChecksum(stripExcludedJsonKeys(buf, excludeJsonKeysForSyncKey(key)));
    } catch {
      if (manifest !== undefined && manifest.files?.[key] === undefined) {
        missingEntryKeys.push(key);
      } else {
        unreadableKeys.push(key);
      }
    }
  }
  return {
    checksums: out,
    missingEntryKeys,
    unreadableKeys,
    degraded: manifestLessDegraded,
  };
}

export async function hashCloneSyncFiles(
  clonePath: string,
  basePath: string
): Promise<Record<string, string>> {
  const detailed = await hashCloneSyncFilesDetailed(clonePath, basePath);
  if (detailed.degraded) {
    // Never present unattested checksums as verified remote state:
    // empty reads as "everything differs", the fail-safe direction.
    getLogger().appendLine(
      `[${new Date().toISOString()}] Clone checksums degraded (unreadable clone); reporting no remote checksums`
    );
    return {};
  }
  return detailed.checksums;
}

export function syncKeysDiffer(
  local: Record<string, string>,
  clone: Record<string, string>
): boolean {
  const keys = new Set([...Object.keys(local), ...Object.keys(clone)]);
  for (const key of keys) {
    if (local[key] !== clone[key]) {
      return true;
    }
  }
  return false;
}
