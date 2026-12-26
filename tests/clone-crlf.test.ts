import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

function gitAvailable(): boolean {
  const result = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (result.status !== 0) {
    return false;
  }
  const match = /git version (\d+)\.(\d+)/.exec(result.stdout ?? "");
  if (!match) {
    return true;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 2 || (major === 2 && minor >= 28);
}

function fileUrl(dir: string): string {
  const posix = dir.replace(/\\/g, "/");
  return posix.startsWith("/") ? `file://${posix}` : `file:///${posix}`;
}

type GitRunner = typeof import("../src/git-cli.js").runGit;

async function commitFile(
  runGit: GitRunner,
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

describe("cloneNonEmpty with ambient autocrlf=true", () => {
  let tmp = "";

  const previousGitEnv = {
    global: process.env["GIT_CONFIG_GLOBAL"],
    nosystem: process.env["GIT_CONFIG_NOSYSTEM"],
  };
  let gitConfigDir = "";
  let globalConfig = "";
  beforeAll(async () => {
    // Isolate global/system git config so machine settings cannot leak into
    // the fixtures either way; each test then writes the ambient autocrlf=true
    // that Windows machines commonly carry.
    gitConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-gitconfig-"));
    globalConfig = path.join(gitConfigDir, "gitconfig");
    process.env["GIT_CONFIG_GLOBAL"] = globalConfig;
    process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  });

  afterAll(async () => {
    if (previousGitEnv.global === undefined) {
      delete process.env["GIT_CONFIG_GLOBAL"];
    } else {
      process.env["GIT_CONFIG_GLOBAL"] = previousGitEnv.global;
    }
    if (previousGitEnv.nosystem === undefined) {
      delete process.env["GIT_CONFIG_NOSYSTEM"];
    } else {
      process.env["GIT_CONFIG_NOSYSTEM"] = previousGitEnv.nosystem;
    }
    if (gitConfigDir) {
      await fs.rm(gitConfigDir, { recursive: true, force: true });
    }
  });

  afterEach(async () => {
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it.skipIf(!gitAvailable())(
    "checks out the host branch cleanly even when the machine autocrlf is true",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      const { cloneNonEmpty } = await import("../src/sync-clone.js");

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-crlf-"));
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");

      // The migration-era layout: the default branch is another host's branch
      // and carries a README.md at the root, while the target host branch has
      // no README at all — so switching branches must touch the root file.
      await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await commitFile(runGit, seed, "README.md", "# data\nbackup\n", "readme");
      await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });

      await runGit({ args: ["checkout", "--orphan", "antigravity"], cwd: seed });
      await runGit({ args: ["rm", "-rf", "."], cwd: seed });
      await commitFile(runGit, seed, "antigravity-sync/settings.json", "{}\n", "host content");
      await runGit({ args: ["push", "origin", "HEAD:antigravity"], cwd: seed });
      const hostSha = (
        await runGit({ args: ["rev-parse", "antigravity"], cwd: seed })
      ).stdout.trim();

      // Ambient machine config: autocrlf=true, plus an insteadOf redirect so
      // the production github.com URL of the fixture identity resolves to the
      // local bare repo without any network.
      await fs.writeFile(
        globalConfig,
        `[core]\n\tautocrlf = true\n[url "${fileUrl(bare)}"]\n\tinsteadOf = https://github.com/testowner/testrepo.git\n`
      );

      await cloneNonEmpty(
        clone,
        { owner: "testowner", repo: "testrepo", branch: "antigravity", basePath: "antigravity-sync" },
        "ghp_fixture_token"
      );

      const branch = (
        await runGit({ args: ["rev-parse", "--abbrev-ref", "HEAD"], cwd: clone })
      ).stdout.trim();
      expect(branch).toBe("antigravity");
      const head = (await runGit({ args: ["rev-parse", "HEAD"], cwd: clone })).stdout.trim();
      expect(head).toBe(hostSha);
      // The CRLF artifact: without line-ending config at clone time the root
      // README materializes as CRLF and the worktree is dirty from birth.
      const dirty = (await runGit({ args: ["status", "--porcelain"], cwd: clone })).stdout.trim();
      expect(dirty).toBe("");
      await expect(fs.stat(path.join(clone, "README.md"))).rejects.toThrow();
    },
    // Real git init/clone/push/checkout round-trips: under full-suite
    // parallel load these exceed the suite-wide 20s timeout and the
    // aborted clone then fails cleanup with EBUSY. Budget explicitly.
    120_000
  );
});
