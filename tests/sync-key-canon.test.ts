import { describe, expect, it } from "vitest";
import {
  canonicalManifestFiles,
  canonicalManifestHost,
  canonicalSyncKey,
  canonicalizeSyncKeyCase,
} from "../src/sync-key-canon.js";

describe("canonicalSyncKey", () => {
  it("rewrites legacy Grok Build nested and dashed keys", () => {
    expect(canonicalSyncKey("cursor-user/settings.json")).toBe(
      "grokbuild-user/settings.json"
    );
    expect(canonicalSyncKey("dot-cursor/skills/foo/SKILL.md")).toBe(
      "dot-grokbuild/skills/foo/SKILL.md"
    );
    expect(canonicalSyncKey("cursor-user--extensions.json")).toBe(
      "grokbuild-user--extensions.json"
    );
    expect(canonicalSyncKey("dot-cursor--mcp.json")).toBe(
      "dot-grokbuild--mcp.json"
    );
  });

  it("leaves canonical, Devin, and Antigravity keys unchanged", () => {
    expect(canonicalSyncKey("grokbuild-user/settings.json")).toBe(
      "grokbuild-user/settings.json"
    );
    expect(canonicalSyncKey("devin-ide/settings.json")).toBe(
      "devin-ide/settings.json"
    );
    expect(canonicalSyncKey("antigravity-user/settings.json")).toBe(
      "antigravity-user/settings.json"
    );
    expect(canonicalSyncKey("dot-gemini/config.json")).toBe(
      "dot-gemini/config.json"
    );
  });
});

describe("canonicalManifestHost", () => {
  it("maps cursor and grokbuild to grokbuild", () => {
    expect(canonicalManifestHost("cursor")).toBe("grokbuild");
    expect(canonicalManifestHost("grokbuild")).toBe("grokbuild");
    expect(canonicalManifestHost("devin")).toBe("devin");
    expect(canonicalManifestHost("antigravity")).toBe("antigravity");
    expect(canonicalManifestHost(undefined)).toBeUndefined();
    // Unknown or case-variant hosts stay unmapped: callers fail closed.
    expect(canonicalManifestHost("Cursor")).toBeUndefined();
    expect(canonicalManifestHost("vscode")).toBeUndefined();
    expect(canonicalManifestHost("")).toBeUndefined();
  });
});

describe("canonicalManifestFiles", () => {
  it("prefers the already-canonical entry when both keys exist", () => {
    const files = canonicalManifestFiles({
      "cursor-user/settings.json": { checksum: "legacy" },
      "grokbuild-user/settings.json": { checksum: "canonical" },
    });
    expect(files).toEqual({
      "grokbuild-user/settings.json": { checksum: "canonical" },
    });
  });

  it("prefers the already-canonical entry in the reverse key order too", () => {
    const files = canonicalManifestFiles({
      "grokbuild-user/settings.json": { checksum: "canonical" },
      "cursor-user/settings.json": { checksum: "legacy" },
    });
    expect(files).toEqual({
      "grokbuild-user/settings.json": { checksum: "canonical" },
    });
  });

  it("keeps nested and dashed legacy forms on distinct canonical keys", () => {
    const files = canonicalManifestFiles({
      "cursor-user/settings.json": { checksum: "nested" },
      "cursor-user--settings.json": { checksum: "dashed" },
    });
    expect(files).toEqual({
      "grokbuild-user/settings.json": { checksum: "nested" },
      "grokbuild-user--settings.json": { checksum: "dashed" },
    });
  });

  it("rewrites a legacy-only manifest onto canonical keys", () => {
    const files = canonicalManifestFiles({
      "dot-cursor/mcp.json": { checksum: "abc" },
    });
    expect(files).toEqual({
      "dot-grokbuild/mcp.json": { checksum: "abc" },
    });
  });

  it("prefers a case-variant over a legacy spelling regardless of order", () => {
    const files = canonicalManifestFiles({
      "cursor-user/settings.json": { checksum: "legacy" },
      "grokbuild-user/SETTINGS.JSON": { checksum: "case-variant" },
    });
    expect(files).toEqual({
      "grokbuild-user/settings.json": { checksum: "case-variant" },
    });
  });

  it("discards keys whose canonical form has an empty segment", () => {
    const files = canonicalManifestFiles({
      "dot-grokbuild//settings.json": { checksum: "double-slash" },
      "dot-grokbuild/settings.json/": { checksum: "trailing" },
      "dot-grokbuild/hooks.json": { checksum: "real" },
    });
    expect(files).toEqual({
      "dot-grokbuild/hooks.json": { checksum: "real" },
    });
  });
});

describe("canonicalizeSyncKeyCase", () => {
  it("folds structural casing on cursor keys, preserving content names", () => {
    expect(canonicalizeSyncKeyCase("dot-grokbuild/SKILLS/Foo/SKILL.md")).toBe(
      "dot-grokbuild/skills/Foo/SKILL.md"
    );
    expect(canonicalizeSyncKeyCase("grokbuild-user/SETTINGS.JSON")).toBe(
      "grokbuild-user/settings.json"
    );
    expect(canonicalizeSyncKeyCase("dot-grokbuild/SETTINGS.JSON")).toBe(
      "dot-grokbuild/settings.json"
    );
    expect(canonicalizeSyncKeyCase("dot-grokbuild/HOOKS.JSON")).toBe(
      "dot-grokbuild/hooks.json"
    );
    expect(canonicalizeSyncKeyCase("grokbuild-user/SNIPPETS/MySnippet.json")).toBe(
      "grokbuild-user/snippets/MySnippet.json"
    );
    expect(canonicalizeSyncKeyCase("dot-grokbuild/AGENTS/Notes.MD")).toBe(
      "dot-grokbuild/agents/Notes.md"
    );
    expect(canonicalizeSyncKeyCase("dot-grokbuild/VSIX/Pkg.VSIX")).toBe(
      "dot-grokbuild/vsix/Pkg.VSIX"
    );
    expect(canonicalizeSyncKeyCase("dot-cursor/SKILLS/Foo/SKILL.md")).toBe(
      "dot-grokbuild/skills/Foo/SKILL.md"
    );
  });

  it("folds structural casing on scoped keys, including nested windsurf paths", () => {
    expect(
      canonicalizeSyncKeyCase("codeium-legacy/WINDSURF/MCP_CONFIG.JSON")
    ).toBe("codeium-legacy/windsurf/mcp_config.json");
    expect(
      canonicalizeSyncKeyCase("codeium-legacy/Windsurf/SKILLS/Demo/SKILL.md")
    ).toBe("codeium-legacy/windsurf/skills/Demo/SKILL.md");
    expect(
      canonicalizeSyncKeyCase("codeium-legacy/windsurf/MEMORIES/GLOBAL_RULES.MD")
    ).toBe("codeium-legacy/windsurf/memories/global_rules.md");
    expect(canonicalizeSyncKeyCase("devin-agent/HOOKS.V1.JSON")).toBe(
      "devin-agent/hooks.v1.json"
    );
    expect(canonicalizeSyncKeyCase("devin-agent/AGENTS/MyAgent.MD")).toBe(
      "devin-agent/agents/MyAgent.md"
    );
    expect(canonicalizeSyncKeyCase("antigravity-user/SETTINGS.JSON")).toBe(
      "antigravity-user/settings.json"
    );
    expect(canonicalizeSyncKeyCase("dot-agents/SKILLS/Demo/SKILL.md")).toBe(
      "dot-agents/skills/Demo/SKILL.md"
    );
  });

  it("maps lowercase title files to title case and folds case variants onto them", () => {
    expect(canonicalizeSyncKeyCase("dot-gemini/agents.md")).toBe(
      "dot-gemini/AGENTS.md"
    );
    expect(canonicalizeSyncKeyCase("dot-gemini/AGENTS.MD")).toBe(
      "dot-gemini/AGENTS.md"
    );
    expect(canonicalizeSyncKeyCase("dot-gemini/gemini.md")).toBe(
      "dot-gemini/GEMINI.md"
    );
    expect(canonicalizeSyncKeyCase("dot-gemini-root/GEMINI.MD")).toBe(
      "dot-gemini-root/GEMINI.md"
    );
    expect(canonicalizeSyncKeyCase("dot-gemini-root/GEMINI.md")).toBe(
      "dot-gemini-root/GEMINI.md"
    );
  });

  it("folds windsurf global_workflows and .skill-lock.json", () => {
    expect(
      canonicalizeSyncKeyCase(
        "codeium-legacy/WINDSURF/GLOBAL_WORKFLOWS/MyFlow.MD"
      )
    ).toBe("codeium-legacy/windsurf/global_workflows/MyFlow.md");
    expect(canonicalizeSyncKeyCase("dot-agents/.SKILL-LOCK.JSON")).toBe(
      "dot-agents/.skill-lock.json"
    );
    expect(canonicalizeSyncKeyCase("dot-grokbuild/.SKILL-LOCK.JSON")).toBe(
      "dot-grokbuild/.skill-lock.json"
    );
  });

  it("folds title files only under the gemini prefixes", () => {
    // Title-case is an Antigravity ~/.gemini/config fact: folding
    // agents.md under devin prefixes would invent a file Devin never
    // reads, so spelling is preserved verbatim there.
    expect(canonicalizeSyncKeyCase("devin-agent/agents.md")).toBe(
      "devin-agent/agents.md"
    );
    expect(canonicalizeSyncKeyCase("devin-agent/AGENTS.MD")).toBe(
      "devin-agent/AGENTS.MD"
    );
    expect(canonicalizeSyncKeyCase("devin-ide/gemini.md")).toBe(
      "devin-ide/gemini.md"
    );
  });

  it("folds dashed cursor keys on the -- separator, legacy included", () => {
    expect(canonicalizeSyncKeyCase("CURSOR-USER--SETTINGS.JSON")).toBe(
      "grokbuild-user--settings.json"
    );
    expect(
      canonicalizeSyncKeyCase("dot-cursor--SKILLS--Foo--SKILL.md")
    ).toBe("dot-grokbuild--skills--Foo--SKILL.md");
    expect(canonicalizeSyncKeyCase("grokbuild-user--Settings.JSON")).toBe(
      "grokbuild-user--settings.json"
    );
  });

  it("leaves already-canonical keys untouched", () => {
    for (const key of [
      "dot-grokbuild/skills/Foo/SKILL.md",
      "grokbuild-user/settings.json",
      "devin-agent/hooks.v1.json",
      "codeium-legacy/windsurf/mcp_config.json",
      "dot-gemini/AGENTS.md",
    ]) {
      expect(canonicalizeSyncKeyCase(key)).toBe(key);
    }
  });
});
