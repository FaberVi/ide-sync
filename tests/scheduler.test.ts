import { Buffer } from "node:buffer";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const showSyncFailureWithDebugMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined)
);

const executePushMock = vi.hoisted(() => vi.fn().mockResolvedValue(true));
const executePullMock = vi.hoisted(() => vi.fn().mockResolvedValue(true));
const isPushLockedMock = vi.hoisted(() => vi.fn().mockReturnValue(false));
const isPullLockedMock = vi.hoisted(() => vi.fn().mockReturnValue(false));
vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const manifestGate = vi.hoisted(() => ({
  mode: "valid" as "valid" | "enoent" | "malformed" | "wronghost" | "nonobject" | "grokbuild",
}));
vi.mock("node:fs/promises", () => ({
  readFile: vi.fn().mockImplementation(async (p: unknown) => {
    if (String(p).endsWith("manifest.json")) {
      if (manifestGate.mode === "enoent") {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      if (manifestGate.mode === "malformed") {
        return Buffer.from("this is not json");
      }
      if (manifestGate.mode === "nonobject") {
        return Buffer.from("42");
      }
      if (manifestGate.mode === "wronghost") {
        return Buffer.from(
          JSON.stringify({ schemaVersion: 1, host: "devin", files: {} })
        );
      }
      if (manifestGate.mode === "grokbuild") {
        return Buffer.from(
          JSON.stringify({ schemaVersion: 1, host: "grokbuild", files: {} })
        );
      }
      return Buffer.from(
        JSON.stringify({ schemaVersion: 1, host: "cursor", files: {} })
      );
    }
    return Buffer.from("content");
  }),
  writeFile: vi.fn().mockResolvedValue(undefined),
  open: vi.fn().mockImplementation(async (p: unknown) => {
    const read = vi.fn().mockImplementation(async (target: unknown) => {
      if (String(target).endsWith("manifest.json")) {
        if (manifestGate.mode === "enoent") {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        if (manifestGate.mode === "malformed") {
          return Buffer.from("this is not json");
        }
        if (manifestGate.mode === "nonobject") {
          return Buffer.from("42");
        }
        if (manifestGate.mode === "wronghost") {
          return Buffer.from(
            JSON.stringify({ schemaVersion: 1, host: "devin", files: {} })
          );
        }
        if (manifestGate.mode === "grokbuild") {
          return Buffer.from(
            JSON.stringify({ schemaVersion: 1, host: "grokbuild", files: {} })
          );
        }
        return Buffer.from(
          JSON.stringify({ schemaVersion: 1, host: "cursor", files: {} })
        );
      }
      return Buffer.from("content");
    });
    return {
      stat: async () => ({ isFile: () => true, isSymbolicLink: () => false }),
      readFile: async () => read(p),
      close: async () => undefined,
    };
  }),
  lstat: vi.fn().mockImplementation(async (p: unknown) => {
    if (String(p).endsWith("manifest.json") && manifestGate.mode === "enoent") {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    return { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => true };
  }),
  mkdir: vi.fn().mockResolvedValue(undefined),
  stat: vi.fn().mockResolvedValue({ isDirectory: () => true, isFile: () => true, size: 100 }),
  readdir: vi.fn().mockResolvedValue([]),
  rename: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../src/sync-debug.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sync-debug.js")>();
  return {
    ...actual,
    showSyncFailureWithDebug: showSyncFailureWithDebugMock,
  };
});

vi.mock("../src/push.js", () => ({
  executePush: executePushMock,
  isPushLocked: isPushLockedMock,
}));

vi.mock("../src/pull.js", () => ({
  executePull: executePullMock,
  isPullLocked: isPullLockedMock,
}));

// Branch migration is unit-tested in migrate-host-branch.test.ts: here it is
// a no-op so ticks reach the action resolver without real token/network work.
vi.mock("../src/migrate-host-branch.js", () => ({
  migrateMainBranchIfNeeded: vi.fn().mockResolvedValue({ status: "skipped" }),
}));

function mockContext(): import("vscode").ExtensionContext {
  return {
    globalStorageUri: { fsPath: "/tmp/cursor-sync-test" },
    globalState: {
      get: vi.fn().mockReturnValue("test-client-id"),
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

function extensionVersion(): string {
  return (
    JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
      version: string;
    }
  ).version;
}

describe("scheduler", () => {
  beforeEach(() => {
    manifestGate.mode = "valid";
    vi.useFakeTimers();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    manifestGate.mode = "valid";
  });

  it("does not start when schedule.enabled is false", async () => {
    const vscode = await import("vscode");
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: (key: string) => {
        if (key === "schedule.enabled") return false;
        if (key === "schedule.interval") return 30;
        if (key === "schedule.intervalUnit") return "minutes";
        return undefined;
      },
      has: () => true,
      inspect: () => undefined,
      update: async () => {},
    } as ReturnType<typeof vscode.workspace.getConfiguration>);

    const pushModule = await import("../src/push.js");
    const pushSpy = vi.spyOn(pushModule, "executePush").mockResolvedValue(true);
    const { startScheduler, stopScheduler, scheduledSyncActionResolver } =
      await import("../src/scheduler.js");
    const resolveSpy = vi
      .spyOn(scheduledSyncActionResolver, "determineSyncAction")
      .mockResolvedValue({ action: "push" });

    startScheduler(mockContext());
    try {
      // Well past jitter + the 30-minute interval: a started scheduler
      // would have ticked at least once.
      await vi.advanceTimersByTimeAsync(31 * 60 * 1000);
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(pushSpy).not.toHaveBeenCalled();
    } finally {
      stopScheduler();
    }
  });

  it("enforces minimum interval of 30 seconds", async () => {
    const vscode = await import("vscode");
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: (key: string) => {
        if (key === "schedule.enabled") return true;
        if (key === "schedule.interval") return 5;
        if (key === "schedule.intervalUnit") return "seconds";
        return undefined;
      },
      has: () => true,
      inspect: (key: string) => {
        if (key === "schedule.interval") {
          return { globalValue: 5 };
        }
        return undefined;
      },
      update: async () => {},
    } as ReturnType<typeof vscode.workspace.getConfiguration>);

    vi.spyOn(Math, "random").mockReturnValue(0);

    const pushModule = await import("../src/push.js");
    const pushSpy = vi.spyOn(pushModule, "executePush").mockResolvedValue(true);

    const { startScheduler, stopScheduler, scheduledSyncActionResolver } = await import(
      "../src/scheduler.js"
    );
    vi.spyOn(scheduledSyncActionResolver, "determineSyncAction").mockResolvedValue({
      action: "push",
    });

    startScheduler(mockContext());

    await vi.advanceTimersByTimeAsync(1);
    expect(pushSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(pushSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(pushSpy).toHaveBeenCalledTimes(2);

    stopScheduler();
    pushSpy.mockRestore();
  });

  it("skips the tick when the branch migration fails", async () => {
    const vscode = await import("vscode");
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: (key: string) => {
        if (key === "schedule.enabled") return true;
        if (key === "schedule.interval") return 5;
        if (key === "schedule.intervalUnit") return "seconds";
        return undefined;
      },
      has: () => true,
      inspect: (key: string) =>
        key === "schedule.interval" ? { globalValue: 5 } : undefined,
      update: async () => {},
    } as ReturnType<typeof vscode.workspace.getConfiguration>);

    vi.spyOn(Math, "random").mockReturnValue(0);
    const pushModule = await import("../src/push.js");
    const pushSpy = vi.spyOn(pushModule, "executePush").mockResolvedValue(true);
    const migrationModule = await import("../src/migrate-host-branch.js");
    const migrateSpy = vi.mocked(migrationModule.migrateMainBranchIfNeeded);
    migrateSpy.mockResolvedValue({ status: "failed", message: "clone differs" });

    const { startScheduler, stopScheduler, scheduledSyncActionResolver } =
      await import("../src/scheduler.js");
    const resolveSpy = vi
      .spyOn(scheduledSyncActionResolver, "determineSyncAction")
      .mockResolvedValue({ action: "push" });

    startScheduler(mockContext());
    try {
      // A failed migration is fail-closed: neither the action resolver nor
      // the push may run while the host still resolves to the legacy branch.
      await vi.advanceTimersByTimeAsync(35_000);
      expect(migrateSpy).toHaveBeenCalledWith(expect.anything(), { interactive: false });
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(pushSpy).not.toHaveBeenCalled();
    } finally {
      stopScheduler();
      migrateSpy.mockResolvedValue({ status: "skipped" });
    }
  });

  it("stops timer on stopScheduler", async () => {
    const vscode = await import("vscode");
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: (key: string) => {
        if (key === "schedule.enabled") return true;
        if (key === "schedule.interval") return 5;
        if (key === "schedule.intervalUnit") return "seconds";
        return undefined;
      },
      has: () => true,
      inspect: (key: string) =>
        key === "schedule.interval" ? { globalValue: 5 } : undefined,
      update: async () => {},
    } as ReturnType<typeof vscode.workspace.getConfiguration>);

    vi.spyOn(Math, "random").mockReturnValue(0);
    const pushModule = await import("../src/push.js");
    const pushSpy = vi.spyOn(pushModule, "executePush").mockResolvedValue(true);
    const { startScheduler, stopScheduler, scheduledSyncActionResolver } =
      await import("../src/scheduler.js");
    vi.spyOn(scheduledSyncActionResolver, "determineSyncAction").mockResolvedValue({
      action: "push",
    });

    startScheduler(mockContext());
    try {
      // Prove the timer is live first: immediate tick + clamped 30s tick.
      await vi.advanceTimersByTimeAsync(1);
      expect(pushSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(pushSpy).toHaveBeenCalledTimes(2);

      stopScheduler();
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(pushSpy).toHaveBeenCalledTimes(2);
    } finally {
      stopScheduler();
    }
  });

  it("stops itself when the schedule is disabled after being enabled", async () => {
    const vscode = await import("vscode");
    let enabled = true;
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: (key: string) => {
        if (key === "schedule.enabled") return enabled;
        if (key === "schedule.interval") return 5;
        if (key === "schedule.intervalUnit") return "seconds";
        return undefined;
      },
      has: () => true,
      inspect: (key: string) =>
        key === "schedule.interval" ? { globalValue: 5 } : undefined,
      update: async () => {},
    } as ReturnType<typeof vscode.workspace.getConfiguration>);

    vi.spyOn(Math, "random").mockReturnValue(0);
    const pushModule = await import("../src/push.js");
    const pushSpy = vi.spyOn(pushModule, "executePush").mockResolvedValue(true);
    const { startScheduler, stopScheduler, scheduledSyncActionResolver } =
      await import("../src/scheduler.js");
    vi.spyOn(scheduledSyncActionResolver, "determineSyncAction").mockResolvedValue({
      action: "push",
    });

    startScheduler(mockContext());
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(pushSpy).toHaveBeenCalledTimes(1);

      // Flip the setting off: the next tick must stop the timer for good.
      enabled = false;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(pushSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(pushSpy).toHaveBeenCalledTimes(1);
    } finally {
      stopScheduler();
    }
  });
});

describe("determineSyncAction", () => {
  beforeEach(() => {
    manifestGate.mode = "valid";
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    manifestGate.mode = "valid";
  });

  function context(): import("vscode").ExtensionContext {
    return {
      globalStorageUri: { fsPath: "/tmp/test" },
      secrets: {
        get: async () => "fake-token",
        store: async () => {},
        delete: async () => {},
        onDidChange: () => ({ dispose: () => {} }),
      },
      subscriptions: [],
    } as unknown as import("vscode").ExtensionContext;
  }

  async function mockRepoConfig(repo = "acme/backup"): Promise<void> {
    const vscode = await import("vscode");
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: (key: string) => {
        if (key === "destination.repo") return repo;
        // Deliberately divergent from the clone identity in mockClone
        // (main/cursor-sync): determineSyncAction must use the CLONE
        // identity, and identical fixtures cannot catch it using settings.
        if (key === "destination.branch") return "settings-branch";
        if (key === "destination.path") return "settings-path";
        return undefined;
      },
      has: () => true,
      inspect: () => undefined,
      update: async () => {},
    } as ReturnType<typeof vscode.workspace.getConfiguration>);
  }

  async function mockClone(options: {
    relation: "equal" | "ahead" | "behind" | "diverged" | "empty";
    local?: Record<string, string>;
    clone?: Record<string, string>;
    stateLocal?: Record<string, string>;
    completedFileSync?: boolean;
    nested?: boolean;
    token?: string | null;
  }): Promise<void> {
    await mockRepoConfig();
    const diagnostics = await import("../src/diagnostics.js");
    vi.spyOn(diagnostics, "loadSyncState").mockResolvedValue({
      lastSyncTimestamp: new Date().toISOString(),
      lastSyncDirection: "push",
      destination: {
        type: "repo",
        owner: "acme",
        repo: "backup",
        branch: "main",
        basePath: "cursor-sync",
      },
      localChecksums: options.stateLocal ?? options.local ?? {},
      remoteChecksums: options.clone ?? {},
      completedFileSync: options.completedFileSync,
    });
    const auth = await import("../src/auth.js");
    vi.spyOn(auth, "requireToken").mockResolvedValue(
      options.token === null ? undefined : (options.token ?? "fake-token")
    );
    const clone = await import("../src/sync-clone.js");
    vi.spyOn(clone, "ensureSyncClone").mockResolvedValue({
      clonePath: "/tmp/clone",
      identity: {
        owner: "acme",
        repo: "backup",
        branch: "main",
        basePath: "cursor-sync",
      },
      empty: options.relation === "empty",
    });
    vi.spyOn(clone, "relationToOrigin").mockResolvedValue(options.relation);
    vi.spyOn(clone, "hasNestedSyncFiles").mockResolvedValue(options.nested === true);
    const copy = await import("../src/sync-copy.js");
    vi.spyOn(copy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
      checksums: options.local ?? {},
      failures: [],
    });
    vi.spyOn(copy, "hashCloneSyncFilesDetailed").mockResolvedValue({
      checksums: options.clone ?? {},
      unreadableKeys: [],
      missingEntryKeys: [],
      degraded: false,
    });
  }

  it("returns not_configured when no repository is set", async () => {
    const diagnostics = await import("../src/diagnostics.js");
    vi.spyOn(diagnostics, "loadSyncState").mockResolvedValue(undefined);
    const vscode = await import("vscode");
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: () => undefined,
      has: () => true,
      inspect: () => undefined,
      update: async () => {},
    } as ReturnType<typeof vscode.workspace.getConfiguration>);

    const { determineSyncAction } = await import("../src/scheduler.js");
    expect(await determineSyncAction(context())).toEqual({
      action: "error",
      reason: "not_configured",
    });
  });

  it("returns error when no token available", async () => {
    await mockClone({ relation: "equal", token: null });
    const { determineSyncAction } = await import("../src/scheduler.js");
    expect(await determineSyncAction(context())).toEqual({
      action: "error",
      reason: "no_token",
    });
  });

  it("returns none when clone equals origin and Cursor hashes match", async () => {
    const hashes = { "grokbuild-user/settings.json": "aaa111" };
    await mockClone({
      relation: "equal",
      local: hashes,
      clone: hashes,
      completedFileSync: true,
    });
    const { determineSyncAction } = await import("../src/scheduler.js");
    expect(await determineSyncAction(context())).toEqual({ action: "none" });
    // Branch must come from the clone identity ("main"), not the divergent
    // settings destination ("settings-branch" from mockRepoConfig).
    const cloneModule = await import("../src/sync-clone.js");
    const relationMock = cloneModule.relationToOrigin as unknown as {
      mock: { calls: unknown[][] };
    };
    expect(relationMock.mock.calls).toContainEqual(["/tmp/clone", "main"]);
  });

  it("accepts a clone manifest whose host is grokbuild", async () => {
    manifestGate.mode = "grokbuild";
    const hashes = { "grokbuild-user/settings.json": "aaa111" };
    await mockClone({
      relation: "equal",
      local: hashes,
      clone: hashes,
      completedFileSync: true,
    });
    const { determineSyncAction } = await import("../src/scheduler.js");
    expect(await determineSyncAction(context())).toEqual({ action: "none" });
  });

  it("returns pull when origin is ahead", async () => {
    await mockClone({ relation: "behind", completedFileSync: true });
    const { determineSyncAction } = await import("../src/scheduler.js");
    expect(await determineSyncAction(context())).toEqual({ action: "pull" });
  });

  it("returns push when clone is ahead of origin", async () => {
    await mockClone({ relation: "ahead", completedFileSync: true });
    const { determineSyncAction } = await import("../src/scheduler.js");
    expect(await determineSyncAction(context())).toEqual({ action: "push" });
  });

  it("returns error when clone and origin have diverged", async () => {
    await mockClone({ relation: "diverged", completedFileSync: true });
    const { determineSyncAction } = await import("../src/scheduler.js");
    expect(await determineSyncAction(context())).toEqual({
      action: "error",
      reason: "diverged",
    });
  });

  it("returns pull when never synced and nested clone files already exist", async () => {
    await mockClone({
      relation: "equal",
      local: { "grokbuild-user/settings.json": "local" },
      clone: { "grokbuild-user/settings.json": "remote" },
      completedFileSync: false,
      nested: true,
    });
    const { determineSyncAction } = await import("../src/scheduler.js");
    expect(await determineSyncAction(context())).toEqual({ action: "pull" });
  });

  it("returns push when never synced and the clone has no nested files", async () => {
    await mockClone({
      relation: "equal",
      local: { "grokbuild-user/settings.json": "local" },
      clone: {},
      completedFileSync: false,
      nested: false,
    });
    const { determineSyncAction } = await import("../src/scheduler.js");
    expect(await determineSyncAction(context())).toEqual({ action: "push" });
  });

  it("returns error when the clone manifest is unparsable", async () => {
    await mockClone({ relation: "equal", completedFileSync: true });
    manifestGate.mode = "malformed";
    const { determineSyncAction } = await import("../src/scheduler.js");
    const result = await determineSyncAction(context());
    expect(result.action).toBe("error");
    expect(result.action === "error" ? result.reason : "").toContain("unparsable");
  });

  it("returns error when the clone manifest belongs to another host", async () => {
    await mockClone({ relation: "equal", completedFileSync: true });
    manifestGate.mode = "wronghost";
    const { determineSyncAction } = await import("../src/scheduler.js");
    const result = await determineSyncAction(context());
    expect(result.action).toBe("error");
    expect(result.action === "error" ? result.reason : "").toContain("devin");
  });

  it("returns error when the clone manifest is non-object JSON", async () => {
    await mockClone({ relation: "equal", completedFileSync: true });
    manifestGate.mode = "nonobject";
    const { determineSyncAction } = await import("../src/scheduler.js");
    const result = await determineSyncAction(context());
    expect(result.action).toBe("error");
    expect(result.action === "error" ? result.reason : "").toContain("malformed");
  });

  it("proceeds when the clone manifest is missing (ENOENT treated as fresh clone)", async () => {
    await mockClone({
      relation: "equal",
      local: { "grokbuild-user/settings.json": "local" },
      clone: {},
      completedFileSync: false,
      nested: false,
    });
    manifestGate.mode = "enoent";
    const { determineSyncAction } = await import("../src/scheduler.js");
    expect(await determineSyncAction(context())).toEqual({ action: "push" });
  });

});
