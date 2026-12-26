import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { computeChecksum } from "../src/packaging.js";

export const TEST_OWNER = "FaberVi";
export const TEST_REPO = "ide-sync-data";
export const TEST_PAT = "ghp_test_token";

export const gitIdentity = {
  GIT_AUTHOR_NAME: "Cursor Sync Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Cursor Sync Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

export function gitAvailable(): boolean {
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

export function fileUrl(dir: string): string {
  const posix = dir.replace(/\\/g, "/");
  return posix.startsWith("/") ? `file://${posix}` : `file:///${posix}`;
}

type GitRunner = typeof import("../src/git-cli.js").runGit;

export async function writeText(abs: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

export async function writeAttestedManifest(
  folderAbs: string,
  host: string,
  files: Record<string, string>
): Promise<void> {
  const manifestFiles: Record<string, { checksum: string; sizeBytes: number }> = {};
  for (const [key, content] of Object.entries(files)) {
    const buf = Buffer.from(content, "utf8");
    manifestFiles[key] = {
      checksum: computeChecksum(buf),
      sizeBytes: buf.length,
    };
  }
  await writeText(
    path.join(folderAbs, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      host,
      files: manifestFiles,
    })
  );
}

export async function enablePartialClone(runGit: GitRunner, bare: string): Promise<void> {
  await runGit({ args: ["config", "uploadpack.allowFilter", "true"], cwd: bare });
  await runGit({
    args: ["config", "uploadpack.allowAnySHA1InWant", "true"],
    cwd: bare,
  });
}

export async function commitAll(
  runGit: GitRunner,
  cwd: string,
  message: string
): Promise<void> {
  await runGit({ args: ["add", "-A"], cwd });
  await runGit({
    args: ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", message],
    cwd,
    env: gitIdentity,
  });
}

export type IsolatedGitEnv = {
  previous: {
    global: string | undefined;
    nosystem: string | undefined;
    lazy: string | undefined;
  };
  gitConfigDir: string;
};

export async function isolateGitEnv(): Promise<IsolatedGitEnv> {
  const previous = {
    global: process.env["GIT_CONFIG_GLOBAL"],
    nosystem: process.env["GIT_CONFIG_NOSYSTEM"],
    lazy: process.env["GIT_NO_LAZY_FETCH"],
  };
  const gitConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-gitconfig-"));
  const globalConfig = path.join(gitConfigDir, "gitconfig");
  await fs.writeFile(globalConfig, "");
  process.env["GIT_CONFIG_GLOBAL"] = globalConfig;
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  delete process.env["GIT_NO_LAZY_FETCH"];
  return { previous, gitConfigDir };
}

export async function restoreGitEnv(state: IsolatedGitEnv | undefined): Promise<void> {
  if (!state) {
    return;
  }
  if (state.previous.global === undefined) {
    delete process.env["GIT_CONFIG_GLOBAL"];
  } else {
    process.env["GIT_CONFIG_GLOBAL"] = state.previous.global;
  }
  if (state.previous.nosystem === undefined) {
    delete process.env["GIT_CONFIG_NOSYSTEM"];
  } else {
    process.env["GIT_CONFIG_NOSYSTEM"] = state.previous.nosystem;
  }
  if (state.previous.lazy === undefined) {
    delete process.env["GIT_NO_LAZY_FETCH"];
  } else {
    process.env["GIT_NO_LAZY_FETCH"] = state.previous.lazy;
  }
  await fs.rm(state.gitConfigDir, { recursive: true, force: true });
}

export const GROK_STUB_FILES = {
  "cursor-user/settings.json": '{"live":true}',
  "cursor-user/extensions.json": "[]",
  "cursor-user/vsix/stub.vsix": "stub-vsix",
} as const;

export const GROK_RICH_FILES = {
  "cursor-user/settings.json": '{"from":"backup"}',
  "cursor-user/extensions.json":
    '[{"id":"from.backup","version":"1.0.0","source":"gallery"}]',
  "cursor-user/keybindings.json": "[]",
  "dot-cursor/skills/keep/SKILL.md": "keep-me",
  "dot-cursor/hooks.json": '{"hooks":true}',
  "dot-cursor/mcp.json": '{"mcp":true}',
  "dot-cursor/agents/reviewer.md": "# reviewer",
} as const;

export async function seedGrokBuildStubAndRichRepo(
  runGit: GitRunner,
  tmp: string
): Promise<{ bare: string; seed: string }> {
  const bare = path.join(tmp, "origin.git");
  const seed = path.join(tmp, "seed");
  await runGit({ args: ["init", "--bare", "-b", "grok-build", bare] });
  await enablePartialClone(runGit, bare);
  await runGit({ args: ["clone", fileUrl(bare), seed] });

  const stubAbs = path.join(seed, "cursor-sync");
  for (const [rel, content] of Object.entries(GROK_STUB_FILES)) {
    await writeText(path.join(stubAbs, ...rel.split("/")), content);
  }
  await writeAttestedManifest(stubAbs, "cursor", { ...GROK_STUB_FILES });

  const richAbs = path.join(seed, "sync-data");
  for (const [rel, content] of Object.entries(GROK_RICH_FILES)) {
    await writeText(path.join(richAbs, ...rel.split("/")), content);
  }
  await writeAttestedManifest(richAbs, "cursor", { ...GROK_RICH_FILES });

  await commitAll(runGit, seed, "stub-and-rich");
  await runGit({ args: ["push", "-u", "origin", "HEAD:grok-build"], cwd: seed });
  return { bare, seed };
}

export async function seedHostStubAndRichRepo(
  runGit: GitRunner,
  tmp: string,
  options: {
    branch: string;
    hostFolder: string;
    host: string;
    stubFiles: Record<string, string>;
    richFiles: Record<string, string>;
  }
): Promise<{ bare: string; seed: string }> {
  const bare = path.join(tmp, "origin.git");
  const seed = path.join(tmp, "seed");
  await runGit({ args: ["init", "--bare", "-b", options.branch, bare] });
  await enablePartialClone(runGit, bare);
  await runGit({ args: ["clone", fileUrl(bare), seed] });

  const stubAbs = path.join(seed, options.hostFolder);
  for (const [rel, content] of Object.entries(options.stubFiles)) {
    await writeText(path.join(stubAbs, ...rel.split("/")), content);
  }
  await writeAttestedManifest(stubAbs, options.host, options.stubFiles);

  const richAbs = path.join(seed, "sync-data");
  for (const [rel, content] of Object.entries(options.richFiles)) {
    await writeText(path.join(richAbs, ...rel.split("/")), content);
  }
  await writeAttestedManifest(richAbs, options.host, options.richFiles);

  await commitAll(runGit, seed, "host-stub-and-rich");
  await runGit({
    args: ["push", "-u", "origin", `HEAD:${options.branch}`],
    cwd: seed,
  });
  return { bare, seed };
}

export type HomeEnvSnapshot = {
  APPDATA: string | undefined;
  USERPROFILE: string | undefined;
  HOME: string | undefined;
  LOCALAPPDATA: string | undefined;
};

export function snapshotHomeEnv(): HomeEnvSnapshot {
  return {
    APPDATA: process.env.APPDATA,
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
  };
}

export function restoreHomeEnv(previous: HomeEnvSnapshot): void {
  for (const key of ["APPDATA", "USERPROFILE", "HOME", "LOCALAPPDATA"] as const) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
}

export function useTempHome(home: string): void {
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  process.env.APPDATA = path.join(home, "AppData", "Roaming");
  process.env.LOCALAPPDATA = path.join(home, "AppData", "Local");
  process.env.XDG_STATE_HOME = path.join(home, ".local", "state");
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
}

export async function writeGrokBuildLocalBackup(home: string): Promise<{
  skill: string;
  hooks: string;
  mcp: string;
  keybindings: string;
  agent: string;
  settings: string;
  extensions: string;
}> {
  useTempHome(home);
  const { resolveSyncRoots } = await import("../src/paths.js");
  const { cursorUser: user, dotCursor: dot } = resolveSyncRoots();
  const settings = path.join(user, "settings.json");
  const extensions = path.join(user, "extensions.json");
  const keybindings = path.join(user, "keybindings.json");
  const skill = path.join(dot, "skills", "keep", "SKILL.md");
  const hooks = path.join(dot, "hooks.json");
  const mcp = path.join(dot, "mcp.json");
  const agent = path.join(dot, "agents", "reviewer.md");
  await writeText(settings, '{"live":true}');
  await writeText(extensions, "[]");
  await writeText(keybindings, "[]");
  await writeText(skill, "keep-me");
  await writeText(hooks, '{"hooks":true}');
  await writeText(mcp, '{"mcp":true}');
  await writeText(agent, "# reviewer");
  return { skill, hooks, mcp, keybindings, agent, settings, extensions };
}

export function mockExtensionContext(
  storage: string
): import("vscode").ExtensionContext {
  const store = new Map<string, unknown>();
  return {
    globalStorageUri: { fsPath: storage },
    extensionUri: { fsPath: storage, scheme: "file", path: storage },
    globalState: {
      get: (key: string) => store.get(key),
      update: async (key: string, value: unknown) => {
        if (value === undefined) {
          store.delete(key);
        } else {
          store.set(key, value);
        }
      },
      keys: () => [...store.keys()],
    },
    secrets: {
      get: async () => TEST_PAT,
      store: async () => {},
      delete: async () => {},
      onDidChange: () => ({ dispose: () => {} }),
    },
    subscriptions: [],
  } as unknown as import("vscode").ExtensionContext;
}

export async function listRemoteFiles(
  runGit: GitRunner,
  bare: string,
  branch: string
): Promise<string[]> {
  const listed = await runGit({
    args: ["ls-tree", "-r", "--name-only", branch],
    cwd: bare,
  });
  return listed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}
