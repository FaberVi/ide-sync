import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { inflateRawSync } from "node:zlib";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));
import {
  leftoverPrivateVsixReplacedLocally,
  parsePrivateVsixSyncKey,
  privateExtensionPackageKey,
  syncPrivateExtensionPackages,
} from "../src/extension-packages.js";

describe("private extension packages", () => {
  it("names the synced package from the extension id and version", () => {
    expect(privateExtensionPackageKey("domo.local", "1.0.0+build")).toBe(
      "vsix/domo.local-1.0.0_build.vsix"
    );
  });

  it("treats a leftover private vsix as replaced when the installed package is local", () => {
    expect(
      parsePrivateVsixSyncKey("grokbuild-user/vsix/fabervi.cursor-sync-3.2.1.vsix")
    ).toEqual({
      prefix: "grokbuild-user/",
      id: "fabervi.cursor-sync",
      version: "3.2.1",
    });
    const local = new Set([
      "grokbuild-user/vsix/fabervi.cursor-sync-3.3.0.vsix",
      "grokbuild-user/settings.json",
    ]);
    expect(
      leftoverPrivateVsixReplacedLocally(
        "grokbuild-user/vsix/fabervi.cursor-sync-3.2.1.vsix",
        local
      )
    ).toBe(true);
    expect(
      leftoverPrivateVsixReplacedLocally(
        "grokbuild-user/vsix/fabervi.cursor-sync-3.2.1.vsix",
        new Set(["grokbuild-user/settings.json"])
      )
    ).toBe(false);
    expect(
      leftoverPrivateVsixReplacedLocally("cursor-user/vsix/stub.vsix", local)
    ).toBe(false);
  });

  it("packs a local extension folder and leaves store extensions unpacked", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-vsix-"));
    const dotCursor = path.join(root, "dot");
    const cursorUser = path.join(root, "user");
    const folder = path.join(dotCursor, "extensions", "domo.local-1.0.0");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(
      path.join(folder, "package.json"),
      JSON.stringify({ name: "local", version: "1.0.0", publisher: "domo" }),
      "utf-8"
    );
    await fs.writeFile(path.join(folder, "readme"), "hello", "utf-8");
    await fs.writeFile(path.join(folder, "notes&more"), "amp", "utf-8");
    await fs.mkdir(path.join(dotCursor, "extensions"), { recursive: true });
    await fs.writeFile(
      path.join(dotCursor, "extensions", "extensions.json"),
      JSON.stringify([
        {
          identifier: { id: "vue.volar" },
          version: "3.3.12",
          relativeLocation: "vue.volar-3.3.12",
          metadata: { source: "gallery" },
        },
        {
          identifier: { id: "domo.local" },
          version: "1.0.0",
          relativeLocation: "domo.local-1.0.0",
          metadata: { source: "vsix" },
        },
        {
          identifier: { id: "domo.escape" },
          version: "1.0.0",
          relativeLocation: "../outside",
          metadata: { source: "vsix" },
        },
      ]),
      "utf-8"
    );

    // The traversal entry points at a REAL folder outside the extensions
    // root: without the safety guard, sync would pack its contents.
    const outsideDir = path.join(dotCursor, "outside");
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(
      path.join(outsideDir, "package.json"),
      JSON.stringify({ name: "escape", version: "1.0.0", publisher: "domo" }),
      "utf-8"
    );
    await fs.writeFile(path.join(outsideDir, "secret.txt"), "do-not-pack", "utf-8");

    await fs.mkdir(path.join(cursorUser, "vsix"), { recursive: true });
    const superseded = path.join(cursorUser, "vsix", "domo.local-0.9.0.vsix");
    await fs.writeFile(superseded, "user-file", "utf-8");

    expect(await syncPrivateExtensionPackages(cursorUser, dotCursor)).toBe(1);
    await expect(fs.access(superseded)).rejects.toThrow();
    const vsixPath = path.join(cursorUser, "vsix", "domo.local-1.0.0.vsix");
    const archive = await fs.readFile(vsixPath);
    const names = zipEntryNames(archive);
    expect(names).toContain("extension/package.json");
    expect(names).toContain("extension/readme");
    expect(names).toContain("extension.vsixmanifest");
    expect(zipText(archive, "extension/readme")).toBe("hello");
    expect(zipText(archive, "[Content_Types].xml")).toContain("notes&amp;more");
    expect(archive.readUInt16LE(6) & 0x800).toBe(0x800);
    // Traversal entry produced no package and the outside tree is untouched:
    // this distinguishes the safety guard from a plain missing-folder ENOENT.
    await expect(
      fs.access(path.join(cursorUser, "vsix", "domo.escape-1.0.0.vsix"))
    ).rejects.toThrow();
    expect(names).not.toContain("extension/secret.txt");
    expect(await fs.readdir(outsideDir)).toEqual(["package.json", "secret.txt"]);
    expect(await fs.readFile(path.join(outsideDir, "secret.txt"), "utf8")).toBe(
      "do-not-pack"
    );

    const again = await syncPrivateExtensionPackages(cursorUser, dotCursor);
    expect(again).toBe(0);

    await fs.rm(root, { recursive: true, force: true });
  });

  it("prunes only superseded versions of an installed id", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-prune-"));
    const dotCursor = path.join(root, "dot");
    const cursorUser = path.join(root, "user");
    const folder = path.join(dotCursor, "extensions", "domo.local-2.0.0");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(
      path.join(folder, "package.json"),
      JSON.stringify({ name: "local", version: "2.0.0", publisher: "domo" }),
      "utf-8"
    );
    await fs.writeFile(
      path.join(dotCursor, "extensions", "extensions.json"),
      JSON.stringify([
        {
          identifier: { id: "domo.local" },
          version: "2.0.0",
          relativeLocation: "domo.local-2.0.0",
          metadata: { source: "vsix" },
        },
      ]),
      "utf-8"
    );

    const vsixDir = path.join(cursorUser, "vsix");
    await fs.mkdir(vsixDir, { recursive: true });
    const files: Record<string, string> = {
      "domo.local-1.0.0.vsix": "superseded",
      "domo.local-1.5.0.vsix": "superseded-too",
      "domo.local-extra-1.0.0.vsix": "id-prefix-collision",
      "other.ext-0.1.0.vsix": "orphan-other-id",
      "notes.txt": "not-a-vsix",
    };
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(path.join(vsixDir, name), content, "utf-8");
    }

    await syncPrivateExtensionPackages(cursorUser, dotCursor);

    await expect(fs.access(path.join(vsixDir, "domo.local-1.0.0.vsix"))).rejects.toThrow();
    await expect(fs.access(path.join(vsixDir, "domo.local-1.5.0.vsix"))).rejects.toThrow();
    expect(await fs.readFile(path.join(vsixDir, "domo.local-2.0.0.vsix"))).toBeTruthy();
    expect(await fs.readFile(path.join(vsixDir, "domo.local-extra-1.0.0.vsix"), "utf-8")).toBe(
      "id-prefix-collision"
    );
    expect(await fs.readFile(path.join(vsixDir, "other.ext-0.1.0.vsix"), "utf-8")).toBe(
      "orphan-other-id"
    );
    expect(await fs.readFile(path.join(vsixDir, "notes.txt"), "utf-8")).toBe("not-a-vsix");

    await fs.rm(root, { recursive: true, force: true });
  });

  it("never prunes a digit-leading id suffix of another extension", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-prune-crossid-"));
    const dotCursor = path.join(root, "dot");
    const cursorUser = path.join(root, "user");
    for (const [folderName, version] of [
      ["domo.local-2.0.0", "2.0.0"],
      ["domo.local-extra-1.0.0", "1.0.0"],
    ] as const) {
      const folder = path.join(dotCursor, "extensions", folderName);
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(
        path.join(folder, "package.json"),
        JSON.stringify({ name: folderName, version, publisher: "domo" }),
        "utf-8"
      );
    }
    await fs.writeFile(
      path.join(dotCursor, "extensions", "extensions.json"),
      JSON.stringify([
        {
          identifier: { id: "domo.local" },
          version: "2.0.0",
          relativeLocation: "domo.local-2.0.0",
          metadata: { source: "vsix" },
        },
        {
          identifier: { id: "domo.local-extra" },
          version: "1.0.0",
          relativeLocation: "domo.local-extra-1.0.0",
          metadata: { source: "vsix" },
        },
      ]),
      "utf-8"
    );

    const vsixDir = path.join(cursorUser, "vsix");
    await fs.mkdir(vsixDir, { recursive: true });
    await fs.writeFile(path.join(vsixDir, "domo.local-2nd-1.0.0.vsix"), "cross-id-orphan", "utf-8");
    await fs.writeFile(path.join(vsixDir, "domo.local-extra-0.9.0.vsix"), "superseded-extra", "utf-8");

    await syncPrivateExtensionPackages(cursorUser, dotCursor);

    expect(await fs.readFile(path.join(vsixDir, "domo.local-2nd-1.0.0.vsix"), "utf-8")).toBe(
      "cross-id-orphan"
    );
    await expect(fs.access(path.join(vsixDir, "domo.local-extra-0.9.0.vsix"))).rejects.toThrow();

    await fs.rm(root, { recursive: true, force: true });
  });

  it("does not require the vsix directory to exist for pruning", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-sync-prune-absent-"));
    const dotCursor = path.join(root, "dot");
    const cursorUser = path.join(root, "user");
    const folder = path.join(dotCursor, "extensions", "domo.local-2.0.0");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(
      path.join(folder, "package.json"),
      JSON.stringify({ name: "local", version: "2.0.0", publisher: "domo" }),
      "utf-8"
    );
    await fs.writeFile(
      path.join(dotCursor, "extensions", "extensions.json"),
      JSON.stringify([
        {
          identifier: { id: "domo.local" },
          version: "2.0.0",
          relativeLocation: "domo.local-2.0.0",
          metadata: { source: "vsix" },
        },
      ]),
      "utf-8"
    );

    expect(await syncPrivateExtensionPackages(cursorUser, dotCursor)).toBe(1);
    expect(await fs.stat(path.join(cursorUser, "vsix", "domo.local-2.0.0.vsix"))).toBeTruthy();

    await fs.rm(root, { recursive: true, force: true });
  });
});

function zipEntryNames(archive: Buffer): string[] {
  return readZipEntries(archive).map((entry) => entry.name);
}

function zipText(archive: Buffer, name: string): string {
  const entry = readZipEntries(archive).find((item) => item.name === name);
  if (!entry) {
    throw new Error(`missing zip entry ${name}`);
  }
  return entry.data.toString("utf-8");
}

function readZipEntries(archive: Buffer): { name: string; data: Buffer }[] {
  const entries: { name: string; data: Buffer }[] = [];
  let offset = 0;
  while (offset + 30 <= archive.length) {
    const signature = archive.readUInt32LE(offset);
    if (signature !== 0x04034b50) {
      break;
    }
    const method = archive.readUInt16LE(offset + 8);
    const compressedSize = archive.readUInt32LE(offset + 18);
    const nameLength = archive.readUInt16LE(offset + 26);
    const extraLength = archive.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = archive.subarray(nameStart, nameStart + nameLength).toString("utf-8");
    const dataStart = nameStart + nameLength + extraLength;
    const compressed = archive.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? compressed : inflateRawSync(compressed);
    entries.push({ name, data: Buffer.from(data) });
    offset = dataStart + compressedSize;
  }
  return entries;
}
