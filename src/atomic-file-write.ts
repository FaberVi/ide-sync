import * as fs from "node:fs/promises";
import * as path from "node:path";

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableRenameError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return Boolean(code && RETRYABLE_RENAME_CODES.has(code));
}

async function syncParentDir(absPath: string): Promise<void> {
  try {
    const dirHandle = await fs.open(path.dirname(absPath), "r");
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // Unsupported on this platform/filesystem (e.g. Windows dirs).
  }
}

async function renameWithRetry(tmp: string, absPath: string): Promise<void> {
  const maxAttempts = process.platform === "win32" ? 8 : 3;
  let lastErr: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await fs.rename(tmp, absPath);
      return;
    } catch (err) {
      lastErr = err;
      if (!isRetryableRenameError(err) || attempt >= maxAttempts - 1) {
        break;
      }
      await sleep(Math.min(50 * 2 ** attempt, 500));
    }
  }

  if (process.platform === "win32") {
    // Copy fallback must never follow a symlink swapped in at the
    // destination: it would write through the link outside the
    // intended tree (the rename path replaces links instead).
    let destIsLink = false;
    try {
      destIsLink = (await fs.lstat(absPath)).isSymbolicLink();
    } catch {
      destIsLink = false;
    }
    if (!destIsLink) {
      try {
        await fs.copyFile(tmp, absPath);
        await fs.unlink(tmp);
        await syncParentDir(absPath);
        return;
      } catch (fallbackErr) {
        throw lastErr ?? fallbackErr;
      }
    }
  }

  throw lastErr;
}

let tmpCounter = 0;

async function writeAtomicFileOnce(
  absPath: string,
  content: Buffer,
  ensureParent: (absPath: string) => Promise<void>
): Promise<void> {
  await ensureParent(absPath);
  // Unique, exclusively-created tmp: a fixed `.tmp` name already
  // sitting in the tree as a symlink would be FOLLOWED by writeFile
  // and truncate its target before the rename replaced anything.
  let tmp = "";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    tmpCounter += 1;
    tmp = `${absPath}.${process.pid}.${tmpCounter}.tmp`;
    try {
      await fs.writeFile(tmp, content, { flag: "wx" });
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST" || attempt === 3) {
        throw err;
      }
    }
  }
  // Flush before the rename: without fsync a crash/power loss can leave
  // the renamed file empty or torn even though rename is atomic. Open
  // read-write so the flush is a real data flush, not a silent no-op.
  try {
    const handle = await fs.open(tmp, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Best-effort durability: some filesystems reject sync here.
  }
  await renameWithRetry(tmp, absPath);
  // Flush the directory entry too (best-effort): on POSIX a rename is
  // durable only once the parent directory is synced.
  await syncParentDir(absPath);
}

/** Per-path serialization: concurrent writers to the same target share the
 * fixed `.tmp` name, so their writes are chained instead of interleaving. */
const pathWriteChains = new Map<string, Promise<void>>();

export async function writeAtomicFile(
  absPath: string,
  content: Buffer,
  ensureParent: (absPath: string) => Promise<void>
): Promise<void> {
  // Canonicalize once: chain key AND the actual write target use the
  // resolved path, so relative/absolute spellings of one file serialize
  // on one chain against one `.tmp` sibling.
  const resolvedAbs = path.resolve(absPath);
  const caseInsensitiveFs = process.platform === "win32" || process.platform === "darwin";
  const chainKey = caseInsensitiveFs ? resolvedAbs.toLowerCase() : resolvedAbs;
  const prev = pathWriteChains.get(chainKey) ?? Promise.resolve();
  const run = prev.then(
    () => writeAtomicFileOnce(resolvedAbs, content, ensureParent),
    () => writeAtomicFileOnce(resolvedAbs, content, ensureParent)
  );
  const settled = run.then(
    () => undefined,
    () => undefined
  );
  pathWriteChains.set(chainKey, settled);
  try {
    await run;
  } finally {
    if (pathWriteChains.get(chainKey) === settled) {
      pathWriteChains.delete(chainKey);
    }
  }
}
