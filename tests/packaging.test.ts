import { Buffer } from "node:buffer";
import { describe, it, expect, vi, afterEach } from "vitest";
import * as crypto from "node:crypto";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as os from "node:os";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

describe("packaging", () => {
  const tmpDir = path.join(os.tmpdir(), "cursor-sync-test-pkg-" + Date.now());

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("produces deterministic checksums", async () => {
    const { packageFiles } = await import("../src/packaging.js");
    await fs.mkdir(tmpDir, { recursive: true });

    const filePath = path.join(tmpDir, "test.json");
    await fs.writeFile(filePath, '{"key": "value"}');

    const files = [{ absolutePath: filePath, relativeSyncKey: "grokbuild-user/test.json" }];
    const { packaged, manifest } = await packageFiles(files, "default");

    const entry = packaged.get("grokbuild-user/test.json");
    expect(entry).toBeDefined();

    const expectedChecksum = crypto
      .createHash("sha256")
      .update('{"key": "value"}')
      .digest("hex");
    expect(entry!.checksum).toBe(expectedChecksum);
    expect(manifest.files["grokbuild-user/test.json"].checksum).toBe(expectedChecksum);
  });

  it("sorts files by key in manifest", async () => {
    const { packageFiles } = await import("../src/packaging.js");
    await fs.mkdir(tmpDir, { recursive: true });

    const fileB = path.join(tmpDir, "b.json");
    const fileA = path.join(tmpDir, "a.json");
    await fs.writeFile(fileB, "b");
    await fs.writeFile(fileA, "a");

    const files = [
      { absolutePath: fileB, relativeSyncKey: "grokbuild-user/b.json" },
      { absolutePath: fileA, relativeSyncKey: "grokbuild-user/a.json" },
    ];
    const { manifest } = await packageFiles(files, "default");

    const keys = Object.keys(manifest.files);
    expect(keys[0]).toBe("grokbuild-user/a.json");
    expect(keys[1]).toBe("grokbuild-user/b.json");
  });

  it("base64 encodes non-UTF-8 files", async () => {
    const { packageFiles } = await import("../src/packaging.js");
    await fs.mkdir(tmpDir, { recursive: true });

    const filePath = path.join(tmpDir, "binary.bin");
    const binaryContent = Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x80, 0x81]);
    await fs.writeFile(filePath, binaryContent);

    const files = [
      { absolutePath: filePath, relativeSyncKey: "dot-grokbuild/binary.bin" },
    ];
    const { packaged, manifest } = await packageFiles(files, "default");

    const entry = packaged.get("dot-grokbuild/binary.bin");
    expect(entry).toBeDefined();
    expect(entry!.encoding).toBe("base64");
    expect(manifest.files["dot-grokbuild/binary.bin"].encoding).toBe("base64");

    const decoded = Buffer.from(entry!.content, "base64");
    expect(decoded).toEqual(binaryContent);
  });

  it("sets correct manifest metadata", async () => {
    const { packageFiles, computeMachineId } = await import("../src/packaging.js");
    await fs.mkdir(tmpDir, { recursive: true });

    const filePath = path.join(tmpDir, "test.json");
    await fs.writeFile(filePath, "{}");

    const files = [{ absolutePath: filePath, relativeSyncKey: "grokbuild-user/test.json" }];
    const before = Date.now();
    const { manifest } = await packageFiles(files, "my-profile");
    const after = Date.now();

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.syncProfileName).toBe("my-profile");
    expect(manifest.sourceOS).toBe(process.platform);
    // Independent recomputation of the documented derivation (not the
    // same exported function under test).
    const expectedMachineId = crypto
      .createHash("sha256")
      .update(`${os.hostname()}:${os.userInfo().username}`)
      .digest("hex");
    expect(manifest.sourceMachineId).toBe(expectedMachineId);
    expect(manifest.sourceMachineId).toBe(computeMachineId());
    const createdAtMs = Date.parse(manifest.createdAt);
    expect(Number.isNaN(createdAtMs)).toBe(false);
    expect(createdAtMs).toBeGreaterThanOrEqual(before);
    expect(createdAtMs).toBeLessThanOrEqual(after);
  });

  it("records correct sizeBytes", async () => {
    const { packageFiles } = await import("../src/packaging.js");
    await fs.mkdir(tmpDir, { recursive: true });

    const content = "hello world";
    const filePath = path.join(tmpDir, "size.txt");
    await fs.writeFile(filePath, content);

    const files = [{ absolutePath: filePath, relativeSyncKey: "grokbuild-user/size.txt" }];
    const { packaged, manifest } = await packageFiles(files, "default");

    expect(packaged.get("grokbuild-user/size.txt")!.sizeBytes).toBe(
      Buffer.byteLength(content)
    );
    expect(manifest.files["grokbuild-user/size.txt"].sizeBytes).toBe(
      Buffer.byteLength(content)
    );
  });

  it("skips empty and whitespace-only files (GitHub Gist 422)", async () => {
    const { packageFiles, isGistRejectedContent } = await import(
      "../src/packaging.js"
    );
    await fs.mkdir(tmpDir, { recursive: true });

    expect(isGistRejectedContent("")).toBe(true);
    expect(isGistRejectedContent("  \n\t")).toBe(true);
    expect(isGistRejectedContent("x")).toBe(false);

    const emptyPath = path.join(tmpDir, "__init__.py");
    const wsPath = path.join(tmpDir, "blank.txt");
    const okPath = path.join(tmpDir, "ok.txt");
    await fs.writeFile(emptyPath, "");
    await fs.writeFile(wsPath, " \n\t");
    await fs.writeFile(okPath, "ok");

    const files = [
      { absolutePath: emptyPath, relativeSyncKey: "dot-grokbuild/skills/__init__.py" },
      { absolutePath: wsPath, relativeSyncKey: "dot-grokbuild/skills/blank.txt" },
      { absolutePath: okPath, relativeSyncKey: "dot-grokbuild/skills/ok.txt" },
    ];
    const { packaged, manifest, skipped } = await packageFiles(files, "default");

    expect(packaged.size).toBe(1);
    expect(packaged.has("dot-grokbuild/skills/ok.txt")).toBe(true);
    expect(manifest.files["dot-grokbuild/skills/ok.txt"]).toBeDefined();
    expect(skipped).toEqual([
      { relativeSyncKey: "dot-grokbuild/skills/__init__.py", reason: "empty" },
      { relativeSyncKey: "dot-grokbuild/skills/blank.txt", reason: "whitespace-only" },
    ]);
  });
});
