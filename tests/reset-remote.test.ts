import { beforeEach, describe, expect, it, vi } from "vitest";

const github = vi.hoisted(() => ({
  getRepository: vi.fn(),
  deleteBranch: vi.fn(),
  getAuthenticatedLogin: vi.fn(),
  createEmptyBranch: vi.fn(),
}));
const getTokenMock = vi.hoisted(() => vi.fn(async () => "tok"));
const loadRepoIdentityMock = vi.hoisted(() => vi.fn());
const enumerateMock = vi.hoisted(() => vi.fn());
const prepareRepoSyncMock = vi.hoisted(() => vi.fn());
const executePushMock = vi.hoisted(() => vi.fn());
const computeShadowBlockedKeysMock = vi.hoisted(() => vi.fn(() => [] as string[]));
const order: string[] = [];

vi.mock("vscode", () => import("./__mocks__/vscode.js"));
vi.mock("../src/github-repo.js", () => ({
  GitHubRepoClient: class {
    getRepository = github.getRepository;
    deleteBranch = github.deleteBranch;
    getAuthenticatedLogin = github.getAuthenticatedLogin;
    createEmptyBranch = github.createEmptyBranch;
  },
}));
vi.mock("../src/auth.js", () => ({ getToken: getTokenMock }));
vi.mock("../src/sync-clone.js", () => ({
  loadRepoIdentity: loadRepoIdentityMock,
  getSyncClonePath: () => "/clone",
}));
vi.mock("../src/host-profile.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/host-profile.js")>();
  return { ...actual, enumerateActiveHostWithCompleteness: enumerateMock };
});
vi.mock("../src/paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/paths.js")>();
  return {
    ...actual,
    resolveSyncRoots: () => ({ agentStoreBlocked: false }),
  };
});
vi.mock("../src/sync-copy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sync-copy.js")>();
  return {
    ...actual,
    hashCloneSyncFilesDetailed: async () => ({
      checksums: {},
      unreadableKeys: [],
      missingEntryKeys: [],
      degraded: false,
    }),
  };
});
vi.mock("../src/status-preview.js", () => ({
  computeShadowBlockedKeys: computeShadowBlockedKeysMock,
}));
vi.mock("../src/sync-prepare.js", () => ({
  prepareRepoSync: prepareRepoSyncMock,
}));
vi.mock("../src/push.js", () => ({ executePush: executePushMock }));
vi.mock("../src/sync-lock-acquire.js", () => ({
  acquireSyncOperationLock: async () => ({}),
}));
vi.mock("../src/sync-lock.js", () => ({ leaveSyncLock: () => {} }));

import * as vscode from "vscode";
import {
  __errorMessageCalls,
  __infoMessageCalls,
  __inputBoxCalls,
  __resetMessageMocks,
  __setShowInputBoxResult,
  __warningMessageCalls,
} from "./__mocks__/vscode.js";
import { executeResetRemote } from "../src/reset-remote.js";

function context(): vscode.ExtensionContext {
  return {
    globalStorageUri: { fsPath: "/tmp/reset-remote" },
    globalState: { get: () => undefined },
    secrets: { get: async () => "tok" },
  } as unknown as vscode.ExtensionContext;
}

function apiError(message: string, statusCode?: number) {
  return { ok: false, error: { category: "UNKNOWN", message, statusCode } };
}

beforeEach(() => {
  order.length = 0;
  vi.clearAllMocks();
  __resetMessageMocks();
  loadRepoIdentityMock.mockResolvedValue({
    owner: "me",
    repo: "sync-repo",
    branch: "grok-build",
    basePath: "ide-sync",
  });
  getTokenMock.mockResolvedValue("tok");
  github.getRepository.mockResolvedValue({
    ok: true,
    data: { default_branch: "main" },
  });
  github.deleteBranch.mockImplementation(async () => {
    order.push("delete");
    return { ok: true, data: true };
  });
  github.getAuthenticatedLogin.mockResolvedValue({ ok: true, data: "me" });
  github.createEmptyBranch.mockImplementation(async () => {
    order.push("create");
    return { ok: true, data: "sha1" };
  });
  enumerateMock.mockResolvedValue({
    entries: [
      { relativeSyncKey: "ide-sync/grokbuild-user/settings.json" },
      { relativeSyncKey: "ide-sync/dot-grokbuild/skills/foo/SKILL.md" },
      { relativeSyncKey: "ide-sync/dot-grokbuild/skills/bar/SKILL.md" },
    ],
    incompleteDirs: [],
    absentPrefixes: [],
    shadowedSkillKeys: undefined,
  });
  computeShadowBlockedKeysMock.mockReturnValue([]);
  prepareRepoSyncMock.mockImplementation(async () => {
    order.push("prepare");
    return { token: "tok", clone: {}, relation: "empty" };
  });
  executePushMock.mockImplementation(async () => {
    order.push("push");
    return true;
  });
  __setShowInputBoxResult("grok-build");
});

describe("executeResetRemote", () => {
  it("deletes, recreates, reclones and pushes in order on typed confirmation", async () => {
    const ctx = context();
    const result = await executeResetRemote(ctx);
    expect(result).toBe(true);
    expect(order).toEqual(["delete", "create", "prepare", "push"]);
    expect(github.deleteBranch).toHaveBeenCalledWith("grok-build");
    expect(github.createEmptyBranch).toHaveBeenCalledWith("grok-build", "me");
    expect(prepareRepoSyncMock).toHaveBeenCalledWith(
      ctx,
      "push",
      "manual",
      expect.anything(),
      { freshClone: true }
    );
    expect(executePushMock).toHaveBeenCalledWith(ctx, {
      trigger: "manual",
      skipLock: true,
    });
    expect(__infoMessageCalls.join("\n")).toContain(
      "Remote branch grok-build rebuilt from this machine (3 file(s) uploaded)"
    );
  });

  it("proceeds when the remote branch is already gone (404)", async () => {
    github.deleteBranch.mockResolvedValue(apiError("Reference does not exist", 404));
    expect(await executeResetRemote(context())).toBe(true);
    expect(order).toEqual(["create", "prepare", "push"]);
    expect(github.createEmptyBranch).toHaveBeenCalledWith("grok-build", "me");
  });

  it("aborts without touching GitHub when the typed name does not match", async () => {
    __setShowInputBoxResult("devin");
    expect(await executeResetRemote(context())).toBe(false);
    expect(github.deleteBranch).not.toHaveBeenCalled();
    expect(executePushMock).not.toHaveBeenCalled();
  });

  it("aborts on cancelled confirmation", async () => {
    __setShowInputBoxResult(undefined);
    expect(await executeResetRemote(context())).toBe(false);
    expect(github.deleteBranch).not.toHaveBeenCalled();
    expect(executePushMock).not.toHaveBeenCalled();
  });

  it("refuses to reset the repository default branch", async () => {
    github.getRepository.mockResolvedValue({
      ok: true,
      data: { default_branch: "grok-build" },
    });
    expect(await executeResetRemote(context())).toBe(false);
    expect(__warningMessageCalls.join("\n")).toContain("default branch");
    expect(__inputBoxCalls).toHaveLength(0);
    expect(github.deleteBranch).not.toHaveBeenCalled();
  });

  it("aborts before confirmation on incomplete enumeration", async () => {
    enumerateMock.mockResolvedValue({
      entries: [],
      incompleteDirs: ["some/dir"],
      absentPrefixes: [],
      shadowedSkillKeys: undefined,
    });
    expect(await executeResetRemote(context())).toBe(false);
    expect(__warningMessageCalls.join("\n")).toContain("incomplete");
    expect(__inputBoxCalls).toHaveLength(0);
    expect(github.deleteBranch).not.toHaveBeenCalled();
  });

  it("aborts before touching the clone when branch deletion fails", async () => {
    github.deleteBranch.mockImplementation(async () => {
      order.push("delete");
      return apiError("Reference cannot be deleted", 422);
    });
    expect(await executeResetRemote(context())).toBe(false);
    expect(order).toEqual(["delete"]);
    expect(prepareRepoSyncMock).not.toHaveBeenCalled();
    expect(executePushMock).not.toHaveBeenCalled();
    expect(__errorMessageCalls.join("\n")).toContain(
      "Could not delete remote branch grok-build"
    );
  });

  it("surfaces the recreatable state when the Push fails after deletion", async () => {
    executePushMock.mockImplementation(async () => {
      order.push("push");
      return false;
    });
    expect(await executeResetRemote(context())).toBe(false);
    expect(order).toEqual(["delete", "create", "prepare", "push"]);
    expect(__errorMessageCalls.join("\n")).toContain(
      "Your local files are untouched: run Push Now"
    );
  });

  it("notes divergent shadow files as ignored in the confirmation prompt", async () => {
    computeShadowBlockedKeysMock.mockReturnValue(["k1", "k2"]);
    expect(await executeResetRemote(context())).toBe(true);
    const prompt = String(__inputBoxCalls[0]?.prompt ?? "");
    expect(prompt).toContain("2 divergent shadow skill file(s) will be ignored");
    expect(prompt).toContain("Type grok-build");
  });
});
