import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { planCloneToCursor } from "../src/sync-copy.js";
import * as paths from "../src/paths.js";
import { computeChecksum } from "../src/packaging.js";

/**
 * C-6 regression: a clone pushed by a case-preserving build holds
 * `dot-grokbuild/SETTINGS.JSON`. Ingestion canonicalizes the key, so the
 * planned write lands on the canonical `settings.json` path and mirror
 * planning must never delete that same file right after writing it.
 */
describe("planCloneToCursor case-variant clone keys", () => {
  let tmp = "";

  afterEach(async () => {
    vi.restoreAllMocks();
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  async function fixture(opts: {
    remoteContent: string;
    localContent?: string;
    twinContent?: string;
  }) {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-casevar-"));
    const cursorUser = path.join(tmp, "user");
    const dotCursor = path.join(tmp, "dot");
    const clone = path.join(tmp, "clone");
    const base = path.join(clone, "cursor-sync");
    await fs.mkdir(path.join(base, "dot-grokbuild"), { recursive: true });
    await fs.mkdir(cursorUser, { recursive: true });
    await fs.mkdir(dotCursor, { recursive: true });

    const files: Record<string, { checksum: string; sizeBytes: number }> = {};
    const manifestEntry = (key: string, content: string) => ({
      checksum: computeChecksum(Buffer.from(content, "utf8")),
      sizeBytes: Buffer.byteLength(content, "utf8"),
    });
    // Twin fixture writes the exact-case file FIRST: on win32 the two
    // spellings are one physical file, so the second write's bytes win
    // while the first spelling's name sticks — the exact-case manifest
    // entry then checksum-mismatches the bytes. NOTE: this outcome is
    // fixture-order dependent, not a git-tree property: had the writes
    // run in the opposite order, the surviving bytes would match the
    // exact-case entry and the pull would proceed. The test pins the
    // refusal for THIS order only.
    if (opts.twinContent !== undefined) {
      await fs.writeFile(
        path.join(base, "dot-grokbuild", "settings.json"),
        opts.twinContent
      );
      files["dot-grokbuild/settings.json"] = manifestEntry(
        "dot-grokbuild/settings.json",
        opts.twinContent
      );
    }
    await fs.writeFile(
      path.join(base, "dot-grokbuild", "SETTINGS.JSON"),
      opts.remoteContent
    );
    files["dot-grokbuild/SETTINGS.JSON"] = manifestEntry(
      "dot-grokbuild/SETTINGS.JSON",
      opts.remoteContent
    );
    await fs.writeFile(
      path.join(base, "manifest.json"),
      JSON.stringify({ version: 2, files })
    );

    const localSettings = path.join(dotCursor, "settings.json");
    const entries: Array<{ absolutePath: string; relativeSyncKey: string }> =
      [];
    if (opts.localContent !== undefined) {
      await fs.writeFile(localSettings, opts.localContent);
      entries.push({
        absolutePath: localSettings,
        relativeSyncKey: "dot-grokbuild/settings.json",
      });
    }

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue({
      cursorUser,
      dotCursor,
    });
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({
      incompleteDirs: [],
      absentPrefixes: [],
      oversizedPaths: [],
      entries,
      shadowedSkillKeys: undefined,
    } as never);

    return { clone, dotCursor, localSettings };
  }

  it("identical content: no write planned and the canonical file is not deleted", async () => {
    const { clone } = await fixture({
      remoteContent: '{"a":1}\n',
      localContent: '{"a":1}\n',
    });
    const plan = await planCloneToCursor(clone, "cursor-sync");
    expect(plan.filesToWrite).toEqual([]);
    expect(plan.keysToDelete).toEqual([]);
  });

  it("differing content: writes the canonical key to the canonical path, deletes nothing", async () => {
    const { clone, dotCursor } = await fixture({
      remoteContent: '{"remote":true}\n',
      localContent: '{"local":true}\n',
    });
    const plan = await planCloneToCursor(clone, "cursor-sync");
    expect(plan.filesToWrite).toHaveLength(1);
    expect(plan.filesToWrite[0]!.syncKey).toBe("dot-grokbuild/settings.json");
    expect(plan.filesToWrite[0]!.absolutePath).toBe(
      path.join(dotCursor, "settings.json")
    );
    expect(plan.keysToDelete).toEqual([]);
    // Exactly one canonical remote entry survives ingestion, carrying
    // the SETTINGS.JSON bytes' checksum (no twin lowercase entry).
    expect(plan.remoteChecksums).toEqual({
      "dot-grokbuild/settings.json": computeChecksum(
        Buffer.from('{"remote":true}\n', "utf8")
      ),
    });
  });

  it("twin case-variant keys: refusal when surviving bytes mismatch the winning manifest entry", async () => {
    // POSIX: two files, one canonical key -> index collision ->
    // unreadable -> refusal. win32: one physical file whose bytes
    // (written second in this fixture) mismatch the exact-case
    // manifest entry that wins canonicalization -> unreadable -> same
    // refusal. The win32 outcome follows from the fixture write order
    // (see fixture comment), not from any git-tree guarantee; there is
    // no platform branch and no either/or assertion.
    const { clone } = await fixture({
      remoteContent: '{"upper":1}\n',
      localContent: '{"local":1}\n',
      twinContent: '{"lower":2}\n',
    });
    await expect(planCloneToCursor(clone, "cursor-sync")).rejects.toThrow(
      /could not be read or verified/
    );
  });
});
