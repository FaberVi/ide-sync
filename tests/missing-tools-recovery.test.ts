import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  buildAgentRepairPrompt,
  handoffMissingToolsToIdeAgent,
  resolveToolInstallerCommand,
} from "../src/missing-tools-recovery.js";
import {
  createPendingPullProbe,
  localizeMachinePaths,
  normalizeAbsPathForProbeMatch,
} from "../src/sync-machine-adapt.js";
import type { MissingToolsReport } from "../src/missing-tools-types.js";
import * as vscode from "vscode";
import { __setRegisteredCommands } from "./__mocks__/vscode.js";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fsPathsEqual } from "./fs-path-expect.js";

const sampleReport: MissingToolsReport = {
  updatedAt: "2026-01-01T00:00:00.000Z",
  hostKind: "cursor",
  platform: "linux",
  arch: "x64",
  userHome: "/home/test",
  ideName: "Grok Build",
  items: [
    {
      kind: "hook",
      syncKey: "dot-grokbuild/hooks.json",
      entryId: "stop[0]",
      canonicalCommand: "my-custom-tool.exe run",
      localizedCommand: "my-custom-tool.exe run",
      missingTarget: "my-custom-tool.exe",
      reason: "CLI not in PATH",
    },
    {
      kind: "mcp",
      syncKey: "dot-grokbuild/mcp.json",
      entryId: "foo-cli",
      canonicalCommand: "foo-cli serve",
      localizedCommand: "foo-cli serve",
      missingTarget: "foo-cli",
      reason: "CLI not in PATH",
    },
  ],
};

describe("missing-tools recovery", () => {
  it("buildAgentRepairPrompt includes OS, IDE, items, and re-sync step", () => {
    const prompt = buildAgentRepairPrompt(sampleReport);
    expect(prompt).toContain("Grok Build");
    expect(prompt).toContain("`linux`");
    expect(prompt).toContain("stop[0]");
    expect(prompt).toContain("foo-cli");
    expect(prompt).toContain("my-custom-tool.exe");
    expect(prompt).toContain("IDE Sync: Pull");
  });

  it("resolveToolInstallerCommand picks platform-specific recipe", () => {
    const installers = {
      uv: {
        windows: "win-install",
        darwin: "mac-install",
        linux: "linux-install",
        label: "Install uv",
      },
    };
    const plat = process.platform === "win32" ? "win-install" : process.platform === "darwin" ? "mac-install" : "linux-install";
    expect(resolveToolInstallerCommand("uv", installers)?.command).toBe(plat);
  });

  it("handoffMissingToolsToIdeAgent treats zero-arg agent open as panel-only, not prompt injection", async () => {
    const executed: Array<{ command: string; args: unknown[] }> = [];
    const { __setExecuteCommandImpl } = await import("./__mocks__/vscode.js");
    __setRegisteredCommands(["workbench.action.chat.open"]);
    __setExecuteCommandImpl(async (command: string, ...args: unknown[]) => {
      if (args.length > 0) {
        throw new Error("host does not accept programmatic prompt");
      }
      executed.push({ command, args });
    });
    const context = {
      globalStorageUri: { fsPath: "/tmp/storage", path: "/tmp/storage" },
    } as vscode.ExtensionContext;
    await handoffMissingToolsToIdeAgent(context, sampleReport);
    expect(executed).toEqual([
      { command: "workbench.action.chat.open", args: [] },
    ]);
  });

  it("handoffMissingToolsToIdeAgent never throws when agent commands are absent", async () => {
    const context = {
      globalStorageUri: { fsPath: "/tmp/storage", path: "/tmp/storage" },
    } as vscode.ExtensionContext;

    await expect(
      handoffMissingToolsToIdeAgent(context, sampleReport)
    ).resolves.toBeUndefined();
  });
});

describe("pending pull probe", () => {
  it("still reports a missing interpreter when the script is pending in the same pull", async () => {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), "pending-pwsh-"));
    const scriptAbs = path.join(profile, ".cursor", "hooks", "closure-guard.ps1");
    await fs.mkdir(path.dirname(scriptAbs), { recursive: true });
    const hooks = JSON.stringify(
      {
        version: 1,
        hooks: { stop: [{ command: "pwsh -File ./hooks/closure-guard.ps1" }] },
      },
      null,
      2
    );
    const roots = {
      cursorUser: path.join(profile, "AppData", "Roaming", "Cursor", "User"),
      dotCursor: path.join(profile, ".cursor"),
    };
    if (process.platform === "win32") {
      process.env.USERPROFILE = profile;
      process.env.APPDATA = path.join(profile, "AppData", "Roaming");
    } else {
      process.env.HOME = profile;
    }
    const pending = new Set([scriptAbs]);
    const probe = createPendingPullProbe(pending, {
      existsSync: (p) => fsPathsEqual(p, scriptAbs),
      pathInPath: () => false,
    });
    const { diagnostics } = localizeMachinePaths(
      Buffer.from(hooks, "utf8"),
      "dot-grokbuild/hooks.json",
      roots,
      { probe, platform: process.platform }
    );
    expect(diagnostics.skippedHooks.length).toBe(1);
    expect(diagnostics.missingTools[0]?.missingTarget.toLowerCase()).toContain("pwsh");
  });

  it("matches pending paths across slash and case variants on folding filesystems", () => {
    if (process.platform !== "win32") {
      const p = "/tmp/foo/bar/script.ps1";
      expect(normalizeAbsPathForProbeMatch(p, "linux")).toBe(
        normalizeAbsPathForProbeMatch(p, "linux")
      );
      return;
    }
    const a = "C:\\Users\\Tester\\.cursor\\hooks\\X.ps1";
    const b = "c:/users/tester/.cursor/hooks/x.ps1";
    expect(normalizeAbsPathForProbeMatch(a, "win32")).toBe(
      normalizeAbsPathForProbeMatch(b, "win32")
    );
  });

  it("treats synced script paths as present during the same pull", async () => {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), "pending-pull-"));
    const scriptRel = path.join(".cursor", "hooks", "closure-guard.ps1");
    const scriptAbs = path.join(profile, scriptRel);
    await fs.mkdir(path.dirname(scriptAbs), { recursive: true });

    const hooks = JSON.stringify(
      {
        version: 1,
        hooks: {
          stop: [{ command: "pwsh -File ./hooks/closure-guard.ps1" }],
        },
      },
      null,
      2
    );
    const roots = {
      cursorUser: path.join(profile, "AppData", "Roaming", "Cursor", "User"),
      dotCursor: path.join(profile, ".cursor"),
    };
    process.env.HOME = profile;
    delete process.env.USERPROFILE;

    const pending = new Set([scriptAbs]);
    const probe = createPendingPullProbe(pending, {
      existsSync: (p) => fsPathsEqual(p, scriptAbs),
      pathInPath: (name) => name.toLowerCase() === "pwsh",
    });

    const { buf, diagnostics } = localizeMachinePaths(
      Buffer.from(hooks, "utf8"),
      "dot-grokbuild/hooks.json",
      roots,
      { probe, platform: process.platform }
    );
    const parsed = JSON.parse(buf.toString("utf8")) as {
      hooks: { stop: Array<{ command: string }> };
    };
    expect(parsed.hooks.stop).toHaveLength(1);
    expect(diagnostics.skippedHooks).toHaveLength(0);
    expect(diagnostics.missingTools).toHaveLength(0);
  });

  it("records structured missingTools for unknown CLI hooks", async () => {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), "missing-tool-"));
    if (process.platform === "win32") {
      process.env.USERPROFILE = profile;
      process.env.APPDATA = path.join(profile, "AppData", "Roaming");
      process.env.LOCALAPPDATA = path.join(profile, "AppData", "Local");
      delete process.env.HOME;
    } else {
      process.env.HOME = profile;
    }
    const hooks = JSON.stringify(
      {
        version: 1,
        hooks: {
          stop: [{ command: "totally-unknown-cli-xyz-123 sync" }],
        },
      },
      null,
      2
    );
    const probe = {
      existsSync: () => false,
      pathInPath: () => false,
    };
    const { diagnostics } = localizeMachinePaths(
      Buffer.from(hooks, "utf8"),
      "dot-grokbuild/hooks.json",
      undefined,
      { probe, platform: process.platform }
    );
    expect(diagnostics.missingTools).toHaveLength(1);
    expect(diagnostics.missingTools[0]!.kind).toBe("hook");
    expect(diagnostics.missingTools[0]!.missingTarget).toContain("totally-unknown-cli-xyz-123");
    expect(diagnostics.missingTools[0]!.reason).toBe("CLI not in PATH");
  });

  it("restores a previously skipped hook when satisfiability succeeds on re-pull", async () => {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), "re-pull-hook-"));
    if (process.platform === "win32") {
      process.env.USERPROFILE = profile;
      process.env.APPDATA = path.join(profile, "AppData", "Roaming");
      process.env.LOCALAPPDATA = path.join(profile, "AppData", "Local");
      delete process.env.HOME;
    } else {
      process.env.HOME = profile;
    }
    const hooks = JSON.stringify(
      {
        version: 1,
        hooks: { stop: [{ command: "node ./hooks/ok.js" }] },
      },
      null,
      2
    );
    const missingProbe = {
      existsSync: () => false,
      pathInPath: (name: string) => name.toLowerCase() === "node",
    };
    const first = localizeMachinePaths(
      Buffer.from(hooks, "utf8"),
      "dot-grokbuild/hooks.json",
      undefined,
      { probe: missingProbe, platform: process.platform }
    );
    expect(first.diagnostics.skippedHooks).toHaveLength(1);

    const okProbe = {
      existsSync: () => true,
      pathInPath: () => true,
    };
    const second = localizeMachinePaths(
      Buffer.from(hooks, "utf8"),
      "dot-grokbuild/hooks.json",
      undefined,
      { probe: okProbe, platform: process.platform }
    );
    expect(second.diagnostics.skippedHooks).toHaveLength(0);
    const parsed = JSON.parse(second.buf.toString("utf8")) as {
      hooks: { stop: unknown[] };
    };
    expect(parsed.hooks.stop).toHaveLength(1);
  });
});