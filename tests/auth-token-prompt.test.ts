import { afterEach, describe, expect, it, vi } from "vitest";

const validateAccess = vi.hoisted(() => vi.fn());

vi.mock("vscode", () => import("./__mocks__/vscode.js"));
vi.mock("../src/retry.js", () => ({
  withRetry: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));
vi.mock("../src/github-repo.js", () => ({
  GitHubRepoClient: class {
    validateAccess(): Promise<unknown> {
      return validateAccess();
    }
  },
}));

import * as vscode from "vscode";
import { __setMockGlobalConfig, __clearMockGlobalConfigKeys } from "./__mocks__/vscode.js";
import { validateStoredToken } from "../src/auth.js";

const rejected = {
  ok: false as const,
  error: {
    category: "AUTH_FAILED" as const,
    message: "Authentication failed (401)",
    statusCode: 401,
  },
};

function makeContext(initial: string | undefined) {
  const cell = { value: initial };
  const store = vi.fn(async (_key: string, value: string) => {
    cell.value = value;
  });
  const deleteSecret = vi.fn(async () => {
    cell.value = undefined;
  });
  const ctx = {
    secrets: {
      get: async () => cell.value,
      store,
      delete: deleteSecret,
    },
    globalStorageUri: { fsPath: "/tmp/cursor-sync-auth" },
  } as unknown as vscode.ExtensionContext;
  return { context: ctx, store, deleteSecret, cell };
}

describe("validateStoredToken", () => {
  afterEach(() => {
    validateAccess.mockReset();
    __clearMockGlobalConfigKeys("destination.repo");
    vi.restoreAllMocks();
  });

  it("offers reconfigure and does not ask again when the new token entry is cancelled", async () => {
    __setMockGlobalConfig({ "destination.repo": "owner/repo" });
    validateAccess.mockResolvedValue(rejected);
    const showError = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(
      "Reconfigure token" as unknown as undefined
    );
    const showInput = vi.spyOn(vscode.window, "showInputBox").mockResolvedValue(undefined);

    const harness = makeContext("stored-token");
    const ok = await validateStoredToken(harness.context);

    expect(ok).toBe(false);
    // Cancelled entry: the stored credential is untouched (no store, no delete).
    expect(harness.store).not.toHaveBeenCalled();
    expect(harness.deleteSecret).not.toHaveBeenCalled();
    expect(harness.cell.value).toBe("stored-token");
    expect(showError).toHaveBeenCalledTimes(1);
    expect(showError).toHaveBeenCalledWith(
      "Stored GitHub token cannot access the configured repository. Reconfigure it (repo scope required).",
      "Reconfigure token"
    );
    expect(showInput).toHaveBeenCalledTimes(1);
    // Cancelled entry: no revalidation of the old token (it is neither
    // rejected-and-deleted nor re-asked within this flow).
    expect(validateAccess).toHaveBeenCalledTimes(1);
  });

  it("marks the account unconfigured when reconfigure is dismissed", async () => {
    __setMockGlobalConfig({ "destination.repo": "owner/repo" });
    validateAccess.mockResolvedValue(rejected);
    vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined);
    const executed: string[] = [];
    vi.spyOn(vscode.commands, "executeCommand").mockImplementation(async (command: string) => {
      executed.push(command);
      return undefined;
    });

    const ok = await validateStoredToken(makeContext("stored-token").context);

    expect(ok).toBe(false);
    expect(executed).toContain("setContext");
    expect(validateAccess).toHaveBeenCalledTimes(1);
  });

  it("keeps the token and stays silent on a rate-limited 403", async () => {
    __setMockGlobalConfig({ "destination.repo": "owner/repo" });
    validateAccess.mockResolvedValue({
      ok: false,
      error: {
        category: "RATE_LIMITED" as const,
        message: "GitHub API rate limit exceeded",
        statusCode: 403,
      },
    });
    const showError = vi.spyOn(vscode.window, "showErrorMessage");
    const harness = makeContext("stored-token");

    const ok = await validateStoredToken(harness.context);

    expect(ok).toBe(true);
    expect(showError).not.toHaveBeenCalled();
    expect(harness.deleteSecret).not.toHaveBeenCalled();
    expect(harness.cell.value).toBe("stored-token");
  });

  it("keeps the token on a forbidden 403 without deleting it", async () => {
    __setMockGlobalConfig({ "destination.repo": "owner/repo" });
    validateAccess.mockResolvedValue({
      ok: false,
      error: {
        category: "FORBIDDEN" as const,
        message: "Resource not accessible by integration",
        statusCode: 403,
      },
    });
    const showError = vi.spyOn(vscode.window, "showErrorMessage");
    const harness = makeContext("stored-token");

    const ok = await validateStoredToken(harness.context);

    expect(ok).toBe(true);
    expect(showError).not.toHaveBeenCalled();
    expect(harness.deleteSecret).not.toHaveBeenCalled();
    expect(harness.cell.value).toBe("stored-token");
  });

  it.each([
    ["404", { category: "UNKNOWN" as const, message: "Not Found", statusCode: 404 }],
    ["500", { category: "NETWORK_ERROR" as const, message: "Server error (500)", statusCode: 500 }],
  ])("continues when GitHub returns %s instead of an auth rejection", async (_label, error) => {
    __setMockGlobalConfig({ "destination.repo": "owner/repo" });
    validateAccess.mockResolvedValue({ ok: false, error });
    const showError = vi.spyOn(vscode.window, "showErrorMessage");
    const executed: string[] = [];
    vi.spyOn(vscode.commands, "executeCommand").mockImplementation(async (command: string) => {
      executed.push(command);
      return undefined;
    });

    const ok = await validateStoredToken(makeContext("stored-token").context);

    expect(ok).toBe(true);
    expect(showError).not.toHaveBeenCalled();
    expect(executed).not.toContain("setContext");
  });
});
