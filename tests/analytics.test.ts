import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const appendLineMock = vi.hoisted(() => vi.fn());
vi.mock("../src/diagnostics.js", () => ({
  getLogger: () => ({ appendLine: appendLineMock }),
}));

import {
  getOrCreateClientId,
  sanitizeTelemetryReason,
  sendEvent,
} from "../src/analytics.js";

function mockContext(): import("vscode").ExtensionContext {
  return {
    globalState: {
      get: vi.fn().mockReturnValue("test-client-id"),
      update: vi.fn().mockResolvedValue(undefined),
    },
  } as unknown as import("vscode").ExtensionContext;
}

describe("sanitizeTelemetryReason", () => {
  it("passes enumerated codes through", () => {
    expect(sanitizeTelemetryReason("not_configured")).toBe("not_configured");
    expect(sanitizeTelemetryReason("AUTH_FAILED")).toBe("AUTH_FAILED");
  });

  it("collapses free-form errors with paths to unknown_error", () => {
    expect(
      sanitizeTelemetryReason("failed to merge C:\\Users\\me\\secret-clone at abc")
    ).toBe("unknown_error");
    expect(
      sanitizeTelemetryReason("Grok Build is not supported in this IDE (Visual Studio Code)")
    ).toBe("unknown_error");
  });

  it("recognizes git-not-found shapes without keeping the path", () => {
    expect(sanitizeTelemetryReason("git was not found on PATH")).toBe("git_not_found");
    expect(sanitizeTelemetryReason("spawn git ENOENT")).toBe("git_not_found");
    expect(sanitizeTelemetryReason("RATE_LIMITED")).toBe("RATE_LIMITED");
    expect(sanitizeTelemetryReason("NETWORK_ERROR")).toBe("NETWORK_ERROR");
  });

  it("does not misclassify substrings containing git inside other words", () => {
    expect(sanitizeTelemetryReason("digital signature not found")).toBe("unknown_error");
    expect(sanitizeTelemetryReason("github 404 not found")).toBe("unknown_error");
    expect(sanitizeTelemetryReason("failed to spawn legitimate helper")).toBe(
      "unknown_error"
    );
  });
});

describe("sendEvent", () => {
  it("never logs param values or secrets, only names and the sanitized reason", () => {
    appendLineMock.mockClear();
    sendEvent(mockContext(), "scheduled_sync_skipped", {
      reason: "boom at C:\\Users\\me\\clone",
      trigger: "scheduled",
    });
    const logged = appendLineMock.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("scheduled_sync_skipped");
    expect(logged).toContain("reason=unknown_error");
    expect(logged).not.toContain("C:\\Users\\me");
    expect(logged).not.toContain("boom");
    expect(logged).not.toContain("trigger=scheduled");
  });

  it("swallows a rejecting globalState.update when creating the client id", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const ctx = {
        globalState: {
          get: vi.fn().mockReturnValue(undefined),
          update: vi.fn().mockRejectedValue(new Error("storage broke")),
        },
      } as unknown as import("vscode").ExtensionContext;
      expect(typeof getOrCreateClientId(ctx)).toBe("string");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("returns empty when globalState.get throws synchronously", () => {
    const ctx = {
      globalState: {
        get: vi.fn().mockImplementation(() => {
          throw new Error("disposed");
        }),
        update: vi.fn(),
      },
    } as unknown as import("vscode").ExtensionContext;
    expect(getOrCreateClientId(ctx)).toBe("");
    expect(() => sendEvent(ctx, "sync_completed", {})).not.toThrow();
  });
});
