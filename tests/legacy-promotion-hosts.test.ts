import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { __setAppName, env } from "./__mocks__/vscode.js";
import {
  commitAll,
  fileUrl,
  gitAvailable,
  isolateGitEnv,
  restoreGitEnv,
  seedGrokBuildStubAndRichRepo,
  seedHostStubAndRichRepo,
  writeAttestedManifest,
  writeText,
  type IsolatedGitEnv,
} from "./legacy-leftover-fixture.js";

type GitRunner = typeof import("../src/git-cli.js").runGit;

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

  async function seedFolders(
    runGit: GitRunner,
    dir: string,
    branch: string,
    folders: Array<{
      folder: string;
      host?: string;
      files: Record<string, string>;
    }>
  ): Promise<string> {
    const bare = path.join(dir, "origin.git");
    const seed = path.join(dir, "seed");
    await runGit({ args: ["init", "--bare", "-b", branch, bare] });
    await runGit({ args: ["clone", fileUrl(bare), seed] });
    for (const { folder, host, files } of folders) {
      const abs = path.join(seed, folder);
      for (const [rel, content] of Object.entries(files)) {
        await writeText(path.join(abs, ...rel.split("/")), content);
      }
      if (host) {
        await writeAttestedManifest(abs, host, files);
      }
    }
    await commitAll(runGit, seed, "seed-folders");
    await runGit({ args: ["push", "-u", "origin", `HEAD:${branch}`], cwd: seed });
    return bare;
  }

  async function cloneAndDiscover(
    runGit: GitRunner,
    dir: string,
    bare: string,
    branch: string
  ): Promise<string> {
    const clone = path.join(dir, "clone");
    await runGit({ args: ["clone", fileUrl(bare), clone] });
    const { maybeDiscoverDestinationPath } = await import("../src/sync-clone.js");
    await maybeDiscoverDestinationPath(clone, {
      owner: "FaberVi",
      repo: "ide-sync-data",
      branch,
      basePath: "ide-sync",
    });
    return clone;
  }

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

  it.skipIf(!gitAvailable())(
    "merges missing files from a sole sync-data leftover next to a canonical stub (Devin)",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-sole-leftover-"));
      __setAppName("Devin Desktop");
      const bare = await seedFolders(runGit, tmp, "devin", [
        {
          folder: "ide-sync",
          host: "devin",
          files: { "devin-ide/settings.json": '{"live":true}' },
        },
        {
          folder: "sync-data",
          host: "devin",
          files: {
            "devin-ide/settings.json": '{"from":"backup"}',
            "devin-agent/skills/keep/SKILL.md": "keep-me",
            "devin-agent/hooks.v1.json": '{"hooks":true}',
          },
        },
      ]);
      const clone = await cloneAndDiscover(runGit, tmp, bare, "devin");
      // Canonical overlap wins (missing-only merge for the primary folder)…
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "devin-ide", "settings.json"),
          "utf8"
        )
      ).toBe('{"live":true}');
      // …but sole-leftover files must not be stranded and then rm'd.
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "devin-agent", "skills", "keep", "SKILL.md"),
          "utf8"
        )
      ).toBe("keep-me");
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "devin-agent", "hooks.v1.json"),
          "utf8"
        )
      ).toBe('{"hooks":true}');
    }
  );

  it.skipIf(!gitAvailable())(
    "merges missing host-folder files into an attested canonical stub (Devin)",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-hostprev-merge-"));
      __setAppName("Devin Desktop");
      const bare = await seedFolders(runGit, tmp, "devin", [
        {
          folder: "ide-sync",
          host: "devin",
          files: { "devin-ide/settings.json": '{"live":true}' },
        },
        {
          folder: "devin-sync",
          host: "devin",
          files: {
            "devin-ide/settings.json": '{"from":"backup"}',
            "devin-ide/keybindings.json": "[]",
            "devin-agent/hooks.v1.json": '{"hooks":true}',
          },
        },
      ]);
      const clone = await cloneAndDiscover(runGit, tmp, bare, "devin");
      // The canonical folder is the live published layout: its overlapping
      // files win; host-folder-only files are merged in, never stranded.
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "devin-ide", "settings.json"),
          "utf8"
        )
      ).toBe('{"live":true}');
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "devin-ide", "keybindings.json"),
          "utf8"
        )
      ).toBe("[]");
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "devin-agent", "hooks.v1.json"),
          "utf8"
        )
      ).toBe('{"hooks":true}');
    }
  );

  it.skipIf(!gitAvailable())(
    "does not attest a hostless manifest for a .gitkeep-only placeholder (Devin)",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-placeholder-"));
      __setAppName("Devin Desktop");
      const bare = await seedFolders(runGit, tmp, "devin", [
        { folder: "ide-sync", files: { ".gitkeep": "" } },
      ]);
      const clone = await cloneAndDiscover(runGit, tmp, bare, "devin");
      await expect(
        fs.access(path.join(clone, "ide-sync", "manifest.json"))
      ).rejects.toThrow();
    }
  );

  it.skipIf(!gitAvailable())(
    "refuses promotion before mutating anything when the canonical manifest is foreign (Devin)",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-foreign-canonical-"));
      __setAppName("Devin Desktop");
      const bare = await seedFolders(runGit, tmp, "devin", [
        {
          folder: "ide-sync",
          host: "grokbuild",
          files: { "grokbuild-user/settings.json": '{"foreign":true}' },
        },
        {
          folder: "sync-data",
          host: "devin",
          files: {
            "devin-agent/skills/keep/SKILL.md": "keep-me",
            "devin-ide/settings.json": '{"from":"backup"}',
          },
        },
      ]);
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      const { maybeDiscoverDestinationPath } = await import("../src/sync-clone.js");
      await expect(
        maybeDiscoverDestinationPath(clone, {
          owner: "FaberVi",
          repo: "ide-sync-data",
          branch: "devin",
          basePath: "ide-sync",
        })
      ).rejects.toThrow(/grokbuild/);
      // Nothing was merged, renamed, attested, or deleted.
      expect(
        await fs.readFile(
          path.join(clone, "sync-data", "devin-agent", "skills", "keep", "SKILL.md"),
          "utf8"
        )
      ).toBe("keep-me");
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "grokbuild-user", "settings.json"),
          "utf8"
        )
      ).toBe('{"foreign":true}');
      await expect(
        fs.access(path.join(clone, "ide-sync", "devin-agent", "skills", "keep", "SKILL.md"))
      ).rejects.toThrow();
    }
  );

  it.skipIf(!gitAvailable())(
    "does not promote Grok Build prefixes on a Devin branch",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-prefix-gate-"));
      __setAppName("Devin Desktop");
      const bare = await seedFolders(runGit, tmp, "devin", [
        {
          folder: "ide-sync",
          host: "devin",
          files: {
            "cursor-user/settings.json": '{"foreign":true}',
            "dot-cursor/skills/keep/SKILL.md": "keep-me",
          },
        },
      ]);
      const clone = await cloneAndDiscover(runGit, tmp, bare, "devin");
      // Legacy Grok prefixes stay put on a non-Grok host; the allowlist
      // downstream already ignores them, and push mirror-deletes them.
      expect(
        await fs.readFile(
          path.join(clone, "ide-sync", "cursor-user", "settings.json"),
          "utf8"
        )
      ).toBe('{"foreign":true}');
      await expect(
        fs.access(path.join(clone, "ide-sync", "grokbuild-user"))
      ).rejects.toThrow();
      await expect(
        fs.access(path.join(clone, "ide-sync", "dot-grokbuild"))
      ).rejects.toThrow();
    }
  );

  it.skipIf(!gitAvailable())(
    "attests the active host when creating a fresh canonical manifest (Devin)",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-fresh-attest-"));
      __setAppName("Devin Desktop");
      const bare = await seedFolders(runGit, tmp, "devin", [
        {
          folder: "ide-sync",
          files: { "devin-ide/settings.json": '{"x":1}' },
        },
      ]);
      const clone = await cloneAndDiscover(runGit, tmp, bare, "devin");
      const manifest = JSON.parse(
        await fs.readFile(path.join(clone, "ide-sync", "manifest.json"), "utf8")
      ) as { host?: string };
      expect(manifest.host).toBe("devin");
    }
  );

  it.skipIf(!gitAvailable())(
    "refuses a foreign legacy folder even when the canonical manifest is correct-host",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-foreign-legacy-"));
      __setAppName("Cursor");
      const bare = await seedFolders(runGit, tmp, "grok-build", [
        {
          folder: "ide-sync",
          host: "grokbuild",
          files: { "grokbuild-user/settings.json": '{"live":true}' },
        },
        {
          folder: "devin-sync",
          host: "devin",
          files: { "devin-ide/settings.json": '{"foreign":true}' },
        },
      ]);
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      const { maybeDiscoverDestinationPath } = await import("../src/sync-clone.js");
      await expect(
        maybeDiscoverDestinationPath(clone, {
          owner: "FaberVi",
          repo: "ide-sync-data",
          branch: "grok-build",
          basePath: "ide-sync",
        })
      ).rejects.toThrow(/belongs to devin/);
      // Refused before any promotion mutation: legacy folder intact,
      // nothing merged into the canonical folder.
      expect(
        await fs.readFile(
          path.join(clone, "devin-sync", "devin-ide", "settings.json"),
          "utf8"
        )
      ).toBe('{"foreign":true}');
      await expect(
        fs.access(path.join(clone, "ide-sync", "devin-ide", "settings.json"))
      ).rejects.toThrow();
    }
  );

  it.skipIf(!gitAvailable())(
    "refuses when a folder manifest.json exists but is unparsable",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-torn-manifest-"));
      __setAppName("Cursor");
      const bare = await seedFolders(runGit, tmp, "grok-build", [
        {
          folder: "ide-sync",
          files: {
            "manifest.json": "{torn json",
            "grokbuild-user/settings.json": '{"live":true}',
          },
        },
      ]);
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      const { maybeDiscoverDestinationPath } = await import("../src/sync-clone.js");
      await expect(
        maybeDiscoverDestinationPath(clone, {
          owner: "FaberVi",
          repo: "ide-sync-data",
          branch: "grok-build",
          basePath: "ide-sync",
        })
      ).rejects.toThrow(/present but unreadable/);
    }
  );

  it.skipIf(!gitAvailable())(
    "refuses when manifest.json is a directory, not a regular file",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-manifest-dir-"));
      __setAppName("Cursor");
      const bare = await seedFolders(runGit, tmp, "grok-build", [
        {
          folder: "ide-sync",
          files: {
            "manifest.json/.gitkeep": "",
            "grokbuild-user/settings.json": '{"live":true}',
          },
        },
      ]);
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      const { maybeDiscoverDestinationPath } = await import("../src/sync-clone.js");
      await expect(
        maybeDiscoverDestinationPath(clone, {
          owner: "FaberVi",
          repo: "ide-sync-data",
          branch: "grok-build",
          basePath: "ide-sync",
        })
      ).rejects.toThrow(/present but unreadable/);
    }
  );

  it.skipIf(!gitAvailable())(
    "heals a hostless placeholder-only manifest on the canonical folder (Devin self-heal)",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-hostless-heal-"));
      __setAppName("Devin Desktop");
      const bare = await seedFolders(runGit, tmp, "devin", [
        {
          folder: "ide-sync",
          files: {
            "manifest.json": JSON.stringify({
              schemaVersion: 1,
              createdAt: "t",
              files: {},
            }),
            ".gitkeep": "",
          },
        },
      ]);
      const clone = await cloneAndDiscover(runGit, tmp, bare, "devin");
      const manifest = JSON.parse(
        await fs.readFile(path.join(clone, "ide-sync", "manifest.json"), "utf8")
      ) as { host?: string };
      expect(manifest.host).toBe("devin");
    }
  );

  it.skipIf(!gitAvailable())(
    "does not heal a placeholder-only folder whose manifest still lists files (Q-9)",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-hostless-files-"));
      __setAppName("Devin Desktop");
      const bare = await seedFolders(runGit, tmp, "devin", [
        {
          folder: "ide-sync",
          files: {
            "manifest.json": JSON.stringify({
              schemaVersion: 1,
              createdAt: "t",
              files: { "devin-ide/settings.json": "abc123" },
            }),
            ".gitkeep": "",
          },
        },
      ]);
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      const { maybeDiscoverDestinationPath } = await import("../src/sync-clone.js");
      await expect(
        maybeDiscoverDestinationPath(clone, {
          owner: "FaberVi",
          repo: "ide-sync-data",
          branch: "devin",
          basePath: "ide-sync",
        })
      ).rejects.toThrow(/no host/);
    }
  );

  it.skipIf(!gitAvailable())(
    "keeps a hostless manifest with real sync content blocked on Devin",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-hostless-blocked-"));
      __setAppName("Devin Desktop");
      const bare = await seedFolders(runGit, tmp, "devin", [
        {
          folder: "ide-sync",
          files: {
            "manifest.json": JSON.stringify({
              schemaVersion: 1,
              createdAt: "t",
              files: {},
            }),
            "devin-ide/settings.json": "{}",
          },
        },
      ]);
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      const { maybeDiscoverDestinationPath } = await import("../src/sync-clone.js");
      await expect(
        maybeDiscoverDestinationPath(clone, {
          owner: "FaberVi",
          repo: "ide-sync-data",
          branch: "devin",
          basePath: "ide-sync",
        })
      ).rejects.toThrow(/no host/);
    }
  );

  it.skipIf(!gitAvailable())(
    "refuses a symlinked manifest.json even when its target is valid",
    async () => {
      const { runGit } = await import("../src/git-cli.js");
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-manifest-symlink-"));
      __setAppName("Devin Desktop");
      const bare = await seedFolders(runGit, tmp, "devin", [
        {
          folder: "ide-sync",
          host: "devin",
          files: { "devin-ide/settings.json": "{}" },
        },
      ]);
      const clone = path.join(tmp, "clone");
      await runGit({ args: ["clone", fileUrl(bare), clone] });
      const target = path.join(tmp, "valid-manifest-target.json");
      await fs.writeFile(
        target,
        JSON.stringify({ schemaVersion: 1, host: "devin", files: {} })
      );
      const manifestPath = path.join(clone, "ide-sync", "manifest.json");
      await fs.rm(manifestPath);
      try {
        if (process.platform === "win32") {
          // File symlinks need privilege on win32; a junction to a
          // directory is link-shaped at the manifest path either way
          // (lstat reports a symlink), which is what the guard refuses.
          const targetDir = path.join(tmp, "manifest-target-dir");
          await fs.mkdir(targetDir, { recursive: true });
          await fs.copyFile(target, path.join(targetDir, "manifest.json"));
          await fs.symlink(targetDir, manifestPath, "junction");
        } else {
          await fs.symlink(target, manifestPath, "file");
        }
      } catch (err) {
        throw new Error(
          `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      const { maybeDiscoverDestinationPath } = await import("../src/sync-clone.js");
      await expect(
        maybeDiscoverDestinationPath(clone, {
          owner: "FaberVi",
          repo: "ide-sync-data",
          branch: "devin",
          basePath: "ide-sync",
        })
      ).rejects.toThrow(/present but unreadable/);
    }
  );
});
