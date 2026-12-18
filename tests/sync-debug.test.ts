import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  __infoMessageCalls,
  __resetVscodeCommandsMock,
  __setClipboardWriteTextImpl,
  __setExecuteCommandImpl,
  __setRegisteredCommands,
  __setAppName,
  __setShowErrorMessageResult,
} from "./__mocks__/vscode.js";
import {
  buildSyncDebugPrompt,
  DEBUG_WITH_GROK_BUILD_ACTION,
  debugWithActiveHostAction,
  offersTokenReconfigure,
  openComposerWithPrefilledPrompt,
  readExtensionVersion,
  sanitizeSyncDebugMessage,
  showSyncFailureWithDebug,
  statusCodeFromMessage,
  type SyncDebugFailure,
} from "../src/sync-debug.js";
import * as vscode from "vscode";

const CREATE_COMPOSER_COMMAND_ID = "composer.createComposer";

function baseFailure(overrides: Partial<SyncDebugFailure> = {}): SyncDebugFailure {
  return {
    operation: "push",
    trigger: "manual",
    message: "GitHub API returned 401 Unauthorized",
    category: "AUTH_FAILED",
    extensionVersion: "0.9.0",
    platform: "linux",
    ...overrides,
  };
}

describe("sync-debug", () => {
  beforeEach(() => {
    __resetVscodeCommandsMock();
    __setAppName("Cursor");
  });

  it("exports the Grok Build debug label", () => {
    expect(DEBUG_WITH_GROK_BUILD_ACTION).toBe("Debug with Grok Build");
    expect(debugWithActiveHostAction()).toBe("Debug with Grok Build");
  });

  describe("readExtensionVersion", () => {
    it("matches package.json version", () => {
      const packageJson = JSON.parse(
        readFileSync(join(process.cwd(), "package.json"), "utf8")
      ) as { version: string };

      expect(readExtensionVersion()).toBe(packageJson.version);
    });
  });

  describe("sanitizeSyncDebugMessage", () => {
    it("redacts GitHub token prefixes and paths with exact placeholders", () => {
      const sanitized = sanitizeSyncDebugMessage(
        "token ghp_abc gho_def github_pat_ghi gist abcdef1234567890abcdef1234567890 paths /home/u/x ~/.cursor/x C:/Users/u/x /root/x /etc/passwd"
      );

      expect(sanitized).toContain("[REDACTED_TOKEN]");
      expect(sanitized).toContain("[REDACTED_TOKEN]");
      expect(sanitized).toContain("[REDACTED_PATH]");
      expect(sanitized).not.toContain("ghp_abc");
      expect(sanitized).not.toContain("gho_def");
      expect(sanitized).not.toContain("github_pat_ghi");
      expect(sanitized).not.toContain("abcdef1234567890abcdef1234567890");
      expect(sanitized).not.toContain("/home/u/x");
      expect(sanitized).not.toContain("~/.cursor/x");
      expect(sanitized).not.toContain("C:/Users/u/x");
      expect(sanitized).not.toContain("/root/x");
      expect(sanitized).not.toContain("/etc/passwd");
    });

    it("redacts URL userinfo, Authorization values, JWTs and labelled secrets", () => {
      const sanitized = sanitizeSyncDebugMessage(
        "url https://user:hunter2@github.com/x Authorization: Bearer abcdef123456 Basic dXNlcjpwYXNz jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart token=supersecretvalue password: \"hunter2\""
      );
      expect(sanitized).not.toContain("hunter2");
      expect(sanitized).not.toContain("abcdef123456");
      expect(sanitized).not.toContain("dXNlcjpwYXNz");
      expect(sanitized).not.toContain("eyJhbGciOiJIUzI1NiJ9");
      expect(sanitized).not.toContain("supersecretvalue");
      expect(sanitized).toContain("[REDACTED_TOKEN]");
    });

    it("redacts file URLs, workspaces roots, multi-word tails and quoted passphrases", () => {
      const sanitized = sanitizeSyncDebugMessage(
        'failed at file:///C:/Users/u/.cursor/settings.json and /workspaces/app/src/file.ts passphrase: "correct horse battery staple" and /home/u/My Documents/project/settings.json jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0'
      );
      expect(sanitized).not.toContain("file:///C:/Users/u");
      expect(sanitized).not.toContain("/Users/u/.cursor/settings.json");
      expect(sanitized).not.toContain("/workspaces/app");
      expect(sanitized).not.toContain("correct horse");
      expect(sanitized).not.toContain("My Documents");
      expect(sanitized).not.toContain("eyJzdWIiOiIxIn0");
      expect(sanitized).toContain("[REDACTED_PATH]");
    });

    it("redacts quoted space-containing paths, UNC, env-var, tilde-user and broader roots", () => {
      const sanitized = sanitizeSyncDebugMessage(
        'failed at "C:/Users/John Doe/AppData/Roaming/Cursor/User/settings.json" and \\\\server\\share\\file.txt $HOME/.cursor/x ~john.doe/.gemini/config /srv/app/data /workspace/repo/file'
      );
      expect(sanitized).not.toContain("John Doe");
      expect(sanitized).not.toContain("server");
      expect(sanitized).not.toContain("$HOME/.cursor/x");
      expect(sanitized).not.toContain("~john.doe/.gemini/config");
      expect(sanitized).not.toContain("/srv/app/data");
      expect(sanitized).not.toContain("/workspace/repo/file");
      expect(sanitized).toContain("[REDACTED_PATH]");
    });
  });

  describe("statusCodeFromMessage", () => {
    it("reads parenthesized codes near auth wording", () => {
      expect(statusCodeFromMessage("authentication failed (401)")).toBe(401);
      expect(statusCodeFromMessage("HTTP error (403) forbidden")).toBe(403);
    });

    it("picks the earliest construct when several codes appear", () => {
      expect(
        statusCodeFromMessage("returned error: 403 and later authentication failed (401)")
      ).toBe(403);
      expect(
        statusCodeFromMessage("authentication failed (401); returned error: 403")
      ).toBe(401);
    });

    it("returns undefined without auth wording", () => {
      expect(statusCodeFromMessage("returned error: 500")).toBeUndefined();
      expect(statusCodeFromMessage("some random (401) thing")).toBeUndefined();
    });
  });

  describe("buildSyncDebugPrompt", () => {
    it("includes exact operation and trigger lines plus fix instructions", () => {
      const prompt = buildSyncDebugPrompt(
        baseFailure({
          operation: "pull",
          direction: "pull",
          trigger: "manual",
          category: "NETWORK_ERROR",
          message: "Network request failed",
          platform: "darwin",
          extensionVersion: "1.2.3",
        })
      );

      expect(prompt).toContain("- operation: pull");
      expect(prompt).toContain("- trigger: manual");
      expect(prompt).toContain("- category: NETWORK_ERROR");
      expect(prompt).toContain("- message: Network request failed");
      expect(prompt).toContain("- platform: darwin");
      expect(prompt).toContain("- extensionVersion: 1.2.3");
      expect(prompt).toContain("src/push.ts");
      expect(prompt).toContain("src/pull.ts");
      expect(prompt).toContain("src/scheduler.ts");
      expect(prompt).toContain("src/extension.ts");
      expect(prompt).toContain("src/diagnostics.ts");
      expect(prompt).toContain("src/sync-clone.ts");
      expect(prompt).toContain("src/git-cli.ts");
      expect(prompt).not.toContain("src/gist.ts");
      expect(prompt).toMatch(/permanent.*fix|exact user action/i);
      expect(prompt).toMatch(/output channel|sync history/i);
    });

    it("redacts secrets with exact placeholders in the message line", () => {
      const secretMessage =
        "Failed for ghp_abcdefghijklmnopqrstuvwxyz1234567890 gist abcdef1234567890abcdef1234567890 at /home/marcelo/.cursor/sync.json";

      const prompt = buildSyncDebugPrompt(
        baseFailure({
          message: secretMessage,
        })
      );

      expect(prompt).toContain("[REDACTED_TOKEN]");
      expect(prompt).toContain("[REDACTED_TOKEN]");
      expect(prompt).toContain("[REDACTED_PATH]");
      expect(prompt).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234567890");
      expect(prompt).not.toContain("abcdef1234567890abcdef1234567890");
      expect(prompt).not.toContain("/home/marcelo/.cursor/sync.json");
    });

    it("uses different wording for scheduled vs manual triggers", () => {
      const manualPrompt = buildSyncDebugPrompt(
        baseFailure({ trigger: "manual", operation: "syncNow" })
      );
      const scheduledPrompt = buildSyncDebugPrompt(
        baseFailure({ trigger: "scheduled", operation: "scheduler" })
      );

      expect(manualPrompt).toContain("- trigger: manual");
      expect(manualPrompt).toContain("manual sync initiated by the user");
      expect(scheduledPrompt).toContain("- trigger: scheduled");
      expect(scheduledPrompt).toContain("scheduled background sync");
      expect(manualPrompt).not.toContain("scheduled background sync");
      expect(scheduledPrompt).not.toContain("manual sync initiated by the user");
    });

    it("includes direction, statusCode, and conflictCount when set", () => {
      const prompt = buildSyncDebugPrompt(
        baseFailure({
          operation: "push",
          direction: "push",
          statusCode: 409,
          conflictCount: 3,
        })
      );

      expect(prompt).toContain("- direction: push");
      expect(prompt).toContain("- statusCode: 409");
      expect(prompt).toContain("- conflictCount: 3");
    });

    it("omits direction when not set", () => {
      const prompt = buildSyncDebugPrompt(
        baseFailure({
          operation: "syncNow",
          direction: undefined,
        })
      );

      expect(prompt).not.toContain("- direction:");
    });
  });

  describe("showSyncFailureWithDebug", () => {
    const mockContext = {} as vscode.ExtensionContext;

    it("calls createComposer when Debug with Grok Build is selected", async () => {
      __setRegisteredCommands([
        CREATE_COMPOSER_COMMAND_ID,
        "composer.openComposer",
      ]);
      __setShowErrorMessageResult(DEBUG_WITH_GROK_BUILD_ACTION);

      const executed: Array<{ command: string; args: unknown[] }> = [];
      __setExecuteCommandImpl(async (command, ...args) => {
        executed.push({ command, args });
        if (command === CREATE_COMPOSER_COMMAND_ID) {
          const partialState = args[0] as { composerId?: string };
          return { composerId: partialState.composerId };
        }
        return undefined;
      });

      await showSyncFailureWithDebug(mockContext, baseFailure());

      const createCall = executed.find(
        (entry) => entry.command === CREATE_COMPOSER_COMMAND_ID
      );
      expect(createCall).toBeDefined();
      expect(createCall?.args[0]).toMatchObject({
        text: expect.stringContaining("IDE Sync failed"),
      });
      expect(createCall?.args[1]).toEqual({ openInNewTab: true, view: "editor" });
    });

    it("uses a Devin Desktop action and copies the prompt without composer commands on Devin", async () => {
      __setAppName("Devin Desktop");
      __setRegisteredCommands([
        CREATE_COMPOSER_COMMAND_ID,
        "composer.openComposer",
      ]);
      __setShowErrorMessageResult("Debug with Devin Desktop");
      const showError = vi.spyOn(vscode.window, "showErrorMessage");
      const clipboardTexts: string[] = [];
      __setClipboardWriteTextImpl(async (text) => {
        clipboardTexts.push(text);
      });
      const executed: string[] = [];
      __setExecuteCommandImpl(async (command) => {
        executed.push(command);
        return undefined;
      });

      await showSyncFailureWithDebug(mockContext, baseFailure());

      expect(debugWithActiveHostAction()).toBe("Debug with Devin Desktop");
      expect(showError).toHaveBeenCalledWith(
        "GitHub API returned 401 Unauthorized",
        "Reconfigure token",
        "Debug with Devin Desktop"
      );
      expect(executed).toEqual([]);
      expect(clipboardTexts).toHaveLength(1);
      expect(clipboardTexts[0]).toContain("IDE Sync failed");
      expect(
        __infoMessageCalls.some((msg) => msg.includes("Devin Desktop chat"))
      ).toBe(true);
    });

    it("uses an Antigravity IDE action and copies without composer commands on Antigravity", async () => {
      __setAppName("Antigravity IDE");
      __setRegisteredCommands([
        CREATE_COMPOSER_COMMAND_ID,
        "composer.openComposer",
      ]);
      __setShowErrorMessageResult("Debug with Antigravity IDE");
      const showError = vi.spyOn(vscode.window, "showErrorMessage");
      const clipboardTexts: string[] = [];
      __setClipboardWriteTextImpl(async (text) => {
        clipboardTexts.push(text);
      });
      const executed: string[] = [];
      __setExecuteCommandImpl(async (command) => {
        executed.push(command);
        return undefined;
      });

      await showSyncFailureWithDebug(mockContext, baseFailure());

      expect(debugWithActiveHostAction()).toBe("Debug with Antigravity IDE");
      expect(showError).toHaveBeenCalledWith(
        "GitHub API returned 401 Unauthorized",
        "Reconfigure token",
        "Debug with Antigravity IDE"
      );
      expect(executed).toEqual([]);
      expect(clipboardTexts).toHaveLength(1);
      expect(clipboardTexts[0]).toContain("IDE Sync failed");
    });

    it("does nothing when the notification is dismissed", async () => {
      __setRegisteredCommands([CREATE_COMPOSER_COMMAND_ID]);
      __setShowErrorMessageResult(undefined);

      const executed: string[] = [];
      __setExecuteCommandImpl(async (command) => {
        executed.push(command);
        return undefined;
      });

      await showSyncFailureWithDebug(mockContext, baseFailure());

      expect(executed).toEqual([]);
    });

    it("does not offer Debug with Grok Build for CANCELLED", async () => {
      __setShowErrorMessageResult(DEBUG_WITH_GROK_BUILD_ACTION);
      const executed: string[] = [];
      __setExecuteCommandImpl(async (command) => {
        executed.push(command);
        return undefined;
      });

      await showSyncFailureWithDebug(
        mockContext,
        baseFailure({ category: "CANCELLED", message: "cancelled" })
      );

      expect(executed).toEqual([]);
    });

    it("offers reconfigure before debug when authentication failed", async () => {
      const showError = vi.spyOn(vscode.window, "showErrorMessage");
      __setShowErrorMessageResult(undefined);

      await showSyncFailureWithDebug(
        mockContext,
        baseFailure({
          message: "Authentication failed (401)",
          category: undefined,
          statusCode: undefined,
        })
      );

      expect(offersTokenReconfigure(baseFailure({
        message: "Authentication failed (401)",
        category: undefined,
        statusCode: undefined,
      }))).toBe(true);
      expect(showError).toHaveBeenCalledWith(
        "Authentication failed (401)",
        "Reconfigure token",
        DEBUG_WITH_GROK_BUILD_ACTION
      );
    });

    it("offers reconfigure for native git authentication failures", async () => {
      const showError = vi.spyOn(vscode.window, "showErrorMessage");
      __setShowErrorMessageResult(undefined);
      await showSyncFailureWithDebug(
        mockContext,
        baseFailure({
          message: "fatal: Authentication failed for 'https://github.com/acme/backup.git/'",
          category: undefined,
          statusCode: undefined,
        })
      );
      expect(
        offersTokenReconfigure(
          baseFailure({
            message: "fatal: Authentication failed for 'https://github.com/acme/backup.git/'",
            category: undefined,
            statusCode: undefined,
          })
        )
      ).toBe(true);
      expect(showError).toHaveBeenCalledWith(
        expect.stringContaining("Authentication failed"),
        "Reconfigure token",
        DEBUG_WITH_GROK_BUILD_ACTION
      );
    });

    it("opens GitHub configuration when Reconfigure token is selected", async () => {
      __setShowErrorMessageResult("Reconfigure token");
      const executed: string[] = [];
      __setExecuteCommandImpl(async (command) => {
        executed.push(command);
        return undefined;
      });

      await showSyncFailureWithDebug(mockContext, baseFailure());

      expect(executed).toEqual(["cursorSync.configureGithub"]);
    });
  });

  describe("openComposerWithPrefilledPrompt", () => {
    it("copies to clipboard and shows info when createComposer is missing", async () => {
      __setRegisteredCommands([]);

      const clipboardTexts: string[] = [];
      __setClipboardWriteTextImpl(async (text) => {
        clipboardTexts.push(text);
      });

      await openComposerWithPrefilledPrompt("debug prompt text");

      expect(clipboardTexts).toEqual(["debug prompt text"]);
      expect(__infoMessageCalls.some((msg) => msg.includes("clipboard"))).toBe(
        true
      );
      expect(
        __infoMessageCalls.some((msg) => msg.includes("Grok Build chat"))
      ).toBe(true);
    });

    it("shows an error when clipboard copy fails", async () => {
      __setRegisteredCommands([]);
      __setClipboardWriteTextImpl(async () => {
        throw new Error("clipboard denied");
      });
      const showError = vi.spyOn(vscode.window, "showErrorMessage");

      await openComposerWithPrefilledPrompt("debug prompt text");

      expect(showError).toHaveBeenCalledWith(
        "Could not copy the debug prompt to the clipboard. Copy the sync error manually into Grok Build chat."
      );
      expect(__infoMessageCalls.some((msg) => msg.includes("clipboard"))).toBe(
        false
      );
    });

    it("skips composer commands and copies to clipboard on Devin Desktop", async () => {
      __setAppName("Devin Desktop");
      __setRegisteredCommands([
        CREATE_COMPOSER_COMMAND_ID,
        "composer.openComposer",
      ]);
      const clipboardTexts: string[] = [];
      __setClipboardWriteTextImpl(async (text) => {
        clipboardTexts.push(text);
      });
      const executed: string[] = [];
      __setExecuteCommandImpl(async (command) => {
        executed.push(command);
        return undefined;
      });

      await openComposerWithPrefilledPrompt("debug prompt text");

      expect(executed).toEqual([]);
      expect(clipboardTexts).toEqual(["debug prompt text"]);
      expect(
        __infoMessageCalls.some((msg) => msg.includes("Devin Desktop chat"))
      ).toBe(true);
    });
  });
});
