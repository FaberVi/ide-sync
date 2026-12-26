import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  collectSkillConflictWarnings,
  findLinkedSkillPathsDetailed,
  isSafeSkillFolderPath,
  keyUnderSkillPrefix,
  keysCoveredBySkillFolders,
  missingRemoteSkillFiles,
  planSkillFolderWipes,
  skillConflictExtraLocalFiles,
  skillFolderAbsolutePath,
  skillFolderAbsolutePaths,
  skillFolderDisplayName,
  skillFolderPrefix,
} from "../src/sync-skill-folders.js";
import { syncKeyToGistFileName } from "../src/paths.js";

describe("isSafeSkillFolderPath canonical containers", () => {
  const dotCursor = path.join(os.tmpdir(), "ide-sync-test-dot");
  const cursorUser = path.join(os.tmpdir(), "ide-sync-test-user");
  const agentStoreFiles = path.join(os.tmpdir(), "ide-sync-test-store", "files");

  it("accepts only the canonical container while the store is canonical", () => {
    const roots = {
      cursorUser,
      dotCursor,
      agentStoreFiles,
      agentStoreSkillsCanonical: true,
    };
    expect(isSafeSkillFolderPath(path.join(agentStoreFiles, "skills", "foo"), roots)).toBe(true);
    expect(isSafeSkillFolderPath(path.join(dotCursor, "skills", "foo"), roots)).toBe(false);
    expect(isSafeSkillFolderPath(path.join(cursorUser, "skills", "foo"), roots)).toBe(true);
  });

  it("accepts only the ~/.cursor container while not canonical", () => {
    const roots = {
      cursorUser,
      dotCursor,
      agentStoreFiles,
      agentStoreSkillsCanonical: false,
    };
    expect(isSafeSkillFolderPath(path.join(dotCursor, "skills", "foo"), roots)).toBe(true);
    expect(isSafeSkillFolderPath(path.join(agentStoreFiles, "skills", "foo"), roots)).toBe(false);
  });

  it("rejects every container while canonical-but-unresolved or blocked", () => {
    const unresolved = {
      cursorUser,
      dotCursor,
      agentStoreSkillsCanonical: true,
    };
    expect(
      isSafeSkillFolderPath(path.join(dotCursor, "skills", "foo"), unresolved)
    ).toBe(false);
    const blocked = {
      cursorUser,
      dotCursor,
      agentStoreFiles,
      agentStoreSkillsCanonical: false,
      agentStoreBlocked: true,
    };
    expect(
      isSafeSkillFolderPath(path.join(dotCursor, "skills", "foo"), blocked)
    ).toBe(false);
    expect(
      isSafeSkillFolderPath(path.join(agentStoreFiles, "skills", "foo"), blocked)
    ).toBe(false);
  });
});

describe("skillFolderPrefix", () => {
  it("returns prefix for live skills under both roots", () => {
    expect(skillFolderPrefix("dot-grokbuild/skills/foo/SKILL.md")).toBe(
      "dot-grokbuild/skills/foo"
    );
    expect(skillFolderPrefix("dot-grokbuild/skills/foo/scripts/run.py")).toBe(
      "dot-grokbuild/skills/foo"
    );
    expect(skillFolderPrefix("grokbuild-user/skills/bar/SKILL.md")).toBe(
      "grokbuild-user/skills/bar"
    );
    expect(skillFolderPrefix("dot-cursor/skills/foo/SKILL.md")).toBe(
      "dot-cursor/skills/foo"
    );
  });

  it("keeps grokbuild-user/skills/bar distinct from dot-grokbuild/skills/bar", () => {
    expect(skillFolderPrefix("grokbuild-user/skills/bar/SKILL.md")).not.toBe(
      skillFolderPrefix("dot-grokbuild/skills/bar/SKILL.md")
    );
  });

  it("treats a legitimate *-workspace skill with top-level SKILL.md as a skill", () => {
    expect(skillFolderPrefix("dot-grokbuild/skills/my-agent-workspace/SKILL.md")).toBe(
      "dot-grokbuild/skills/my-agent-workspace"
    );
  });

  it("returns undefined for artifacts, settings, and malformed names", () => {
    expect(
      skillFolderPrefix("dot-grokbuild/skills/foo-workspace/iteration-1/SKILL.md")
    ).toBeUndefined();
    expect(
      skillFolderPrefix(
        "dot-grokbuild/skills/foo-workspace/skill-snapshot/SKILL.md"
      )
    ).toBeUndefined();
    expect(skillFolderPrefix("dot-grokbuild/skills/skill-snapshot/SKILL.md")).toBeUndefined();
    expect(skillFolderPrefix("grokbuild-user/settings.json")).toBeUndefined();
    expect(skillFolderPrefix("dot-grokbuild/rules/foo.mdc")).toBeUndefined();
    expect(skillFolderPrefix("dot-grokbuild/commands/x.md")).toBeUndefined();
    expect(skillFolderPrefix("dot-grokbuild/skills/operations.json")).toBeUndefined();
    expect(skillFolderPrefix("dot-grokbuild/skills/.pinned-skills.json")).toBeUndefined();
    expect(skillFolderPrefix("dot-grokbuild/skills")).toBeUndefined();
    expect(skillFolderPrefix("dot-grokbuild/skills/.")).toBeUndefined();
    expect(skillFolderPrefix("dot-grokbuild/skills/../escape/SKILL.md")).toBeUndefined();
  });

  it("folds a case-variant SKILLS segment, preserving the folder name case", () => {
    expect(skillFolderPrefix("dot-grokbuild/SKILLS/Foo/SKILL.md")).toBe(
      "dot-grokbuild/skills/Foo"
    );
    expect(
      skillFolderPrefix("codeium-legacy/windsurf/SKILLS/Demo/SKILL.md")
    ).toBe("codeium-legacy/windsurf/skills/Demo");
  });
});

describe("keyUnderSkillPrefix", () => {
  it("matches exact prefix and children, not sibling -workspace", () => {
    const prefix = "dot-grokbuild/skills/foo";
    expect(keyUnderSkillPrefix("dot-grokbuild/skills/foo", prefix)).toBe(true);
    expect(keyUnderSkillPrefix("dot-grokbuild/skills/foo/SKILL.md", prefix)).toBe(true);
    expect(keyUnderSkillPrefix("dot-grokbuild/skills/foo/scripts/a.py", prefix)).toBe(
      true
    );
    expect(
      keyUnderSkillPrefix("dot-grokbuild/skills/foo-workspace/SKILL.md", prefix)
    ).toBe(false);
    expect(keyUnderSkillPrefix("dot-grokbuild/skills/foobar/SKILL.md", prefix)).toBe(
      false
    );
  });

  it("matches a case-variant SKILLS segment structurally on every platform", () => {
    expect(
      keyUnderSkillPrefix(
        "dot-grokbuild/SKILLS/foo/SKILL.md",
        "dot-grokbuild/skills/foo"
      )
    ).toBe(true);
  });

  it.skipIf(process.platform === "linux")(
    "folds the folder name case on case-folding platforms",
    () => {
      expect(
        keyUnderSkillPrefix(
          "dot-grokbuild/skills/FOO/SKILL.md",
          "dot-grokbuild/skills/foo"
        )
      ).toBe(true);
    }
  );
});

describe("planSkillFolderWipes", () => {
  it("replaces remote skills and deletes enumerated local-only skills", () => {
    const planned = planSkillFolderWipes({
      remoteKeys: [
        "dot-grokbuild/skills/foo/SKILL.md",
        "grokbuild-user/settings.json",
      ],
      localKeys: [
        "dot-grokbuild/skills/foo/SKILL.md",
        "dot-grokbuild/skills/new-local/SKILL.md",
        "grokbuild-user/settings.json",
      ],
      keepLocalKeys: new Set(),
    });
    expect(planned.replace).toEqual(["dot-grokbuild/skills/foo"]);
    expect(planned.deleteLocalOnly).toEqual(["dot-grokbuild/skills/new-local"]);
  });

  it("skips replace and deleteLocalOnly when any file in the folder is Keep Local", () => {
    const planned = planSkillFolderWipes({
      remoteKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
      localKeys: [
        "dot-grokbuild/skills/foo/SKILL.md",
        "dot-grokbuild/skills/kept/SKILL.md",
      ],
      keepLocalKeys: new Set([
        "dot-grokbuild/skills/foo/scripts/a.py",
        "dot-grokbuild/skills/kept/SKILL.md",
      ]),
    });
    expect(planned.replace).toEqual([]);
    expect(planned.deleteLocalOnly).toEqual([]);
  });

  it("does not plan wipe from artifact keys", () => {
    const planned = planSkillFolderWipes({
      remoteKeys: [
        "dot-grokbuild/skills/foo-workspace/iteration-1/SKILL.md",
        "dot-grokbuild/skills/foo-workspace/skill-snapshot/SKILL.md",
      ],
      localKeys: [
        "dot-grokbuild/skills/foo-workspace/iteration-1/SKILL.md",
      ],
      keepLocalKeys: new Set(),
    });
    expect(planned.replace).toEqual([]);
    expect(planned.deleteLocalOnly).toEqual([]);
  });

  it("does not treat leftover-only folders as deleteLocalOnly", () => {
    const planned = planSkillFolderWipes({
      remoteKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
      localKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
      keepLocalKeys: new Set(),
    });
    expect(planned.deleteLocalOnly).toEqual([]);
  });
});

describe("skillConflictExtraLocalFiles", () => {
  it("warns when a skill has a conflict plus other local files", () => {
    const warnings = skillConflictExtraLocalFiles({
      conflicts: [{ relativeSyncKey: "dot-grokbuild/skills/foo/SKILL.md" }],
      localSkillFileKeys: [
        "dot-grokbuild/skills/foo/SKILL.md",
        "dot-grokbuild/skills/foo/scripts/a.py",
      ],
    });
    expect(warnings).toEqual([{ prefix: "dot-grokbuild/skills/foo", extraCount: 1 }]);
  });

  it("does not warn when every local skill file is in conflict", () => {
    const warnings = skillConflictExtraLocalFiles({
      conflicts: [
        { relativeSyncKey: "dot-grokbuild/skills/foo/SKILL.md" },
        { relativeSyncKey: "dot-grokbuild/skills/foo/scripts/a.py" },
      ],
      localSkillFileKeys: [
        "dot-grokbuild/skills/foo/SKILL.md",
        "dot-grokbuild/skills/foo/scripts/a.py",
      ],
    });
    expect(warnings).toEqual([]);
  });

  it("does not warn for settings conflicts", () => {
    const warnings = skillConflictExtraLocalFiles({
      conflicts: [{ relativeSyncKey: "grokbuild-user/settings.json" }],
      localSkillFileKeys: ["grokbuild-user/settings.json", "grokbuild-user/keybindings.json"],
    });
    expect(warnings).toEqual([]);
  });

  it("counts leftover node_modules files and excludes sibling workspace", () => {
    const warnings = skillConflictExtraLocalFiles({
      conflicts: [{ relativeSyncKey: "dot-grokbuild/skills/foo/SKILL.md" }],
      localSkillFileKeys: [
        "dot-grokbuild/skills/foo/SKILL.md",
        "dot-grokbuild/skills/foo/node_modules/leftpad/index.js",
        "dot-grokbuild/skills/foo-workspace/SKILL.md",
        "dot-grokbuild/skills/foo-workspace/helper.py",
      ],
    });
    expect(warnings).toEqual([{ prefix: "dot-grokbuild/skills/foo", extraCount: 1 }]);
  });
});

describe("collectSkillConflictWarnings", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-skill-warn-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("walks leftover files in the skill dir and ignores the sibling workspace", async () => {
    const dotCursor = path.join(tmpDir, ".cursor");
    const foo = path.join(dotCursor, "skills", "foo");
    const workspace = path.join(dotCursor, "skills", "foo-workspace");
    await fs.mkdir(path.join(foo, "node_modules", "leftpad"), { recursive: true });
    await fs.writeFile(path.join(foo, "SKILL.md"), "# foo\n");
    await fs.writeFile(path.join(foo, "node_modules", "leftpad", "index.js"), "module.exports=1\n");
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, "SKILL.md"), "# workspace\n");
    await fs.writeFile(path.join(workspace, "helper.py"), "print(1)\n");

    const warnings = await collectSkillConflictWarnings(
      [{ relativeSyncKey: "dot-grokbuild/skills/foo/SKILL.md" }],
      { cursorUser: path.join(tmpDir, "user"), dotCursor }
    );
    expect(warnings).toEqual([{ prefix: "dot-grokbuild/skills/foo", extraCount: 1 }]);
  });
});

describe("missingRemoteSkillFiles", () => {
  it("reports replace keys absent from the snapshot", () => {
    const missing = missingRemoteSkillFiles({
      replacePrefixes: ["dot-grokbuild/skills/foo"],
      remoteKeys: [
        "dot-grokbuild/skills/foo/SKILL.md",
        "dot-grokbuild/skills/foo/scripts/a.py",
        "grokbuild-user/settings.json",
      ],
      remoteFileNames: new Set(["dot-grokbuild--skills--foo--SKILL.md"]),
      syncKeyToGistFileName,
    });
    expect(missing).toEqual(["dot-grokbuild/skills/foo/scripts/a.py"]);
  });

  it("does not treat denylisted leftover keys as missing snapshot files", () => {
    const missing = missingRemoteSkillFiles({
      replacePrefixes: ["dot-grokbuild/skills/foo"],
      remoteKeys: [
        "dot-grokbuild/skills/foo/SKILL.md",
        "dot-grokbuild/skills/foo/node_modules/leftpad/index.js",
      ],
      remoteFileNames: new Set(["dot-grokbuild--skills--foo--SKILL.md"]),
      syncKeyToGistFileName,
    });
    expect(missing).toEqual([]);
  });
});

describe("skill folder path helpers", () => {
  it("builds absolute dirs via SKILL.md dirname and rejects roots", () => {
    const roots = {
      cursorUser: path.join(os.tmpdir(), "cursor-sync-user-root"),
      dotCursor: path.join(os.tmpdir(), "cursor-sync-dot-root"),
    };
    const abs = skillFolderAbsolutePath("dot-grokbuild/skills/foo", roots);
    expect(abs).toBe(path.join(roots.dotCursor, "skills", "foo"));
    expect(skillFolderDisplayName("dot-grokbuild/skills/foo")).toBe("foo");
    expect(isSafeSkillFolderPath(abs!, roots)).toBe(true);
    expect(isSafeSkillFolderPath(roots.dotCursor, roots)).toBe(false);
    expect(isSafeSkillFolderPath(path.join(roots.dotCursor, "skills"), roots)).toBe(
      false
    );
    expect(
      isSafeSkillFolderPath(path.join(roots.dotCursor, "skills", "foo-workspace"), roots)
    ).toBe(true);
  });

  it("keysCoveredBySkillFolders uses exact prefix", () => {
    const covered = keysCoveredBySkillFolders(
      [
        "dot-grokbuild/skills/foo/SKILL.md",
        "dot-grokbuild/skills/foo-workspace/SKILL.md",
        "grokbuild-user/settings.json",
      ],
      ["dot-grokbuild/skills/foo"]
    );
    expect(covered).toEqual(["dot-grokbuild/skills/foo/SKILL.md"]);
  });

  it("resolves a canonical skill folder to the single store path", () => {
    const roots = {
      cursorUser: path.join(os.tmpdir(), "cursor-sync-user-root"),
      dotCursor: path.join(os.tmpdir(), "cursor-sync-dot-root"),
      agentStoreFiles: path.join(os.tmpdir(), "cursor-sync-store", "files"),
      agentStoreSkillsCanonical: true,
    };
    expect(skillFolderAbsolutePaths("dot-grokbuild/skills/foo", roots)).toEqual([
      path.join(roots.agentStoreFiles, "skills", "foo"),
    ]);
    expect(skillFolderAbsolutePaths("dot-cursor/skills/foo", roots)).toEqual([
      path.join(roots.agentStoreFiles, "skills", "foo"),
    ]);
  });

  it("reports the unresolved sentinel for canonical-but-unresolvable roots", async () => {
    const roots = {
      cursorUser: path.join(os.tmpdir(), "cursor-sync-user-sentinel"),
      dotCursor: path.join(os.tmpdir(), "cursor-sync-dot-sentinel"),
      agentStoreSkillsCanonical: true,
    };
    const detailed = await findLinkedSkillPathsDetailed(roots);
    expect(detailed.linked).toEqual(["<agent-store-skills-unresolved>"]);
  });

  it("reports the unresolved sentinel for blocked roots", async () => {
    const roots = {
      cursorUser: path.join(os.tmpdir(), "cursor-sync-user-blocked"),
      dotCursor: path.join(os.tmpdir(), "cursor-sync-dot-blocked"),
      agentStoreFiles: path.join(os.tmpdir(), "cursor-sync-store-blocked", "files"),
      agentStoreSkillsCanonical: false,
      agentStoreBlocked: true,
    };
    const detailed = await findLinkedSkillPathsDetailed(roots);
    expect(detailed.linked).toEqual(["<agent-store-skills-unresolved>"]);
  });
});
