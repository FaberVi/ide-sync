import { describe, expect, it, afterEach, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { findContainingRoot, pathCrossesLink } from "../src/path-link-guard.js";

describe("pathCrossesLink", () => {
  let tmp = "";

  afterEach(async () => {
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it("is false for a real directory tree and true through a symlinked component", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "link-guard-"));
    const root = path.join(tmp, "root");
    const real = path.join(root, "skills", "real", "SKILL.md");
    await fs.mkdir(path.dirname(real), { recursive: true });
    await fs.writeFile(real, "x");

    expect(await pathCrossesLink(real, root)).toBe(false);
    expect(await pathCrossesLink(path.join(root, "skills", "real"), root)).toBe(false);

    const external = path.join(tmp, "external");
    await fs.mkdir(external, { recursive: true });
    const link = path.join(root, "skills", "linked");
    try {
      await fs.symlink(external, link, "junction");
    } catch {
      await fs.symlink(external, link, "dir");
    }

    expect(await pathCrossesLink(path.join(link, "SKILL.md"), root)).toBe(true);
    expect(await pathCrossesLink(link, root)).toBe(true);
  });

  it("is false for missing paths and outside-root targets", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "link-guard-missing-"));
    const root = path.join(tmp, "root");
    await fs.mkdir(root, { recursive: true });
    expect(await pathCrossesLink(path.join(root, "missing", "deep", "file.txt"), root)).toBe(false);
    expect(await pathCrossesLink(path.join(tmp, "outside.txt"), root)).toBe(false);
  });

  it("inspects a symlinked child whose name starts with two dots", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "link-guard-dots-"));
    const root = path.join(tmp, "root");
    const external = path.join(tmp, "external");
    await fs.mkdir(path.join(root, "skills"), { recursive: true });
    await fs.mkdir(external, { recursive: true });
    const link = path.join(root, "skills", "..foo");
    try {
      await fs.symlink(external, link, "junction");
    } catch {
      await fs.symlink(external, link, "dir");
    }
    expect(await pathCrossesLink(link, root)).toBe(true);
    expect(findContainingRoot(link, [root])).toBe(root);
  });
});

describe("findLinkedSkillPaths / assertNoLinkedSkillPaths", () => {
  let tmp = "";
  const savedEnv: Record<string, string | undefined> = {};

  afterEach(async () => {
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
      delete savedEnv[key];
    }
  });

  it("reports symlinked skill folders and nested links, and the gate throws", async () => {
    const { __setAppName } = await import("./__mocks__/vscode.js");
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "link-scan-"));
    const home = path.join(tmp, "home");
    for (const key of ["USERPROFILE", "HOME", "APPDATA"]) {
      savedEnv[key] = process.env[key];
    }
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
    __setAppName("Devin");

    const skillsRoot = path.join(home, ".agents", "skills");
    const real = path.join(skillsRoot, "real-skill");
    await fs.mkdir(real, { recursive: true });
    await fs.writeFile(path.join(real, "SKILL.md"), "x");

    const external = path.join(tmp, "external");
    await fs.mkdir(external, { recursive: true });
    const junction = path.join(skillsRoot, "linked-skill");
    try {
      await fs.symlink(external, junction, "junction");
    } catch {
      await fs.symlink(external, junction, "dir");
    }

    const nested = path.join(skillsRoot, "nested-skill", "deep");
    await fs.mkdir(nested, { recursive: true });
    const innerLink = path.join(nested, "inner-link");
    try {
      await fs.symlink(external, innerLink, "junction");
    } catch {
      await fs.symlink(external, innerLink, "dir");
    }

    const { findLinkedSkillPaths, assertNoLinkedSkillPaths } = await import(
      "../src/sync-skill-folders.js"
    );
    const found = await findLinkedSkillPaths();
    expect(found).toContain(junction);
    expect(found).toContain(innerLink);
    expect(found).not.toContain(real);

    await expect(assertNoLinkedSkillPaths()).rejects.toThrow(/symlinks or junctions/);

    await fs.rm(junction, { force: true });
    await fs.rm(innerLink, { force: true });
    await expect(assertNoLinkedSkillPaths()).resolves.toBeUndefined();
  });

  it("exempts links whose target lives inside the synced scope roots", async () => {
    const { __setAppName } = await import("./__mocks__/vscode.js");
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "link-scan-internal-"));
    const home = path.join(tmp, "home");
    for (const key of ["USERPROFILE", "HOME", "APPDATA"]) {
      savedEnv[key] = process.env[key];
    }
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
    __setAppName("Devin");

    const agentsRoot = path.join(home, ".agents", "skills");
    const real = path.join(agentsRoot, "real-skill");
    await fs.mkdir(real, { recursive: true });
    await fs.writeFile(path.join(real, "SKILL.md"), "x");

    // The Devin skill installer layout: windsurf/skills entries are junctions
    // into the canonical ~/.agents/skills folder, inside the sync perimeter.
    const windsurfRoot = path.join(home, ".codeium", "windsurf", "skills");
    await fs.mkdir(windsurfRoot, { recursive: true });
    const junction = path.join(windsurfRoot, "real-skill");
    try {
      await fs.symlink(real, junction, "junction");
    } catch {
      await fs.symlink(real, junction, "dir");
    }

    const { findLinkedSkillPaths, assertNoLinkedSkillPaths } = await import(
      "../src/sync-skill-folders.js"
    );
    expect(await findLinkedSkillPaths()).toContain(junction);
    await expect(assertNoLinkedSkillPaths()).resolves.toBeUndefined();
  });

  it("exempts dangling links whose target path is inside the perimeter", async () => {
    const { __setAppName } = await import("./__mocks__/vscode.js");
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "link-scan-broken-"));
    const home = path.join(tmp, "home");
    for (const key of ["USERPROFILE", "HOME", "APPDATA"]) {
      savedEnv[key] = process.env[key];
    }
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
    __setAppName("Devin");

    // The installer layout that blocked sync in production: junctions in
    // windsurf/skills pointing at not-yet-created targets in ~/.agents/skills.
    const agentsRoot = path.join(home, ".agents", "skills");
    await fs.mkdir(agentsRoot, { recursive: true });
    const windsurfRoot = path.join(home, ".codeium", "windsurf", "skills");
    await fs.mkdir(windsurfRoot, { recursive: true });
    const dangling = path.join(windsurfRoot, "future-skill");
    const missingTarget = path.join(agentsRoot, "future-skill");
    try {
      await fs.symlink(missingTarget, dangling, "junction");
    } catch {
      await fs.symlink(missingTarget, dangling, "dir");
    }

    const { assertNoLinkedSkillPaths } = await import("../src/sync-skill-folders.js");
    await expect(assertNoLinkedSkillPaths()).resolves.toBeUndefined();
  });

  it("still refuses dangling links whose target path escapes the perimeter", async () => {
    const { __setAppName } = await import("./__mocks__/vscode.js");
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "link-scan-dangling-ext-"));
    const home = path.join(tmp, "home");
    for (const key of ["USERPROFILE", "HOME", "APPDATA"]) {
      savedEnv[key] = process.env[key];
    }
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
    __setAppName("Devin");

    const agentsRoot = path.join(home, ".agents", "skills");
    await fs.mkdir(agentsRoot, { recursive: true });
    const dangling = path.join(agentsRoot, "broken-external");
    const outsideTarget = path.join(tmp, "nowhere", "outside");
    try {
      await fs.symlink(outsideTarget, dangling, "junction");
    } catch {
      await fs.symlink(outsideTarget, dangling, "dir");
    }

    const { assertNoLinkedSkillPaths } = await import("../src/sync-skill-folders.js");
    await expect(assertNoLinkedSkillPaths()).rejects.toThrow(/symlinks or junctions/);
  });
});
