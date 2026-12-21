import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as os from "node:os";
import * as path from "node:path";

const fsGate = vi.hoisted(() => ({
  lockedRmdir: "",
  lockedRmRoot: "",
  throwFirstChildRm: false,
}));

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

vi.mock("node:fs/promises", async (importOriginal) => {
  const pathMod = await import("node:path");
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rm: (target: Parameters<typeof actual.rm>[0], options?: Parameters<typeof actual.rm>[1]) => {
      const recursive =
        typeof options === "object" &&
        options !== null &&
        "recursive" in options &&
        options.recursive === true;
      if (
        fsGate.lockedRmRoot &&
        recursive &&
        pathMod.resolve(String(target)) === pathMod.resolve(fsGate.lockedRmRoot)
      ) {
        return Promise.reject(Object.assign(new Error("EPERM"), { code: "EPERM" }));
      }
      if (fsGate.throwFirstChildRm && recursive) {
        fsGate.throwFirstChildRm = false;
        return Promise.reject(Object.assign(new Error("child remove failed"), { code: "EIO" }));
      }
      return actual.rm(target, options);
    },
    rmdir: (target: Parameters<typeof actual.rmdir>[0]) => {
      if (
        fsGate.lockedRmdir &&
        pathMod.resolve(String(target)) === pathMod.resolve(fsGate.lockedRmdir)
      ) {
        return Promise.reject(Object.assign(new Error("EPERM"), { code: "EPERM" }));
      }
      return actual.rmdir(target);
    },
  };
});

import * as fs from "node:fs/promises";

import {
  applyCloneToCursor,
  checksumsExcludingSkipped,
  copyCursorToClone,
  hashCloneSyncFiles,
  hashCursorSyncFiles,
  indexCloneSyncFiles,
  planCloneToCursor,
  readCloneBuffer,
  type PullReplacePlan,
} from "../src/sync-copy.js";
import * as paths from "../src/paths.js";
import { getLogger } from "../src/diagnostics.js";
import type { Manifest } from "../src/types.js";
import { stripExcludedJsonKeys } from "../src/json-key-filter.js";
import { computeChecksum } from "../src/packaging.js";
import { __clearMockGlobalConfigKeys, __setAppName, __setMockGlobalConfig } from "./__mocks__/vscode.js";

/**
 * Real clones always carry manifest.json (written by push): pull refuses
 * manifest-less clones because their bytes are unattested. Fixtures that
 * hand-write clone files must declare checksums over the exact stored
 * bytes, mirroring what push writes.
 */
async function writeCloneManifest(
  base: string,
  files: Record<string, string>
): Promise<void> {
  const { computeChecksum } = await import("../src/packaging.js");
  const manifestFiles: Record<string, { checksum: string; sizeBytes: number }> = {};
  for (const [key, content] of Object.entries(files)) {
    manifestFiles[key] = {
      checksum: computeChecksum(Buffer.from(content, "utf8")),
      sizeBytes: Buffer.byteLength(content, "utf8"),
    };
  }
  await fs.mkdir(base, { recursive: true });
  await fs.writeFile(
    path.join(base, "manifest.json"),
    JSON.stringify({ version: 2, files: manifestFiles })
  );
}

describe("sync-copy", () => {
  let tmp = "";

  afterEach(async () => {
    fsGate.lockedRmdir = "";
    fsGate.lockedRmRoot = "";
    fsGate.throwFirstChildRm = false;
    vi.restoreAllMocks();
    __clearMockGlobalConfigKeys("excludeJsonKeys");
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it("indexes leftover dashed names at the basePath root", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const clone = path.join(tmp, "clone");
    const dashed = path.join(clone, "cursor-sync", "grokbuild-user--settings.json");
    await fs.mkdir(path.dirname(dashed), { recursive: true });
    await fs.writeFile(dashed, '{"k":1}');
    const nested = path.join(clone, "cursor-sync", "grokbuild-user", "keybindings.json");
    await fs.mkdir(path.dirname(nested), { recursive: true });
    await fs.writeFile(nested, "{}");

    const index = await indexCloneSyncFiles(clone, "cursor-sync");
    expect(index.dashed.get("grokbuild-user/settings.json")).toBe(dashed);
    expect(index.nested.get("grokbuild-user/keybindings.json")).toBe(nested);
  });

  it("decodes legacy base64 payload using the clone manifest", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const abs = path.join(tmp, "payload.bin");
    const raw = Buffer.from([0xff, 0xfe, 0x00, 0x01]);
    await fs.writeFile(abs, raw.toString("base64"), "utf8");
    const manifest: Manifest = {
      schemaVersion: 1,
      syncProfileName: "default",
      createdAt: new Date().toISOString(),
      sourceMachineId: "test",
      sourceOS: "win32",
      files: {
        "dot-grokbuild/payload.bin": {
          checksum: computeChecksum(raw),
          sizeBytes: raw.length,
          encoding: "base64",
        },
      },
    };
    const decoded = await readCloneBuffer(abs, "dot-grokbuild/payload.bin", manifest);
    expect(decoded).toEqual(raw);
  });

  it("deletes leftover dashed files on push copy into the clone", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(cursorUser, { recursive: true });
    await fs.mkdir(dotCursor, { recursive: true });
    const settings = path.join(cursorUser, "settings.json");
    await fs.writeFile(settings, '{"theme":"dark"}');

    const leftover = path.join(clone, "cursor-sync", "grokbuild-user--settings.json");
    await fs.mkdir(path.dirname(leftover), { recursive: true });
    await fs.writeFile(leftover, '{"theme":"old"}');

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({ incompleteDirs: [], entries: [
      { absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" },
    ] });

    await copyCursorToClone({
      clonePath: clone,
      basePath: "cursor-sync",
      profileName: "default",
    });

    await expect(fs.access(leftover)).rejects.toThrow();
    const nested = path.join(clone, "cursor-sync", "grokbuild-user", "settings.json");
    expect(await fs.readFile(nested, "utf8")).toBe('{"theme":"dark"}');
  });

  it("merges leftover cursor-user files into grokbuild-user and removes the legacy tree", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-copy-legacy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(cursorUser, { recursive: true });
    await fs.mkdir(dotCursor, { recursive: true });
    const settings = path.join(cursorUser, "settings.json");
    await fs.writeFile(settings, '{"theme":"dark"}');
    const legacySettings = path.join(clone, "ide-sync", "cursor-user", "settings.json");
    await fs.mkdir(path.dirname(legacySettings), { recursive: true });
    await fs.writeFile(legacySettings, '{"theme":"old"}');
    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({
      incompleteDirs: [],
      entries: [{ absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" }],
    });
    await copyCursorToClone({
      clonePath: clone,
      basePath: "ide-sync",
      profileName: "default",
    });
    await expect(
      fs.access(path.join(clone, "ide-sync", "cursor-user"))
    ).rejects.toThrow();
    expect(
      await fs.readFile(
        path.join(clone, "ide-sync", "grokbuild-user", "settings.json"),
        "utf8"
      )
    ).toBe('{"theme":"dark"}');
  });

  it("logs previously synced sensitive dashed files before mirror-deleting them", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(cursorUser, { recursive: true });
    await fs.mkdir(dotCursor, { recursive: true });
    const settings = path.join(cursorUser, "settings.json");
    await fs.writeFile(settings, '{"theme":"dark"}');

    const leftover = path.join(
      clone,
      "cursor-sync",
      "dot-grokbuild--skills--foo--.env"
    );
    await fs.mkdir(path.dirname(leftover), { recursive: true });
    await fs.writeFile(leftover, "SECRET=1");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({ incompleteDirs: [], entries: [
      { absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" },
    ] });
    const channel = getLogger();
    const spy = vi.spyOn(channel, "appendLine").mockImplementation(() => undefined);

    await copyCursorToClone({
      clonePath: clone,
      basePath: "cursor-sync",
      profileName: "default",
    });

    expect(
      spy.mock.calls.some(
        ([message]) =>
          String(message).includes("secret-material") &&
          String(message).includes("dot-grokbuild/skills/foo/.env")
      )
    ).toBe(true);
    await expect(fs.access(leftover)).rejects.toThrow();
    spy.mockRestore();
  });

  it("logs dashed sensitive files whose marker sits in a middle segment", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(cursorUser, { recursive: true });
    await fs.mkdir(dotCursor, { recursive: true });
    const settings = path.join(cursorUser, "settings.json");
    await fs.writeFile(settings, '{"theme":"dark"}');

    const leftover = path.join(
      clone,
      "cursor-sync",
      "dot-grokbuild--skills--foo--token--old.txt"
    );
    await fs.mkdir(path.dirname(leftover), { recursive: true });
    await fs.writeFile(leftover, "secret");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({ incompleteDirs: [], entries: [
      { absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" },
    ] });
    const channel = getLogger();
    const spy = vi.spyOn(channel, "appendLine").mockImplementation(() => undefined);

    await copyCursorToClone({
      clonePath: clone,
      basePath: "cursor-sync",
      profileName: "default",
    });

    expect(
      spy.mock.calls.some(
        ([message]) =>
          String(message).includes("secret-material") &&
          String(message).includes("dot-grokbuild/skills/foo/token/old.txt")
      )
    ).toBe(true);
    await expect(fs.access(leftover)).rejects.toThrow();
    spy.mockRestore();
  });

  it("does not delete clone mcp.json when MCP sync is off", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(cursorUser, { recursive: true });
    await fs.mkdir(dotCursor, { recursive: true });
    const settings = path.join(cursorUser, "settings.json");
    await fs.writeFile(settings, "{}");

    const mcpAbs = path.join(clone, "cursor-sync", "dot-grokbuild", "mcp.json");
    await fs.mkdir(path.dirname(mcpAbs), { recursive: true });
    await fs.writeFile(mcpAbs, '{"keep":true}');

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({ incompleteDirs: [], entries: [
      { absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" },
    ] });
    __setMockGlobalConfig({ "mcp.syncEnabled": false });

    await copyCursorToClone({
      clonePath: clone,
      basePath: "cursor-sync",
      profileName: "default",
    });

    expect(await fs.readFile(mcpAbs, "utf8")).toBe('{"keep":true}');
  });

  it("carries the manifest entry forward for a dashed toggle-off MCP file, then pulls cleanly after re-enable", async () => {
    const { computeChecksum } = await import("../src/packaging.js");
    const { planCloneToCursor } = await import("../src/sync-copy.js");
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(cursorUser, { recursive: true });
    await fs.mkdir(dotCursor, { recursive: true });
    const settings = path.join(cursorUser, "settings.json");
    await fs.writeFile(settings, "{}");

    // Legacy dashed layout: single file at the base root + manifest entry.
    const dashedAbs = path.join(clone, "cursor-sync", "dot-grokbuild--mcp.json");
    await fs.mkdir(path.dirname(dashedAbs), { recursive: true });
    await fs.writeFile(dashedAbs, '{"keep":true}');
    const manifestPath = path.join(clone, "cursor-sync", "manifest.json");
    await fs.writeFile(
      manifestPath,
      JSON.stringify({
        version: 1,
        files: {
          "dot-grokbuild/mcp.json": {
            checksum: computeChecksum(Buffer.from('{"keep":true}')),
            sizeBytes: 13,
          },
        },
      })
    );

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({
      incompleteDirs: [],
      entries: [{ absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" }],
    });
    __setMockGlobalConfig({ "mcp.syncEnabled": false });

    await copyCursorToClone({
      clonePath: clone,
      basePath: "cursor-sync",
      profileName: "default",
    });

    // The dashed toggle-off entry must survive in the rewritten manifest:
    // re-enabling MCP later must not brick on the missing-entry guard.
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as {
      files?: Record<string, { checksum?: string }>;
    };
    expect(manifest.files?.["dot-grokbuild/mcp.json"]?.checksum).toBe(
      computeChecksum(Buffer.from('{"keep":true}'))
    );

    __setMockGlobalConfig({ "mcp.syncEnabled": true });
    await expect(planCloneToCursor(clone, "cursor-sync")).resolves.toBeTruthy();
  });

  it("deletes leftover chat collection files from the clone", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(cursorUser, { recursive: true });
    await fs.mkdir(dotCursor, { recursive: true });
    const settings = path.join(cursorUser, "settings.json");
    await fs.writeFile(settings, "{}");

    const chatAbs = path.join(clone, "cursor-sync", "cursor-chat.json");
    const bundlesAbs = path.join(clone, "cursor-sync", "chat-bundles.json");
    await fs.mkdir(path.dirname(chatAbs), { recursive: true });
    await fs.writeFile(chatAbs, '{"keep":"chats"}');
    await fs.writeFile(bundlesAbs, '{"legacy":true}');

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({ incompleteDirs: [], entries: [
      { absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" },
    ] });

    await copyCursorToClone({
      clonePath: clone,
      basePath: "cursor-sync",
      profileName: "default",
    });

    await expect(fs.access(chatAbs)).rejects.toThrow();
    await expect(fs.access(bundlesAbs)).rejects.toThrow();
  });

  it("does not hash or pull clone files outside the allowlist", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(path.join(dotCursor, "rules"), { recursive: true });
    await fs.writeFile(path.join(dotCursor, "rules", "style.mdc"), "# stay");
    const cloneRule = path.join(clone, "cursor-sync", "dot-grokbuild", "rules", "style.mdc");
    const cloneTasks = path.join(clone, "cursor-sync", "grokbuild-user", "tasks.json");
    const nestedChat = path.join(clone, "cursor-sync", "dot-grokbuild", "cursor-chat.json");
    await fs.mkdir(path.dirname(cloneRule), { recursive: true });
    await fs.mkdir(path.dirname(cloneTasks), { recursive: true });
    await fs.writeFile(cloneRule, "# remote rule");
    await fs.writeFile(cloneTasks, "{}");
    await fs.writeFile(nestedChat, "{}");

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({ incompleteDirs: [], entries: [] });

    const hashes = await hashCloneSyncFiles(clone, "cursor-sync");
    expect(hashes["dot-grokbuild/rules/style.mdc"]).toBeUndefined();
    expect(hashes["grokbuild-user/tasks.json"]).toBeUndefined();
    expect(hashes["dot-grokbuild/cursor-chat.json"]).toBeUndefined();

    const plan = await planCloneToCursor(clone, "cursor-sync");
    expect(plan.filesToWrite.map((file) => file.syncKey)).toEqual([]);
    expect(plan.keysToDelete).not.toContain("dot-grokbuild/rules/style.mdc");
    expect(await fs.readFile(path.join(dotCursor, "rules", "style.mdc"), "utf8")).toBe("# stay");
  });

  it("does not plan pulling mcp.json when MCP sync is off; leftover chat root files are not imported", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(cursorUser, { recursive: true });
    await fs.mkdir(dotCursor, { recursive: true });
    const settings = path.join(cursorUser, "settings.json");
    await fs.writeFile(settings, "{}");

    const mcpAbs = path.join(clone, "cursor-sync", "dot-grokbuild", "mcp.json");
    await fs.mkdir(path.dirname(mcpAbs), { recursive: true });
    await fs.writeFile(mcpAbs, '{"keep":true}');
    const chatAbs = path.join(clone, "cursor-sync", "cursor-chat.json");
    await fs.writeFile(chatAbs, '{"v":1}');
    const remoteSettings = path.join(clone, "cursor-sync", "grokbuild-user", "settings.json");
    await fs.mkdir(path.dirname(remoteSettings), { recursive: true });
    await fs.writeFile(remoteSettings, "{}");
    await writeCloneManifest(path.join(clone, "cursor-sync"), {
      "grokbuild-user/settings.json": "{}",
    });

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({ incompleteDirs: [], entries: [
      { absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" },
    ] });

    __setMockGlobalConfig({ "mcp.syncEnabled": false });
    const hashes = await hashCloneSyncFiles(clone, "cursor-sync");
    expect(hashes["dot-grokbuild/mcp.json"]).toBeUndefined();

    const plan = await planCloneToCursor(clone, "cursor-sync");
    expect(plan.filesToWrite.some((f) => f.syncKey === "dot-grokbuild/mcp.json")).toBe(false);
    expect("chatRaw" in plan).toBe(false);
  });

  it("preserveLocalOnly does not wipe a local-only skill", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(path.join(dotCursor, "skills", "bar"), { recursive: true });
    const localSkill = path.join(dotCursor, "skills", "bar", "SKILL.md");
    await fs.writeFile(localSkill, "local-only");
    await fs.mkdir(path.join(cursorUser), { recursive: true });
    const settings = path.join(cursorUser, "settings.json");
    await fs.writeFile(settings, "{}");
    const remoteSettings = path.join(clone, "cursor-sync", "grokbuild-user", "settings.json");
    await fs.mkdir(path.dirname(remoteSettings), { recursive: true });
    await fs.writeFile(remoteSettings, "{}");
    await writeCloneManifest(path.join(clone, "cursor-sync"), {
      "grokbuild-user/settings.json": "{}",
    });

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({ incompleteDirs: [], entries: [
      { absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" },
      { absolutePath: localSkill, relativeSyncKey: "dot-grokbuild/skills/bar/SKILL.md" },
    ] });

    const mirrored = await planCloneToCursor(clone, "cursor-sync");
    expect(mirrored.skillDeleteLocalOnly.some((prefix) => prefix.includes("skills/bar"))).toBe(
      true
    );

    const preserved = await planCloneToCursor(clone, "cursor-sync", {
      preserveLocalOnly: true,
      previousRemoteChecksums: {},
    });
    expect(preserved.skillDeleteLocalOnly).toEqual([]);
    expect(preserved.skillReplace).toEqual([]);
    expect(preserved.keysToDelete).not.toContain("dot-grokbuild/skills/bar/SKILL.md");
  });

  it("preserveLocalOnly keeps an extra file in a tracked skill and deletes remote-removed files", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(path.join(dotCursor, "skills", "foo"), { recursive: true });
    await fs.mkdir(path.join(dotCursor, "rules"), { recursive: true });
    await fs.mkdir(path.join(cursorUser), { recursive: true });
    const settings = path.join(cursorUser, "settings.json");
    const skill = path.join(dotCursor, "skills", "foo", "SKILL.md");
    const extra = path.join(dotCursor, "skills", "foo", "notes.md");
    const gone = path.join(dotCursor, "rules", "old.mdc");
    await fs.writeFile(settings, "{}");
    await fs.writeFile(skill, "skill");
    await fs.writeFile(extra, "extra");
    await fs.writeFile(gone, "old");
    const remoteSettings = path.join(clone, "cursor-sync", "grokbuild-user", "settings.json");
    const remoteSkill = path.join(clone, "cursor-sync", "dot-grokbuild", "skills", "foo", "SKILL.md");
    await fs.mkdir(path.dirname(remoteSettings), { recursive: true });
    await fs.mkdir(path.dirname(remoteSkill), { recursive: true });
    await fs.writeFile(remoteSettings, "{}");
    await fs.writeFile(remoteSkill, "skill");
    await writeCloneManifest(path.join(clone, "cursor-sync"), {
      "grokbuild-user/settings.json": "{}",
      "dot-grokbuild/skills/foo/SKILL.md": "skill",
    });

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({ incompleteDirs: [], entries: [
      { absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" },
      { absolutePath: skill, relativeSyncKey: "dot-grokbuild/skills/foo/SKILL.md" },
      { absolutePath: extra, relativeSyncKey: "dot-grokbuild/skills/foo/notes.md" },
      { absolutePath: gone, relativeSyncKey: "dot-grokbuild/rules/old.mdc" },
    ] });

    const previousRemoteChecksums = {
      "grokbuild-user/settings.json": "x",
      "dot-grokbuild/skills/foo/SKILL.md": "x",
      "dot-grokbuild/rules/old.mdc": "x",
    };

    const preserved = await planCloneToCursor(clone, "cursor-sync", {
      preserveLocalOnly: true,
      previousRemoteChecksums,
    });
    expect(preserved.skillReplace).toEqual([]);
    expect(preserved.keysToDelete).not.toContain("dot-grokbuild/skills/foo/notes.md");
    expect(preserved.keysToDelete).toContain("dot-grokbuild/rules/old.mdc");

    const mirrored = await planCloneToCursor(clone, "cursor-sync");
    expect(mirrored.skillReplace.some((prefix) => prefix.includes("skills/foo"))).toBe(
      true
    );
    expect(mirrored.keysToDelete).toContain("dot-grokbuild/rules/old.mdc");
  });

  it("treats settings.json that differ only in python.defaultInterpreterPath as equal", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(cursorUser, { recursive: true });
    await fs.mkdir(dotCursor, { recursive: true });
    const localSettings = {
      "git.autofetch": true,
      "python.defaultInterpreterPath": "c:\\\\Users\\\\Utente\\\\python.exe",
    };
    const remoteSettings = {
      "git.autofetch": true,
      "python.defaultInterpreterPath": "c:\\\\Users\\\\Vincenzo\\\\python.exe",
    };
    const settings = path.join(cursorUser, "settings.json");
    await fs.writeFile(settings, JSON.stringify(localSettings, null, 4));
    const remoteAbs = path.join(clone, "cursor-sync", "grokbuild-user", "settings.json");
    await fs.mkdir(path.dirname(remoteAbs), { recursive: true });
    const remoteRaw = JSON.stringify(remoteSettings, null, 4);
    await fs.writeFile(remoteAbs, remoteRaw);
    await writeCloneManifest(path.join(clone, "cursor-sync"), {
      "grokbuild-user/settings.json": remoteRaw,
    });

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({ incompleteDirs: [], entries: [
      { absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" },
    ] });

    const localHashes = await hashCursorSyncFiles({ cursorUser, dotCursor });
    const cloneHashes = await hashCloneSyncFiles(clone, "cursor-sync");
    expect(localHashes["grokbuild-user/settings.json"]).toBe(
      cloneHashes["grokbuild-user/settings.json"]
    );

    const plan = await planCloneToCursor(clone, "cursor-sync");
    expect(plan.filesToWrite.map((f) => f.syncKey)).not.toContain(
      "grokbuild-user/settings.json"
    );
  });

  it("strips python.defaultInterpreterPath from the clone on push and leaves the live file", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(cursorUser, { recursive: true });
    await fs.mkdir(dotCursor, { recursive: true });
    const live = {
      "git.autofetch": true,
      "python.defaultInterpreterPath": "c:\\\\Users\\\\Utente\\\\python.exe",
    };
    const settings = path.join(cursorUser, "settings.json");
    const liveRaw = JSON.stringify(live, null, 4);
    await fs.writeFile(settings, liveRaw);

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({ incompleteDirs: [], entries: [
      { absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" },
    ] });

    await copyCursorToClone({
      clonePath: clone,
      basePath: "cursor-sync",
      profileName: "default",
    });

    expect(await fs.readFile(settings, "utf8")).toBe(liveRaw);
    const nested = path.join(clone, "cursor-sync", "grokbuild-user", "settings.json");
    expect(JSON.parse(await fs.readFile(nested, "utf8"))).toEqual({
      "git.autofetch": true,
    });
  });

  it("keeps the local interpreter path when pulling a settings.json that also changed", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(cursorUser, { recursive: true });
    await fs.mkdir(dotCursor, { recursive: true });
    const settings = path.join(cursorUser, "settings.json");
    await fs.writeFile(
      settings,
      JSON.stringify(
        {
          "git.autofetch": true,
          "python.defaultInterpreterPath": "c:\\\\Users\\\\Utente\\\\python.exe",
        },
        null,
        4
      )
    );
    const remoteAbs = path.join(clone, "cursor-sync", "grokbuild-user", "settings.json");
    await fs.mkdir(path.dirname(remoteAbs), { recursive: true });
    const remoteRawText = JSON.stringify(
      {
        "git.autofetch": false,
        "python.defaultInterpreterPath": "c:\\\\Users\\\\Vincenzo\\\\python.exe",
      },
      null,
      4
    );
    await fs.writeFile(remoteAbs, remoteRawText);
    await writeCloneManifest(path.join(clone, "cursor-sync"), {
      "grokbuild-user/settings.json": remoteRawText,
    });

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({ incompleteDirs: [], entries: [
      { absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" },
    ] });

    const plan = await planCloneToCursor(clone, "cursor-sync");
    const write = plan.filesToWrite.find((f) => f.syncKey === "grokbuild-user/settings.json");
    expect(write).toBeDefined();
    const merged = JSON.parse(write!.content.toString("utf8")) as Record<string, unknown>;
    expect(merged["git.autofetch"]).toBe(false);
    expect(merged["python.defaultInterpreterPath"]).toBe(
      "c:\\\\Users\\\\Utente\\\\python.exe"
    );
    const remoteRaw = await fs.readFile(remoteAbs);
    expect(plan.remoteChecksums["grokbuild-user/settings.json"]).toBe(
      computeChecksum(
        stripExcludedJsonKeys(remoteRaw, ["python.defaultInterpreterPath"])
      )
    );
    expect(plan.remoteChecksums["grokbuild-user/settings.json"]).not.toBe(
      computeChecksum(write!.content)
    );
  });

  it("writes and hashes raw JSON when excludeJsonKeys is empty", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    await fs.mkdir(cursorUser, { recursive: true });
    await fs.mkdir(dotCursor, { recursive: true });
    const live = {
      "python.defaultInterpreterPath": "c:\\\\Users\\\\Utente\\\\python.exe",
    };
    const settings = path.join(cursorUser, "settings.json");
    const liveRaw = JSON.stringify(live, null, 4);
    await fs.writeFile(settings, liveRaw);

    __setMockGlobalConfig({ excludeJsonKeys: [] });
    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({ cursorUser, dotCursor });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({ incompleteDirs: [], entries: [
      { absolutePath: settings, relativeSyncKey: "grokbuild-user/settings.json" },
    ] });

    try {
      await copyCursorToClone({
        clonePath: clone,
        basePath: "cursor-sync",
        profileName: "default",
      });
      const nested = path.join(clone, "cursor-sync", "grokbuild-user", "settings.json");
      expect(await fs.readFile(nested, "utf8")).toBe(liveRaw);
    } finally {
      __clearMockGlobalConfigKeys("excludeJsonKeys");
    }
  });

  it("rewrites a skill folder without removing the directory", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const dotCursor = path.join(tmp, "dot");
    const skillDir = path.join(dotCursor, "skills", "foo");
    await fs.mkdir(path.join(skillDir, "nested"), { recursive: true });
    await fs.writeFile(path.join(skillDir, "old.txt"), "old");
    await fs.writeFile(path.join(skillDir, "nested", "x.txt"), "x");
    const storage = path.join(tmp, "storage");
    await fs.mkdir(storage, { recursive: true });
    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });
    fsGate.lockedRmRoot = skillDir;
    const content = Buffer.from("# foo\n");
    const plan: PullReplacePlan = {
      filesToWrite: [
        {
          syncKey: "dot-grokbuild/skills/foo/SKILL.md",
          absolutePath: path.join(skillDir, "SKILL.md"),
          content,
        },
      ],
      keysToDelete: [],
      skillReplace: ["dot-grokbuild/skills/foo"],
      skillDeleteLocalOnly: [],
      remoteChecksums: {},
    };
    const applied = await applyCloneToCursor(
      { globalStorageUri: { fsPath: storage } } as import("vscode").ExtensionContext,
      plan
    );
    expect(await fs.readFile(path.join(skillDir, "SKILL.md"))).toEqual(content);
    await expect(fs.access(path.join(skillDir, "old.txt"))).rejects.toThrow();
    await expect(fs.access(path.join(skillDir, "nested"))).rejects.toThrow();
    expect(applied.createdKeys).toEqual(["dot-grokbuild/skills/foo/SKILL.md"]);
    expect(applied.updatedKeys).toEqual([]);
    expect(applied.removedKeys.sort()).toEqual([
      "dot-grokbuild/skills/foo/nested/x.txt",
      "dot-grokbuild/skills/foo/old.txt",
    ]);
    expect((await fs.stat(skillDir)).isDirectory()).toBe(true);
  });

  it("keeps the skill backup on the journal when clearing a child fails", async () => {
    const { commitSyncFileJournal, getSyncFileJournal, setSyncFileJournal } = await import(
      "../src/sync-abort.js"
    );
    setSyncFileJournal({ backupEntries: [], createdPaths: [] });
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const dotCursor = path.join(tmp, "dot");
    const skillDir = path.join(dotCursor, "skills", "foo");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, "old.txt"), "old");
    const storage = path.join(tmp, "storage");
    await fs.mkdir(storage, { recursive: true });
    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });
    fsGate.throwFirstChildRm = true;
    const plan: PullReplacePlan = {
      filesToWrite: [],
      keysToDelete: [],
      skillReplace: ["dot-grokbuild/skills/foo"],
      skillDeleteLocalOnly: [],
      remoteChecksums: {},
    };
    await expect(
      applyCloneToCursor(
        { globalStorageUri: { fsPath: storage } } as import("vscode").ExtensionContext,
        plan
      )
    ).rejects.toThrow("child remove failed");
    expect(getSyncFileJournal()?.directoryRestores).toEqual([
      expect.objectContaining({ absolutePath: skillDir }),
    ]);
    commitSyncFileJournal();
  });

  it("continues when an empty local-only skill directory cannot be removed", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-copy-"));
    const dotCursor = path.join(tmp, "dot");
    const skillDir = path.join(dotCursor, "skills", "foo");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, "old.txt"), "old");
    const storage = path.join(tmp, "storage");
    await fs.mkdir(storage, { recursive: true });
    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser: path.join(tmp, "user"),
      dotCursor,
    });
    fsGate.lockedRmdir = skillDir;
    const plan: PullReplacePlan = {
      filesToWrite: [],
      keysToDelete: [],
      skillReplace: [],
      skillDeleteLocalOnly: ["dot-grokbuild/skills/foo"],
      remoteChecksums: {},
    };
    await applyCloneToCursor(
      { globalStorageUri: { fsPath: storage } } as import("vscode").ExtensionContext,
      plan
    );
    expect(await fs.readdir(skillDir)).toEqual([]);
    expect((await fs.stat(skillDir)).isDirectory()).toBe(true);
  }, 15_000);
});

describe("devin windsurf MCP preservation", () => {
  const previousEnv = {
    APPDATA: process.env.APPDATA,
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
  };
  let tmp = "";

  afterEach(async () => {
    vi.restoreAllMocks();
    __setAppName("Cursor");
    __clearMockGlobalConfigKeys("mcp.syncEnabled");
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

  it("does not delete the clone windsurf mcp_config.json when MCP sync is off", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-mcp-devin-"));
    const home = path.join(tmp, "home");
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
    __setAppName("Devin");

    const ideUser = path.join(home, "AppData", "Roaming", "Devin", "User");
    await fs.mkdir(ideUser, { recursive: true });
    await fs.writeFile(path.join(ideUser, "settings.json"), "{}");
    // The codeium scope base exists on any real Devin install; without it
    // the absent-root gate correctly refuses to push over the clone copy.
    await fs.mkdir(path.join(home, ".codeium", "windsurf"), { recursive: true });

    const clone = path.join(tmp, "clone");
    const mcpAbs = path.join(
      clone,
      "devin-sync",
      "codeium-legacy",
      "windsurf",
      "mcp_config.json"
    );
    await fs.mkdir(path.dirname(mcpAbs), { recursive: true });
    await fs.writeFile(mcpAbs, '{"keep":true}');

    __setMockGlobalConfig({ "mcp.syncEnabled": false });

    await copyCursorToClone({
      clonePath: clone,
      basePath: "devin-sync",
      profileName: "default",
    });

    expect(await fs.readFile(mcpAbs, "utf8")).toBe('{"keep":true}');
  });

  it("skips wiping a skill folder that is a symlink or junction", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-link-wipe-"));
    const home = path.join(tmp, "home");
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
    __setAppName("Devin");

    const external = path.join(tmp, "external-target");
    await fs.mkdir(external, { recursive: true });
    await fs.writeFile(path.join(external, "important.txt"), "do not delete");
    await fs.writeFile(path.join(external, "SKILL.md"), "# external original");

    const skillsRoot = path.join(home, ".agents", "skills");
    await fs.mkdir(skillsRoot, { recursive: true });
    const link = path.join(skillsRoot, "unity-cli");
    try {
      await fs.symlink(external, link, "junction");
    } catch {
      await fs.symlink(external, link, "dir");
    }

    const clone = path.join(tmp, "clone");
    const remoteSkill = path.join(clone, "devin-sync", "dot-agents", "skills", "unity-cli");
    await fs.mkdir(remoteSkill, { recursive: true });
    await fs.writeFile(path.join(remoteSkill, "SKILL.md"), "# clone copy");
    await fs.writeFile(path.join(remoteSkill, "extra.txt"), "clone extra");
    await writeCloneManifest(path.join(clone, "devin-sync"), {
      "dot-agents/skills/unity-cli/SKILL.md": "# clone copy",
      "dot-agents/skills/unity-cli/extra.txt": "clone extra",
    });

    const plan = await planCloneToCursor(clone, "devin-sync");
    const storage = path.join(tmp, "storage");
    await fs.mkdir(storage);
    await applyCloneToCursor(
      { globalStorageUri: { fsPath: storage } } as import("vscode").ExtensionContext,
      plan
    );

    expect(await fs.readFile(path.join(external, "important.txt"), "utf8")).toBe("do not delete");
    expect(await fs.readFile(path.join(external, "SKILL.md"), "utf8")).toBe("# external original");
    await expect(fs.access(path.join(external, "extra.txt"))).rejects.toThrow();
  });

  it("does not plan pulling the windsurf mcp_config.json when MCP sync is off", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-mcp-pull-"));
    const home = path.join(tmp, "home");
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
    __setAppName("Devin");

    const clone = path.join(tmp, "clone");
    const mcpAbs = path.join(
      clone,
      "devin-sync",
      "codeium-legacy",
      "windsurf",
      "mcp_config.json"
    );
    await fs.mkdir(path.dirname(mcpAbs), { recursive: true });
    await fs.writeFile(mcpAbs, '{"keep":true}');
    const settingsAbs = path.join(clone, "devin-sync", "devin-ide", "settings.json");
    await fs.mkdir(path.dirname(settingsAbs), { recursive: true });
    await fs.writeFile(settingsAbs, "{}");
    await writeCloneManifest(path.join(clone, "devin-sync"), {
      "devin-ide/settings.json": "{}",
    });

    __setMockGlobalConfig({ "mcp.syncEnabled": false });

    const plan = await planCloneToCursor(clone, "devin-sync");
    expect(
      plan.filesToWrite.some(
        (file) => file.syncKey === "codeium-legacy/windsurf/mcp_config.json"
      )
    ).toBe(false);
  });
});

describe("checksumsExcludingSkipped", () => {
  it("drops checksums under linked skill prefixes and undeleted keys", () => {
    const next = checksumsExcludingSkipped(
      {
        "grokbuild-user/settings.json": "a",
        "dot-grokbuild/skills/linked/SKILL.md": "b",
        "dot-grokbuild/rules/gone.mdc": "c",
        "dot-grokbuild/skills/linked-workspace/SKILL.md": "d",
      },
      {
        linkedSkillPrefixes: ["dot-grokbuild/skills/linked"],
        undeletedKeys: ["dot-grokbuild/rules/gone.mdc"],
      }
    );
    expect(next).toEqual({
      "grokbuild-user/settings.json": "a",
      "dot-grokbuild/skills/linked-workspace/SKILL.md": "d",
    });
  });

  it("returns an equal copy when nothing was skipped", () => {
    const input = { "grokbuild-user/settings.json": "a" };
    const next = checksumsExcludingSkipped(input, {
      linkedSkillPrefixes: [],
      undeletedKeys: [],
    });
    expect(next).toEqual(input);
    expect(next).not.toBe(input);
  });

  it("excludes plan-skipped keys from advanced checksums", () => {
    const next = checksumsExcludingSkipped(
      { "grokbuild-user/a.json": "1", "grokbuild-user/b.json": "2" },
      {
        linkedSkillPrefixes: [],
        undeletedKeys: [],
        skippedKeys: ["grokbuild-user/b.json"],
      }
    );
    expect(next).toEqual({ "grokbuild-user/a.json": "1" });
  });
});

describe("hashCursorSyncFilesWithFailures facade", () => {
  it("reports readable checksums and unreadable failures through the sync-copy barrel", async () => {
    const { hashCursorSyncFilesWithFailures } = await import("../src/sync-copy.js");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-hashfail-"));
    try {
      const present = path.join(tmp, "settings.json");
      await fs.writeFile(present, '{"a":1}', "utf8");
      const missing = path.join(tmp, "gone.json");
      const { checksums, failures } = await hashCursorSyncFilesWithFailures([
        { absolutePath: present, relativeSyncKey: "grokbuild-user/settings.json" },
        { absolutePath: missing, relativeSyncKey: "grokbuild-user/gone.json" },
      ]);
      expect(checksums["grokbuild-user/settings.json"]).toMatch(/^[0-9a-f]{64}$/);
      expect(failures).toEqual(["grokbuild-user/gone.json"]);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
