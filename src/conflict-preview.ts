import * as fs from "node:fs/promises";
import { resolveSyncRoots } from "./paths.js";
import { syncKeyToAbsolutePath } from "./sync-local-deletes.js";
import {
  cloneAbsForSyncKey,
  readCloneBuffer,
  readCloneManifest,
} from "./sync-copy.js";
import { unifiedDiff } from "./unified-diff.js";
import type { ConflictEntry } from "./types.js";

export const CONFLICT_PREVIEW_MAX_BYTES = 200 * 1024;

export type ConflictFileState = "ok" | "empty" | "missing" | "error";

export type ConflictPreview = {
  localText: string;
  remoteText: string;
  unified: string;
  binary: boolean;
  localState: ConflictFileState;
  remoteState: ConflictFileState;
};

type CappedRead = {
  state: ConflictFileState;
  buf?: Buffer;
};

export async function loadConflictPreview(
  conflict: ConflictEntry,
  clonePath: string,
  basePath: string
): Promise<ConflictPreview> {
  const roots = resolveSyncRoots();
  const localAbs = syncKeyToAbsolutePath(conflict.relativeSyncKey, roots);
  const remoteAbs = cloneAbsForSyncKey(
    clonePath,
    basePath,
    conflict.relativeSyncKey
  );
  const local = localAbs
    ? await readCapped(localAbs)
    : { state: "missing" as const };
  const remote = await readRemoteCapped(
    remoteAbs,
    conflict.relativeSyncKey,
    clonePath,
    basePath
  );
  const binary =
    isBinaryOrTooLarge(local.buf) || isBinaryOrTooLarge(remote.buf);
  const localText = binary ? "" : decodeUtf8(local.buf);
  const remoteText = binary ? "" : decodeUtf8(remote.buf);
  return {
    localText,
    remoteText,
    unified: binary ? "" : unifiedDiff(localText, remoteText),
    binary,
    localState: local.state,
    remoteState: remote.state,
  };
}

async function readRemoteCapped(
  remoteAbs: string,
  syncKey: string,
  clonePath: string,
  basePath: string
): Promise<CappedRead> {
  // Manifest first: a base64-stored file is larger on disk than its
  // decoded content, so the raw-size bail-out must not run before we
  // know the storage encoding.
  let manifest: Awaited<ReturnType<typeof readCloneManifest>>;
  try {
    manifest = await readCloneManifest(clonePath, basePath);
  } catch {
    // Corrupt manifest must not mask a simply-missing remote file.
    try {
      await fs.stat(remoteAbs);
      return { state: "error" };
    } catch (statErr) {
      const code = (statErr as NodeJS.ErrnoException | undefined)?.code;
      return { state: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "error" };
    }
  }
  const encoding = manifest?.files?.[syncKey]?.encoding;
  let size: number;
  try {
    size = (await fs.stat(remoteAbs)).size;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // A clone file with no manifest entry reads as an error, not missing:
    // the file exists in the clone index, we simply cannot decode it.
    return { state: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "error" };
  }
  if (encoding === "base64") {
    // Decoded size is ~3/4 of stored: bail out on the STORED estimate so
    // a huge blob is never fully loaded just to be capped afterwards.
    if (size > Math.ceil((CONFLICT_PREVIEW_MAX_BYTES * 4) / 3) + 4096) {
      return { state: "ok", buf: Buffer.from([0]) };
    }
  } else {
    if (size > CONFLICT_PREVIEW_MAX_BYTES) {
      return { state: "ok", buf: Buffer.from([0]) };
    }
    if (size === 0) {
      return { state: "empty", buf: Buffer.alloc(0) };
    }
  }
  try {
    // A corrupt manifest is an error state, not "no manifest": falling
    // back to raw bytes would show base64 storage as if it were content.
    const buf = await readCloneBuffer(remoteAbs, syncKey, manifest);
    if (buf.length > CONFLICT_PREVIEW_MAX_BYTES) {
      return { state: "ok", buf: Buffer.from([0]) };
    }
    return { state: buf.length === 0 ? "empty" : "ok", buf };
  } catch {
    return { state: "error" };
  }
}

async function readCapped(abs: string): Promise<CappedRead> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(abs, "r");
    const st = await handle.stat();
    if (st.size > CONFLICT_PREVIEW_MAX_BYTES) {
      return { state: "ok", buf: Buffer.from([0]) };
    }
    if (st.size === 0) {
      return { state: "empty", buf: Buffer.alloc(0) };
    }
    // Loop: a single read may return fewer bytes than requested.
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset <= CONFLICT_PREVIEW_MAX_BYTES) {
      const buf = Buffer.alloc(CONFLICT_PREVIEW_MAX_BYTES + 1 - offset);
      const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
      if (bytesRead === 0) {
        break;
      }
      chunks.push(buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (offset > CONFLICT_PREVIEW_MAX_BYTES) {
      return { state: "ok", buf: Buffer.from([0]) };
    }
    const all = Buffer.concat(chunks, offset);
    return { state: all.length === 0 ? "empty" : "ok", buf: all };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return {
      state: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "error",
    };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function isBinaryOrTooLarge(buf: Buffer | undefined): boolean {
  if (!buf) {
    return false;
  }
  if (buf.length === 0) {
    return false;
  }
  if (buf.includes(0)) {
    return true;
  }
  return false;
}

function decodeUtf8(buf: Buffer | undefined): string {
  if (!buf || buf.length === 0) {
    return "";
  }
  return buf.toString("utf8");
}
