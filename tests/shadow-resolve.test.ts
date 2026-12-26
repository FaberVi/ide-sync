import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  partitionShadowBlockedKeys,
  removeDivergentShadowFiles,
  shadowAbsForKey,
} from "../src/status-preview.js";

describe("shadowAbsForKey", () => {
  const dotCursor = path.join("root", "dot");

  it("maps skills keys under the shadow skills dir, preserving casing", () => {
    expect(
      shadowAbsForKey("dot-grokbuild/skills/FooBar/SKILL.md", dotCursor)
    ).toBe(path.join(dotCursor, "skills", "FooBar", "SKILL.md"));
    expect(
      shadowAbsForKey("ide-sync/dot-cursor/skills/demo/a.md", dotCursor)
    ).toBe(path.join(dotCursor, "skills", "demo", "a.md"));
  });

  it("rejects non-skills, empty-rest, and malformed keys", () => {
    expect(shadowAbsForKey("grokbuild-user/settings.json", dotCursor)).toBeUndefined();
    expect(shadowAbsForKey("dot-grokbuild/skills", dotCursor)).toBeUndefined();
    expect(shadowAbsForKey("dot-grokbuild/skills/../outside.md", dotCursor)).toBeUndefined();
    expect(shadowAbsForKey("dot-grokbuild/skills/foo:bar.md", dotCursor)).toBeUndefined();
  });
});

describe("partitionShadowBlockedKeys", () => {
  it("deletes only shadow keys whose agent-store counterpart exists", () => {
    const result = partitionShadowBlockedKeys(
      [
        "dot-grokbuild/skills/foo/SKILL.md",
        "dot-grokbuild/skills/shadow-only/SKILL.md",
        "dot-grokbuild/skills/bar/readme.md",
      ],
      [
        "dot-grokbuild/skills/foo/SKILL.md",
        "grokbuild-user/settings.json",
      ]
    );
    expect(result.deletable).toEqual(["dot-grokbuild/skills/foo/SKILL.md"]);
    expect(result.missingStoreCounterpart).toEqual([
      "dot-grokbuild/skills/shadow-only/SKILL.md",
      "dot-grokbuild/skills/bar/readme.md",
    ]);
  });

  it("matches a store counterpart through the structural skills-segment fold", () => {
    const result = partitionShadowBlockedKeys(
      ["dot-grokbuild/skills/foo/SKILL.md"],
      ["dot-grokbuild/SKILLS/foo/SKILL.md"]
    );
    expect(result.deletable).toEqual(["dot-grokbuild/skills/foo/SKILL.md"]);
    expect(result.missingStoreCounterpart).toEqual([]);
  });

  it("keeps every key when the store holds no counterpart at all", () => {
    const result = partitionShadowBlockedKeys(
      ["dot-grokbuild/skills/foo/SKILL.md"],
      []
    );
    expect(result.deletable).toEqual([]);
    expect(result.missingStoreCounterpart).toEqual([
      "dot-grokbuild/skills/foo/SKILL.md",
    ]);
    expect(partitionShadowBlockedKeys([], ["dot-grokbuild/skills/x/y.md"])).toEqual({
      deletable: [],
      missingStoreCounterpart: [],
    });
  });
});

describe("removeDivergentShadowFiles", () => {
  let tmp = "";

  afterEach(async () => {
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  async function fixture() {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-shadow-resolve-"));
    const dotCursor = path.join(tmp, "dot");
    const skillsRoot = path.join(dotCursor, "skills");
    await fs.mkdir(path.join(skillsRoot, "foo", "sub"), { recursive: true });
    await fs.writeFile(path.join(skillsRoot, "foo", "SKILL.md"), "stale\n");
    await fs.writeFile(path.join(skillsRoot, "foo", "sub", "extra.md"), "stale\n");
    await fs.writeFile(path.join(skillsRoot, "operations.json"), "{}\n");
    await fs.mkdir(path.join(skillsRoot, "keep"), { recursive: true });
    await fs.writeFile(path.join(skillsRoot, "keep", "SKILL.md"), "keep\n");
    return { dotCursor, skillsRoot };
  }

  it("deletes divergent files and prunes emptied skill folders, keeping the rest", async () => {
    const { dotCursor, skillsRoot } = await fixture();
    const result = await removeDivergentShadowFiles(
      [
        "dot-grokbuild/skills/foo/SKILL.md",
        "dot-grokbuild/skills/foo/sub/extra.md",
        "dot-grokbuild/skills/operations.json",
      ],
      dotCursor
    );
    expect(result.failed).toEqual([]);
    expect(result.removed).toHaveLength(3);
    await expect(fs.access(path.join(skillsRoot, "foo"))).rejects.toThrow();
    await expect(fs.access(path.join(skillsRoot, "operations.json"))).rejects.toThrow();
    // Skills root and untouched siblings survive.
    expect((await fs.stat(skillsRoot)).isDirectory()).toBe(true);
    expect(
      await fs.readFile(path.join(skillsRoot, "keep", "SKILL.md"), "utf8")
    ).toBe("keep\n");
  });

  it("removes a file addressed through a linked shadow folder without removing the link", async () => {
    const { dotCursor, skillsRoot } = await fixture();
    const realDir = path.join(tmp, "real-skill");
    await fs.mkdir(realDir, { recursive: true });
    await fs.writeFile(path.join(realDir, "target.md"), "real\n");
    const linkDir = path.join(skillsRoot, "linkdir");
    try {
      await fs.symlink(
        realDir,
        linkDir,
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    const result = await removeDivergentShadowFiles(
      ["dot-grokbuild/skills/linkdir/target.md"],
      dotCursor
    );
    expect(result.failed).toEqual([]);
    // The addressed file is gone; the link folder itself is not
    // recursed into or removed by the prune (it still resolves).
    await expect(fs.access(path.join(realDir, "target.md"))).rejects.toThrow();
    expect((await fs.lstat(linkDir)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(path.join(skillsRoot, "keep", "SKILL.md"), "utf8")).toBe(
      "keep\n"
    );
  });

  it("refuses directory keys and outside keys, counts missing files as removed", async () => {
    const { dotCursor, skillsRoot } = await fixture();
    const result = await removeDivergentShadowFiles(
      [
        "dot-grokbuild/skills/foo",
        "dot-grokbuild/skills/gone/SKILL.md",
        "grokbuild-user/settings.json",
      ],
      dotCursor
    );
    expect(result.failed).toEqual([
      "dot-grokbuild/skills/foo",
      "grokbuild-user/settings.json",
    ]);
    expect(result.removed).toEqual(["dot-grokbuild/skills/gone/SKILL.md"]);
    // The directory key was not recursed into.
    expect(
      await fs.readFile(path.join(skillsRoot, "foo", "SKILL.md"), "utf8")
    ).toBe("stale\n");
  });
});
