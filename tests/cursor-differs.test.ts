import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

type EnumerateResult = {
  entries: unknown[];
  incompleteDirs: string[];
  absentPrefixes: string[];
  oversizedPaths: string[];
  shadowedSkillKeys?: string[];
};
const enumerateActiveHostWithCompleteness = vi.hoisted(() =>
  vi.fn(async (): Promise<EnumerateResult> => ({
    entries: [],
    incompleteDirs: [],
    absentPrefixes: [],
    oversizedPaths: [],
  }))
);
vi.mock("../src/host-profile.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/host-profile.js")>();
  return {
    ...actual,
    enumerateActiveHostWithCompleteness,
  };
});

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

function spyCloneHashes(hashes: Record<string, string>) {
  return vi.spyOn(copy, "hashCloneSyncFilesDetailed").mockResolvedValue({
    checksums: hashes,
    unreadableKeys: [],
    missingEntryKeys: [],
    degraded: false,
  });
}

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
    vi.spyOn(copy, "hashCursorSyncFilesWithFailures").mockImplementation(async () => {
      order.push("hash");
      return { checksums: hashes, failures: [] };
    });
    spyCloneHashes(hashes);
    expect(await computeCursorDiffers(context(), "/tmp/clone", "cursor-sync")).toBe(
      false
    );
    expect(order).toEqual(["extensions", "hash"]);
  });

  it("is true when a local file hash differs", async () => {
    vi.spyOn(copy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
      checksums: { "grokbuild-user/settings.json": "local" },
      failures: [],
    });
    spyCloneHashes({ "grokbuild-user/settings.json": "clone" });
    expect(await computeCursorDiffers(context(), "/tmp/clone", "cursor-sync")).toBe(
      true
    );
  });

  it("propagates hashing errors so the scheduler can treat them as action error", async () => {
    vi.spyOn(copy, "hashCursorSyncFilesWithFailures").mockRejectedValue(new Error("io"));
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
      vi.spyOn(copy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
        checksums: hashes,
        failures: [],
      });
      const cloneHash = spyCloneHashes(hashes);
      expect(await computeCursorDiffers(context(), clonePath, "ide-sync")).toBe(
        false
      );
      expect(cloneHash).toHaveBeenCalledWith(clonePath, "cursor-sync");
    } finally {
      await fs.rm(clonePath, { recursive: true, force: true });
    }
  });

  it("ignores shadow skill keys when canonical hashes match", async () => {
    const hashes = { "grokbuild-user/settings.json": "aaa" };
    const canonicalEntries = [
      {
        relativeSyncKey: "grokbuild-user/settings.json",
        absolutePath: "/home/me/.cursor/settings.json",
      },
    ];
    enumerateActiveHostWithCompleteness.mockResolvedValueOnce({
      entries: canonicalEntries,
      incompleteDirs: [],
      absentPrefixes: [],
      oversizedPaths: [],
      shadowedSkillKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
    });
    const hashSpy = vi
      .spyOn(copy, "hashCursorSyncFilesWithFailures")
      .mockImplementation(async (entries) => {
        // Derive checksums from the argument so hashing anything
        // other than the canonical enumeration entries fails here.
        const checksums: Record<string, string> = {};
        for (const entry of entries) {
          checksums[entry.relativeSyncKey] = hashes[
            entry.relativeSyncKey as keyof typeof hashes
          ] ?? "unexpected";
        }
        return { checksums, failures: [] };
      });
    spyCloneHashes(hashes);
    expect(await computeCursorDiffers(context(), "/tmp/clone", "ide-sync")).toBe(
      false
    );
    expect(hashSpy).toHaveBeenCalledWith(
      canonicalEntries,
      undefined,
      { clonePath: "/tmp/clone", basePath: "ide-sync" }
    );
  });

  it("differs when a shadowed skill key case-folds onto a clone key", async () => {
    // The shadow copy carries an uppercased key spelling; on a
    // case-folding clone filesystem it names the same entry as the
    // canonical clone key, so the shadow counts as a difference.
    enumerateActiveHostWithCompleteness.mockResolvedValueOnce({
      entries: [],
      incompleteDirs: [],
      absentPrefixes: [],
      oversizedPaths: [],
      shadowedSkillKeys: ["DOT-GROKBUILD/SKILLS/FOO/SKILL.MD"],
    });
    vi.spyOn(copy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
      checksums: {},
      failures: [],
    });
    spyCloneHashes({ "dot-grokbuild/skills/foo/SKILL.md": "x" });
    expect(await computeCursorDiffers(context(), "/tmp/clone", "ide-sync")).toBe(
      true
    );
  });

  it("is true when enumeration is incomplete even if hashes match", async () => {
    const hashes = { "grokbuild-user/settings.json": "aaa" };
    enumerateActiveHostWithCompleteness.mockResolvedValueOnce({
      entries: [
        {
          relativeSyncKey: "grokbuild-user/settings.json",
          absolutePath: "/home/me/.cursor/settings.json",
        },
      ],
      incompleteDirs: ["/home/me/.cursor/skills/linked"],
      absentPrefixes: [],
      oversizedPaths: [],
    });
    vi.spyOn(copy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
      checksums: hashes,
      failures: [],
    });
    const cloneHash = spyCloneHashes(hashes);
    expect(await computeCursorDiffers(context(), "/tmp/clone", "ide-sync")).toBe(
      true
    );
    expect(cloneHash).not.toHaveBeenCalled();
  });

  it("is true when hashing reports failures even if checksums match", async () => {
    const hashes = { "grokbuild-user/settings.json": "aaa" };
    vi.spyOn(copy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
      checksums: hashes,
      failures: ["grokbuild-user/settings.json"],
    });
    spyCloneHashes(hashes);
    expect(await computeCursorDiffers(context(), "/tmp/clone", "ide-sync")).toBe(
      true
    );
  });

  it("is true when the clone hash read is degraded even if checksums match", async () => {
    const hashes = { "grokbuild-user/settings.json": "aaa" };
    vi.spyOn(copy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
      checksums: hashes,
      failures: [],
    });
    vi.spyOn(copy, "hashCloneSyncFilesDetailed").mockResolvedValue({
      checksums: hashes,
      unreadableKeys: [],
      missingEntryKeys: [],
      degraded: true,
    });
    expect(await computeCursorDiffers(context(), "/tmp/clone", "ide-sync")).toBe(
      true
    );
  });

  it("is true when the clone still holds a divergent shadow skill key", async () => {
    const canonicalEntries = [
      {
        relativeSyncKey: "grokbuild-user/settings.json",
        absolutePath: "/home/me/.cursor/settings.json",
      },
    ];
    enumerateActiveHostWithCompleteness.mockResolvedValueOnce({
      entries: canonicalEntries,
      incompleteDirs: [],
      absentPrefixes: [],
      oversizedPaths: [],
      shadowedSkillKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
    });
    vi.spyOn(copy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
      checksums: { "grokbuild-user/settings.json": "aaa" },
      failures: [],
    });
    // Canonical hashes match, but the clone holds the shadowed key:
    // Push would refuse, so the card must not claim Synced.
    spyCloneHashes({
      "grokbuild-user/settings.json": "aaa",
      "dot-grokbuild/skills/foo/SKILL.md": "clone-shadow-copy",
    });
    expect(await computeCursorDiffers(context(), "/tmp/clone", "ide-sync")).toBe(
      true
    );
  });

  it("is false when the store holds its own copy of the divergent shadow key and hashes match", async () => {
    // Steady state after a successful Push: the clone holds the store
    // copy, the shadow copy diverges, but Push publishes from the
    // store — the card must be able to claim Synced.
    const canonicalEntries = [
      {
        relativeSyncKey: "dot-grokbuild/skills/foo/SKILL.md",
        absolutePath: "/home/me/store/skills/foo/SKILL.md",
      },
    ];
    enumerateActiveHostWithCompleteness.mockResolvedValueOnce({
      entries: canonicalEntries,
      incompleteDirs: [],
      absentPrefixes: [],
      oversizedPaths: [],
      shadowedSkillKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
    });
    vi.spyOn(copy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
      checksums: { "dot-grokbuild/skills/foo/SKILL.md": "same" },
      failures: [],
    });
    spyCloneHashes({
      "dot-grokbuild/skills/foo/SKILL.md": "same",
    });
    expect(await computeCursorDiffers(context(), "/tmp/clone", "ide-sync")).toBe(
      false
    );
  });

  it("is false when the clone does not hold the shadowed skill key", async () => {
    const canonicalEntries = [
      {
        relativeSyncKey: "grokbuild-user/settings.json",
        absolutePath: "/home/me/.cursor/settings.json",
      },
    ];
    enumerateActiveHostWithCompleteness.mockResolvedValueOnce({
      entries: canonicalEntries,
      incompleteDirs: [],
      absentPrefixes: [],
      oversizedPaths: [],
      shadowedSkillKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
    });
    vi.spyOn(copy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
      checksums: { "grokbuild-user/settings.json": "aaa" },
      failures: [],
    });
    spyCloneHashes({ "grokbuild-user/settings.json": "aaa" });
    expect(await computeCursorDiffers(context(), "/tmp/clone", "ide-sync")).toBe(
      false
    );
  });

  it("is true when a clone file is unreadable even if local hashes match", async () => {
    const hashes = { "grokbuild-user/settings.json": "aaa" };
    vi.spyOn(copy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
      checksums: hashes,
      failures: [],
    });
    vi.spyOn(copy, "hashCloneSyncFilesDetailed").mockResolvedValue({
      checksums: hashes,
      unreadableKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
      missingEntryKeys: [],
      degraded: false,
    });
    expect(await computeCursorDiffers(context(), "/tmp/clone", "ide-sync")).toBe(
      true
    );
  });

  it("is true when a clone file has no manifest entry even if hashes match", async () => {
    const hashes = { "grokbuild-user/settings.json": "aaa" };
    vi.spyOn(copy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
      checksums: hashes,
      failures: [],
    });
    vi.spyOn(copy, "hashCloneSyncFilesDetailed").mockResolvedValue({
      checksums: hashes,
      unreadableKeys: [],
      missingEntryKeys: ["dot-grokbuild/hooks.json"],
      degraded: false,
    });
    expect(await computeCursorDiffers(context(), "/tmp/clone", "ide-sync")).toBe(
      true
    );
  });
});
