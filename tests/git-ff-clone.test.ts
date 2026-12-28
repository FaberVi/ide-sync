import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));
import { __setAppName, __setMockIdeConfig } from "./__mocks__/vscode.js";

const gitIdentity = {
  GIT_AUTHOR_NAME: "Cursor Sync Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Cursor Sync Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function gitAvailable(): boolean {
  const result = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (result.status !== 0) {
    return false;
  }
  // Several fixtures use `git init -b` (git >= 2.28).
  const match = /git version (\d+)\.(\d+)/.exec(result.stdout ?? "");
  if (!match) {
    // Unparseable version string: run anyway so failures surface loudly
    // instead of silently skipping the whole file.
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
    env: gitIdentity,
  });
}

async function createUnrelatedHostBranchRepo(
  runGit: GitRunner,
  tmp: string
): Promise<{ bare: string; seed: string }> {
  const bare = path.join(tmp, "origin.git");
  const seed = path.join(tmp, "seed");
  await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
  await runGit({ args: ["clone", fileUrl(bare), seed] });
  await commitFile(runGit, seed, "seed.txt", "grok", "grok branch");
  await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });

  await runGit({ args: ["checkout", "--orphan", "devin"], cwd: seed });
  await runGit({ args: ["rm", "-rf", "."], cwd: seed });
  await fs.writeFile(path.join(seed, ".gitkeep"), "\n");
  await runGit({ args: ["add", ".gitkeep"], cwd: seed });
  await runGit({
    args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "empty devin"],
    cwd: seed,
    env: gitIdentity,
  });
  await runGit({ args: ["push", "origin", "HEAD:devin"], cwd: seed });
  return { bare, seed };
}

describe("git fast-forward clone", () => {
  let tmp = "";

  const previousGitEnv = {
    global: process.env["GIT_CONFIG_GLOBAL"],
    nosystem: process.env["GIT_CONFIG_NOSYSTEM"],
  };
  let gitConfigDir = "";
  beforeAll(async () => {
    // Isolate global/system git config (signing, hooksPath, identity)
    // so machine settings cannot fail these fixtures.
    gitConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-gitconfig-"));
    const globalConfig = path.join(gitConfigDir, "gitconfig");
    await fs.writeFile(globalConfig, "");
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
    vi.restoreAllMocks();
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it.skipIf(!gitAvailable())("rejects merge --ff-only when histories have diverged", async () => {
    const { runGit } = await import("../src/git-cli.js");
    const { ffMergeFromOrigin, relationToOrigin } = await import("../src/sync-clone.js");

    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-ff-"));
    const bare = path.join(tmp, "origin.git");
    const cloneA = path.join(tmp, "a");
    const cloneB = path.join(tmp, "b");

    await runGit({ args: ["init", "--bare", "-b", "main", bare] });
    await runGit({ args: ["clone", fileUrl(bare), cloneA] });
    await fs.writeFile(path.join(cloneA, "readme.txt"), "one");
    await runGit({ args: ["add", "readme.txt"], cwd: cloneA });
    await runGit({
      args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "one"],
      cwd: cloneA,
      env: gitIdentity,
    });
    await runGit({ args: ["push", "-u", "origin", "HEAD:main"], cwd: cloneA });

    await runGit({ args: ["clone", "-b", "main", fileUrl(bare), cloneB] });

    await fs.writeFile(path.join(cloneA, "readme.txt"), "two");
    await runGit({ args: ["add", "readme.txt"], cwd: cloneA });
    await runGit({
      args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "two"],
      cwd: cloneA,
      env: gitIdentity,
    });
    await runGit({ args: ["push", "origin", "HEAD:main"], cwd: cloneA });

    await fs.writeFile(path.join(cloneB, "other.txt"), "local");
    await runGit({ args: ["add", "other.txt"], cwd: cloneB });
    await runGit({
      args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "local"],
      cwd: cloneB,
      env: gitIdentity,
    });
    await runGit({ args: ["fetch", "origin"], cwd: cloneB });

    expect(await relationToOrigin(cloneB, "main")).toBe("diverged");
    await expect(ffMergeFromOrigin(cloneB, "main")).rejects.toThrow(/diverged/i);
  });

  it.skipIf(!gitAvailable())("pushClone uses git push without --ff-only and rejects non-fast-forward", async () => {
    const { runGit } = await import("../src/git-cli.js");
    const { pushClone } = await import("../src/sync-clone.js");

    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-push-"));
    const bare = path.join(tmp, "origin.git");
    const cloneA = path.join(tmp, "a");
    const cloneB = path.join(tmp, "b");

    await runGit({ args: ["init", "--bare", "-b", "main", bare] });
    await runGit({ args: ["clone", fileUrl(bare), cloneA] });
    await fs.writeFile(path.join(cloneA, "readme.txt"), "one");
    await runGit({ args: ["add", "readme.txt"], cwd: cloneA });
    await runGit({
      args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "one"],
      cwd: cloneA,
      env: gitIdentity,
    });
    await pushClone({
      clonePath: cloneA,
      branch: "HEAD:main",
      pat: "unused",
      setUpstream: true,
    });

    await runGit({ args: ["clone", "-b", "main", fileUrl(bare), cloneB] });

    await fs.writeFile(path.join(cloneA, "readme.txt"), "two");
    await runGit({ args: ["add", "readme.txt"], cwd: cloneA });
    await runGit({
      args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "two"],
      cwd: cloneA,
      env: gitIdentity,
    });
    await pushClone({
      clonePath: cloneA,
      branch: "HEAD:main",
      pat: "unused",
      setUpstream: false,
    });

    await fs.writeFile(path.join(cloneB, "other.txt"), "local");
    await runGit({ args: ["add", "other.txt"], cwd: cloneB });
    await runGit({
      args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "local"],
      cwd: cloneB,
      env: gitIdentity,
    });
    await runGit({ args: ["fetch", "origin"], cwd: cloneB });

    await expect(
      pushClone({
        clonePath: cloneB,
        branch: "main",
        pat: "unused",
        setUpstream: false,
      })
    ).rejects.toThrow(/fast-forward only|non-fast-forward|rejected/i);
  });

  it.skipIf(!gitAvailable())("checkoutBranch tracks origin/<branch> when the local branch is missing", async () => {
    const { runGit } = await import("../src/git-cli.js");
    const { checkoutBranch } = await import("../src/sync-clone.js");

    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-co-"));
    const bare = path.join(tmp, "origin.git");
    const cloneA = path.join(tmp, "a");
    const cloneB = path.join(tmp, "b");

    await runGit({ args: ["init", "--bare", "-b", "main", bare] });
    await runGit({ args: ["clone", fileUrl(bare), cloneA] });
    await fs.writeFile(path.join(cloneA, "readme.txt"), "from-origin");
    await runGit({ args: ["add", "readme.txt"], cwd: cloneA });
    await runGit({
      args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "origin"],
      cwd: cloneA,
      env: gitIdentity,
    });
    await runGit({ args: ["push", "-u", "origin", "HEAD:main"], cwd: cloneA });

    await runGit({ args: ["clone", "-b", "main", fileUrl(bare), cloneB] });
    await runGit({ args: ["checkout", "-b", "develop"], cwd: cloneB });
    await fs.writeFile(path.join(cloneB, "readme.txt"), "local-only");
    await runGit({ args: ["add", "readme.txt"], cwd: cloneB });
    await runGit({
      args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "local"],
      cwd: cloneB,
      env: gitIdentity,
    });
    await runGit({ args: ["branch", "-D", "main"], cwd: cloneB });
    await runGit({ args: ["fetch", "origin"], cwd: cloneB });

    await checkoutBranch(cloneB, "main");
    expect(await fs.readFile(path.join(cloneB, "readme.txt"), "utf8")).toBe("from-origin");
  });

  it.skipIf(!gitAvailable())("rebaseOntoOrigin keeps a local deletion and takes the new origin file", async () => {
    const { runGit } = await import("../src/git-cli.js");
    const { rebaseOntoOrigin } = await import("../src/sync-clone.js");

    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-rebase-"));
    const bare = path.join(tmp, "origin.git");
    const origin = path.join(tmp, "origin-work");
    const local = path.join(tmp, "local");

    await runGit({ args: ["init", "--bare", "-b", "main", bare] });
    await runGit({ args: ["clone", fileUrl(bare), origin] });
    await fs.mkdir(path.join(origin, "dot-grokbuild", "skills", "foo"), { recursive: true });
    await fs.writeFile(path.join(origin, "dot-grokbuild", "skills", "foo", "SKILL.md"), "skill");
    await runGit({ args: ["add", "."], cwd: origin });
    await runGit({
      args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "skill"],
      cwd: origin,
      env: gitIdentity,
    });
    await runGit({ args: ["push", "-u", "origin", "HEAD:main"], cwd: origin });

    await runGit({ args: ["clone", "-b", "main", fileUrl(bare), local] });
    await fs.rm(path.join(local, "dot-grokbuild", "skills", "foo", "SKILL.md"));
    await runGit({ args: ["add", "-A"], cwd: local });
    await runGit({
      args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "delete skill"],
      cwd: local,
      env: gitIdentity,
    });

    await fs.mkdir(path.join(origin, "dot-grokbuild", "rules"), { recursive: true });
    await fs.writeFile(path.join(origin, "dot-grokbuild", "rules", "keep.mdc"), "keep");
    await runGit({ args: ["add", "."], cwd: origin });
    await runGit({
      args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "add rule"],
      cwd: origin,
      env: gitIdentity,
    });
    await runGit({ args: ["push", "origin", "HEAD:main"], cwd: origin });
    await runGit({ args: ["fetch", "origin"], cwd: local });

    await rebaseOntoOrigin(local, "main", { userName: "t", userEmail: "t@t" });
    await expect(
      fs.access(path.join(local, "dot-grokbuild", "skills", "foo", "SKILL.md"))
    ).rejects.toThrow();
    expect(await fs.readFile(path.join(local, "dot-grokbuild", "rules", "keep.mdc"), "utf8")).toBe(
      "keep"
    );
  });

  it.skipIf(!gitAvailable())(
    "stageDeletionsAndRebase stages only removed paths without manifest conflict and skips when origin already deleted them",
    async () => {
      const { runGit, gitRevParse } = await import("../src/git-cli.js");
      const { stageDeletionsAndRebase } = await import("../src/push.js");
      const syncPrepare = await import("../src/sync-prepare.js");
      const extensions = await import("../src/extensions.js");
      const syncCopy = await import("../src/sync-copy.js");

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-stage-del-"));
      const bare = path.join(tmp, "origin.git");
      const origin = path.join(tmp, "origin-work");
      const local = path.join(tmp, "local");

      await runGit({ args: ["init", "--bare", "-b", "main", bare] });
      await runGit({ args: ["clone", fileUrl(bare), origin] });
      await fs.mkdir(path.join(origin, "sync-data", "dot-grokbuild", "skills", "foo"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(origin, "sync-data", "dot-grokbuild", "skills", "foo", "SKILL.md"),
        "skill"
      );
      await fs.writeFile(
        path.join(origin, "sync-data", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, createdAt: "t1", files: {} })
      );
      await runGit({ args: ["add", "."], cwd: origin });
      await runGit({
        args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "initial"],
        cwd: origin,
        env: gitIdentity,
      });
      await runGit({ args: ["push", "-u", "origin", "HEAD:main"], cwd: origin });

      await runGit({ args: ["clone", "-b", "main", fileUrl(bare), local] });
      const baseSha = await gitRevParse(local, "HEAD");

      // Origin updates manifest.json and also deletes the same skill file
      await fs.rm(path.join(origin, "sync-data", "dot-grokbuild", "skills", "foo", "SKILL.md"));
      await fs.writeFile(
        path.join(origin, "sync-data", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, createdAt: "t2", files: {} })
      );
      await runGit({ args: ["add", "-A"], cwd: origin });
      await runGit({
        args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "origin delete"],
        cwd: origin,
        env: gitIdentity,
      });
      await runGit({ args: ["push", "origin", "HEAD:main"], cwd: origin });
      await runGit({ args: ["fetch", "origin"], cwd: local });

      vi.spyOn(syncPrepare, "prepareRepoSync").mockResolvedValue({
        token: "ghp_test",
        clone: {
          clonePath: local,
          identity: { owner: "o", repo: "r", branch: "main", basePath: "sync-data" },
          empty: false,
        },
        relation: "behind",
        userName: "t",
        userEmail: "t@t",
      });
      vi.spyOn(extensions, "ensureExtensionsJsonOnDisk").mockResolvedValue(undefined);
      vi.spyOn(syncCopy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
        checksums: {},
        failures: [],
      });
      vi.spyOn(syncCopy, "hashCloneSyncFilesDetailed").mockResolvedValue({
        checksums: { "dot-grokbuild/skills/foo/SKILL.md": "hash1" },
        unreadableKeys: [],
        missingEntryKeys: [],
        degraded: false,
      });

      const res = await stageDeletionsAndRebase(
        {} as import("vscode").ExtensionContext,
        { report: () => {} }
      );
      expect(res).toEqual({ status: "skipped" });
      expect(await gitRevParse(local, "HEAD")).toBe(baseSha);
      // The skipped staging left the clone untouched: content intact,
      // working tree clean.
      expect(
        await fs.readFile(
          path.join(local, "sync-data", "dot-grokbuild", "skills", "foo", "SKILL.md"),
          "utf8"
        )
      ).toBe("skill");
      expect(
        (await runGit({ args: ["status", "--porcelain"], cwd: local })).stdout.trim()
      ).toBe("");
      vi.restoreAllMocks();
    }
  );

  async function stageFixture(
    options: { originKeepsKey?: boolean; baseFolder?: string } = {}
  ) {
    const { runGit, gitRevParse } = await import("../src/git-cli.js");
    const { computeChecksum } = await import("../src/packaging.js");
    const baseFolder = options.baseFolder ?? "sync-data";
    // Real manifest entry: without it the clone hash read lands in
    // missingEntryKeys with an empty checksum, which deletion planning
    // classifies as modified, never removed — the positive-control
    // staging path would be unreachable.
    const manifestFiles = {
      "dot-grokbuild/skills/foo/SKILL.md": {
        checksum: computeChecksum(Buffer.from("skill", "utf8")),
        sizeBytes: 5,
      },
    };
    const bare = path.join(tmp, "origin.git");
    const origin = path.join(tmp, "origin-work");
    const local = path.join(tmp, "local");
    await runGit({ args: ["init", "--bare", "-b", "main", bare] });
    await runGit({ args: ["clone", fileUrl(bare), origin] });
    await fs.mkdir(path.join(origin, baseFolder, "dot-grokbuild", "skills", "foo"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(origin, baseFolder, "dot-grokbuild", "skills", "foo", "SKILL.md"),
      "skill"
    );
    await fs.writeFile(
      path.join(origin, baseFolder, "manifest.json"),
      JSON.stringify({ schemaVersion: 1, createdAt: "t1", files: manifestFiles })
    );
    await runGit({ args: ["add", "."], cwd: origin });
    await runGit({
      args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "initial"],
      cwd: origin,
      env: gitIdentity,
    });
    await runGit({ args: ["push", "-u", "origin", "HEAD:main"], cwd: origin });
    await runGit({ args: ["clone", "-b", "main", fileUrl(bare), local] });
    const baseSha = await gitRevParse(local, "HEAD");
    if (!options.originKeepsKey) {
      await fs.rm(path.join(origin, baseFolder, "dot-grokbuild", "skills", "foo", "SKILL.md"));
    }
    await fs.writeFile(
      path.join(origin, baseFolder, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        createdAt: "t2",
        files: options.originKeepsKey ? manifestFiles : {},
      })
    );
    await runGit({ args: ["add", "-A"], cwd: origin });
    await runGit({
      args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", options.originKeepsKey ? "origin manifest update" : "origin delete"],
      cwd: origin,
      env: gitIdentity,
    });
    await runGit({ args: ["push", "origin", "HEAD:main"], cwd: origin });
    await runGit({ args: ["fetch", "origin"], cwd: local });
    return { local, baseSha, baseFolder };
  }

  it.skipIf(!gitAvailable())(
    "stageDeletionsAndRebase skips staging (HEAD unchanged) when local hashing fails",
    async () => {
      const { runGit, gitRevParse } = await import("../src/git-cli.js");
      const { stageDeletionsAndRebase } = await import("../src/push.js");
      const syncPrepare = await import("../src/sync-prepare.js");
      const extensions = await import("../src/extensions.js");
      const syncCopy = await import("../src/sync-copy.js");
      const hostProfile = await import("../src/host-profile.js");

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-stage-hashfail-"));
      // Origin KEEPS the key: without the hash-failure guard the staging
      // pipeline would happily stage the deletion, so HEAD-unchanged
      // proves the guard itself (no origin-delete masking).
      const { local, baseSha, baseFolder } = await stageFixture({
        originKeepsKey: true,
        baseFolder: "ide-sync",
      });
      vi.spyOn(syncPrepare, "prepareRepoSync").mockResolvedValue({
        token: "ghp_test",
        clone: {
          clonePath: local,
          identity: { owner: "o", repo: "r", branch: "main", basePath: baseFolder },
          empty: false,
        },
        relation: "behind",
        userName: "t",
        userEmail: "t@t",
      });
      vi.spyOn(extensions, "ensureExtensionsJsonOnDisk").mockResolvedValue(undefined);
      const enumerateSpy = vi
        .spyOn(hostProfile, "enumerateActiveHostWithCompleteness")
        .mockResolvedValue({
          entries: [],
          incompleteDirs: [],
          absentPrefixes: [],
          oversizedPaths: [],
        } as never);
      vi.spyOn(syncCopy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
        checksums: {},
        failures: ["dot-grokbuild/skills/foo/SKILL.md"],
      });

      const res = await stageDeletionsAndRebase(
        {} as import("vscode").ExtensionContext,
        { report: () => {} }
      );
      expect(enumerateSpy).toHaveBeenCalled();
      expect(res).toEqual({ status: "skipped" });
      expect(await gitRevParse(local, "HEAD")).toBe(baseSha);
      // The hash-failure guard left the clone untouched: content
      // intact, working tree clean.
      expect(
        await fs.readFile(
          path.join(local, baseFolder, "dot-grokbuild", "skills", "foo", "SKILL.md"),
          "utf8"
        )
      ).toBe("skill");
      expect(
        (await runGit({ args: ["status", "--porcelain"], cwd: local })).stdout.trim()
      ).toBe("");
      vi.restoreAllMocks();
    }
  );

  it.skipIf(!gitAvailable())(
    "stageDeletionsAndRebase stages a proven local deletion when origin keeps the key (positive control)",
    async () => {
      const { gitRevParse } = await import("../src/git-cli.js");
      const { stageDeletionsAndRebase } = await import("../src/push.js");
      const syncPrepare = await import("../src/sync-prepare.js");
      const extensions = await import("../src/extensions.js");
      const syncCopy = await import("../src/sync-copy.js");
      const hostProfile = await import("../src/host-profile.js");

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-stage-positive-"));
      const { local, baseSha, baseFolder } = await stageFixture({
        originKeepsKey: true,
        baseFolder: "ide-sync",
      });
      vi.spyOn(syncPrepare, "prepareRepoSync").mockResolvedValue({
        token: "ghp_test",
        clone: {
          clonePath: local,
          identity: { owner: "o", repo: "r", branch: "main", basePath: baseFolder },
          empty: false,
        },
        relation: "behind",
        userName: "t",
        userEmail: "t@t",
      });
      vi.spyOn(extensions, "ensureExtensionsJsonOnDisk").mockResolvedValue(undefined);
      const enumerateSpy = vi
        .spyOn(hostProfile, "enumerateActiveHostWithCompleteness")
        .mockResolvedValue({
          entries: [],
          incompleteDirs: [],
          absentPrefixes: [],
          oversizedPaths: [],
        } as never);
      vi.spyOn(syncCopy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
        checksums: {},
        failures: [],
      });
      // Clone hashing stays REAL: the fixture manifest attests the key,
      // the local enumeration is empty, so the key is a proven local
      // deletion candidate — exactly the staging input.
      const res = await stageDeletionsAndRebase(
        {} as import("vscode").ExtensionContext,
        { report: () => {} }
      );
      expect(enumerateSpy).toHaveBeenCalled();
      expect(res.status).toBe("staged");
      expect(await gitRevParse(local, "HEAD")).not.toBe(baseSha);
      await expect(
        fs.access(
          path.join(local, baseFolder, "dot-grokbuild", "skills", "foo", "SKILL.md")
        )
      ).rejects.toThrow();
      vi.restoreAllMocks();
    }
  );

  it.skipIf(!gitAvailable())(
    "stageDeletionsAndRebase skips staging (HEAD unchanged) when a shadow skill diverges and the clone holds it",
    async () => {
      const { gitRevParse } = await import("../src/git-cli.js");
      const { stageDeletionsAndRebase } = await import("../src/push.js");
      const syncPrepare = await import("../src/sync-prepare.js");
      const extensions = await import("../src/extensions.js");
      const syncCopy = await import("../src/sync-copy.js");
      const hostProfile = await import("../src/host-profile.js");

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-stage-shadow-"));
      // Origin KEEPS the key here too: HEAD-unchanged must come from the
      // shadow guard, not from an origin-side deletion.
      const { local, baseSha, baseFolder } = await stageFixture({
        originKeepsKey: true,
        baseFolder: "ide-sync",
      });
      vi.spyOn(syncPrepare, "prepareRepoSync").mockResolvedValue({
        token: "ghp_test",
        clone: {
          clonePath: local,
          identity: { owner: "o", repo: "r", branch: "main", basePath: baseFolder },
          empty: false,
        },
        relation: "behind",
        userName: "t",
        userEmail: "t@t",
      });
      vi.spyOn(extensions, "ensureExtensionsJsonOnDisk").mockResolvedValue(undefined);
      const enumerateSpy = vi
        .spyOn(hostProfile, "enumerateActiveHostWithCompleteness")
        .mockResolvedValue({
          entries: [],
          incompleteDirs: [],
          absentPrefixes: [],
          oversizedPaths: [],
          shadowedSkillKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
        } as never);
      vi.spyOn(syncCopy, "hashCursorSyncFilesWithFailures").mockResolvedValue({
        checksums: {},
        failures: [],
      });
      vi.spyOn(syncCopy, "hashCloneSyncFilesDetailed").mockResolvedValue({
        checksums: { "dot-grokbuild/skills/foo/SKILL.md": "hash1" },
        unreadableKeys: [],
        missingEntryKeys: [],
        degraded: false,
      });

      const res = await stageDeletionsAndRebase(
        {} as import("vscode").ExtensionContext,
        { report: () => {} }
      );
      expect(enumerateSpy).toHaveBeenCalled();
      expect(res).toEqual({ status: "skipped" });
      expect(await gitRevParse(local, "HEAD")).toBe(baseSha);
      vi.restoreAllMocks();
    }
  );

  it.skipIf(!gitAvailable())(
    "repairs an unrelated host branch copied from the other IDE branch when its SHA is preserved",
    async () => {
      const { runGit, gitRevParse } = await import("../src/git-cli.js");
      const { checkoutBranch, relationToOrigin } = await import("../src/sync-clone.js");

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-host-repair-"));
      const { bare } = await createUnrelatedHostBranchRepo(runGit, tmp);
      const local = path.join(tmp, "local");
      await runGit({ args: ["clone", fileUrl(bare), local] });
      await runGit({ args: ["checkout", "-B", "devin"], cwd: local });
      await fs.writeFile(path.join(local, "seed.txt"), "dirty clone artifact");
      await fs.writeFile(path.join(local, "untracked.txt"), "untracked clone artifact");

      const copiedSha = await gitRevParse(local, "devin");
      const orphanSha = await gitRevParse(local, "origin/devin");
      expect(copiedSha).not.toBe(orphanSha);

      await checkoutBranch(local, "devin");

      expect(await gitRevParse(local, "devin")).toBe(orphanSha);
      expect(await gitRevParse(local, "HEAD")).toBe(orphanSha);
      expect(await gitRevParse(local, "grok-build")).toBe(copiedSha);
      await expect(fs.access(path.join(local, "seed.txt"))).rejects.toThrow();
      await expect(fs.access(path.join(local, "untracked.txt"))).rejects.toThrow();
      const current = await runGit({ args: ["branch", "--show-current"], cwd: local });
      expect(current.stdout.trim()).toBe("devin");
      expect(await relationToOrigin(local, "devin")).toBe("equal");
    }
  );

  it.skipIf(!gitAvailable())(
    "repairs an unrelated host branch when its copied SHA is still an ancestor of the other IDE branch",
    async () => {
      const { runGit, gitRevParse } = await import("../src/git-cli.js");
      const { checkoutBranch, relationToOrigin } = await import("../src/sync-clone.js");

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-host-ancestor-"));
      const { bare, seed } = await createUnrelatedHostBranchRepo(runGit, tmp);
      const local = path.join(tmp, "local");
      await runGit({ args: ["clone", fileUrl(bare), local] });
      await runGit({ args: ["checkout", "-B", "devin"], cwd: local });
      const copiedSha = await gitRevParse(local, "devin");

      await runGit({ args: ["checkout", "grok-build"], cwd: seed });
      await commitFile(runGit, seed, "advanced.txt", "advanced", "advance grok branch");
      await runGit({ args: ["push", "origin", "HEAD:grok-build"], cwd: seed });
      await runGit({ args: ["fetch", "origin"], cwd: local });
      await runGit({ args: ["branch", "-f", "grok-build", "origin/grok-build"], cwd: local });
      const advancedSha = await gitRevParse(local, "origin/grok-build");
      const orphanSha = await gitRevParse(local, "origin/devin");
      expect(advancedSha).not.toBe(copiedSha);
      expect(copiedSha).not.toBe(orphanSha);

      await checkoutBranch(local, "devin");

      expect(await gitRevParse(local, "devin")).toBe(orphanSha);
      expect(await gitRevParse(local, "HEAD")).toBe(orphanSha);
      expect(await relationToOrigin(local, "devin")).toBe("equal");
    }
  );

  it.skipIf(!gitAvailable())(
    "does not repair an unrelated host branch when its HEAD commit is not preserved elsewhere",
    async () => {
      const { runGit, gitRevParse } = await import("../src/git-cli.js");
      const { checkoutBranch } = await import("../src/sync-clone.js");

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-host-unique-"));
      const { bare } = await createUnrelatedHostBranchRepo(runGit, tmp);
      const local = path.join(tmp, "local");
      await runGit({ args: ["clone", fileUrl(bare), local] });
      await runGit({ args: ["checkout", "-B", "devin"], cwd: local });
      await commitFile(runGit, local, "local-only.txt", "unique", "unique local commit");

      const uniqueSha = await gitRevParse(local, "devin");
      const orphanSha = await gitRevParse(local, "origin/devin");
      expect(uniqueSha).not.toBe(orphanSha);

      await checkoutBranch(local, "devin");

      expect(await gitRevParse(local, "devin")).toBe(uniqueSha);
      expect(await gitRevParse(local, "HEAD")).toBe(uniqueSha);
      expect(await gitRevParse(local, "origin/devin")).toBe(orphanSha);
    }
  );

  it.skipIf(!gitAvailable())(
    "does not repair branches that share a merge base even when the other host branch preserves the local SHA",
    async () => {
      const { runGit, gitRevParse } = await import("../src/git-cli.js");
      const { checkoutBranch } = await import("../src/sync-clone.js");

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-related-"));
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const local = path.join(tmp, "local");
      await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await commitFile(runGit, seed, "base.txt", "base", "base");
      await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });

      await runGit({ args: ["clone", fileUrl(bare), local] });
      await runGit({ args: ["checkout", "-B", "devin"], cwd: local });
      await commitFile(runGit, local, "local.txt", "local", "local divergence");
      const localSha = await gitRevParse(local, "devin");
      await runGit({ args: ["branch", "-f", "grok-build", localSha], cwd: local });
      await runGit({ args: ["push", "origin", "grok-build"], cwd: local });

      await runGit({ args: ["checkout", "-B", "devin", "grok-build"], cwd: seed });
      await commitFile(runGit, seed, "remote.txt", "remote", "remote divergence");
      await runGit({ args: ["push", "origin", "HEAD:devin"], cwd: seed });
      await runGit({ args: ["fetch", "origin"], cwd: local });
      const originSha = await gitRevParse(local, "origin/devin");
      expect(originSha).not.toBe(localSha);
      expect(await gitRevParse(local, "grok-build")).toBe(localSha);

      await checkoutBranch(local, "devin");

      expect(await gitRevParse(local, "devin")).toBe(localSha);
      expect(await gitRevParse(local, "HEAD")).toBe(localSha);
      expect(await gitRevParse(local, "grok-build")).toBe(localSha);
    }
  );

  it("warns that Reset to remote can delete local-only synced files", async () => {
    const { divergedMessage } = await import("../src/sync-clone.js");

    const message = divergedMessage();
    expect(message).toMatch(/Reset to remote/);
    expect(message).toMatch(/delete local-only synced files/i);
    expect(message).toMatch(/Force-push is not available/);
  });
});

describe("cloneHasOnlyPublishedCommits", () => {
  let tmp = "";

  const previousGitEnv = {
    global: process.env["GIT_CONFIG_GLOBAL"],
    nosystem: process.env["GIT_CONFIG_NOSYSTEM"],
  };
  let gitConfigDir = "";
  beforeAll(async () => {
    gitConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-gitconfig-"));
    const globalConfig = path.join(gitConfigDir, "gitconfig");
    await fs.writeFile(globalConfig, "");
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
    __setAppName("Cursor");
    __setMockIdeConfig({});
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  async function migratedCloneWithoutMain(): Promise<string> {
    const { runGit } = await import("../src/git-cli.js");
    const { bare } = await createUnrelatedHostBranchRepo(runGit, tmp);
    const clone = path.join(tmp, "clone");
    await runGit({ args: ["clone", fileUrl(bare), clone] });
    await runGit({ args: ["checkout", "-B", "main"], cwd: clone });
    await runGit({ args: ["fetch", "origin"], cwd: clone });
    return clone;
  }

  async function migratedCloneWithOnlyHost(hostBranch: string): Promise<string> {
    const { runGit } = await import("../src/git-cli.js");
    const bare = path.join(tmp, "origin.git");
    const seed = path.join(tmp, "seed");
    const clone = path.join(tmp, "clone");
    await runGit({ args: ["init", "--bare", "-b", hostBranch, bare] });
    await runGit({ args: ["clone", fileUrl(bare), seed] });
    await commitFile(runGit, seed, "readme.txt", hostBranch, `${hostBranch} content`);
    await runGit({ args: ["push", "-u", "origin", `HEAD:${hostBranch}`], cwd: seed });
    await runGit({ args: ["clone", fileUrl(bare), clone] });
    await runGit({ args: ["checkout", "-B", "main"], cwd: clone });
    await runGit({ args: ["fetch", "origin"], cwd: clone });
    return clone;
  }

  function mockContext(storage: string): import("vscode").ExtensionContext {
    const store = new Map<string, string>();
    return {
      globalStorageUri: { fsPath: storage },
      globalState: {
        get: (key: string) => store.get(key),
        update: async (key: string, value: string | undefined) => {
          if (value === undefined) {
            store.delete(key);
          } else {
            store.set(key, value);
          }
        },
      },
    } as unknown as import("vscode").ExtensionContext;
  }

  it.skipIf(!gitAvailable())(
    "is true for a fallback clone whose commits are all published, false with a local-only commit",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      const { cloneHasOnlyPublishedCommits } = await import("../src/migrate-host-branch.js");

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-published-"));
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");

      // Seed a bare origin with content on grok-build — the migration-era
      // layout where the default branch is another host's branch.
      await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await commitFile(runGit, seed, "readme.txt", "grok", "grok content");
      await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });

      // The wedge fixture: a clone created after `main` disappeared, whose
      // checkout -B fallback seeded local `main` from the default branch —
      // every commit published, nothing of its own.
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      await runGit({ args: ["checkout", "-B", "main"], cwd: clone });
      await runGit({ args: ["fetch", "origin"], cwd: clone });

      expect(await cloneHasOnlyPublishedCommits(clone)).toBe(true);

      await commitFile(runGit, clone, "local.txt", "in-flight", "staged deletion in flight");
      expect(await cloneHasOnlyPublishedCommits(clone)).toBe(false);
    }
  );

  it.skipIf(!gitAvailable())(
    "preserveUnpublishedCloneHead pushes unpublished HEAD to its deterministic backup branch and reuses it",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      const {
        countUnpublishedCloneCommits,
        preserveUnpublishedCloneHead,
        unpublishedBackupBranchName,
      } = await import("../src/migrate-host-branch.js");

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-preserve-head-"));
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");

      await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await commitFile(runGit, seed, "readme.txt", "grok", "grok content");
      await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      await runGit({ args: ["checkout", "-B", "main"], cwd: clone });
      await runGit({ args: ["fetch", "origin"], cwd: clone });

      // Published-only HEAD: nothing to preserve, no backup branch.
      expect(await preserveUnpublishedCloneHead(clone, undefined, "devin")).toEqual({
        branch: undefined,
        unpublishedCount: 0,
      });

      // The wedge: a sync committed on the deleted `main` and its push
      // never landed before the fleet migration removed the branch.
      await commitFile(runGit, clone, "local.txt", "in-flight", "sync from this machine");
      expect(await countUnpublishedCloneCommits(clone)).toBe(1);
      const head = (await runGit({ args: ["rev-parse", "HEAD"], cwd: clone })).stdout.trim();
      const expectedBranch = unpublishedBackupBranchName("devin", head);
      expect(expectedBranch).toBe(`ide-sync-backup/devin-${head}`);

      expect(await preserveUnpublishedCloneHead(clone, undefined, "devin")).toEqual({
        branch: expectedBranch,
        unpublishedCount: 1,
      });
      const remoteSha = (
        await runGit({ args: ["rev-parse", `refs/heads/${expectedBranch}`], cwd: bare })
      ).stdout.trim();
      expect(remoteSha).toBe(head);
      const shown = await runGit({
        args: ["show", `${expectedBranch}:local.txt`],
        cwd: bare,
      });
      expect(shown.stdout).toContain("in-flight");

      // The migration asserts twice per attempt (before and after its
      // confirmation): the second preserve reuses the verified branch.
      // (Its count may already read 0 then — the preserve push updates
      // the remote-tracking ref — so only the branch identity is pinned.)
      expect(
        (await preserveUnpublishedCloneHead(clone, undefined, "devin")).branch
      ).toBe(expectedBranch);
    }
  );

  it.skipIf(!gitAvailable())(
    "preserveUnpublishedCloneHead works from a blobless clone (the Devin clone shape)",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      const { preserveUnpublishedCloneHead } = await import(
        "../src/migrate-host-branch.js"
      );

      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-preserve-blobless-"));
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");

      await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
      await runGit({
        args: ["config", "uploadpack.allowFilter", "true"],
        cwd: bare,
      });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await commitFile(runGit, seed, "readme.txt", "grok", "grok content");
      await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });

      // Blobless clone (filter=blob:none, like ensureSyncClone creates):
      // the seeded file's blob is absent locally, so the preserve push
      // must fetch it from the promisor remote while packing HEAD.
      await runGit({
        args: ["clone", "--filter=blob:none", "--no-checkout", fileUrl(bare), clone],
      });
      await runGit({ args: ["checkout", "-B", "main"], cwd: clone });
      await commitFile(runGit, clone, "local.txt", "in-flight", "sync from this machine");
      const head = (await runGit({ args: ["rev-parse", "HEAD"], cwd: clone })).stdout.trim();

      const preserved = await preserveUnpublishedCloneHead(clone, undefined, "devin");
      expect(preserved.unpublishedCount).toBe(1);
      expect(preserved.branch).toBe(`ide-sync-backup/devin-${head}`);
      const remoteSha = (
        await runGit({ args: ["rev-parse", `refs/heads/${preserved.branch}`], cwd: bare })
      ).stdout.trim();
      expect(remoteSha).toBe(head);
      const shown = await runGit({
        args: ["show", `${preserved.branch}:readme.txt`],
        cwd: bare,
      });
      expect(shown.stdout).toContain("grok");
    }
  );

  it.skipIf(!gitAvailable())(
    "resetHardToOrigin does not pass a missing origin/main to git",
    async () => {
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-reset-main-"));
      const clone = await migratedCloneWithoutMain();
      const { resetHardToOrigin } = await import("../src/sync-clone.js");

      await expect(resetHardToOrigin(clone, "main", "unused")).rejects.toThrow(
        /origin\/main does not exist/i
      );
    }
  );

  it.skipIf(!gitAvailable())(
    "does not adopt when origin/main still exists and is the default branch",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-keep-main-"));
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");
      const storage = path.join(tmp, "storage");
      await fs.mkdir(storage, { recursive: true });
      await runGit({ args: ["init", "--bare", "-b", "main", bare] });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await commitFile(runGit, seed, "readme.txt", "main", "on main");
      await runGit({ args: ["push", "-u", "origin", "HEAD:main"], cwd: seed });
      await runGit({ args: ["checkout", "-B", "grok-build"], cwd: seed });
      await commitFile(runGit, seed, "host.txt", "host", "on grok-build");
      await runGit({ args: ["push", "origin", "HEAD:grok-build"], cwd: seed });
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      await runGit({ args: ["fetch", "origin"], cwd: clone });
      const ctx = mockContext(storage);
      const { maybeAdoptHostBranchWhenMainGone } = await import("../src/sync-clone.js");
      const adopted = await maybeAdoptHostBranchWhenMainGone(ctx, clone, {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "main",
        basePath: "sync-data",
      });
      expect(adopted.branch).toBe("main");
      expect(ctx.globalState.get("mainBranchMigratedFor")).toBeUndefined();
    }
  );

  it.skipIf(!gitAvailable())(
    "adopts grok-build when a leftover origin/main exists but the default branch is grok-build",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-leftover-main-"));
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");
      const storage = path.join(tmp, "storage");
      await fs.mkdir(storage, { recursive: true });
      await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await commitFile(runGit, seed, "readme.txt", "host", "on grok-build");
      await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });
      await runGit({ args: ["checkout", "-B", "main"], cwd: seed });
      await commitFile(runGit, seed, "virgin.txt", "virgin", "recreated main");
      await runGit({ args: ["push", "origin", "HEAD:main"], cwd: seed });
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      await runGit({ args: ["fetch", "origin"], cwd: clone });
      const ctx = mockContext(storage);
      const { maybeAdoptHostBranchWhenMainGone } = await import("../src/sync-clone.js");
      const adopted = await maybeAdoptHostBranchWhenMainGone(ctx, clone, {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "main",
        basePath: "cursor-sync",
      });
      expect(adopted.branch).toBe("grok-build");
      expect(ctx.globalState.get("mainBranchMigratedFor")).toBe("fabervi/ide-sync-data");
    }
  );

  it.skipIf(!gitAvailable())(
    "adopts grok-build from ls-remote when origin/HEAD is missing and leftover main exists",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-no-head-"));
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");
      const storage = path.join(tmp, "storage");
      await fs.mkdir(storage, { recursive: true });
      await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await commitFile(runGit, seed, "readme.txt", "host", "on grok-build");
      await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });
      await runGit({ args: ["checkout", "-B", "main"], cwd: seed });
      await commitFile(runGit, seed, "virgin.txt", "virgin", "recreated main");
      await runGit({ args: ["push", "origin", "HEAD:main"], cwd: seed });
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      await runGit({ args: ["fetch", "origin"], cwd: clone });
      await runGit({ args: ["remote", "set-head", "origin", "-d"], cwd: clone });
      const ctx = mockContext(storage);
      const { maybeAdoptHostBranchWhenMainGone } = await import("../src/sync-clone.js");
      const adopted = await maybeAdoptHostBranchWhenMainGone(ctx, clone, {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "main",
        basePath: "cursor-sync",
      });
      expect(adopted.branch).toBe("grok-build");
    }
  );

  it.skipIf(!gitAvailable())(
    "promotes a legacy sync-data folder to ide-sync",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-discover-path-"));
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await fs.mkdir(path.join(seed, "sync-data"), { recursive: true });
      await fs.writeFile(
        path.join(seed, "sync-data", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, host: "cursor", files: {} })
      );
      await runGit({ args: ["add", "sync-data/manifest.json"], cwd: seed });
      await runGit({
        args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "sync-data"],
        cwd: seed,
      });
      await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      const { maybeDiscoverDestinationPath } = await import("../src/sync-clone.js");
      const discovered = await maybeDiscoverDestinationPath(clone, {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "grok-build",
        basePath: "ide-sync",
      });
      expect(discovered.basePath).toBe("ide-sync");
      await fs.access(path.join(clone, "ide-sync", "manifest.json"));
    }
  );

  it.skipIf(!gitAvailable())(
    "still promotes legacy folders when destination.path was set locally",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-keep-path-"));
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await fs.mkdir(path.join(seed, "sync-data"), { recursive: true });
      await fs.writeFile(
        path.join(seed, "sync-data", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, host: "cursor", files: {} })
      );
      await runGit({ args: ["add", "sync-data/manifest.json"], cwd: seed });
      await runGit({
        args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "sync-data"],
        cwd: seed,
      });
      await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      __setMockIdeConfig({ "destination.path": "cursor-sync" });
      const { maybeDiscoverDestinationPath } = await import("../src/sync-clone.js");
      const discovered = await maybeDiscoverDestinationPath(clone, {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "grok-build",
        basePath: "ide-sync",
      });
      expect(discovered.basePath).toBe("ide-sync");
      await fs.access(path.join(clone, "ide-sync", "manifest.json"));
      await expect(fs.access(path.join(clone, "sync-data"))).rejects.toThrow();
    }
  );

  it.skipIf(!gitAvailable())(
    "merges a rich legacy folder into a stub ide-sync and keeps unique files",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-merge-legacy-"));
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await fs.mkdir(path.join(seed, "ide-sync"), { recursive: true });
      await fs.mkdir(path.join(seed, "cursor-sync", "cursor-user"), { recursive: true });
      await fs.writeFile(
        path.join(seed, "ide-sync", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, host: "grokbuild", files: {} })
      );
      await fs.writeFile(
        path.join(seed, "cursor-sync", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, host: "cursor", files: {} })
      );
      await fs.writeFile(
        path.join(seed, "cursor-sync", "cursor-user", "settings.json"),
        '{"only":"legacy"}'
      );
      await runGit({ args: ["add", "-A"], cwd: seed });
      await runGit({
        args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "mixed"],
        cwd: seed,
      });
      await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });
      await runGit({ args: ["clone", fileUrl(bare), clone] });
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
      ).toBe('{"only":"legacy"}');
    }
  );

  it.skipIf(!gitAvailable())(
    "promotes the live host folder and leaves a stale sync-data backup unmerged",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-live-legacy-"));
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await fs.mkdir(path.join(seed, "sync-data"), { recursive: true });
      await fs.mkdir(path.join(seed, "cursor-sync", "cursor-user"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(seed, "sync-data", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, host: "cursor", files: {} })
      );
      await fs.writeFile(
        path.join(seed, "sync-data", "stale.txt"),
        "old-backup"
      );
      await fs.writeFile(
        path.join(seed, "cursor-sync", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, host: "cursor", files: {} })
      );
      await fs.writeFile(
        path.join(seed, "cursor-sync", "cursor-user", "settings.json"),
        '{"live":true}'
      );
      await runGit({ args: ["add", "-A"], cwd: seed });
      await runGit({
        args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "both"],
        cwd: seed,
      });
      await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });
      await runGit({ args: ["clone", fileUrl(bare), clone] });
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
      ).toBe('{"live":true}');
      await expect(
        fs.access(path.join(clone, "ide-sync", "stale.txt"))
      ).rejects.toThrow();
      await expect(fs.access(path.join(clone, "sync-data"))).rejects.toThrow();
      await expect(fs.access(path.join(clone, "cursor-sync"))).rejects.toThrow();
    }
  );

  it.skipIf(!gitAvailable())(
    "merges a richer sync-data leftover into a stub live host folder",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-rich-legacy-"));
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await fs.mkdir(path.join(seed, "sync-data", "dot-cursor", "skills", "keep"), {
        recursive: true,
      });
      await fs.mkdir(path.join(seed, "cursor-sync", "cursor-user"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(seed, "sync-data", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, host: "cursor", files: {} })
      );
      await fs.writeFile(
        path.join(seed, "sync-data", "dot-cursor", "skills", "keep", "SKILL.md"),
        "keep-me"
      );
      await fs.writeFile(
        path.join(seed, "sync-data", "dot-cursor", "hooks.json"),
        "{}"
      );
      await fs.writeFile(
        path.join(seed, "cursor-sync", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, host: "cursor", files: {} })
      );
      await fs.writeFile(
        path.join(seed, "cursor-sync", "cursor-user", "settings.json"),
        '{"live":true}'
      );
      await runGit({ args: ["add", "-A"], cwd: seed });
      await runGit({
        args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "stub-and-rich"],
        cwd: seed,
      });
      await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });
      await runGit({ args: ["clone", fileUrl(bare), clone] });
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
      ).toBe('{"live":true}');
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "dot-grokbuild", "skills", "keep", "SKILL.md"),
          "utf8"
        )
      ).toBe("keep-me");
    }
  );

  it.skipIf(!gitAvailable())(
    "re-promotes ide-sync after reset undoes an uncommitted rename",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-reset-promote-"));
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await fs.mkdir(path.join(seed, "cursor-sync"), { recursive: true });
      await fs.writeFile(
        path.join(seed, "cursor-sync", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, host: "cursor", files: {} })
      );
      await runGit({ args: ["add", "-A"], cwd: seed });
      await runGit({
        args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "legacy"],
        cwd: seed,
      });
      await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });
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
      await resetCloneWorktree(clone);
      await expect(fs.access(path.join(clone, "ide-sync", "manifest.json"))).rejects.toThrow();
      await rediscoverCloneLayout(clone, identity);
      await fs.access(path.join(clone, "ide-sync", "manifest.json"));
    }
  );

  it.skipIf(!gitAvailable())(
    "commits a canonical-only clone without missing legacy pathspecs",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-commit-canon-"));
      const clone = path.join(tmp, "clone");
      await fs.mkdir(clone, { recursive: true });
      await runGit({ args: ["init", "-b", "grok-build"], cwd: clone });
      await fs.mkdir(path.join(clone, "ide-sync"), { recursive: true });
      await fs.writeFile(
        path.join(clone, "ide-sync", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, host: "grokbuild", files: {} })
      );
      await runGit({ args: ["add", "-A"], cwd: clone });
      await runGit({
        args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "init"],
        cwd: clone,
      });
      await fs.writeFile(
        path.join(clone, "ide-sync", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, host: "grokbuild", files: { a: 1 } })
      );
      const { commitCloneChanges } = await import("../src/sync-clone.js");
      await expect(
        commitCloneChanges({
          clonePath: clone,
          basePath: "ide-sync",
          userName: "t",
          userEmail: "t@t",
        })
      ).resolves.toBe(true);
    }
  );

  it.skipIf(!gitAvailable()).each([
    { appName: "Devin Desktop", hostBranch: "devin" },
    { appName: "Antigravity IDE", hostBranch: "antigravity" },
  ] as const)(
    "adopts $hostBranch when leftover origin/main exists and the default is already a fleet branch",
    async ({ appName, hostBranch }) => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), `ide-sync-leftover-${hostBranch}-`));
      __setAppName(appName);
      const bare = path.join(tmp, "origin.git");
      const seed = path.join(tmp, "seed");
      const clone = path.join(tmp, "clone");
      const storage = path.join(tmp, "storage");
      await fs.mkdir(storage, { recursive: true });
      await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
      await runGit({ args: ["clone", fileUrl(bare), seed] });
      await commitFile(runGit, seed, "readme.txt", "host", "on grok-build");
      await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });
      await runGit({ args: ["checkout", "-B", hostBranch], cwd: seed });
      await commitFile(runGit, seed, "host.txt", hostBranch, `on ${hostBranch}`);
      await runGit({ args: ["push", "origin", `HEAD:${hostBranch}`], cwd: seed });
      await runGit({ args: ["checkout", "-B", "main"], cwd: seed });
      await commitFile(runGit, seed, "virgin.txt", "virgin", "recreated main");
      await runGit({ args: ["push", "origin", "HEAD:main"], cwd: seed });
      await runGit({
        args: ["symbolic-ref", "HEAD", "refs/heads/grok-build"],
        cwd: bare,
      });
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      await runGit({ args: ["fetch", "origin"], cwd: clone });
      const ctx = mockContext(storage);
      const { maybeAdoptHostBranchWhenMainGone } = await import("../src/sync-clone.js");
      const adopted = await maybeAdoptHostBranchWhenMainGone(ctx, clone, {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "main",
        basePath: "ide-sync",
      });
      expect(adopted.branch).toBe(hostBranch);
    }
  );

  it.skipIf(!gitAvailable())(
    "adopts the host branch even when the clone has unpublished commits",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-unpub-main-"));
      const clone = await migratedCloneWithoutMain();
      await commitFile(runGit, clone, "local.txt", "in-flight", "staged deletion in flight");
      const storage = path.join(tmp, "storage");
      await fs.mkdir(storage, { recursive: true });
      const ctx = mockContext(storage);
      const { maybeAdoptHostBranchWhenMainGone } = await import("../src/sync-clone.js");
      const adopted = await maybeAdoptHostBranchWhenMainGone(ctx, clone, {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "main",
        basePath: "sync-data",
      });
      expect(adopted.branch).toBe("grok-build");
      expect(ctx.globalState.get("mainBranchMigratedFor")).toBe("fabervi/ide-sync-data");
    }
  );

  it.skipIf(!gitAvailable())(
    "adopts grok-build, not the empty origin/devin placeholder, when origin/main is gone on Grok Build",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-adopt-main-"));
      const clone = await migratedCloneWithoutMain();
      const storage = path.join(tmp, "storage");
      await fs.mkdir(storage, { recursive: true });
      const ctx = mockContext(storage);
      const {
        checkoutBranch,
        maybeAdoptHostBranchWhenMainGone,
        resetHardToOrigin,
      } = await import("../src/sync-clone.js");

      const adopted = await maybeAdoptHostBranchWhenMainGone(ctx, clone, {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "main",
        basePath: "sync-data",
      });
      expect(adopted.branch).toBe("grok-build");
      expect(ctx.globalState.get("mainBranchMigratedFor")).toBe("fabervi/ide-sync-data");

      await checkoutBranch(clone, adopted.branch);
      await resetHardToOrigin(clone, adopted.branch, "unused");
      const head = (await runGit({ args: ["rev-parse", "--abbrev-ref", "HEAD"], cwd: clone }))
        .stdout.trim();
      expect(head).toBe("grok-build");
    }
  );

  it.skipIf(!gitAvailable())(
    "adopts origin/devin, not grok-build, when origin/main is gone on Devin Desktop",
    async () => {
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-adopt-devin-"));
      __setAppName("Devin Desktop");
      const clone = await migratedCloneWithoutMain();
      const storage = path.join(tmp, "storage");
      await fs.mkdir(storage, { recursive: true });
      const ctx = mockContext(storage);
      const { maybeAdoptHostBranchWhenMainGone } = await import("../src/sync-clone.js");

      const adopted = await maybeAdoptHostBranchWhenMainGone(ctx, clone, {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "main",
        basePath: "sync-data",
      });
      expect(adopted.branch).toBe("devin");
      expect(ctx.globalState.get("mainBranchMigratedFor")).toBe("fabervi/ide-sync-data");
    }
  );

  it.skipIf(!gitAvailable()).each([
    { appName: "Grok Build", hostBranch: "grok-build" },
    { appName: "Devin Desktop", hostBranch: "devin" },
    { appName: "Windsurf", hostBranch: "devin" },
    { appName: "Antigravity IDE", hostBranch: "antigravity" },
  ] as const)(
    "adopts $hostBranch when origin/main is gone on $appName so reset can match origin",
    async ({ appName, hostBranch }) => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), `cursor-sync-adopt-${hostBranch}-`));
      __setAppName(appName);
      const clone = await migratedCloneWithOnlyHost(hostBranch);
      const storage = path.join(tmp, "storage");
      await fs.mkdir(storage, { recursive: true });
      const ctx = mockContext(storage);
      const {
        checkoutBranch,
        maybeAdoptHostBranchWhenMainGone,
        resetHardToOrigin,
      } = await import("../src/sync-clone.js");

      const adopted = await maybeAdoptHostBranchWhenMainGone(ctx, clone, {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "main",
        basePath: "sync-data",
      });
      expect(adopted.branch).toBe(hostBranch);
      expect(ctx.globalState.get("mainBranchMigratedFor")).toBe("fabervi/ide-sync-data");

      await checkoutBranch(clone, adopted.branch);
      await resetHardToOrigin(clone, adopted.branch, "unused");
      const head = (await runGit({ args: ["rev-parse", "--abbrev-ref", "HEAD"], cwd: clone }))
        .stdout.trim();
      expect(head).toBe(hostBranch);
    }
  );

  it.skipIf(!gitAvailable()).each([
    { appName: "Devin Desktop", otherBranch: "grok-build" },
    { appName: "Antigravity IDE", otherBranch: "grok-build" },
    { appName: "Cursor", otherBranch: "devin" },
  ] as const)(
    "does not adopt origin/$otherBranch when running as $appName and this host's branch is missing",
    async ({ appName, otherBranch }) => {
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-adopt-other-"));
      __setAppName(appName);
      const clone = await migratedCloneWithOnlyHost(otherBranch);
      const storage = path.join(tmp, "storage");
      await fs.mkdir(storage, { recursive: true });
      const ctx = mockContext(storage);
      const { maybeAdoptHostBranchWhenMainGone, resetHardToOrigin } = await import(
        "../src/sync-clone.js"
      );

      const adopted = await maybeAdoptHostBranchWhenMainGone(ctx, clone, {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "main",
        basePath: "sync-data",
      });
      expect(adopted.branch).toBe("main");
      expect(ctx.globalState.get("mainBranchMigratedFor")).toBeUndefined();
      await expect(resetHardToOrigin(clone, "main", "unused")).rejects.toThrow(
        /origin\/main does not exist/i
      );
    }
  );
});
