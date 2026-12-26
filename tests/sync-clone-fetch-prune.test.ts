import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { runGit } from "../src/git-cli.js";
import {
  fetchOrigin,
  lsHeadsContainBranch,
  relationToOrigin,
} from "../src/sync-clone.js";

function gitAvailable(): boolean {
  const result = spawnSync("git", ["--version"], { encoding: "utf8" });
  return result.status === 0;
}

async function commitFile(
  cwd: string,
  relativePath: string,
  content: string,
  message: string
): Promise<void> {
  const absolute = path.join(cwd, relativePath);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, content);
  await runGit({ args: ["add", relativePath], cwd });
  await runGit({
    args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", message],
    cwd,
  });
}

describe("lsHeadsContainBranch", () => {
  const heads = [
    "8c0b85f\trefs/heads/main",
    "abc1234\trefs/heads/grok-build",
    "def5678\trefs/heads/feature/x",
  ];

  it("matches exact branch lines", () => {
    expect(lsHeadsContainBranch(heads, "grok-build")).toBe(true);
    expect(lsHeadsContainBranch(heads, "feature/x")).toBe(true);
    expect(lsHeadsContainBranch(heads, "devin")).toBe(false);
  });

  it("does not confuse suffix-sharing branch names", () => {
    expect(lsHeadsContainBranch(heads, "build")).toBe(false);
    expect(lsHeadsContainBranch(heads, "x")).toBe(false);
    expect(lsHeadsContainBranch([], "main")).toBe(false);
  });
});

describe("fetchOrigin prune after remote branch deletion", () => {
  let tmp = "";

  afterEach(async () => {
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it.skipIf(!gitAvailable())(
    "drops the stale tracking ref so relation is ahead, not phantom behind",
    async () => {
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-prune-"));
      const bare = path.join(tmp, "remote.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");

      await fs.mkdir(bare, { recursive: true });
      await runGit({ args: ["init", "--bare", "-b", "main", bare] });
      const bareUrl = pathToFileURL(bare).href;

      await runGit({ args: ["init", "-b", "main", seed] });
      await runGit({
        args: ["remote", "add", "origin", bareUrl],
        cwd: seed,
      });
      await commitFile(seed, "a.txt", "one\n", "one");
      await runGit({ args: ["push", "origin", "main"], cwd: seed });
      await runGit({ args: ["checkout", "-b", "grok-build"], cwd: seed });
      await commitFile(seed, "b.txt", "two\n", "two");
      await commitFile(seed, "c.txt", "three\n", "three");
      await runGit({ args: ["push", "origin", "grok-build"], cwd: seed });

      await runGit({ args: ["clone", bareUrl, clone] });
      await runGit({ args: ["checkout", "grok-build"], cwd: clone });
      // Local HEAD one commit behind the remote tip: genuinely behind.
      await runGit({ args: ["reset", "--hard", "HEAD~1"], cwd: clone });
      expect(await relationToOrigin(clone, "grok-build")).toBe("behind");

      // Delete the branch on the remote, like a manual GitHub reset.
      await runGit({
        args: ["update-ref", "-d", "refs/heads/grok-build"],
        cwd: bare,
      });

      await fetchOrigin(clone, "");

      // The phantom tip is gone: no ref, and the relation no longer
      // claims remote updates that do not exist.
      await expect(
        runGit({
          args: ["rev-parse", "--verify", "refs/remotes/origin/grok-build"],
          cwd: clone,
        })
      ).rejects.toThrow();
      expect(await relationToOrigin(clone, "grok-build")).toBe("ahead");
    },
    120_000
  );
});
