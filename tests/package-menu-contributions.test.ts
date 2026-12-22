import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function readPackageJson(): Record<string, any> {
  return JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
}

describe("package menu contributions", () => {
  it("does not contribute chat export commands or editor title menus", () => {
    const pkg = readPackageJson();
    const commands = (pkg.contributes.commands as Array<{ command: string }>).map(
      (entry) => entry.command
    );
    expect(commands).not.toContain("cursorSync.exportCurrentChatBundle");
    expect(commands).not.toContain("cursorSync.setChatEncryptionPassword");
    expect(pkg.contributes.menus["editor/title"]).toBeUndefined();
    expect(pkg.contributes.menus["editor/title/context"]).toBeUndefined();
    expect(pkg.contributes.menus.commandPalette).not.toContainEqual({
      command: "cursorSync.exportCurrentChatBundle",
      when: "false",
    });
  });

  it("does not contribute Gist, Mirror, or conflict commands", () => {
    const pkg = readPackageJson();
    const commands = (pkg.contributes.commands as Array<{ command: string }>).map(
      (c) => c.command
    );
    expect(commands).not.toContain("cursorSync.exportCurrentChatBundleToGist");
    expect(commands).not.toContain("cursorSync.pullMirror");
    expect(commands).not.toContain("cursorSync.resolveConflicts");
    expect(commands).not.toContain("cursorSync.exportChatToGist");
    expect(commands).not.toContain("cursorSync.importChatFromGist");
  });

  it("does not declare chat encryption settings", () => {
    const pkg = readPackageJson();
    expect(pkg.contributes.configuration.properties["cursorSync.chats.encrypt"]).toBeUndefined();
    expect(pkg.contributes.configuration.properties["ideSync.chats.encrypt"]).toBeUndefined();
    expect(pkg.contributes.configuration.properties["cursorSync.chatGist.encrypt"]).toBeUndefined();
    expect(pkg.contributes.configuration.properties["cursorSync.destination.type"]).toBeUndefined();
    expect(pkg.contributes.configuration.properties["cursorSync.safeMode"]).toBeUndefined();
    expect(pkg.contributes.configuration.properties["cursorSync.transcripts.enabled"]).toBeUndefined();
    expect(pkg.contributes.configuration.properties["cursorSync.transcripts.maxFileSizeKB"]).toBeUndefined();
    expect(
      pkg.contributes.configuration.properties["cursorSync.transcripts.importFallbackToCurrentWorkspace"]
    ).toBeUndefined();
  });

  it("declares Pull, Reset to Remote, and Open Sync Clone commands", () => {
    const pkg = readPackageJson();
    const commands = pkg.contributes.commands as Array<{ command: string; title: string }>;
    expect(commands.find((c) => c.command === "cursorSync.pull")?.title).toBe(
      "IDE Sync: Pull Now"
    );
    expect(commands.find((c) => c.command === "cursorSync.resetToRemote")).toEqual({
      command: "cursorSync.resetToRemote",
      title: "IDE Sync: Reset to Remote",
      icon: "$(discard)",
      enablement: "cursorSync.configured",
    });
    expect(commands.find((c) => c.command === "cursorSync.openSyncClone")).toEqual({
      command: "cursorSync.openSyncClone",
      title: "IDE Sync: Open Sync Clone",
      icon: "$(repo)",
      enablement: "cursorSync.configured",
    });
  });

  it("declares cancel sync command", () => {
    const pkg = readPackageJson();
    const command = pkg.contributes.commands.find(
      (entry: { command: string }) => entry.command === "cursorSync.cancelSync"
    );
    expect(command).toEqual({
      command: "cursorSync.cancelSync",
      title: "IDE Sync: Stop Sync",
    });
  });

  it("defaults MCP sync on and does not expose chat or path-list settings", () => {
    const pkg = readPackageJson();
    const props = pkg.contributes.configuration.properties;
    expect(props["cursorSync.chats.syncEnabled"]).toBeUndefined();
    expect(props["ideSync.enabledPaths"]).toBeUndefined();
    expect(props["ideSync.devin.enabledPaths"]).toBeUndefined();
    expect(props["cursorSync.mcp.syncEnabled"].default).toBe(true);
    expect(props["ideSync.mcp.syncEnabled"].default).toBe(true);
    expect(props["cursorSync.syncExtensions.autoInstall"].default).toBe(true);
    expect(props["cursorSync.excludeJsonKeys"].default).toEqual([
      "python.defaultInterpreterPath",
    ]);
  });

  it("puts only refresh in the sidebar view title (no overflow menu)", () => {
    const pkg = readPackageJson();
    const viewTitle = pkg.contributes.menus["view/title"] as Array<{ command: string }>;
    expect(viewTitle).toEqual([
      {
        command: "cursorSync.refreshSyncStatus",
        when: "view == cursorSync.sidebar && cursorSync.configured && cursorSync.firstSyncComplete",
        group: "navigation",
      },
    ]);
  });

  it("localizes refresh sync status command title for Italian UI", () => {
    const nlsIt = JSON.parse(
      readFileSync(path.join(root, "package.nls.it.json"), "utf8")
    ) as Record<string, string>;
    expect(nlsIt["cursorSync.refreshSyncStatus.title"]).toMatch(/Aggiorna stato sincronizzazione/);
  });

  it("includes package nls bundles in the VSIX allowlist", () => {
    const ignore = readFileSync(path.join(root, ".vscodeignore"), "utf8");
    expect(ignore).toMatch(/!package\.nls\.json/);
    expect(ignore).toMatch(/!package\.nls\.\*\.json/);
  });

});
