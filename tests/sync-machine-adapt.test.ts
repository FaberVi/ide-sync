import { Buffer } from "node:buffer";
import * as fs from "node:fs/promises";
import * as os from "node:os";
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
  hookCommandSatisfiable,
  localizeMachinePaths,
} from "../src/sync-machine-adapt.js";
import { transformForSyncRepository, transformForLocalMachine } from "../src/sync-transform.js";
import { fsPathsEqual } from "./fs-path-expect.js";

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

function winCtx(profile: string): ReturnType<typeof buildMachinePathContext> {
  process.env.USERPROFILE = profile;
  process.env.APPDATA = path.win32.join(profile, "AppData", "Roaming");
  process.env.LOCALAPPDATA = path.win32.join(profile, "AppData", "Local");
  const cursor = path.win32.join(profile, ".cursor");
  return buildMachinePathContext("win32", {
    cursorUser: path.win32.join(process.env.APPDATA, "Cursor", "User"),
    dotCursor: cursor,
  });
}

function setIsolatedHome(profile: string): void {
  if (process.platform === "win32") {
    process.env.USERPROFILE = profile;
    process.env.APPDATA = path.join(profile, "AppData", "Roaming");
    process.env.LOCALAPPDATA = path.join(profile, "AppData", "Local");
    delete process.env.HOME;
  } else {
    process.env.HOME = profile;
    delete process.env.USERPROFILE;
  }
}

describe("sync-machine-adapt", () => {
  it("builds win32 placeholder anchors for profile literals", () => {
    const profile = "C:\\Users\\Utente";
    const ctx = winCtx(profile);
    expect(ctx.literalToPlaceholder.length).toBeGreaterThan(0);
  });

  it("adapts Windows profile paths in JSON escaped, backslash, and forward-slash forms", () => {
    const profile = "C:\\Users\\Utente";
    const ctx = winCtx(profile);
    const samples = [
      "C:\\Users\\Utente\\AppData\\Local\\ai-memory",
      "C:/Users/Utente/.cursor/ponytail/hooks/run.js",
      "C:\\\\Users\\\\Utente\\\\AppData\\\\Local\\\\Programs\\\\ai-memory\\\\ai-memory.exe",
    ];
    for (const sample of samples) {
      const remote = adaptPathStringForTests(sample, ctx, "toRemote");
      const hasPlaceholder =
        remote.includes(MACHINE_PATH_PLACEHOLDERS.userProfile) ||
        remote.includes(MACHINE_PATH_PLACEHOLDERS.localAppData) ||
        remote.includes(MACHINE_PATH_PLACEHOLDERS.home) ||
        remote.includes(MACHINE_PATH_PLACEHOLDERS.cursor);
      expect(hasPlaceholder, `sample=${JSON.stringify(sample)} remote=${JSON.stringify(remote)}`).toBe(
        true
      );
      expect(remote).not.toContain("Utente");
    }
  });

  it("localizes portable placeholders onto another Windows user profile", () => {
    const sourceProfile = "C:\\Users\\Utente";
    const targetProfile = "C:\\Users\\vince";
    const sourceCtx = winCtx(sourceProfile);
    const targetCtx = winCtx(targetProfile);

    const remotePath = adaptPathStringForTests(
      path.win32.join(sourceProfile, ".cursor", "hooks", "x.js"),
      sourceCtx,
      "toRemote"
    );
    const localized = adaptPathStringForTests(remotePath, targetCtx, "toLocal");
    expect(localized).toBe(path.win32.join(targetProfile, ".cursor", "hooks", "x.js"));
  });

  it("adapts legacy literal hooks.json from another user when pulling", () => {
    const legacy = JSON.stringify(
      {
        version: 1,
        hooks: {
          beforeSubmitPrompt: [
            {
              command:
                "C:\\\\Users\\\\Utente\\\\AppData\\\\Local\\\\Programs\\\\ai-memory\\\\ai-memory.exe",
            },
          ],
        },
      },
      null,
      2
    );
    const syncKey = "dot-grokbuild/hooks.json";
    const targetProfile = "C:\\Users\\vince";
    process.env.USERPROFILE = targetProfile;
    process.env.APPDATA = path.win32.join(targetProfile, "AppData", "Roaming");
    process.env.LOCALAPPDATA = path.win32.join(targetProfile, "AppData", "Local");
    const { buf } = localizeMachinePaths(Buffer.from(legacy, "utf8"), syncKey, undefined, {
      platform: "win32",
      probe: {
        existsSync: () => true,
        pathInPath: () => true,
      },
    });
    const text = buf.toString("utf8");
    expect(text).toContain("vince");
    expect(text).not.toContain("Utente");
    expect(text).toContain("ai-memory.exe");
  });

  it("keeps satisfiable hooks and skips missing script/binary paths", async () => {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), "hook-user-"));
    const script = path.join(profile, ".cursor", "hooks", "ok.js");
    const missingCmd =
      process.platform === "win32"
        ? "C:\\\\Missing\\\\rtk.exe run"
        : "/missing/rtk.exe run";
    const hooks = JSON.stringify(
      {
        version: 1,
        hooks: {
          stop: [
            { command: "node ./hooks/ok.js" },
            { command: missingCmd },
          ],
        },
      },
      null,
      2
    );
    setIsolatedHome(profile);
    const roots = {
      cursorUser: path.join(profile, "AppData", "Roaming", "Cursor", "User"),
      dotCursor: path.join(profile, ".cursor"),
    };
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.writeFile(script, "// ok\n");
    const probe = {
      existsSync: (p: string) => fsPathsEqual(p, script),
      pathInPath: (name: string) => name.toLowerCase() === "node",
    };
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
    expect(parsed.hooks.stop[0]!.command).toContain("ok.js");
    expect(diagnostics.skippedHooks.length).toBeGreaterThan(0);
  });

  it("round-trips push/pull checksums via portable placeholders", async () => {
    // Windows temp profiles still contain `Users\<account>\...`; profile-prefix
    // canonicalization must not split those before the real USERPROFILE suffix.
    const profileA =
      process.platform === "win32"
        ? path.win32.join("C:", "Users", "ide-sync-user-a")
        : path.join(os.tmpdir(), "user-a");
    const profileB =
      process.platform === "win32"
        ? path.win32.join("C:", "Users", "ide-sync-user-b")
        : path.join(os.tmpdir(), "user-b");
    const serverA = path.join(profileA, "tools", "server.exe");
    const cfgA = path.join(profileA, "tools", "cfg.json");
    const serverB = path.join(profileB, "tools", "server.exe");
    const cfgB = path.join(profileB, "tools", "cfg.json");
    await fs.mkdir(path.dirname(serverA), { recursive: true });
    await fs.mkdir(path.dirname(cfgA), { recursive: true });
    await fs.writeFile(serverA, "");
    await fs.writeFile(cfgA, "{}");
    await fs.mkdir(path.dirname(serverB), { recursive: true });
    await fs.mkdir(path.dirname(cfgB), { recursive: true });
    await fs.writeFile(serverB, "");
    await fs.writeFile(cfgB, "{}");
    const syncKey = "dot-grokbuild/mcp.json";
    const localMcp = JSON.stringify(
      {
        mcpServers: {
          demo: {
            command: serverA,
            args: [cfgA],
          },
        },
      },
      null,
      2
    );
    setIsolatedHome(profileA);
    const remote = transformForSyncRepository(Buffer.from(localMcp, "utf8"), syncKey, {
      platform: process.platform,
    });
    const remoteText = remote.toString("utf8");
    expect(
      remoteText.includes(MACHINE_PATH_PLACEHOLDERS.home) ||
        remoteText.includes(MACHINE_PATH_PLACEHOLDERS.userProfile) ||
        remoteText.includes(MACHINE_PATH_PLACEHOLDERS.cursor)
    ).toBe(true);

    setIsolatedHome(profileB);
    const probe = {
      existsSync: (p: string) => fsPathsEqual(p, serverB) || fsPathsEqual(p, cfgB),
      pathInPath: () => true,
    };
    const platform = process.platform;
    const { buf: pulled } = transformForLocalMachine(remote, syncKey, undefined, {
      probe,
      platform,
    });
    const pulledHash = transformForSyncRepository(
      Buffer.from(
        JSON.stringify(JSON.parse(pulled.toString("utf8")), null, 2) + "\n",
        "utf8"
      ),
      syncKey,
      { platform }
    );
    const localForPush = Buffer.from(pulled.toString("utf8"));
    const pushed = canonicalizeMachinePaths(localForPush, syncKey, undefined, {
      cloneBuf: remote,
      probe,
      platform,
    });
    const hashedLocal = transformForSyncRepository(localForPush, syncKey, {
      cloneBuf: remote,
      probe,
      platform,
    });
    const hashedRemote = transformForSyncRepository(pushed, syncKey, { platform });
    expect(hashedLocal.equals(hashedRemote)).toBe(true);
    const localB = pulled.toString("utf8");
    const profileMarker =
      process.platform === "win32" ? "ide-sync-user-b" : "user-b";
    const otherMarker =
      process.platform === "win32" ? "ide-sync-user-a" : "user-a";
    expect(localB.toLowerCase()).toContain(profileMarker);
    expect(localB.toLowerCase()).not.toContain(otherMarker);
  });

  it("merges remote-only unsatisfiable hooks on push instead of dropping them", () => {
    const syncKey = "dot-grokbuild/hooks.json";
    const cloneHooks = JSON.stringify(
      {
        version: 1,
        hooks: {
          beforeSubmitPrompt: [
            {
              command:
                "${ideSync:userProfile}\\\\AppData\\\\Local\\\\Programs\\\\ai-memory\\\\ai-memory.exe",
            },
          ],
        },
      },
      null,
      2
    );
    const localHooks = JSON.stringify(
      {
        version: 1,
        hooks: {
          beforeSubmitPrompt: [{ command: "node -v" }],
        },
      },
      null,
      2
    );
    process.env.USERPROFILE = path.join(os.tmpdir(), "ge76");
    const probe = {
      existsSync: () => false,
      pathInPath: (name: string) => name === "node",
    };
    const merged = canonicalizeMachinePaths(Buffer.from(localHooks, "utf8"), syncKey, undefined, {
      cloneBuf: Buffer.from(cloneHooks, "utf8"),
      probe,
    });
    const parsed = JSON.parse(merged.toString("utf8")) as {
      hooks: { beforeSubmitPrompt: Array<{ command: string }> };
    };
    expect(parsed.hooks.beforeSubmitPrompt).toHaveLength(2);
    const commands = parsed.hooks.beforeSubmitPrompt.map((h) => h.command);
    expect(commands.some((c) => c.includes("ai-memory"))).toBe(true);
    expect(commands.some((c) => c.includes("node"))).toBe(true);
  });

  it("does not mutate unrelated markdown examples without absolute paths", () => {
    const md = "# Skill\n\nUse `C:\\not-a-real-user-profile` only as docs.\n";
    const { buf } = localizeMachinePaths(Buffer.from(md, "utf8"), "dot-grokbuild/skills/demo/SKILL.md");
    expect(buf.toString("utf8")).toBe(md);
  });

  it("hookCommandSatisfiable respects PATH for bare CLI names", () => {
    const ctx = buildMachinePathContext(process.platform);
    expect(
      hookCommandSatisfiable("definitely-not-a-real-cli-xyz", ctx, {
        existsSync: () => false,
        pathInPath: () => false,
      })
    ).toBe(false);
    expect(
      hookCommandSatisfiable("node -v", ctx, {
        existsSync: () => false,
        pathInPath: (n) => n === "node",
      })
    ).toBe(true);
  });
});