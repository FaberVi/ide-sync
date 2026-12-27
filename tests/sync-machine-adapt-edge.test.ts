import { Buffer } from "node:buffer";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  buildMachinePathContext,
  MACHINE_PATH_PLACEHOLDERS,
} from "../src/machine-path-context.js";
import {
  adaptPathStringForTests,
  canonicalizeMachinePaths,
  localizeMachinePaths,
} from "../src/sync-machine-adapt.js";
import { transformForLocalMachine, transformForSyncRepository } from "../src/sync-transform.js";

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

describe("sync-machine-adapt edge cases", () => {
  it("does not corrupt Utente2 when adapting Utente profile boundaries", () => {
    const { profile, roots } = winEnv("C:\\Users\\Utente");
    const ctx = buildMachinePathContext("win32", roots);
    const foreign = "C:\\Users\\Utente2\\AppData\\Local\\tool";
    const remote = adaptPathStringForTests(foreign, ctx, "toRemote");
    expect(remote).toBe(
      `${MACHINE_PATH_PLACEHOLDERS.userProfile}\\AppData\\Local\\tool`
    );
    expect(remote).not.toContain("Utente2");
  });

  it("adapts profile paths for usernames with spaces, dots, and Unicode on Windows", () => {
    const profile = "C:\\Users\\Mario Rossi";
    const { roots } = winEnv(profile);
    const ctx = buildMachinePathContext("win32", roots);
    const dotted = winEnv("C:\\Users\\v.fabiano");
    const dottedCtx = buildMachinePathContext("win32", dotted.roots);
    const samples = [
      "C:\\Users\\Mario Rossi\\.cursor\\hooks\\x.js",
      "C:/Users/v.fabiano/AppData/Local/tool",
    ];
    const remotes = [
      adaptPathStringForTests(samples[0]!, ctx, "toRemote"),
      adaptPathStringForTests(samples[1]!, dottedCtx, "toRemote"),
    ];
    for (const remote of remotes) {
      expect(
        remote.includes(MACHINE_PATH_PLACEHOLDERS.userProfile) ||
          remote.includes(MACHINE_PATH_PLACEHOLDERS.cursor) ||
          remote.includes(MACHINE_PATH_PLACEHOLDERS.localAppData)
      ).toBe(true);
      expect(remote).not.toMatch(/Mario Rossi|v\.fabiano/i);
    }
  });

  it("maps foreign Windows profile to Linux home on pull", () => {
    const win = winEnv("C:\\Users\\Utente");
    const winCtx = buildMachinePathContext("win32", win.roots);
    const remote = adaptPathStringForTests(
      "C:\\Users\\Utente\\.cursor\\skills\\note.md",
      winCtx,
      "toRemote"
    );
    const linuxHome = "/home/dev";
    process.env.HOME = linuxHome;
    process.env.USERPROFILE = linuxHome;
    const linuxRoots = {
      cursorUser: path.posix.join(linuxHome, ".config", "Cursor", "User"),
      dotCursor: path.posix.join(linuxHome, ".cursor"),
    };
    const linuxCtx = buildMachinePathContext("linux", linuxRoots);
    const local = adaptPathStringForTests(remote, linuxCtx, "toLocal");
    expect(local).toBe(path.posix.join(linuxHome, ".cursor", "skills", "note.md"));
    expect(local).not.toContain("Utente");
  });

  it("does not mutate unrelated markdown or skill content", () => {
    const skillMd = Buffer.from(
      [
        "# Skill",
        "",
        "Regex: `C:\\\\Users\\\\X\\\\.*` is not a path on this machine.",
        "URL: https://example.com/Users/Utente/guide",
        "Token: Bearer not-a-path-token-abcdefghijklmnopqrstuvwxyz",
      ].join("\n"),
      "utf8"
    );
    const { buf } = localizeMachinePaths(skillMd, "dot-grokbuild/skills/demo/SKILL.md");
    const text = buf.toString("utf8");
    expect(text).toContain("https://example.com/Users/Utente/guide");
    expect(text).toContain("Bearer not-a-path-token");
    expect(text).toContain("Regex:");
  });

  it("localizes legacy remote hooks with literal Utente paths", () => {
    const legacy = JSON.stringify(
      {
        version: 1,
        hooks: {
          stop: [{ command: "C:\\\\Users\\\\Utente\\\\.cursor\\\\hooks\\\\old.js" }],
        },
      },
      null,
      2
    );
    const vince = winEnv("C:\\Users\\vince");
    const script = path.win32.join(vince.dot, "hooks", "old.js");
    const { buf } = localizeMachinePaths(
      Buffer.from(legacy, "utf8"),
      "dot-grokbuild/hooks.json",
      vince.roots,
      {
        platform: "win32",
        probe: {
          existsSync: (p) => p.replace(/\\/g, "/") === script.replace(/\\/g, "/"),
          pathInPath: () => false,
        },
      }
    );
    const cmd = (
      JSON.parse(buf.toString("utf8")) as {
        hooks: { stop: Array<{ command: string }> };
      }
    ).hooks.stop[0]!.command;
    expect(cmd.toLowerCase()).toContain("vince");
    expect(cmd).not.toContain("Utente");
  });

  it("handles mixed slashes, drive letter case, and username case on Windows paths", () => {
    const { profile, roots } = winEnv("C:\\Users\\Utente");
    const ctx = buildMachinePathContext("win32", roots);
    const sample = "c:/Users/UTENTE/.cursor/hooks/run.js";
    const remote = adaptPathStringForTests(sample, ctx, "toRemote");
    expect(remote).toContain(MACHINE_PATH_PLACEHOLDERS.cursor);
    expect(remote.toLowerCase()).not.toContain("utente");
  });

  it("does not rewrite MCP URLs or Bearer tokens", () => {
    const mcp = JSON.stringify(
      {
        mcpServers: {
          remote: {
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig" },
          },
        },
      },
      null,
      2
    );
    const { buf } = localizeMachinePaths(
      Buffer.from(mcp, "utf8"),
      "dot-grokbuild/mcp.json"
    );
    const text = buf.toString("utf8");
    expect(text).toContain("https://example.com/mcp");
    expect(text).toContain("Bearer eyJ");
  });

  it("adapts MCP command/env paths without breaking structure", () => {
    const profileA = "C:\\Users\\Utente";
    winEnv(profileA);
    const raw = JSON.stringify(
      {
        mcpServers: {
          local: {
            command: "C:\\Users\\Utente\\tools\\srv.exe",
            args: ["--config", "C:\\Users\\Utente\\.cursor\\cfg.json"],
            env: { DATA: "C:\\Users\\Utente\\data" },
          },
        },
      },
      null,
      2
    );
    const remote = transformForSyncRepository(
      Buffer.from(raw, "utf8"),
      "dot-grokbuild/mcp.json",
      { roots: winEnv(profileA).roots }
    );
    const text = remote.toString("utf8");
    expect(text).not.toContain("Utente");
    expect(text).toContain(MACHINE_PATH_PLACEHOLDERS.userProfile);
  });

  it("preserves UTF-8 BOM on localized JSON", () => {
    const bom = "\uFEFF";
    const hooks = bom + JSON.stringify({ version: 1, hooks: {} }, null, 2) + "\n";
    winEnv("C:\\Users\\v");
    const { buf } = localizeMachinePaths(
      Buffer.from(hooks, "utf8"),
      "dot-grokbuild/hooks.json",
      undefined,
      { platform: "win32" }
    );
    expect(buf.toString("utf8").startsWith(bom)).toBe(true);
  });

  it("gracefully handles malformed mcp.json without aborting", () => {
    const bad = '{ "mcpServers": { "x": ';
    expect(() =>
      localizeMachinePaths(Buffer.from(bad, "utf8"), "dot-grokbuild/mcp.json")
    ).not.toThrow();
    const raw = transformForSyncRepository(
      Buffer.from(bad, "utf8"),
      "dot-grokbuild/mcp.json"
    );
    expect(raw.length).toBeGreaterThan(0);
  });

  it("preserves hook order when mixing satisfiable and unsatisfiable commands", () => {
    const hooks = JSON.stringify(
      {
        version: 1,
        hooks: {
          beforeSubmitPrompt: [
            { command: "good-cli" },
            { command: "missing-cli-zzz" },
            { command: "node -e 1" },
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
        probe: {
          existsSync: () => false,
          pathInPath: (n) => n === "good-cli" || n === "node",
        },
      }
    );
    const parsed = JSON.parse(buf.toString("utf8")) as {
      hooks: { beforeSubmitPrompt: Array<{ command: string }> };
    };
    const cmds = parsed.hooks.beforeSubmitPrompt.map((h) => h.command);
    expect(cmds).toEqual(["good-cli", "node -e 1"]);
  });

  it("leaves malformed hooks.json as text-adapted without throwing", () => {
    const bad = '{ "hooks": [ invalid ';
    expect(() =>
      localizeMachinePaths(Buffer.from(bad, "utf8"), "dot-grokbuild/hooks.json")
    ).not.toThrow();
  });

  it("keeps valid hook array schema when every hook in an event is skipped", () => {
    const hooks = JSON.stringify(
      {
        version: 1,
        hooks: { stop: [{ command: "missing-cli-xyz" }] },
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
    const parsed = JSON.parse(buf.toString("utf8").replace(/^\uFEFF/, "")) as {
      hooks: { stop: unknown[] };
    };
    expect(Array.isArray(parsed.hooks.stop)).toBe(true);
    expect(parsed.hooks.stop).toHaveLength(0);
  });

  it("multi-PC hook round-trip keeps ponytail remotely when vince lacks it", () => {
    const syncKey = "dot-grokbuild/hooks.json";
    const utente = winEnv("C:\\Users\\Utente");
    const vince = winEnv("C:\\Users\\vince");
    const ponyPath = path.win32.join(utente.dot, "ponytail", "hooks", "run.js");
    const aiMemory = path.win32.join(
      utente.profile,
      "AppData",
      "Local",
      "Programs",
      "ai-memory",
      "ai-memory.exe"
    );

    const utenteLocal = JSON.stringify(
      {
        version: 1,
        hooks: {
          beforeSubmitPrompt: [
            { command: `"${aiMemory}" --data-dir "${path.win32.join(utente.profile, "AppData", "Local", "ai-memory")}"` },
            { command: `node ${ponyPath}` },
          ],
        },
      },
      null,
      2
    );

    const remoteA = transformForSyncRepository(Buffer.from(utenteLocal, "utf8"), syncKey, {
      roots: utente.roots,
    });
    const remoteText = remoteA.toString("utf8");
    expect(remoteText).not.toContain("Utente");
    expect(remoteText).toContain("${ideSync:");

    const vinceProbe = {
      existsSync: (p: string) => {
        const n = p.replace(/\\/g, "/").toLowerCase();
        return n.includes("ai-memory.exe".toLowerCase());
      },
      pathInPath: (n: string) => n === "node",
    };
    const utenteProbe = {
      existsSync: (p: string) => {
        const n = p.replace(/\\/g, "/").toLowerCase();
        return (
          n.includes("ai-memory.exe") ||
          n.endsWith("/ponytail/hooks/run.js") ||
          n.endsWith("\\ponytail\\hooks\\run.js")
        );
      },
      pathInPath: (n: string) => n === "node",
    };

    const { buf: vincePulled } = transformForLocalMachine(remoteA, syncKey, vince.roots, {
      platform: "win32",
      probe: vinceProbe,
    });
    const vinceLocal = JSON.parse(vincePulled.toString("utf8").replace(/^\uFEFF/, "")) as {
      hooks: { beforeSubmitPrompt: Array<{ command: string }> };
    };
    const cmds = vinceLocal.hooks.beforeSubmitPrompt.map((h) => h.command);
    expect(cmds.some((c) => c.includes("ai-memory"))).toBe(true);
    expect(cmds.some((c) => c.includes("ponytail"))).toBe(false);

    const vinceAdds = JSON.stringify(
      {
        version: 1,
        hooks: {
          beforeSubmitPrompt: [
            ...vinceLocal.hooks.beforeSubmitPrompt,
            { command: "node -v" },
          ],
        },
      },
      null,
      2
    );

    const remoteAfterB = canonicalizeMachinePaths(
      Buffer.from(vinceAdds, "utf8"),
      syncKey,
      vince.roots,
      {
        cloneBuf: remoteA,
        probe: vinceProbe,
        platform: "win32",
      }
    );

    const merged = JSON.parse(remoteAfterB.toString("utf8")) as {
      hooks: { beforeSubmitPrompt: Array<{ command: string }> };
    };
    const mergedCmds = merged.hooks.beforeSubmitPrompt.map((h) => h.command);
    expect(mergedCmds.some((c) => c.includes("ponytail"))).toBe(true);
    expect(mergedCmds.some((c) => c.includes("node -v"))).toBe(true);
    expect(remoteAfterB.toString("utf8")).not.toContain("vince");

    const { buf: utenteAgain } = transformForLocalMachine(remoteAfterB, syncKey, utente.roots, {
      platform: "win32",
      probe: utenteProbe,
    });
    const roundRemote = transformForSyncRepository(utenteAgain, syncKey, {
      roots: utente.roots,
      cloneBuf: remoteAfterB,
      probe: utenteProbe,
      platform: "win32",
    });
    expect(roundRemote.equals(remoteAfterB)).toBe(true);
  });

  it("idempotent double pull yields identical bytes", () => {
    const remote = Buffer.from(
      JSON.stringify(
        {
          mcpServers: {
            x: { command: "${ideSync:cursor}/srv", args: [] },
          },
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
    const first = transformForLocalMachine(remote, "dot-grokbuild/mcp.json");
    const second = transformForLocalMachine(first.buf, "dot-grokbuild/mcp.json");
    expect(second.buf.equals(first.buf)).toBe(true);
  });
});