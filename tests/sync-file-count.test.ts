import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { syncPrivateExtensionPackages } from "../src/extension-packages.js";
import { resolveAntigravityLayout } from "../src/host-antigravity.js";
import {
  activeHostKind,
  enumerateActiveHostFiles,
  privateVsixRoot,
  resolveDevinLayout,
} from "../src/host-profile.js";
import { resolveSyncRoots } from "../src/paths.js";
import { listVacantSkillRestoreKeys } from "../src/restore-vacant-skill-folders.js";
import { restoreVacantSkillFoldersFromClone } from "../src/restore-vacant-skill-folders.js";
import { migrateAndLogSkillArtifacts } from "../src/skill-artifacts-migrate.js";
import { countFilesAsNextPushWould } from "../src/sync-file-count.js";
import {
  __clearMockGlobalConfigKeys,
  __setAppName,
  __setMockGlobalConfig,
  env,
} from "./__mocks__/vscode.js";

const previousEnv = {
  APPDATA: process.env.APPDATA,
  USERPROFILE: process.env.USERPROFILE,
  HOME: process.env.HOME,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
};
const previousAppName = env.appName;

async function listFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
      } else {
        found.push(path.relative(root, abs));
      }
    }
  }
  await walk(root);
  return found.sort();
}

async function writeText(abs: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

async function writePrivateVsixSource(extensionsRoot: string): Promise<void> {
  const folder = "acme.demo-1.2.3";
  const dir = path.join(extensionsRoot, "extensions", folder);
  await writeText(path.join(dir, "package.json"), JSON.stringify({ name: "demo", version: "1.2.3" }));
  await writeText(
    path.join(extensionsRoot, "extensions", "extensions.json"),
    JSON.stringify([
      {
        identifier: { id: "acme.demo" },
        version: "1.2.3",
        relativeLocation: folder,
        metadata: { source: "vsix", isBuiltin: false },
      },
    ])
  );
}

function useTempHome(home: string): void {
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  process.env.APPDATA = path.join(home, "AppData", "Roaming");
  // The agent-store base derives from LOCALAPPDATA on Windows and
  // XDG_STATE_HOME on Linux: without these redirects the real
  // personal store would leak into enumeration/counts.
  process.env.LOCALAPPDATA = path.join(home, "AppData", "Local");
  process.env.XDG_STATE_HOME = path.join(home, ".local", "state");
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
}

async function runPushPresteps(clonePath: string, basePath: string): Promise<void> {
  const { packageRoot, extensionsRoot } = privateVsixRoot();
  await syncPrivateExtensionPackages(packageRoot, extensionsRoot);
  if (activeHostKind() === "cursor") {
    await migrateAndLogSkillArtifacts(resolveSyncRoots().dotCursor);
  }
  await restoreVacantSkillFoldersFromClone({ clonePath, basePath });
}

describe("countFilesAsNextPushWould", () => {
  let tmp = "";

  afterEach(async () => {
    __setAppName(previousAppName);
    __clearMockGlobalConfigKeys("mcp.syncEnabled");
    if (previousEnv.APPDATA === undefined) {
      delete process.env.APPDATA;
    } else {
      process.env.APPDATA = previousEnv.APPDATA;
    }
    if (previousEnv.USERPROFILE === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = previousEnv.USERPROFILE;
    }
    if (previousEnv.HOME === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousEnv.HOME;
    }
    if (previousEnv.LOCALAPPDATA === undefined) {
      delete process.env.LOCALAPPDATA;
    } else {
      process.env.LOCALAPPDATA = previousEnv.LOCALAPPDATA;
    }
    if (previousEnv.XDG_STATE_HOME === undefined) {
      delete process.env.XDG_STATE_HOME;
    } else {
      process.env.XDG_STATE_HOME = previousEnv.XDG_STATE_HOME;
    }
    if (previousEnv.XDG_CONFIG_HOME === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = previousEnv.XDG_CONFIG_HOME;
    }
    vi.restoreAllMocks();
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it("matches enumerate-after-presteps on Grok Build without writing during the count", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-count-cursor-"));
    const home = path.join(tmp, "home");
    useTempHome(home);
    __setAppName("Cursor");
    __setMockGlobalConfig({ "mcp.syncEnabled": false });

    const { cursorUser: user, dotCursor: dot } = resolveSyncRoots();
    await writeText(path.join(user, "settings.json"), "{}");
    await writeText(path.join(user, "extensions.json"), "[]");
    await writePrivateVsixSource(dot);
    await writeText(path.join(dot, "skills", "live", "SKILL.md"), "# live");
    await fs.mkdir(path.join(dot, "skills", "demo"), { recursive: true });
    await writeText(
      path.join(dot, "skills", "live-workspace", "skill-snapshot", "extra.md"),
      "extra"
    );
    await writeText(path.join(dot, "skills", "skill-snapshot", "orphan.md"), "orphan");
    await writeText(path.join(dot, "mcp.json"), "{}");

    const clone = path.join(tmp, "clone");
    await writeText(
      path.join(clone, "cursor-sync", "dot-grokbuild", "skills", "demo", "SKILL.md"),
      "# from clone"
    );

    const beforeHome = await listFiles(home);
    const beforeClone = await listFiles(clone);
    const predicted = await countFilesAsNextPushWould({
      clonePath: clone,
      basePath: "cursor-sync",
    });
    expect(await listFiles(home)).toEqual(beforeHome);
    expect(await listFiles(clone)).toEqual(beforeClone);
    expect(beforeHome.some((rel) => rel.endsWith(".vsix"))).toBe(false);

    await runPushPresteps(clone, "cursor-sync");
    const enumerated = await enumerateActiveHostFiles();
    const keys = enumerated.map((entry) => entry.relativeSyncKey);
    expect(keys).toContain("grokbuild-user/vsix/acme.demo-1.2.3.vsix");
    expect(keys).toContain("dot-grokbuild/skills/demo/SKILL.md");
    expect(keys).toContain("dot-grokbuild/skills/live/extra.md");
    expect(keys.some((key) => key.endsWith("/orphan.md"))).toBe(true);
    expect(keys.some((key) => key.includes("skill-snapshot"))).toBe(false);
    expect(keys).not.toContain("dot-grokbuild/mcp.json");
    expect(predicted).toBe(enumerated.length);
  });

  it.skipIf(process.platform !== "win32")(
    "skips the shadow skill-forge delta when the agent store is canonical (S-9)",
    async () => {
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-count-store-"));
      const home = path.join(tmp, "home");
      useTempHome(home);
      __setAppName("Cursor");
      __setMockGlobalConfig({ "mcp.syncEnabled": false });

      const user = path.join(home, "AppData", "Roaming", "Cursor", "User");
      const dot = path.join(home, ".cursor");
      await writeText(path.join(user, "settings.json"), "{}");
      await writeText(path.join(user, "extensions.json"), "[]");
      // Canonical personal agent store holding one live skill.
      const storeDir = path.join(
        home,
        "AppData",
        "Local",
        "Cursor",
        "AgentStores",
        "cursor_agent_stores",
        "u4242"
      );
      await fs.mkdir(path.join(storeDir, ".sync"), { recursive: true });
      const storeFiles = path.join(storeDir, "files");
      await writeText(path.join(storeFiles, "skills", "live", "SKILL.md"), "# live");
      // Shadow-side forge tree: migration would promote it into
      // ~/.cursor/skills/live, but enumeration reads the store, so the
      // predicted count must not gain the shadow delta.
      await writeText(
        path.join(dot, "skills", "live-workspace", "skill-snapshot", "extra.md"),
        "extra"
      );

      const predicted = await countFilesAsNextPushWould();
      const enumerated = await enumerateActiveHostFiles();
      const keys = enumerated.map((entry) => entry.relativeSyncKey);
      expect(keys).toContain("dot-grokbuild/skills/live/SKILL.md");
      expect(keys).not.toContain("dot-grokbuild/skills/live/extra.md");
      expect(predicted).toBe(enumerated.length);
    }
  );

  it.skipIf(process.platform !== "win32")(
    "blocked agent-store scan: skills stay out of both enumeration and the predicted count",
    async () => {
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-count-blocked-"));
      const home = path.join(tmp, "home");
      useTempHome(home);
      __setAppName("Cursor");
      __setMockGlobalConfig({ "mcp.syncEnabled": false });

      const user = path.join(home, "AppData", "Roaming", "Cursor", "User");
      const dot = path.join(home, ".cursor");
      await writeText(path.join(user, "settings.json"), "{}");
      await writeText(path.join(user, "extensions.json"), "[]");
      // Personal store whose skills component is a junction: the scan
      // is blocked (fail closed), so NO skills source may be counted —
      // neither the store's nor the shadow's.
      const storeDir = path.join(
        home,
        "AppData",
        "Local",
        "Cursor",
        "AgentStores",
        "cursor_agent_stores",
        "u4242"
      );
      await fs.mkdir(path.join(storeDir, ".sync"), { recursive: true });
      const storeFiles = path.join(storeDir, "files");
      const realSkills = path.join(tmp, "real-skills");
      await writeText(path.join(realSkills, "live", "SKILL.md"), "# live");
      await fs.mkdir(storeFiles, { recursive: true });
      try {
        await fs.symlink(realSkills, path.join(storeFiles, "skills"), "junction");
      } catch (err) {
        throw new Error(
          `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      await writeText(path.join(dot, "skills", "shadow", "SKILL.md"), "# shadow");

      const predicted = await countFilesAsNextPushWould();
      const enumerated = await enumerateActiveHostFiles();
      const keys = enumerated.map((entry) => entry.relativeSyncKey);
      expect(keys.some((k) => k.startsWith("dot-grokbuild/skills/"))).toBe(false);
      expect(predicted).toBe(enumerated.length);
    }
  );

  it("matches enumerate-after-presteps on Devin and counts a VSIX that is not on disk yet", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-count-devin-"));
    const home = path.join(tmp, "home");
    useTempHome(home);
    __setAppName("Devin Desktop");

    const devin = resolveDevinLayout();
    const user = devin.ideUser;
    const dot = devin.dotDevin;
    await writeText(path.join(user, "settings.json"), "{}");
    await writeText(path.join(user, "extensions.json"), "[]");
    await writePrivateVsixSource(dot);
    await fs.mkdir(path.join(devin.agentDir, "skills", "demo"), {
      recursive: true,
    });

    const clone = path.join(tmp, "clone");
    await writeText(
      path.join(clone, "devin-sync", "devin-agent", "skills", "demo", "SKILL.md"),
      "# from clone"
    );

    const before = await listFiles(home);
    const predicted = await countFilesAsNextPushWould({
      clonePath: clone,
      basePath: "devin-sync",
    });
    expect(await listFiles(home)).toEqual(before);
    const restored = await listVacantSkillRestoreKeys({
      clonePath: clone,
      basePath: "devin-sync",
    });
    expect(restored).toEqual(["devin-agent/skills/demo/SKILL.md"]);

    await runPushPresteps(clone, "devin-sync");
    const enumerated = await enumerateActiveHostFiles();
    const keys = enumerated.map((entry) => entry.relativeSyncKey);
    expect(keys).toContain("devin-ide/vsix/acme.demo-1.2.3.vsix");
    expect(keys).toContain("devin-agent/skills/demo/SKILL.md");
    expect(predicted).toBe(enumerated.length);
  });

  it("matches enumerate-after-presteps on Antigravity and keeps distinct AGENTS.md keys", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-count-agy-"));
    const home = path.join(tmp, "home");
    useTempHome(home);
    __setAppName("Antigravity IDE");

    const agy = resolveAntigravityLayout();
    const user = agy.ideUser;
    await writeText(path.join(user, "settings.json"), "{}");
    await writeText(path.join(user, "extensions.json"), "[]");
    await writePrivateVsixSource(path.dirname(path.dirname(agy.installedExtensionsManifest)));
    await fs.mkdir(path.join(agy.geminiConfig, "skills", "demo"), { recursive: true });
    await writeText(path.join(agy.geminiConfig, "AGENTS.md"), "config agents");
    await writeText(path.join(agy.geminiRoot, "AGENTS.md"), "root agents");
    await writeText(path.join(agy.geminiRoot, "GEMINI.md"), "gemini");

    const clone = path.join(tmp, "clone");
    await writeText(
      path.join(clone, "antigravity-sync", "dot-gemini", "skills", "demo", "SKILL.md"),
      "# from clone"
    );

    const before = await listFiles(home);
    const predicted = await countFilesAsNextPushWould({
      clonePath: clone,
      basePath: "antigravity-sync",
    });
    expect(await listFiles(home)).toEqual(before);

    await runPushPresteps(clone, "antigravity-sync");
    const enumerated = await enumerateActiveHostFiles();
    const keys = enumerated.map((entry) => entry.relativeSyncKey);
    expect(keys).toContain("antigravity-user/vsix/acme.demo-1.2.3.vsix");
    expect(keys).toContain("dot-gemini/skills/demo/SKILL.md");
    expect(keys).toContain("dot-gemini/AGENTS.md");
    expect(keys).toContain("dot-gemini-root/AGENTS.md");
    expect(keys).not.toContain("dot-gemini-root/config/AGENTS.md");
    expect(predicted).toBe(enumerated.length);
  });
});
