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
  GROK_RICH_FILES,
  isolateGitEnv,
  listRemoteFiles,
  mockExtensionContext,
  restoreGitEnv,
  restoreHomeEnv,
  seedGrokBuildStubAndRichRepo,
  snapshotHomeEnv,
  useTempHome,
  writeAttestedManifest,
  writeGrokBuildLocalBackup,
  writeText,
  type IsolatedGitEnv,
} from "./legacy-leftover-fixture.js";

describe("push from a stub clone with a rich leftover backup", () => {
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

  async function preparePushFixture(prefix: string): Promise<{
    runGit: typeof import("../src/git-cli.js").runGit;
    bare: string;
    home: string;
    storage: string;
  }> {
    const { runGit } = await import("../src/git-cli.js");
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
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
    const { bare } = await seedGrokBuildStubAndRichRepo(runGit, tmp);
    originUrlRef.url = fileUrl(bare);
    return { runGit, bare, home, storage };
  }

  it.skipIf(!gitAvailable())(
    "keeps leftover skills on the remote when local files are still present",
    async () => {
      const { runGit, bare, home, storage } = await preparePushFixture(
        "ide-sync-push-rich-"
      );
      await writeGrokBuildLocalBackup(home);

      const { executePush } = await import("../src/push.js");
      const ok = await executePush(mockExtensionContext(storage));
      expect(ok, lastFailure.title || "push failed").toBe(true);

      const remote = await listRemoteFiles(runGit, bare, "grok-build");
      expect(remote.some((file) => file.endsWith("skills/keep/SKILL.md"))).toBe(
        true
      );
      expect(remote.some((file) => file.endsWith("hooks.json"))).toBe(true);
      expect(remote.some((file) => file.endsWith("mcp.json"))).toBe(true);
      expect(remote.some((file) => file.endsWith("keybindings.json"))).toBe(true);
    },
    60_000
  );

  it.skipIf(!gitAvailable())(
    "allows Push after restore when only a superseded private vsix is missing locally",
    async () => {
      const { runGit, bare, home, storage } = await preparePushFixture(
        "ide-sync-push-vsix-"
      );
      const seed = path.join(tmp, "seed");
      const oldVsix = "cursor-user/vsix/fabervi.cursor-sync-3.2.1.vsix";
      await writeText(
        path.join(seed, "sync-data", ...oldVsix.split("/")),
        "old-package"
      );
      await writeAttestedManifest(path.join(seed, "sync-data"), "cursor", {
        ...GROK_RICH_FILES,
        [oldVsix]: "old-package",
      });
      await runGit({ args: ["add", "-A"], cwd: seed });
      await runGit({
        args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "old-vsix"],
        cwd: seed,
      });
      await runGit({ args: ["push", "origin", "HEAD:grok-build"], cwd: seed });

      await writeGrokBuildLocalBackup(home);
      const { resolveSyncRoots } = await import("../src/paths.js");
      const user = resolveSyncRoots().cursorUser;
      await writeText(
        path.join(user, "vsix", "fabervi.cursor-sync-3.3.0.vsix"),
        "current-package"
      );

      const { executePush } = await import("../src/push.js");
      const ok = await executePush(mockExtensionContext(storage));
      expect(ok, lastFailure.title || "push failed").toBe(true);

      const remote = await listRemoteFiles(runGit, bare, "grok-build");
      expect(remote.some((file) => file.endsWith("skills/keep/SKILL.md"))).toBe(
        true
      );
      expect(
        remote.some((file) => file.endsWith("fabervi.cursor-sync-3.3.0.vsix"))
      ).toBe(true);
    },
    60_000
  );

  it.skipIf(!gitAvailable())(
    "does not delete the rich leftover from the remote when the machine only has the stub files",
    async () => {
      const { runGit, bare, home, storage } = await preparePushFixture(
        "ide-sync-push-stub-"
      );
      const { resolveSyncRoots } = await import("../src/paths.js");
      const { cursorUser: user, dotCursor: dot } = resolveSyncRoots();
      await writeText(path.join(user, "settings.json"), '{"live":true}');
      await writeText(path.join(user, "extensions.json"), "[]");
      await fs.mkdir(dot, { recursive: true });

      const { executePush } = await import("../src/push.js");
      const ok = await executePush(mockExtensionContext(storage));
      const remote = await listRemoteFiles(runGit, bare, "grok-build");
      const skillStillRemote = remote.some((file) =>
        file.endsWith("skills/keep/SKILL.md")
      );
      expect(
        skillStillRemote,
        ok
          ? "push published a stub and dropped the leftover skill backup"
          : lastFailure.title || "push failed and leftover skill is gone"
      ).toBe(true);
      expect(ok).toBe(false);
    },
    60_000
  );
});
