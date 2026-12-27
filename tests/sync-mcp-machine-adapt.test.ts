import { Buffer } from "node:buffer";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  canonicalizeMachinePaths,
  isMcpConfigSyncKey,
  localizeMachinePaths,
  machineAdaptPullSkipSuffix,
} from "../src/sync-machine-adapt.js";
import { isRemoteMcpServer, mcpStdioSatisfiable } from "../src/sync-mcp-server.js";
import { buildMachinePathContext } from "../src/machine-path-context.js";
import { transformForSyncRepository, transformForLocalMachine } from "../src/sync-transform.js";
import { fsPathsEqual } from "./fs-path-expect.js";

const missingExe = path.join(os.tmpdir(), "mcp-missing-server.exe");
const okScript = path.join(os.tmpdir(), "mcp-user", ".cursor", "srv.js");

const probe = {
  existsSync: (p: string) => fsPathsEqual(p, okScript),
  pathInPath: (name: string) => {
    const n = name.toLowerCase();
    return n === "node" || n === "npx" || n === "uvx";
  },
};

const adapt = (value: string, direction: "toRemote" | "toLocal") => value;

describe("isMcpConfigSyncKey", () => {
  it("covers Grok Build, Devin, and Antigravity MCP sync keys", () => {
    expect(isMcpConfigSyncKey("dot-grokbuild/mcp.json")).toBe(true);
    expect(isMcpConfigSyncKey("devin-agent/mcp_config.json")).toBe(true);
    expect(isMcpConfigSyncKey("dot-gemini/mcp_config.json")).toBe(true);
    expect(isMcpConfigSyncKey("dot-grokbuild/skills/foo/mcp.json")).toBe(false);
  });
});

describe("MCP pull filtering", () => {
  it("preserves HTTP/url servers and skips missing stdio launches", async () => {
    const mcp = JSON.stringify(
      {
        mcpServers: {
          remote: { url: "https://example.com/mcp" },
          npxPlaywright: {
            command: "npx",
            args: ["-y", "@playwright/mcp@latest"],
          },
          missing: {
            command: missingExe,
            args: ["--data-dir", path.join(os.tmpdir(), "no-such-data")],
          },
          nodeScript: {
            command: "node",
            args: [okScript],
          },
        },
      },
      null,
      2
    );
    const syncKey = "dot-grokbuild/mcp.json";
    await fs.mkdir(path.dirname(okScript), { recursive: true });
    await fs.writeFile(okScript, "// srv\n");
    const ctx = buildMachinePathContext(process.platform);
    const { buf, diagnostics } = localizeMachinePaths(Buffer.from(mcp, "utf8"), syncKey, undefined, {
      probe,
    });
    const parsed = JSON.parse(buf.toString("utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(parsed.mcpServers.remote).toBeDefined();
    expect(parsed.mcpServers.npxPlaywright).toBeDefined();
    expect(parsed.mcpServers.nodeScript).toBeDefined();
    expect(parsed.mcpServers.missing).toBeUndefined();
    expect(diagnostics.skippedMcpServers.length).toBe(1);
    expect(isRemoteMcpServer({ url: "http://x" })).toBe(true);
    expect(isRemoteMcpServer({ command: "node", args: [] })).toBe(false);
  });
});

describe("MCP push merge", () => {
  it("preserves remote stdio servers skipped locally and honors intentional deletion", () => {
    const syncKey = "dot-grokbuild/mcp.json";
    const cloneMcp = JSON.stringify(
      {
        mcpServers: {
          otherPc: {
            command: missingExe,
            args: [],
          },
          httpSvc: { serverUrl: "https://svc/mcp" },
        },
      },
      null,
      2
    );
    const localMcp = JSON.stringify(
      {
        mcpServers: {
          localOnly: { command: "node", args: ["-v"] },
        },
      },
      null,
      2
    );
    const merged = canonicalizeMachinePaths(Buffer.from(localMcp, "utf8"), syncKey, undefined, {
      cloneBuf: Buffer.from(cloneMcp, "utf8"),
      probe,
    });
    const parsed = JSON.parse(merged.toString("utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(parsed.mcpServers.localOnly).toBeDefined();
    expect(parsed.mcpServers.otherPc).toBeDefined();
    expect(parsed.mcpServers.httpSvc).toBeUndefined();
  });

  it("does not false-dirty after pull with skipped MCP servers", () => {
    const syncKey = "devin-agent/mcp_config.json";
    const remote = transformForSyncRepository(
      Buffer.from(
        JSON.stringify({
          mcpServers: {
            gone: { command: missingExe, args: [] },
            keep: { command: "npx", args: ["-y", "pkg"] },
          },
        }),
        "utf8"
      ),
      syncKey
    );
    const { buf: pulled } = transformForLocalMachine(remote, syncKey, undefined, { probe });
    const localForPush = Buffer.from(pulled.toString("utf8"));
    const pushed = canonicalizeMachinePaths(localForPush, syncKey, undefined, {
      cloneBuf: remote,
      probe,
    });
    const hashedLocal = transformForSyncRepository(localForPush, syncKey, {
      cloneBuf: remote,
    });
    const hashedRemote = transformForSyncRepository(pushed, syncKey);
    expect(hashedLocal.equals(hashedRemote)).toBe(true);
  });
});

describe("machineAdaptPullSkipSuffix", () => {
  it("is empty when nothing skipped and summarizes hooks and MCP", () => {
    expect(
      machineAdaptPullSkipSuffix({ skippedHooks: [], skippedMcpServers: [], adaptedPaths: 0 })
    ).toBe("");
    expect(
      machineAdaptPullSkipSuffix({
        skippedHooks: ["a"],
        skippedMcpServers: ["b", "c"],
        adaptedPaths: 0,
      })
    ).toContain("1 unavailable hook");
    expect(
      machineAdaptPullSkipSuffix({
        skippedHooks: ["a"],
        skippedMcpServers: ["b", "c"],
        adaptedPaths: 0,
      })
    ).toContain("2 unavailable MCP servers");
    expect(
      machineAdaptPullSkipSuffix({
        skippedHooks: ["a"],
        skippedMcpServers: ["b", "c"],
        adaptedPaths: 0,
      })
    ).toContain("see Output");
  });
});

describe("mcpStdioSatisfiable", () => {
  it("treats npx package names as satisfiable when npx is on PATH", () => {
    const ctx = buildMachinePathContext(process.platform);
    expect(
      mcpStdioSatisfiable(
        { command: "npx", args: ["-y", "@scope/pkg@1.0.0"] },
        ctx,
        probe,
        adapt
      )
    ).toBe(true);
  });
});