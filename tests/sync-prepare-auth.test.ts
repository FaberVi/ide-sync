import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const authMocks = vi.hoisted(() => ({
  getToken: vi.fn(),
  validateStoredToken: vi.fn(),
  validateStoredTokenDetailed: vi.fn(),
  requireToken: vi.fn(),
}));
vi.mock("../src/auth.js", () => ({
  getToken: authMocks.getToken,
  validateStoredToken: authMocks.validateStoredToken,
  validateStoredTokenDetailed: authMocks.validateStoredTokenDetailed,
  requireToken: authMocks.requireToken,
  configureGithub: vi.fn(),
  refreshConfiguredContext: vi.fn(),
}));

const historyMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const appendLineMock = vi.hoisted(() => vi.fn());
vi.mock("../src/diagnostics.js", () => ({
  getLogger: () => ({ appendLine: appendLineMock }),
  addSyncHistoryEntry: historyMock,
  loadSyncState: vi.fn().mockResolvedValue(undefined),
  saveSyncState: vi.fn().mockResolvedValue(undefined),
}));

const showFailureMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../src/sync-debug.js", () => ({
  showSyncFailureWithDebug: showFailureMock,
  buildSyncDebugFailure: vi.fn(() => ({})),
}));

const loginMock = vi.hoisted(() => vi.fn());
const clientCtorArgs = vi.hoisted(() => [] as Array<[string, string, string]>);
vi.mock("../src/github-repo.js", () => ({
  GitHubRepoClient: class {
    constructor(pat: string, owner: string, repo: string) {
      clientCtorArgs.push([pat, owner, repo]);
    }
    async getAuthenticatedLogin() {
      return loginMock();
    }
    async validateAccess() {
      return { ok: true, data: true };
    }
  },
  githubCommitIdentity: () => ({ name: "Test", email: "t@example.com" }),
  collectRepoFullNames: vi.fn(),
  placeholderTreeBody: vi.fn(),
}));

const ensureRepoMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ ok: true, data: {} })
);
vi.mock("../src/remote/ensure-repo.js", () => ({
  ensureRepoExistsInteractive: ensureRepoMock,
}));

const ensureSyncCloneMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    clonePath: "/tmp/clone",
    empty: false,
    identity: {
      owner: "acme",
      repo: "backup",
      branch: "main",
      basePath: "cursor-sync",
    },
  })
);
const replayMock = vi.hoisted(() => vi.fn().mockResolvedValue("proceeded"));
const removeSyncCloneMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const clearStagedAbortMarkerMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined)
);
const clearPendingCloneResetMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined)
);
vi.mock("../src/sync-clone.js", () => ({
  ensureSyncClone: ensureSyncCloneMock,
  relationToOrigin: vi.fn().mockResolvedValue("equal"),
  replayStagedAbortMarkerIfNeeded: replayMock,
  removeSyncClone: removeSyncCloneMock,
  clearStagedAbortMarker: clearStagedAbortMarkerMock,
  clearPendingCloneReset: clearPendingCloneResetMock,
  divergedMessage: () => "diverged",
  originAheadMessage: () => "behind",
}));

vi.mock("../src/remote/destination.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/remote/destination.js")>();
  return {
    ...actual,
    readDestinationSettings: vi.fn(() => ({
      type: "repo" as const,
      repo: "acme/backup",
      branch: "main",
      path: "cursor-sync",
    })),
  };
});

import { prepareRepoSync } from "../src/sync-prepare.js";
import * as destination from "../src/remote/destination.js";

const progress = { report: vi.fn() };

function fakeContext(): import("vscode").ExtensionContext {
  return {} as unknown as import("vscode").ExtensionContext;
}

describe("prepareRepoSync quietAuthFailure", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // mockReset (not just clear) so leftover Once-queues cannot leak
    // order-dependent values into the next test.
    authMocks.getToken.mockReset();
    authMocks.validateStoredToken.mockReset();
    authMocks.validateStoredTokenDetailed.mockReset();
    authMocks.requireToken.mockReset();
    loginMock.mockReset();
    clientCtorArgs.length = 0;
    vi.mocked(destination.readDestinationSettings).mockReset();
    vi.mocked(destination.readDestinationSettings).mockReturnValue({
      type: "repo",
      repo: "acme/backup",
      branch: "main",
      path: "cursor-sync",
    });
    ensureRepoMock.mockResolvedValue({ ok: true, data: {} });
    ensureSyncCloneMock.mockResolvedValue({
      clonePath: "/tmp/clone",
      empty: false,
      identity: {
        owner: "acme",
        repo: "backup",
        branch: "main",
        basePath: "cursor-sync",
      },
    });
    authMocks.getToken.mockResolvedValue("tok");
    authMocks.validateStoredToken.mockResolvedValue(true);
    authMocks.validateStoredTokenDetailed.mockResolvedValue({
      outcome: "valid",
      token: "tok",
    });
    authMocks.requireToken.mockResolvedValue("tok");
    loginMock.mockResolvedValue({ ok: true, data: "acme" });
    historyMock.mockResolvedValue(undefined);
    vi.mocked(destination.readDestinationSettings).mockReturnValue({
      type: "repo",
      repo: "acme/backup",
      branch: "main",
      path: "cursor-sync",
    });
  });

  it("validates once with prompt:false and never prompts for a token", async () => {
    const prepared = await prepareRepoSync(fakeContext(), "push", "syncNow", progress, {
      quietAuthFailure: true,
    });
    expect(prepared).toBeDefined();
    expect(authMocks.validateStoredTokenDetailed).toHaveBeenCalledTimes(1);
    expect(authMocks.validateStoredTokenDetailed).toHaveBeenCalledWith(expect.anything(), {
      prompt: false,
      cleanupOnReject: false,
    });
    expect(authMocks.requireToken).not.toHaveBeenCalled();
    expect(ensureRepoMock).not.toHaveBeenCalled();
    expect(showFailureMock).not.toHaveBeenCalled();
    expect(historyMock).not.toHaveBeenCalled();
  });

  it("fails quietly on destination parse failure without toast or history", async () => {
    vi.mocked(destination.readDestinationSettings).mockReturnValueOnce({
      type: "repo",
      repo: "",
      branch: "main",
      path: "cursor-sync",
    });
    const prepared = await prepareRepoSync(fakeContext(), "push", "syncNow", progress, {
      quietAuthFailure: true,
    });
    expect(prepared).toBeUndefined();
    expect(showFailureMock).not.toHaveBeenCalled();
    expect(historyMock).not.toHaveBeenCalled();
  });

  it("fails quietly when no token is stored, without prompting", async () => {
    authMocks.getToken.mockResolvedValue(undefined);
    const prepared = await prepareRepoSync(fakeContext(), "push", "syncNow", progress, {
      quietAuthFailure: true,
    });
    expect(prepared).toBeUndefined();
    expect(authMocks.validateStoredToken).not.toHaveBeenCalled();
    expect(authMocks.requireToken).not.toHaveBeenCalled();
    expect(showFailureMock).not.toHaveBeenCalled();
    expect(historyMock).not.toHaveBeenCalled();
  });

  it("fails quietly on a rejected stored token with a single prompt:false validation", async () => {
    authMocks.validateStoredTokenDetailed.mockResolvedValue({ outcome: "rejected" });
    const prepared = await prepareRepoSync(fakeContext(), "push", "syncNow", progress, {
      quietAuthFailure: true,
    });
    expect(prepared).toBeUndefined();
    expect(authMocks.validateStoredTokenDetailed).toHaveBeenCalledTimes(1);
    expect(authMocks.validateStoredTokenDetailed).toHaveBeenCalledWith(expect.anything(), {
      prompt: false,
      cleanupOnReject: false,
    });
    expect(authMocks.requireToken).not.toHaveBeenCalled();
    expect(showFailureMock).not.toHaveBeenCalled();
    expect(historyMock).not.toHaveBeenCalled();
  });

  it("records the rejection once in the interactive (non-quiet) path and never reuses the token", async () => {
    authMocks.validateStoredTokenDetailed.mockResolvedValue({ outcome: "rejected" });
    const prepared = await prepareRepoSync(fakeContext(), "pull", "manual", progress);
    expect(prepared).toBeUndefined();
    expect(authMocks.validateStoredTokenDetailed).toHaveBeenCalledTimes(1);
    expect(authMocks.validateStoredTokenDetailed).toHaveBeenCalledWith(expect.anything());
    expect(authMocks.requireToken).not.toHaveBeenCalled();
    expect(showFailureMock).not.toHaveBeenCalled();
    expect(historyMock).toHaveBeenCalledTimes(1);
    expect(historyMock.mock.calls[0]?.[1]).toMatchObject({
      success: false,
      error: expect.stringContaining("rejected"),
    });
  });

  it("treats a cancelled interactive validation as an abort, not an AUTH_FAILED rejection", async () => {
    authMocks.validateStoredTokenDetailed.mockResolvedValue({ outcome: "cancelled" });
    const prepared = await prepareRepoSync(fakeContext(), "pull", "manual", progress);
    expect(prepared).toBeUndefined();
    expect(historyMock).not.toHaveBeenCalled();
    expect(showFailureMock).not.toHaveBeenCalled();
  });

  it("fails quietly when the token disappears after quiet validation", async () => {
    authMocks.getToken
      .mockResolvedValueOnce("tok")
      .mockResolvedValueOnce(undefined);
    const prepared = await prepareRepoSync(fakeContext(), "push", "syncNow", progress, {
      quietAuthFailure: true,
    });
    expect(prepared).toBeUndefined();
    expect(authMocks.requireToken).not.toHaveBeenCalled();
    expect(showFailureMock).not.toHaveBeenCalled();
    expect(historyMock).not.toHaveBeenCalled();
  });

  it("revalidates a token rotated during quiet validation and uses the rotated token", async () => {
    authMocks.getToken
      .mockResolvedValueOnce("tok")
      .mockResolvedValueOnce("rotated")
      .mockResolvedValue("rotated");
    authMocks.validateStoredTokenDetailed
      .mockResolvedValueOnce({ outcome: "valid", token: "tok" })
      .mockResolvedValueOnce({ outcome: "valid", token: "rotated" });
    const prepared = await prepareRepoSync(fakeContext(), "push", "syncNow", progress, {
      quietAuthFailure: true,
    });
    expect(prepared?.token).toBe("rotated");
    expect(authMocks.validateStoredTokenDetailed).toHaveBeenCalledTimes(2);
    expect(authMocks.validateStoredTokenDetailed).toHaveBeenCalledWith(expect.anything(), {
      prompt: false,
      cleanupOnReject: false,
    });
    expect(ensureSyncCloneMock).toHaveBeenCalledWith(expect.anything(), "rotated", {
      createMissingBranch: true,
    });
    expect(showFailureMock).not.toHaveBeenCalled();
    expect(historyMock).not.toHaveBeenCalled();
  });

  it("fails quietly when the rotated token fails revalidation", async () => {
    authMocks.getToken
      .mockResolvedValueOnce("tok")
      .mockResolvedValueOnce("rotated")
      .mockResolvedValue("rotated");
    authMocks.validateStoredTokenDetailed
      .mockResolvedValueOnce({ outcome: "valid", token: "tok" })
      .mockResolvedValueOnce({ outcome: "rejected" });
    const prepared = await prepareRepoSync(fakeContext(), "push", "syncNow", progress, {
      quietAuthFailure: true,
    });
    expect(prepared).toBeUndefined();
    expect(authMocks.validateStoredTokenDetailed).toHaveBeenCalledTimes(2);
    expect(ensureSyncCloneMock).not.toHaveBeenCalled();
    expect(showFailureMock).not.toHaveBeenCalled();
    expect(historyMock).not.toHaveBeenCalled();
  });

  it("gives up quietly when the token keeps rotating through every quiet attempt", async () => {
    authMocks.getToken
      .mockResolvedValueOnce("tok")
      .mockResolvedValueOnce("r1")
      .mockResolvedValueOnce("r2")
      .mockResolvedValueOnce("r3")
      .mockResolvedValue("r3");
    authMocks.validateStoredTokenDetailed.mockResolvedValue({
      outcome: "valid",
      token: "fresh",
    });
    const prepared = await prepareRepoSync(fakeContext(), "push", "syncNow", progress, {
      quietAuthFailure: true,
    });
    expect(prepared).toBeUndefined();
    expect(authMocks.validateStoredTokenDetailed).toHaveBeenCalledTimes(4);
    expect(ensureSyncCloneMock).not.toHaveBeenCalled();
    expect(showFailureMock).not.toHaveBeenCalled();
    expect(historyMock).not.toHaveBeenCalled();
  });

  it("forwards the validated token to the clone and parsed owner/repo to the GitHub client", async () => {
    vi.mocked(destination.readDestinationSettings).mockReturnValue({
      type: "repo",
      repo: "AcMe/BackUp",
      branch: "main",
      path: "cursor-sync",
    });
    const prepared = await prepareRepoSync(fakeContext(), "push", "syncNow", progress, {
      quietAuthFailure: true,
    });
    expect(prepared?.token).toBe("tok");
    expect(ensureSyncCloneMock).toHaveBeenCalledWith(expect.anything(), "tok", {
      createMissingBranch: true,
    });
    expect(clientCtorArgs).toContainEqual(["tok", "AcMe", "BackUp"]);
  });

  it("freshClone removes the local clone only after auth and before recloning", async () => {
    authMocks.validateStoredTokenDetailed.mockResolvedValue({
      outcome: "valid",
      token: "fresh-detailed",
    });
    loginMock.mockResolvedValue({ ok: true, data: "acme" });
    const prepared = await prepareRepoSync(
      fakeContext(),
      "pull",
      "manual",
      progress,
      { freshClone: true }
    );
    expect(prepared?.token).toBe("fresh-detailed");
    expect(replayMock).not.toHaveBeenCalled();
    expect(clearStagedAbortMarkerMock).toHaveBeenCalledTimes(1);
    expect(removeSyncCloneMock).toHaveBeenCalledTimes(1);
    expect(ensureSyncCloneMock).toHaveBeenCalledTimes(1);
    expect(removeSyncCloneMock.mock.invocationCallOrder[0]).toBeLessThan(
      ensureSyncCloneMock.mock.invocationCallOrder[0]!
    );
  });

  it("does not remove the local clone when freshClone auth is rejected", async () => {
    authMocks.validateStoredTokenDetailed.mockResolvedValue({ outcome: "rejected" });
    const prepared = await prepareRepoSync(
      fakeContext(),
      "pull",
      "manual",
      progress,
      { freshClone: true }
    );
    expect(prepared).toBeUndefined();
    expect(removeSyncCloneMock).not.toHaveBeenCalled();
    expect(ensureSyncCloneMock).not.toHaveBeenCalled();
  });

  it("interactive valid path uses the detailed-validated token without a second requireToken", async () => {
    authMocks.validateStoredTokenDetailed.mockResolvedValue({
      outcome: "valid",
      token: "fresh-detailed",
    });
    authMocks.requireToken.mockResolvedValue("fresh-required");
    const prepared = await prepareRepoSync(fakeContext(), "pull", "manual", progress);
    expect(prepared?.token).toBe("fresh-detailed");
    expect(authMocks.requireToken).not.toHaveBeenCalled();
    expect(ensureSyncCloneMock).toHaveBeenCalledWith(expect.anything(), "fresh-detailed", {
      createMissingBranch: false,
    });
  });

  it("surfaces failAuth with toast and history when no token can be required interactively", async () => {
    authMocks.getToken.mockResolvedValue(undefined);
    authMocks.requireToken.mockResolvedValue(undefined);
    const prepared = await prepareRepoSync(fakeContext(), "pull", "manual", progress);
    expect(prepared).toBeUndefined();
    expect(showFailureMock).toHaveBeenCalledTimes(1);
    expect(historyMock).toHaveBeenCalledTimes(1);
    expect(historyMock.mock.calls[0]?.[1]).toMatchObject({
      success: false,
      error: expect.stringContaining("not configured"),
    });
  });

  it("surfaces failSync with toast and history on a non-quiet login failure", async () => {
    loginMock.mockResolvedValue({
      ok: false,
      error: { message: "bad creds", category: "AUTH_FAILED" },
    });
    const prepared = await prepareRepoSync(fakeContext(), "pull", "manual", progress);
    expect(prepared).toBeUndefined();
    expect(showFailureMock).toHaveBeenCalledTimes(1);
    expect(historyMock).toHaveBeenCalledTimes(1);
  });

  it("skips the interactive repo ensure for quiet manual triggers but runs it otherwise", async () => {
    loginMock.mockResolvedValue({
      ok: false,
      error: { message: "bad creds", category: "AUTH_FAILED" },
    });
    const quietManual = await prepareRepoSync(fakeContext(), "push", "manual", progress, {
      quietAuthFailure: true,
    });
    expect(quietManual).toBeUndefined();
    expect(ensureRepoMock).not.toHaveBeenCalled();
    expect(showFailureMock).not.toHaveBeenCalled();

    loginMock.mockResolvedValue({ ok: true, data: "acme" });
    const manual = await prepareRepoSync(fakeContext(), "push", "manual", progress);
    expect(manual).toBeDefined();
    expect(ensureRepoMock).toHaveBeenCalledTimes(1);
  });

  it("fails quietly on login failure without toast or history", async () => {
    loginMock.mockResolvedValue({
      ok: false,
      error: { message: "bad creds", category: "AUTH_FAILED" },
    });
    const prepared = await prepareRepoSync(fakeContext(), "push", "syncNow", progress, {
      quietAuthFailure: true,
    });
    expect(prepared).toBeUndefined();
    expect(showFailureMock).not.toHaveBeenCalled();
    expect(historyMock).not.toHaveBeenCalled();
    expect(authMocks.requireToken).not.toHaveBeenCalled();
  });
});
