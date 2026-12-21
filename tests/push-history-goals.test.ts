import { describe, expect, it } from "vitest";
import { pushGoalsFromSyncKeys } from "../src/push-history-goals.js";

describe("pushGoalsFromSyncKeys", () => {
  it("collapses written sync keys into display-order goal ids", () => {
    expect(
      pushGoalsFromSyncKeys([
        "dot-grokbuild/skills/a/SKILL.md",
        "grokbuild-user/settings.json",
        "grokbuild-user/vsix/acme.demo-1.0.0.vsix",
        "dot-gemini/AGENTS.md",
        "dot-gemini-root/AGENTS.md",
        "dot-gemini-root/GEMINI.md",
        "dot-gemini/mcp_config.json",
        "dot-agents/skills/x/SKILL.md",
        "dot-agents/.skill-lock.json",
        "antigravity-user/keybindings.json",
        "devin-ide/snippets/demo.code-snippets",
        "devin-agent/hooks.v1.json",
        "dot-gemini/config.json",
        "dot-gemini/rules/style.md",
        "dot-gemini/agents/reviewer.md",
      ])
    ).toEqual([
      "settings",
      "keybindings",
      "snippets",
      "vsix",
      "hooks",
      "skills",
      "agents",
      "rules",
      "mcp",
      "agentsMd",
      "geminiMd",
      "dotAgents",
      "config",
    ]);
  });

  it("ignores keys that are not a named category", () => {
    expect(pushGoalsFromSyncKeys(["dot-grokbuild/notes.txt", ""])).toEqual([]);
  });

  it("categorizes a skill's own AGENTS.md as skills, not agentsMd", () => {
    expect(pushGoalsFromSyncKeys(["dot-grokbuild/skills/x/AGENTS.md"])).toEqual(["skills"]);
    expect(pushGoalsFromSyncKeys(["dot-agents/skills/x/AGENTS.md"])).toEqual(["dotAgents"]);
    expect(pushGoalsFromSyncKeys(["dot-gemini/AGENTS.md"])).toEqual(["agentsMd"]);
    expect(pushGoalsFromSyncKeys(["devin-agent/agents/reviewer/AGENTS.md"])).toEqual(["agents"]);
  });
});
