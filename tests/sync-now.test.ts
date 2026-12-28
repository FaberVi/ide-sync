import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

vi.mock("../src/unsynced-bulk.js", () => ({
  confirmUnsyncedBulkProceed: vi.fn().mockResolvedValue(true),
}));

const executePushMock = vi.hoisted(() => vi.fn().mockResolvedValue(true));
const stageDeletionsMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ status: "skipped" })
);
const pushCloneMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const gitResetHardMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const executePullMock = vi.hoisted(() => vi.fn().mockResolvedValue(true));
const determineSyncActionMock = vi.hoisted(() => vi.fn());
const showSyncFailureWithDebugMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined)
);
const promptAndInstallMissingExtensionsMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined)
);
const resolveFirstSyncPathForContextMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue("differences")
);

vi.mock("../src/first-sync-choice.js", () => ({
  resolveFirstSyncPathForContext: resolveFirstSyncPathForContextMock,
}));

vi.mock("../src/push.js", () => ({
  executePush: executePushMock,
  stageDeletionsAndRebase: stageDeletionsMock,
}));

const gitRevParseMock = vi.hoisted(() => vi.fn().mockResolvedValue("f".repeat(40)));

vi.mock("../src/sync-clone.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sync-clone.js")>();
  const identity = {
    owner: "acme",
    repo: "backup",
    branch: "main",
    basePath: "cursor-sync",
  };
  return {
    ...actual,
    pushClone: pushCloneMock,
    getSyncClonePath: () => "/tmp/clone",
    readRepoIdentity: () => identity,
    loadRepoIdentity: async () => identity,
  };
});

vi.mock("../src/git-cli.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/git-cli.js")>();
  return {
    ...actual,
    gitResetHard: gitResetHardMock,
    gitRevParse: gitRevParseMock,
  };
});

vi.mock("../src/pull.js", () => ({
  executePull: executePullMock,
}));

vi.mock("../src/scheduler.js", () => ({
  determineSyncAction: determineSyncActionMock,
}));

vi.mock("../src/sync-debug.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sync-debug.js")>();
  return {
    ...actual,
    showSyncFailureWithDebug: showSyncFailureWithDebugMock,
  };
});

vi.mock("../src/extensions.js", () => ({
  promptAndInstallMissingExtensions: promptAndInstallMissingExtensionsMock,
  readLastRemoteExtensions: vi.fn().mockReturnValue([]),
}));

vi.mock("../src/diagnostics.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/diagnostics.js")>();
  return {
    ...actual,
    getLogger: () => ({
      appendLine: () => {},
      show: () => {},
      dispose: () => {},
    }),
  };
});

import { __setMockGlobalConfig } from "./__mocks__/vscode.js";
import { executeSyncNow } from "../src/sync-now.js";
import { __resetSyncLockForTests } from "../src/sync-lock.js";
import { disposeSyncProgress } from "../src/sync-progress-events.js";
import { endSyncAbort, getSyncAbortSignal } from "../src/sync-abort.js";

function mockContext(): import("vscode").ExtensionContext {
  return {
    globalStorageUri: { fsPath: "/tmp/cursor-sync-test" },
    globalState: {
      get: vi
        .fn()
        .mockImplementation((key: string) =>
          key.toLowerCase().includes("client") ? "test-client-id" : undefined
        ),
      update: vi.fn().mockResolvedValue(undefined),
      keys: vi.fn().mockReturnValue([]),
    },
    secrets: {
      get: async () => "ghp_test_token",
      store: async () => {},
      delete: async () => {},
      onDidChange: () => ({ dispose: () => {} }),
    },
    subscriptions: [],
  } as unknown as import("vscode").ExtensionContext;
}

describe("executeSyncNow", () => {
  beforeEach(() => {
    __resetSyncLockForTests();
    executePullMock.mockReset().mockResolvedValue(true);
    executePushMock.mockReset().mockResolvedValue(true);
    determineSyncActionMock.mockReset();
    showSyncFailureWithDebugMock.mockReset().mockResolvedValue(undefined);
    promptAndInstallMissingExtensionsMock.mockReset().mockResolvedValue(undefined);
    stageDeletionsMock.mockReset().mockResolvedValue({ status: "skipped" });
    pushCloneMock.mockReset().mockResolvedValue(undefined);
    gitResetHardMock.mockReset().mockResolvedValue(undefined);
    gitRevParseMock.mockReset().mockResolvedValue("f".repeat(40));
    resolveFirstSyncPathForContextMock.mockReset().mockResolvedValue("differences");
  });

  afterEach(() => {
    disposeSyncProgress();
    __resetSyncLockForTests();
    while (getSyncAbortSignal()) {
      endSyncAbort();
    }
  });

  it("first-sync reset choice runs a reset pull and skips action determination", async () => {
    resolveFirstSyncPathForContextMock.mockResolvedValueOnce("reset");
    await executeSyncNow(mockContext());
    expect(executePullMock).toHaveBeenCalledWith(expect.anything(), {
      trigger: "syncNow",
      skipLock: true,
      resetToRemote: true,
    });
    expect(determineSyncActionMock).not.toHaveBeenCalled();
    expect(executePushMock).not.toHaveBeenCalled();
  });

  it("first-sync cancelled choice aborts without pull, push, or determination", async () => {
    resolveFirstSyncPathForContextMock.mockResolvedValueOnce("cancelled");
    await executeSyncNow(mockContext());
    expect(executePullMock).not.toHaveBeenCalled();
    expect(executePushMock).not.toHaveBeenCalled();
    expect(determineSyncActionMock).not.toHaveBeenCalled();
  });

  it("first-sync differences choice keeps the normal sync determination flow", async () => {
    resolveFirstSyncPathForContextMock.mockResolvedValueOnce("differences");
    determineSyncActionMock.mockResolvedValue({ action: "none" });
    await executeSyncNow(mockContext());
    expect(determineSyncActionMock).toHaveBeenCalled();
    expect(executePullMock).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ resetToRemote: true })
    );
  });

  it("commits deletions onto origin before copying remote files, then pushes", async () => {
    stageDeletionsMock.mockResolvedValue({
      status: "staged",
      clonePath: "/tmp/clone",
      branch: "main",
      token: "ghp_test_token",
      preSha: "abc",
    });
    determineSyncActionMock
      .mockResolvedValueOnce({ action: "pull" })
      .mockResolvedValueOnce({ action: "none" });
    await executeSyncNow(mockContext());
    expect(executePullMock).toHaveBeenCalledTimes(1);
    expect(pushCloneMock).toHaveBeenCalledWith({
      clonePath: "/tmp/clone",
      branch: "main",
      pat: "ghp_test_token",
      setUpstream: false,
    });
    expect(executePushMock).not.toHaveBeenCalled();
    expect(stageDeletionsMock.mock.invocationCallOrder[0]).toBeLessThan(
      executePullMock.mock.invocationCallOrder[0]
    );
  });

  it("also runs follow-up push after staged deletions when local changes remain", async () => {
    stageDeletionsMock.mockResolvedValue({
      status: "staged",
      clonePath: "/tmp/clone",
      branch: "main",
      token: "ghp_test_token",
      preSha: "abc",
    });
    determineSyncActionMock
      .mockResolvedValueOnce({ action: "pull" })
      .mockResolvedValueOnce({ action: "push" });
    await executeSyncNow(mockContext());
    expect(executePullMock).toHaveBeenCalledTimes(1);
    expect(pushCloneMock).toHaveBeenCalledTimes(1);
    expect(executePushMock).toHaveBeenCalledTimes(1);
  });

  it("rolls the clone back when pull fails after deletions were staged", async () => {
    stageDeletionsMock.mockResolvedValue({
      status: "staged",
      clonePath: "/tmp/clone",
      branch: "main",
      token: "ghp_test_token",
      preSha: "abc",
    });
    determineSyncActionMock.mockResolvedValue({ action: "pull" });
    executePullMock.mockResolvedValue(false);
    await executeSyncNow(mockContext());
    expect(gitResetHardMock).toHaveBeenCalledWith("/tmp/clone", "abc");
    expect(pushCloneMock).not.toHaveBeenCalled();
  });

  it("resets the clone and surfaces the error when pushing staged deletions fails", async () => {
    stageDeletionsMock.mockResolvedValue({
      status: "staged",
      clonePath: "/tmp/clone",
      branch: "main",
      token: "ghp_test_token",
      preSha: "abc",
    });
    determineSyncActionMock.mockResolvedValue({ action: "pull" });
    pushCloneMock.mockRejectedValue(new Error("network down"));
    await executeSyncNow(mockContext());
    expect(gitResetHardMock).toHaveBeenCalledWith("/tmp/clone", "abc");
    expect(executePushMock).not.toHaveBeenCalled();
    expect(showSyncFailureWithDebugMock).toHaveBeenCalledTimes(1);
  });

  it("still surfaces the push error when the compensating clone reset also fails", async () => {
    stageDeletionsMock.mockResolvedValue({
      status: "staged",
      clonePath: "/tmp/clone",
      branch: "main",
      token: "ghp_test_token",
      preSha: "abc",
    });
    determineSyncActionMock.mockResolvedValue({ action: "pull" });
    pushCloneMock.mockRejectedValue(new Error("network down"));
    gitResetHardMock.mockRejectedValue(new Error("index lock"));
    await executeSyncNow(mockContext());
    expect(gitResetHardMock).toHaveBeenCalledWith("/tmp/clone", "abc");
    expect(showSyncFailureWithDebugMock).toHaveBeenCalledTimes(1);
  });

  it("completes quietly when the compensating reset after a failed pull also fails", async () => {
    stageDeletionsMock.mockResolvedValue({
      status: "staged",
      clonePath: "/tmp/clone",
      branch: "main",
      token: "ghp_test_token",
      preSha: "abc",
      removedKeys: ["grokbuild-user/old.json"],
    });
    determineSyncActionMock.mockResolvedValue({ action: "pull" });
    executePullMock.mockResolvedValue(false);
    gitResetHardMock.mockRejectedValue(new Error("index lock"));
    await executeSyncNow(mockContext());
    expect(executePullMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        extraPendingDeletions: ["grokbuild-user/old.json"],
      })
    );
    expect(gitResetHardMock).toHaveBeenCalledWith("/tmp/clone", "abc");
    expect(showSyncFailureWithDebugMock).not.toHaveBeenCalled();
    expect(pushCloneMock).not.toHaveBeenCalled();
    expect(executePushMock).not.toHaveBeenCalled();
  });

  it("skips the compensating reset and persists a replay marker when aborted after staging", async () => {
    stageDeletionsMock.mockResolvedValue({
      status: "staged",
      clonePath: "/tmp/clone",
      branch: "main",
      token: "ghp_test_token",
      preSha: "a".repeat(40),
      removedKeys: ["grokbuild-user/old.json"],
    });
    determineSyncActionMock.mockResolvedValue({ action: "pull" });
    executePullMock.mockImplementation(async () => {
      const { requestSyncCancel } = await import("../src/sync-abort.js");
      requestSyncCancel();
      return false;
    });
    const ctx = mockContext();
    await executeSyncNow(ctx);
    expect(gitResetHardMock).not.toHaveBeenCalled();
    expect(showSyncFailureWithDebugMock).not.toHaveBeenCalled();
    const updateCalls = (
      ctx.globalState.update as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls;
    expect(
      updateCalls.some(
        ([key, value]) =>
          key === "ideSync.stagedAbortMarker" &&
          (value as { preSha?: string } | undefined)?.preSha === "a".repeat(40)
      )
    ).toBe(true);
  });

  it("pulls then pushes when leftover local changes remain", async () => {
    determineSyncActionMock
      .mockResolvedValueOnce({ action: "pull" })
      .mockResolvedValueOnce({ action: "push" });
    await executeSyncNow(mockContext());
    expect(executePullMock).toHaveBeenCalledTimes(1);
    expect(executePushMock).toHaveBeenCalledTimes(1);
    expect(executePushMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ skipLock: true, trigger: "syncNow" })
    );
  });

  it("does not push when pull leaves the machine aligned", async () => {
    determineSyncActionMock
      .mockResolvedValueOnce({ action: "pull" })
      .mockResolvedValueOnce({ action: "none" });
    await executeSyncNow(mockContext());
    expect(executePullMock).toHaveBeenCalledTimes(1);
    expect(executePushMock).not.toHaveBeenCalled();
  });

  it("does not push when pull fails", async () => {
    determineSyncActionMock.mockResolvedValue({ action: "pull" });
    executePullMock.mockResolvedValue(false);
    await executeSyncNow(mockContext());
    expect(executePushMock).not.toHaveBeenCalled();
    expect(showSyncFailureWithDebugMock).not.toHaveBeenCalled();
  });

  it("pushes only when origin is not ahead", async () => {
    determineSyncActionMock.mockResolvedValue({ action: "push" });
    await executeSyncNow(mockContext());
    expect(executePullMock).not.toHaveBeenCalled();
    expect(executePushMock).toHaveBeenCalledTimes(1);
  });

  it("does not pull a second time if follow-up is still pull", async () => {
    determineSyncActionMock
      .mockResolvedValueOnce({ action: "pull" })
      .mockResolvedValueOnce({ action: "pull" });
    await executeSyncNow(mockContext());
    expect(executePullMock).toHaveBeenCalledTimes(1);
    expect(executePushMock).not.toHaveBeenCalled();
  });

  describe("staged-abort marker replay", () => {
    const PRE_SHA = "a".repeat(40);
    const STAGED_SHA = "b".repeat(40);

    function markerContext(store: Map<string, unknown>) {
      // Real loadRepoIdentity (inside the real replay) needs a configured
      // destination to resolve the migrated-aware identity.
      __setMockGlobalConfig({
        "destination.repo": "acme/backup",
        "destination.branch": "main",
        "destination.path": "cursor-sync",
      });
      const ctx = mockContext();
      const state = ctx.globalState as unknown as {
        get: ReturnType<typeof vi.fn>;
        update: ReturnType<typeof vi.fn>;
      };
      state.get.mockImplementation((key: string) =>
        store.has(key)
          ? store.get(key)
          : key === "ideSync.stagedAbortMarker"
            ? undefined
            : "test-client-id"
      );
      state.update.mockImplementation(async (key: string, value: unknown) => {
        if (value === undefined) {
          store.delete(key);
        } else {
          store.set(key, value);
        }
      });
      return ctx;
    }

    function seedMarker(store: Map<string, unknown>): void {
      store.set("ideSync.stagedAbortMarker", {
        // Real getSyncClonePath joins globalStorageUri.fsPath + sync-repo.
        clonePath: path.join("/tmp/cursor-sync-test", "sync-repo"),
        preSha: PRE_SHA,
        branch: "main",
      });
    }

    it("replays a bound marker reset and clears it", async () => {
      const store = new Map<string, unknown>();
      seedMarker(store);
      gitRevParseMock.mockImplementation(async (_path: string, ref: string) =>
        ref === "HEAD^" ? PRE_SHA : STAGED_SHA
      );
      determineSyncActionMock.mockResolvedValue({ action: "none" });
      await executeSyncNow(markerContext(store));
      expect(gitResetHardMock).toHaveBeenCalledWith(
        path.join("/tmp/cursor-sync-test", "sync-repo"),
        PRE_SHA
      );
      expect(store.has("ideSync.stagedAbortMarker")).toBe(false);
      expect(determineSyncActionMock).toHaveBeenCalled();
    });

    it("stops the run and keeps the marker when the replay reset fails", async () => {
      const store = new Map<string, unknown>();
      seedMarker(store);
      gitRevParseMock.mockImplementation(async (_path: string, ref: string) =>
        ref === "HEAD^" ? PRE_SHA : STAGED_SHA
      );
      gitResetHardMock.mockRejectedValue(new Error("index lock"));
      await executeSyncNow(markerContext(store));
      expect(gitResetHardMock).toHaveBeenCalledWith(
        path.join("/tmp/cursor-sync-test", "sync-repo"),
        PRE_SHA
      );
      expect(determineSyncActionMock).not.toHaveBeenCalled();
      expect(store.has("ideSync.stagedAbortMarker")).toBe(true);
    });

    it("stops the run and keeps a malformed marker without resetting", async () => {
      const store = new Map<string, unknown>([
        ["ideSync.stagedAbortMarker", { clonePath: "/tmp/clone" }],
      ]);
      determineSyncActionMock.mockResolvedValue({ action: "none" });
      await executeSyncNow(markerContext(store));
      expect(gitResetHardMock).not.toHaveBeenCalled();
      expect(store.has("ideSync.stagedAbortMarker")).toBe(true);
      expect(determineSyncActionMock).not.toHaveBeenCalled();
    });

    it("discards a foreign-clone marker without resetting", async () => {
      const store = new Map<string, unknown>([
        [
          "ideSync.stagedAbortMarker",
          { clonePath: "/somewhere/else", preSha: PRE_SHA, branch: "main" },
        ],
      ]);
      determineSyncActionMock.mockResolvedValue({ action: "none" });
      await executeSyncNow(markerContext(store));
      expect(gitResetHardMock).not.toHaveBeenCalled();
      expect(store.has("ideSync.stagedAbortMarker")).toBe(false);
    });

    it("clears the marker without resetting when HEAD already equals preSha", async () => {
      const store = new Map<string, unknown>();
      seedMarker(store);
      gitRevParseMock.mockResolvedValue(PRE_SHA);
      determineSyncActionMock.mockResolvedValue({ action: "none" });
      await executeSyncNow(markerContext(store));
      expect(gitResetHardMock).not.toHaveBeenCalled();
      expect(store.has("ideSync.stagedAbortMarker")).toBe(false);
      expect(determineSyncActionMock).toHaveBeenCalled();
    });

    it("clears the marker without resetting when HEAD equals preSha in upper case", async () => {
      const store = new Map<string, unknown>();
      seedMarker(store);
      gitRevParseMock.mockResolvedValue(PRE_SHA.toUpperCase());
      determineSyncActionMock.mockResolvedValue({ action: "none" });
      await executeSyncNow(markerContext(store));
      expect(gitResetHardMock).not.toHaveBeenCalled();
      expect(store.has("ideSync.stagedAbortMarker")).toBe(false);
    });

    it("resets via the phantomSha path when HEAD is the staged commit on preSha", async () => {
      const store = new Map<string, unknown>();
      store.set("ideSync.stagedAbortMarker", {
        clonePath: path.join("/tmp/cursor-sync-test", "sync-repo"),
        preSha: PRE_SHA,
        phantomSha: STAGED_SHA,
        branch: "main",
      });
      gitRevParseMock.mockImplementation(async (_path: string, ref: string) =>
        ref === "HEAD^" ? PRE_SHA : STAGED_SHA
      );
      determineSyncActionMock.mockResolvedValue({ action: "none" });
      await executeSyncNow(markerContext(store));
      expect(gitResetHardMock).toHaveBeenCalledWith(
        path.join("/tmp/cursor-sync-test", "sync-repo"),
        PRE_SHA
      );
      expect(store.has("ideSync.stagedAbortMarker")).toBe(false);
    });

    it("stops and keeps the marker when HEAD diverged from phantomSha", async () => {
      const store = new Map<string, unknown>();
      store.set("ideSync.stagedAbortMarker", {
        clonePath: path.join("/tmp/cursor-sync-test", "sync-repo"),
        preSha: PRE_SHA,
        phantomSha: STAGED_SHA,
        branch: "main",
      });
      gitRevParseMock.mockResolvedValue("c".repeat(40));
      determineSyncActionMock.mockResolvedValue({ action: "none" });
      await executeSyncNow(markerContext(store));
      expect(gitResetHardMock).not.toHaveBeenCalled();
      expect(determineSyncActionMock).not.toHaveBeenCalled();
      expect(store.has("ideSync.stagedAbortMarker")).toBe(true);
    });

    it("stops and keeps the marker when the pre-stage commit no longer exists", async () => {
      const store = new Map<string, unknown>();
      seedMarker(store);
      gitRevParseMock.mockImplementation(async (_path: string, ref: string) => {
        if (ref === PRE_SHA) {
          throw new Error(`fatal: ambiguous argument '${PRE_SHA}': unknown revision`);
        }
        return ref === "HEAD^" ? "c".repeat(40) : STAGED_SHA;
      });
      determineSyncActionMock.mockResolvedValue({ action: "none" });
      await executeSyncNow(markerContext(store));
      // HEAD may still sit on the phantom staged commit: discarding the
      // marker would let the next push publish it. Stop, keep for repair.
      expect(gitResetHardMock).not.toHaveBeenCalled();
      expect(store.has("ideSync.stagedAbortMarker")).toBe(true);
      expect(determineSyncActionMock).not.toHaveBeenCalled();
    });

    it("persists the marker when aborting during the staged deletion push", async () => {
      const store = new Map<string, unknown>();
      stageDeletionsMock.mockResolvedValue({
        status: "staged",
        clonePath: "/tmp/clone",
        branch: "main",
        token: "ghp_test_token",
        preSha: PRE_SHA,
        removedKeys: ["grokbuild-user/old.json"],
      });
      determineSyncActionMock.mockResolvedValue({ action: "pull" });
      executePullMock.mockResolvedValue(true);
      pushCloneMock.mockImplementation(async () => {
        const { requestSyncCancel } = await import("../src/sync-abort.js");
        requestSyncCancel();
        throw new Error("push aborted mid-flight");
      });
      await executeSyncNow(markerContext(store));
      expect(store.get("ideSync.stagedAbortMarker")).toMatchObject({
        clonePath: "/tmp/clone",
        preSha: PRE_SHA,
      });
    });

    it("persists the marker when the compensating reset after a failed pull also fails", async () => {
      const store = new Map<string, unknown>();
      stageDeletionsMock.mockResolvedValue({
        status: "staged",
        clonePath: "/tmp/clone",
        branch: "main",
        token: "ghp_test_token",
        preSha: PRE_SHA,
        removedKeys: ["grokbuild-user/old.json"],
      });
      determineSyncActionMock.mockResolvedValue({ action: "pull" });
      executePullMock.mockResolvedValue(false);
      gitResetHardMock.mockRejectedValue(new Error("index lock"));
      await executeSyncNow(markerContext(store));
      expect(store.get("ideSync.stagedAbortMarker")).toMatchObject({
        clonePath: "/tmp/clone",
        preSha: PRE_SHA,
      });
    });
  });
});
