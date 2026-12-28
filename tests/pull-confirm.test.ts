import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  buildSyncConfirmModel,
  cloneDiffPathToSyncKey,
  listLocalOnlyKeys,
  splitNewAndUpdateWriteKeys,
  syncKeysFromDiffNameOnly,
} from "../src/pull-confirm.js";

describe("cloneDiffPathToSyncKey", () => {
  it("maps nested clone paths under basePath", () => {
    expect(
      cloneDiffPathToSyncKey("cursor-sync/dot-grokbuild/skills/foo/SKILL.md", "cursor-sync")
    ).toBe("dot-grokbuild/skills/foo/SKILL.md");
    expect(
      cloneDiffPathToSyncKey("cursor-sync/manifest.json", "cursor-sync")
    ).toBeUndefined();
    expect(
      cloneDiffPathToSyncKey("ide-sync/dot-cursor/skills/foo/SKILL.md", "ide-sync")
    ).toBe("dot-grokbuild/skills/foo/SKILL.md");
    expect(
      cloneDiffPathToSyncKey("ide-sync/cursor-user/settings.json", "ide-sync")
    ).toBe("grokbuild-user/settings.json");
  });
});

describe("syncKeysFromDiffNameOnly", () => {
  it("maps clone paths and skips manifest", () => {
    expect(
      syncKeysFromDiffNameOnly(
        "cursor-sync/dot-grokbuild/skills/foo/SKILL.md\ncursor-sync/manifest.json\n",
        "cursor-sync"
      )
    ).toEqual(["dot-grokbuild/skills/foo/SKILL.md"]);
  });
});

describe("listLocalOnlyKeys", () => {
  it("keeps keys absent from remote and previous remote", () => {
    expect(
      listLocalOnlyKeys({
        localKeys: ["dot-grokbuild/skills/bar/SKILL.md", "grokbuild-user/settings.json"],
        remoteChecksums: { "grokbuild-user/settings.json": "x" },
        previousRemoteChecksums: { "grokbuild-user/settings.json": "x" },
      })
    ).toEqual(["dot-grokbuild/skills/bar/SKILL.md"]);
  });
});

describe("splitNewAndUpdateWriteKeys", () => {
  it("splits writes absent locally (new) from overwrites, preserving order", () => {
    expect(
      splitNewAndUpdateWriteKeys(
        [
          "devin-agent/agents/plan-reviewer.md",
          "devin-ide/settings.json",
          "devin-agent/skills/foo/SKILL.md",
        ],
        { "devin-ide/settings.json": "abc" }
      )
    ).toEqual({
      newKeys: [
        "devin-agent/agents/plan-reviewer.md",
        "devin-agent/skills/foo/SKILL.md",
      ],
      updateKeys: ["devin-ide/settings.json"],
    });
  });

  it("returns no new keys when every write exists locally", () => {
    expect(
      splitNewAndUpdateWriteKeys(["a/settings.json"], { "a/settings.json": "x" })
    ).toEqual({ newKeys: [], updateKeys: ["a/settings.json"] });
  });
});

describe("buildSyncConfirmModel", () => {
  const incoming = {
    subjects: ["add skill foo"],
    incomingSyncKeys: ["dot-grokbuild/skills/foo/SKILL.md"],
    incomingDisplayNames: ["foo"],
  };

  it("keeps Sync Now local-only keys and conflict keys", () => {
    const model = buildSyncConfirmModel({
      mode: "syncNow",
      incoming,
      localOnlyKeys: ["dot-grokbuild/skills/bar/SKILL.md"],
      conflictKeys: ["grokbuild-user/settings.json"],
      n: 2,
      m: 0,
    });
    expect(model.mode).toBe("syncNow");
    expect(model.localOnlyKeys).toEqual(["dot-grokbuild/skills/bar/SKILL.md"]);
    expect(model.conflictKeys).toEqual(["grokbuild-user/settings.json"]);
    expect(model.intentionalDeletionKeys).toEqual([]);
    expect(model.n).toBe(2);
    expect(model.k).toBe(0);
  });

  it("marks Pull as a mirror that will delete local-only files", () => {
    const model = buildSyncConfirmModel({
      mode: "pullMirror",
      incoming,
      localOnlyKeys: ["dot-grokbuild/skills/bar/SKILL.md"],
      n: 2,
      m: 1,
      k: 3,
    });
    expect(model.mode).toBe("pullMirror");
    expect(model.localOnlyKeys).toEqual(["dot-grokbuild/skills/bar/SKILL.md"]);
    expect(model.k).toBe(3);
  });

  it("intersects newKeys with writeKeys and derives updateKeys as the remainder", () => {
    const model = buildSyncConfirmModel({
      mode: "pullMirror",
      incoming,
      writeKeys: [
        "devin-agent/agents/plan-reviewer.md",
        "devin-ide/settings.json",
      ],
      newKeys: [
        "devin-agent/agents/plan-reviewer.md",
        "devin-agent/agents/not-written.md",
      ],
      n: 2,
      m: 0,
    });
    expect(model.newKeys).toEqual(["devin-agent/agents/plan-reviewer.md"]);
    expect(model.updateKeys).toEqual(["devin-ide/settings.json"]);
  });

  it("defaults every write to updateKeys when newKeys is not supplied", () => {
    const model = buildSyncConfirmModel({
      mode: "pullMirror",
      incoming,
      writeKeys: ["devin-ide/settings.json"],
      n: 1,
      m: 0,
    });
    expect(model.newKeys).toEqual([]);
    expect(model.updateKeys).toEqual(["devin-ide/settings.json"]);
  });

  it("counts every Reset write as new, even when a local copy already exists", () => {
    const model = buildSyncConfirmModel({
      mode: "resetMirror",
      incoming,
      writeKeys: [
        "devin-agent/agents/plan-reviewer.md",
        "devin-ide/settings.json",
      ],
      newKeys: ["devin-agent/agents/plan-reviewer.md"],
      n: 2,
      m: 0,
    });
    expect(model.newKeys).toEqual([
      "devin-agent/agents/plan-reviewer.md",
      "devin-ide/settings.json",
    ]);
    expect(model.updateKeys).toEqual([]);
  });

  it("uses resetMirror mode for Reset to remote", () => {
    const model = buildSyncConfirmModel({
      mode: "resetMirror",
      incoming,
      n: 1,
      m: 0,
    });
    expect(model.mode).toBe("resetMirror");
    expect(model.localOnlyKeys).toEqual([]);
    expect(model.conflictKeys).toEqual([]);
  });
});
