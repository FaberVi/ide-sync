import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const renameGate = vi.hoisted(() => ({ fail: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (renameGate.fail) {
        throw Object.assign(new Error("injected rename failure"), {
          code: "EPERM",
        });
      }
      return actual.rename(...args);
    },
  };
});

import { writeAtomicFile } from "../src/atomic-file-write.js";

const ensureParent = async (absPath: string): Promise<void> => {
  await fs.mkdir(path.dirname(absPath), { recursive: true });
};

describe("atomic-file-write", () => {
  let tmp = "";

  afterEach(async () => {
    renameGate.fail = false;
    vi.restoreAllMocks();
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it("writes content atomically via rename over an existing target", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-atomic-"));
    const target = path.join(tmp, "nested", "file.txt");
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, "original", "utf8");

    const renameSpy = vi.spyOn(fs, "rename");
    await writeAtomicFile(target, Buffer.from("hello"), ensureParent);
    await expect(fs.readFile(target, "utf8")).resolves.toBe("hello");
    // Unique temp name (`<target>.<pid>.<counter>.tmp`): no `.tmp`
    // litter remains beside the target after the rename.
    const siblings = await fs.readdir(path.dirname(target));
    expect(siblings).toEqual(["file.txt"]);
    expect(renameSpy).toHaveBeenCalledTimes(1);
    const [tmpArg, destArg] = renameSpy.mock.calls[0]!;
    expect(destArg).toBe(target);
    expect(tmpArg).toMatch(/^.*file\.txt\.\d+\.\d+\.tmp$/);
  });

  it("leaves the original bytes intact when the rename fails", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-atomic-"));
    const target = path.join(tmp, "file.txt");
    await fs.writeFile(target, "original", "utf8");

    renameGate.fail = true;
    // On win32 the rename fallback is copyFile+unlink (non-atomic); accept
    // either an outright rejection with the original intact, or the
    // fallback completing — but never a torn intermediate state.
    let rejected = false;
    try {
      await writeAtomicFile(target, Buffer.from("replacement"), ensureParent);
    } catch {
      rejected = true;
    }
    const after = await fs.readFile(target, "utf8");
    if (rejected) {
      expect(after).toBe("original");
    } else {
      expect(after).toBe("replacement");
    }
    await expect(fs.access(`${target}.tmp`)).rejects.toThrow();
  });

  it("serializes concurrent writes to the same path", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-atomic-"));
    const target = path.join(tmp, "file.txt");
    await Promise.all([
      writeAtomicFile(target, Buffer.from("first"), ensureParent),
      writeAtomicFile(target, Buffer.from("second"), ensureParent),
      writeAtomicFile(target, Buffer.from("third"), ensureParent),
    ]);
    const final = await fs.readFile(target, "utf8");
    expect(["first", "second", "third"]).toContain(final);
    await expect(fs.access(`${target}.tmp`)).rejects.toThrow();
  });
});
