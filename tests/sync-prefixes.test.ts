import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  __resetCaseFoldingProbeForTests,
  isSkillArtifactSegment,
  platformFoldsCase,
  probeCaseFoldingInDir,
} from "../src/sync-prefixes.js";
import { canonicalSkillSegmentKey } from "../src/sync-skill-folders.js";

describe("probeCaseFoldingInDir", () => {
  it("reports the host tmpdir volume's case behavior and cleans up", () => {
    const before = fs
      .readdirSync(os.tmpdir())
      .filter((n) => n.startsWith(".ide-sync-caseprobe-"));
    const probed = probeCaseFoldingInDir(os.tmpdir());
    if (process.platform === "win32") {
      expect(probed).toBe(true);
    } else if (process.platform === "linux") {
      expect(probed).toBe(false);
    } else {
      expect(typeof probed).toBe("boolean");
    }
    const after = fs
      .readdirSync(os.tmpdir())
      .filter((n) => n.startsWith(".ide-sync-caseprobe-"));
    expect(after).toEqual(before);
  });

  it("returns undefined for a directory that cannot host the probe", () => {
    expect(
      probeCaseFoldingInDir(path.join(os.tmpdir(), "ide-sync-no-such-dir-xyz"))
    ).toBeUndefined();
  });
});

describe("platformFoldsCase", () => {
  it("uses the platform table for explicit non-host platforms", () => {
    expect(platformFoldsCase("linux")).toBe(false);
    expect(platformFoldsCase("win32")).toBe(true);
    if (process.platform !== "darwin") {
      // Explicit darwin on another host keeps the table default and
      // never touches the filesystem probe.
      expect(platformFoldsCase("darwin")).toBe(true);
    }
  });

  it.skipIf(process.platform !== "darwin")(
    "probes the home volume on a darwin host and caches the verdict",
    () => {
      __resetCaseFoldingProbeForTests();
      const expected = probeCaseFoldingInDir(os.homedir()) ?? true;
      expect(platformFoldsCase()).toBe(expected);
      expect(platformFoldsCase("darwin")).toBe(expected);
      // Cached: a second call returns the same verdict.
      expect(platformFoldsCase()).toBe(expected);
      __resetCaseFoldingProbeForTests();
    }
  );

  it("host verdict agrees with isSkillArtifactSegment folding", () => {
    expect(isSkillArtifactSegment("SKILL-SNAPSHOT")).toBe(platformFoldsCase());
    expect(isSkillArtifactSegment("Skill-Snapshot-Tools")).toBe(
      platformFoldsCase()
    );
    expect(isSkillArtifactSegment("skill-snapshot")).toBe(true);
    expect(isSkillArtifactSegment("my-skill")).toBe(false);
  });
});

describe("canonicalSkillSegmentKey folder fold", () => {
  it("folds the skill folder name exactly when the volume folds case", () => {
    const folded = canonicalSkillSegmentKey(
      "dot-grokbuild/skills/FooBar/SKILL.md"
    );
    const folder = folded.split("/")[2];
    expect(folder).toBe(platformFoldsCase() ? "foobar" : "FooBar");
  });
});
