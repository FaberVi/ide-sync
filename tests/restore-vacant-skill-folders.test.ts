import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const linkGate = vi.hoisted(() => ({
  injectOnce: false,
  epermOnce: false,
  failWxFor: "",
  failUnlinkFor: "",
}));
const abortGate = vi.hoisted(() => ({ calls: 0, failAfter: -1 }));
const readFailGate = vi.hoisted(() => ({ failSuffix: "" as string }));
vi.mock("../src/sync-copy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sync-copy.js")>();
  return {
    ...actual,
    readCloneBuffer: async (
      absPath: Parameters<typeof actual.readCloneBuffer>[0],
      syncKey: Parameters<typeof actual.readCloneBuffer>[1],
      manifest: Parameters<typeof actual.readCloneBuffer>[2]
    ) => {
      if (readFailGate.failSuffix && syncKey.endsWith(readFailGate.failSuffix)) {
        throw new Error("clone file locked");
      }
      return actual.readCloneBuffer(absPath, syncKey, manifest);
    },
  };
});
vi.mock("../src/sync-abort.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sync-abort.js")>();
  return {
    ...actual,
    throwIfAborted: () => {
      abortGate.calls += 1;
      if (abortGate.failAfter >= 0 && abortGate.calls > abortGate.failAfter) {
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      actual.throwIfAborted();
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    link: async (
      src: Parameters<typeof actual.link>[0],
      dest: Parameters<typeof actual.link>[1]
    ) => {
      if (linkGate.epermOnce) {
        linkGate.epermOnce = false;
        if (linkGate.injectOnce) {
          linkGate.injectOnce = false;
          await actual.writeFile(dest, "mine\n", "utf8");
        }
        throw Object.assign(new Error("EPERM: operation not permitted, link"), {
          code: "EPERM",
        });
      }
      if (linkGate.injectOnce) {
        linkGate.injectOnce = false;
        await actual.writeFile(dest, "mine\n", "utf8");
      }
      return actual.link(src, dest);
    },
    writeFile: async (
      file: Parameters<typeof actual.writeFile>[0],
      data: Parameters<typeof actual.writeFile>[1],
      options?: Parameters<typeof actual.writeFile>[2]
    ) => {
      const flag =
        options && typeof options === "object" ? (options as { flag?: unknown }).flag : undefined;
      if (
        flag === "wx" &&
        linkGate.failWxFor &&
        String(file).endsWith(linkGate.failWxFor)
      ) {
        linkGate.failWxFor = "";
        await actual.writeFile(file, "partial", "utf8");
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
          code: "ENOSPC",
        });
      }
      return actual.writeFile(file, data, options);
    },
    unlink: async (file: Parameters<typeof actual.unlink>[0]) => {
      if (linkGate.failUnlinkFor && String(file).endsWith(linkGate.failUnlinkFor)) {
        linkGate.failUnlinkFor = "";
        throw Object.assign(new Error("EPERM: operation not permitted, unlink"), {
          code: "EPERM",
        });
      }
      return actual.unlink(file);
    },
  };
});

import {
  listVacantSkillRestoreKeys,
  restoreVacantSkillFoldersFromClone,
} from "../src/restore-vacant-skill-folders.js";
import { isVacantSkillDirectory } from "../src/sync-skill-folders.js";
import { unlinkCreatedFiles } from "../src/rollback.js";
import {
  commitSyncFileJournal,
  rollbackSyncFileJournal,
  setSyncFileJournal,
} from "../src/sync-abort.js";
import * as paths from "../src/paths.js";
import { __setAppName } from "./__mocks__/vscode.js";

describe("restoreVacantSkillFoldersFromClone", () => {
  let tmp = "";

  afterEach(async () => {
    vi.restoreAllMocks();
    linkGate.injectOnce = false;
    linkGate.epermOnce = false;
    linkGate.failWxFor = "";
    linkGate.failUnlinkFor = "";
    readFailGate.failSuffix = "";
    abortGate.calls = 0;
    abortGate.failAfter = -1;
    commitSyncFileJournal();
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
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "fhub-skill-forge");
    const removed = path.join(clone, basePath, "dot-grokbuild", "skills", "gone");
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
      "dot-grokbuild/skills/fhub-skill-forge/SKILL.md",
      "dot-grokbuild/skills/fhub-skill-forge/agents/analyzer.md",
    ]);
    expect(await fs.readFile(path.join(vacant, "SKILL.md"), "utf8")).toBe("# forge\n");
    expect(await fs.readFile(path.join(vacant, "agents", "analyzer.md"), "utf8")).toBe(
      "analyze\n"
    );
    await expect(fs.access(path.join(dotCursor, "skills", "gone", "SKILL.md"))).rejects.toThrow();
    expect(await isVacantSkillDirectory(vacant)).toBe(false);
  });

  it("does not refill a vacant shell when sync state shows the user deleted the skill offline", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-offline-"));
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const basePath = "sync-data";
    const vacant = path.join(dotCursor, "skills", "gone-offline");
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "gone-offline");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# gone\n");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });

    const restored = await restoreVacantSkillFoldersFromClone({
      clonePath: clone,
      basePath,
      previousLocalChecksums: {
        "dot-grokbuild/skills/gone-offline/SKILL.md": "deadbeef",
      },
    });
    expect(restored).toEqual([]);
    await expect(fs.access(path.join(vacant, "SKILL.md"))).rejects.toThrow();
    expect(await isVacantSkillDirectory(vacant)).toBe(true);
  });

  it("fails the restore when the rollback unlink itself fails (no partial folder published)", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-rb-"));
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const basePath = "sync-data";
    const vacant = path.join(dotCursor, "skills", "rollback-skill");
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "rollback-skill");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "a.md"), "a\n");
    await fs.writeFile(path.join(present, "z.md"), "z\n");
    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });
    // Second file's clone read fails -> folder rollback unlinks the first
    // file; make that unlink fail too. The restore must surface the
    // incomplete rollback instead of returning normally and letting the
    // next push publish the partial folder.
    readFailGate.failSuffix = "/z.md";
    linkGate.failUnlinkFor = "a.md";
    await expect(
      restoreVacantSkillFoldersFromClone({ clonePath: clone, basePath })
    ).rejects.toThrow(/rollback incomplete/);
    readFailGate.failSuffix = "";
    // The failed unlink leaves a.md on disk: the folder is no longer
    // vacant, so a later push cannot publish the partial restore as a
    // deletion. (The journal itself is consumed by the rollback before
    // this throw, so trackability is not observable from here.)
    await expect(fs.access(path.join(vacant, "a.md"))).resolves.toBeUndefined();
    expect(await isVacantSkillDirectory(vacant)).toBe(false);
  });

  it("refills a vacant skill from a leftover dot-cursor clone tree", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-legacy-"));
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const basePath = "sync-data";
    const vacant = path.join(dotCursor, "skills", "legacy-skill");
    const present = path.join(clone, basePath, "dot-cursor", "skills", "legacy-skill");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# legacy\n");
    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });
    const restored = await restoreVacantSkillFoldersFromClone({
      clonePath: clone,
      basePath,
    });
    expect(restored).toEqual(["dot-grokbuild/skills/legacy-skill/SKILL.md"]);
    expect(await fs.readFile(path.join(vacant, "SKILL.md"), "utf8")).toBe("# legacy\n");
  });

  it("reports created paths so a cancelled pull can undo the refill", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-"));
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const basePath = "sync-data";
    const vacant = path.join(dotCursor, "skills", "fhub-skill-forge");
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "fhub-skill-forge");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# forge\n");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });

    const createdPaths: string[] = [];
    const restored = await restoreVacantSkillFoldersFromClone({
      clonePath: clone,
      basePath,
      createdPaths,
    });
    expect(restored).toEqual(["dot-grokbuild/skills/fhub-skill-forge/SKILL.md"]);
    expect(createdPaths).toEqual([path.join(vacant, "SKILL.md")]);

    // Journal rollback path used when the user cancels the pull confirm.
    await unlinkCreatedFiles(createdPaths);
    expect(await isVacantSkillDirectory(vacant)).toBe(true);
  });

  it("rolls back a partial refill when a subfolder of the vacant skill is junctioned", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-"));
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const basePath = "sync-data";
    const vacant = path.join(dotCursor, "skills", "foo");
    const outside = path.join(tmp, "outside");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.symlink(outside, path.join(vacant, "linked"), "junction");
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "foo");
    await fs.mkdir(path.join(present, "linked"), { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# foo\n");
    await fs.writeFile(path.join(present, "linked", "evil.md"), "evil\n");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });

    const restored = await restoreVacantSkillFoldersFromClone({
      clonePath: clone,
      basePath,
    });
    // SKILL.md sorts before linked/evil.md, so it lands first — then the
    // junction skip must roll the whole folder back to vacant. Keeping
    // the partial refill would make the next push mirror-delete the
    // clone's linked/evil.md as a "local deletion".
    expect(restored).toEqual([]);
    await expect(fs.access(path.join(vacant, "SKILL.md"))).rejects.toThrow();
    await expect(fs.access(path.join(outside, "evil.md"))).rejects.toThrow();
  });

  it("does not overwrite a file that appears during refill (EEXIST skip)", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-"));
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const basePath = "sync-data";
    const vacant = path.join(dotCursor, "skills", "foo");
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "foo");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# clone\n");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });
    linkGate.injectOnce = true;

    const createdPaths: string[] = [];
    const restored = await restoreVacantSkillFoldersFromClone({
      clonePath: clone,
      basePath,
      createdPaths,
    });
    expect(restored).toEqual([]);
    expect(createdPaths).toEqual([]);
    expect(await fs.readFile(path.join(vacant, "SKILL.md"), "utf8")).toBe("mine\n");
  });

  it("falls back to an exclusive wx write when hard links are not permitted", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-"));
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const basePath = "sync-data";
    const vacant = path.join(dotCursor, "skills", "foo");
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "foo");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# clone\n");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });
    linkGate.epermOnce = true;

    const createdPaths: string[] = [];
    const restored = await restoreVacantSkillFoldersFromClone({
      clonePath: clone,
      basePath,
      createdPaths,
    });
    expect(restored).toEqual(["dot-grokbuild/skills/foo/SKILL.md"]);
    expect(createdPaths).toEqual([path.join(vacant, "SKILL.md")]);
    expect(await fs.readFile(path.join(vacant, "SKILL.md"), "utf8")).toBe("# clone\n");
  });

  it("wx fallback loses to a file that appears first and un-creates its journal ownership", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-"));
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const basePath = "sync-data";
    const vacant = path.join(dotCursor, "skills", "foo");
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "foo");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# clone\n");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });
    // link fails EPERM after the destination appears: the wx write then
    // hits EEXIST and must not claim ownership of the foreign file.
    linkGate.epermOnce = true;
    linkGate.injectOnce = true;

    const createdPaths: string[] = [];
    const restored = await restoreVacantSkillFoldersFromClone({
      clonePath: clone,
      basePath,
      createdPaths,
    });
    expect(restored).toEqual([]);
    expect(createdPaths).toEqual([]);
    expect(await fs.readFile(path.join(vacant, "SKILL.md"), "utf8")).toBe("mine\n");
  });

  it("keeps journal ownership when unlinking a failed wx partial file fails", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-"));
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const basePath = "sync-data";
    const vacant = path.join(dotCursor, "skills", "foo");
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "foo");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# clone\n");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });
    const journal = { backupEntries: [], createdPaths: [] as string[] };
    setSyncFileJournal(journal);
    linkGate.epermOnce = true;
    linkGate.failWxFor = "SKILL.md";
    linkGate.failUnlinkFor = "SKILL.md";

    await expect(
      restoreVacantSkillFoldersFromClone({ clonePath: clone, basePath })
    ).rejects.toThrow(/ENOSPC/);
    // The partial file could not be unlinked: the journal retains
    // ownership so a later rollback can retry the removal.
    expect(journal.createdPaths).toEqual(
      expect.arrayContaining([path.join(vacant, "SKILL.md")])
    );
    await rollbackSyncFileJournal();
    await expect(fs.access(path.join(vacant, "SKILL.md"))).rejects.toThrow();
  });

  it("does not refill denylisted sensitive files from the clone", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-"));
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const basePath = "sync-data";
    const vacant = path.join(dotCursor, "skills", "foo");
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "foo");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# foo\n");
    await fs.writeFile(path.join(present, ".env"), "SECRET=1\n");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });

    const restored = await restoreVacantSkillFoldersFromClone({
      clonePath: clone,
      basePath,
    });
    expect(restored).toEqual(["dot-grokbuild/skills/foo/SKILL.md"]);
    await expect(fs.access(path.join(vacant, ".env"))).rejects.toThrow();
    expect(await fs.readFile(path.join(vacant, "SKILL.md"), "utf8")).toBe("# foo\n");
  });

  it("journals partial refill when aborted mid-loop so rollback undoes it", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-"));
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const basePath = "sync-data";
    const vacant = path.join(dotCursor, "skills", "foo");
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "foo");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "a.md"), "a\n");
    await fs.writeFile(path.join(present, "b.md"), "b\n");
    await fs.writeFile(path.join(present, "c.md"), "c\n");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });
    setSyncFileJournal({ backupEntries: [], createdPaths: [] });
    abortGate.calls = 0;
    abortGate.failAfter = 1;

    await expect(
      restoreVacantSkillFoldersFromClone({ clonePath: clone, basePath })
    ).rejects.toThrow();
    abortGate.failAfter = -1;
    expect(await fs.readFile(path.join(vacant, "a.md"), "utf8")).toBe("a\n");
    await expect(fs.access(path.join(vacant, "b.md"))).rejects.toThrow();

    await rollbackSyncFileJournal();
    await expect(fs.access(path.join(vacant, "a.md"))).rejects.toThrow();
  });

  it("rolls the folder back to vacant when a later clone read fails", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-"));
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const basePath = "sync-data";
    const vacant = path.join(dotCursor, "skills", "foo");
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "foo");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "a.md"), "a\n");
    await fs.writeFile(path.join(present, "b.md"), "b\n");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });
    readFailGate.failSuffix = "b.md";
    try {
      const restored = await restoreVacantSkillFoldersFromClone({
        clonePath: clone,
        basePath,
      });
      expect(restored).toEqual([]);
    } finally {
      readFailGate.failSuffix = "";
    }
    // a.md was written before the failure: it must be rolled back so the
    // folder is vacant again and the next refill retries the whole folder.
    await expect(fs.access(path.join(vacant, "a.md"))).rejects.toThrow();
    expect(await isVacantSkillDirectory(vacant)).toBe(true);
  });

  it("reaps only stale foreign restore temps, keeping young ones", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-"));
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const basePath = "sync-data";
    const vacant = path.join(dotCursor, "skills", "foo");
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "foo");
    await fs.mkdir(vacant, { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# foo\n");
    const now = Date.now();
    const young = path.join(vacant, `SKILL.md.restore-tmp-999999-${now}`);
    const oldTemp = path.join(vacant, `SKILL.md.restore-tmp-999999-${now - 120_000}`);
    await fs.writeFile(young, "young");
    await fs.writeFile(oldTemp, "old");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });
    await restoreVacantSkillFoldersFromClone({ clonePath: clone, basePath });
    await expect(fs.access(young)).resolves.toBeUndefined();
    await expect(fs.access(oldTemp)).rejects.toThrow();
    expect(await fs.readFile(path.join(vacant, "SKILL.md"), "utf8")).toBe("# foo\n");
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

  it("refills a vacant agent-store folder and leaves the missing .cursor copy missing", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-store-"));
    const dotCursor = path.join(tmp, "dot");
    const agentStoreFiles = path.join(tmp, "store-files");
    const clone = path.join(tmp, "clone");
    const basePath = "ide-sync";
    const storeVacant = path.join(agentStoreFiles, "skills", "foo");
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "foo");
    await fs.mkdir(storeVacant, { recursive: true });
    await fs.mkdir(path.join(dotCursor, "skills"), { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# foo\n");
    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
      agentStoreFiles,
      agentStoreSkillsCanonical: true,
    });

    const restored = await restoreVacantSkillFoldersFromClone({
      clonePath: clone,
      basePath,
    });
    expect(restored).toEqual(["dot-grokbuild/skills/foo/SKILL.md"]);
    expect(await fs.readFile(path.join(storeVacant, "SKILL.md"), "utf8")).toBe("# foo\n");
    await expect(
      fs.access(path.join(dotCursor, "skills", "foo", "SKILL.md"))
    ).rejects.toThrow();
  });

  it("listVacantSkillRestoreKeys counts only the canonical store folder when both copies are vacant", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-store-"));
    const dotCursor = path.join(tmp, "dot");
    const agentStoreFiles = path.join(tmp, "store-files");
    const clone = path.join(tmp, "clone");
    const basePath = "ide-sync";
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "foo");
    await fs.mkdir(path.join(dotCursor, "skills", "foo"), { recursive: true });
    await fs.mkdir(path.join(agentStoreFiles, "skills", "foo"), { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# foo\n");
    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
      agentStoreFiles,
      agentStoreSkillsCanonical: true,
    });

    expect(
      await listVacantSkillRestoreKeys({ clonePath: clone, basePath })
    ).toEqual(["dot-grokbuild/skills/foo/SKILL.md"]);
    // Listing is read-only: neither vacant shell gains files.
    await expect(
      fs.access(path.join(agentStoreFiles, "skills", "foo", "SKILL.md"))
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(dotCursor, "skills", "foo", "SKILL.md"))
    ).rejects.toThrow();
  });

  it("restoreVacantSkillFoldersFromClone refills only the canonical copy when both are vacant", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-store-"));
    const dotCursor = path.join(tmp, "dot");
    const agentStoreFiles = path.join(tmp, "store-files");
    const clone = path.join(tmp, "clone");
    const basePath = "ide-sync";
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "foo");
    await fs.mkdir(path.join(dotCursor, "skills", "foo"), { recursive: true });
    await fs.mkdir(path.join(agentStoreFiles, "skills", "foo"), { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# foo\n");
    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
      agentStoreFiles,
      agentStoreSkillsCanonical: true,
    });

    const restored = await restoreVacantSkillFoldersFromClone({
      clonePath: clone,
      basePath,
    });
    expect(restored).toEqual(["dot-grokbuild/skills/foo/SKILL.md"]);
    expect(
      await fs.readFile(
        path.join(agentStoreFiles, "skills", "foo", "SKILL.md"),
        "utf8"
      )
    ).toBe("# foo\n");
    // The non-canonical shadow shell stays vacant and untouched.
    await expect(
      fs.access(path.join(dotCursor, "skills", "foo", "SKILL.md"))
    ).rejects.toThrow();
  });

  it("refills only the ~/.cursor copy when roots explicitly mark the store non-canonical", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vacant-dot-"));
    const dotCursor = path.join(tmp, "dot");
    const agentStoreFiles = path.join(tmp, "store-files");
    const clone = path.join(tmp, "clone");
    const basePath = "ide-sync";
    const present = path.join(clone, basePath, "dot-grokbuild", "skills", "foo");
    await fs.mkdir(path.join(dotCursor, "skills", "foo"), { recursive: true });
    await fs.mkdir(path.join(agentStoreFiles, "skills", "foo"), { recursive: true });
    await fs.mkdir(present, { recursive: true });
    await fs.writeFile(path.join(present, "SKILL.md"), "# foo\n");
    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
      agentStoreFiles,
      agentStoreSkillsCanonical: false,
    });

    const restored = await restoreVacantSkillFoldersFromClone({
      clonePath: clone,
      basePath,
    });
    expect(restored).toEqual(["dot-grokbuild/skills/foo/SKILL.md"]);
    expect(
      await fs.readFile(
        path.join(dotCursor, "skills", "foo", "SKILL.md"),
        "utf8"
      )
    ).toBe("# foo\n");
    // The store copy is not the skills source here: stays vacant.
    await expect(
      fs.access(path.join(agentStoreFiles, "skills", "foo", "SKILL.md"))
    ).rejects.toThrow();
  });
});
