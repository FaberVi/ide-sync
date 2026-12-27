import { Buffer } from "node:buffer";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { planCloneToCursor } from "../src/sync-copy.js";
import { hashCursorSyncFilesWithFailures } from "../src/clone-sync-files.js";
import { computeChecksum } from "../src/packaging.js";
import { transformForSyncRepository } from "../src/sync-transform.js";
import * as paths from "../src/paths.js";
import {
  buildMissingToolsReport,
  loadMissingToolsReport,
  persistMissingToolsReport,
  clearMissingToolsReport,
} from "../src/missing-tools-report.js";
import { localizeMachinePaths } from "../src/sync-machine-adapt.js";
import type { SyncFileEntry } from "../src/types.js";
import { __setAppName } from "./__mocks__/vscode.js";
import * as hostProfile from "../src/host-profile.js";
import { sanitizeCommandForDiagnostics } from "../src/sanitize-command-diagnostics.js";

async function writeCloneManifest(
  base: string,
  files: Record<string, string>
): Promise<void> {
  const manifestFiles: Record<string, { checksum: string; sizeBytes: number }> = {};
  for (const [key, content] of Object.entries(files)) {
    const buf = Buffer.from(content, "utf8");
    manifestFiles[key] = {
      checksum: computeChecksum(buf),
      sizeBytes: buf.length,
    };
  }
  await fs.mkdir(base, { recursive: true });
  await fs.writeFile(
    path.join(base, "manifest.json"),
    JSON.stringify({ version: 2, files: manifestFiles })
  );
}

async function writeCloneTree(
  clonePath: string,
  basePath: string,
  files: Record<string, string>
): Promise<void> {
  const baseAbs = path.join(clonePath, basePath);
  for (const [key, content] of Object.entries(files)) {
    const abs = path.join(baseAbs, ...key.split("/"));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
  }
  await writeCloneManifest(baseAbs, files);
}

describe("pull missing-tools end-to-end", () => {
  let tmp = "";
  let previousPath = process.env.PATH;
  let previousHome = process.env.HOME;
  let previousUserProfile = process.env.USERPROFILE;

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env.PATH = previousPath;
    process.env.HOME = previousHome;
    process.env.USERPROFILE = previousUserProfile;
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it("fresh Pull writes synced scripts, skips missing binary/MCP, stays clean in dirty hash, then restores on re-Pull", async () => {
    __setAppName("Cursor");
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pull-missing-e2e-"));
    const profile = path.join(tmp, "profile");
    const cursorUser = path.join(profile, "AppData", "Roaming", "Cursor", "User");
    const dotCursor = path.join(profile, ".cursor");
    if (process.platform === "win32") {
      process.env.USERPROFILE = profile;
      process.env.APPDATA = path.join(profile, "AppData", "Roaming");
      process.env.LOCALAPPDATA = path.join(profile, "AppData", "Local");
      delete process.env.HOME;
    } else {
      process.env.HOME = profile;
    }

    const roots = { cursorUser, dotCursor };
    const clone = path.join(tmp, "clone");
    const basePath = "ide-sync";
    const missingCli = "ide-sync-missing-cli-e2e-xyz";
    const secretToken = "ghp_abcdefghijklmnopqrstuvwxyz1234567890";

    const hooksRemote = {
      version: 1,
      hooks: {
        stop: [
          { command: "node -v" },
          { command: "node ./hooks/guard.js" },
          { command: `${missingCli} run --token ${secretToken}` },
        ],
      },
    };
    const mcpRemote = {
      mcpServers: {
        httpSvc: { url: "https://example.com/mcp" },
        syncedScript: { command: "node", args: ["./hooks/guard.js"] },
        missingBin: { command: missingCli, args: ["serve"] },
      },
    };
    const scriptBody = "// guard\n";

    const hooksKey = "dot-grokbuild/hooks.json";
    const scriptKey = "dot-grokbuild/hooks/guard.js";
    const mcpKey = "dot-grokbuild/mcp.json";

    const hooksBuf = transformForSyncRepository(
      Buffer.from(JSON.stringify(hooksRemote, null, 2), "utf8"),
      hooksKey,
      { roots }
    );
    const mcpBuf = transformForSyncRepository(
      Buffer.from(JSON.stringify(mcpRemote, null, 2), "utf8"),
      mcpKey,
      { roots }
    );

    await writeCloneTree(clone, basePath, {
      [hooksKey]: hooksBuf.toString("utf8"),
      [scriptKey]: scriptBody,
      [mcpKey]: mcpBuf.toString("utf8"),
    });

    vi.spyOn(paths, "resolveSyncRoots").mockReturnValue(roots);
    vi.spyOn(paths, "enumerateSyncFilesWithCompleteness").mockResolvedValue({
      incompleteDirs: [],
      entries: [],
      absentPrefixes: [],
    });

    const plan1 = await planCloneToCursor(clone, basePath);
    expect(plan1.filesToWrite.some((f) => f.syncKey === scriptKey)).toBe(true);

    const diag1 = plan1.machineAdaptDiagnostics!;
    expect(diag1.skippedHooks.length).toBe(1);
    expect(diag1.skippedMcpServers.length).toBe(1);
    expect(diag1.missingTools.length).toBe(2);

    for (const f of plan1.filesToWrite) {
      await fs.mkdir(path.dirname(f.absolutePath), { recursive: true });
      await fs.writeFile(f.absolutePath, f.content);
    }

    const hooksFile = plan1.filesToWrite.find((f) => f.syncKey === hooksKey)!;
    const hooksLocal = JSON.parse(hooksFile.content.toString("utf8")) as {
      hooks: { stop: Array<{ command: string }> };
    };
    expect(hooksLocal.hooks.stop).toHaveLength(2);
    expect(hooksLocal.hooks.stop.some((h) => h.command.includes("guard.js"))).toBe(true);

    const mcpFile = plan1.filesToWrite.find((f) => f.syncKey === mcpKey)!;
    const mcpLocal = JSON.parse(mcpFile.content.toString("utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mcpLocal.mcpServers.httpSvc).toBeDefined();
    expect(mcpLocal.mcpServers.syncedScript).toBeDefined();
    expect(mcpLocal.mcpServers.missingBin).toBeUndefined();

    const entries: SyncFileEntry[] = plan1.filesToWrite.map((f) => ({
      relativeSyncKey: f.syncKey,
      absolutePath: f.absolutePath,
    }));
    const { checksums, failures } = await hashCursorSyncFilesWithFailures(
      entries,
      roots,
      { clonePath: clone, basePath }
    );
    expect(failures).toEqual([]);
    expect(checksums[hooksKey]).toBe(plan1.remoteChecksums[hooksKey]);

    const storageDir = path.join(tmp, "globalStorage");
    await fs.mkdir(storageDir, { recursive: true });
    const context = {
      globalStorageUri: { fsPath: storageDir, path: storageDir },
    } as import("vscode").ExtensionContext;

    await persistMissingToolsReport(context, diag1, {
      owner: "o",
      repo: "r",
      branch: "dev",
    });
    const reportRaw = await fs.readFile(
      path.join(storageDir, "missing-tools-report.json"),
      "utf8"
    );
    expect(reportRaw).not.toContain(secretToken);
    expect(reportRaw).not.toContain("ghp_");

    const shimDir = path.join(tmp, "shims");
    await fs.mkdir(shimDir, { recursive: true });
    const shimName = process.platform === "win32" ? `${missingCli}.exe` : missingCli;
    await fs.writeFile(path.join(shimDir, shimName), "", "utf8");
    process.env.PATH = `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`;

    const plan2 = await planCloneToCursor(clone, basePath);
    expect(plan2.machineAdaptDiagnostics?.skippedHooks.length ?? 0).toBe(0);
    expect(plan2.machineAdaptDiagnostics?.skippedMcpServers.length ?? 0).toBe(0);

    await persistMissingToolsReport(context, plan2.machineAdaptDiagnostics ?? {
      skippedHooks: [],
      skippedMcpServers: [],
      adaptedPaths: 0,
      missingTools: [],
    });
    expect(await loadMissingToolsReport(context)).toBeUndefined();

    const hooks2 = plan2.filesToWrite.find((f) => f.syncKey === hooksKey);
    if (hooks2) {
      const parsed = JSON.parse(hooks2.content.toString("utf8")) as {
        hooks: { stop: unknown[] };
      };
      expect(parsed.hooks.stop).toHaveLength(3);
    }
  });

  it("records accurate sync keys for Devin and Antigravity MCP configs", () => {
    vi.spyOn(hostProfile, "activeHostKind").mockReturnValue("devin");
    const devinDiag = {
      skippedHooks: [],
      skippedMcpServers: ["x"],
      adaptedPaths: 0,
      missingTools: [
        {
          kind: "mcp" as const,
          syncKey: "devin-agent/mcp_config.json",
          entryId: "srv",
          canonicalCommand: "missing",
          localizedCommand: "missing",
          missingTarget: "missing",
          reason: "CLI not in PATH",
        },
      ],
    };
    const devinReport = buildMissingToolsReport(devinDiag)!;
    expect(devinReport.hostKind).toBe("devin");
    expect(devinReport.items[0]!.syncKey).toBe("devin-agent/mcp_config.json");

    vi.mocked(hostProfile.activeHostKind).mockReturnValue("antigravity");
    const antiDiag = {
      ...devinDiag,
      missingTools: [
        {
          ...devinDiag.missingTools[0]!,
          syncKey: "dot-gemini/mcp_config.json",
        },
      ],
    };
    const antiReport = buildMissingToolsReport(antiDiag)!;
    expect(antiReport.hostKind).toBe("antigravity");
    expect(antiReport.items[0]!.syncKey).toBe("dot-gemini/mcp_config.json");
  });

  it("preserves partial hooks when one entry is missing and restores all after install", () => {
    const hooks = JSON.stringify(
      {
        version: 1,
        hooks: {
          stop: [
            { command: "node -v" },
            { command: "node ./hooks/guard.js" },
            { command: "ide-sync-missing-cli-e2e-xyz run" },
          ],
        },
      },
      null,
      2
    );
    const missingProbe = {
      existsSync: () => false,
      pathInPath: (n: string) => n.toLowerCase() === "node",
    };
    const first = localizeMachinePaths(
      Buffer.from(hooks, "utf8"),
      "dot-grokbuild/hooks.json",
      undefined,
      { probe: missingProbe, platform: process.platform }
    );
    const parsed1 = JSON.parse(first.buf.toString("utf8")) as {
      hooks: { stop: unknown[] };
    };
    expect(parsed1.hooks.stop).toHaveLength(1);

    const okProbe = {
      existsSync: (p: string) => p.includes("guard.js"),
      pathInPath: (n: string) => ["node", "ide-sync-missing-cli-e2e-xyz"].includes(n.toLowerCase()),
    };
    const second = localizeMachinePaths(
      Buffer.from(hooks, "utf8"),
      "dot-grokbuild/hooks.json",
      undefined,
      { probe: okProbe, platform: process.platform }
    );
    const parsed2 = JSON.parse(second.buf.toString("utf8")) as {
      hooks: { stop: unknown[] };
    };
    expect(parsed2.hooks.stop).toHaveLength(3);
  });
});

describe("complex hook command lines", () => {
  it("sanitizes quoted spaced paths without breaking satisfiability-oriented parsing elsewhere", () => {
    const cmd =
      process.platform === "win32"
        ? '"C:\\Program Files\\My Tool\\tool.exe" --token secret123'
        : '"/opt/my tool/bin/tool" --api-key=sk-live-abc';
    const safe = sanitizeCommandForDiagnostics(cmd);
    expect(safe).not.toContain("secret123");
    expect(safe).not.toContain("sk-live");
    if (process.platform === "win32") {
      expect(safe).toContain("Program Files");
    } else {
      expect(safe).toContain("/opt/my tool");
    }
  });
});