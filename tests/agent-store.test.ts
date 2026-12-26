import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

// EACCES injection for probeComponent: when `eaccesPath` is set, lstatSync
// on that exact path throws EACCES (spyOn cannot redefine ESM namespace
// exports of node:fs, so the failure is injected at the module mock).
const fsMockState = vi.hoisted(() => ({ eaccesPath: "" }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: (...args: unknown[]) => {
      if (fsMockState.eaccesPath && String(args[0]) === fsMockState.eaccesPath) {
        const err = new Error(
          "EACCES: permission denied"
        ) as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return (actual.lstatSync as (...a: unknown[]) => unknown)(...args);
    },
  };
});

import {
  __resetAgentStoreCacheForTests,
  agentStoreBasePath,
  agentStoreCanonicalUnresolved,
  agentStoreFilesRootHasSkills,
  agentStoreIsCanonicalSkillsRoot,
  agentStoreLooseShadowAmbiguous,
  findPersonalAgentStoreFilesRoot,
  personalAgentStoreBaseBlocked,
  resolveAgentStoreFilesRoot,
} from "../src/agent-store.js";

async function makeStore(
  base: string,
  name: string,
  options: { syncMarker?: boolean; skills?: boolean; filesAsDir?: boolean } = {}
): Promise<string> {
  const storeDir = path.join(base, name);
  await fs.mkdir(path.join(storeDir, "files", "skills"), { recursive: true });
  if (options.syncMarker === false) {
    await fs.rm(path.join(storeDir, ".sync"), { recursive: true, force: true });
  } else {
    await fs.mkdir(path.join(storeDir, ".sync"), { recursive: true });
  }
  if (options.skills === false) {
    await fs.rm(path.join(storeDir, "files", "skills"), {
      recursive: true,
      force: true,
    });
  }
  return storeDir;
}

describe("agentStoreBasePath", () => {
  it("resolves the Windows base from LOCALAPPDATA", () => {
    expect(
      agentStoreBasePath("win32", {
        LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local",
        USERPROFILE: "C:\\Users\\test",
      })
    ).toBe(
      path.win32.join(
        "C:\\Users\\test\\AppData\\Local",
        "Cursor",
        "AgentStores",
        "cursor_agent_stores"
      )
    );
  });

  it("falls back to AppData\\\\Local under USERPROFILE on win32", () => {
    expect(
      agentStoreBasePath("win32", { USERPROFILE: "C:\\Users\\test" })
    ).toBe(
      path.win32.join(
        "C:\\Users\\test",
        "AppData",
        "Local",
        "Cursor",
        "AgentStores",
        "cursor_agent_stores"
      )
    );
  });

  it("ignores a drive-less rooted LOCALAPPDATA on win32", () => {
    expect(
      agentStoreBasePath("win32", {
        LOCALAPPDATA: "\\AppData\\Local",
        USERPROFILE: "C:\\Users\\test",
      })
    ).toBe(
      path.win32.join(
        "C:\\Users\\test",
        "AppData",
        "Local",
        "Cursor",
        "AgentStores",
        "cursor_agent_stores"
      )
    );
  });

  it("resolves macOS and Linux bases", () => {
    expect(agentStoreBasePath("darwin", { HOME: "/Users/test" })).toBe(
      path.posix.join(
        "/Users/test",
        "Library",
        "Application Support",
        "Cursor",
        "AgentStores",
        "cursor_agent_stores"
      )
    );
    expect(
      agentStoreBasePath("linux", { HOME: "/home/test" })
    ).toBe(
      path.posix.join(
        "/home/test",
        ".local",
        "state",
        "cursor",
        "agent-stores",
        "cursor_agent_stores"
      )
    );
    expect(
      agentStoreBasePath("linux", {
        HOME: "/home/test",
        XDG_STATE_HOME: "/xdg-state",
      })
    ).toBe(
      path.posix.join(
        "/xdg-state",
        "cursor",
        "agent-stores",
        "cursor_agent_stores"
      )
    );
    // A relative XDG_STATE_HOME is not a usable state home: fall back to
    // ~/.local/state instead of building a relative store path.
    expect(
      agentStoreBasePath("linux", {
        HOME: "/home/test",
        XDG_STATE_HOME: "relative/state",
      })
    ).toBe(
      path.posix.join(
        "/home/test",
        ".local",
        "state",
        "cursor",
        "agent-stores",
        "cursor_agent_stores"
      )
    );
  });

  it("returns undefined for unknown platforms; relative HOME falls back to homedir", () => {
    expect(agentStoreBasePath("freebsd", { HOME: "/home/test" })).toBe(
      undefined
    );
    const darwinBase = agentStoreBasePath("darwin", { HOME: "relative/home" });
    // A relative HOME is never used as-is: either the homedir fallback
    // applies (native darwin) or resolution fails closed (foreign host).
    expect(darwinBase ?? "").not.toContain("relative/home");
    if (darwinBase !== undefined) {
      expect(
        darwinBase.endsWith(
          path.posix.join("Cursor", "AgentStores", "cursor_agent_stores")
        )
      ).toBe(true);
    }
  });
});

describe("findPersonalAgentStoreFilesRoot", () => {
  let tmp = "";

  afterEach(async () => {
    __resetAgentStoreCacheForTests();
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it("selects the unique personal store among session stores", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-find-"));
    const base = path.join(tmp, "cursor_agent_stores");
    await makeStore(base, "58dca099-3681-4725-96c3-b6de29499cdd", {
      syncMarker: false,
    });
    await fs.rm(path.join(base, "58dca099-3681-4725-96c3-b6de29499cdd", "files", "skills"), {
      recursive: true,
      force: true,
    });
    const personal = await makeStore(base, "u383019007");
    await fs.mkdir(path.join(base, ".control"), { recursive: true });
    expect(findPersonalAgentStoreFilesRoot(base)).toBe(
      path.join(personal, "files")
    );
  });

  it("returns undefined when only UUID session stores exist", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-find-"));
    const base = path.join(tmp, "cursor_agent_stores");
    // Even a UUID store carrying both markers must never be selected.
    await makeStore(base, "58dca099-3681-4725-96c3-b6de29499cdd");
    expect(findPersonalAgentStoreFilesRoot(base)).toBeUndefined();
  });

  it("rejects look-alike names and a plain file named like a store", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-find-"));
    const base = path.join(tmp, "cursor_agent_stores");
    await makeStore(base, "u12x");
    await makeStore(base, "user123");
    await makeStore(base, "u-123");
    await makeStore(base, "u0123");
    await makeStore(base, "t0-u123");
    await makeStore(base, "t123-u0");
    await makeStore(base, "t123");
    await fs.mkdir(base, { recursive: true });
    await fs.writeFile(path.join(base, "u999"), "not a dir");
    expect(findPersonalAgentStoreFilesRoot(base)).toBeUndefined();
    // Look-alikes carry no store evidence: absence, NOT blocked — the
    // shadow fallback stays legitimate for this shape.
    expect(personalAgentStoreBaseBlocked(base)).toBe(false);
  });

  it.skipIf(process.platform === "linux")(
    "accepts a case-renamed U<id> store on case-folding platforms",
    async () => {
      // win32/darwin filesystems cannot hold both `U123` and `u123`:
      // the renamed directory IS the personal store directory.
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-find-"));
      const base = path.join(tmp, "cursor_agent_stores");
      const store = await makeStore(base, "U123");
      expect(findPersonalAgentStoreFilesRoot(base)).toBe(
        path.join(store, "files")
      );
      expect(personalAgentStoreBaseBlocked(base)).toBe(false);
    }
  );

  it.skipIf(process.platform !== "linux")(
    "rejects a case-renamed U<id> store on case-sensitive platforms",
    async () => {
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-find-"));
      const base = path.join(tmp, "cursor_agent_stores");
      await makeStore(base, "U123");
      expect(findPersonalAgentStoreFilesRoot(base)).toBeUndefined();
      expect(personalAgentStoreBaseBlocked(base)).toBe(false);
    }
  );

  it("requires the .sync marker and a skills directory", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-find-"));
    const base = path.join(tmp, "cursor_agent_stores");
    await makeStore(base, "u111", { syncMarker: false });
    await makeStore(base, "u222", { skills: false });
    expect(findPersonalAgentStoreFilesRoot(base)).toBeUndefined();
    // Both carry mounted-store evidence: blocked (Push must refuse),
    // not a benign absence (shadow fallback would mirror-delete).
    expect(personalAgentStoreBaseBlocked(base)).toBe(true);
  });

  it("rejects a store whose files/skills is a regular file", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-find-"));
    const base = path.join(tmp, "cursor_agent_stores");
    const store = await makeStore(base, "u333", { skills: false });
    await fs.writeFile(path.join(store, "files", "skills"), "not a dir");
    expect(findPersonalAgentStoreFilesRoot(base)).toBeUndefined();
    expect(personalAgentStoreBaseBlocked(base)).toBe(true);
  });

  it("returns undefined when two personal stores exist (ambiguous)", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-find-"));
    const base = path.join(tmp, "cursor_agent_stores");
    await makeStore(base, "u111");
    await makeStore(base, "u222");
    expect(findPersonalAgentStoreFilesRoot(base)).toBeUndefined();
    expect(personalAgentStoreBaseBlocked(base)).toBe(true);
  });

  it("selects a team personal store t<team>-u<user>", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-find-"));
    const base = path.join(tmp, "cursor_agent_stores");
    await makeStore(base, "58dca099-3681-4725-96c3-b6de29499cdd", {
      syncMarker: false,
    });
    const team = await makeStore(base, "t4242-u383019007");
    expect(findPersonalAgentStoreFilesRoot(base)).toBe(
      path.join(team, "files")
    );
  });

  it("returns undefined when individual and team personal stores coexist (ambiguous)", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-find-"));
    const base = path.join(tmp, "cursor_agent_stores");
    await makeStore(base, "u111");
    await makeStore(base, "t222-u111");
    expect(findPersonalAgentStoreFilesRoot(base)).toBeUndefined();
    expect(personalAgentStoreBaseBlocked(base)).toBe(true);
  });

  it("returns undefined for a missing or file base", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-find-"));
    expect(
      findPersonalAgentStoreFilesRoot(path.join(tmp, "does-not-exist"))
    ).toBeUndefined();
    const fileBase = path.join(tmp, "a-file");
    await fs.writeFile(fileBase, Buffer.from("x"));
    expect(findPersonalAgentStoreFilesRoot(fileBase)).toBeUndefined();
  });

  it("does not accept a symlinked store directory", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-find-"));
    const base = path.join(tmp, "cursor_agent_stores");
    const real = await makeStore(path.join(tmp, "real"), "u777");
    await fs.mkdir(base, { recursive: true });
    try {
      await fs.symlink(
        real,
        path.join(base, "u777"),
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      // Symlink creation unavailable (privilege): fail loudly instead
      // of passing with zero assertions.
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    expect(findPersonalAgentStoreFilesRoot(base)).toBeUndefined();
    expect(personalAgentStoreBaseBlocked(base)).toBe(true);
  });

  it("does not accept a store whose files/skills component is a junction", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-nested-"));
    const base = path.join(tmp, "cursor_agent_stores");
    const storeDir = await makeStore(base, "u888");
    const realSkills = path.join(storeDir, "files", "real-skills");
    await fs.mkdir(realSkills, { recursive: true });
    await fs.rm(path.join(storeDir, "files", "skills"), { recursive: true, force: true });
    try {
      await fs.symlink(
        realSkills,
        path.join(storeDir, "files", "skills"),
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    expect(findPersonalAgentStoreFilesRoot(base)).toBeUndefined();
    expect(personalAgentStoreBaseBlocked(base)).toBe(true);
  });

  it("rejects and blocks when the files component itself is a junction", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-fileslink-"));
    const base = path.join(tmp, "cursor_agent_stores");
    const storeDir = await makeStore(base, "u888");
    const realFiles = path.join(tmp, "real-files");
    await fs.mkdir(path.join(realFiles, "skills"), { recursive: true });
    await fs.rm(path.join(storeDir, "files"), { recursive: true, force: true });
    try {
      await fs.symlink(
        realFiles,
        path.join(storeDir, "files"),
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    expect(findPersonalAgentStoreFilesRoot(base)).toBeUndefined();
    expect(personalAgentStoreBaseBlocked(base)).toBe(true);
  });

  it("blocks on ambiguity: two valid personal stores coexist", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-ambig-"));
    const base = path.join(tmp, "cursor_agent_stores");
    await makeStore(base, "u111");
    await makeStore(base, "t222-u111");
    expect(findPersonalAgentStoreFilesRoot(base)).toBeUndefined();
    expect(personalAgentStoreBaseBlocked(base)).toBe(true);
  });

  it("does not block on a stray personal-named link without store evidence", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-stray-"));
    const base = path.join(tmp, "cursor_agent_stores");
    await fs.mkdir(base, { recursive: true });
    try {
      await fs.symlink(
        tmp,
        path.join(base, "u999"),
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    expect(personalAgentStoreBaseBlocked(base)).toBe(false);
  });

  it("blocks when a store component cannot be lstat-ed (EACCES is not absence)", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-eacces-"));
    const base = path.join(tmp, "cursor_agent_stores");
    const storeDir = await makeStore(base, "u777");
    fsMockState.eaccesPath = path.join(storeDir, ".sync");
    try {
      // An unreadable component must never read as "no store" (which
      // would fall back to the shadow skills copy).
      expect(personalAgentStoreBaseBlocked(base)).toBe(true);
      expect(findPersonalAgentStoreFilesRoot(base)).toBeUndefined();
    } finally {
      fsMockState.eaccesPath = "";
    }
  });

  it("a valid store beside a blocked candidate yields no root and is never canonical", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-mixed-"));
    const base = path.join(tmp, "cursor_agent_stores");
    await makeStore(base, "u111");
    const badDir = await makeStore(base, "u222");
    const realFiles = path.join(tmp, "real-files");
    await fs.mkdir(path.join(realFiles, "skills"), { recursive: true });
    await fs.rm(path.join(badDir, "files"), { recursive: true, force: true });
    try {
      await fs.symlink(
        realFiles,
        path.join(badDir, "files"),
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    expect(personalAgentStoreBaseBlocked(base)).toBe(true);
    // The valid root must not be handed out alongside the block.
    expect(findPersonalAgentStoreFilesRoot(base)).toBeUndefined();
    expect(
      agentStoreIsCanonicalSkillsRoot({
        dotCursor: tmp,
        agentStoreFiles: path.join(base, "u111", "files"),
        agentStoreBlocked: true,
      })
    ).toBe(false);
  });

  it("blocks when the .sync component is a junction", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-syncink-"));
    const base = path.join(tmp, "cursor_agent_stores");
    const storeDir = await makeStore(base, "u555");
    const realSync = path.join(tmp, "real-sync");
    await fs.mkdir(realSync, { recursive: true });
    await fs.rm(path.join(storeDir, ".sync"), { recursive: true, force: true });
    try {
      await fs.symlink(
        realSync,
        path.join(storeDir, ".sync"),
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    expect(findPersonalAgentStoreFilesRoot(base)).toBeUndefined();
    expect(personalAgentStoreBaseBlocked(base)).toBe(true);
  });
});

describe("canonical skills source helpers", () => {
  let tmp = "";

  afterEach(async () => {
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it("reports skills only when files/skills holds a real entry", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-canon-"));
    const filesRoot = path.join(tmp, "files");
    await fs.mkdir(path.join(filesRoot, "skills"), { recursive: true });
    expect(agentStoreFilesRootHasSkills(filesRoot)).toBe(false);
    await fs.mkdir(path.join(filesRoot, "skills", "foo"), { recursive: true });
    expect(agentStoreFilesRootHasSkills(filesRoot)).toBe(true);
    expect(
      agentStoreFilesRootHasSkills(path.join(tmp, "missing"))
    ).toBe(false);
  });

  it("prefers the explicit canonical flag and falls back to the filesystem", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-canon-"));
    const filesRoot = path.join(tmp, "files");
    const dotCursor = path.join(tmp, "dot");
    await fs.mkdir(path.join(filesRoot, "skills"), { recursive: true });
    expect(
      agentStoreIsCanonicalSkillsRoot({ dotCursor, agentStoreFiles: filesRoot })
    ).toBe(false);
    expect(
      agentStoreIsCanonicalSkillsRoot({
        dotCursor,
        agentStoreFiles: filesRoot,
        agentStoreSkillsCanonical: true,
      })
    ).toBe(true);
    await fs.writeFile(path.join(filesRoot, "skills", "loose.md"), "x");
    // A loose file alone does not displace real skill folders under
    // ~/.cursor/skills: with a folder there the store is not canonical.
    await fs.mkdir(path.join(dotCursor, "skills", "bar"), { recursive: true });
    expect(
      agentStoreIsCanonicalSkillsRoot({ dotCursor, agentStoreFiles: filesRoot })
    ).toBe(false);
    await fs.mkdir(path.join(filesRoot, "skills", "foo"), { recursive: true });
    expect(
      agentStoreIsCanonicalSkillsRoot({ dotCursor, agentStoreFiles: filesRoot })
    ).toBe(true);
    expect(agentStoreIsCanonicalSkillsRoot({ dotCursor })).toBe(false);
  });

  it("keeps a loose-file-only store canonical when neither side holds a folder", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-loose-"));
    const filesRoot = path.join(tmp, "files");
    const dotCursor = path.join(tmp, "dot");
    await fs.mkdir(path.join(filesRoot, "skills"), { recursive: true });
    await fs.writeFile(path.join(filesRoot, "skills", "loose.md"), "x");
    await fs.mkdir(path.join(dotCursor, "skills"), { recursive: true });
    expect(
      agentStoreIsCanonicalSkillsRoot({ dotCursor, agentStoreFiles: filesRoot })
    ).toBe(true);
  });
});

describe("resolveAgentStoreFilesRoot caching", () => {
  let tmp = "";
  const originalEnv = { ...process.env };

  afterEach(async () => {
    process.env = { ...originalEnv };
    __resetAgentStoreCacheForTests();
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  // Builds the env for the HOST platform so these always run (no skip):
  // win32 via LOCALAPPDATA, darwin via HOME, linux via HOME+XDG_STATE_HOME.
  const cacheEnv = (home: string): NodeJS.ProcessEnv =>
    process.platform === "win32"
      ? { LOCALAPPDATA: home }
      : process.platform === "darwin"
        ? { HOME: home }
        : { HOME: home, XDG_STATE_HOME: path.join(home, "state") };

  it("caches per base and rescans after reset; env change rescans immediately", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-cache-"));
    const env = cacheEnv(path.join(tmp, "Home"));
    const base = agentStoreBasePath(process.platform, env)!;
    const personal = await makeStore(base, "u4242");

    const first = resolveAgentStoreFilesRoot(process.platform, env);
    expect(first).toBe(path.join(personal, "files"));

    await fs.rm(personal, { recursive: true, force: true });
    // Same base: the cached hit no longer revalidates (store deleted),
    // so a fresh scan runs and returns undefined without a reset.
    expect(
      resolveAgentStoreFilesRoot(process.platform, env)
    ).toBeUndefined();
    __resetAgentStoreCacheForTests();
    expect(
      resolveAgentStoreFilesRoot(process.platform, env)
    ).toBeUndefined();

    // A different base (env redirection) is never served the stale entry,
    // and the original base's miss was never cached: a store created
    // mid-session at the same base is picked up without a reset.
    await makeStore(base, "u4242");
    const otherEnv = cacheEnv(path.join(tmp, "OtherLocal"));
    expect(
      resolveAgentStoreFilesRoot(process.platform, otherEnv)
    ).toBeUndefined();
    expect(
      resolveAgentStoreFilesRoot(process.platform, env)
    ).toBe(path.join(personal, "files"));
  });

  it("does not cache a miss: a store created later at the same base resolves", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-miss-"));
    const env = cacheEnv(path.join(tmp, "Home"));
    const base = agentStoreBasePath(process.platform, env)!;
    expect(
      resolveAgentStoreFilesRoot(process.platform, env)
    ).toBeUndefined();
    const personal = await makeStore(base, "u4242");
    expect(
      resolveAgentStoreFilesRoot(process.platform, env)
    ).toBe(path.join(personal, "files"));
  });

  it("does not serve the cached root after files/ is swapped for a junction", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-swap-"));
    const env = cacheEnv(path.join(tmp, "Home"));
    const base = agentStoreBasePath(process.platform, env)!;
    const personal = await makeStore(base, "u4242");
    expect(resolveAgentStoreFilesRoot(process.platform, env)).toBe(
      path.join(personal, "files")
    );

    const target = path.join(tmp, "elsewhere");
    await fs.mkdir(path.join(target, "skills"), { recursive: true });
    await fs.rm(path.join(personal, "files"), { recursive: true, force: true });
    try {
      await fs.symlink(
        target,
        path.join(personal, "files"),
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      // Fail loudly: passing without the swap assertion would leave
      // the cached-root-invalidation gate unverified.
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    // The full rescan sees a linked component: blocked, never the stale root.
    expect(resolveAgentStoreFilesRoot(process.platform, env)).toBeUndefined();
    expect(personalAgentStoreBaseBlocked(base)).toBe(true);
  });

  it("stops resolving when a second valid store appears mid-session", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-twin-"));
    const env = cacheEnv(path.join(tmp, "Home"));
    const base = agentStoreBasePath(process.platform, env)!;
    const personal = await makeStore(base, "u4242");
    expect(resolveAgentStoreFilesRoot(process.platform, env)).toBe(
      path.join(personal, "files")
    );

    await makeStore(base, "u7777");
    expect(resolveAgentStoreFilesRoot(process.platform, env)).toBeUndefined();
    expect(personalAgentStoreBaseBlocked(base)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "reports blocked when the stores base is unreadable (non-Windows)",
    async () => {
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-unreadable-"));
      const env = cacheEnv(path.join(tmp, "Home"));
      const base = agentStoreBasePath(process.platform, env)!;
      await makeStore(base, "u4242");
      await fs.chmod(base, 0o000);
      try {
        expect(personalAgentStoreBaseBlocked(base)).toBe(true);
        expect(
          resolveAgentStoreFilesRoot(process.platform, env)
        ).toBeUndefined();
      } finally {
        await fs.chmod(base, 0o755);
      }
    }
  );
});

describe("skills counting policy", () => {
  let tmp = "";

  afterEach(async () => {
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it("counts a real skill folder but not a symlinked or artifact-only entry", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-count-"));
    const base = path.join(tmp, "base");
    const personal = await makeStore(base, "u4242");
    const filesRoot = path.join(personal, "files");
    const skillsDir = path.join(filesRoot, "skills");

    // Artifact-only: __pycache__ never counts.
    await fs.mkdir(path.join(skillsDir, "__pycache__"), { recursive: true });
    expect(agentStoreFilesRootHasSkills(filesRoot)).toBe(false);

    // Symlink-only: a linked folder never counts.
    await fs.rm(path.join(skillsDir, "__pycache__"), { recursive: true });
    const realDir = path.join(tmp, "real-skill");
    await fs.mkdir(realDir, { recursive: true });
    try {
      await fs.symlink(
        realDir,
        path.join(skillsDir, "linked"),
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    expect(agentStoreFilesRootHasSkills(filesRoot)).toBe(false);

    // A real folder counts.
    await fs.mkdir(path.join(skillsDir, "demo"), { recursive: true });
    await fs.writeFile(path.join(skillsDir, "demo", "SKILL.md"), "x\n");
    expect(agentStoreFilesRootHasSkills(filesRoot)).toBe(true);
  });

  it("classifies DT_UNKNOWN dirents via lstat instead of treating them as nothing", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-dtunknown-"));
    const base = path.join(tmp, "base");
    const personal = await makeStore(base, "u4242");
    const filesRoot = path.join(personal, "files");
    const skillsDir = path.join(filesRoot, "skills");
    await fs.mkdir(path.join(skillsDir, "demo"), { recursive: true });
    await fs.writeFile(path.join(skillsDir, "demo", "SKILL.md"), "x\n");

    const original = fsSync.readdirSync;
    let spy: ReturnType<typeof vi.spyOn>;
    try {
      spy = vi.spyOn(fsSync, "readdirSync").mockImplementation(((
        p: fsSync.PathLike,
        o?: fsSync.ObjectEncodingOptions
      ) => {
        if (
          String(p) === skillsDir &&
          (o as { withFileTypes?: boolean } | undefined)?.withFileTypes
        ) {
          return [
            {
              name: "demo",
              isDirectory: () => false,
              isFile: () => false,
              isSymbolicLink: () => false,
              isBlockDevice: () => false,
              isCharacterDevice: () => false,
              isFIFO: () => false,
              isSocket: () => false,
              parentPath: skillsDir,
              path: skillsDir,
            },
          ] as unknown as fsSync.Dirent[];
        }
        return original(p as string, o as never);
      }) as never);
    } catch (err) {
      // Namespace frozen: fail loudly instead of passing with zero
      // assertions on the DT_UNKNOWN lstat fallback.
      throw new Error(
        `readdirSync spy unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    try {
      expect(agentStoreFilesRootHasSkills(filesRoot)).toBe(true);
    } finally {
      spy!.mockRestore();
    }
  });

  it("derives blocked for hand-built roots that claim canonical without the flag", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-derive-"));
    const savedEnv = {
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      USERPROFILE: process.env.USERPROFILE,
      HOME: process.env.HOME,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    };
    process.env.LOCALAPPDATA = path.join(tmp, "AppData", "Local");
    process.env.USERPROFILE = path.join(tmp, "User");
    process.env.HOME = path.join(tmp, "User");
    process.env.XDG_STATE_HOME = path.join(tmp, "State");
    try {
      const base = agentStoreBasePath(process.platform, process.env)!;
      const store = await makeStore(base, "u4242");
      const filesRoot = path.join(store, "files");
      // Junction the skills component: scan evidence -> blocked.
      const realSkills = path.join(tmp, "real-skills");
      await fs.mkdir(path.join(realSkills, "demo"), { recursive: true });
      await fs.rm(path.join(filesRoot, "skills"), {
        recursive: true,
        force: true,
      });
      try {
        await fs.symlink(
          realSkills,
          path.join(filesRoot, "skills"),
          process.platform === "win32" ? "junction" : "dir"
        );
      } catch (err) {
        throw new Error(
          `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      const dotCursor = path.join(tmp, "dot");
      const handBuilt = {
        dotCursor,
        agentStoreFiles: filesRoot,
        agentStoreSkillsCanonical: true,
      };
      expect(agentStoreCanonicalUnresolved(handBuilt)).toBe(true);
      expect(agentStoreIsCanonicalSkillsRoot(handBuilt)).toBe(false);
      if (process.platform === "win32") {
        // Case/forward-slash mangling of the same root must derive too.
        const mangled = filesRoot
          .split(path.sep)
          .map((seg) =>
            seg.toLowerCase() === "cursor_agent_stores"
              ? "CURSOR_AGENT_STORES"
              : seg
          )
          .join("/")
          .replace(/^([a-z]):/, (_m, d: string) => `${d.toUpperCase()}:`);
        expect(
          agentStoreCanonicalUnresolved({
            ...handBuilt,
            agentStoreFiles: mangled,
          })
        ).toBe(true);
      }
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  });

  it("treats loose-store-files plus shadow folder as unresolved, not shadow-canonical", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-ambig-"));
    const base = path.join(tmp, "base");
    const personal = await makeStore(base, "u4242");
    const filesRoot = path.join(personal, "files");
    const dotCursor = path.join(tmp, "dot");
    await fs.writeFile(
      path.join(filesRoot, "skills", "operations.json"),
      "{}\n"
    );
    await fs.mkdir(path.join(dotCursor, "skills", "bar"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(dotCursor, "skills", "bar", "SKILL.md"),
      "bar\n"
    );
    expect(agentStoreLooseShadowAmbiguous(filesRoot, dotCursor)).toBe(true);
    const roots = { dotCursor, agentStoreFiles: filesRoot };
    expect(agentStoreCanonicalUnresolved(roots)).toBe(true);
    expect(agentStoreIsCanonicalSkillsRoot(roots)).toBe(false);
    // Removing the shadow folder resolves the ambiguity: the store's
    // loose files are the only skills content and stay canonical.
    await fs.rm(path.join(dotCursor, "skills", "bar"), {
      recursive: true,
      force: true,
    });
    expect(agentStoreLooseShadowAmbiguous(filesRoot, dotCursor)).toBe(false);
    expect(agentStoreIsCanonicalSkillsRoot(roots)).toBe(true);
  });

  it("counts a store holding only linked skill folders as canonical (no shadow fallback)", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-linkonly-"));
    const base = path.join(tmp, "base");
    const personal = await makeStore(base, "u4242");
    const filesRoot = path.join(personal, "files");
    const dotCursor = path.join(tmp, "dot");
    await fs.mkdir(path.join(dotCursor, "skills", "shadow-skill"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(dotCursor, "skills", "shadow-skill", "SKILL.md"),
      "stale\n"
    );
    const realDir = path.join(tmp, "real-skill");
    await fs.mkdir(realDir, { recursive: true });
    try {
      await fs.symlink(
        realDir,
        path.join(filesRoot, "skills", "linked"),
        process.platform === "win32" ? "junction" : "dir"
      );
    } catch (err) {
      throw new Error(
        `symlink creation unavailable in this test environment: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    // The store possesses skills (via the link): canonical verdict so
    // the store pass flags the link incomplete instead of publishing
    // the stale shadow copy.
    expect(agentStoreIsCanonicalSkillsRoot({ dotCursor, agentStoreFiles: filesRoot })).toBe(true);
  });

  it.skipIf(process.platform !== "linux")(
    "counts a NODE_MODULES-named folder as a skill on case-sensitive filesystems",
    async () => {
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-store-posix-"));
      const base = path.join(tmp, "base");
      const personal = await makeStore(base, "u4242");
      const filesRoot = path.join(personal, "files");
      await fs.mkdir(path.join(filesRoot, "skills", "NODE_MODULES"), {
        recursive: true,
      });
      expect(agentStoreFilesRootHasSkills(filesRoot)).toBe(true);
    }
  );
});
