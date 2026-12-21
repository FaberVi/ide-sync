import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  buildSyncConfirmModel,
  cloneDiffPathToSyncKey,
  listLocalOnlyKeys,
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
