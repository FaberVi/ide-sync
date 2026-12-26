import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { runGit } from "../src/git-cli.js";
import { clearCloneToEmptyRemote } from "../src/sync-clone.js";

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

async function headSha(cwd: string, ref: string): Promise<string> {
  const result = await runGit({ args: ["rev-parse", ref], cwd });
  return result.stdout.trim();
}

describe("clearCloneToEmptyRemote", () => {
  let tmp = "";

  afterEach(async () => {
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it.skipIf(!gitAvailable())(
    "empties index and worktree, points HEAD at the host branch, preserves local refs",
    async () => {
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-empty-"));
      const clone = path.join(tmp, "clone");
      await fs.mkdir(clone, { recursive: true });
      await runGit({ args: ["init", "-b", "main", clone] });
      await commitFile(clone, "README.md", "root\n", "root");
      await runGit({ args: ["checkout", "-b", "devin"], cwd: clone });
      await commitFile(
        clone,
        "devin-sync/settings.json",
        "{}\n",
        "devin settings"
      );
      const devinSha = await headSha(clone, "devin");
      await runGit({ args: ["checkout", "main"], cwd: clone });
      const mainSha = await headSha(clone, "main");

      const cleared = await clearCloneToEmptyRemote(clone, "devin");
      expect(cleared).toBe(true);

      // Worktree holds only .git; the index is empty.
      expect(await fs.readdir(clone)).toEqual([".git"]);
      const files = await runGit({ args: ["ls-files"], cwd: clone });
      expect(files.stdout.trim()).toBe("");

      // HEAD sits on the (gone) host branch; local refs are untouched,
      // so their commits stay reachable for a later Push checkout.
      const headRef = await runGit({
        args: ["symbolic-ref", "HEAD"],
        cwd: clone,
      });
      expect(headRef.stdout.trim()).toBe("refs/heads/devin");
      expect(await headSha(clone, "main")).toBe(mainSha);
      expect(await headSha(clone, "devin")).toBe(devinSha);

      // Idempotent: a second clear finds nothing left to remove.
      expect(await clearCloneToEmptyRemote(clone, "devin")).toBe(false);
      expect(await fs.readdir(clone)).toEqual([".git"]);
    },
    120_000
  );
});
