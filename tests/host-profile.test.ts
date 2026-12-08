import { describe, expect, it, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { detectSyncHost } from "../src/host-kind.js";
import {
  enumerateDevinEntries,
  isDevinSyncExcluded,
  isBlockedDevinSyncKey,
  parseDevinScopedPath,
  privateVsixRoot,
  resolveDevinLayout,
  type DevinLayout,
} from "../src/host-profile.js";
import {
  applyCloneToCursor,
  copyCursorToClone,
  planCloneToCursor,
} from "../src/sync-copy.js";
import { readSyncSetting } from "../src/ide-config.js";
import { manifestHostBlockReason } from "../src/manifest-host.js";
import { isLikelyProductBuiltinId } from "../src/extensions.js";
import { isHostIdeProcess } from "../src/path-lock-recovery.js";
import { skillFolderPrefix } from "../src/sync-skill-folders.js";
import { __setAppName, __setMockGlobalConfig, __setMockIdeConfig, __clearMockGlobalConfigKeys } from "./__mocks__/vscode.js";

describe("host detection", () => {
  it("treats Devin and Windsurf as Devin even when the name also contains cursor", () => {
    expect(detectSyncHost("Devin Desktop")).toBe("devin");
    expect(detectSyncHost("Windsurf")).toBe("devin");
    expect(detectSyncHost("Cursor Dev")).toBe("cursor");
    expect(detectSyncHost("Grok Build")).toBe("cursor");
    expect(detectSyncHost("Visual Studio Code")).toBe("unsupported");
  });
});

describe("Devin layout", () => {
  it("keeps Windows IDE User and agent config as children of APPDATA", () => {
    const layout = resolveDevinLayout("win32", {
      APPDATA: "C:\\Users\\me\\AppData\\Roaming",
      USERPROFILE: "C:\\Users\\me",
    });
    expect(layout.ideUser).toBe(path.join("C:\\Users\\me\\AppData\\Roaming", "Devin", "User"));
    expect(layout.agentDir).toBe(path.join("C:\\Users\\me\\AppData\\Roaming", "devin"));
    expect(layout.ideUser.startsWith(layout.agentDir + path.sep) || layout.agentDir.startsWith(layout.ideUser)).toBe(false);
  });

  it("uses Library for the macOS IDE and ~/.config/devin for the agent", () => {
    const layout = resolveDevinLayout("darwin", { HOME: "/Users/me" });
    expect(layout.ideUser).toBe(path.join("/Users/me", "Library", "Application Support", "Devin", "User"));
    expect(layout.agentDir).toBe(path.join("/Users/me", ".config", "devin"));
  });

  it("keeps Linux IDE and agent directories distinct", () => {
    const layout = resolveDevinLayout("linux", { HOME: "/home/me" });
    expect(layout.ideUser).toBe(path.join("/home/me", ".config", "Devin", "User"));
    expect(layout.agentDir).toBe(path.join("/home/me", ".config", "devin"));
  });
});

describe("Devin enumeration", () => {
  let root: string;
  let layout: DevinLayout;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-devin-"));
    layout = {
      ideUser: path.join(root, "User"),
      agentDir: path.join(root, "agent"),
      dotDevin: path.join(root, "dot"),
      codeium: path.join(root, "codeium"),
      dotAgents: path.join(root, "dotagents"),
      installedExtensionsManifest: path.join(root, "dot", "extensions", "extensions.json"),
    };
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("ignores unknown scopes and parent globs", () => {
    expect(parseDevinScopedPath("nope:skills/**")).toBeUndefined();
    expect(parseDevinScopedPath("agent:**")).toBeUndefined();
    expect(parseDevinScopedPath("skills/**")).toBeUndefined();
    expect(parseDevinScopedPath("agent:./**")).toBeUndefined();
    expect(parseDevinScopedPath("ide:../outside.txt")).toBeUndefined();
  });

  it("parses nested file paths and the dotagents scope", () => {
    expect(parseDevinScopedPath("codeium:windsurf/mcp_config.json")).toEqual({
      kind: "file",
      scope: "codeium",
      relativeFile: "windsurf/mcp_config.json",
    });
    expect(parseDevinScopedPath("dotagents:.skill-lock.json")).toEqual({
      kind: "file",
      scope: "dotagents",
      relativeFile: ".skill-lock.json",
    });
    expect(parseDevinScopedPath("dotagents:skills/**")).toEqual({
      kind: "tree",
      scope: "dotagents",
      child: "skills",
    });
    expect(parseDevinScopedPath("codeium:windsurf/../mcp_config.json")).toBeUndefined();
    expect(parseDevinScopedPath("agent:nested/*/file.json")).toBeUndefined();
  });

  it("enumerates rules, plans, config, hook scripts, memories, and dot-agents skills", async () => {
    const writes: Array<[string, string]> = [
      [path.join(layout.dotDevin, "rules", "core.md"), "rule"],
      [path.join(layout.dotDevin, "plans", "plan-a.md"), "plan"],
      [path.join(layout.agentDir, "config.json"), "{}"],
      [path.join(layout.agentDir, "hooks", "stop-check.ps1"), "hook"],
      [path.join(layout.codeium, "windsurf", "memories", "global_rules.md"), "mem"],
      [path.join(layout.dotAgents, "skills", "unity-cli", "SKILL.md"), "skill"],
      [path.join(layout.dotAgents, ".skill-lock.json"), "lock"],
    ];
    for (const [filePath, content] of writes) {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, content);
    }

    const entries = await enumerateDevinEntries({
      layout,
      patterns: [
        "dot:rules/**",
        "dot:plans/**",
        "agent:config.json",
        "agent:hooks/**",
        "codeium:windsurf/memories/**",
        "dotagents:skills/**",
        "dotagents:.skill-lock.json",
      ],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });
    expect(entries.map((entry) => entry.relativeSyncKey)).toEqual([
      "codeium-legacy/windsurf/memories/global_rules.md",
      "devin-agent/config.json",
      "devin-agent/hooks/stop-check.ps1",
      "dot-agents/.skill-lock.json",
      "dot-agents/skills/unity-cli/SKILL.md",
      "dot-devin/plans/plan-a.md",
      "dot-devin/rules/core.md",
    ]);
  });

  it("gates the windsurf mcp_config on the MCP toggle but not one inside a skill", async () => {
    const windsurfMcp = path.join(layout.codeium, "windsurf", "mcp_config.json");
    const agentMcp = path.join(layout.agentDir, "mcp_config.json");
    const skillMcp = path.join(layout.agentDir, "skills", "demo", "mcp_config.json");
    for (const filePath of [windsurfMcp, agentMcp, skillMcp]) {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, "{}");
    }

    const on = await enumerateDevinEntries({
      layout,
      patterns: ["agent:skills/**"],
      mcpEnabled: true,
      maxBytes: 512 * 1024,
    });
    expect(on.map((entry) => entry.relativeSyncKey)).toEqual([
      "codeium-legacy/windsurf/mcp_config.json",
      "devin-agent/mcp_config.json",
      "devin-agent/skills/demo/mcp_config.json",
    ]);

    const off = await enumerateDevinEntries({
      layout,
      patterns: ["agent:skills/**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });
    expect(off.map((entry) => entry.relativeSyncKey)).toEqual([
      "devin-agent/skills/demo/mcp_config.json",
    ]);
  });

  it("does not publish sessions.db or state.vscdb from a wide child walk", async () => {
    const skills = path.join(layout.agentDir, "skills", "demo");
    await fs.mkdir(skills, { recursive: true });
    await fs.writeFile(path.join(skills, "SKILL.md"), "ok");
    await fs.writeFile(path.join(layout.agentDir, "sessions.db"), "db");
    await fs.mkdir(path.join(layout.ideUser, "globalStorage"), { recursive: true });
    await fs.writeFile(path.join(layout.ideUser, "globalStorage", "state.vscdb"), "db");
    await fs.writeFile(path.join(layout.ideUser, "state.vscdb"), "db");

    const entries = await enumerateDevinEntries({
      layout,
      patterns: ["agent:skills/**", "ide:state.vscdb", "agent:sessions.db"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });
    const keys = entries.map((entry) => entry.relativeSyncKey);
    expect(keys).toEqual(["devin-agent/skills/demo/SKILL.md"]);
    const escaped = await enumerateDevinEntries({
      layout,
      patterns: ["agent:./**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });
    expect(escaped).toEqual([]);
    expect(isDevinSyncExcluded("state.vscdb")).toBe(true);
    expect(isBlockedDevinSyncKey("devin-ide/globalStorage/state.vscdb")).toBe(true);
    expect(isBlockedDevinSyncKey("devin-agent/User/globalStorage/state.vscdb")).toBe(true);
    expect(isBlockedDevinSyncKey("devin-agent/skills/demo/SKILL.md")).toBe(false);
    expect(isBlockedDevinSyncKey("devin-ide/../outside.txt")).toBe(true);
    expect(isBlockedDevinSyncKey("devin-agent/../../file")).toBe(true);
    expect(isDevinSyncExcluded("globalStorage/state.vscdb")).toBe(true);
    expect(isDevinSyncExcluded("hooks/.env")).toBe(true);
    expect(isDevinSyncExcluded("hooks/.envrc")).toBe(true);
    expect(isDevinSyncExcluded("rules/.env.local")).toBe(true);
    expect(isDevinSyncExcluded("memories/server.pem")).toBe(true);
    expect(isDevinSyncExcluded("hooks/deploy.key")).toBe(true);
    expect(isDevinSyncExcluded("plans/id_rsa")).toBe(true);
    expect(isDevinSyncExcluded("hooks/run.ps1")).toBe(false);
    expect(isDevinSyncExcluded("rules/core.md")).toBe(false);
  });
});

describe("manifest host", () => {
  it("lets Grok Build continue a manifest that has no host and stops Devin", () => {
    const manifest = {
      schemaVersion: 1 as const,
      syncProfileName: "default",
      createdAt: "2020-01-01T00:00:00.000Z",
      sourceMachineId: "m",
      sourceOS: "win32" as const,
      files: {},
    };
    expect(manifestHostBlockReason(manifest, "cursor")).toBeUndefined();
    expect(manifestHostBlockReason(manifest, "devin")).toMatch(/Grok Build backup/);
    expect(manifestHostBlockReason({ ...manifest, host: "cursor" }, "devin")).toMatch(/belongs to cursor/);
    expect(manifestHostBlockReason(undefined, "devin")).toBeUndefined();
    expect(manifestHostBlockReason(undefined, "unsupported")).toMatch(/not supported/);
  });
});

describe("skill keys", () => {
  it("recognizes a Devin skill folder and strips the Codeium windsurf prefix", () => {
    expect(skillFolderPrefix("devin-agent/skills/demo/SKILL.md")).toBe("devin-agent/skills/demo");
    expect(skillFolderPrefix("codeium-legacy/windsurf/skills/demo/SKILL.md")).toBe(
      "codeium-legacy/windsurf/skills/demo"
    );
    expect(skillFolderPrefix("dot-agents/skills/unity-cli/SKILL.md")).toBe(
      "dot-agents/skills/unity-cli"
    );
    expect(skillFolderPrefix("devin-agent/skills/demo/skill-snapshot/x")).toBeUndefined();
  });
});

describe("settings reader", () => {
  beforeEach(() => {
    __setAppName("Cursor");
    __setMockIdeConfig({});
    __clearMockGlobalConfigKeys("destination.path");
  });

  afterEach(() => {
    __setAppName("Cursor");
    __setMockIdeConfig({});
  });

  it("keeps a cursorSync user value when ideSync has none", () => {
    __setMockGlobalConfig({ "destination.path": "from-cursor" });
    expect(readSyncSetting("destination.path")).toBe("from-cursor");
  });

  it("uses devin-sync only on Devin when the path has no user value", () => {
    __setAppName("Devin Desktop");
    expect(readSyncSetting("destination.path")).toBe("devin-sync");
    __setMockIdeConfig({ "destination.path": "custom" });
    expect(readSyncSetting("destination.path")).toBe("custom");
  });
});

describe("extension builtins and lock recovery", () => {
  afterEach(() => {
    __setAppName("Cursor");
  });

  it("treats windsurf and devin publishers as builtin only inside Devin", () => {
    __setAppName("Cursor");
    expect(isLikelyProductBuiltinId("windsurf.base")).toBe(false);
    __setAppName("Devin");
    expect(isLikelyProductBuiltinId("windsurf.base")).toBe(true);
    expect(isLikelyProductBuiltinId("devin.desktop")).toBe(true);
    expect(isLikelyProductBuiltinId("codeium.ext")).toBe(false);
  });

  it("refuses to close Devin and Windsurf", () => {
    expect(isHostIdeProcess("Devin.exe", "C:\\Devin\\Devin.exe")).toBe(true);
    expect(isHostIdeProcess("Windsurf.exe", "C:\\Windsurf\\Windsurf.exe")).toBe(true);
  });
});

describe("Devin save and restore", () => {
  const previousEnv = {
    APPDATA: process.env.APPDATA,
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
  };
  let root = "";

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-roundtrip-"));
    const home = path.join(root, "home");
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
    __setAppName("Devin");
    __setMockIdeConfig({});
  });

  afterEach(async () => {
    __setAppName("Cursor");
    __setMockIdeConfig({});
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
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("copies settings, hooks, agents, skills, and extensions, then writes them back", async () => {
    const layout = resolveDevinLayout();
    const settings = '{"editor.fontSize":14}\n';
    const hooks = '{"hooks":[]}\n';
    const agentBody = "# reviewer\n";
    const skillBody = "# demo skill\n";
    const dotSkillBody = "# dot skill\n";
    const codeiumSkillBody = "# codeium skill\n";
    const extensions = '[{"id":"demo.pack","version":"1.0.0","source":"vsix","package":"vsix/sample.vsix"}]\n';
    const vsix = Buffer.from("PK\u0003\u0004demo-vsix");
    const localRule = "# stay local\n";

    const agentConfig = '{"theme_mode":"dark","shell":{"setup_complete":true}}\n';
    const hookScript = "Write-Output hook\n";
    const globalRule = "# global rule\n";
    const dotAgentsSkillBody = "# unity skill\n";
    const skillLock = '{"version":3}\n';

    const files: Array<[string, string | Buffer]> = [
      [path.join(layout.ideUser, "settings.json"), settings],
      [path.join(layout.ideUser, "extensions.json"), extensions],
      [path.join(layout.ideUser, "vsix", "sample.vsix"), vsix],
      [path.join(layout.agentDir, "hooks.v1.json"), hooks],
      [path.join(layout.agentDir, "config.json"), agentConfig],
      [path.join(layout.agentDir, "hooks", "stop-check.ps1"), hookScript],
      [path.join(layout.agentDir, "agents", "reviewer.md"), agentBody],
      [path.join(layout.agentDir, "rules", "style.md"), localRule],
      [path.join(layout.agentDir, "skills", "demo", "SKILL.md"), skillBody],
      [path.join(layout.dotDevin, "skills", "dot-demo", "SKILL.md"), dotSkillBody],
      [path.join(layout.dotDevin, "rules", "core-directives.md"), globalRule],
      [path.join(layout.codeium, "windsurf", "skills", "legacy", "SKILL.md"), codeiumSkillBody],
      [path.join(layout.dotAgents, "skills", "unity-cli", "SKILL.md"), dotAgentsSkillBody],
      [path.join(layout.dotAgents, ".skill-lock.json"), skillLock],
    ];
    for (const [filePath, content] of files) {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, content);
    }

    const clone = path.join(root, "clone");
    await copyCursorToClone({
      clonePath: clone,
      basePath: "devin-sync",
      profileName: "default",
    });

    const cloneBase = path.join(clone, "devin-sync");
    const cloneKeys = [
      "devin-ide/settings.json",
      "devin-ide/extensions.json",
      "devin-ide/vsix/sample.vsix",
      "devin-agent/hooks.v1.json",
      "devin-agent/config.json",
      "devin-agent/hooks/stop-check.ps1",
      "devin-agent/agents/reviewer.md",
      "devin-agent/skills/demo/SKILL.md",
      "dot-devin/skills/dot-demo/SKILL.md",
      "dot-devin/rules/core-directives.md",
      "codeium-legacy/windsurf/skills/legacy/SKILL.md",
      "dot-agents/skills/unity-cli/SKILL.md",
      "dot-agents/.skill-lock.json",
    ];
    for (const key of cloneKeys) {
      await fs.access(path.join(cloneBase, ...key.split("/")));
    }
    await expect(fs.access(path.join(cloneBase, "devin-agent", "rules", "style.md"))).rejects.toThrow();
    expect(await fs.readFile(path.join(cloneBase, "devin-ide", "settings.json"), "utf8")).toBe(settings);
    const manifest = JSON.parse(await fs.readFile(path.join(cloneBase, "manifest.json"), "utf8")) as {
      host?: string;
    };
    expect(manifest.host).toBe("devin");

    const skillDir = path.join(layout.agentDir, "skills", "demo");
    await fs.rm(path.join(skillDir, "SKILL.md"));
    await fs.writeFile(path.join(skillDir, "extra.txt"), "local-only");
    const localRulePath = path.join(layout.agentDir, "rules", "style.md");
    for (const [filePath] of files) {
      if (filePath.startsWith(skillDir) || filePath === localRulePath) {
        continue;
      }
      await fs.rm(filePath);
    }

    const storage = path.join(root, "storage");
    await fs.mkdir(storage);
    const plan = await planCloneToCursor(clone, "devin-sync");
    expect(plan.filesToWrite.map((file) => file.syncKey).sort()).toEqual(
      [
        "devin-ide/settings.json",
        "devin-ide/extensions.json",
        "devin-ide/vsix/sample.vsix",
        "devin-agent/hooks.v1.json",
        "devin-agent/config.json",
        "devin-agent/hooks/stop-check.ps1",
        "devin-agent/agents/reviewer.md",
        "devin-agent/skills/demo/SKILL.md",
        "dot-devin/skills/dot-demo/SKILL.md",
        "dot-devin/rules/core-directives.md",
        "codeium-legacy/windsurf/skills/legacy/SKILL.md",
        "dot-agents/skills/unity-cli/SKILL.md",
        "dot-agents/.skill-lock.json",
      ].sort()
    );
    expect(plan.skillReplace).toEqual(
      expect.arrayContaining([
        "devin-agent/skills/demo",
        "dot-devin/skills/dot-demo",
        "codeium-legacy/windsurf/skills/legacy",
        "dot-agents/skills/unity-cli",
      ])
    );
    await applyCloneToCursor(
      { globalStorageUri: { fsPath: storage } } as import("vscode").ExtensionContext,
      plan
    );

    expect(await fs.readFile(path.join(layout.ideUser, "settings.json"), "utf8")).toBe(settings);
    expect(await fs.readFile(path.join(layout.ideUser, "extensions.json"), "utf8")).toBe(extensions);
    expect(await fs.readFile(path.join(layout.ideUser, "vsix", "sample.vsix"))).toEqual(vsix);
    expect(privateVsixRoot().packageRoot).toBe(layout.ideUser);
    expect(
      await fs.readFile(path.join(privateVsixRoot().packageRoot, "vsix", "sample.vsix"))
    ).toEqual(vsix);
    expect(await fs.readFile(path.join(layout.agentDir, "hooks.v1.json"), "utf8")).toBe(hooks);
    expect(await fs.readFile(path.join(layout.agentDir, "agents", "reviewer.md"), "utf8")).toBe(agentBody);
    expect(await fs.readFile(path.join(layout.agentDir, "rules", "style.md"), "utf8")).toBe(localRule);
    expect(await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8")).toBe(skillBody);
    await expect(fs.access(path.join(skillDir, "extra.txt"))).rejects.toThrow();
    expect((await fs.stat(skillDir)).isDirectory()).toBe(true);
    expect(
      await fs.readFile(path.join(layout.dotDevin, "skills", "dot-demo", "SKILL.md"), "utf8")
    ).toBe(dotSkillBody);
    expect(
      await fs.readFile(
        path.join(layout.codeium, "windsurf", "skills", "legacy", "SKILL.md"),
        "utf8"
      )
    ).toBe(codeiumSkillBody);
    const restoredConfig = JSON.parse(
      await fs.readFile(path.join(layout.agentDir, "config.json"), "utf8")
    ) as Record<string, unknown>;
    expect(restoredConfig["theme_mode"]).toBe("dark");
    expect("shell" in restoredConfig).toBe(false);
    const cloneConfig = JSON.parse(
      await fs.readFile(path.join(cloneBase, "devin-agent", "config.json"), "utf8")
    ) as Record<string, unknown>;
    expect("shell" in cloneConfig).toBe(false);
    expect(cloneConfig["theme_mode"]).toBe("dark");
    expect(
      await fs.readFile(path.join(layout.agentDir, "hooks", "stop-check.ps1"), "utf8")
    ).toBe(hookScript);
    expect(
      await fs.readFile(path.join(layout.dotDevin, "rules", "core-directives.md"), "utf8")
    ).toBe(globalRule);
    expect(
      await fs.readFile(path.join(layout.dotAgents, "skills", "unity-cli", "SKILL.md"), "utf8")
    ).toBe(dotAgentsSkillBody);
    expect(await fs.readFile(path.join(layout.dotAgents, ".skill-lock.json"), "utf8")).toBe(skillLock);
  });
});
