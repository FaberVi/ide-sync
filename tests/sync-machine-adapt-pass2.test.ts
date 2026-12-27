import { Buffer } from "node:buffer";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { computeChecksum } from "../src/packaging.js";
import { hashCursorSyncFilesWithFailures } from "../src/clone-sync-files.js";
import {
  hookCommandIsInlineInvocation,
  hookCommandSatisfiableWithContext,
  hookFilesystemDependencies,
} from "../src/sync-hook-command.js";
import {
  adaptPathStringForTests,
  canonicalizeMachinePaths,
  localizeMachinePaths,
} from "../src/sync-machine-adapt.js";
import { buildMachinePathContext } from "../src/machine-path-context.js";
import { transformForSyncRepository } from "../src/sync-transform.js";
import type { SyncFileEntry } from "../src/types.js";

const envSnapshot = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in envSnapshot)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(envSnapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

function winEnv(profile: string) {
  process.env.USERPROFILE = profile;
  process.env.APPDATA = path.win32.join(profile, "AppData", "Roaming");
  process.env.LOCALAPPDATA = path.win32.join(profile, "AppData", "Local");
  const dot = path.win32.join(profile, ".cursor");
  return {
    profile,
    dot,
    roots: {
      cursorUser: path.win32.join(process.env.APPDATA, "Cursor", "User"),
      dotCursor: dot,
    },
  };
}

describe("sync pass-2 edge cases", () => {
  it("treats inline node/python/powershell/cmd invocations as satisfiable without script files", () => {
    const profile = "C:\\Users\\v";
    const ctx = buildMachinePathContext("win32", winEnv(profile).roots);
    const inline = [
      'node -e "console.log(1)"',
      'python -c "print(1)"',
      'powershell -NoProfile -Command "Write-Output ok"',
      "cmd /c echo ok",
    ];
    for (const cmd of inline) {
      expect(hookCommandIsInlineInvocation(cmd)).toBe(true);
      expect(
        hookCommandSatisfiableWithContext(cmd, ctx, {
          existsSync: () => false,
          pathInPath: (n) => ["node", "python", "powershell", "cmd"].includes(n),
        })
      ).toBe(true);
    }
  });

  it("parses node flags before script path and requires the script file", () => {
    const profile = "C:\\Users\\v";
    const script = path.win32.join(profile, ".cursor", "hooks", "run.js");
    const ctx = buildMachinePathContext("win32", winEnv(profile).roots);
    const cmd = `node --no-warnings "${script.replace(/\\/g, "/")}"`;
    const deps = hookFilesystemDependencies(cmd, ctx);
    expect(deps.some((d) => d.replace(/\\/g, "/") === script.replace(/\\/g, "/"))).toBe(true);
  });

  it("resolves %USERPROFILE% when checking hook executables", () => {
    const profile = "C:\\Users\\vince";
    winEnv(profile);
    const exe = path.win32.join(profile, "tools", "hook.exe");
    const ctx = buildMachinePathContext("win32", winEnv(profile).roots);
    const cmd = "%USERPROFILE%\\tools\\hook.exe";
    const deps = hookFilesystemDependencies(cmd, ctx);
    expect(deps[0]?.replace(/\\/g, "/").toLowerCase()).toBe(exe.replace(/\\/g, "/").toLowerCase());
    expect(
      hookCommandSatisfiableWithContext(cmd, ctx, {
        existsSync: (p) => p.replace(/\\/g, "/").toLowerCase() === exe.replace(/\\/g, "/").toLowerCase(),
        pathInPath: () => false,
      })
    ).toBe(true);
  });

  it("preserves non-command hook objects when filtering", () => {
    const hooks = JSON.stringify(
      {
        version: 1,
        hooks: {
          stop: [
            { type: "prompt", prompt: "Hello" },
            { command: "missing-cli-zzz" },
          ],
        },
      },
      null,
      2
    );
    winEnv("C:\\Users\\v");
    const { buf } = localizeMachinePaths(
      Buffer.from(hooks, "utf8"),
      "dot-grokbuild/hooks.json",
      undefined,
      {
        platform: "win32",
        probe: { existsSync: () => false, pathInPath: () => false },
      }
    );
    const parsed = JSON.parse(buf.toString("utf8")) as {
      hooks: { stop: Array<Record<string, unknown>> };
    };
    expect(parsed.hooks.stop[0]).toEqual({ type: "prompt", prompt: "Hello" });
    expect(parsed.hooks.stop).toHaveLength(1);
  });

  it("does not adapt doc templates with angle-bracket usernames", () => {
    const ctx = buildMachinePathContext("win32", winEnv("C:\\Users\\Utente").roots);
    const sample = "Install under C:\\Users\\<username>\\.cursor\\skills";
    const remote = adaptPathStringForTests(sample, ctx, "toRemote");
    expect(remote).toContain("<username>");
    expect(remote).not.toContain("${ideSync:");
  });

  it("leaves unknown ideSync placeholders unchanged", () => {
    const ctx = buildMachinePathContext("win32", winEnv("C:\\Users\\v").roots);
    const sample = "${ideSync:unknown}\\child";
    expect(adaptPathStringForTests(sample, ctx, "toLocal")).toBe(sample);
  });

  it("does not touch binary buffers", () => {
    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]);
    expect(localizeMachinePaths(buf, "dot-grokbuild/skills/x/icon.png").buf.equals(buf)).toBe(true);
  });

  it("push checksum matches remote when hooks were skipped locally but clone merges", () => {
    const syncKey = "dot-grokbuild/hooks.json";
    const utente = winEnv("C:\\Users\\Utente");
    const vince = winEnv("C:\\Users\\vince");
    const pony = path.win32.join(utente.dot, "ponytail", "hooks", "run.js");
    const remoteHooks = JSON.stringify(
      {
        version: 1,
        hooks: {
          beforeSubmitPrompt: [
            { command: `node ${pony}` },
            { command: "node -v" },
          ],
        },
      },
      null,
      2
    );
    const remoteCanon = transformForSyncRepository(Buffer.from(remoteHooks, "utf8"), syncKey, {
      roots: utente.roots,
    });
    const localized = localizeMachinePaths(remoteCanon, syncKey, vince.roots, {
      platform: "win32",
      probe: { existsSync: () => false, pathInPath: (n) => n === "node" },
    }).buf;
    const pushForm = transformForSyncRepository(localized, syncKey, {
      roots: vince.roots,
      cloneBuf: remoteCanon,
    });
    expect(computeChecksum(pushForm)).toBe(computeChecksum(remoteCanon));
  });

  it("hashCursorSyncFilesWithFailures merges hook clone bytes for dirty detection", async () => {
    const syncKey = "dot-grokbuild/hooks.json";
    const utente = winEnv("C:\\Users\\Utente");
    const vince = winEnv("C:\\Users\\vince");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-pass2-"));
    const clonePath = path.join(tmp, "clone");
    const basePath = "ide-sync";
    await fs.mkdir(path.join(clonePath, basePath, "dot-grokbuild"), { recursive: true });

    const pony = path.win32.join(utente.dot, "ponytail", "hooks", "run.js");
    const remoteHooks = JSON.stringify(
      {
        version: 1,
        hooks: {
          beforeSubmitPrompt: [{ command: `node ${pony}` }, { command: "node -v" }],
        },
      },
      null,
      2
    );
    const remoteCanon = transformForSyncRepository(Buffer.from(remoteHooks, "utf8"), syncKey, {
      roots: utente.roots,
    });
    await fs.writeFile(path.join(clonePath, basePath, syncKey), remoteCanon, "utf8");
    const localized = localizeMachinePaths(remoteCanon, syncKey, vince.roots, {
      platform: "win32",
      probe: { existsSync: () => false, pathInPath: (n) => n === "node" },
    }).buf;
    const localPath = path.join(tmp, "local-hooks.json");
    await fs.writeFile(localPath, localized);
    const entry: SyncFileEntry = { relativeSyncKey: syncKey, absolutePath: localPath };
    const { checksums } = await hashCursorSyncFilesWithFailures([entry], vince.roots, {
      clonePath,
      basePath,
    });
    expect(checksums[syncKey]).toBe(computeChecksum(remoteCanon));
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("merge preserves hookA when PC B deletes hookB only", () => {
    const syncKey = "dot-grokbuild/hooks.json";
    const probe = {
      existsSync: (p: string) => p.includes("toolB"),
      pathInPath: () => true,
    };
    const a = winEnv("C:\\Users\\a");
    const remote = {
      version: 1,
      hooks: {
        stop: [
          { command: "C:\\Users\\a\\onlyA\\toolA.exe" },
          { command: "C:\\Users\\a\\both\\toolB.exe" },
        ],
      },
    };
    const localB = {
      version: 1,
      hooks: { stop: [] as Array<{ command: string }> },
    };
    const remoteBuf = transformForSyncRepository(
      Buffer.from(JSON.stringify(remote, null, 2), "utf8"),
      syncKey,
      { roots: a.roots }
    );
    const merged = canonicalizeMachinePaths(
      Buffer.from(JSON.stringify(localB, null, 2), "utf8"),
      syncKey,
      a.roots,
      { cloneBuf: remoteBuf, probe, platform: "win32" }
    );
    const text = merged.toString("utf8");
    expect(text).toMatch(/toolA/i);
    expect(text).not.toMatch(/toolB/i);
  });

  it("merge adds hookC while retaining remote-only hookA", () => {
    const syncKey = "dot-grokbuild/hooks.json";
    const probe = {
      existsSync: () => false,
      pathInPath: (n: string) => n === "node",
    };
    const a = winEnv("C:\\Users\\a");
    const remoteHooks = {
      version: 1,
      hooks: {
        stop: [
          { command: "node C:\\Users\\a\\onlyA\\a.js" },
          { command: "node C:\\Users\\a\\both\\b.js" },
        ],
      },
    };
    const localB = {
      version: 1,
      hooks: {
        stop: [
          { command: "node C:\\Users\\b\\both\\b.js" },
          { command: "node C:\\Users\\b\\new\\c.js" },
        ],
      },
    };
    const remoteBuf = transformForSyncRepository(
      Buffer.from(JSON.stringify(remoteHooks, null, 2), "utf8"),
      syncKey,
      { roots: a.roots }
    );
    const merged = canonicalizeMachinePaths(
      Buffer.from(JSON.stringify(localB, null, 2), "utf8"),
      syncKey,
      a.roots,
      { cloneBuf: remoteBuf, probe, platform: "win32" }
    );
    const cmds = (
      JSON.parse(merged.toString("utf8")) as {
        hooks: { stop: Array<{ command: string }> };
      }
    ).hooks.stop.map((h) => h.command);
    expect(cmds.some((c) => c.includes("onlyA") || c.includes("${ideSync:"))).toBe(true);
    expect(cmds.some((c) => c.includes("new") || c.includes("c.js"))).toBe(true);
  });
});