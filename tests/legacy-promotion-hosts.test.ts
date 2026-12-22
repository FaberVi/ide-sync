import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { __setAppName, env } from "./__mocks__/vscode.js";
import {
  fileUrl,
  gitAvailable,
  isolateGitEnv,
  restoreGitEnv,
  seedGrokBuildStubAndRichRepo,
  seedHostStubAndRichRepo,
  type IsolatedGitEnv,
} from "./legacy-leftover-fixture.js";

describe("legacy leftover promotion across hosts and hard reset", () => {
  const previousAppName = env.appName;
  let gitEnv: IsolatedGitEnv | undefined;
  let tmp = "";

  beforeAll(async () => {
    gitEnv = await isolateGitEnv();
  });

  afterAll(async () => {
    await restoreGitEnv(gitEnv);
  });

  afterEach(async () => {
    __setAppName(previousAppName);
    vi.restoreAllMocks();
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  const hostCases: Array<{
    appName: string;
    branch: string;
    hostFolder: string;
    host: string;
    stubFiles: Record<string, string>;
    richFiles: Record<string, string>;
    liveSettings: string;
    leftoverSkill: string;
  }> = [
    {
      appName: "Devin Desktop",
      branch: "devin",
      hostFolder: "devin-sync",
      host: "devin",
      stubFiles: { "devin-ide/settings.json": '{"live":true}' },
      richFiles: {
        "devin-ide/settings.json": '{"from":"backup"}',
        "devin-agent/skills/keep/SKILL.md": "keep-me",
        "devin-agent/hooks.v1.json": '{"hooks":true}',
      },
      liveSettings: path.join("ide-sync", "devin-ide", "settings.json"),
      leftoverSkill: path.join(
        "ide-sync",
        "devin-agent",
        "skills",
        "keep",
        "SKILL.md"
      ),
    },
    {
      appName: "Antigravity IDE",
      branch: "antigravity",
      hostFolder: "antigravity-sync",
      host: "antigravity",
      stubFiles: { "antigravity-user/settings.json": '{"live":true}' },
      richFiles: {
        "antigravity-user/settings.json": '{"from":"backup"}',
        "dot-gemini/skills/keep/SKILL.md": "keep-me",
        "dot-gemini/hooks.json": '{"hooks":true}',
      },
      liveSettings: path.join("ide-sync", "antigravity-user", "settings.json"),
      leftoverSkill: path.join(
        "ide-sync",
        "dot-gemini",
        "skills",
        "keep",
        "SKILL.md"
      ),
    },
  ];

  it.skipIf(!gitAvailable()).each(hostCases)(
    "merges a richer sync-data leftover into a stub $hostFolder folder",
    async ({
      appName,
      branch,
      hostFolder,
      host,
      stubFiles,
      richFiles,
      liveSettings,
      leftoverSkill,
    }) => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), `ide-sync-host-rich-${branch}-`));
      __setAppName(appName);
      const { bare } = await seedHostStubAndRichRepo(runGit, tmp, {
        branch,
        hostFolder,
        host,
        stubFiles: { ...stubFiles },
        richFiles: { ...richFiles },
      });
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      const { maybeDiscoverDestinationPath } = await import("../src/sync-clone.js");
      await maybeDiscoverDestinationPath(clone, {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch,
        basePath: "ide-sync",
      });
      expect(await fs.readFile(path.join(clone, liveSettings), "utf8")).toBe(
        '{"from":"backup"}'
      );
      expect(await fs.readFile(path.join(clone, leftoverSkill), "utf8")).toBe(
        "keep-me"
      );
    }
  );

  it.skipIf(!gitAvailable())(
    "re-merges a richer sync-data leftover after reset --hard restores legacy folders",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-reset-repromote-"));
      __setAppName("Cursor");
      const { bare } = await seedGrokBuildStubAndRichRepo(runGit, tmp);
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      const {
        maybeDiscoverDestinationPath,
        rediscoverCloneLayout,
        resetCloneWorktree,
      } = await import("../src/sync-clone.js");
      const identity = {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "grok-build",
        basePath: "ide-sync",
      };
      await maybeDiscoverDestinationPath(clone, identity);
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "dot-grokbuild", "skills", "keep", "SKILL.md"),
          "utf8"
        )
      ).toBe("keep-me");

      await resetCloneWorktree(clone);
      await expect(
        fs.access(path.join(clone, "ide-sync", "manifest.json"))
      ).rejects.toThrow();

      await rediscoverCloneLayout(clone, identity);
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "grokbuild-user", "settings.json"),
          "utf8"
        )
      ).toBe('{"from":"backup"}');
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "dot-grokbuild", "skills", "keep", "SKILL.md"),
          "utf8"
        )
      ).toBe("keep-me");
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "dot-grokbuild", "mcp.json"),
          "utf8"
        )
      ).toBe('{"mcp":true}');
    }
  );

  it.skipIf(!gitAvailable())(
    "replaces stub grokbuild-user settings and extensions when ide-sync already exists",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-canonical-stub-"));
      __setAppName("Cursor");
      const { bare } = await seedGrokBuildStubAndRichRepo(runGit, tmp);
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      const user = path.join(clone, "ide-sync", "grokbuild-user");
      await fs.mkdir(user, { recursive: true });
      await fs.writeFile(path.join(user, "settings.json"), '{"live":true}');
      await fs.writeFile(path.join(user, "extensions.json"), "[]");
      await fs.writeFile(
        path.join(clone, "ide-sync", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, host: "grokbuild", files: {} })
      );
      const { maybeDiscoverDestinationPath } = await import("../src/sync-clone.js");
      await maybeDiscoverDestinationPath(clone, {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "grok-build",
        basePath: "ide-sync",
      });
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "grokbuild-user", "settings.json"),
          "utf8"
        )
      ).toBe('{"from":"backup"}');
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "grokbuild-user", "extensions.json"),
          "utf8"
        )
      ).toBe('[{"id":"from.backup","version":"1.0.0","source":"gallery"}]');
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "dot-grokbuild", "skills", "keep", "SKILL.md"),
          "utf8"
        )
      ).toBe("keep-me");
    }
  );
});
