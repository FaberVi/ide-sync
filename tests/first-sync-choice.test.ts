import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const getBranchShaMock = vi.hoisted(() => vi.fn());
const getTreePathsMock = vi.hoisted(() => vi.fn());

vi.mock("../src/github-repo.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/github-repo.js")>();
  return {
    ...actual,
    GitHubRepoClient: class {
      getBranchSha = getBranchShaMock;
      getTreePaths = getTreePathsMock;
    },
  };
});

import {
  __resetMessageMocks,
  __setMockGlobalConfig,
  __setShowWarningMessageResult,
  __warningMessageCalls,
} from "./__mocks__/vscode.js";
import {
  probeRemoteHasSyncFiles,
  resolveFirstSyncPath,
  resolveFirstSyncPathForContext,
  treeHasSyncFiles,
} from "../src/first-sync-choice.js";

function mockContext(): import("vscode").ExtensionContext {
  return {
    globalStorageUri: { fsPath: "/tmp/ide-sync-first-choice-test" },
    globalState: {
      get: () => undefined,
      update: async () => {},
      keys: () => [],
    },
    secrets: {
      get: async () => "ghp_test_token",
      store: async () => {},
      delete: async () => {},
      onDidChange: () => ({ dispose: () => {} }),
    },
    subscriptions: [],
    extensionUri: { fsPath: "/tmp/ext" },
    extensionPath: "/tmp/ext",
    storageUri: undefined,
    storagePath: undefined,
    logUri: { fsPath: "/tmp/logs" },
    logPath: "/tmp/logs",
    environmentVariableCollection: undefined,
    assetUri: () => ({ fsPath: "/tmp/asset" }),
    asAbsolutePath: (relativePath: string) => relativePath,
  } as unknown as import("vscode").ExtensionContext;
}

const okSha = { ok: true, data: "a".repeat(40) } as never;
const noBranch = { ok: true, data: undefined } as never;
const apiError = {
  ok: false,
  error: { kind: "http", status: 500, message: "boom" },
} as never;

beforeEach(() => {
  __resetMessageMocks();
  getBranchShaMock.mockReset();
  getTreePathsMock.mockReset();
  __setMockGlobalConfig({
    "destination.type": "github",
    "destination.repo": "acme/backup",
    "destination.branch": "main",
    "destination.path": "ide-sync",
  });
});

describe("resolveFirstSyncPath", () => {
  it("never interrupts a machine that already completed a sync", () => {
    expect(
      resolveFirstSyncPath({
        pending: false,
        remoteHasSyncFiles: true,
        choice: "reset",
      })
    ).toBe("differences");
    expect(
      resolveFirstSyncPath({ pending: false, remoteHasSyncFiles: true })
    ).toBe("differences");
  });

  it("does not offer Reset when the online backup has no synced files", () => {
    expect(
      resolveFirstSyncPath({
        pending: true,
        remoteHasSyncFiles: false,
        choice: "reset",
      })
    ).toBe("differences");
    expect(
      resolveFirstSyncPath({ pending: true, remoteHasSyncFiles: false })
    ).toBe("differences");
  });

  it("honours the user's choice against a non-empty backup", () => {
    expect(
      resolveFirstSyncPath({
        pending: true,
        remoteHasSyncFiles: true,
        choice: "reset",
      })
    ).toBe("reset");
    expect(
      resolveFirstSyncPath({
        pending: true,
        remoteHasSyncFiles: true,
        choice: "differences",
      })
    ).toBe("differences");
  });

  it("treats a dismissed modal as cancelled", () => {
    expect(
      resolveFirstSyncPath({ pending: true, remoteHasSyncFiles: true })
    ).toBe("cancelled");
  });
});

describe("treeHasSyncFiles", () => {
  it("reads placeholder-only trees as empty", () => {
    expect(treeHasSyncFiles([])).toBe(false);
    expect(treeHasSyncFiles(["README.md"])).toBe(false);
    expect(
      treeHasSyncFiles(["README.md", "ide-sync", "ide-sync/.gitkeep"])
    ).toBe(false);
    expect(treeHasSyncFiles([".gitkeep"])).toBe(false);
  });

  it("reads a manifest-only tree as empty", () => {
    expect(
      treeHasSyncFiles(["README.md", "ide-sync", "ide-sync/manifest.json"])
    ).toBe(false);
  });

  it("detects synced content under canonical and legacy folders", () => {
    expect(
      treeHasSyncFiles([
        "README.md",
        "ide-sync",
        "ide-sync/manifest.json",
        "ide-sync/devin-ide/settings.json",
      ])
    ).toBe(true);
    expect(
      treeHasSyncFiles(["sync-data/cursor-user/settings.json"])
    ).toBe(true);
    expect(
      treeHasSyncFiles(["cursor-sync/dot-cursor/skills/demo/SKILL.md"])
    ).toBe(true);
  });

  it("ignores unrelated repository content", () => {
    expect(treeHasSyncFiles(["README.md", "docs/page.md"])).toBe(false);
  });
});

describe("probeRemoteHasSyncFiles", () => {
  it("returns false when the host branch does not exist online", async () => {
    getBranchShaMock.mockResolvedValue(noBranch);
    await expect(probeRemoteHasSyncFiles(mockContext())).resolves.toBe(false);
    expect(getTreePathsMock).not.toHaveBeenCalled();
  });

  it("returns false for a placeholder-only online tree", async () => {
    getBranchShaMock.mockResolvedValue(okSha);
    getTreePathsMock.mockResolvedValue({
      ok: true,
      data: ["README.md", "ide-sync", "ide-sync/.gitkeep"],
    } as never);
    await expect(probeRemoteHasSyncFiles(mockContext())).resolves.toBe(false);
  });

  it("returns true when the online tree holds synced files", async () => {
    getBranchShaMock.mockResolvedValue(okSha);
    getTreePathsMock.mockResolvedValue({
      ok: true,
      data: [
        "README.md",
        "ide-sync",
        "ide-sync/manifest.json",
        "ide-sync/grokbuild-user/settings.json",
      ],
    } as never);
    await expect(probeRemoteHasSyncFiles(mockContext())).resolves.toBe(true);
  });

  it("fails closed (false) on API errors", async () => {
    getBranchShaMock.mockResolvedValue(apiError);
    await expect(probeRemoteHasSyncFiles(mockContext())).resolves.toBe(false);

    getBranchShaMock.mockResolvedValue(okSha);
    getTreePathsMock.mockResolvedValue(apiError);
    await expect(probeRemoteHasSyncFiles(mockContext())).resolves.toBe(false);
  });

  it("returns false when no repository is configured", async () => {
    __setMockGlobalConfig({ "destination.repo": "" });
    await expect(probeRemoteHasSyncFiles(mockContext())).resolves.toBe(false);
    expect(getBranchShaMock).not.toHaveBeenCalled();
  });
});

describe("resolveFirstSyncPathForContext", () => {
  it("asks the user and returns reset when they pick Reset to remote", async () => {
    getBranchShaMock.mockResolvedValue(okSha);
    getTreePathsMock.mockResolvedValue({
      ok: true,
      data: ["ide-sync/grokbuild-user/settings.json"],
    } as never);
    __setShowWarningMessageResult("Reset to remote");
    await expect(
      resolveFirstSyncPathForContext(mockContext())
    ).resolves.toBe("reset");
    expect(__warningMessageCalls).toHaveLength(1);
  });

  it("returns differences when they pick Sync differences", async () => {
    getBranchShaMock.mockResolvedValue(okSha);
    getTreePathsMock.mockResolvedValue({
      ok: true,
      data: ["ide-sync/grokbuild-user/settings.json"],
    } as never);
    __setShowWarningMessageResult("Sync differences");
    await expect(
      resolveFirstSyncPathForContext(mockContext())
    ).resolves.toBe("differences");
  });

  it("returns cancelled when the modal is dismissed", async () => {
    getBranchShaMock.mockResolvedValue(okSha);
    getTreePathsMock.mockResolvedValue({
      ok: true,
      data: ["ide-sync/grokbuild-user/settings.json"],
    } as never);
    __setShowWarningMessageResult(undefined);
    await expect(
      resolveFirstSyncPathForContext(mockContext())
    ).resolves.toBe("cancelled");
  });

  it("never shows the choice when the online backup is empty", async () => {
    getBranchShaMock.mockResolvedValue(noBranch);
    await expect(
      resolveFirstSyncPathForContext(mockContext())
    ).resolves.toBe("differences");
    expect(__warningMessageCalls).toHaveLength(0);
  });
});
