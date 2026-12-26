import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { __setAppName, env } from "./__mocks__/vscode.js";
import {
  commitAll,
  gitAvailable,
  isolateGitEnv,
  restoreGitEnv,
  writeAttestedManifest,
  writeText,
  type IsolatedGitEnv,
} from "./legacy-leftover-fixture.js";

describe("legacy rename promotion with an unmaterialized legacy folder", () => {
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

  it.skipIf(!gitAvailable())(
    "first Devin push: legacy folder in HEAD tree but wiped from disk does not ENOENT the rename",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      const { clearCloneToEmptyRemote, maybeDiscoverDestinationPath } =
        await import("../src/sync-clone.js");

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-promote-rename-"));
      __setAppName("Devin Desktop");

      const seed = path.join(tmp, "seed");
      await runGit({ args: ["init", "-b", "devin", seed] });
      const legacyAbs = path.join(seed, "devin-sync");
      const files = {
        "devin-ide/settings.json": '{"legacy":true}',
        "devin-ide/extensions.json": "[]",
      };
      for (const [rel, content] of Object.entries(files)) {
        await writeText(path.join(legacyAbs, ...rel.split("/")), content);
      }
      await writeAttestedManifest(legacyAbs, "devin", files);
      await commitAll(runGit, seed, "legacy devin-sync");

      // Fossil clone state left by the probe wipe: sparse patterns exclude
      // devin-sync, then read-tree --empty + clean -fdx empty the index and
      // worktree. HEAD (devin) still carries devin-sync/manifest.json, so
      // promotion detects it from the tree, but no folder exists on disk.
      await runGit({
        args: ["sparse-checkout", "set", "--cone", "ide-sync"],
        cwd: seed,
      });
      await clearCloneToEmptyRemote(seed, "devin");
      await expect(fs.access(legacyAbs)).rejects.toThrow();
      await runGit({
        args: ["cat-file", "-e", "HEAD:devin-sync/manifest.json"],
        cwd: seed,
      });

      const identity = {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "devin",
        basePath: "ide-sync",
      };
      // Regression: sparse-checkout set does not repopulate an empty index,
      // so the folder stays unmaterialized; the rename promotion must
      // materialize from HEAD (or skip loudly), never throw ENOENT.
      await maybeDiscoverDestinationPath(seed, identity);

      await expect(
        fs.readFile(
          path.join(seed, "ide-sync", "devin-ide", "settings.json"),
          "utf8"
        )
      ).resolves.toBe('{"legacy":true}');
      await expect(fs.access(legacyAbs)).rejects.toThrow();
      const manifest = JSON.parse(
        await fs.readFile(path.join(seed, "ide-sync", "manifest.json"), "utf8")
      ) as { host?: string };
      expect(manifest.host).toBe("devin");
    },
    60_000
  );
});
