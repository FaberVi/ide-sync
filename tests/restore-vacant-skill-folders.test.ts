import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { restoreVacantSkillFoldersFromClone } from "../src/restore-vacant-skill-folders.js";
import { isVacantSkillDirectory } from "../src/sync-skill-folders.js";
import * as paths from "../src/paths.js";
import { __setAppName } from "./__mocks__/vscode.js";

describe("restoreVacantSkillFoldersFromClone", () => {
  let tmp = "";

  afterEach(async () => {
    vi.restoreAllMocks();
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it("refills an empty skill directory and leaves a missing skill directory alone", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-"));
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const basePath = "sync-data";
    const vacant = path.join(dotCursor, "skills", "fhub-skill-forge");
    const present = path.join(clone, basePath, "dot-cursor", "skills", "fhub-skill-forge");
    const removed = path.join(clone, basePath, "dot-cursor", "skills", "gone");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(path.join(present, "agents"), { recursive: true });
    await fs.mkdir(removed, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# forge\n");
    await fs.writeFile(path.join(present, "agents", "analyzer.md"), "analyze\n");
    await fs.writeFile(path.join(removed, "SKILL.md"), "# gone\n");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });

    expect(await isVacantSkillDirectory(vacant)).toBe(true);
    const restored = await restoreVacantSkillFoldersFromClone({
      clonePath: clone,
      basePath,
    });
    expect(restored).toEqual([
      "dot-cursor/skills/fhub-skill-forge/SKILL.md",
      "dot-cursor/skills/fhub-skill-forge/agents/analyzer.md",
    ]);
    expect(await fs.readFile(path.join(vacant, "SKILL.md"), "utf8")).toBe("# forge\n");
    expect(await fs.readFile(path.join(vacant, "agents", "analyzer.md"), "utf8")).toBe(
      "analyze\n"
    );
    await expect(fs.access(path.join(dotCursor, "skills", "gone", "SKILL.md"))).rejects.toThrow();
    expect(await isVacantSkillDirectory(vacant)).toBe(false);
  });
});

describe("restoreVacantSkillFoldersFromClone on Devin dot-agents", () => {
  const previousEnv = {
    APPDATA: process.env.APPDATA,
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
  };
  let tmp = "";

  afterEach(async () => {
    vi.restoreAllMocks();
    __setAppName("Cursor");
    if (previousEnv.APPDATA === undefined) {
      delete process.env.APPDATA;
    } else {
      process.env.APPDATA = previousEnv.APPDATA;
    }
    if (previousEnv.USERPROFILE === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = previousEnv.USERPROFILE;
    }
    if (previousEnv.HOME === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousEnv.HOME;
    }
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it("refills an empty .agents skill directory from the clone", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-vacant-devin-"));
    const home = path.join(tmp, "home");
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
    __setAppName("Devin");

    const clone = path.join(tmp, "clone");
    const basePath = "devin-sync";
    const vacant = path.join(home, ".agents", "skills", "unity-cli");
    const present = path.join(clone, basePath, "dot-agents", "skills", "unity-cli");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# unity\n");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor: path.join(tmp, "dot"),
    });

    const restored = await restoreVacantSkillFoldersFromClone({
      clonePath: clone,
      basePath,
    });

    expect(restored).toEqual(["dot-agents/skills/unity-cli/SKILL.md"]);
    expect(await fs.readFile(path.join(vacant, "SKILL.md"), "utf8")).toBe("# unity\n");
  });
});
