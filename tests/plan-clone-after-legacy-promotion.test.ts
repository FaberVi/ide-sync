import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { __setAppName, __setMockIdeConfig, env } from "./__mocks__/vscode.js";
import {
  fileUrl,
  gitAvailable,
  isolateGitEnv,
  restoreGitEnv,
  restoreHomeEnv,
  seedGrokBuildStubAndRichRepo,
  snapshotHomeEnv,
  useTempHome,
  writeGrokBuildLocalBackup,
  type IsolatedGitEnv,
} from "./legacy-leftover-fixture.js";

describe("planCloneToCursor after stub+rich leftover promotion", () => {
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
    __setAppName(previousAppName);
    __setMockIdeConfig({});
    restoreHomeEnv(previousHome);
    vi.restoreAllMocks();
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it.skipIf(!gitAvailable())(
    "includes leftover skills and does not plan local skill deletions",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      const { maybeDiscoverDestinationPath } = await import("../src/sync-clone.js");
      const { planCloneToCursor } = await import("../src/sync-copy.js");

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-plan-promote-"));
      const home = path.join(tmp, "home");
      useTempHome(home);
      __setAppName("Cursor");
      const local = await writeGrokBuildLocalBackup(home);

      const { bare } = await seedGrokBuildStubAndRichRepo(runGit, tmp);
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      await maybeDiscoverDestinationPath(clone, {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "grok-build",
        basePath: "ide-sync",
      });

      const plan = await planCloneToCursor(clone, "ide-sync");
      const writeKeys = plan.filesToWrite.map((file) => file.syncKey);
      expect(writeKeys).toContain("dot-grokbuild/skills/keep/SKILL.md");
      expect(plan.keysToDelete).not.toContain("dot-grokbuild/skills/keep/SKILL.md");
      expect(plan.keysToDelete).not.toContain("dot-grokbuild/hooks.json");
      expect(plan.keysToDelete).not.toContain("dot-grokbuild/mcp.json");
      expect(plan.keysToDelete).not.toContain("grokbuild-user/keybindings.json");
      expect(
        plan.skillDeleteLocalOnly.some((prefix) => prefix.includes("skills/keep"))
      ).toBe(false);
      expect(await fs.readFile(local.skill, "utf8")).toBe("keep-me");
    }
  );
});
