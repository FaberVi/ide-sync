import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));
import * as path from "node:path";
import {
  hookCommandSatisfiableWithContext,
  hookFilesystemDependencies,
  splitCommandLine,
} from "../src/sync-hook-command.js";
import { buildMachinePathContext } from "../src/machine-path-context.js";

function winCtx(profile: string, dotCursor: string) {
  process.env.USERPROFILE = profile;
  process.env.APPDATA = path.win32.join(profile, "AppData", "Roaming");
  process.env.LOCALAPPDATA = path.win32.join(profile, "AppData", "Local");
  return buildMachinePathContext("win32", {
    cursorUser: path.win32.join(process.env.APPDATA, "Cursor", "User"),
    dotCursor,
  });
}

describe("sync-hook-command", () => {
  it("parses quoted executables with spaces", () => {
    const parts = splitCommandLine(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\v\\script.js"'
    );
    expect(parts).toHaveLength(2);
    expect(parts[0]).toBe('"C:\\Program Files\\nodejs\\node.exe"');
  });

  it("does not require --data-dir target directory to exist", () => {
    const profile = "C:\\Users\\vince";
    const exe = path.win32.join(
      profile,
      "AppData",
      "Local",
      "Programs",
      "ai-memory",
      "ai-memory.exe"
    );
    const dataDir = path.win32.join(profile, "AppData", "Local", "ai-memory");
    const ctx = winCtx(profile, path.win32.join(profile, ".cursor"));
    const cmd = `"${exe}" --data-dir "${dataDir}"`;
    const deps = hookFilesystemDependencies(cmd, ctx);
    expect(deps).toEqual([exe]);
    const ok = hookCommandSatisfiableWithContext(cmd, ctx, {
      existsSync: (p) => p.replace(/\\/g, "/") === exe.replace(/\\/g, "/"),
      pathInPath: () => false,
    });
    expect(ok).toBe(true);
  });

  it("skips hook when interpreter exists but script path is missing", () => {
    const profile = "C:\\Users\\v";
    const ctx = winCtx(profile, path.win32.join(profile, ".cursor"));
    const cmd = `node ${path.win32.join(profile, ".cursor", "missing.js")}`;
    expect(
      hookCommandSatisfiableWithContext(cmd, ctx, {
        existsSync: () => false,
        pathInPath: (n) => n === "node",
      })
    ).toBe(false);
  });

  it("resolves relative hook scripts against ~/.cursor", () => {
    const profile = "C:\\Users\\v";
    const dot = path.win32.join(profile, ".cursor");
    const script = path.win32.join(dot, "hooks", "closure-audit-shell.ps1");
    const ctx = winCtx(profile, dot);
    const cmd = `pwsh -File ./hooks/closure-audit-shell.ps1`;
    const deps = hookFilesystemDependencies(cmd, ctx);
    expect(deps.some((d) => d.replace(/\\/g, "/") === script.replace(/\\/g, "/"))).toBe(true);
    expect(
      hookCommandSatisfiableWithContext(cmd, ctx, {
        existsSync: (p) => p.replace(/\\/g, "/") === script.replace(/\\/g, "/"),
        pathInPath: (n) => n === "pwsh",
      })
    ).toBe(true);
  });

  it("treats Windows PATHEXT when resolving bare commands on PATH", () => {
    const prev = process.env.PATHEXT;
    process.env.PATHEXT = ".EXE;.CMD;.BAT";
    try {
      const profile = "C:\\Users\\v";
      const ctx = winCtx(profile, path.win32.join(profile, ".cursor"));
      const cmd = "mytool hook";
      expect(
        hookCommandSatisfiableWithContext(cmd, ctx, {
          existsSync: (p) => p.endsWith("mytool.EXE"),
          pathInPath: (n) => n === "mytool",
        })
      ).toBe(true);
    } finally {
      if (prev === undefined) {
        delete process.env.PATHEXT;
      } else {
        process.env.PATHEXT = prev;
      }
    }
  });

  it("keeps hook when node exists and script path exists (PATHEXT unrelated)", () => {
    const profile = "C:\\Users\\v";
    const dot = path.win32.join(profile, ".cursor");
    const script = path.win32.join(dot, "hooks", "ok.js");
    const ctx = winCtx(profile, dot);
    const cmd = `"C:\\Program Files\\nodejs\\node.exe" "${script}"`;
    expect(
      hookCommandSatisfiableWithContext(cmd, ctx, {
        existsSync: (p) => {
          const n = p.replace(/\\/g, "/");
          return n.endsWith("node.exe") || n.endsWith("ok.js");
        },
        pathInPath: () => false,
      })
    ).toBe(true);
  });

  it("accepts node -r preload and main script when both exist", () => {
    const profile = "C:\\Users\\v";
    const dot = path.win32.join(profile, ".cursor");
    const preload = path.win32.join(dot, "preload.js");
    const main = path.win32.join(dot, "main.js");
    const ctx = winCtx(profile, dot);
    const cmd = `node -r ./preload.js ${main}`;
    const deps = hookFilesystemDependencies(cmd, ctx);
    expect(deps.length).toBe(2);
    expect(
      hookCommandSatisfiableWithContext(cmd, ctx, {
        existsSync: (p) => {
          const n = p.replace(/\\/g, "/");
          return n.endsWith("preload.js") || n.endsWith("main.js");
        },
        pathInPath: (n) => n === "node",
      })
    ).toBe(true);
  });

  it("accepts powershell -File with backslash-relative path under .cursor", () => {
    const profile = "C:\\Users\\v";
    const dot = path.win32.join(profile, ".cursor");
    const script = path.win32.join(dot, "hooks", "foo.ps1");
    const ctx = winCtx(profile, dot);
    const cmd = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ".\\hooks\\foo.ps1"`;
    expect(
      hookCommandSatisfiableWithContext(cmd, ctx, {
        existsSync: (p) => p.replace(/\\/g, "/") === script.replace(/\\/g, "/"),
        pathInPath: (n) => n === "powershell",
      })
    ).toBe(true);
  });

  it("skips when pwsh exists but -File target is missing", () => {
    const profile = "C:\\Users\\v";
    const ctx = winCtx(profile, path.win32.join(profile, ".cursor"));
    expect(
      hookCommandSatisfiableWithContext("pwsh -File ./hooks/missing.ps1", ctx, {
        existsSync: () => false,
        pathInPath: (n) => n === "pwsh",
      })
    ).toBe(false);
  });

  it("skips bare CLI missing from PATH", () => {
    const profile = "C:\\Users\\v";
    const ctx = winCtx(profile, path.win32.join(profile, ".cursor"));
    expect(
      hookCommandSatisfiableWithContext("rtk hook cursor", ctx, {
        existsSync: () => false,
        pathInPath: () => false,
      })
    ).toBe(false);
    expect(
      hookCommandSatisfiableWithContext("rtk hook cursor", ctx, {
        existsSync: () => false,
        pathInPath: (n) => n === "rtk",
      })
    ).toBe(true);
  });
});