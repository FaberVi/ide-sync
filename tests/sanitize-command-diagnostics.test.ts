import { describe, expect, it } from "vitest";
import { sanitizeCommandForDiagnostics } from "../src/sanitize-command-diagnostics.js";

describe("sanitizeCommandForDiagnostics", () => {
  it("redacts secret flag values and env assignments", () => {
    const raw =
      'my-cli --api-key sk_live_abc123 --token deadbeef AUTH_TOKEN=supersecret run';
    const safe = sanitizeCommandForDiagnostics(raw);
    expect(safe).not.toContain("sk_live");
    expect(safe).not.toContain("deadbeef");
    expect(safe).not.toContain("supersecret");
    expect(safe).toContain("[REDACTED]");
  });

  it("redacts Bearer tokens in command strings", () => {
    const raw = "curl -H Authorization: Bearer eyJhbGciOi.test";
    const safe = sanitizeCommandForDiagnostics(raw);
    expect(safe).not.toContain("eyJhbGci");
    expect(safe).toContain("Bearer [REDACTED]");
  });
});