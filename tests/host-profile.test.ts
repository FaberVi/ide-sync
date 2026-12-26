import { Buffer } from "node:buffer";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

// node:os exports are frozen ESM bindings (vi.spyOn cannot replace
// them). Tests that simulate a foreign platform pin the homedir
// sources through this holder instead; empty means "use the real OS".
const osHomeHolder = vi.hoisted(() => ({ homedir: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    homedir: () => osHomeHolder.homedir || actual.homedir(),
    userInfo: () =>
      osHomeHolder.homedir
        ? { ...actual.userInfo(), homedir: osHomeHolder.homedir }
        : actual.userInfo(),
  };
});

import { detectSyncHost } from "../src/host-kind.js";
import {
  antigravitySkillDirectories,
  enumerateActiveHostWithCompleteness,
  enumerateAntigravityEntries,
  enumerateDevinEntries,
  enumerateDevinEntriesWithCompleteness,
  extensionListSyncKey,
  installedExtensionsManifestPath,
  isAntigravitySyncExcluded,
  isBlockedAntigravitySyncKey,
  isDevinSyncExcluded,
  isBlockedDevinSyncKey,
  parseAntigravityScopedPath,
  parseDevinScopedPath,
  privateVsixRoot,
  chooseDevinAgentDir,
  resolveAntigravityLayout,
  resolveDevinLayout,
  devinSkillDirectories,
  DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
  type AntigravityLayout,
  type DevinLayout,
} from "../src/host-profile.js";
import { enumerateAntigravityEntriesWithCompleteness } from "../src/host-antigravity.js";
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

describe("enumerateActiveHostWithCompleteness wrappers", () => {
  let homeTmp = "";
  const previousEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    homeTmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-hostwrap-"));
    for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME"]) {
      previousEnv[key] = process.env[key];
    }
    process.env.HOME = homeTmp;
    process.env.USERPROFILE = homeTmp;
    process.env.APPDATA = path.join(homeTmp, "AppData", "Roaming");
    process.env.LOCALAPPDATA = path.join(homeTmp, "AppData", "Local");
    delete process.env.XDG_CONFIG_HOME;
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await fs.rm(homeTmp, { recursive: true, force: true }).catch(() => {});
  });

  it("Devin with no profile dirs reports absent prefixes, not incompleteness", async () => {
    __setAppName("Devin");
    const result = await enumerateActiveHostWithCompleteness();
    expect(result.entries).toEqual([]);
    expect(result.incompleteDirs).toEqual([]);
    expect(result.absentPrefixes?.length).toBeGreaterThan(0);
  });

  it("Antigravity with no profile dirs reports absent prefixes, not incompleteness", async () => {
    __setAppName("Antigravity IDE");
    const result = await enumerateActiveHostWithCompleteness();
    expect(result.entries).toEqual([]);
    expect(result.incompleteDirs).toEqual([]);
    expect(result.absentPrefixes?.length).toBeGreaterThan(0);
  });

  it("unsupported host reports incompleteness instead of a legitimately empty profile", async () => {
    __setAppName("Visual Studio Code");
    const result = await enumerateActiveHostWithCompleteness();
    expect(result.entries).toEqual([]);
    expect(result.incompleteDirs).toEqual(["(unsupported-host)"]);
    expect(result.absentPrefixes).toEqual([]);
  });
});

describe("host detection", () => {
  it("treats Devin and Windsurf as Devin even when the name also contains cursor", () => {
    expect(detectSyncHost("Devin Desktop")).toBe("devin");
    expect(detectSyncHost("Windsurf")).toBe("devin");
    expect(detectSyncHost("Cursor Dev")).toBe("cursor");
    expect(detectSyncHost("Grok Build")).toBe("cursor");
    expect(detectSyncHost("Visual Studio Code")).toBe("unsupported");
    expect(detectSyncHost("Antigravity IDE")).toBe("antigravity");
    expect(detectSyncHost("Antigravity")).toBe("antigravity");
    expect(detectSyncHost("antigravity IDE")).toBe("antigravity");
  });
});

describe("Devin layout", () => {
  it("keeps Windows IDE User and agent config as children of APPDATA", () => {
    const layout = resolveDevinLayout("win32", {
      APPDATA: "C:\\Users\\me\\AppData\\Roaming",
      USERPROFILE: "C:\\Users\\me",
    });
    expect(layout.ideUser).toBe(
      path.win32.join("C:\\Users\\me\\AppData\\Roaming", "Devin", "User")
    );
    expect(layout.agentDir).toBe(
      path.win32.join("C:\\Users\\me\\AppData\\Roaming", "devin")
    );
    expect(layout.ideUser.startsWith(layout.agentDir + path.sep) || layout.agentDir.startsWith(layout.ideUser)).toBe(false);
  });

  it("uses Library for the macOS IDE and ~/.config/devin for the agent", () => {
    const layout = resolveDevinLayout("darwin", { HOME: "/Users/me" });
    expect(layout.ideUser).toBe(path.posix.join("/Users/me", "Library", "Application Support", "Devin", "User"));
    expect(layout.agentDir).toBe(path.posix.join("/Users/me", ".config", "devin"));
  });

  it("keeps Linux IDE and agent directories distinct", () => {
    const layout = resolveDevinLayout("linux", { HOME: "/home/me" });
    expect(layout.ideUser).toBe(path.posix.join("/home/me", ".config", "Devin", "User"));
    expect(layout.agentDir).toBe(path.posix.join("/home/me", ".config", "devin"));
  });

  it("honors XDG_CONFIG_HOME for the Linux IDE User folder", () => {
    // Devin Desktop is a VS Code fork: its user-data parent on Linux is
    // $XDG_CONFIG_HOME (VS Code getDefaultUserDataPath), like Cursor and
    // Antigravity already do here. The agent dir does NOT blindly follow
    // XDG (undocumented backend behavior): resolveDevinLayout probes which
    // candidate exists on disk. With neither /xdg/devin nor
    // ~/.config/devin present (the case here), the legacy home-based
    // default remains.
    const layout = resolveDevinLayout("linux", {
      HOME: "/home/me",
      XDG_CONFIG_HOME: "/xdg",
    });
    expect(layout.ideUser).toBe(path.posix.join("/xdg", "Devin", "User"));
    expect(layout.agentDir).toBe(path.posix.join("/home/me", ".config", "devin"));
  });

  it("chooseDevinAgentDir prefers the candidate that exists (XDG first)", () => {
    const xdg = "/xdg/devin";
    const home = "/home/me/.config/devin";
    const only = (present: string) => (p: string) => p === present;
    const none = () => false;
    const both = () => true;
    expect(chooseDevinAgentDir(xdg, home, only(xdg))).toBe(xdg);
    expect(chooseDevinAgentDir(xdg, home, only(home))).toBe(home);
    expect(chooseDevinAgentDir(xdg, home, both)).toBe(xdg);
    expect(chooseDevinAgentDir(xdg, home, none)).toBe(home);
    // Identical candidates (XDG unset): no probing needed.
    expect(chooseDevinAgentDir(home, home, none)).toBe(home);
  });

  it.skipIf(process.platform !== "linux")(
    "resolveDevinLayout probes the agent dir candidates on disk",
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-devin-xdg-"));
      try {
        const home = path.join(root, "home");
        const xdg = path.join(root, "xdg");
        const env = { HOME: home, XDG_CONFIG_HOME: xdg };
        // Neither candidate exists: legacy home-based default.
        expect(resolveDevinLayout("linux", env).agentDir).toBe(
          path.join(home, ".config", "devin")
        );
        // Only the XDG candidate exists: the backend followed XDG.
        await fs.mkdir(path.join(xdg, "devin"), { recursive: true });
        expect(resolveDevinLayout("linux", env).agentDir).toBe(
          path.join(xdg, "devin")
        );
        // Only the home candidate exists: home-based backend.
        await fs.rm(path.join(xdg, "devin"), { recursive: true, force: true });
        await fs.mkdir(path.join(home, ".config", "devin"), { recursive: true });
        expect(resolveDevinLayout("linux", env).agentDir).toBe(
          path.join(home, ".config", "devin")
        );
        // Both exist: XDG (fresher config home) wins.
        await fs.mkdir(path.join(xdg, "devin"), { recursive: true });
        expect(resolveDevinLayout("linux", env).agentDir).toBe(
          path.join(xdg, "devin")
        );
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  );

  it("ignores a relative XDG_CONFIG_HOME on Linux", () => {
    const layout = resolveDevinLayout("linux", {
      HOME: "/home/me",
      XDG_CONFIG_HOME: "relative/xdg",
    });
    expect(layout.ideUser).toBe(path.posix.join("/home/me", ".config", "Devin", "User"));
  });

  it("rejects drive-less rooted USERPROFILE/APPDATA on win32", () => {
    // Pin the OS homedir sources to a win32-usable absolute path: on a
    // POSIX test host the real homedir is rejected by win32 path rules
    // and resolution throws instead of asserting.
    osHomeHolder.homedir = "C:\\Users\\me";
    try {
      const layout = resolveDevinLayout("win32", {
        USERPROFILE: "\\Users\\me",
        APPDATA: "\\Roaming",
      });
      expect(layout.dotDevin).not.toBe(path.win32.join("\\Users\\me", ".devin"));
      expect(layout.ideUser).not.toBe(
        path.win32.join("\\Roaming", "Devin", "User")
      );
      expect(layout.dotDevin.startsWith("\\\\")).toBe(false);
      expect(layout.dotDevin.startsWith("\\Users")).toBe(false);
      expect(layout.dotDevin).toBe(path.win32.join("C:\\Users\\me", ".devin"));
    } finally {
      osHomeHolder.homedir = "";
    }
  });

  it("lists every Devin skill directory for a layout", () => {
    const layout = resolveDevinLayout("linux", { HOME: "/home/me" });
    expect(devinSkillDirectories(layout)).toEqual([
      path.posix.join("/home/me", ".config", "devin", "skills"),
      path.posix.join("/home/me", ".devin", "skills"),
      path.posix.join("/home/me", ".codeium", "windsurf", "skills"),
      path.posix.join("/home/me", ".agents", "skills"),
    ]);
  });
});

describe("Antigravity layout", () => {
  it("keeps Windows IDE User under APPDATA\\Antigravity IDE and extensions under .antigravity-ide", () => {
    const layout = resolveAntigravityLayout("win32", {
      APPDATA: "C:\\Users\\me\\AppData\\Roaming",
      USERPROFILE: "C:\\Users\\me",
    });
    expect(layout.ideUser).toBe(
      path.win32.join("C:\\Users\\me\\AppData\\Roaming", "Antigravity IDE", "User")
    );
    expect(layout.geminiConfig).toBe(path.win32.join("C:\\Users\\me", ".gemini", "config"));
    expect(layout.geminiRoot).toBe(path.win32.join("C:\\Users\\me", ".gemini"));
    expect(layout.installedExtensionsManifest).toBe(
      path.win32.join("C:\\Users\\me", ".antigravity-ide", "extensions", "extensions.json")
    );
  });

  it("uses Library on macOS and XDG_CONFIG_HOME on Linux", () => {
    const mac = resolveAntigravityLayout("darwin", { HOME: "/Users/me" });
    expect(mac.ideUser).toBe(
      path.posix.join("/Users/me", "Library", "Application Support", "Antigravity IDE", "User")
    );
    const linux = resolveAntigravityLayout("linux", {
      HOME: "/home/me",
      XDG_CONFIG_HOME: "/xdg",
    });
    expect(linux.ideUser).toBe(path.posix.join("/xdg", "Antigravity IDE", "User"));
    const linuxDefault = resolveAntigravityLayout("linux", { HOME: "/home/me" });
    expect(linuxDefault.ideUser).toBe(
      path.posix.join("/home/me", ".config", "Antigravity IDE", "User")
    );
  });

  it("rejects relative env roots instead of resolving under cwd", () => {
    // A relative HOME is never used as a root: with the OS homedir
    // pinned to a platform-valid absolute path the assertions always
    // run (no silent pass when resolution fails closed).
    osHomeHolder.homedir = "/home/me";
    try {
      const layout = resolveAntigravityLayout("linux", {
        HOME: "relative/home",
        XDG_CONFIG_HOME: "relative/xdg",
      });
      expect(layout.geminiConfig).not.toContain("relative/home");
      expect(layout.ideUser).not.toContain("relative/xdg");
      expect(layout.ideUser).not.toBe(path.posix.join("Antigravity IDE", "User"));
      expect(layout.ideUser).toBe(
        path.posix.join("/home/me", ".config", "Antigravity IDE", "User")
      );
    } finally {
      osHomeHolder.homedir = "";
    }
  });

  it("rejects drive-less rooted USERPROFILE/APPDATA on win32", () => {
    osHomeHolder.homedir = "C:\\Users\\me";
    try {
      const layout = resolveAntigravityLayout("win32", {
        USERPROFILE: "\\Users\\me",
        APPDATA: "\\Roaming",
      });
      expect(layout.geminiRoot).not.toBe(path.win32.join("\\Users\\me", ".gemini"));
      expect(layout.ideUser).not.toBe(
        path.win32.join("\\Roaming", "Antigravity IDE", "User")
      );
      expect(layout.geminiRoot.startsWith("\\Users")).toBe(false);
      expect(layout.geminiRoot).toBe(path.win32.join("C:\\Users\\me", ".gemini"));
    } finally {
      osHomeHolder.homedir = "";
    }
  });

  it("derives the legacy (pre-2.0) Antigravity User folder per platform", () => {
    const win = resolveAntigravityLayout("win32", {
      APPDATA: "C:\\Users\\me\\AppData\\Roaming",
      USERPROFILE: "C:\\Users\\me",
    });
    expect(win.legacyIdeUser).toBe(
      path.win32.join("C:\\Users\\me\\AppData\\Roaming", "Antigravity", "User")
    );
    const mac = resolveAntigravityLayout("darwin", { HOME: "/Users/me" });
    expect(mac.legacyIdeUser).toBe(
      path.posix.join("/Users/me", "Library", "Application Support", "Antigravity", "User")
    );
    const linux = resolveAntigravityLayout("linux", {
      HOME: "/home/me",
      XDG_CONFIG_HOME: "/xdg",
    });
    expect(linux.legacyIdeUser).toBe(
      path.posix.join("/xdg", "Antigravity", "User")
    );
  });

  it("reads skills only from ~/.gemini/config/skills and ~/.agents/skills", () => {
    const layout = resolveAntigravityLayout("linux", { HOME: "/home/me" });
    expect(antigravitySkillDirectories(layout)).toEqual([
      path.posix.join("/home/me", ".gemini", "config", "skills"),
      path.posix.join("/home/me", ".agents", "skills"),
    ]);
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

  it("enumerates rules, config, hook scripts, global rules memory, and dot-agents skills", async () => {
    const writes: Array<[string, string]> = [
      [path.join(layout.dotDevin, "rules", "core.md"), "rule"],
      [path.join(layout.dotDevin, "plans", "plan-a.md"), "plan"],
      [path.join(layout.agentDir, "config.json"), "{}"],
      [path.join(layout.agentDir, "hooks", "stop-check.ps1"), "hook"],
      [path.join(layout.codeium, "windsurf", "memories", "global_rules.md"), "mem"],
      [path.join(layout.codeium, "windsurf", "memories", "7e47a422.pb"), "pb"],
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
        "agent:config.json",
        "agent:hooks/**",
        "codeium:windsurf/memories/global_rules.md",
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
      "dot-devin/rules/core.md",
    ]);
  });

  it("skips a legacy skill junction whose target is enumerated through dot-agents", async () => {
    const target = path.join(layout.dotAgents, "skills", "unity-cli");
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "SKILL.md"), "skill");
    const legacySkills = path.join(layout.codeium, "windsurf", "skills");
    await fs.mkdir(legacySkills, { recursive: true });
    await fs.symlink(
      target,
      path.join(legacySkills, "unity-cli"),
      process.platform === "win32" ? "junction" : "dir"
    );

    const result = await enumerateDevinEntriesWithCompleteness({
      layout,
      patterns: ["codeium:windsurf/skills/**", "dotagents:skills/**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });

    expect(result.incompleteDirs).toEqual([]);
    expect(result.entries.map((entry) => entry.relativeSyncKey)).toEqual([
      "dot-agents/skills/unity-cli/SKILL.md",
    ]);
  });

  it("matches internal targets when the dot-agents root itself is a junction", async () => {
    const realDotAgents = path.join(root, "real-dotagents");
    const target = path.join(realDotAgents, "skills", "unity-cli");
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "SKILL.md"), "skill");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await fs.symlink(realDotAgents, layout.dotAgents, linkType);
    const legacySkills = path.join(layout.codeium, "windsurf", "skills");
    await fs.mkdir(legacySkills, { recursive: true });
    await fs.symlink(
      path.join(layout.dotAgents, "skills", "unity-cli"),
      path.join(legacySkills, "unity-cli"),
      linkType
    );

    const result = await enumerateDevinEntriesWithCompleteness({
      layout,
      patterns: ["codeium:windsurf/skills/**", "dotagents:skills/**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });

    expect(result.incompleteDirs).toEqual([]);
    expect(result.entries.map((entry) => entry.relativeSyncKey)).toEqual([
      "dot-agents/skills/unity-cli/SKILL.md",
    ]);
  });

  it("skips a dangling legacy skill junction aimed inside dot-agents", async () => {
    const legacySkills = path.join(layout.codeium, "windsurf", "skills");
    await fs.mkdir(legacySkills, { recursive: true });
    await fs.symlink(
      path.join(layout.dotAgents, "skills", "unity-cli"),
      path.join(legacySkills, "unity-cli"),
      process.platform === "win32" ? "junction" : "dir"
    );

    const result = await enumerateDevinEntriesWithCompleteness({
      layout,
      patterns: ["codeium:windsurf/skills/**", "dotagents:skills/**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });

    expect(result.incompleteDirs).toEqual([]);
    expect(result.entries).toEqual([]);
  });

  it("still marks a legacy skill junction outside the sync trees incomplete", async () => {
    const outside = path.join(root, "outside-skill");
    await fs.mkdir(outside, { recursive: true });
    const legacySkills = path.join(layout.codeium, "windsurf", "skills");
    await fs.mkdir(legacySkills, { recursive: true });
    const link = path.join(legacySkills, "unity-cli");
    await fs.symlink(outside, link, process.platform === "win32" ? "junction" : "dir");

    const result = await enumerateDevinEntriesWithCompleteness({
      layout,
      patterns: ["codeium:windsurf/skills/**", "dotagents:skills/**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });

    expect(result.incompleteDirs).toContain(link);
    expect(result.entries).toEqual([]);
  });

  it("marks a symlinked tree root aimed outside the sync trees incomplete", async () => {
    const outside = path.join(root, "outside-skills");
    await fs.mkdir(path.join(outside, "unity-cli"), { recursive: true });
    await fs.writeFile(path.join(outside, "unity-cli", "SKILL.md"), "skill");
    await fs.mkdir(layout.dotAgents, { recursive: true });
    await fs.symlink(
      outside,
      path.join(layout.dotAgents, "skills"),
      process.platform === "win32" ? "junction" : "dir"
    );

    const result = await enumerateDevinEntriesWithCompleteness({
      layout,
      patterns: ["dotagents:skills/**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });

    expect(result.incompleteDirs).toContain(path.join(layout.dotAgents, "skills"));
    expect(result.entries).toEqual([]);
  });

  it("marks a symlinked tree root aimed inside a scope root but outside published trees incomplete", async () => {
    const unpublished = path.join(layout.dotAgents, "skills-archive");
    await fs.mkdir(path.join(unpublished, "unity-cli"), { recursive: true });
    await fs.writeFile(path.join(unpublished, "unity-cli", "SKILL.md"), "skill");
    await fs.mkdir(layout.dotAgents, { recursive: true });
    await fs.symlink(
      unpublished,
      path.join(layout.dotAgents, "skills"),
      process.platform === "win32" ? "junction" : "dir"
    );

    const result = await enumerateDevinEntriesWithCompleteness({
      layout,
      patterns: ["dotagents:skills/**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });

    expect(result.incompleteDirs).toContain(path.join(layout.dotAgents, "skills"));
    expect(result.entries).toEqual([]);
  });

  it("accepts a symlinked tree root whose target a walked tree already publishes", async () => {
    const agentSkills = path.join(layout.agentDir, "skills");
    await fs.mkdir(path.join(agentSkills, "unity-cli"), { recursive: true });
    await fs.writeFile(path.join(agentSkills, "unity-cli", "SKILL.md"), "skill");
    await fs.mkdir(layout.dotAgents, { recursive: true });
    await fs.symlink(
      agentSkills,
      path.join(layout.dotAgents, "skills"),
      process.platform === "win32" ? "junction" : "dir"
    );

    const result = await enumerateDevinEntriesWithCompleteness({
      layout,
      patterns: ["agent:skills/**", "dotagents:skills/**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });

    expect(result.incompleteDirs).toEqual([]);
    expect(result.entries.map((entry) => entry.relativeSyncKey)).toEqual([
      "devin-agent/skills/unity-cli/SKILL.md",
    ]);
  });

  it("marks a symlinked scoped file pattern incomplete instead of self-attesting", async () => {
    const outside = path.join(root, "outside-lock.json");
    await fs.writeFile(outside, "lock");
    await fs.mkdir(layout.dotAgents, { recursive: true });
    try {
      await fs.symlink(outside, path.join(layout.dotAgents, ".skill-lock.json"), "file");
    } catch {
      // File symlinks need a privilege Windows may not grant; junctions
      // cannot point at files, so this case is skippable there.
      return;
    }

    const result = await enumerateDevinEntriesWithCompleteness({
      layout,
      patterns: ["dotagents:.skill-lock.json"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });

    expect(result.incompleteDirs).toContain(path.join(layout.dotAgents, ".skill-lock.json"));
    expect(result.entries).toEqual([]);
  });

  it("classifies a dangling target through its real intermediate junction", async () => {
    const outside = path.join(root, "outside-redirect");
    await fs.mkdir(outside, { recursive: true });
    const redirect = path.join(layout.dotAgents, "skills", "redirect");
    await fs.mkdir(path.dirname(redirect), { recursive: true });
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await fs.symlink(outside, redirect, linkType);
    const legacySkills = path.join(layout.codeium, "windsurf", "skills");
    await fs.mkdir(legacySkills, { recursive: true });
    const link = path.join(legacySkills, "unity-cli");
    await fs.symlink(path.join(redirect, "missing-skill"), link, linkType);

    const result = await enumerateDevinEntriesWithCompleteness({
      layout,
      patterns: ["codeium:windsurf/skills/**", "dotagents:skills/**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });

    expect(result.incompleteDirs).toContain(link);
    expect(result.entries).toEqual([]);
  });

  it("classifies a target through a dangling intermediate junction too", async () => {
    const missingOutside = path.join(root, "missing-outside-redirect");
    const redirect = path.join(layout.dotAgents, "skills", "dangling-redirect");
    await fs.mkdir(path.dirname(redirect), { recursive: true });
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await fs.symlink(missingOutside, redirect, linkType);
    const legacySkills = path.join(layout.codeium, "windsurf", "skills");
    await fs.mkdir(legacySkills, { recursive: true });
    const link = path.join(legacySkills, "unity-cli");
    await fs.symlink(path.join(redirect, "missing-skill"), link, linkType);

    const result = await enumerateDevinEntriesWithCompleteness({
      layout,
      patterns: ["codeium:windsurf/skills/**", "dotagents:skills/**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });

    expect(result.incompleteDirs).toContain(link);
    expect(result.entries).toEqual([]);
  });

  it("marks a looping link chain incomplete", async () => {
    const loopA = path.join(layout.dotAgents, "skills", "loop-a");
    const loopB = path.join(layout.dotAgents, "skills", "loop-b");
    await fs.mkdir(path.dirname(loopA), { recursive: true });
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await fs.symlink(loopB, loopA, linkType);
    await fs.symlink(loopA, loopB, linkType);
    const legacySkills = path.join(layout.codeium, "windsurf", "skills");
    await fs.mkdir(legacySkills, { recursive: true });
    const link = path.join(legacySkills, "unity-cli");
    await fs.symlink(loopA, link, linkType);

    const result = await enumerateDevinEntriesWithCompleteness({
      layout,
      patterns: ["codeium:windsurf/skills/**", "dotagents:skills/**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });

    expect(result.incompleteDirs).toContain(link);
    expect(result.entries).toEqual([]);
  });

  it("does not treat a denied subtree inside a sync tree as published", async () => {
    const deniedTarget = path.join(layout.dotAgents, "skills", "node_modules", "pkg");
    await fs.mkdir(deniedTarget, { recursive: true });
    const legacySkills = path.join(layout.codeium, "windsurf", "skills");
    await fs.mkdir(legacySkills, { recursive: true });
    const link = path.join(legacySkills, "unity-cli");
    await fs.symlink(deniedTarget, link, process.platform === "win32" ? "junction" : "dir");

    const result = await enumerateDevinEntriesWithCompleteness({
      layout,
      patterns: ["codeium:windsurf/skills/**", "dotagents:skills/**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });

    expect(result.incompleteDirs).toContain(link);
    expect(result.entries).toEqual([]);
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
    const excluded = await enumerateDevinEntries({
      layout,
      patterns: ["agent:skills/**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
      excludeGlobs: ["skills/**"],
    });
    expect(excluded).toEqual([]);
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

  it.skipIf(process.platform === "linux")(
    "denies case-variant denied segments on case-folding platforms",
    () => {
      // Windows/macOS filesystems are case-insensitive: casing variants of
      // denied segments must not bypass the denylist (Antigravity parity).
      // On Linux HISTORY/NODE_MODULES are distinct legitimate names.
      expect(isDevinSyncExcluded("skills/HISTORY/state.json")).toBe(true);
      expect(isDevinSyncExcluded("skills/demo/Node_Modules/x.js")).toBe(true);
      expect(isBlockedDevinSyncKey("devin-agent/skills/HISTORY/state.json")).toBe(true);
    }
  );

  it.skipIf(process.platform !== "win32")(
    "denies trailing dot/space segment variants on win32 (trim parity)",
    () => {
      expect(isDevinSyncExcluded("skills/demo/node_modules./x.js")).toBe(true);
      expect(isDevinSyncExcluded("skills/HISTORY /state.json")).toBe(true);
      expect(isAntigravitySyncExcluded("Projects.JSON.")).toBe(true);
      expect(isAntigravitySyncExcluded("argv.json ")).toBe(true);
      expect(isAntigravitySyncExcluded("skills/node_modules./x.js")).toBe(true);
    }
  );

  it.skipIf(process.platform === "linux")(
    "skips case-variant denied trees during Devin enumeration",
    async () => {
    const writes: Array<[string, string]> = [
      [path.join(layout.agentDir, "skills", "HISTORY", "state.json"), "{}"],
      [path.join(layout.agentDir, "skills", "demo", "NODE_MODULES", "x.js"), "js"],
      [path.join(layout.agentDir, "skills", "demo", "SKILL.md"), "skill"],
    ];
    for (const [filePath, content] of writes) {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, content);
    }

    const entries = await enumerateDevinEntries({
      layout,
      patterns: ["agent:skills/**"],
      mcpEnabled: false,
      maxBytes: 512 * 1024,
    });
    expect(entries.map((entry) => entry.relativeSyncKey)).toEqual([
      "devin-agent/skills/demo/SKILL.md",
    ]);
  });
});

describe("Antigravity enumeration", () => {
  let root: string;
  let layout: AntigravityLayout;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-antigravity-"));
    layout = {
      ideUser: path.join(root, "User"),
      geminiConfig: path.join(root, ".gemini", "config"),
      geminiRoot: path.join(root, ".gemini"),
      dotAgents: path.join(root, ".agents"),
      antigravityHome: path.join(root, ".antigravity-ide"),
      installedExtensionsManifest: path.join(
        root,
        ".antigravity-ide",
        "extensions",
        "extensions.json"
      ),
    };
    const files: Array<[string, string]> = [
      [path.join(layout.ideUser, "settings.json"), "{}"],
      [path.join(layout.ideUser, "keybindings.json"), "[]"],
      [path.join(layout.ideUser, "snippets", "demo.code-snippets"), "{}"],
      [path.join(layout.ideUser, "extensions.json"), "[]"],
      [path.join(layout.ideUser, "vsix", "pkg.vsix"), "vsix-bytes"],
      [path.join(layout.ideUser, "globalStorage", "state.json"), "{}"],
      [path.join(layout.geminiConfig, "skills", "foo", "SKILL.md"), "# foo"],
      [path.join(layout.geminiConfig, "skills", "antigravity", "SKILL.md"), "# nested"],
      [path.join(layout.geminiConfig, "skills", "operations.json"), "{}"],
      [path.join(layout.geminiConfig, "rules", "style.md"), "# rules"],
      [path.join(layout.geminiConfig, "agents", "reviewer.md"), "# reviewer"],
      [path.join(layout.geminiConfig, "agents", "data.json"), "{}"],
      [path.join(layout.geminiConfig, "hooks.json"), "{}"],
      [path.join(layout.geminiConfig, "config.json"), "{}"],
      [path.join(layout.geminiConfig, "mcp_config.json"), "{}"],
      [path.join(layout.geminiConfig, "AGENTS.md"), "config agents"],
      [path.join(layout.geminiConfig, "projects", "local.json"), "{}"],
      [path.join(layout.geminiConfig, "plugins", "plug", "plugin.md"), "# plugin"],
      [path.join(layout.geminiRoot, "AGENTS.md"), "root agents"],
      [path.join(layout.geminiRoot, "GEMINI.md"), "gemini"],
      [path.join(layout.geminiRoot, "antigravity", "builtin", "skills", "x", "SKILL.md"), "# builtin"],
      [path.join(layout.dotAgents, "skills", "bar", "SKILL.md"), "# bar"],
      [path.join(layout.dotAgents, ".skill-lock.json"), "{}"],
    ];
    for (const [abs, content] of files) {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content);
    }
  });

  afterEach(async () => {
    __setAppName("Cursor");
    await fs.rm(root, { recursive: true, force: true });
  });

  it("honors user excludeGlobs during enumeration", async () => {
    const entries = await enumerateAntigravityEntries({
      layout,
      patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
      mcpEnabled: true,
      maxBytes: 1024 * 1024,
      excludeGlobs: ["rules/**", "hooks.json"],
    });
    const keys = entries.map((e) => e.relativeSyncKey);
    expect(keys).not.toContain("dot-gemini/rules/style.md");
    expect(keys).not.toContain("dot-gemini/hooks.json");
    expect(keys).toContain("dot-gemini/config.json");
  });

  it("enumerates editor, gemini config and cross-vendor agent files with MCP on", async () => {
    const entries = await enumerateAntigravityEntries({
      layout,
      patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
      mcpEnabled: true,
      maxBytes: 1024 * 1024,
    });
    expect(entries.map((e) => e.relativeSyncKey)).toEqual([
      "antigravity-user/extensions.json",
      "antigravity-user/keybindings.json",
      "antigravity-user/settings.json",
      "antigravity-user/snippets/demo.code-snippets",
      "antigravity-user/vsix/pkg.vsix",
      "dot-agents/.skill-lock.json",
      "dot-agents/skills/bar/SKILL.md",
      "dot-gemini-root/AGENTS.md",
      "dot-gemini-root/GEMINI.md",
      "dot-gemini/AGENTS.md",
      "dot-gemini/agents/reviewer.md",
      "dot-gemini/config.json",
      "dot-gemini/hooks.json",
      "dot-gemini/mcp_config.json",
      "dot-gemini/rules/style.md",
      "dot-gemini/skills/antigravity/SKILL.md",
      "dot-gemini/skills/foo/SKILL.md",
      "dot-gemini/skills/operations.json",
    ]);
  });

  it("keeps two AGENTS.md keys for distinct files and one when they are the same file", async () => {
    const distinct = await enumerateAntigravityEntries({
      layout,
      patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
      mcpEnabled: true,
      maxBytes: 1024 * 1024,
    });
    expect(
      distinct
        .map((entry) => entry.relativeSyncKey)
        .filter((key) => key.endsWith("/AGENTS.md"))
        .sort()
    ).toEqual(["dot-gemini-root/AGENTS.md", "dot-gemini/AGENTS.md"]);

    const configAgents = path.join(layout.geminiConfig, "AGENTS.md");
    const rootAgents = path.join(layout.geminiRoot, "AGENTS.md");
    await fs.rm(rootAgents);
    // Hard link, not symlink: realpath does not canonicalize hard-linked
    // paths, so only the dev+ino identity can collapse the pair. A symlinked
    // root file would never reach the dedupe (the link exemption drops it).
    await fs.link(configAgents, rootAgents);
    const sameFile = await enumerateAntigravityEntries({
      layout,
      patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
      mcpEnabled: true,
      maxBytes: 1024 * 1024,
    });
    // Deterministic survivor independent of locale collation: codepoint
    // order puts "dot-gemini-root/..." before "dot-gemini/...".
    expect(
      sameFile
        .map((entry) => entry.relativeSyncKey)
        .filter((key) => key.endsWith("/AGENTS.md"))
    ).toEqual(["dot-gemini-root/AGENTS.md"]);
  });

  it("reports incompleteness when only the legacy Antigravity layout exists", async () => {
    const legacyUser = path.join(root, "legacy", "Antigravity", "User");
    await fs.mkdir(legacyUser, { recursive: true });
    await fs.writeFile(path.join(legacyUser, "settings.json"), "{}");
    layout.legacyIdeUser = legacyUser;
    // Post-2.0 User folder absent (fixture created it; remove it).
    await fs.rm(layout.ideUser, { recursive: true, force: true });

    const result = await enumerateAntigravityEntriesWithCompleteness({
      layout,
      patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
      mcpEnabled: true,
      maxBytes: 1024 * 1024,
    });
    // Push fails closed on incomplete enumeration instead of publishing
    // an empty antigravity-user profile from a legacy-only machine.
    expect(result.incompleteDirs).toContain(legacyUser);
    expect(
      result.entries.some((entry) =>
        entry.relativeSyncKey.startsWith("antigravity-user/")
      )
    ).toBe(false);
  });

  it("stays complete when the post-2.0 User folder exists beside a legacy one", async () => {
    const legacyUser = path.join(root, "legacy", "Antigravity", "User");
    await fs.mkdir(legacyUser, { recursive: true });
    layout.legacyIdeUser = legacyUser;

    const result = await enumerateAntigravityEntriesWithCompleteness({
      layout,
      patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
      mcpEnabled: true,
      maxBytes: 1024 * 1024,
    });
    expect(result.incompleteDirs).not.toContain(legacyUser);
    expect(
      result.entries.some((entry) => entry.relativeSyncKey === "antigravity-user/settings.json")
    ).toBe(true);
  });

  it("stays complete when legacy snippets/vsix already migrated post-2.0", async () => {
    const legacyUser = path.join(root, "legacy", "Antigravity", "User");
    await fs.mkdir(path.join(legacyUser, "snippets"), { recursive: true });
    await fs.writeFile(path.join(legacyUser, "snippets", "demo.code-snippets"), "{}");
    await fs.mkdir(path.join(legacyUser, "vsix"), { recursive: true });
    await fs.writeFile(path.join(legacyUser, "vsix", "pkg.vsix"), "vsix-bytes");
    layout.legacyIdeUser = legacyUser;

    const result = await enumerateAntigravityEntriesWithCompleteness({
      layout,
      patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
      mcpEnabled: true,
      maxBytes: 1024 * 1024,
    });
    // Every legacy tree file has a post-2.0 counterpart: fully migrated.
    expect(result.incompleteDirs).not.toContain(legacyUser);
  });

  it("reports incompleteness when a legacy snippet was never migrated", async () => {
    const legacyUser = path.join(root, "legacy", "Antigravity", "User");
    await fs.mkdir(path.join(legacyUser, "snippets"), { recursive: true });
    await fs.writeFile(path.join(legacyUser, "snippets", "extra.code-snippets"), "{}");
    layout.legacyIdeUser = legacyUser;

    const result = await enumerateAntigravityEntriesWithCompleteness({
      layout,
      patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
      mcpEnabled: true,
      maxBytes: 1024 * 1024,
    });
    expect(result.incompleteDirs).toContain(legacyUser);
  });

  it("detects a case-variant legacy settings file (Settings.json)", async () => {
    const legacyUser = path.join(root, "legacy", "Antigravity", "User");
    await fs.mkdir(legacyUser, { recursive: true });
    await fs.writeFile(path.join(legacyUser, "Settings.json"), "{}");
    layout.legacyIdeUser = legacyUser;
    // Post-2.0 settings.json absent: the legacy counterpart probe must
    // match case-insensitively even on case-sensitive filesystems.
    await fs.rm(path.join(layout.ideUser, "settings.json"), { force: true });

    const result = await enumerateAntigravityEntriesWithCompleteness({
      layout,
      patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
      mcpEnabled: true,
      maxBytes: 1024 * 1024,
    });
    expect(result.incompleteDirs).toContain(legacyUser);
  });

  it("does not publish a hardlinked file from outside the roots", async () => {
    const foreign = path.join(root, "foreign-secret.txt");
    await fs.writeFile(foreign, "secret");
    const linked = path.join(layout.dotAgents, "skills", "bar", "extra.md");
    await fs.link(foreign, linked);

    const result = await enumerateAntigravityEntriesWithCompleteness({
      layout,
      patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
      mcpEnabled: true,
      maxBytes: 1024 * 1024,
    });
    expect(
      result.entries.some(
        (entry) => entry.relativeSyncKey === "dot-agents/skills/bar/extra.md"
      )
    ).toBe(false);
    expect(result.incompleteDirs).toContain(linked);
  });

  it("does not publish ~/.gemini/config files under dot-gemini-root", async () => {
    const entries = await enumerateAntigravityEntries({
      layout,
      patterns: [
        ...DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
        "geminiroot:config/AGENTS.md",
        "geminiroot:config/**",
      ],
      mcpEnabled: false,
      maxBytes: 1024 * 1024,
    });
    const keys = entries.map((entry) => entry.relativeSyncKey);
    expect(keys).not.toContain("dot-gemini-root/config/AGENTS.md");
    expect(keys.filter((key) => key.startsWith("dot-gemini-root/")).sort()).toEqual([
      "dot-gemini-root/AGENTS.md",
      "dot-gemini-root/GEMINI.md",
    ]);
    expect(keys).toContain("dot-gemini/AGENTS.md");
  });

  it("drops the MCP file when mcpEnabled is false", async () => {
    const entries = await enumerateAntigravityEntries({
      layout,
      patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
      mcpEnabled: false,
      maxBytes: 1024 * 1024,
    });
    expect(entries.some((e) => e.relativeSyncKey === "dot-gemini/mcp_config.json")).toBe(false);
    expect(entries.some((e) => e.relativeSyncKey === "dot-gemini/config.json")).toBe(true);
  });

  it("applies tree file filters before treating a link target as published", async () => {
    const skillsDir = path.join(layout.geminiConfig, "skills");
    const markdownLink = path.join(skillsDir, "linked-reviewer.md");
    const assetLink = path.join(skillsDir, "linked-data.json");
    try {
      await fs.symlink(path.join(layout.geminiConfig, "agents", "reviewer.md"), markdownLink, "file");
      await fs.symlink(path.join(layout.geminiConfig, "agents", "data.json"), assetLink, "file");
    } catch {
      return;
    }

    const result = await enumerateAntigravityEntriesWithCompleteness({
      layout,
      patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
      mcpEnabled: true,
      maxBytes: 1024 * 1024,
    });

    expect(result.incompleteDirs).toContain(assetLink);
    expect(result.incompleteDirs).not.toContain(markdownLink);
    expect(result.entries.map((entry) => entry.relativeSyncKey)).not.toContain(
      "dot-gemini/skills/linked-reviewer.md"
    );
  });

  it("blocks denylisted antigravity keys and accepts clean ones", () => {
    expect(isBlockedAntigravitySyncKey("dot-gemini/projects/local.json")).toBe(true);
    expect(isBlockedAntigravitySyncKey("dot-gemini/plugins/plug/x.md")).toBe(true);
    expect(isBlockedAntigravitySyncKey("antigravity-user/settings.json")).toBe(false);
    expect(isBlockedAntigravitySyncKey("dot-gemini/skills/foo/SKILL.md")).toBe(false);
    expect(isBlockedAntigravitySyncKey("dot-gemini/skills/antigravity/SKILL.md")).toBe(
      false
    );
    expect(
      isBlockedAntigravitySyncKey("dot-gemini-root/config/projects/local.json")
    ).toBe(true);
    expect(isBlockedAntigravitySyncKey("dot-gemini/Projects/local.json")).toBe(true);
    expect(
      isBlockedAntigravitySyncKey("dot-gemini-root/Config/Plugins/x.md")
    ).toBe(true);
    expect(isAntigravitySyncExcluded("skills/antigravity/SKILL.md")).toBe(false);
    expect(isAntigravitySyncExcluded("skills/foo/.migrated")).toBe(true);
    expect(isAntigravitySyncExcluded("skills/foo/SKILL.md")).toBe(false);
    expect(parseAntigravityScopedPath("geminiconfig:skills/**")).toEqual({
      kind: "tree",
      scope: "geminiconfig",
      child: "skills",
    });
    expect(parseAntigravityScopedPath("ide:settings.json")).toBeUndefined();
  });

  it("routes the Grok Build extension list to grokbuild-user", () => {
    __setAppName("Grok Build");
    expect(extensionListSyncKey()).toBe("grokbuild-user/extensions.json");
  });

  it("routes extension list, manifest and VSIX roots to Antigravity folders", () => {
    __setAppName("Antigravity IDE");
    expect(extensionListSyncKey()).toBe("antigravity-user/extensions.json");
    expect(installedExtensionsManifestPath().replace(/\\/g, "/")).toContain(
      ".antigravity-ide/extensions/extensions.json"
    );
    expect(privateVsixRoot().extensionsRoot.replace(/\\/g, "/")).toContain(".antigravity-ide");
    expect(privateVsixRoot().packageRoot.replace(/\\/g, "/")).toContain("Antigravity IDE/User");
  });

  it("flags a populated legacy folder when post-2.0 counterparts are missing", async () => {
    for (const rel of ["settings.json", "keybindings.json", "extensions.json"]) {
      await fs.rm(path.join(layout.ideUser, rel));
    }
    await fs.rm(path.join(layout.ideUser, "snippets"), { recursive: true });
    await fs.rm(path.join(layout.ideUser, "vsix"), { recursive: true });
    const legacy = path.join(root, ".antigravity", "User");
    await fs.mkdir(path.join(legacy, "snippets"), { recursive: true });
    await fs.writeFile(path.join(legacy, "settings.json"), "{}");
    await fs.writeFile(path.join(legacy, "snippets", "legacy.code-snippets"), "{}");

    const result = await enumerateAntigravityEntriesWithCompleteness({
      layout: { ...layout, legacyIdeUser: legacy },
      patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
      mcpEnabled: true,
      maxBytes: 1024 * 1024,
    });
    expect(result.incompleteDirs).toContain(legacy);
  });

  it("does not flag a legacy folder covered by enumerated post-2.0 files", async () => {
    const legacy = path.join(root, ".antigravity", "User");
    await fs.mkdir(legacy, { recursive: true });
    // settings.json exists in the legacy folder, but the post-2.0
    // counterpart is enumerated: nothing legacy-only to carry over.
    await fs.writeFile(path.join(legacy, "settings.json"), "{}");

    const result = await enumerateAntigravityEntriesWithCompleteness({
      layout: { ...layout, legacyIdeUser: legacy },
      patterns: DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
      mcpEnabled: true,
      maxBytes: 1024 * 1024,
    });
    expect(result.incompleteDirs).not.toContain(legacy);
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
    expect(manifestHostBlockReason(manifest, "antigravity")).toMatch(/Grok Build backup/);
    expect(manifestHostBlockReason(manifest, "antigravity")).toMatch(/Antigravity IDE/);
    expect(manifestHostBlockReason({ ...manifest, host: "antigravity" }, "antigravity")).toBeUndefined();
    expect(manifestHostBlockReason({ ...manifest, host: "antigravity" }, "cursor")).toMatch(/belongs to antigravity/);
    expect(manifestHostBlockReason({ ...manifest, host: "grokbuild" }, "cursor")).toBeUndefined();
    expect(manifestHostBlockReason({ ...manifest, host: "grokbuild" }, "devin")).toMatch(/belongs to grokbuild/);
    expect(manifestHostBlockReason({ ...manifest, host: "grokbuild" }, "antigravity")).toMatch(/belongs to grokbuild/);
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
    expect(skillFolderPrefix("dot-gemini/skills/foo/SKILL.md")).toBe("dot-gemini/skills/foo");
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

  it("uses the canonical ide-sync folder on every host", () => {
    expect(readSyncSetting("destination.path")).toBe("ide-sync");
    __setAppName("Devin Desktop");
    expect(readSyncSetting("destination.path")).toBe("ide-sync");
    __setMockIdeConfig({ "destination.path": "custom" });
    expect(readSyncSetting("destination.path")).toBe("ide-sync");
    __setAppName("Antigravity IDE");
    expect(readSyncSetting("destination.path")).toBe("ide-sync");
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

  it("treats antigravity publishers as builtin only inside Antigravity and protects its processes", () => {
    __setAppName("Antigravity IDE");
    expect(isLikelyProductBuiltinId("antigravity.internal")).toBe(true);
    expect(isLikelyProductBuiltinId("google.gemini-code-assist")).toBe(false);
    expect(isHostIdeProcess("Antigravity IDE.exe", "C:\\Antigravity IDE\\Antigravity IDE.exe")).toBe(true);
    expect(isHostIdeProcess("agy.exe", "C:\\Users\\me\\.gemini\\bin\\agy.exe")).toBe(true);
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

  it("copies around a legacy skill junction whose target syncs through dot-agents", async () => {
    const layout = resolveDevinLayout();
    const target = path.join(layout.dotAgents, "skills", "unity-cli");
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "SKILL.md"), "# unity skill\n");
    const legacySkills = path.join(layout.codeium, "windsurf", "skills");
    await fs.mkdir(legacySkills, { recursive: true });
    await fs.symlink(
      target,
      path.join(legacySkills, "unity-cli"),
      process.platform === "win32" ? "junction" : "dir"
    );

    const clone = path.join(root, "clone");
    const duplicateKey = "codeium-legacy/windsurf/skills/unity-cli/SKILL.md";
    const duplicateCloneFile = path.join(clone, "devin-sync", ...duplicateKey.split("/"));
    await fs.mkdir(path.dirname(duplicateCloneFile), { recursive: true });
    await fs.writeFile(duplicateCloneFile, "stale duplicate");
    const result = await copyCursorToClone({
      clonePath: clone,
      basePath: "devin-sync",
      profileName: "default",
    });

    expect(result.writtenKeys).toEqual(["dot-agents/skills/unity-cli/SKILL.md"]);
    expect(result.deletedKeys).toContain(duplicateKey);
    await expect(fs.access(duplicateCloneFile)).rejects.toThrow();
    expect(
      await fs.readFile(
        path.join(clone, "devin-sync", "dot-agents", "skills", "unity-cli", "SKILL.md"),
        "utf8"
      )
    ).toBe("# unity skill\n");
  });

  it("copies settings, hooks, agents, skills, and extensions, then writes them back", async () => {
    const layout = resolveDevinLayout();
    const settings = '{"editor.fontSize":14}\n';
    const hooks = '{"hooks":[]}\n';
    const agentBody = "# reviewer\n";
    const skillBody = "# demo skill\n";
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
        "dot-devin/rules/core-directives.md",
        "codeium-legacy/windsurf/skills/legacy/SKILL.md",
        "dot-agents/skills/unity-cli/SKILL.md",
        "dot-agents/.skill-lock.json",
      ].sort()
    );
    expect(plan.skillReplace).toEqual(
      expect.arrayContaining([
        "devin-agent/skills/demo",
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
