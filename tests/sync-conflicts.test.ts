import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { classifyPullConflicts, overlayPlanWithResolutions, allConflictsResolved, applyKeepLocalChecksums } from "../src/sync-conflicts.js";
import type { PullReplacePlan } from "../src/sync-copy.js";
const CURSOR_CHAT_SYNC_KEY = "dot-grokbuild/cursor-chat.json";

describe("classifyPullConflicts", () => {
  it("flags both sides modified as a conflict", () => {
    const result = classifyPullConflicts({
      baseChecksums: { "grokbuild-user/settings.json": "base" },
      localChecksums: { "grokbuild-user/settings.json": "local" },
      remoteChecksums: { "grokbuild-user/settings.json": "remote" },
    });
    expect(result.conflicts).toEqual([
      expect.objectContaining({
        relativeSyncKey: "grokbuild-user/settings.json",
        kind: "bothModified",
      }),
    ]);
  });

  it("treats remote delete of a locally changed file as deletedRemote", () => {
    const result = classifyPullConflicts({
      baseChecksums: { "dot-grokbuild/rules/a.mdc": "base" },
      localChecksums: { "dot-grokbuild/rules/a.mdc": "local" },
      remoteChecksums: {},
    });
    expect(result.conflicts[0]?.kind).toBe("deletedRemote");
  });

  it("treats local delete of a remotely changed file as deletedLocal", () => {
    const result = classifyPullConflicts({
      baseChecksums: { "dot-grokbuild/rules/a.mdc": "base" },
      localChecksums: {},
      remoteChecksums: { "dot-grokbuild/rules/a.mdc": "remote" },
    });
    expect(result.conflicts[0]?.kind).toBe("deletedLocal");
  });

  it("does not conflict when only remote changed", () => {
    const result = classifyPullConflicts({
      baseChecksums: { "grokbuild-user/settings.json": "base" },
      localChecksums: { "grokbuild-user/settings.json": "base" },
      remoteChecksums: { "grokbuild-user/settings.json": "remote" },
    });
    expect(result.conflicts).toEqual([]);
    expect(result.autoKeepRemote).toContain("grokbuild-user/settings.json");
  });

  it("does not conflict when only local changed", () => {
    const result = classifyPullConflicts({
      baseChecksums: { "grokbuild-user/settings.json": "base" },
      localChecksums: { "grokbuild-user/settings.json": "local" },
      remoteChecksums: { "grokbuild-user/settings.json": "base" },
    });
    expect(result.conflicts).toEqual([]);
    expect(result.autoKeepLocal).toContain("grokbuild-user/settings.json");
  });

  it("conflicts when there is no base and both sides differ", () => {
    const result = classifyPullConflicts({
      baseChecksums: {},
      localChecksums: { "grokbuild-user/settings.json": "local" },
      remoteChecksums: { "grokbuild-user/settings.json": "remote" },
    });
    expect(result.conflicts[0]?.kind).toBe("bothModified");
  });

  it("excludes the chat collection key", () => {
    const result = classifyPullConflicts({
      baseChecksums: { [CURSOR_CHAT_SYNC_KEY]: "base" },
      localChecksums: { [CURSOR_CHAT_SYNC_KEY]: "local" },
      remoteChecksums: { [CURSOR_CHAT_SYNC_KEY]: "remote" },
    });
    expect(result.conflicts).toEqual([]);
  });
});

describe("overlayPlanWithResolutions", () => {
  const plan: PullReplacePlan = {
    filesToWrite: [
      {
        syncKey: "grokbuild-user/settings.json",
        absolutePath: "/tmp/settings.json",
        content: Buffer.from("{}"),
      },
    ],
    keysToDelete: ["dot-grokbuild/rules/gone.mdc"],
    skillReplace: [],
    skillDeleteLocalOnly: [],
    remoteChecksums: {},
    roots: { cursorUser: "/tmp/user", dotCursor: "/tmp/dot" },
  };

  it("treats skip and unknown resolutions as keepLocal (fail closed)", () => {
    const planWithChecksums: PullReplacePlan = {
      ...plan,
      remoteChecksums: {
        "grokbuild-user/settings.json": "remote-sum",
        "dot-grokbuild/rules/gone.mdc": "gone-sum",
        "grokbuild-user/keybindings.json": "kb-sum",
      },
    };
    const next = overlayPlanWithResolutions(planWithChecksums, [
      { relativeSyncKey: "grokbuild-user/settings.json", resolution: "skip" },
      {
        relativeSyncKey: "dot-grokbuild/rules/gone.mdc",
        resolution: "bogus" as never,
      },
      { relativeSyncKey: "grokbuild-user/keybindings.json", resolution: "keepRemote" },
    ]);
    expect(next.filesToWrite).toEqual([]);
    expect(next.keysToDelete).toEqual([]);
    // Skipped/unknown keys leave remoteChecksums too, so the saved base
    // can never claim the remote copy was applied.
    expect(next.remoteChecksums).toEqual({ "grokbuild-user/keybindings.json": "kb-sum" });
  });

  it("drops keepLocal keys from writes and deletes", () => {
    const next = overlayPlanWithResolutions(plan, [
      { relativeSyncKey: "grokbuild-user/settings.json", resolution: "keepLocal" },
      { relativeSyncKey: "dot-grokbuild/rules/gone.mdc", resolution: "keepLocal" },
    ]);
    expect(next.filesToWrite).toEqual([]);
    expect(next.keysToDelete).toEqual([]);
  });

  it("drops skill folder wipes that would destroy a keepLocal skill file", () => {
    const skillPlan: PullReplacePlan = {
      ...plan,
      filesToWrite: [
        {
          syncKey: "dot-grokbuild/skills/foo/SKILL.md",
          absolutePath: "/tmp/foo/SKILL.md",
          content: Buffer.from("remote"),
        },
        {
          syncKey: "dot-grokbuild/skills/bar/SKILL.md",
          absolutePath: "/tmp/bar/SKILL.md",
          content: Buffer.from("remote bar"),
        },
      ],
      skillReplace: ["dot-grokbuild/skills/foo", "dot-grokbuild/skills/bar"],
      skillDeleteLocalOnly: ["dot-grokbuild/skills/local-only"],
    };
    const next = overlayPlanWithResolutions(skillPlan, [
      { relativeSyncKey: "dot-grokbuild/skills/foo/notes.md", resolution: "keepLocal" },
      { relativeSyncKey: "dot-grokbuild/skills/local-only/SKILL.md", resolution: "keepLocal" },
    ]);
    expect(next.skillReplace).toEqual(["dot-grokbuild/skills/bar"]);
    expect(next.skillDeleteLocalOnly).toEqual([]);
    expect(next.filesToWrite.map((f) => f.syncKey)).toEqual([
      "dot-grokbuild/skills/foo/SKILL.md",
      "dot-grokbuild/skills/bar/SKILL.md",
    ]);
  });
});

describe("allConflictsResolved", () => {
  const conflicts = [
    {
      relativeSyncKey: "a",
      localChecksum: "1",
      remoteChecksum: "2",
      baseChecksum: "0",
      kind: "bothModified" as const,
    },
  ];

  it("is false while a row is undecided", () => {
    expect(allConflictsResolved(conflicts, {})).toBe(false);
    expect(allConflictsResolved(conflicts, { a: "skip" })).toBe(false);
  });

  it("is true when every row is keepLocal or keepRemote", () => {
    expect(allConflictsResolved(conflicts, { a: "keepLocal" })).toBe(true);
  });
});

describe("applyKeepLocalChecksums", () => {
  it("restores the previous base for keepLocal keys", () => {
    const next = applyKeepLocalChecksums(
      { a: "remote", b: "remote" },
      { a: "old" },
      ["a"]
    );
    expect(next.a).toBe("old");
    expect(next.b).toBe("remote");
  });
});
