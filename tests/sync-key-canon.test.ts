import { describe, expect, it } from "vitest";
import {
  canonicalManifestFiles,
  canonicalManifestHost,
  canonicalSyncKey,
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

  it("rewrites a legacy-only manifest onto canonical keys", () => {
    const files = canonicalManifestFiles({
      "dot-cursor/mcp.json": { checksum: "abc" },
    });
    expect(files).toEqual({
      "dot-grokbuild/mcp.json": { checksum: "abc" },
    });
  });
});
