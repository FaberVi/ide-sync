import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const originUrlRef = vi.hoisted(() => ({ url: "" }));
const lastFailure = vi.hoisted(() => ({ title: "" }));

vi.mock("../src/git-cli.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/git-cli.js")>();
  return {
    ...actual,
    githubHttpsUrl: () => originUrlRef.url,
  };
});

vi.mock("../src/unsynced-bulk.js", () => ({
  confirmUnsyncedBulkProceed: vi.fn().mockResolvedValue(true),
}));

vi.mock("../src/sync-confirm-panel.js", () => ({
  openSyncConfirmPanel: vi.fn().mockResolvedValue(true),
}));

vi.mock("../src/sidebar/index.js", () => ({
  refreshSidebar: vi.fn(),
}));

vi.mock("../src/remote/github-api.js", () => ({
  githubRequest: vi.fn(async (_method: string, endpoint: string) => {
    if (endpoint === "/user") {
      return { ok: true, data: { login: "tester" } };
    }
    if (endpoint.includes("/git/ref/heads/")) {
      const branch = decodeURIComponent(endpoint.split("/git/ref/heads/")[1] ?? "");
      if (branch === "main") {
        return {
          ok: false,
          error: { statusCode: 404, category: "NOT_FOUND", message: "missing" },
        };
      }
      return {
        ok: true,
        data: { object: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } },
      };
    }
    if (endpoint.startsWith("/repos/")) {
      return {
        ok: true,
        data: {
          full_name: "FaberVi/ide-sync-data",
          html_url: "https://github.com/FaberVi/ide-sync-data",
          default_branch: "grok-build",
        },
      };
    }
    return { ok: true, data: {} };
  }),
}));

vi.mock("../src/sync-debug.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sync-debug.js")>();
  return {
    ...actual,
    showSyncFailureWithDebug: vi.fn(
      async (
        _context: unknown,
        _failure: unknown,
        options?: { title?: string }
      ) => {
        lastFailure.title = options?.title ?? "sync failed";
      }
    ),
  };
});

import {
  __setAppName,
  __setMockIdeConfig,
  env,
} from "./__mocks__/vscode.js";
import {
  fileUrl,
  gitAvailable,
  isolateGitEnv,
  mockExtensionContext,
  restoreGitEnv,
  restoreHomeEnv,
  seedGrokBuildStubAndRichRepo,
  snapshotHomeEnv,
  useTempHome,
  writeGrokBuildLocalBackup,
  type IsolatedGitEnv,
} from "./legacy-leftover-fixture.js";

describe("reset to remote with stub host folder and rich leftover", () => {
  const previousAppName = env.appName;
  const previousHome = snapshotHomeEnv();
  let gitEnv: IsolatedGitEnv | undefined;
  let tmp = "";

  beforeAll(async () => {
    gitEnv = await isolateGitEnv();
  });

  afterAll(async () => {
    await restoreGitEnv(gitEnv);
  });

  afterEach(async () => {
    const { endSyncAbort, getSyncAbortSignal } = await import("../src/sync-abort.js");
    while (getSyncAbortSignal()) {
      endSyncAbort();
    }
    const { __resetSyncLockForTests } = await import("../src/sync-lock.js");
    __resetSyncLockForTests();
    __setAppName(previousAppName);
    __setMockIdeConfig({});
    restoreHomeEnv(previousHome);
    originUrlRef.url = "";
    lastFailure.title = "";
    vi.restoreAllMocks();
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it.skipIf(!gitAvailable())(
    "keeps local skills, hooks, MCP, keybindings, and agents after reset",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-reset-e2e-"));
      const home = path.join(tmp, "home");
      const storage = path.join(tmp, "storage");
      await fs.mkdir(storage, { recursive: true });
      useTempHome(home);
      __setAppName("Cursor");
      __setMockIdeConfig({
        "destination.repo": "FaberVi/ide-sync-data",
        "destination.branch": "grok-build",
        "destination.path": "ide-sync",
      });
      const local = await writeGrokBuildLocalBackup(home);
      const { bare } = await seedGrokBuildStubAndRichRepo(runGit, tmp);
      originUrlRef.url = fileUrl(bare);

      const { executeResetToRemote } = await import("../src/pull.js");
      const ok = await executeResetToRemote(mockExtensionContext(storage));
      expect(ok, lastFailure.title || "reset to remote failed").toBe(true);

      expect(await fs.readFile(local.skill, "utf8")).toBe("keep-me");
      expect(await fs.readFile(local.hooks, "utf8")).toBe('{"hooks":true}');
      expect(await fs.readFile(local.mcp, "utf8")).toBe('{"mcp":true}');
      expect(await fs.readFile(local.keybindings, "utf8")).toBe("[]");
      expect(await fs.readFile(local.agent, "utf8")).toBe("# reviewer");
      expect(await fs.readFile(local.settings, "utf8")).toBe('{"from":"backup"}');
      expect(
        await fs.readFile(
          path.join(home, "AppData", "Roaming", "Cursor", "User", "extensions.json"),
          "utf8"
        )
      ).toBe('[{"id":"from.backup","version":"1.0.0","source":"gallery"}]');
    },
    60_000
  );

  it.skipIf(!gitAvailable())(
    "does not report three tracked files as synced after that reset",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-reset-count-"));
      const home = path.join(tmp, "home");
      const storage = path.join(tmp, "storage");
      await fs.mkdir(storage, { recursive: true });
      useTempHome(home);
      __setAppName("Cursor");
      __setMockIdeConfig({
        "destination.repo": "FaberVi/ide-sync-data",
        "destination.branch": "grok-build",
        "destination.path": "ide-sync",
      });
      await writeGrokBuildLocalBackup(home);
      const { bare } = await seedGrokBuildStubAndRichRepo(runGit, tmp);
      originUrlRef.url = fileUrl(bare);

      const context = mockExtensionContext(storage);
      const { executeResetToRemote } = await import("../src/pull.js");
      const ok = await executeResetToRemote(context);
      expect(ok, lastFailure.title || "reset to remote failed").toBe(true);

      const { buildSyncTabState } = await import("../src/sidebar/html.js");
      const state = await buildSyncTabState(context);
      expect(state.fileCount).toBeGreaterThan(3);
      expect(state.status).not.toBe("error");
    },
    60_000
  );
});
