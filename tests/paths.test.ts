import { Buffer } from "node:buffer";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as os from "node:os";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

describe("paths", () => {
  const originalPlatform = process.platform;
  const originalEnv = { ...process.env };

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
    process.env = { ...originalEnv };
  });

  describe("resolveSyncRoots", () => {
    it("resolves Windows paths", async () => {
      const { resolveSyncRoots } = await import("../src/paths.js");
      process.env["APPDATA"] = "C:\\Users\\test\\AppData\\Roaming";
      process.env["USERPROFILE"] = "C:\\Users\\test";

      const roots = resolveSyncRoots("win32");
      expect(roots.cursorUser).toBe(
        path.win32.join("C:\\Users\\test\\AppData\\Roaming", "Cursor", "User")
      );
      expect(roots.dotCursor).toBe(path.win32.join("C:\\Users\\test", ".cursor"));
    });

    it("resolves macOS paths", async () => {
      const { resolveSyncRoots } = await import("../src/paths.js");
      // POSIX synthetic home via HOME (read per-platform by resolveSyncRoots).
      process.env["HOME"] = "/Users/test";
      const home = "/Users/test";

      const roots = resolveSyncRoots("darwin");
      expect(roots.cursorUser).toBe(
        path.posix.join(home, "Library", "Application Support", "Cursor", "User")
      );
      expect(roots.dotCursor).toBe(path.posix.join(home, ".cursor"));
    });

    it("resolves Linux paths with default XDG", async () => {
      const { resolveSyncRoots } = await import("../src/paths.js");
      delete process.env["XDG_CONFIG_HOME"];
      process.env["HOME"] = "/home/test";
      const home = "/home/test";

      const roots = resolveSyncRoots("linux");
      expect(roots.cursorUser).toBe(
        path.posix.join(home, ".config", "Cursor", "User")
      );
      expect(roots.dotCursor).toBe(path.posix.join(home, ".cursor"));
    });

    it("resolves Linux paths with custom XDG_CONFIG_HOME", async () => {
      const { resolveSyncRoots } = await import("../src/paths.js");
      process.env["HOME"] = "/home/test";
      process.env["XDG_CONFIG_HOME"] = "/custom/config";

      const roots = resolveSyncRoots("linux");
      expect(roots.cursorUser).toBe(
        path.posix.join("/custom/config", "Cursor", "User")
      );
    });
  });

  describe("syncKeyToGistFileName / gistFileNameToSyncKey", () => {
    it("converts slashes to double dashes", async () => {
      const { syncKeyToGistFileName } = await import("../src/paths.js");
      expect(syncKeyToGistFileName("grokbuild-user/settings.json")).toBe(
        "grokbuild-user--settings.json"
      );
      expect(syncKeyToGistFileName("dot-grokbuild/skills/coding/template.txt")).toBe(
        "dot-grokbuild--skills--coding--template.txt"
      );
    });

    it("converts double dashes back to slashes", async () => {
      const { gistFileNameToSyncKey } = await import("../src/paths.js");
      expect(gistFileNameToSyncKey("grokbuild-user--settings.json")).toBe(
        "grokbuild-user/settings.json"
      );
      expect(gistFileNameToSyncKey("dot-grokbuild--skills--coding--template.txt")).toBe(
        "dot-grokbuild/skills/coding/template.txt"
      );
    });
  });

  describe("enumerateSyncFiles", () => {
    const tmpDir = path.join(os.tmpdir(), "cursor-sync-test-paths-" + Date.now());

    beforeEach(async () => {
      const cursorUser = path.join(tmpDir, "cursorUser");
      const dotCursor = path.join(tmpDir, "dotCursor");

      await fs.mkdir(path.join(cursorUser, "snippets"), { recursive: true });
      await fs.mkdir(path.join(cursorUser, "vsix"), { recursive: true });
      await fs.mkdir(path.join(dotCursor, "rules"), { recursive: true });
      await fs.mkdir(path.join(dotCursor, "agents"), { recursive: true });
      await fs.mkdir(path.join(dotCursor, "skills", "coding"), { recursive: true });
      await fs.mkdir(path.join(dotCursor, "extensions"), { recursive: true });
      await fs.mkdir(path.join(dotCursor, "logs"), { recursive: true });

      await fs.writeFile(path.join(cursorUser, "settings.json"), "{}");
      await fs.writeFile(path.join(cursorUser, "keybindings.json"), "[]");
      await fs.writeFile(
        path.join(cursorUser, "snippets", "ts.json"),
        "{}"
      );
      await fs.writeFile(path.join(cursorUser, "vsix", "sample.vsix"), "PK\u0003\u0004");
      await fs.writeFile(
        path.join(dotCursor, "rules", "test.mdc"),
        "rule"
      );
      await fs.writeFile(
        path.join(dotCursor, "agents", "reviewer.md"),
        "subagent"
      );
      await fs.writeFile(
        path.join(dotCursor, "skills", "coding", "SKILL.md"),
        "skill"
      );
      await fs.writeFile(
        path.join(dotCursor, "skills", "coding", "template.txt"),
        "template"
      );
      await fs.writeFile(
        path.join(dotCursor, "extensions", "ext.json"),
        "{}"
      );
      await fs.writeFile(path.join(dotCursor, "logs", "app.log"), "log");
    });

    afterEach(async () => {
      const { __clearMockGlobalConfigKeys } = await import("./__mocks__/vscode.js");
      __clearMockGlobalConfigKeys("enabledPaths", "mcp.syncEnabled");
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it("appends large directory listings without spreading them onto the stack", async () => {
      const { appendWalkedFiles } = await import("../src/paths.js");
      const target: string[] = [];
      const extra = Array.from({ length: 150_000 }, (_, index) => `file-${index}`);
      expect(() => appendWalkedFiles(target, extra)).not.toThrow();
      expect(target).toHaveLength(150_000);
      expect(target[149_999]).toBe("file-149999");
    });

    it("prunes root directories that cannot match the include globs", async () => {
      const { includedRootDirectories } = await import("../src/paths.js");
      expect(
        includedRootDirectories(["settings.json", "skills/**", "rules/*.mdc"])
      ).toEqual(new Set(["skills", "rules"]));
      expect(includedRootDirectories(["**/*", "skills/**"])).toBeUndefined();
    });

    it("keeps included nested files and skips unrelated root folders", async () => {
      const extra = path.join(tmpDir, "dotCursor", "skill-forge-workspaces", "nested");
      await fs.mkdir(extra, { recursive: true });
      await fs.writeFile(path.join(extra, "note.txt"), "x");
      const commands = path.join(tmpDir, "dotCursor", "commands", "docs");
      await fs.mkdir(commands, { recursive: true });
      await fs.writeFile(path.join(commands, "note.md"), "cmd");

      const { enumerateSyncFiles } = await import("../src/paths.js");
      const keys = (
        await enumerateSyncFiles({
          cursorUser: path.join(tmpDir, "cursorUser"),
          dotCursor: path.join(tmpDir, "dotCursor"),
        })
      ).map((file) => file.relativeSyncKey);

      expect(keys).not.toContain("dot-grokbuild/commands/docs/note.md");
      expect(keys).not.toContain("dot-grokbuild/skill-forge-workspaces/nested/note.txt");
      expect(keys).not.toContain("dot-grokbuild/extensions/ext.json");
    });

    it("includes matching files and excludes denylisted directories", async () => {
      const { enumerateSyncFiles } = await import("../src/paths.js");
      const roots = {
        cursorUser: path.join(tmpDir, "cursorUser"),
        dotCursor: path.join(tmpDir, "dotCursor"),
      };
      const files = await enumerateSyncFiles(roots);
      const keys = files.map((f) => f.relativeSyncKey);

      expect(keys).toContain("grokbuild-user/settings.json");
      expect(keys).toContain("grokbuild-user/keybindings.json");
      expect(keys).toContain("grokbuild-user/snippets/ts.json");
      expect(keys).toContain("grokbuild-user/vsix/sample.vsix");
      expect(keys).not.toContain("dot-grokbuild/rules/test.mdc");
      expect(keys).toContain("dot-grokbuild/agents/reviewer.md");
      expect(keys).toContain("dot-grokbuild/skills/coding/SKILL.md");
      expect(keys).toContain("dot-grokbuild/skills/coding/template.txt");

      expect(keys).not.toContain("dot-grokbuild/extensions/ext.json");
      expect(keys).not.toContain("dot-grokbuild/logs/app.log");
    });

    it("excludes nested node_modules and .git path segments", async () => {
      const skillRoot = path.join(tmpDir, "dotCursor", "skills", "coding");
      const nodeModules = path.join(skillRoot, "node_modules", "leftpad");
      const gitDir = path.join(skillRoot, ".git");
      await fs.mkdir(nodeModules, { recursive: true });
      await fs.mkdir(gitDir, { recursive: true });
      await fs.writeFile(path.join(nodeModules, "index.js"), "module.exports = 1;\n");
      await fs.writeFile(path.join(gitDir, "config"), "[core]\n");

      const { enumerateSyncFiles } = await import("../src/paths.js");
      const roots = {
        cursorUser: path.join(tmpDir, "cursorUser"),
        dotCursor: path.join(tmpDir, "dotCursor"),
      };
      const files = await enumerateSyncFiles(roots);
      const keys = files.map((f) => f.relativeSyncKey);

      expect(keys).not.toContain(
        "dot-grokbuild/skills/coding/node_modules/leftpad/index.js"
      );
      expect(keys).not.toContain("dot-grokbuild/skills/coding/.git/config");
      expect(keys).toContain("dot-grokbuild/skills/coding/SKILL.md");
    });

    it("excludes nested __pycache__ and .pyc files", async () => {
      const pycache = path.join(tmpDir, "dotCursor", "skills", "coding", "__pycache__");
      await fs.mkdir(pycache, { recursive: true });
      await fs.writeFile(path.join(pycache, "mod.cpython-313.pyc"), Buffer.from([0x16, 0x0d]));
      await fs.writeFile(
        path.join(tmpDir, "dotCursor", "skills", "coding", "helper.pyc"),
        Buffer.from([0x16, 0x0d])
      );

      const { enumerateSyncFiles } = await import("../src/paths.js");
      const roots = {
        cursorUser: path.join(tmpDir, "cursorUser"),
        dotCursor: path.join(tmpDir, "dotCursor"),
      };
      const files = await enumerateSyncFiles(roots);
      const keys = files.map((f) => f.relativeSyncKey);

      expect(keys).not.toContain(
        "dot-grokbuild/skills/coding/__pycache__/mod.cpython-313.pyc"
      );
      expect(keys).not.toContain("dot-grokbuild/skills/coding/helper.pyc");
      expect(keys).toContain("dot-grokbuild/skills/coding/SKILL.md");
    });

    it("excludes files exceeding max size", async () => {
      const largePath = path.join(tmpDir, "cursorUser", "settings.json");
      const largeContent = Buffer.alloc(600 * 1024, "x");
      await fs.writeFile(largePath, largeContent);

      const { enumerateSyncFiles } = await import("../src/paths.js");
      const roots = {
        cursorUser: path.join(tmpDir, "cursorUser"),
        dotCursor: path.join(tmpDir, "dotCursor"),
      };
      const files = await enumerateSyncFiles(roots);
      const keys = files.map((f) => f.relativeSyncKey);

      expect(keys).not.toContain("grokbuild-user/settings.json");
    });

    it("allows .vsix files larger than maxFileSizeKB", async () => {
      await fs.mkdir(path.join(tmpDir, "cursorUser", "vsix"), { recursive: true });
      const vsixPath = path.join(tmpDir, "cursorUser", "vsix", "big.vsix");
      await fs.writeFile(vsixPath, Buffer.alloc(600 * 1024, "y"));

      const { enumerateSyncFiles } = await import("../src/paths.js");
      const roots = {
        cursorUser: path.join(tmpDir, "cursorUser"),
        dotCursor: path.join(tmpDir, "dotCursor"),
      };
      const files = await enumerateSyncFiles(roots);
      const keys = files.map((f) => f.relativeSyncKey);

      expect(keys).toContain("grokbuild-user/vsix/big.vsix");
    });

    it("skips mcp.json even when listed in enabledPaths unless the MCP toggle is on", async () => {
      const { __setMockGlobalConfig } = await import("./__mocks__/vscode.js");
      __setMockGlobalConfig({
        enabledPaths: [
          "settings.json",
          "skills/**",
          "agents/*.md",
          "mcp.json",
        ],
        "mcp.syncEnabled": false,
      });

      await fs.writeFile(
        path.join(tmpDir, "dotCursor", "mcp.json"),
        '{"servers":{}}'
      );

      const { enumerateSyncFiles } = await import("../src/paths.js");
      const roots = {
        cursorUser: path.join(tmpDir, "cursorUser"),
        dotCursor: path.join(tmpDir, "dotCursor"),
      };
      const files = await enumerateSyncFiles(roots);
      const keys = files.map((f) => f.relativeSyncKey);

      expect(keys).not.toContain("dot-grokbuild/mcp.json");
      expect(keys).toContain("dot-grokbuild/agents/reviewer.md");
    });

    it("includes mcp.json from both roots when the MCP toggle is on", async () => {
      const { __setMockGlobalConfig } = await import("./__mocks__/vscode.js");
      __setMockGlobalConfig({ "mcp.syncEnabled": true });
      await fs.writeFile(
        path.join(tmpDir, "dotCursor", "mcp.json"),
        '{"servers":{}}'
      );
      await fs.writeFile(
        path.join(tmpDir, "cursorUser", "mcp.json"),
        '{"servers":{}}'
      );

      const { enumerateSyncFiles } = await import("../src/paths.js");
      const roots = {
        cursorUser: path.join(tmpDir, "cursorUser"),
        dotCursor: path.join(tmpDir, "dotCursor"),
      };
      const keys = (await enumerateSyncFiles(roots)).map((f) => f.relativeSyncKey);
      expect(keys).toContain("dot-grokbuild/mcp.json");
      expect(keys).toContain("grokbuild-user/mcp.json");
    });

    it("ignores a saved enabledPaths list that would widen the sync set", async () => {
      const { __setMockGlobalConfig } = await import("./__mocks__/vscode.js");
      __setMockGlobalConfig({
        enabledPaths: [
          "settings.json",
          "rules/**",
          "commands/**",
          "tasks.json",
          "cli-config.json",
        ],
      });
      await fs.mkdir(path.join(tmpDir, "dotCursor", "rules"), { recursive: true });
      await fs.writeFile(path.join(tmpDir, "dotCursor", "rules", "wide.mdc"), "# wide");
      await fs.mkdir(path.join(tmpDir, "dotCursor", "commands"), { recursive: true });
      await fs.writeFile(path.join(tmpDir, "dotCursor", "commands", "note.md"), "cmd");

      const { enumerateSyncFiles } = await import("../src/paths.js");
      const roots = {
        cursorUser: path.join(tmpDir, "cursorUser"),
        dotCursor: path.join(tmpDir, "dotCursor"),
      };
      const keys = (await enumerateSyncFiles(roots)).map((f) => f.relativeSyncKey);
      expect(keys).not.toContain("dot-grokbuild/rules/wide.mdc");
      expect(keys).not.toContain("dot-grokbuild/commands/note.md");
    });

    it("enumerates settings, hooks, and agents, and skips tasks and cli-config", async () => {
      await fs.writeFile(
        path.join(tmpDir, "cursorUser", "tasks.json"),
        '{"version":"2.0.0"}'
      );
      await fs.writeFile(
        path.join(tmpDir, "dotCursor", "cli-config.json"),
        "{}"
      );
      await fs.mkdir(path.join(tmpDir, "dotCursor", "hooks"), { recursive: true });
      await fs.writeFile(path.join(tmpDir, "dotCursor", "hooks", "lint.sh"), "echo ok");
      await fs.mkdir(path.join(tmpDir, "dotCursor", "agents", "nested"), { recursive: true });
      await fs.writeFile(path.join(tmpDir, "dotCursor", "agents", "nested", "review.md"), "# review");
      await fs.mkdir(path.join(tmpDir, "dotCursor", "rules"), { recursive: true });
      await fs.writeFile(path.join(tmpDir, "dotCursor", "rules", "style.mdc"), "# rule");
      await fs.writeFile(path.join(tmpDir, "dotCursor", "hooks.json"), "{}");
      await fs.writeFile(path.join(tmpDir, "dotCursor", "argv.json"), "{}");
      await fs.mkdir(path.join(tmpDir, "dotCursor", "plugins", "cache"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(tmpDir, "dotCursor", "plugins", "cache", "x.json"),
        "{}"
      );

      const { enumerateSyncFiles } = await import("../src/paths.js");
      const roots = {
        cursorUser: path.join(tmpDir, "cursorUser"),
        dotCursor: path.join(tmpDir, "dotCursor"),
      };
      const keys = (await enumerateSyncFiles(roots)).map((f) => f.relativeSyncKey);
      expect(keys).not.toContain("grokbuild-user/tasks.json");
      expect(keys).not.toContain("dot-grokbuild/cli-config.json");
      expect(keys).not.toContain("dot-grokbuild/rules/style.mdc");
      expect(keys).toContain("dot-grokbuild/hooks.json");
      expect(keys).toContain("dot-grokbuild/hooks/lint.sh");
      expect(keys).toContain("dot-grokbuild/agents/nested/review.md");
      expect(keys).not.toContain("dot-grokbuild/argv.json");
      expect(keys).not.toContain("dot-grokbuild/plugins/cache/x.json");
      expect(keys).not.toContain("dot-grokbuild/mcp.json");
    });

    it("matches the same glob on both roots as distinct sync keys", async () => {
      await fs.writeFile(path.join(tmpDir, "cursorUser", "hooks.json"), "{}");
      await fs.writeFile(path.join(tmpDir, "dotCursor", "hooks.json"), "{}");
      const { enumerateSyncFiles } = await import("../src/paths.js");
      const roots = {
        cursorUser: path.join(tmpDir, "cursorUser"),
        dotCursor: path.join(tmpDir, "dotCursor"),
      };
      const keys = (await enumerateSyncFiles(roots)).map((f) => f.relativeSyncKey);
      expect(keys).toContain("grokbuild-user/hooks.json");
      expect(keys).toContain("dot-grokbuild/hooks.json");
    });

    it("excludes skill-creator workspace snapshots and backups", async () => {
      const workspaceRoot = path.join(tmpDir, "dotCursor", "skills");
      await fs.mkdir(
        path.join(workspaceRoot, "my-skill-workspace", "skill-snapshot"),
        { recursive: true }
      );
      await fs.mkdir(
        path.join(workspaceRoot, "foo-workspace", "skill-snapshot-grilling"),
        { recursive: true }
      );
      await fs.mkdir(
        path.join(workspaceRoot, "bar-workspace", "skill-postedit-backup"),
        { recursive: true }
      );
      await fs.mkdir(
        path.join(workspaceRoot, "my-agent-workspace", "scripts"),
        { recursive: true }
      );
      await fs.writeFile(
        path.join(workspaceRoot, "my-skill-workspace", "skill-snapshot", "SKILL.md"),
        "snapshot"
      );
      await fs.writeFile(
        path.join(workspaceRoot, "foo-workspace", "skill-snapshot-grilling", "SKILL.md"),
        "grilling"
      );
      await fs.writeFile(
        path.join(workspaceRoot, "bar-workspace", "skill-postedit-backup", "SKILL.md"),
        "backup"
      );
      await fs.writeFile(
        path.join(workspaceRoot, "my-agent-workspace", "SKILL.md"),
        "agent"
      );
      await fs.writeFile(
        path.join(workspaceRoot, "my-agent-workspace", "scripts", "run.py"),
        "print(1)\n"
      );

      const { enumerateSyncFiles } = await import("../src/paths.js");
      const roots = {
        cursorUser: path.join(tmpDir, "cursorUser"),
        dotCursor: path.join(tmpDir, "dotCursor"),
      };
      const files = await enumerateSyncFiles(roots);
      const keys = files.map((f) => f.relativeSyncKey);

      expect(keys).toContain("dot-grokbuild/skills/coding/SKILL.md");
      expect(keys).toContain("dot-grokbuild/skills/my-agent-workspace/SKILL.md");
      expect(keys).toContain("dot-grokbuild/skills/my-agent-workspace/scripts/run.py");
      expect(keys).not.toContain(
        "dot-grokbuild/skills/my-skill-workspace/skill-snapshot/SKILL.md"
      );
      expect(keys).not.toContain(
        "dot-grokbuild/skills/foo-workspace/skill-snapshot-grilling/SKILL.md"
      );
      expect(keys).not.toContain(
        "dot-grokbuild/skills/bar-workspace/skill-postedit-backup/SKILL.md"
      );
    });
  });

  describe("isSkillSyncArtifact / isExcludedSyncKey", () => {
    afterEach(async () => {
      const { __clearMockGlobalConfigKeys } = await import("./__mocks__/vscode.js");
      __clearMockGlobalConfigKeys("mcp.syncEnabled");
    });
    it("detects workspace and snapshot artifact paths", async () => {
      const { isSkillSyncArtifact } = await import("../src/paths.js");
      expect(isSkillSyncArtifact("skills/coding/SKILL.md")).toBe(false);
      expect(
        isSkillSyncArtifact("skills/my-skill-workspace/skill-snapshot/SKILL.md")
      ).toBe(true);
      expect(
        isSkillSyncArtifact("skills/foo-workspace/skill-snapshot-grilling/SKILL.md")
      ).toBe(true);
      expect(
        isSkillSyncArtifact("skills/bar-workspace/skill-postedit-backup/SKILL.md")
      ).toBe(true);
      expect(
        isSkillSyncArtifact("skills/coding/skill-snapshot/SKILL.md")
      ).toBe(true);
      expect(
        isSkillSyncArtifact("skills/foo-workspace/iteration-1/out.txt")
      ).toBe(true);
      expect(isSkillSyncArtifact("skills/my-agent-workspace/SKILL.md")).toBe(
        false
      );
      expect(
        isSkillSyncArtifact("skills/my-agent-workspace/scripts/run.py")
      ).toBe(false);
      expect(isSkillSyncArtifact("skills/skill-snapshot/SKILL.md")).toBe(true);
    });

    it("excludes skill artifact sync keys from pull/import restore", async () => {
      const { __setMockGlobalConfig } = await import("./__mocks__/vscode.js");
      __setMockGlobalConfig({ "mcp.syncEnabled": false });
      const { isExcludedSyncKey } = await import("../src/paths.js");
      expect(isExcludedSyncKey("dot-grokbuild/skills/coding/SKILL.md", [])).toBe(false);
      expect(
        isExcludedSyncKey(
          "dot-grokbuild/skills/my-skill-workspace/skill-snapshot/SKILL.md",
          []
        )
      ).toBe(true);
      expect(
        isExcludedSyncKey(
          "dot-grokbuild/skills/foo-workspace/skill-snapshot-grilling/SKILL.md",
          []
        )
      ).toBe(true);
      expect(
        isExcludedSyncKey(
          "dot-grokbuild/skills/bar-workspace/skill-postedit-backup/SKILL.md",
          []
        )
      ).toBe(true);
      expect(
        isExcludedSyncKey("dot-grokbuild/skills/my-agent-workspace/SKILL.md", [])
      ).toBe(false);
      expect(isExcludedSyncKey("grokbuild-user/settings.json", [])).toBe(false);
      expect(isExcludedSyncKey("dot-grokbuild/mcp.json", [])).toBe(true);
      expect(
        isExcludedSyncKey("dot-grokbuild/skills/coding/notes.md", ["skills/**/notes.md"])
      ).toBe(true);
      expect(
        isExcludedSyncKey(
          "dot-grokbuild/skills/foo/node_modules/leftpad/index.js",
          []
        )
      ).toBe(true);
      expect(
        isExcludedSyncKey("dot-grokbuild/skills/foo/.git/config", [])
      ).toBe(true);
    });

    it("does not exclude mcp.json when the MCP toggle is on", async () => {
      const { __setMockGlobalConfig } = await import("./__mocks__/vscode.js");
      __setMockGlobalConfig({ "mcp.syncEnabled": true });
      const { isExcludedSyncKey } = await import("../src/paths.js");
      expect(isExcludedSyncKey("dot-grokbuild/mcp.json", [])).toBe(false);
    });

    it("gates mixed-case MCP file names pushed from win32 by the toggle", async () => {
      const { __setMockGlobalConfig } = await import("./__mocks__/vscode.js");
      const { isExcludedSyncKey, isMcpSyncKey } = await import("../src/paths.js");
      expect(isMcpSyncKey("dot-grokbuild/MCP.JSON")).toBe(true);
      expect(isMcpSyncKey("cursor-user/Mcp.Json")).toBe(true);
      __setMockGlobalConfig({ "mcp.syncEnabled": false });
      expect(isExcludedSyncKey("dot-grokbuild/MCP.JSON", [])).toBe(true);
      __setMockGlobalConfig({ "mcp.syncEnabled": true });
      expect(isExcludedSyncKey("dot-grokbuild/MCP.JSON", [])).toBe(false);
    });

    it("treats the Antigravity MCP config as an MCP key gated by the toggle", async () => {
      const { __setMockGlobalConfig } = await import("./__mocks__/vscode.js");
      const { isExcludedSyncKey, isMcpSyncKey } = await import("../src/paths.js");
      expect(isMcpSyncKey("dot-gemini/mcp_config.json")).toBe(true);
      __setMockGlobalConfig({ "mcp.syncEnabled": false });
      expect(isExcludedSyncKey("dot-gemini/mcp_config.json", [])).toBe(true);
      __setMockGlobalConfig({ "mcp.syncEnabled": true });
      expect(isExcludedSyncKey("dot-gemini/mcp_config.json", [])).toBe(false);
    });

    it("strips dot-gemini-root without matching the dot-gemini prefix", async () => {
      const { stripSyncKeyPrefix } = await import("../src/sync-prefixes.js");
      const { __setAppName, env } = await import("./__mocks__/vscode.js");
      const previousAppName = env.appName;
      try {
        __setAppName("Antigravity IDE");
        expect(stripSyncKeyPrefix("dot-gemini-root/AGENTS.md")).toBe("AGENTS.md");
        expect(stripSyncKeyPrefix("dot-gemini/skills/foo/SKILL.md")).toBe(
          "skills/foo/SKILL.md"
        );
      } finally {
        __setAppName(previousAppName);
      }
    });

    it("excludes secret-material file names on the cursor host too", async () => {
      const { isExcludedSyncKey } = await import("../src/paths.js");
      expect(isExcludedSyncKey("dot-grokbuild/skills/foo/.env", [])).toBe(true);
      expect(isExcludedSyncKey("grokbuild-user/hooks/deploy.pem", [])).toBe(true);
      expect(isExcludedSyncKey("grokbuild-user/hooks/api-token.json", [])).toBe(true);
      expect(isExcludedSyncKey("dot-grokbuild/skills/foo/SKILL.md", [])).toBe(false);
      expect(isExcludedSyncKey("grokbuild-user/settings.json", [])).toBe(false);
    });
  });

  describe("enumerateSyncFilesWithCompleteness", () => {
    it("records too-deep subtrees as incomplete and excludes their files", async () => {
      const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-deep-"));
      try {
        const dotCursor = path.join(root, "dot");
        let deep = path.join(dotCursor, "skills", "foo");
        await fs.mkdir(deep, { recursive: true });
        await fs.writeFile(path.join(deep, "SKILL.md"), "# foo\n");
        for (let i = 0; i < 70; i++) {
          deep = path.join(deep, `d${i}`);
        }
        try {
          await fs.mkdir(deep, { recursive: true });
        } catch (err) {
          // Windows without long-path support: the 70-level fixture path
          // exceeds MAX_PATH and mkdir itself fails. Skip rather than
          // assert on a fixture the OS refused to create.
          if (
            (err as NodeJS.ErrnoException | undefined)?.code === "ENAMETOOLONG" ||
            /too long/i.test(err instanceof Error ? err.message : String(err))
          ) {
            return;
          }
          throw err;
        }
        await fs.writeFile(path.join(deep, "deep.txt"), "x");

        const result = await enumerateSyncFilesWithCompleteness({
          cursorUser: path.join(root, "user"),
          dotCursor,
        });
        expect(result.entries.map((e) => e.relativeSyncKey)).toContain(
          "dot-grokbuild/skills/foo/SKILL.md"
        );
        expect(
          result.entries.some((e) => e.relativeSyncKey.includes("deep.txt"))
        ).toBe(false);
        expect(result.incompleteDirs.length).toBeGreaterThan(0);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it("marks a non-directory root as incomplete instead of absent", async () => {
      const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-rootfile-"));
      try {
        const fileRoot = path.join(root, "dot-file");
        await fs.writeFile(fileRoot, "not a dir");
        const result = await enumerateSyncFilesWithCompleteness({
          cursorUser: path.join(root, "user"),
          dotCursor: fileRoot,
        });
        expect(result.incompleteDirs).toContain(fileRoot);
        expect(
          result.entries.some((e) => e.relativeSyncKey.startsWith("dot-grokbuild/"))
        ).toBe(false);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it("records absent roots by prefix", async () => {
      const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-absent-"));
      try {
        const result = await enumerateSyncFilesWithCompleteness({
          cursorUser: path.join(root, "missing-user"),
          dotCursor: path.join(root, "missing-dot"),
        });
        expect(result.absentPrefixes).toEqual(
          expect.arrayContaining(["grokbuild-user", "dot-grokbuild"])
        );
        expect(result.incompleteDirs).toEqual([]);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it("enumerates skills under token-flavored directory names but excludes secret files", async () => {
      const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-tokenauth-"));
      try {
        const dotCursor = path.join(root, "dot");
        const skill = path.join(dotCursor, "skills", "token-auth");
        await fs.mkdir(skill, { recursive: true });
        await fs.writeFile(path.join(skill, "SKILL.md"), "# auth\n");
        await fs.writeFile(path.join(skill, ".env"), "SECRET=1\n");
        const result = await enumerateSyncFilesWithCompleteness({
          cursorUser: path.join(root, "user"),
          dotCursor,
        });
        expect(result.entries.map((e) => e.relativeSyncKey)).toContain(
          "dot-grokbuild/skills/token-auth/SKILL.md"
        );
        expect(result.entries.map((e) => e.relativeSyncKey)).not.toContain(
          "dot-grokbuild/skills/token-auth/.env"
        );
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it("records a symlinked settings.json as incomplete instead of enumerating it", async () => {
      const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-linkset-"));
      try {
        const cursorUser = path.join(root, "user");
        const dotCursor = path.join(root, "dot");
        await fs.mkdir(cursorUser, { recursive: true });
        await fs.mkdir(dotCursor, { recursive: true });
        const outside = path.join(root, "outside-settings.json");
        await fs.writeFile(outside, "{}\n");
        try {
          await fs.symlink(outside, path.join(cursorUser, "settings.json"), "file");
        } catch (err) {
          throw new Error(
            `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        const result = await enumerateSyncFilesWithCompleteness({ cursorUser, dotCursor });
        expect(
          result.entries.some((e) => e.relativeSyncKey === "grokbuild-user/settings.json")
        ).toBe(false);
        expect(result.incompleteDirs.length).toBeGreaterThan(0);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it("does not enumerate through a junctioned extensions directory", async () => {
      const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-junext-"));
      try {
        const cursorUser = path.join(root, "user");
        const dotCursor = path.join(root, "dot");
        await fs.mkdir(cursorUser, { recursive: true });
        await fs.mkdir(dotCursor, { recursive: true });
        const outside = path.join(root, "outside-ext");
        await fs.mkdir(outside, { recursive: true });
        await fs.writeFile(path.join(outside, "ext.json"), "{}\n");
        const junction = path.join(cursorUser, "extensions");
        try {
          await fs.symlink(outside, junction, process.platform === "win32" ? "junction" : "dir");
        } catch (err) {
          throw new Error(
            `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        const result = await enumerateSyncFilesWithCompleteness({ cursorUser, dotCursor });
        expect(
          result.entries.some((e) => e.relativeSyncKey.startsWith("grokbuild-user/extensions/"))
        ).toBe(false);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it("includes dot-segments and ..foo directory names", async () => {
      const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-dots-"));
      try {
        const cursorUser = path.join(root, "user");
        const dotCursor = path.join(root, "dot");
        const hidden = path.join(dotCursor, "skills", "foo", ".hidden");
        const dotDot = path.join(dotCursor, "skills", "foo", "..foo");
        await fs.mkdir(hidden, { recursive: true });
        await fs.mkdir(dotDot, { recursive: true });
        await fs.writeFile(path.join(hidden, "note.txt"), "x");
        await fs.writeFile(path.join(dotDot, "note.txt"), "y");
        const result = await enumerateSyncFilesWithCompleteness({ cursorUser, dotCursor });
        const keys = result.entries.map((e) => e.relativeSyncKey);
        expect(keys).toContain("dot-grokbuild/skills/foo/.hidden/note.txt");
        expect(keys).toContain("dot-grokbuild/skills/foo/..foo/note.txt");
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform !== "win32")(
      "matches secret segment names case-insensitively on win32",
      async () => {
        const { isExcludedSyncKey } = await import("../src/paths.js");
        expect(isExcludedSyncKey("dot-grokbuild/skills/foo/.ENV", [])).toBe(true);
        expect(isExcludedSyncKey("grokbuild-user/hooks/DEPLOY.PEM", [])).toBe(true);
        expect(isExcludedSyncKey("dot-grokbuild/skills/foo/ID_RSA", [])).toBe(true);
      }
    );

    it("rejects drive-less rooted APPDATA on win32", async () => {
      const { resolveSyncRoots } = await import("../src/paths.js");
      const previousAppData = process.env["APPDATA"];
      const previousProfile = process.env["USERPROFILE"];
      process.env["APPDATA"] = "/c/Users/x/AppData/Roaming";
      process.env["USERPROFILE"] = "C:\\Users\\x";
      try {
        const roots = resolveSyncRoots("win32");
        expect(roots.cursorUser).not.toContain("/c/Users/x");
        expect(roots.cursorUser.split(/[\\/]/)).not.toContain("c");
      } finally {
        if (previousAppData === undefined) {
          delete process.env["APPDATA"];
        } else {
          process.env["APPDATA"] = previousAppData;
        }
        if (previousProfile === undefined) {
          delete process.env["USERPROFILE"];
        } else {
          process.env["USERPROFILE"] = previousProfile;
        }
      }
    });

    it("accepts a UNC APPDATA on win32", async () => {
      const { resolveSyncRoots } = await import("../src/paths.js");
      const previousAppData = process.env["APPDATA"];
      const previousProfile = process.env["USERPROFILE"];
      process.env["APPDATA"] = "\\\\server\\share\\Roaming";
      process.env["USERPROFILE"] = "\\\\server\\share\\home";
      try {
        const roots = resolveSyncRoots("win32");
        expect(roots.cursorUser.startsWith("\\\\server\\share\\")).toBe(true);
        expect(roots.cursorUser).toContain("Cursor");
      } finally {
        if (previousAppData === undefined) {
          delete process.env["APPDATA"];
        } else {
          process.env["APPDATA"] = previousAppData;
        }
        if (previousProfile === undefined) {
          delete process.env["USERPROFILE"];
        } else {
          process.env["USERPROFILE"] = previousProfile;
        }
      }
    });

    it("throws when HOME is relative for a POSIX platform", async () => {
      const { resolveSyncRoots } = await import("../src/paths.js");
      const previousHome = process.env["HOME"];
      process.env["HOME"] = "relative/home";
      try {
        expect(() => resolveSyncRoots("darwin")).toThrow(/absolute home/);
        expect(() => resolveSyncRoots("linux")).toThrow(/absolute home/);
      } finally {
        if (previousHome === undefined) {
          delete process.env["HOME"];
        } else {
          process.env["HOME"] = previousHome;
        }
      }
    });

    it("rejects a relative APPDATA instead of resolving under cwd", async () => {
      const { resolveSyncRoots } = await import("../src/paths.js");
      const previousAppData = process.env["APPDATA"];
      const previousProfile = process.env["USERPROFILE"];
      process.env["APPDATA"] = "relative/appdata";
      process.env["USERPROFILE"] = "C:\\Users\\x";
      try {
        const roots = resolveSyncRoots("win32");
        expect(roots.cursorUser).not.toContain("relative/appdata");
        expect(path.win32.isAbsolute(roots.cursorUser)).toBe(true);
      } finally {
        if (previousAppData === undefined) {
          delete process.env["APPDATA"];
        } else {
          process.env["APPDATA"] = previousAppData;
        }
        if (previousProfile === undefined) {
          delete process.env["USERPROFILE"];
        } else {
          process.env["USERPROFILE"] = previousProfile;
        }
      }
    });
  });
});

describe("agent store skill enumeration", () => {
  let tmp = "";

  afterEach(async () => {
    const { __clearMockGlobalConfigKeys } = await import("./__mocks__/vscode.js");
    __clearMockGlobalConfigKeys("excludeJsonKeys", "excludeGlobs", "maxFileSizeKB");
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  async function fixtureRoots() {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-agentstore-"));
    const roots = {
      cursorUser: path.join(tmp, "user"),
      dotCursor: path.join(tmp, "dot"),
      agentStoreFiles: path.join(tmp, "store-files"),
    };
    await fs.mkdir(roots.cursorUser, { recursive: true });
    await fs.mkdir(path.join(roots.dotCursor, "skills"), { recursive: true });
    await fs.mkdir(path.join(roots.agentStoreFiles, "skills"), {
      recursive: true,
    });
    return roots;
  }

  async function writeAt(root: string, rel: string, content: string | Buffer) {
    const abs = path.join(root, ...rel.split("/"));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
    return abs;
  }

  it("enumerates a store-only skill and excludes store root noise and __pycache__", async () => {
    const roots = await fixtureRoots();
    const storeAbs = await writeAt(roots.agentStoreFiles, "skills/fhub-quality-control/SKILL.md", "# qc\n");
    await writeAt(roots.agentStoreFiles, "skills/fhub-quality-control/scripts/run.py", "x=1\n");
    await writeAt(roots.agentStoreFiles, "skills/fhub-quality-control/scripts/__pycache__/run.cpython-312.pyc", Buffer.from([1, 2, 3]));
    await writeAt(roots.agentStoreFiles, "mcp.json", "{}");
    await writeAt(roots.agentStoreFiles, "settings.json", "{}");
    await writeAt(roots.agentStoreFiles, "keybindings.json", "[]");
    await writeAt(roots.agentStoreFiles, "rules/some-rule.mdc", "rule");
    await writeAt(roots.agentStoreFiles, "scripts/tool.py", "x");
    await writeAt(roots.agentStoreFiles, "canvases/canvas.tsx", "x");
    // A divergent shadow copy in ~/.cursor/skills must never be enumerated.
    await writeAt(roots.dotCursor, "skills/fhub-quality-control/SKILL.md", "# stale dot copy\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/fhub-quality-control/scripts/run.py",
      "dot-grokbuild/skills/fhub-quality-control/SKILL.md",
    ]);
    expect(
      result.entries.find((e) => e.relativeSyncKey.endsWith("SKILL.md"))!.absolutePath
    ).toBe(storeAbs);
    expect(result.shadowedSkillKeys).toEqual([
      "dot-grokbuild/skills/fhub-quality-control/SKILL.md",
    ]);
  });

  it("reads an identical folder from the canonical store path only, with no shadow report", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.dotCursor, "skills/shared/SKILL.md", "same\n");
    const storeAbs = await writeAt(roots.agentStoreFiles, "skills/shared/SKILL.md", "same\n");
    await writeAt(roots.dotCursor, "skills/shared/notes.md", "n\n");
    await writeAt(roots.agentStoreFiles, "skills/shared/notes.md", "n\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/shared/notes.md",
      "dot-grokbuild/skills/shared/SKILL.md",
    ]);
    expect(
      result.entries.find((e) => e.relativeSyncKey.endsWith("SKILL.md"))!.absolutePath
    ).toBe(storeAbs);
    expect(result.shadowedSkillKeys).toBeUndefined();
  });

  it("treats copies differing only by stripped JSON keys as identical", async () => {
    const roots = await fixtureRoots();
    await writeAt(
      roots.dotCursor,
      "skills/shared/config.json",
      JSON.stringify({ "python.defaultInterpreterPath": "/dot/python", k: 1 })
    );
    await writeAt(
      roots.agentStoreFiles,
      "skills/shared/config.json",
      JSON.stringify({ "python.defaultInterpreterPath": "/store/python", k: 1 })
    );

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/shared/config.json",
    ]);
    expect(result.shadowedSkillKeys).toBeUndefined();
  });

  it("keeps only the store version of a divergent folder and reports shadow keys", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.dotCursor, "skills/divergent/SKILL.md", "dot version\n");
    const storeAbs = await writeAt(roots.agentStoreFiles, "skills/divergent/SKILL.md", "store version\n");
    await writeAt(roots.dotCursor, "skills/dot-only/SKILL.md", "dot\n");
    await writeAt(roots.agentStoreFiles, "skills/store-only/SKILL.md", "store\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/divergent/SKILL.md",
      "dot-grokbuild/skills/store-only/SKILL.md",
    ]);
    expect(
      result.entries.find((e) => e.relativeSyncKey.includes("divergent"))!.absolutePath
    ).toBe(storeAbs);
    expect([...(result.shadowedSkillKeys ?? [])].sort()).toEqual([
      "dot-grokbuild/skills/divergent/SKILL.md",
      "dot-grokbuild/skills/dot-only/SKILL.md",
    ]);
    expect(result.incompleteDirs).toEqual([]);
  });

  it("keeps the store extra file and does not report the identical shared file", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.dotCursor, "skills/shared/SKILL.md", "same\n");
    await writeAt(roots.agentStoreFiles, "skills/shared/SKILL.md", "same\n");
    await writeAt(roots.agentStoreFiles, "skills/shared/extra.md", "extra\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/shared/extra.md",
      "dot-grokbuild/skills/shared/SKILL.md",
    ]);
    expect(result.shadowedSkillKeys).toBeUndefined();
  });

  it("reports only the .cursor extra file as shadowed", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.dotCursor, "skills/shared/SKILL.md", "same\n");
    await writeAt(roots.dotCursor, "skills/shared/extra.md", "extra\n");
    await writeAt(roots.agentStoreFiles, "skills/shared/SKILL.md", "same\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/shared/SKILL.md",
    ]);
    expect(result.shadowedSkillKeys).toEqual([
      "dot-grokbuild/skills/shared/extra.md",
    ]);
  });

  it("keeps the store version on CRLF-only differences and reports the shadow key", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.dotCursor, "skills/shared/SKILL.md", "line\r\n");
    const storeAbs = await writeAt(roots.agentStoreFiles, "skills/shared/SKILL.md", "line\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/shared/SKILL.md",
    ]);
    expect(result.entries[0]!.absolutePath).toBe(storeAbs);
    expect(result.shadowedSkillKeys).toEqual([
      "dot-grokbuild/skills/shared/SKILL.md",
    ]);
  });

  it("reads files directly in skills/ from the canonical store only", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.dotCursor, "skills/operations.json", "{\"v\":1}");
    const opsAbs = await writeAt(roots.agentStoreFiles, "skills/operations.json", "{\"v\":1}");
    await writeAt(roots.dotCursor, "skills/shared.json", "{\"v\":1}");
    const sharedAbs = await writeAt(roots.agentStoreFiles, "skills/shared.json", "{\"v\":2}");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/operations.json",
      "dot-grokbuild/skills/shared.json",
    ]);
    expect(result.entries[0]!.absolutePath).toBe(opsAbs);
    expect(result.entries[1]!.absolutePath).toBe(sharedAbs);
    expect(result.shadowedSkillKeys).toEqual([
      "dot-grokbuild/skills/shared.json",
    ]);
  });

  it("excludes sensitive and artifact files inside store skills", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.agentStoreFiles, "skills/mine/SKILL.md", "ok\n");
    await writeAt(roots.agentStoreFiles, "skills/mine/api-token.txt", "secret");
    await writeAt(roots.agentStoreFiles, "skills/mine/id_rsa", "secret");
    await writeAt(roots.agentStoreFiles, "skills/skill-snapshot/SKILL.md", "bogus\n");
    await writeAt(roots.agentStoreFiles, "skills/mine/skill-snapshot/SKILL.md", "bogus\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/mine/SKILL.md",
    ]);
  });

  it("treats a vacant-only store as canonical and reports the filled .cursor copy as shadowed", async () => {
    const roots = await fixtureRoots();
    await fs.mkdir(path.join(roots.agentStoreFiles, "skills", "shared"), {
      recursive: true,
    });
    await writeAt(roots.dotCursor, "skills/shared/SKILL.md", "dot\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries).toEqual([]);
    expect(result.shadowedSkillKeys).toEqual([
      "dot-grokbuild/skills/shared/SKILL.md",
    ]);
  });

  it("falls back to ~/.cursor skills when the store skills folder holds nothing", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.dotCursor, "skills/shared/SKILL.md", "dot\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/shared/SKILL.md",
    ]);
    expect(result.shadowedSkillKeys).toBeUndefined();
  });

  it("falls back to ~/.cursor skills when the store is explicitly non-canonical", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.agentStoreFiles, "skills/store-only/SKILL.md", "store\n");
    await writeAt(roots.dotCursor, "skills/dot-only/SKILL.md", "dot\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness({
      ...roots,
      agentStoreSkillsCanonical: false,
    });
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/dot-only/SKILL.md",
    ]);
    expect(result.shadowedSkillKeys).toBeUndefined();
  });

  it("reports oversized store files instead of enumerating them", async () => {
    const roots = await fixtureRoots();
    const big = Buffer.alloc(600 * 1024, 65);
    const abs = await writeAt(
      roots.agentStoreFiles,
      "skills/big/SKILL.md",
      big
    );

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries).toEqual([]);
    expect(result.oversizedPaths).toContain(abs);
    expect(result.shadowedSkillKeys).toBeUndefined();
  });

  it("flags a symlinked store skill folder as incomplete instead of following it", async () => {
    const roots = await fixtureRoots();
    const target = await writeAt(roots.dotCursor, "skills/real/SKILL.md", "real\n");
    await writeAt(roots.agentStoreFiles, "skills/store-only/SKILL.md", "store\n");
    const linkPath = path.join(roots.agentStoreFiles, "skills", "linked");
    try {
      await fs.symlink(
        path.dirname(path.dirname(target)),
        linkPath,
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/store-only/SKILL.md",
    ]);
    expect(result.incompleteDirs).toContain(linkPath);
    expect(result.shadowedSkillKeys).toEqual([
      "dot-grokbuild/skills/real/SKILL.md",
    ]);
  });

  it("enumerates nothing extra when roots carry no agent store", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.agentStoreFiles, "skills/store-only/SKILL.md", "x\n");
    await writeAt(roots.dotCursor, "skills/dot-only/SKILL.md", "y\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness({
      cursorUser: roots.cursorUser,
      dotCursor: roots.dotCursor,
    });
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/dot-only/SKILL.md",
    ]);
    expect(result.shadowedSkillKeys).toBeUndefined();
  });

  it("enumerates no skills at all when the agent store is blocked (C-1)", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.dotCursor, "skills/shared/SKILL.md", "shadow\n");
    await writeAt(roots.dotCursor, "skills/shared/notes.md", "n\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness({
      cursorUser: roots.cursorUser,
      dotCursor: roots.dotCursor,
      agentStoreSkillsCanonical: false,
      agentStoreBlocked: true,
    });
    expect(
      result.entries.filter((e) => e.relativeSyncKey.includes("/skills/"))
    ).toEqual([]);
    expect(
      result.incompleteDirs.some((d) => d.startsWith("agent-store-unusable:"))
    ).toBe(true);
  });

  it("reports an absent canonical store root as an absent skills prefix", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.dotCursor, "skills/shared/SKILL.md", "shadow\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness({
      ...roots,
      agentStoreFiles: path.join(tmp, "missing-store-files"),
      agentStoreSkillsCanonical: true,
    });
    expect(result.absentPrefixes).toContain("dot-grokbuild/skills");
    expect(
      result.entries.filter((e) => e.relativeSyncKey.includes("/skills/"))
    ).toEqual([]);
  });

  it("reports an oversized shadow file as a shadowed skill key", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.agentStoreFiles, "skills/shared/SKILL.md", "store\n");
    const big = Buffer.alloc(600 * 1024, 66);
    await writeAt(roots.dotCursor, "skills/shared/SKILL.md", big);

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/shared/SKILL.md",
    ]);
    expect(result.shadowedSkillKeys).toEqual([
      "dot-grokbuild/skills/shared/SKILL.md",
    ]);
  });

  it.skipIf(process.platform !== "win32")(
    "folds the skill folder name case when comparing shadow to store (win32)",
    async () => {
      const roots = await fixtureRoots();
      await writeAt(roots.agentStoreFiles, "skills/Foo/SKILL.md", "store\n");
      await writeAt(roots.dotCursor, "skills/foo/SKILL.md", "shadow\n");

      const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
      const result = await enumerateSyncFilesWithCompleteness(roots);
      expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
        "dot-grokbuild/skills/Foo/SKILL.md",
      ]);
      expect(
        (result.shadowedSkillKeys ?? []).some(
          (k) => k.toLowerCase() === "dot-grokbuild/skills/foo/skill.md"
        )
      ).toBe(true);
    }
  );

  it("flags a symlinked hooks container as incomplete instead of enumerating it", async () => {
    const roots = await fixtureRoots();
    const targetDir = path.join(tmp, "hooks-target");
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, "settings.json"), "{}");
    const linkPath = path.join(roots.dotCursor, "hooks");
    try {
      await fs.symlink(
        targetDir,
        linkPath,
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(
      result.entries.filter((e) =>
        e.relativeSyncKey.startsWith("dot-grokbuild/hooks/")
      )
    ).toEqual([]);
    expect(result.incompleteDirs).toContain(linkPath);
  });

  it("does not fall back to ~/.cursor skills when the store holds only a symlinked skill folder", async () => {
    const roots = await fixtureRoots();
    const realDir = path.join(tmp, "real-skill");
    await fs.mkdir(realDir, { recursive: true });
    await fs.writeFile(path.join(realDir, "SKILL.md"), "linked\n");
    const linkPath = path.join(roots.agentStoreFiles, "skills", "linked");
    try {
      await fs.symlink(
        realDir,
        linkPath,
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    await writeAt(roots.dotCursor, "skills/real/SKILL.md", "dot\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    // The store possesses skills (its only folder is a link), so it is
    // the canonical root: the store pass flags the linked folder
    // incomplete and the shadow copy is never published as a fallback.
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([]);
    expect(result.incompleteDirs).toContain(linkPath);
  });

  it("falls back to ~/.cursor skills when the store skills hold only artifacts", async () => {
    const roots = await fixtureRoots();
    await writeAt(
      roots.agentStoreFiles,
      "skills/__pycache__/run.cpython-312.pyc",
      Buffer.from([1, 2, 3])
    );
    const dotAbs = await writeAt(roots.dotCursor, "skills/real/SKILL.md", "dot\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/real/SKILL.md",
    ]);
    expect(result.entries[0]!.absolutePath).toBe(dotAbs);
  });

  it("skips and flags a skill folder with a malformed sync-key segment", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.dotCursor, "skills/aux/SKILL.md", "reserved\n");
    await writeAt(roots.dotCursor, "skills/fine/SKILL.md", "fine\n");

    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness({
      cursorUser: roots.cursorUser,
      dotCursor: roots.dotCursor,
    });
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/fine/SKILL.md",
    ]);
    expect(result.incompleteDirs.some((d) => d.includes("aux"))).toBe(true);
  });

  it("skips and flags a malformed skill folder in the canonical store pass", async () => {
    const roots = await fixtureRoots();
    await writeAt(roots.agentStoreFiles, "skills/aux/SKILL.md", "reserved\n");
    await writeAt(roots.agentStoreFiles, "skills/fine/SKILL.md", "fine\n");
    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness(roots);
    expect(result.entries.map((e) => e.relativeSyncKey)).toEqual([
      "dot-grokbuild/skills/fine/SKILL.md",
    ]);
    expect(result.incompleteDirs.some((d) => d.includes("aux"))).toBe(true);
  });

  it("flags a symlinked snippets container as incomplete instead of enumerating it", async () => {
    const roots = await fixtureRoots();
    const targetDir = path.join(tmp, "snippets-target");
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, "note.json"), "{}\n");
    const linkPath = path.join(roots.cursorUser, "snippets");
    try {
      await fs.symlink(
        targetDir,
        linkPath,
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness({
      cursorUser: roots.cursorUser,
      dotCursor: roots.dotCursor,
    });
    expect(result.entries.some((e) => e.relativeSyncKey.includes("snippets"))).toBe(false);
    expect(result.incompleteDirs.some((d) => d.includes("snippets"))).toBe(true);
  });

  it("flags a symlinked skills root as incomplete instead of enumerating through it", async () => {
    const roots = await fixtureRoots();
    // Replace the real shadow skills dir with a junction to outside content.
    await fs.rm(path.join(roots.dotCursor, "skills"), { recursive: true, force: true });
    const targetDir = path.join(tmp, "skills-target");
    await fs.mkdir(path.join(targetDir, "outsider"), { recursive: true });
    await fs.writeFile(path.join(targetDir, "outsider", "SKILL.md"), "outside\n");
    try {
      await fs.symlink(
        targetDir,
        path.join(roots.dotCursor, "skills"),
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness({
      cursorUser: roots.cursorUser,
      dotCursor: roots.dotCursor,
    });
    expect(result.entries.some((e) => e.relativeSyncKey.includes("outsider"))).toBe(false);
    expect(result.incompleteDirs.some((d) => d.includes("skills"))).toBe(true);
  });

  it("skips a symlinked excluded container silently (no incomplete flag)", async () => {
    const roots = await fixtureRoots();
    const targetDir = path.join(tmp, "globalstorage-target");
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, "state.vscdb"), "blob");
    try {
      await fs.symlink(
        targetDir,
        path.join(roots.cursorUser, "globalStorage"),
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    const { enumerateSyncFilesWithCompleteness } = await import("../src/paths.js");
    const result = await enumerateSyncFilesWithCompleteness({
      cursorUser: roots.cursorUser,
      dotCursor: roots.dotCursor,
    });
    expect(result.entries.some((e) => e.relativeSyncKey.includes("globalStorage"))).toBe(false);
    expect(result.incompleteDirs.some((d) => d.includes("globalStorage"))).toBe(false);
  });
});
