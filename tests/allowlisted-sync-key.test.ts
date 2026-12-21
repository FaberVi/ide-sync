import { describe, expect, it, beforeEach, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { isActiveAllowlistedSyncKey } from "../src/allowlisted-sync-key.js";
import {
  __setAppName,
  __setMockGlobalConfig,
  __clearMockGlobalConfigKeys,
} from "./__mocks__/vscode.js";

describe("isActiveAllowlistedSyncKey", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    __setAppName("Cursor");
    __clearMockGlobalConfigKeys("mcp.syncEnabled");
    __setMockGlobalConfig({ "mcp.syncEnabled": true });
  });

  it("accepts Cursor settings, hooks, nested agents, and skills", () => {
    expect(isActiveAllowlistedSyncKey("grokbuild-user/settings.json")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-grokbuild/hooks/pre-commit.json")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-grokbuild/agents/nested/reviewer.md")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-grokbuild/skills/foo/SKILL.md")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-grokbuild/mcp.json")).toBe(true);
    expect(isActiveAllowlistedSyncKey("cursor-user/settings.json")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-cursor/skills/foo/SKILL.md")).toBe(true);
  });

  it("rejects legacy Grok Build keys on Devin", () => {
    __setAppName("Devin Desktop");
    expect(isActiveAllowlistedSyncKey("cursor-user/settings.json")).toBe(false);
    expect(isActiveAllowlistedSyncKey("dot-cursor/skills/foo/SKILL.md")).toBe(false);
  });

  it("rejects Cursor rules, commands, tasks, and cli-config", () => {
    expect(isActiveAllowlistedSyncKey("dot-grokbuild/rules/style.mdc")).toBe(false);
    expect(isActiveAllowlistedSyncKey("dot-grokbuild/commands/docs/note.md")).toBe(false);
    expect(isActiveAllowlistedSyncKey("grokbuild-user/tasks.json")).toBe(false);
    expect(isActiveAllowlistedSyncKey("dot-grokbuild/cli-config.json")).toBe(false);
  });

  it("drops MCP keys when the toggle is off", () => {
    __setMockGlobalConfig({ "mcp.syncEnabled": false });
    expect(isActiveAllowlistedSyncKey("dot-grokbuild/mcp.json")).toBe(false);
    expect(isActiveAllowlistedSyncKey("grokbuild-user/settings.json")).toBe(true);
  });

  it("accepts Devin scoped paths and rejects rules", () => {
    __setAppName("Devin Desktop");
    expect(isActiveAllowlistedSyncKey("devin-ide/settings.json")).toBe(true);
    expect(isActiveAllowlistedSyncKey("devin-agent/agents/reviewer.md")).toBe(true);
    expect(isActiveAllowlistedSyncKey("devin-agent/hooks.v1.json")).toBe(true);
    expect(isActiveAllowlistedSyncKey("devin-agent/mcp_config.json")).toBe(true);
    expect(isActiveAllowlistedSyncKey("devin-agent/rules/style.md")).toBe(false);
    __setAppName("Cursor");
  });

  it("accepts the extended Devin coverage keys", () => {
    __setAppName("Devin Desktop");
    expect(isActiveAllowlistedSyncKey("devin-agent/config.json")).toBe(true);
    expect(isActiveAllowlistedSyncKey("devin-agent/hooks/stop-check.ps1")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-devin/rules/core-directives.md")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-devin/plans/plan-a.md")).toBe(false);
    expect(isActiveAllowlistedSyncKey("dot-devin/skills/demo/SKILL.md")).toBe(false);
    expect(isActiveAllowlistedSyncKey("codeium-legacy/windsurf/memories/global_rules.md")).toBe(true);
    expect(isActiveAllowlistedSyncKey("codeium-legacy/windsurf/memories/7e47a422-039d.pb")).toBe(false);
    expect(isActiveAllowlistedSyncKey("dot-agents/skills/unity-cli/SKILL.md")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-agents/.skill-lock.json")).toBe(true);
    expect(isActiveAllowlistedSyncKey("codeium-legacy/windsurf/mcp_config.json")).toBe(true);
    __setAppName("Cursor");
  });

  it("accepts Antigravity scoped paths and rejects non-markdown agents", () => {
    __setAppName("Antigravity IDE");
    expect(isActiveAllowlistedSyncKey("antigravity-user/settings.json")).toBe(true);
    expect(isActiveAllowlistedSyncKey("antigravity-user/keybindings.json")).toBe(true);
    expect(isActiveAllowlistedSyncKey("antigravity-user/snippets/demo.code-snippets")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-gemini/skills/foo/SKILL.md")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-gemini/rules/style.md")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-gemini/agents/reviewer.md")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-gemini/agents/data.json")).toBe(false);
    expect(isActiveAllowlistedSyncKey("dot-gemini/hooks.json")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-gemini/config.json")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-gemini/AGENTS.md")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-gemini-root/AGENTS.md")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-gemini-root/GEMINI.md")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-gemini/mcp_config.json")).toBe(true);
    expect(isActiveAllowlistedSyncKey("dot-gemini/projects/local.json")).toBe(false);
    expect(isActiveAllowlistedSyncKey("dot-gemini/plugins/plug/x.md")).toBe(false);
    expect(isActiveAllowlistedSyncKey("dot-agents/skills/bar/SKILL.md")).toBe(true);
    expect(isActiveAllowlistedSyncKey("grokbuild-user/settings.json")).toBe(false);
    __setAppName("Cursor");
  });

  it("drops the Antigravity MCP key when the toggle is off", () => {
    __setAppName("Antigravity IDE");
    __setMockGlobalConfig({ "mcp.syncEnabled": false });
    expect(isActiveAllowlistedSyncKey("dot-gemini/mcp_config.json")).toBe(false);
    expect(isActiveAllowlistedSyncKey("dot-gemini/config.json")).toBe(true);
    __setAppName("Cursor");
  });

  it("drops the windsurf MCP key when the toggle is off", () => {
    __setAppName("Devin Desktop");
    __setMockGlobalConfig({ "mcp.syncEnabled": false });
    expect(isActiveAllowlistedSyncKey("codeium-legacy/windsurf/mcp_config.json")).toBe(false);
    expect(isActiveAllowlistedSyncKey("devin-agent/config.json")).toBe(true);
    __setAppName("Cursor");
  });
});