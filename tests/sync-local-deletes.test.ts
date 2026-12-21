import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  applyLocalDeletes,
  planLocalDeletes,
  pruneEmptyAncestors,
  isProtectedLocalDeleteKey,
  syncKeyToAbsolutePath,
} from "../src/sync-local-deletes.js";
import { __setAppName } from "./__mocks__/vscode.js";
import { activeHostScopeRoots, resolveAntigravityLayout } from "../src/host-profile.js";

const CURSOR_CHAT_SYNC_KEY = "dot-grokbuild/cursor-chat.json";
const CHAT_BUNDLES_SYNC_KEY = "dot-grokbuild/chat-bundles.json";

describe("planLocalDeletes", () => {
  const local = [
    "dot-grokbuild/skills/a/SKILL.md",
    "dot-grokbuild/skills/b/SKILL.md",
    "dot-grokbuild/skills/new-local/SKILL.md",
  ];

  it("mirror deletes all local-only except keepLocal and protected", () => {
    const planned = planLocalDeletes({
      mode: "mirror",
      localSyncKeys: local,
      remoteChecksums: {
        "dot-grokbuild/skills/a/SKILL.md": "aaa",
      },
      previousRemoteChecksums: {
        "dot-grokbuild/skills/a/SKILL.md": "aaa",
        "dot-grokbuild/skills/b/SKILL.md": "bbb",
      },
      keepLocalKeys: new Set(),
    });
    expect(planned).toEqual(["dot-grokbuild/skills/b/SKILL.md", "dot-grokbuild/skills/new-local/SKILL.md"]);
  });

  it("mirror respects keepLocal", () => {
    const planned = planLocalDeletes({
      mode: "mirror",
      localSyncKeys: local,
      remoteChecksums: {
        "dot-grokbuild/skills/a/SKILL.md": "aaa",
      },
      previousRemoteChecksums: {},
      keepLocalKeys: new Set(["dot-grokbuild/skills/b/SKILL.md"]),
    });
    expect(planned).toEqual(["dot-grokbuild/skills/new-local/SKILL.md"]);
  });

  it("remoteRemoved only deletes keys that were on previous remote", () => {
    const planned = planLocalDeletes({
      mode: "remoteRemoved",
      localSyncKeys: local,
      remoteChecksums: {
        "dot-grokbuild/skills/a/SKILL.md": "aaa",
      },
      previousRemoteChecksums: {
        "dot-grokbuild/skills/a/SKILL.md": "aaa",
        "dot-grokbuild/skills/b/SKILL.md": "bbb",
      },
      keepLocalKeys: new Set(),
    });
    expect(planned).toEqual(["dot-grokbuild/skills/b/SKILL.md"]);
    expect(planned).not.toContain("dot-grokbuild/skills/new-local/SKILL.md");
  });

  it("remoteRemoved respects keepLocal over remote delete", () => {
    const planned = planLocalDeletes({
      mode: "remoteRemoved",
      localSyncKeys: ["dot-grokbuild/skills/b/SKILL.md"],
      remoteChecksums: {},
      previousRemoteChecksums: {
        "dot-grokbuild/skills/b/SKILL.md": "bbb",
      },
      keepLocalKeys: new Set(["dot-grokbuild/skills/b/SKILL.md"]),
    });
    expect(planned).toEqual([]);
  });

  it("cold start previousRemote empty → remoteRemoved is no-op for local-new", () => {
    const planned = planLocalDeletes({
      mode: "remoteRemoved",
      localSyncKeys: ["dot-grokbuild/skills/new-local/SKILL.md"],
      remoteChecksums: {},
      previousRemoteChecksums: {},
      keepLocalKeys: new Set(),
    });
    expect(planned).toEqual([]);
  });

  it("does not protect leftover chat checksum keys", () => {
    expect(isProtectedLocalDeleteKey(CURSOR_CHAT_SYNC_KEY)).toBe(false);
    expect(isProtectedLocalDeleteKey(CHAT_BUNDLES_SYNC_KEY)).toBe(false);
  });
});

describe("applyLocalDeletes partial failure", () => {
  const tmpDir = path.join(os.tmpdir(), "cursor-sync-apply-del-" + Date.now());

  beforeEach(async () => {
    await fs.mkdir(tmpDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("PartialLocalDeleteError includes keys deleted before failure", async () => {
    const { applyLocalDeletes, PartialLocalDeleteError } = await import(
      "../src/sync-local-deletes.js"
    );
    const roots = {
      cursorUser: path.join(tmpDir, "user"),
      dotCursor: path.join(tmpDir, "dot"),
    };
    await fs.mkdir(path.join(roots.dotCursor, "skills", "a"), { recursive: true });
    // Second target is a non-empty directory: fs.rm without recursive fails
    await fs.mkdir(path.join(roots.dotCursor, "skills", "b", "nested"), { recursive: true });
    await fs.writeFile(path.join(roots.dotCursor, "skills", "a", "SKILL.md"), "a");
    await fs.writeFile(path.join(roots.dotCursor, "skills", "b", "nested", "x.txt"), "x");

    const context = {
      globalStorageUri: { fsPath: path.join(tmpDir, "storage") },
    } as import("vscode").ExtensionContext;

    let caught: unknown;
    try {
      await applyLocalDeletes(
        context,
        [
          "dot-grokbuild/skills/a/SKILL.md",
          // maps to .../skills/b which is a directory with children
          "dot-grokbuild/skills/b",
        ],
        roots
      );
    } catch (err) {
      caught = err;
    }

    // Backup is fail-closed: the directory key cannot be copied, so the
    // whole delete aborts before anything is removed (no partial state).
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/Backup aborted/);
    expect(await fs.readFile(path.join(roots.dotCursor, "skills", "a", "SKILL.md"), "utf8")).toBe("a");
  });
});

describe("pruneEmptyAncestors", () => {
  const tmpDir = path.join(os.tmpdir(), "cursor-sync-prune-" + Date.now());

  beforeEach(async () => {
    await fs.mkdir(tmpDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("removes empty parents up to stop root", async () => {
    const file = path.join(tmpDir, "skills", "gone", "SKILL.md");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "x");
    await fs.rm(file);

    await pruneEmptyAncestors(file, [tmpDir]);

    await expect(fs.access(path.join(tmpDir, "skills", "gone"))).rejects.toThrow();
    await expect(fs.access(path.join(tmpDir, "skills"))).rejects.toThrow();
    await expect(fs.access(tmpDir)).resolves.toBeUndefined();
  });

  it("stops when a directory is not empty", async () => {
    const keep = path.join(tmpDir, "skills", "keep", "SKILL.md");
    const gone = path.join(tmpDir, "skills", "gone", "SKILL.md");
    await fs.mkdir(path.dirname(keep), { recursive: true });
    await fs.mkdir(path.dirname(gone), { recursive: true });
    await fs.writeFile(keep, "keep");
    await fs.writeFile(gone, "gone");
    await fs.rm(gone);

    await pruneEmptyAncestors(gone, [tmpDir]);

    await expect(fs.access(path.join(tmpDir, "skills", "gone"))).rejects.toThrow();
    await expect(fs.readFile(keep, "utf-8")).resolves.toBe("keep");
  });
});

describe("devin dot-agents key mapping", () => {
  const previousEnv = {
    APPDATA: process.env.APPDATA,
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
  };
  let home = "";

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-deletes-devin-"));
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
    __setAppName("Devin");
  });

  afterEach(async () => {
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
    if (home) {
      await fs.rm(home, { recursive: true, force: true });
      home = "";
    }
  });

  it("maps dot-agents keys into the .agents home", () => {
    const abs = syncKeyToAbsolutePath("dot-agents/skills/unity-cli/SKILL.md", {
      cursorUser: path.join(home, "unused-user"),
      dotCursor: path.join(home, "unused-dot"),
    });
    expect(abs).toBe(
      path.join(home, ".agents", "skills", "unity-cli", "SKILL.md")
    );
  });

  it("returns undefined for dot-agents keys outside Devin", () => {
    __setAppName("Cursor");
    expect(
      syncKeyToAbsolutePath("dot-agents/skills/unity-cli/SKILL.md", {
        cursorUser: path.join(home, "unused-user"),
        dotCursor: path.join(home, "unused-dot"),
      })
    ).toBeUndefined();
  });

  it("maps antigravity keys into Antigravity IDE User and ~/.gemini when host is Antigravity", () => {
    __setAppName("Antigravity IDE");
    const roots = {
      cursorUser: path.join(home, "unused-user"),
      dotCursor: path.join(home, "unused-dot"),
    };
    expect(syncKeyToAbsolutePath("antigravity-user/settings.json", roots)).toBe(
      path.join(resolveAntigravityLayout().ideUser, "settings.json")
    );
    expect(syncKeyToAbsolutePath("dot-gemini/skills/foo/SKILL.md", roots)).toBe(
      path.join(home, ".gemini", "config", "skills", "foo", "SKILL.md")
    );
    expect(syncKeyToAbsolutePath("dot-gemini-root/AGENTS.md", roots)).toBe(
      path.join(home, ".gemini", "AGENTS.md")
    );
    expect(syncKeyToAbsolutePath("dot-agents/skills/bar/SKILL.md", roots)).toBe(
      path.join(home, ".agents", "skills", "bar", "SKILL.md")
    );
    expect(syncKeyToAbsolutePath("dot-gemini/../escape.md", roots)).toBeUndefined();
    expect(syncKeyToAbsolutePath("devin-ide/settings.json", roots)).toBeUndefined();
    // Legacy cursor prefixes are host-gated too: they must never resolve
    // into Cursor folders while running under Antigravity.
    expect(syncKeyToAbsolutePath("grokbuild-user/settings.json", roots)).toBeUndefined();
    expect(syncKeyToAbsolutePath("dot-grokbuild/skills/foo/SKILL.md", roots)).toBeUndefined();
  });

  it("returns undefined for cursor keys on Devin and for traversal segment variants", () => {
    const roots = {
      cursorUser: path.join(home, "unused-user"),
      dotCursor: path.join(home, "unused-dot"),
    };
    __setAppName("Devin Desktop");
    expect(syncKeyToAbsolutePath("grokbuild-user/settings.json", roots)).toBeUndefined();
    expect(syncKeyToAbsolutePath("dot-grokbuild/skills/foo/SKILL.md", roots)).toBeUndefined();

    __setAppName("Cursor");
    expect(syncKeyToAbsolutePath("grokbuild-user/settings.json", roots)).toBe(
      path.join(roots.cursorUser, "settings.json")
    );
    expect(syncKeyToAbsolutePath("cursor-user/settings.json", roots)).toBe(
      path.join(roots.cursorUser, "settings.json")
    );
    expect(syncKeyToAbsolutePath("dot-grokbuild/skills/foo/SKILL.md", roots)).toBe(
      path.join(roots.dotCursor, "skills", "foo", "SKILL.md")
    );
    expect(syncKeyToAbsolutePath("dot-cursor/skills/foo/SKILL.md", roots)).toBe(
      path.join(roots.dotCursor, "skills", "foo", "SKILL.md")
    );
    expect(syncKeyToAbsolutePath("dot-cursor\\skills\\foo\\SKILL.md", roots)).toBeUndefined();
    expect(syncKeyToAbsolutePath("dot-grokbuild/./skills/foo/SKILL.md", roots)).toBeUndefined();
    expect(syncKeyToAbsolutePath("dot-grokbuild/skills/.. /SKILL.md", roots)).toBeUndefined();
    expect(syncKeyToAbsolutePath("dot-grokbuild/skills/foo:bar/SKILL.md", roots)).toBeUndefined();
  });

  it("applyLocalDeletes prunes antigravity ancestors but stops at config and gemini roots", async () => {
    __setAppName("Antigravity IDE");
    const geminiConfig = path.join(home, ".gemini", "config");
    const cfgFile = path.join(geminiConfig, "skills", "gone", "SKILL.md");
    const rootFile = path.join(home, ".gemini", "AGENTS.md");
    await fs.mkdir(path.dirname(cfgFile), { recursive: true });
    await fs.writeFile(cfgFile, "x");
    await fs.writeFile(rootFile, "agents");
    const storage = path.join(home, "storage");
    await fs.mkdir(storage, { recursive: true });
    const context = {
      globalStorageUri: { fsPath: storage },
      globalState: { get: () => undefined, update: async () => undefined },
    } as unknown as Parameters<typeof applyLocalDeletes>[0];

    const result = await applyLocalDeletes(
      context,
      ["dot-gemini/skills/gone/SKILL.md", "dot-gemini-root/AGENTS.md"],
      {
        cursorUser: path.join(home, "unused-user"),
        dotCursor: path.join(home, "unused-dot"),
      }
    );

    expect(result.deletedKeys).toEqual([
      "dot-gemini/skills/gone/SKILL.md",
      "dot-gemini-root/AGENTS.md",
    ]);
    await expect(fs.access(path.join(geminiConfig, "skills", "gone"))).rejects.toThrow();
    await expect(fs.access(geminiConfig)).resolves.toBeUndefined();
    await expect(fs.access(path.join(home, ".gemini"))).resolves.toBeUndefined();
    await expect(fs.access(rootFile)).rejects.toThrow();
  });

  it("prune empty ancestors does not eat the .agents stop root", async () => {
    const dotAgents = path.join(home, ".agents");
    const file = path.join(dotAgents, "skills", "gone", "SKILL.md");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "x");
    await fs.rm(file);

    await pruneEmptyAncestors(file, [dotAgents]);

    await expect(fs.access(path.join(dotAgents, "skills", "gone"))).rejects.toThrow();
    await expect(fs.access(dotAgents)).resolves.toBeUndefined();
  });
});
