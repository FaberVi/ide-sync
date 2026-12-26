import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { planCloneToCursor } from "../src/sync-copy.js";
import * as paths from "../src/paths.js";
import {
  omitIntentionalDeletions,
  resolveIntentionalDeletions,
} from "../src/intentional-deletions.js";

describe("planCloneToCursor intentional deletions", () => {
  let tmp = "";

  afterEach(async () => {
    vi.restoreAllMocks();
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it("does not write rules or a deleted skill, and still writes a live skill", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-deletions-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const base = path.join(clone, "cursor-sync");
    await fs.mkdir(path.join(dotCursor, "rules"), { recursive: true });
    await fs.mkdir(path.join(dotCursor, "skills", "bar"), { recursive: true });
    await fs.mkdir(cursorUser, { recursive: true });
    await fs.mkdir(path.join(base, "dot-grokbuild", "rules"), { recursive: true });
    await fs.mkdir(path.join(base, "dot-grokbuild", "skills", "foo"), { recursive: true });
    await fs.mkdir(path.join(base, "dot-grokbuild", "skills", "bar"), { recursive: true });
    await fs.mkdir(path.join(base, "grokbuild-user"), { recursive: true });

    const settings = path.join(cursorUser, "settings.json");
    const keep = path.join(dotCursor, "rules", "keep.mdc");
    const bar = path.join(dotCursor, "skills", "bar", "SKILL.md");
    await fs.writeFile(settings, "{}");
    await fs.writeFile(keep, "local-keep");
    await fs.writeFile(bar, "local-bar");
    await fs.writeFile(path.join(base, "grokbuild-user", "settings.json"), "{}");
    await fs.writeFile(path.join(base, "dot-grokbuild", "rules", "keep.mdc"), "remote-keep");
    await fs.writeFile(path.join(base, "dot-grokbuild", "rules", "old.mdc"), "remote-old");
    await fs.writeFile(path.join(base, "dot-grokbuild", "skills", "foo", "SKILL.md"), "remote-foo");
    await fs.writeFile(path.join(base, "dot-grokbuild", "skills", "foo", "notes.md"), "never-local");
    await fs.writeFile(path.join(base, "dot-grokbuild", "skills", "bar", "SKILL.md"), "remote-bar");
    const { computeChecksum } = await import("../src/packaging.js");
    const stored: Record<string, string> = {
      "grokbuild-user/settings.json": "{}",
      "dot-grokbuild/rules/keep.mdc": "remote-keep",
      "dot-grokbuild/rules/old.mdc": "remote-old",
      "dot-grokbuild/skills/foo/SKILL.md": "remote-foo",
      "dot-grokbuild/skills/foo/notes.md": "never-local",
      "dot-grokbuild/skills/bar/SKILL.md": "remote-bar",
    };
    await fs.writeFile(
      path.join(base, "manifest.json"),
      JSON.stringify({
        version: 2,
        files: Object.fromEntries(
          Object.entries(stored).map(([key, content]) => [
            key,
            {
              checksum: computeChecksum(Buffer.from(content, "utf8")),
              sizeBytes: Buffer.byteLength(content, "utf8"),
            },
          ])
        ),
      })
    );

    const localKeys = [
      "grokbuild-user/settings.json",
      "dot-grokbuild/rules/keep.mdc",
      "dot-grokbuild/skills/bar/SKILL.md",
    ];
    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({
      incompleteDirs: [],
      entries: [
        { absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" },
        { absolutePath: keep, relativeSyncKey: "dot-grokbuild/rules/keep.mdc" },
        { absolutePath: bar, relativeSyncKey: "dot-grokbuild/skills/bar/SKILL.md" },
      ],
    });

    const plan = await planCloneToCursor(clone, "cursor-sync");
    const deletionKeys = resolveIntentionalDeletions({
      resetToRemote: false,
      enumerationComplete: true,
      localChecksums: {
        "dot-grokbuild/rules/old.mdc": "base-old",
        "dot-grokbuild/skills/foo/SKILL.md": "base-foo",
        "dot-grokbuild/rules/keep.mdc": "base-keep",
        "dot-grokbuild/skills/bar/SKILL.md": "base-bar",
      },
      localHashes: {
        "grokbuild-user/settings.json": plan.remoteChecksums["grokbuild-user/settings.json"] ?? "",
        "dot-grokbuild/rules/keep.mdc": "local-keep-hash",
        "dot-grokbuild/skills/bar/SKILL.md": "local-bar-hash",
      },
      localKeys,
      cloneChecksums: plan.remoteChecksums,
    });
    const filtered = omitIntentionalDeletions(plan, deletionKeys);
    const written = filtered.filesToWrite.map((file) => file.syncKey);

    expect(written).not.toContain("dot-grokbuild/rules/old.mdc");
    expect(written).not.toContain("dot-grokbuild/rules/keep.mdc");
    expect(written).not.toContain("dot-grokbuild/skills/foo/SKILL.md");
    expect(written).not.toContain("dot-grokbuild/skills/foo/notes.md");
    expect(written).toContain("dot-grokbuild/skills/bar/SKILL.md");
    // The filtered plan must not delete the kept-local survivors through
    // any channel: explicit delete lists, skill wipes, or deletion keys.
    // (rules/keep.mdc is outside the cursor sync set, so mirror planning
    // legitimately lists it for deletion; skills/bar is synced and kept.)
    expect(filtered.keysToDelete).not.toContain("dot-grokbuild/skills/bar/SKILL.md");
    expect(filtered.skillReplace).toContain("dot-grokbuild/skills/bar");
    expect(filtered.skillDeleteLocalOnly).not.toContain("dot-grokbuild/skills/bar");
    // The intentional deletions themselves must be filtered OUT of every
    // delete channel (they are published as deletions by push, not pulled).
    expect(filtered.keysToDelete).not.toContain("dot-grokbuild/skills/foo/SKILL.md");
    expect(filtered.keysToDelete).not.toContain("dot-grokbuild/skills/foo/notes.md");
    expect(filtered.skillDeleteLocalOnly).not.toContain("dot-grokbuild/skills/foo");
    expect(filtered.skillReplace).not.toContain("dot-grokbuild/skills/foo");
    expect(deletionKeys).toContain("dot-grokbuild/skills/foo/notes.md");
    expect(deletionKeys).not.toContain("dot-grokbuild/rules/keep.mdc");
    expect(deletionKeys).not.toContain("dot-grokbuild/skills/bar/SKILL.md");
  });

  it("partial skill deletion: a surviving sibling keeps the folder prefix expansion off", () => {
    // foo/SKILL.md deleted locally, foo/notes.md still local: only the
    // deleted file is an intentional deletion. The folder prefix must NOT
    // expand, or the surviving sibling's remote update would be omitted.
    const deletionKeys = resolveIntentionalDeletions({
      resetToRemote: false,
      enumerationComplete: true,
      localChecksums: {
        "dot-grokbuild/skills/foo/SKILL.md": "base-skill",
        "dot-grokbuild/skills/foo/notes.md": "base-notes",
      },
      localHashes: { "dot-grokbuild/skills/foo/notes.md": "local-notes" },
      localKeys: ["dot-grokbuild/skills/foo/notes.md"],
      cloneChecksums: {
        "dot-grokbuild/skills/foo/SKILL.md": "remote-skill",
        "dot-grokbuild/skills/foo/notes.md": "remote-notes",
      },
    });
    expect(deletionKeys).toEqual(["dot-grokbuild/skills/foo/SKILL.md"]);
  });

  it("staged overlap: omitIntentionalDeletions strips the deletion from every channel", () => {
    const plan = {
      filesToWrite: [
        {
          syncKey: "dot-grokbuild/skills/foo/SKILL.md",
          absolutePath: "/tmp/foo/SKILL.md",
          content: Buffer.from("remote"),
        },
      ],
      keysToDelete: ["dot-grokbuild/skills/foo/SKILL.md"],
      skillReplace: ["dot-grokbuild/skills/foo"],
      skillDeleteLocalOnly: ["dot-grokbuild/skills/foo"],
      remoteChecksums: { "dot-grokbuild/skills/foo/SKILL.md": "remote-sum" },
      roots: { cursorUser: "/tmp/user", dotCursor: "/tmp/dot" },
    };
    const filtered = omitIntentionalDeletions(plan, ["dot-grokbuild/skills/foo/SKILL.md"]);
    expect(filtered.filesToWrite).toEqual([]);
    expect(filtered.keysToDelete).toEqual([]);
    expect(filtered.skillReplace).toEqual([]);
    expect(filtered.skillDeleteLocalOnly).toEqual([]);
  });
});
