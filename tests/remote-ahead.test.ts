import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const getToken = vi.hoisted(() => vi.fn());
const isRepoDestinationConfigured = vi.hoisted(() => vi.fn());
const isSyncLocked = vi.hoisted(() => vi.fn());
const fetchOrigin = vi.hoisted(() => vi.fn());
const ensureSyncClone = vi.hoisted(() => vi.fn());
const relationToOrigin = vi.hoisted(() => vi.fn());
const refExists = vi.hoisted(() => vi.fn(async () => true));
const clearCloneToEmptyRemote = vi.hoisted(() => vi.fn(async () => false));
const getPendingConflictCount = vi.hoisted(() => vi.fn());
const showWarningMessage = vi.hoisted(() => vi.fn());

vi.mock("../src/auth.js", () => ({
  getToken,
}));
vi.mock("../src/remote/destination.js", () => ({
  isRepoDestinationConfigured,
}));
vi.mock("../src/sync-lock.js", () => ({
  isSyncLocked,
}));
vi.mock("../src/conflict-panel.js", () => ({
  getPendingConflictCount,
  revealConflictPanel: vi.fn(),
}));
vi.mock("../src/sync-clone.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sync-clone.js")>();
  return {
    ...actual,
    fetchOrigin,
    ensureSyncClone,
    relationToOrigin,
    refExists,
    clearCloneToEmptyRemote,
    getSyncClonePath: () => "/tmp/sync-repo",
    readRepoIdentity: () => ({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "cursor-sync",
    }),
    loadRepoIdentity: async () => ({
      owner: "o",
      repo: "r",
      branch: "main",
      basePath: "cursor-sync",
    }),
  };
});
vi.mock("../src/git-cli.js", () => ({
  runGit: vi.fn(async ({ args }: { args: string[] }) => {
    if (args[0] === "rev-list") {
      return { stdout: "2", stderr: "", code: 0 };
    }
    if (args[0] === "rev-parse") {
      return { stdout: "abc", stderr: "", code: 0 };
    }
    return { stdout: "", stderr: "", code: 0 };
  }),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    stat: vi.fn(async () => ({ isDirectory: () => true, isFile: () => false })),
  };
});

import * as vscode from "vscode";
import { runGit } from "../src/git-cli.js";
import * as statusbar from "../src/statusbar.js";
import {
  __resetRemoteAheadForTests,
  getRemoteAheadCache,
  maybeToastRemoteAhead,
  probeRemoteAhead,
  recordRemoteRelation,
  syncStatusBarWithRemoteAheadCache,
} from "../src/remote-ahead.js";
import {
  __resetLocalDiffersForTests,
  recordLocalDiffers,
} from "../src/cursor-differs.js";

function context(): vscode.ExtensionContext {
  return {
    globalStorageUri: { fsPath: "/tmp" },
    secrets: { get: async () => "tok" },
  } as unknown as vscode.ExtensionContext;
}

describe("remote-ahead", () => {
  afterEach(() => {
    __resetRemoteAheadForTests();
    __resetLocalDiffersForTests();
    vi.clearAllMocks();
  });

  beforeEach(() => {
    isRepoDestinationConfigured.mockReturnValue(true);
  });

  it("skips probe when unconfigured", async () => {
    isRepoDestinationConfigured.mockReturnValue(false);
    await probeRemoteAhead(context());
    expect(fetchOrigin).not.toHaveBeenCalled();
    expect(getRemoteAheadCache()).toBeUndefined();
  });

  it("skips probe when there is no token", async () => {
    isRepoDestinationConfigured.mockReturnValue(true);
    isSyncLocked.mockReturnValue(false);
    getPendingConflictCount.mockReturnValue(0);
    getToken.mockResolvedValue(undefined);
    await probeRemoteAhead(context());
    expect(fetchOrigin).not.toHaveBeenCalled();
  });

  it("skips probe when sync is locked", async () => {
    isRepoDestinationConfigured.mockReturnValue(true);
    isSyncLocked.mockReturnValue(true);
    await probeRemoteAhead(context());
    expect(fetchOrigin).not.toHaveBeenCalled();
  });

  it("waits for an in-flight probe when asked, then fetches again", async () => {
    isRepoDestinationConfigured.mockReturnValue(true);
    isSyncLocked.mockReturnValue(false);
    getPendingConflictCount.mockReturnValue(0);
    getToken.mockResolvedValue("tok");
    relationToOrigin.mockResolvedValue("equal");
    let releaseFirst: (() => void) | undefined;
    fetchOrigin.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        })
    );
    fetchOrigin.mockResolvedValue(undefined);

    const first = probeRemoteAhead(context());
    await vi.waitFor(() => {
      expect(fetchOrigin).toHaveBeenCalledTimes(1);
    });
    const skipped = probeRemoteAhead(context());
    const waited = probeRemoteAhead(context(), { waitIfBusy: true });
    expect(fetchOrigin).toHaveBeenCalledTimes(1);
    releaseFirst?.();
    await Promise.all([first, skipped, waited]);
    expect(fetchOrigin).toHaveBeenCalledTimes(2);
  });

  it("clears the clone mirror when the host branch ref is gone after fetch", async () => {
    isRepoDestinationConfigured.mockReturnValue(true);
    isSyncLocked.mockReturnValue(false);
    getPendingConflictCount.mockReturnValue(0);
    getToken.mockResolvedValue("tok");
    fetchOrigin.mockResolvedValue(undefined);
    refExists.mockResolvedValueOnce(false);
    relationToOrigin.mockResolvedValue("empty");
    await probeRemoteAhead(context());
    expect(clearCloneToEmptyRemote).toHaveBeenCalledWith(
      "/tmp/sync-repo",
      "main"
    );
  });

  it("records probeError on failure and clears it on the next success", async () => {
    isRepoDestinationConfigured.mockReturnValue(true);
    isSyncLocked.mockReturnValue(false);
    getPendingConflictCount.mockReturnValue(0);
    getToken.mockResolvedValue("tok");
    fetchOrigin.mockRejectedValueOnce(new Error("Authentication failed"));
    await probeRemoteAhead(context());
    expect(getRemoteAheadCache()?.probeError).toContain(
      "Authentication failed"
    );
    fetchOrigin.mockResolvedValue(undefined);
    relationToOrigin.mockResolvedValue("equal");
    await probeRemoteAhead(context());
    expect(getRemoteAheadCache()?.probeError).toBeUndefined();
    expect(getRemoteAheadCache()?.relation).toBe("equal");
  });

  it("records cache after a successful fetch", async () => {
    isRepoDestinationConfigured.mockReturnValue(true);
    isSyncLocked.mockReturnValue(false);
    getPendingConflictCount.mockReturnValue(0);
    getToken.mockResolvedValue("tok");
    fetchOrigin.mockResolvedValue(undefined);
    relationToOrigin.mockResolvedValue("behind");
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);
    await probeRemoteAhead(context());
    expect(getRemoteAheadCache()?.relation).toBe("behind");
    expect(getRemoteAheadCache()?.behindCount).toBe(2);
  });

  it("fast-forwards the clone worktree on manual refresh when behind and clean", async () => {
    isRepoDestinationConfigured.mockReturnValue(true);
    isSyncLocked.mockReturnValue(false);
    getPendingConflictCount.mockReturnValue(0);
    getToken.mockResolvedValue("tok");
    fetchOrigin.mockResolvedValue(undefined);
    relationToOrigin
      .mockResolvedValueOnce("behind")
      .mockResolvedValue("equal");
    await probeRemoteAhead(context(), {
      waitIfBusy: true,
      updateCloneOnBehind: true,
    });
    const resetCalls = vi
      .mocked(runGit)
      .mock.calls.filter(([call]) => call.args[0] === "reset");
    expect(resetCalls).toHaveLength(1);
    expect(resetCalls[0]?.[0].args).toEqual(["reset", "--hard", "origin/main"]);
    expect(getRemoteAheadCache()?.relation).toBe("equal");
  });

  it("does not fast-forward a dirty clone worktree on refresh", async () => {
    isRepoDestinationConfigured.mockReturnValue(true);
    isSyncLocked.mockReturnValue(false);
    getPendingConflictCount.mockReturnValue(0);
    getToken.mockResolvedValue("tok");
    fetchOrigin.mockResolvedValue(undefined);
    relationToOrigin.mockResolvedValue("behind");
    vi.mocked(runGit).mockImplementationOnce(async () => ({
      stdout: " M ide-sync/leftover.txt\n",
      stderr: "",
      code: 0,
    }));
    await probeRemoteAhead(context(), {
      waitIfBusy: true,
      updateCloneOnBehind: true,
    });
    const resetCalls = vi
      .mocked(runGit)
      .mock.calls.filter(([call]) => call.args[0] === "reset");
    expect(resetCalls).toHaveLength(0);
    expect(getRemoteAheadCache()?.relation).toBe("behind");
  });

  it("logs remote-ahead only once per behind episode (no sync action toast)", async () => {
    recordRemoteRelation({ relation: "behind", behindCount: 1 });
    isSyncLocked.mockReturnValue(false);
    const spy = vi
      .spyOn(vscode.window, "showWarningMessage")
      .mockResolvedValue(undefined);
    await maybeToastRemoteAhead();
    await maybeToastRemoteAhead();
    expect(spy).not.toHaveBeenCalled();
  });

  it("logs again when behind becomes diverged without action buttons", async () => {
    isSyncLocked.mockReturnValue(false);
    const spy = vi
      .spyOn(vscode.window, "showWarningMessage")
      .mockResolvedValue(undefined);
    recordRemoteRelation({ relation: "behind", behindCount: 1 });
    await maybeToastRemoteAhead();
    recordRemoteRelation({ relation: "diverged" });
    await maybeToastRemoteAhead();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("syncStatusBarWithRemoteAheadCache", () => {
  afterEach(() => {
    __resetRemoteAheadForTests();
    __resetLocalDiffersForTests();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    isRepoDestinationConfigured.mockReturnValue(true);
  });

  it("does not set OK when the clone is ahead of origin", () => {
    vi.spyOn(statusbar, "getStatusBarState").mockReturnValue("ok");
    const spy = vi.spyOn(statusbar, "updateStatusBar");
    recordLocalDiffers(false);
    recordRemoteRelation({ relation: "ahead" });
    expect(spy).toHaveBeenCalledWith("not-synced", undefined);
  });

  it("does not set OK when local files differ", () => {
    vi.spyOn(statusbar, "getStatusBarState").mockReturnValue("ok");
    const spy = vi.spyOn(statusbar, "updateStatusBar");
    recordLocalDiffers(true);
    recordRemoteRelation({ relation: "equal" });
    expect(spy).toHaveBeenCalledWith("not-synced", undefined);
  });

  it("sets OK when equal and local hashes match", () => {
    vi.spyOn(statusbar, "getStatusBarState").mockReturnValue("ok");
    const spy = vi.spyOn(statusbar, "updateStatusBar");
    recordLocalDiffers(false);
    recordRemoteRelation({ relation: "equal" });
    expect(spy).toHaveBeenCalledWith("ok", undefined);
  });

  it("shows unconfigured instead of OK when the destination is not configured", () => {
    isRepoDestinationConfigured.mockReturnValue(false);
    vi.spyOn(statusbar, "getStatusBarState").mockReturnValue("ok");
    const spy = vi.spyOn(statusbar, "updateStatusBar");
    recordLocalDiffers(false);
    recordRemoteRelation({ relation: "equal" });
    expect(spy).toHaveBeenCalledWith("unconfigured");
    expect(spy).not.toHaveBeenCalledWith("ok", expect.anything());
  });

  it("keeps behind presentation when origin is ahead", () => {
    vi.spyOn(statusbar, "getStatusBarState").mockReturnValue("ok");
    const spy = vi.spyOn(statusbar, "updateStatusBar");
    recordLocalDiffers(true);
    recordRemoteRelation({ relation: "behind", behindCount: 1 });
    expect(spy.mock.calls.at(-1)?.[0]).toBe("behind");
  });

  it("skips updates while syncing unless includeSyncing is set", () => {
    vi.spyOn(statusbar, "getStatusBarState").mockReturnValue("syncing");
    const spy = vi.spyOn(statusbar, "updateStatusBar");
    recordLocalDiffers(false);
    recordRemoteRelation({ relation: "equal" });
    expect(spy).not.toHaveBeenCalled();
    syncStatusBarWithRemoteAheadCache(undefined, { includeSyncing: true });
    expect(spy).toHaveBeenCalledWith("ok", undefined);
  });

  it("keeps a sync error until includeError is set", () => {
    vi.spyOn(statusbar, "getStatusBarState").mockReturnValue("error");
    const spy = vi.spyOn(statusbar, "updateStatusBar");
    recordLocalDiffers(false);
    recordRemoteRelation({ relation: "equal" });
    expect(spy).not.toHaveBeenCalled();
    syncStatusBarWithRemoteAheadCache(undefined, { includeError: true });
    expect(spy).toHaveBeenCalledWith("ok", undefined);
  });
});
