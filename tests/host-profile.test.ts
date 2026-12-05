import { describe, expect, it, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { devinChatWriteAllowed } from "../src/devin-chat-schema.js";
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
  });
});

describe("manifest host", () => {
  it("lets Cursor continue a manifest that has no host and stops Devin", () => {
    const manifest = {
      schemaVersion: 1 as const,
      syncProfileName: "default",
      createdAt: "2020-01-01T00:00:00.000Z",
      sourceMachineId: "m",
      sourceOS: "win32" as const,
      files: {},
    };
    expect(manifestHostBlockReason(manifest, "cursor")).toBeUndefined();
    expect(manifestHostBlockReason(manifest, "devin")).toMatch(/Cursor backup/);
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
    expect(skillFolderPrefix("devin-agent/skills/demo/skill-snapshot/x")).toBeUndefined();
  });
});

describe("Devin chat gate", () => {
  it("refuses every schema until one is recognized", () => {
    expect(devinChatWriteAllowed(undefined)).toBe(false);
    expect(devinChatWriteAllowed(1.5)).toBe(false);
    expect(devinChatWriteAllowed(20)).toBe(false);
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

  it("copies settings, rules, skills, and extensions, then writes them back", async () => {
    const layout = resolveDevinLayout();
    const settings = '{"editor.fontSize":14}\n';
    const agentRule = "# agent rule\n";
    const globalRules = "# global rules\n";
    const dotRule = "# dot rule\n";
    const dotGlobal = "# dot global\n";
    const skillBody = "# demo skill\n";
    const dotSkillBody = "# dot skill\n";
    const codeiumSkillBody = "# codeium skill\n";
    const extensions = '[{"id":"demo.pack","version":"1.0.0","source":"vsix","package":"vsix/sample.vsix"}]\n';
    const vsix = Buffer.from("PK\u0003\u0004demo-vsix");

    const files: Array<[string, string | Buffer]> = [
      [path.join(layout.ideUser, "settings.json"), settings],
      [path.join(layout.ideUser, "extensions.json"), extensions],
      [path.join(layout.ideUser, "vsix", "sample.vsix"), vsix],
      [path.join(layout.agentDir, "rules", "style.md"), agentRule],
      [path.join(layout.agentDir, "global_rules.md"), globalRules],
      [path.join(layout.dotDevin, "rules", "local.md"), dotRule],
      [path.join(layout.dotDevin, "global_rules.md"), dotGlobal],
      [path.join(layout.agentDir, "skills", "demo", "SKILL.md"), skillBody],
      [path.join(layout.dotDevin, "skills", "dot-demo", "SKILL.md"), dotSkillBody],
      [path.join(layout.codeium, "windsurf", "skills", "legacy", "SKILL.md"), codeiumSkillBody],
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
      "devin-agent/rules/style.md",
      "devin-agent/global_rules.md",
      "dot-devin/rules/local.md",
      "dot-devin/global_rules.md",
      "devin-agent/skills/demo/SKILL.md",
      "dot-devin/skills/dot-demo/SKILL.md",
      "codeium-legacy/windsurf/skills/legacy/SKILL.md",
    ];
    for (const key of cloneKeys) {
      await fs.access(path.join(cloneBase, ...key.split("/")));
    }
    expect(await fs.readFile(path.join(cloneBase, "devin-ide", "settings.json"), "utf8")).toBe(settings);
    const manifest = JSON.parse(await fs.readFile(path.join(cloneBase, "manifest.json"), "utf8")) as {
      host?: string;
    };
    expect(manifest.host).toBe("devin");

    const skillDir = path.join(layout.agentDir, "skills", "demo");
    await fs.rm(path.join(skillDir, "SKILL.md"));
    await fs.writeFile(path.join(skillDir, "extra.txt"), "local-only");
    for (const [filePath] of files) {
      if (filePath.startsWith(skillDir)) {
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
        "devin-agent/rules/style.md",
        "devin-agent/global_rules.md",
        "dot-devin/rules/local.md",
        "dot-devin/global_rules.md",
        "devin-agent/skills/demo/SKILL.md",
        "dot-devin/skills/dot-demo/SKILL.md",
        "codeium-legacy/windsurf/skills/legacy/SKILL.md",
      ].sort()
    );
    expect(plan.skillReplace).toEqual(
      expect.arrayContaining([
        "devin-agent/skills/demo",
        "dot-devin/skills/dot-demo",
        "codeium-legacy/windsurf/skills/legacy",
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
    expect(await fs.readFile(path.join(layout.agentDir, "rules", "style.md"), "utf8")).toBe(agentRule);
    expect(await fs.readFile(path.join(layout.agentDir, "global_rules.md"), "utf8")).toBe(globalRules);
    expect(await fs.readFile(path.join(layout.dotDevin, "rules", "local.md"), "utf8")).toBe(dotRule);
    expect(await fs.readFile(path.join(layout.dotDevin, "global_rules.md"), "utf8")).toBe(dotGlobal);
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
  });
});
