import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import * as vscode from "vscode";
import {
  handoffMissingToolsToIdeAgent,
  resolveToolInstallerCommand,
  runOptionalToolInstaller,
} from "../src/missing-tools-recovery.js";
import {
  __setExecuteCommandImpl,
  __setRegisteredCommands,
  __setShowWarningMessageResult,
} from "./__mocks__/vscode.js";
import type { MissingToolsReport } from "../src/missing-tools-types.js";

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
      canonicalCommand: "missing-tool",
      localizedCommand: "missing-tool",
      missingTarget: "missing-tool",
      reason: "CLI not in PATH",
    },
  ],
};

describe("missing-tools handoff stress", () => {
  it("resolveToolInstallerCommand ignores malformed ideSync.toolInstallers entries", () => {
    const bad = {
      nullKey: null,
      badKey: "not-an-object",
      empty: { windows: "", linux: "  " },
      good: {
        windows: "echo ok-win",
        linux: "echo ok-linux",
        darwin: "echo ok-mac",
        label: "Install good",
      },
    } as unknown as Record<string, unknown>;
    const plat =
      process.platform === "win32"
        ? "echo ok-win"
        : process.platform === "darwin"
          ? "echo ok-mac"
          : "echo ok-linux";
    expect(resolveToolInstallerCommand("missing-tool", bad as never)).toBeUndefined();
    expect(resolveToolInstallerCommand("good", bad as never)?.command).toBe(plat);
    expect(resolveToolInstallerCommand("GOOD.EXE", bad as never)?.command).toBe(plat);
  });

  it("handoff survives sync throws and async rejections from executeCommand", async () => {
    __setRegisteredCommands(["composer.startComposerPrompt", "workbench.action.chat.open"]);
    __setExecuteCommandImpl(async (command: string, ...args: unknown[]) => {
      if (args.length > 0) {
        throw new Error("rejected prompt inject");
      }
      if (command === "composer.startComposerPrompt") {
        return Promise.reject(new Error("async panel failure"));
      }
      return undefined;
    });
    const context = {
      globalStorageUri: { fsPath: "/tmp/storage", path: "/tmp/storage" },
    } as vscode.ExtensionContext;
    await expect(
      handoffMissingToolsToIdeAgent(context, sampleReport)
    ).resolves.toBeUndefined();
  });

  it("runOptionalToolInstaller never throws on malformed installers", async () => {
    __setShowWarningMessageResult(undefined);
    await expect(
      runOptionalToolInstaller("x", { x: null } as never)
    ).resolves.toBeUndefined();
  });
});