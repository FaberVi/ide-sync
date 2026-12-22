import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const ensureExtensionsJsonOnDisk = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../src/extensions.js", () => ({
  ensureExtensionsJsonOnDisk,
}));

import {
  __resetLocalDiffersForTests,
  computeCursorDiffers,
  getLocalDiffersCache,
  listHashDiffs,
  recordLocalDiffers,
  resolveSyncCardStatus,
} from "../src/cursor-differs.js";
import * as copy from "../src/sync-copy.js";

function context(): import("vscode").ExtensionContext {
  return {
    globalStorageUri: { fsPath: "/tmp/cursor-differs-test" },
    globalState: {
      get: vi.fn(),
      update: vi.fn(),
      keys: vi.fn().mockReturnValue([]),
    },
    secrets: {
      get: async () => "tok",
      store: async () => {},
      delete: async () => {},
      onDidChange: () => ({ dispose: () => {} }),
    },
    subscriptions: [],
  } as unknown as import("vscode").ExtensionContext;
}

describe("resolveSyncCardStatus", () => {
  it("preserves loading, syncing, and error", () => {
    for (const status of ["loading", "syncing", "error"] as const) {
      expect(
        resolveSyncCardStatus({
          status,
          relation: "behind",
          hasSyncState: true,
          cursorDiffers: false,
        })
      ).toBe(status);
    }
  });

  it("prefers diverged then behind over local drift", () => {
    expect(
      resolveSyncCardStatus({
        status: "not-synced",
        relation: "diverged",
        hasSyncState: true,
        cursorDiffers: true,
      })
    ).toBe("diverged");
    expect(
      resolveSyncCardStatus({
        status: "not-synced",
        relation: "behind",
        hasSyncState: true,
        cursorDiffers: true,
      })
    ).toBe("behind");
  });

  it("is not-synced when there is no sync state, local drift, ahead, empty, or unknown cache", () => {
    const base = {
      status: "not-synced" as const,
      relation: "equal" as const,
      hasSyncState: true,
      cursorDiffers: false as boolean | undefined,
    };
    expect(resolveSyncCardStatus({ ...base, hasSyncState: false })).toBe("not-synced");
    expect(resolveSyncCardStatus({ ...base, cursorDiffers: true })).toBe("not-synced");
    expect(resolveSyncCardStatus({ ...base, cursorDiffers: undefined })).toBe(
      "not-synced"
    );
    expect(resolveSyncCardStatus({ ...base, relation: "ahead" })).toBe("not-synced");
    expect(resolveSyncCardStatus({ ...base, relation: "empty" })).toBe("not-synced");
  });

  it("is synced only when equal, hashes match, and sync state exists", () => {
    expect(
      resolveSyncCardStatus({
        status: "not-synced",
        relation: "equal",
        hasSyncState: true,
        cursorDiffers: false,
      })
    ).toBe("synced");
  });
});

describe("listHashDiffs", () => {
  it("classifies added, modified, and removed keys", () => {
    expect(
      listHashDiffs(
        { "grokbuild-user/a.json": "1", "grokbuild-user/b.json": "2" },
        { "grokbuild-user/b.json": "3", "grokbuild-user/c.json": "4" }
      )
    ).toEqual([
      { syncKey: "grokbuild-user/a.json", change: "added" },
      { syncKey: "grokbuild-user/b.json", change: "modified" },
      { syncKey: "grokbuild-user/c.json", change: "removed" },
    ]);
  });

  it("is empty when hashes match", () => {
    const hashes = { "grokbuild-user/settings.json": "aaa" };
    expect(listHashDiffs(hashes, hashes)).toEqual([]);
  });
});

describe("local differs cache", () => {
  afterEach(() => {
    __resetLocalDiffersForTests();
  });

  it("starts undefined and records booleans", () => {
    expect(getLocalDiffersCache()).toBeUndefined();
    recordLocalDiffers(true);
    expect(getLocalDiffersCache()).toBe(true);
    recordLocalDiffers(false);
    expect(getLocalDiffersCache()).toBe(false);
  });
});

describe("computeCursorDiffers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    __resetLocalDiffersForTests();
  });

  it("is false when local hashes match the clone", async () => {
    const hashes = { "grokbuild-user/settings.json": "aaa" };
    const order: string[] = [];
    ensureExtensionsJsonOnDisk.mockImplementation(async () => {
      order.push("extensions");
    });
    vi.spyOn(copy, "hashCursorSyncFiles").mockImplementation(async () => {
      order.push("hash");
      return hashes;
    });
    vi.spyOn(copy, "hashCloneSyncFiles").mockResolvedValue(hashes);
    expect(await computeCursorDiffers(context(), "/tmp/clone", "cursor-sync")).toBe(
      false
    );
    expect(order).toEqual(["extensions", "hash"]);
  });

  it("is true when a local file hash differs", async () => {
    vi.spyOn(copy, "hashCursorSyncFiles").mockResolvedValue({
      "grokbuild-user/settings.json": "local",
    });
    vi.spyOn(copy, "hashCloneSyncFiles").mockResolvedValue({
      "grokbuild-user/settings.json": "clone",
    });
    expect(await computeCursorDiffers(context(), "/tmp/clone", "cursor-sync")).toBe(
      true
    );
  });

  it("propagates hashing errors so the scheduler can treat them as action error", async () => {
    vi.spyOn(copy, "hashCursorSyncFiles").mockRejectedValue(new Error("io"));
    await expect(
      computeCursorDiffers(context(), "/tmp/clone", "cursor-sync")
    ).rejects.toThrow("io");
  });

  it("hashes the leftover host folder when ide-sync is not on the clone yet", async () => {
    const clonePath = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-differs-"));
    try {
      await fs.mkdir(path.join(clonePath, "cursor-sync"), { recursive: true });
      await fs.writeFile(
        path.join(clonePath, "cursor-sync", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, host: "cursor", files: {} })
      );
      const hashes = { "grokbuild-user/settings.json": "aaa" };
      vi.spyOn(copy, "hashCursorSyncFiles").mockResolvedValue(hashes);
      const cloneHash = vi.spyOn(copy, "hashCloneSyncFiles").mockResolvedValue(hashes);
      expect(await computeCursorDiffers(context(), clonePath, "ide-sync")).toBe(
        false
      );
      expect(cloneHash).toHaveBeenCalledWith(clonePath, "cursor-sync");
    } finally {
      await fs.rm(clonePath, { recursive: true, force: true });
    }
  });
});
