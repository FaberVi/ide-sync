import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";

const userRootHolder = vi.hoisted(() => ({ current: "" }));
const storeRootHolder = vi.hoisted(() => ({ current: "" }));
const cloneHolder = vi.hoisted(() => ({
  path: "/tmp/clone",
  identity: undefined as unknown,
}));

vi.mock("vscode", () => import("./__mocks__/vscode.js"));
vi.mock("../src/paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/paths.js")>();
  return {
    ...actual,
    resolveSyncRoots: () => ({
      cursorUser: userRootHolder.current,
      dotCursor: userRootHolder.current,
      // Only present when a test installs a store root: scope-root
      // confinement for store candidates must go through this entry,
      // never through the shared user/dot tmp root.
      ...(storeRootHolder.current
        ? {
            agentStoreFiles: storeRootHolder.current,
            agentStoreSkillsCanonical: true,
          }
        : {}),
    }),
  };
});
vi.mock("../src/sync-clone.js", () => ({
  readRepoIdentity: () => cloneHolder.identity,
  getSyncClonePath: () => cloneHolder.path,
  resolveReadableCloneBasePath: async (_clonePath: string, preferred: string) =>
    preferred,
}));

import * as vscode from "vscode";
import { openSyncKeyFile, syncKeyOpenCandidates } from "../src/sync-key-picker.js";
import { objectWithFsPath } from "./fs-path-expect.js";

describe("syncKeyOpenCandidates", () => {
  it("lists the Cursor file before the clone copy", () => {
    // activeHostScopeRoots (cursor branch) reads the mocked resolveSyncRoots.
    userRootHolder.current = path.join("C:", "Cursor", "User");
    const candidates = syncKeyOpenCandidates(
      "grokbuild-user/settings.json",
      { cursorUser: path.join("C:", "Cursor", "User"), dotCursor: path.join("C:", "dot") },
      { clonePath: path.join("C:", "clone"), basePath: "cursor-sync" }
    );
    expect(candidates).toEqual([
      path.resolve(path.join("C:", "Cursor", "User", "settings.json")),
      path.resolve(path.join("C:", "clone", "cursor-sync", "grokbuild-user", "settings.json")),
    ]);
  });

  it("maps leftover cursor-user keys onto the same local settings file", () => {
    userRootHolder.current = path.join("C:", "Cursor", "User");
    const candidates = syncKeyOpenCandidates(
      "cursor-user/settings.json",
      { cursorUser: path.join("C:", "Cursor", "User"), dotCursor: path.join("C:", "dot") },
      { clonePath: path.join("C:", "clone"), basePath: "ide-sync" }
    );
    expect(candidates[0]).toBe(
      path.resolve(path.join("C:", "Cursor", "User", "settings.json"))
    );
  });

  it("drops keys that climb out of the sync roots", () => {
    expect(
      syncKeyOpenCandidates(
        "grokbuild-user/../../outside.txt",
        { cursorUser: path.join("C:", "Cursor", "User"), dotCursor: path.join("C:", "dot") },
        { clonePath: path.join("C:", "clone"), basePath: "cursor-sync" }
      )
    ).toEqual([]);
  });

  it("opens the local file in the main editor", async () => {
    userRootHolder.current = await fs.mkdtemp(
      path.join(os.tmpdir(), "cursor-sync-open-user-")
    );
    const userRoot = userRootHolder.current;
    const filePath = path.join(userRoot, "settings.json");
    await fs.writeFile(filePath, "{}\n", "utf-8");
    const showTextDocument = vi.fn(async () => ({}));
    const windowSlot = vscode.window as unknown as {
      showTextDocument?: typeof showTextDocument;
    };
    const originalShowTextDocument = windowSlot.showTextDocument;
    windowSlot.showTextDocument = showTextDocument;
    try {
      await openSyncKeyFile("grokbuild-user/settings.json");
      expect(showTextDocument).toHaveBeenCalledWith(
        objectWithFsPath(filePath),
        expect.objectContaining({ viewColumn: vscode.ViewColumn.One, preview: true })
      );
    } finally {
      windowSlot.showTextDocument = originalShowTextDocument;
      await fs.rm(userRoot, { recursive: true, force: true });
      userRootHolder.current = "";
    }
  });

  it("opens the clone copy when the local file is missing", async () => {
    userRootHolder.current = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-open-user-"));
    const userRoot = userRootHolder.current;
    const cloneRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-open-clone-"));
    cloneHolder.path = cloneRoot;
    cloneHolder.identity = { basePath: "cursor-sync" };
    const cloneFile = path.join(cloneRoot, "cursor-sync", "grokbuild-user", "settings.json");
    await fs.mkdir(path.dirname(cloneFile), { recursive: true });
    await fs.writeFile(cloneFile, "{}\n", "utf-8");
    const showTextDocument = vi.fn(async () => ({}));
    const windowSlot = vscode.window as unknown as {
      showTextDocument?: typeof showTextDocument;
    };
    const originalShowTextDocument = windowSlot.showTextDocument;
    windowSlot.showTextDocument = showTextDocument;
    try {
      await openSyncKeyFile("grokbuild-user/settings.json", {
        globalStorageUri: { fsPath: cloneRoot },
      } as import("vscode").ExtensionContext);
      expect(showTextDocument).toHaveBeenCalledWith(
        objectWithFsPath(cloneFile),
        expect.objectContaining({ viewColumn: vscode.ViewColumn.One, preview: true })
      );
    } finally {
      windowSlot.showTextDocument = originalShowTextDocument;
      cloneHolder.identity = undefined;
      cloneHolder.path = "/tmp/clone";
      await fs.rm(userRoot, { recursive: true, force: true });
      await fs.rm(cloneRoot, { recursive: true, force: true });
      userRootHolder.current = "";
    }
  });

  it("refuses a local file that escapes the sync roots through a junction", async () => {
    userRootHolder.current = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-open-user-"));
    const userRoot = userRootHolder.current;
    const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-open-outside-"));
    const outsideFile = path.join(outsideRoot, "x.mdc");
    await fs.writeFile(outsideFile, "x\n", "utf-8");
    // dot-cursor candidate is <dotCursor>/rules/x.mdc: junction on rules/.
    const junction = path.join(userRoot, "rules");
    try {
      await fs.symlink(outsideRoot, junction, "junction");
    } catch {
      // Platform without junction support: skip rather than assert vacuously.
      await fs.rm(userRoot, { recursive: true, force: true });
      await fs.rm(outsideRoot, { recursive: true, force: true });
      userRootHolder.current = "";
      return;
    }
    const showTextDocument = vi.fn(async () => ({}));
    const showWarningMessage = vi.fn(async () => undefined);
    const windowSlot = vscode.window as unknown as {
      showTextDocument?: typeof showTextDocument;
      showWarningMessage?: typeof showWarningMessage;
    };
    const originalShowTextDocument = windowSlot.showTextDocument;
    const originalShowWarningMessage = windowSlot.showWarningMessage;
    windowSlot.showTextDocument = showTextDocument;
    windowSlot.showWarningMessage = showWarningMessage;
    try {
      await openSyncKeyFile("dot-grokbuild/rules/x.mdc", {
        globalStorageUri: { fsPath: userRoot },
      } as import("vscode").ExtensionContext);
      expect(showTextDocument).not.toHaveBeenCalled();
      expect(showWarningMessage).toHaveBeenCalled();
    } finally {
      windowSlot.showTextDocument = originalShowTextDocument;
      windowSlot.showWarningMessage = originalShowWarningMessage;
      await fs.rm(junction, { recursive: true, force: true }).catch(() => {});
      await fs.rm(userRoot, { recursive: true, force: true });
      await fs.rm(outsideRoot, { recursive: true, force: true });
      userRootHolder.current = "";
    }
  });
});

describe("syncKeyOpenCandidates on Devin", () => {
  it("lists the .agents file before the clone copy", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-devin-home-"));
    const previousEnv = {
      APPDATA: process.env.APPDATA,
      USERPROFILE: process.env.USERPROFILE,
      HOME: process.env.HOME,
    };
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
    const { __setAppName, env } = await import("./__mocks__/vscode.js");
    const previousAppName = env.appName;
    __setAppName("Devin");
    try {
      const candidates = syncKeyOpenCandidates(
        "dot-agents/skills/unity-cli/SKILL.md",
        { cursorUser: path.join("C:", "Cursor", "User"), dotCursor: path.join("C:", "dot") },
        { clonePath: path.join("C:", "clone"), basePath: "devin-sync" }
      );
      expect(candidates[0]).toBe(
        path.resolve(path.join(home, ".agents", "skills", "unity-cli", "SKILL.md"))
      );
    } finally {
      await fs.rm(home, { recursive: true, force: true });
      __setAppName(previousAppName);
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
    }
  });
});

describe("syncKeyOpenCandidates agent store", () => {
  it("opens only the canonical skill copy: store when canonical, .cursor otherwise", async () => {
    const { __setAppName } = await import("./__mocks__/vscode.js");
    const previousAppName = vscode.env.appName;
    const previousUserRoot = userRootHolder.current;
    __setAppName("Cursor");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-open-store-"));
    // The store root lives OUTSIDE the mocked cursorUser/dotCursor
    // roots: confinement must pass because the store is a scope root,
    // not because it sits under the shared tmp root.
    const storeTmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-open-agentstore-"));
    try {
      userRootHolder.current = tmp;
      storeRootHolder.current = path.join(storeTmp, "store-files");
      const roots = {
        cursorUser: path.join(tmp, "user"),
        dotCursor: path.join(tmp, "dot"),
        agentStoreFiles: storeRootHolder.current,
      };
      expect(
        syncKeyOpenCandidates("dot-grokbuild/skills/foo/SKILL.md", {
          ...roots,
          agentStoreSkillsCanonical: true,
        })
      ).toEqual([
        path.resolve(
          path.join(storeTmp, "store-files", "skills", "foo", "SKILL.md")
        ),
      ]);
      expect(
        syncKeyOpenCandidates("dot-grokbuild/skills/foo/SKILL.md", {
          ...roots,
          agentStoreSkillsCanonical: false,
        })
      ).toEqual([
        path.resolve(path.join(tmp, "dot", "skills", "foo", "SKILL.md")),
      ]);
      expect(
        syncKeyOpenCandidates("dot-grokbuild/settings.json", {
          ...roots,
          agentStoreSkillsCanonical: true,
        })
      ).toEqual([path.resolve(path.join(tmp, "dot", "settings.json"))]);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.rm(storeTmp, { recursive: true, force: true });
      userRootHolder.current = previousUserRoot;
      storeRootHolder.current = "";
      __setAppName(previousAppName);
    }
  });
});
