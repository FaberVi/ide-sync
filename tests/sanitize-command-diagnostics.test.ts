import { describe, expect, it } from "vitest";
import { sanitizeCommandForDiagnostics } from "../src/sanitize-command-diagnostics.js";

describe("sanitizeCommandForDiagnostics", () => {
  it("redacts secret flag values and env assignments", () => {
    const raw =
      "my-cli --api-key sk_live_abc123 --token deadbeef AUTH_TOKEN=supersecret run";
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

  it("redacts URL embedded credentials and equals-form secrets", () => {
    const raw =
      "fetch https://user:pass@host.example/path --password=hunter2";
    const safe = sanitizeCommandForDiagnostics(raw);
    expect(safe).not.toContain("user:pass");
    expect(safe).not.toContain("hunter2");
    expect(safe).toContain("https://[REDACTED]@");
    expect(safe).toContain("--password=[REDACTED]");
  });

  it("redacts common API token prefixes and PowerShell/cmd env assignments", () => {
    const raw =
      'tool ghp_abcdefghijklmnopqrstuvwxyz1234567890 $env:TOKEN=abc123; node run & set SECRET=quiet';
    const safe = sanitizeCommandForDiagnostics(raw);
    expect(safe).not.toContain("ghp_");
    expect(safe).not.toContain("abc123");
    expect(safe).not.toContain("quiet");
    expect(safe).toContain("$env:TOKEN=[REDACTED]");
    expect(safe).toContain("SECRET=[REDACTED]");
  });

  it("redacts sk-, xai-, github_pat_, and AKIA token literals", () => {
    expect(sanitizeCommandForDiagnostics("run sk-abcdef0123456789")).not.toContain("sk-");
    expect(sanitizeCommandForDiagnostics("run xai-abcdefghij")).not.toContain("xai-");
    expect(
      sanitizeCommandForDiagnostics("run github_pat_0123456789012345678901234567890123456789")
    ).not.toContain("github_pat_");
    expect(sanitizeCommandForDiagnostics("run AKIAIOSFODNN7EXAMPLE")).not.toContain("AKIA");
  });
});