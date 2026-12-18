import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

describe("rollback", () => {
  const tmpDir = path.join(os.tmpdir(), "cursor-sync-rollback-" + Date.now());

  beforeEach(async () => {
    await fs.mkdir(tmpDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("ensureParentDirectory creates missing parent directories", async () => {
    const { ensureParentDirectory } = await import("../src/rollback.js");
    const filePath = path.join(tmpDir, "nested", "dir", "file.md");
    await ensureParentDirectory(filePath);
    await fs.writeFile(filePath, "ok", "utf-8");
    const content = await fs.readFile(filePath, "utf-8");
    expect(content).toBe("ok");
  });

  it("ensureParentDirectory replaces broken symlink/junction parent", async () => {
    if (process.platform === "win32") {
      const linkPath = path.join(tmpDir, "broken-link");
      await fs.symlink(path.join(tmpDir, "missing-target"), linkPath, "junction");
      const filePath = path.join(linkPath, "SKILL.md");
      const { ensureParentDirectory } = await import("../src/rollback.js");
      await ensureParentDirectory(filePath);
      await fs.writeFile(filePath, "skill", "utf-8");
      const stat = await fs.lstat(linkPath);
      expect(stat.isSymbolicLink()).toBe(false);
      expect(await fs.readFile(filePath, "utf-8")).toBe("skill");
      return;
    }

    const linkPath = path.join(tmpDir, "broken-link");
    await fs.symlink(path.join(tmpDir, "missing-target"), linkPath);
    const filePath = path.join(linkPath, "SKILL.md");
    const { ensureParentDirectory } = await import("../src/rollback.js");
    await ensureParentDirectory(filePath);
    await fs.writeFile(filePath, "skill", "utf-8");
    expect(await fs.readFile(filePath, "utf-8")).toBe("skill");
  });

  it("unlinkCreatedFiles removes new files and leftover tmp", async () => {
    const created = path.join(tmpDir, "new-settings.json");
    const tmp = created + ".tmp";
    await fs.writeFile(created, "new", "utf-8");
    await fs.writeFile(tmp, "partial", "utf-8");
    const { unlinkCreatedFiles } = await import("../src/rollback.js");
    const n = await unlinkCreatedFiles([created]);
    expect(n).toEqual({ removed: 1, absent: 0, failed: 0 });
    await expect(fs.access(created)).rejects.toThrow();
    await expect(fs.access(tmp)).rejects.toThrow();
  });

  it("unlinkCreatedFiles folds a failed .tmp unlink into the failed count", async () => {
    const created = path.join(tmpDir, "new-settings.json");
    await fs.writeFile(created, "new", "utf-8");
    // A directory at the .tmp path makes the temp unlink fail.
    await fs.mkdir(created + ".tmp", { recursive: true });
    const { unlinkCreatedFiles } = await import("../src/rollback.js");
    const n = await unlinkCreatedFiles([created]);
    expect(n.removed).toBe(1);
    expect(n.failed).toBeGreaterThanOrEqual(1);
  });

  it("createBackup fails closed when a source cannot be copied", async () => {
    const { createBackup } = await import("../src/rollback.js");
    const dirAsFile = path.join(tmpDir, "a-directory");
    await fs.mkdir(dirAsFile, { recursive: true });
    const context = {
      globalStorageUri: { fsPath: tmpDir },
    } as unknown as import("vscode").ExtensionContext;
    await expect(createBackup(context, [dirAsFile])).rejects.toThrow(
      /Backup aborted/
    );
  });

  it("createBackup skips a source that vanished (ENOENT race) without failing", async () => {
    const { createBackup } = await import("../src/rollback.js");
    const context = {
      globalStorageUri: { fsPath: tmpDir },
    } as unknown as import("vscode").ExtensionContext;
    const missing = path.join(tmpDir, "vanished.json");
    const { entries } = await createBackup(context, [missing]);
    expect(entries).toEqual([]);
  });

  it("backupSkillDirectories isolates failures: copies the rest, then throws naming the failed dir", async () => {
    const goodDir = path.join(tmpDir, "skills", "good");
    const badDir = path.join(tmpDir, "skills", "bad");
    await fs.mkdir(goodDir, { recursive: true });
    await fs.mkdir(badDir, { recursive: true });
    await fs.writeFile(path.join(goodDir, "SKILL.md"), "good\n", "utf-8");
    await fs.writeFile(path.join(badDir, "SKILL.md"), "bad\n", "utf-8");
    const backupDir = path.join(tmpDir, "backup");
    // Block the bad dir's backup destination with a regular file so its
    // cp fails on every attempt.
    const badDest = path.join(
      backupDir,
      "skill-folders",
      path.resolve(badDir).replace(/[<>:"/\\|?*]/g, "--")
    );
    await fs.mkdir(path.dirname(badDest), { recursive: true });
    await fs.writeFile(badDest, "blocker", "utf-8");
    const { backupSkillDirectories } = await import("../src/rollback.js");
    await expect(backupSkillDirectories([badDir, goodDir], backupDir)).rejects.toThrow(
      /refusing to wipe/
    );
    // The good directory was still backed up despite the bad one failing.
    const goodDest = path.join(
      backupDir,
      "skill-folders",
      path.resolve(goodDir).replace(/[<>:"/\\|?*]/g, "--"),
      "SKILL.md"
    );
    expect(await fs.readFile(goodDest, "utf-8")).toBe("good\n");
  });

  it("restoreSkillDirectories does not count an entry whose clear failed", async () => {
    const skillDir = path.join(tmpDir, "skills", "locked");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, "keep-open.txt"), "live\n", "utf-8");
    const backupTree = path.join(tmpDir, "backup-tree");
    await fs.mkdir(backupTree, { recursive: true });
    await fs.writeFile(path.join(backupTree, "SKILL.md"), "old\n", "utf-8");
    const { restoreSkillDirectories } = await import("../src/rollback.js");
    const retry = await import("../src/remove-path-with-retry.js");
    const spy = vi
      .spyOn(retry, "removePathWithRetry")
      .mockRejectedValue(new Error("simulated clear failure"));
    try {
      const restored = await restoreSkillDirectories([
        { absolutePath: skillDir, backupPath: backupTree },
      ]);
      // Copy-back is still attempted (SKILL.md lands) but the entry must
      // not count as restored: untouched children survive the merge.
      expect(await fs.readFile(path.join(skillDir, "SKILL.md"), "utf-8")).toBe("old\n");
      expect(restored).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("rollbackFromBackup counts only restored entries", async () => {
    const { rollbackFromBackup } = await import("../src/rollback.js");
    const target = path.join(tmpDir, "settings.json");
    const backup = path.join(tmpDir, "backup-settings.json");
    const missingTarget = path.join(tmpDir, "gone.json");
    await fs.writeFile(backup, "old", "utf-8");
    const restored = await rollbackFromBackup([
      { absolutePath: target, backupPath: backup },
      { absolutePath: missingTarget, backupPath: path.join(tmpDir, "nope.json") },
    ]);
    expect(restored).toBe(1);
    expect(await fs.readFile(target, "utf-8")).toBe("old");
  });

  it("backupSkillDirectories copies leftovers and restoreSkillDirectories replaces the tree", async () => {
    const skillDir = path.join(tmpDir, "skills", "foo");
    await fs.mkdir(path.join(skillDir, "node_modules", "leftpad"), { recursive: true });
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "old\n", "utf-8");
    await fs.writeFile(
      path.join(skillDir, "node_modules", "leftpad", "index.js"),
      "leftover\n",
      "utf-8"
    );
    const backupDir = path.join(tmpDir, "backup");
    const { backupSkillDirectories, restoreSkillDirectories, pathIsInsideDirectory } =
      await import("../src/rollback.js");
    const restores = await backupSkillDirectories([skillDir], backupDir);
    expect(restores).toHaveLength(1);
    await fs.rm(skillDir, { recursive: true, force: true });
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "remote\n", "utf-8");
    await fs.writeFile(path.join(skillDir, "new-remote.py"), "new\n", "utf-8");
    const restored = await restoreSkillDirectories(restores);
    expect(restored).toHaveLength(1);
    expect(await fs.readFile(path.join(skillDir, "SKILL.md"), "utf-8")).toBe("old\n");
    expect(
      await fs.readFile(path.join(skillDir, "node_modules", "leftpad", "index.js"), "utf-8")
    ).toBe("leftover\n");
    await expect(fs.access(path.join(skillDir, "new-remote.py"))).rejects.toThrow();
    expect(pathIsInsideDirectory(path.join(skillDir, "SKILL.md"), skillDir)).toBe(true);
    expect(
      pathIsInsideDirectory(path.join(tmpDir, "skills", "foo-workspace", "x"), skillDir)
    ).toBe(false);
  });
});
