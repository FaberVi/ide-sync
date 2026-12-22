import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const originUrlRef = vi.hoisted(() => ({ url: "" }));

vi.mock("../src/git-cli.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/git-cli.js")>();
  return {
    ...actual,
    githubHttpsUrl: () => originUrlRef.url,
  };
});

import { __setAppName, env } from "./__mocks__/vscode.js";
import {
  TEST_PAT,
  fileUrl,
  gitAvailable,
  isolateGitEnv,
  restoreGitEnv,
  seedGrokBuildStubAndRichRepo,
  type IsolatedGitEnv,
} from "./legacy-leftover-fixture.js";

describe("blobless sparse clone promotion", () => {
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
    originUrlRef.url = "";
    vi.restoreAllMocks();
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it.skipIf(!gitAvailable())(
    "merges a richer sync-data leftover after a production blobless sparse clone",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      const { cloneNonEmpty, maybeDiscoverDestinationPath } = await import(
        "../src/sync-clone.js"
      );

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-blobless-promote-"));
      __setAppName("Cursor");
      const { bare } = await seedGrokBuildStubAndRichRepo(runGit, tmp);
      originUrlRef.url = fileUrl(bare);

      const clone = path.join(tmp, "clone");
      const identity = {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "grok-build",
        basePath: "ide-sync",
      };
      await cloneNonEmpty(clone, identity, TEST_PAT);

      const promisor = await runGit({
        args: ["config", "--get", "remote.origin.promisor"],
        cwd: clone,
      });
      expect(promisor.stdout.trim()).toBe("true");
      const filter = await runGit({
        args: ["config", "--get", "remote.origin.partialclonefilter"],
        cwd: clone,
      });
      expect(filter.stdout.trim()).toBe("blob:none");
      await expect(fs.access(path.join(clone, "sync-data"))).rejects.toThrow();
      await expect(fs.access(path.join(clone, "cursor-sync"))).rejects.toThrow();

      await maybeDiscoverDestinationPath(clone, identity, TEST_PAT);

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
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "dot-grokbuild", "hooks.json"),
          "utf8"
        )
      ).toBe('{"hooks":true}');
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "dot-grokbuild", "mcp.json"),
          "utf8"
        )
      ).toBe('{"mcp":true}');
    },
    60_000
  );
});
