import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const ensureExtensionsJsonOnDisk = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../src/extensions.js", () => ({
  ensureExtensionsJsonOnDisk,
}));

const runGit = vi.hoisted(() => vi.fn());
const readRepoIdentity = vi.hoisted(() => vi.fn());
const getSyncClonePath = vi.hoisted(() => vi.fn());
const hashCursorSyncFilesWithFailures = vi.hoisted(() => vi.fn());
const hashCloneSyncFiles = vi.hoisted(() => vi.fn());
const hashCloneSyncFilesDetailed = vi.hoisted(() => vi.fn());
type CloneHashDetailed = {
  checksums: Record<string, string>;
  unreadableKeys: string[];
  missingEntryKeys: string[];
  degraded: boolean;
};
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
const getRemoteAheadCache = vi.hoisted(() => vi.fn());

vi.mock("../src/git-cli.js", () => ({
  runGit,
}));
vi.mock("../src/sync-clone.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sync-clone.js")>();
  return {
    ...actual,
    readRepoIdentity,
    loadRepoIdentity: async () => readRepoIdentity(),
    getSyncClonePath,
  };
});
vi.mock("../src/sync-copy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sync-copy.js")>();
  return {
    ...actual,
    hashCursorSyncFilesWithFailures,
    hashCloneSyncFiles,
    hashCloneSyncFilesDetailed,
  };
});

// Default: the detailed hash delegates to the plain clone-hash mock so
// existing tests only set hashCloneSyncFiles. Individual tests may
// override with mockResolvedValueOnce for degraded/unreadable cases.
hashCloneSyncFilesDetailed.mockImplementation(
  async (clonePath: string, basePath: string): Promise<CloneHashDetailed> => ({
    checksums: (await hashCloneSyncFiles(clonePath, basePath)) ?? {},
    unreadableKeys: [],
    missingEntryKeys: [],
    degraded: false,
  })
);
const resolveSyncRoots = vi.hoisted(() =>
  vi.fn(() => ({
    cursorUser: "/tmp/user",
    dotCursor: "/tmp/dot",
    agentStoreFiles: "/tmp/store-files",
    // Complete the agent-store fields: without them the roots read as
    // shadow-canonical and store-mapped oversized paths never match.
    agentStoreSkillsCanonical: true,
    agentStoreBlocked: false,
  }))
);
vi.mock("../src/paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/paths.js")>();
  return {
    ...actual,
    resolveSyncRoots,
  };
});
vi.mock("../src/host-profile.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/host-profile.js")>();
  return {
    ...actual,
    enumerateActiveHostWithCompleteness,
  };
});
vi.mock("../src/remote-ahead.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/remote-ahead.js")>();
  return {
    ...actual,
    getRemoteAheadCache,
  };
});

import {
  isStatusPreviewKind,
  listStatusPreviewEntries,
  PreviewUnavailableError,
} from "../src/status-preview.js";

const secretGet = vi.hoisted(() =>
  vi.fn(async (): Promise<string | undefined> => "token")
);

function context(): import("vscode").ExtensionContext {
  return {
    globalStorageUri: { fsPath: "/tmp/status-preview" },
    secrets: {
      get: secretGet,
      store: async () => {},
      delete: async () => {},
    },
  } as unknown as import("vscode").ExtensionContext;
}

describe("isStatusPreviewKind", () => {
  it("accepts the four inspectable kinds", () => {
    expect(isStatusPreviewKind("local")).toBe(true);
    expect(isStatusPreviewKind("incoming")).toBe(true);
    expect(isStatusPreviewKind("localOnly")).toBe(true);
    expect(isStatusPreviewKind("diverged")).toBe(true);
    expect(isStatusPreviewKind("nope")).toBe(false);
  });
});

describe("listStatusPreviewEntries", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("refuses the preview when the repo is not configured instead of presenting stale diffs", async () => {
    readRepoIdentity.mockReturnValue(undefined);
    await expect(listStatusPreviewEntries(context(), "local")).rejects.toThrow(
      /Preview unavailable: repository not configured/
    );
    await expect(
      listStatusPreviewEntries(context(), "local")
    ).rejects.toBeInstanceOf(PreviewUnavailableError);
  });

  it("refuses the preview when no token is stored", async () => {
    readRepoIdentity.mockReturnValue({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "cursor-sync",
    });
    secretGet.mockResolvedValueOnce(undefined);
    await expect(listStatusPreviewEntries(context(), "local")).rejects.toThrow(
      /Preview unavailable: GitHub token missing/
    );
  });

  it("refuses the preview when the last remote probe failed", async () => {
    readRepoIdentity.mockReturnValue({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "cursor-sync",
    });
    getRemoteAheadCache.mockReturnValueOnce({
      relation: "equal",
      checkedAt: 0,
      probeError: "Authentication failed",
    });
    await expect(listStatusPreviewEntries(context(), "local")).rejects.toThrow(
      /Preview unavailable: remote check failed/
    );
  });

  it("lists local hash diffs", async () => {
    readRepoIdentity.mockReturnValue({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "cursor-sync",
    });
    getSyncClonePath.mockReturnValue("/tmp/clone");
    hashCursorSyncFilesWithFailures.mockResolvedValue({
      checksums: { "grokbuild-user/settings.json": "local" },
      failures: [],
    });
    hashCloneSyncFiles.mockResolvedValue({
      "grokbuild-user/settings.json": "clone",
    });
    expect(await listStatusPreviewEntries(context(), "local")).toEqual([
      { syncKey: "grokbuild-user/settings.json", change: "modified" },
    ]);
    expect(ensureExtensionsJsonOnDisk).toHaveBeenCalledTimes(1);
  });

  it("lists local-only keys absent from the clone", async () => {
    readRepoIdentity.mockReturnValue({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "cursor-sync",
    });
    getSyncClonePath.mockReturnValue("/tmp/clone");
    hashCursorSyncFilesWithFailures.mockResolvedValue({
      checksums: {
        "dot-grokbuild/skills/foo/SKILL.md": "x",
        "grokbuild-user/settings.json": "y",
      },
      failures: [],
    });
    hashCloneSyncFiles.mockResolvedValue({
      "grokbuild-user/settings.json": "y",
    });
    expect(await listStatusPreviewEntries(context(), "localOnly")).toEqual([
      { syncKey: "dot-grokbuild/skills/foo/SKILL.md", change: "added" },
    ]);
  });

  it("excludes keys already present on origin/<branch> from localOnly preview when clone HEAD is behind", async () => {
    readRepoIdentity.mockReturnValue({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "cursor-sync",
    });
    getSyncClonePath.mockReturnValue("/tmp/clone");
    hashCursorSyncFilesWithFailures.mockResolvedValue({
      checksums: {
        "dot-grokbuild/skills/on-origin/SKILL.md": "x",
        "dot-grokbuild/skills/truly-local/SKILL.md": "z",
        "grokbuild-user/settings.json": "y",
      },
      failures: [],
    });
    hashCloneSyncFiles.mockResolvedValue({
      "grokbuild-user/settings.json": "y",
    });
    runGit.mockResolvedValue({
      stdout:
        "cursor-sync/grokbuild-user/settings.json\ncursor-sync/dot-grokbuild/skills/on-origin/SKILL.md\n",
      stderr: "",
      code: 0,
    });
    expect(await listStatusPreviewEntries(context(), "localOnly")).toEqual([
      { syncKey: "dot-grokbuild/skills/truly-local/SKILL.md", change: "added" },
    ]);
    expect(runGit).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ["ls-tree", "-r", "--name-only", "origin/main", "cursor-sync"],
      })
    );
  });

  it("maps incoming git names to sync keys", async () => {
    readRepoIdentity.mockReturnValue({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "cursor-sync",
    });
    getSyncClonePath.mockReturnValue("/tmp/clone");
    runGit.mockResolvedValue({
      stdout: "cursor-sync/grokbuild-user/settings.json\n",
      stderr: "",
      code: 0,
    });
    expect(await listStatusPreviewEntries(context(), "incoming")).toEqual([
      { syncKey: "grokbuild-user/settings.json", change: "incoming" },
    ]);
    runGit.mockResolvedValue({
      stdout: "ide-sync/cursor-user/settings.json\n",
      stderr: "",
      code: 0,
    });
    readRepoIdentity.mockReturnValue({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "ide-sync",
    });
    expect(await listStatusPreviewEntries(context(), "incoming")).toEqual([
      { syncKey: "grokbuild-user/settings.json", change: "incoming" },
    ]);
    expect(ensureExtensionsJsonOnDisk).not.toHaveBeenCalled();
    expect(runGit).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ["diff", "--name-only", "HEAD...origin/main"],
      })
    );
  });

  it("lists files that differ between HEAD and origin when diverged", async () => {
    readRepoIdentity.mockReturnValue({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "cursor-sync",
    });
    getSyncClonePath.mockReturnValue("/tmp/clone");
    runGit.mockResolvedValue({
      stdout: "cursor-sync/grokbuild-user/keybindings.json\n",
      stderr: "",
      code: 0,
    });
    expect(await listStatusPreviewEntries(context(), "diverged")).toEqual([
      { syncKey: "grokbuild-user/keybindings.json", change: "modified" },
    ]);
    expect(runGit).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ["diff", "--name-only", "HEAD", "origin/main"],
      })
    );
  });

  it("lists only canonical-source hash diffs and never shadow conflict rows", async () => {
    readRepoIdentity.mockReturnValue({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "ide-sync",
    });
    getSyncClonePath.mockReturnValue("/tmp/clone");
    const canonicalEntries = [
      {
        relativeSyncKey: "dot-grokbuild/skills/foo/SKILL.md",
        absolutePath: "/stores/u1/files/skills/foo/SKILL.md",
      },
    ];
    enumerateActiveHostWithCompleteness.mockResolvedValueOnce({
      entries: canonicalEntries,
      incompleteDirs: [],
      absentPrefixes: [],
      oversizedPaths: [],
      shadowedSkillKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
    });
    hashCursorSyncFilesWithFailures.mockImplementation(async (entriesArg) => {
      // Derive checksums from the argument: hashing [] or stale
      // entries must not be able to pass this test.
      const checksums: Record<string, string> = {};
      for (const entry of entriesArg) {
        checksums[entry.relativeSyncKey] = "store-hash";
      }
      return { checksums, failures: [] };
    });
    hashCloneSyncFiles.mockResolvedValue({});

    const entries = await listStatusPreviewEntries(context(), "local");
    expect(hashCursorSyncFilesWithFailures).toHaveBeenCalledWith(
      canonicalEntries,
      expect.objectContaining({ dotCursor: "/tmp/dot" }),
      { clonePath: "/tmp/clone", basePath: "ide-sync" }
    );
    expect(entries).toEqual([
      { syncKey: "dot-grokbuild/skills/foo/SKILL.md", change: "added" },
    ]);
  });

  it("rejects when local hashing reports failures, naming counts and shadow suffix", async () => {
    readRepoIdentity.mockReturnValue({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "ide-sync",
    });
    getSyncClonePath.mockReturnValue("/tmp/clone");
    enumerateActiveHostWithCompleteness.mockResolvedValueOnce({
      entries: [
        {
          relativeSyncKey: "dot-grokbuild/skills/foo/SKILL.md",
          absolutePath: "/stores/u1/files/skills/foo/SKILL.md",
        },
      ],
      incompleteDirs: [],
      absentPrefixes: [],
      oversizedPaths: [],
      shadowedSkillKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
    });
    hashCursorSyncFilesWithFailures.mockResolvedValue({
      checksums: {},
      failures: ["dot-grokbuild/skills/foo/SKILL.md"],
    });
    hashCloneSyncFilesDetailed.mockResolvedValueOnce({
      checksums: { "dot-grokbuild/skills/foo/SKILL.md": "remote-hash" },
      unreadableKeys: [],
      missingEntryKeys: [],
      degraded: false,
    });
    await expect(listStatusPreviewEntries(context(), "local")).rejects.toThrow(
      /1 local file\(s\) could not be hashed.*1 shadow skill file\(s\) held by the remote/
    );
  });

  it("rejects when enumeration is incomplete", async () => {
    readRepoIdentity.mockReturnValue({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "ide-sync",
    });
    getSyncClonePath.mockReturnValue("/tmp/clone");
    enumerateActiveHostWithCompleteness.mockResolvedValueOnce({
      entries: [],
      incompleteDirs: ["/home/me/.cursor/skills"],
      absentPrefixes: [],
      oversizedPaths: [],
    });
    hashCursorSyncFilesWithFailures.mockResolvedValue({
      checksums: {},
      failures: [],
    });
    hashCloneSyncFilesDetailed.mockResolvedValueOnce({
      checksums: {},
      unreadableKeys: [],
      missingEntryKeys: [],
      degraded: false,
    });
    // Only the problem that fired is named: failures.length is 0 here,
    // so no "0 local file(s) could not be hashed" part may appear.
    await expect(listStatusPreviewEntries(context(), "local")).rejects.toThrow(
      /^Preview unavailable: 1 path\(s\) were skipped during enumeration\.$/
    );
  });

  it("counts preview changes without a conflict bucket", async () => {
    const { countPreviewChanges, renderPreviewCounts } = await import(
      "../src/status-preview-counts.js"
    );
    const entries = [
      { syncKey: "dot-grokbuild/skills/foo/SKILL.md", change: "added" as const },
      { syncKey: "grokbuild-user/settings.json", change: "modified" as const },
    ];
    expect(countPreviewChanges(entries)).toEqual({
      modified: 1,
      added: 1,
      removed: 0,
      incoming: 0,
    });
    expect(renderPreviewCounts(entries)).toContain("changed");
  });

  function setupIdentity() {
    readRepoIdentity.mockReturnValue({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "ide-sync",
    });
    getSyncClonePath.mockReturnValue("/tmp/clone");
  }

  function setupCleanLocals(enumeration: Partial<EnumerateResult>) {
    enumerateActiveHostWithCompleteness.mockResolvedValueOnce({
      entries: [],
      incompleteDirs: [],
      absentPrefixes: [],
      oversizedPaths: [],
      ...enumeration,
    });
    hashCursorSyncFilesWithFailures.mockResolvedValue({
      checksums: {},
      failures: [],
    });
  }

  it("rejects when the clone hash read is degraded", async () => {
    setupIdentity();
    setupCleanLocals({});
    hashCloneSyncFilesDetailed.mockResolvedValueOnce({
      checksums: {},
      unreadableKeys: [],
      missingEntryKeys: [],
      degraded: true,
    });
    await expect(listStatusPreviewEntries(context(), "local")).rejects.toThrow(
      /Preview unavailable: .*degraded/
    );
  });

  it("rejects when clone files could not be read", async () => {
    setupIdentity();
    setupCleanLocals({});
    hashCloneSyncFilesDetailed.mockResolvedValueOnce({
      checksums: {},
      unreadableKeys: ["dot-grokbuild/settings.json"],
      missingEntryKeys: [],
      degraded: false,
    });
    await expect(listStatusPreviewEntries(context(), "local")).rejects.toThrow(
      /Preview unavailable: .*1 clone file\(s\) could not be read/
    );
  });

  it("rejects when clone files have no usable manifest entry", async () => {
    setupIdentity();
    setupCleanLocals({});
    hashCloneSyncFilesDetailed.mockResolvedValueOnce({
      checksums: {},
      unreadableKeys: [],
      missingEntryKeys: ["dot-grokbuild/settings.json"],
      degraded: false,
    });
    await expect(listStatusPreviewEntries(context(), "local")).rejects.toThrow(
      /Preview unavailable: .*no usable manifest entry/
    );
  });

  it("rejects when a local root is absent while the clone holds its files", async () => {
    setupIdentity();
    setupCleanLocals({ absentPrefixes: ["dot-grokbuild"] });
    hashCloneSyncFilesDetailed.mockResolvedValueOnce({
      checksums: { "dot-grokbuild/settings.json": "x" },
      unreadableKeys: [],
      missingEntryKeys: [],
      degraded: false,
    });
    await expect(listStatusPreviewEntries(context(), "local")).rejects.toThrow(
      /Preview unavailable: .*local roots are missing for: dot-grokbuild/
    );
  });

  it("rejects when a clone-held file is oversized locally", async () => {
    setupIdentity();
    setupCleanLocals({
      oversizedPaths: [path.join("/tmp/dot", "settings.json")],
    });
    hashCloneSyncFilesDetailed.mockResolvedValueOnce({
      checksums: { "dot-grokbuild/settings.json": "x" },
      unreadableKeys: [],
      missingEntryKeys: [],
      degraded: false,
    });
    await expect(listStatusPreviewEntries(context(), "local")).rejects.toThrow(
      /Preview unavailable: .*oversized local file\(s\) have a remote copy/
    );
  });

  it.skipIf(process.platform === "linux")(
    "rejects on a case-variant oversized path (case-folding platforms)",
    async () => {
      setupIdentity();
      // Clone keys reach the gate canonicalized at ingestion; the
      // oversized path keeps on-disk casing, so the fold must match.
      setupCleanLocals({
        oversizedPaths: [path.join("/tmp/dot", "settings.json").toUpperCase()],
      });
      hashCloneSyncFilesDetailed.mockResolvedValueOnce({
        checksums: { "dot-grokbuild/settings.json": "x" },
        unreadableKeys: [],
        missingEntryKeys: [],
        degraded: false,
      });
      await expect(listStatusPreviewEntries(context(), "local")).rejects.toThrow(
        /Preview unavailable: .*oversized local file\(s\) have a remote copy/
      );
    }
  );

  it("rejects when an oversized canonical-store skill has a remote copy", async () => {
    setupIdentity();
    // Clone-held skills key maps to the store abs path under canonical
    // roots; an oversized store file there must block the preview.
    setupCleanLocals({
      oversizedPaths: [
        path.join("/tmp/store-files", "skills", "foo", "SKILL.md"),
      ],
    });
    hashCloneSyncFilesDetailed.mockResolvedValueOnce({
      checksums: { "dot-grokbuild/skills/foo/SKILL.md": "x" },
      unreadableKeys: [],
      missingEntryKeys: [],
      degraded: false,
    });
    await expect(listStatusPreviewEntries(context(), "local")).rejects.toThrow(
      /Preview unavailable: .*oversized local file\(s\) have a remote copy/
    );
  });

  it("does not match a store oversized path when the shadow copy is canonical", async () => {
    setupIdentity();
    resolveSyncRoots.mockReturnValueOnce({
      cursorUser: "/tmp/user",
      dotCursor: "/tmp/dot",
      agentStoreFiles: "/tmp/store-files",
      agentStoreSkillsCanonical: false,
      agentStoreBlocked: false,
    });
    setupCleanLocals({
      oversizedPaths: [
        path.join("/tmp/store-files", "skills", "foo", "SKILL.md"),
      ],
    });
    hashCloneSyncFilesDetailed.mockResolvedValueOnce({
      checksums: { "dot-grokbuild/skills/foo/SKILL.md": "x" },
      unreadableKeys: [],
      missingEntryKeys: [],
      degraded: false,
    });
    // Under shadow-canonical roots the clone key maps to the ~/.cursor
    // shadow path, so the store oversized path cannot block the preview:
    // the call resolves and reports the clone-only key as removed.
    expect(await listStatusPreviewEntries(context(), "local")).toEqual([
      { syncKey: "dot-grokbuild/skills/foo/SKILL.md", change: "removed" },
    ]);
  });

  it("rejects when a divergent shadow skill is held by the remote", async () => {
    setupIdentity();
    setupCleanLocals({
      shadowedSkillKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
    });
    hashCloneSyncFilesDetailed.mockResolvedValueOnce({
      checksums: { "dot-grokbuild/skills/foo/SKILL.md": "remote-hash" },
      unreadableKeys: [],
      missingEntryKeys: [],
      degraded: false,
    });
    await expect(listStatusPreviewEntries(context(), "local")).rejects.toThrow(
      /Preview unavailable: .*1 shadow skill file\(s\) held by the remote/
    );
  });

  it("shadow-only blockage names no zero-count problems and carries the count", async () => {
    setupIdentity();
    setupCleanLocals({
      shadowedSkillKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
    });
    hashCloneSyncFilesDetailed.mockResolvedValueOnce({
      checksums: { "dot-grokbuild/skills/foo/SKILL.md": "remote-hash" },
      unreadableKeys: [],
      missingEntryKeys: [],
      degraded: false,
    });
    const err: unknown = await listStatusPreviewEntries(context(), "local").then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(PreviewUnavailableError);
    expect(
      (err as InstanceType<typeof PreviewUnavailableError>).shadowBlockedCount
    ).toBe(1);
    const message = (err as Error).message;
    expect(message).toContain("1 shadow skill file(s) held by the remote");
    expect(message).not.toContain("could not be hashed");
    expect(message).not.toContain("were skipped");
    // The resolution hint rides along so the user sees the way out.
    expect(message).toContain("Resolve Divergent Shadow Skills");
  });

  it("does not block when the store holds its own copy of the divergent shadow key", async () => {
    setupIdentity();
    // Steady state after a successful Push: the store has its own copy
    // of the key, so the divergent shadow copy cannot lose remote
    // data — the preview lists the real local diff instead of refusing.
    setupCleanLocals({
      entries: [
        {
          relativeSyncKey: "dot-grokbuild/skills/foo/SKILL.md",
          absolutePath: "/tmp/store-files/skills/foo/SKILL.md",
        },
      ],
      shadowedSkillKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
    });
    hashCursorSyncFilesWithFailures.mockResolvedValue({
      checksums: { "dot-grokbuild/skills/foo/SKILL.md": "store-hash" },
      failures: [],
    });
    hashCloneSyncFilesDetailed.mockResolvedValueOnce({
      checksums: { "dot-grokbuild/skills/foo/SKILL.md": "remote-hash" },
      unreadableKeys: [],
      missingEntryKeys: [],
      degraded: false,
    });
    expect(await listStatusPreviewEntries(context(), "local")).toEqual([
      { syncKey: "dot-grokbuild/skills/foo/SKILL.md", change: "modified" },
    ]);
  });
});
