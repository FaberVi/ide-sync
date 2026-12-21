import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const ensureExtensionsJsonOnDisk = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../src/extensions.js", () => ({
  ensureExtensionsJsonOnDisk,
}));

const runGit = vi.hoisted(() => vi.fn());
const readRepoIdentity = vi.hoisted(() => vi.fn());
const getSyncClonePath = vi.hoisted(() => vi.fn());
const hashCursorSyncFiles = vi.hoisted(() => vi.fn());
const hashCloneSyncFiles = vi.hoisted(() => vi.fn());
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
    hashCursorSyncFiles,
    hashCloneSyncFiles,
  };
});
vi.mock("../src/remote-ahead.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/remote-ahead.js")>();
  return {
    ...actual,
    getRemoteAheadCache,
  };
});

import { isStatusPreviewKind, listStatusPreviewEntries } from "../src/status-preview.js";

function context(): import("vscode").ExtensionContext {
  return {
    globalStorageUri: { fsPath: "/tmp/status-preview" },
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

  it("returns empty when the repo is not configured", async () => {
    readRepoIdentity.mockReturnValue(undefined);
    expect(await listStatusPreviewEntries(context(), "local")).toEqual([]);
  });

  it("lists local hash diffs", async () => {
    readRepoIdentity.mockReturnValue({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "cursor-sync",
    });
    getSyncClonePath.mockReturnValue("/tmp/clone");
    hashCursorSyncFiles.mockResolvedValue({
      "grokbuild-user/settings.json": "local",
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
    hashCursorSyncFiles.mockResolvedValue({
      "dot-grokbuild/skills/foo/SKILL.md": "x",
      "grokbuild-user/settings.json": "y",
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
    hashCursorSyncFiles.mockResolvedValue({
      "dot-grokbuild/skills/on-origin/SKILL.md": "x",
      "dot-grokbuild/skills/truly-local/SKILL.md": "z",
      "grokbuild-user/settings.json": "y",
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
});
