import { splitCommandLine, stripQuotes } from "./sync-hook-command.js";

const SECRET_NEXT_TOKEN_FLAGS = new Set(
  [
    "--token",
    "--api-key",
    "--apikey",
    "--api_key",
    "--secret",
    "--password",
    "--passwd",
    "--auth",
    "--auth-token",
    "--authorization",
    "-p",
  ].map((s) => s.toLowerCase())
);

const BEARER_RE = /\bBearer\s+\S+/gi;
const BASIC_AUTH_RE = /\bBasic\s+\S+/gi;

/** Redact secret-bearing tokens in command lines before logs, reports, or Agent handoff. */
export function sanitizeCommandForDiagnostics(command: string): string {
  const parts = splitCommandLine(command);
  const redacted: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const raw = parts[i]!;
    const bare = stripQuotes(raw).toLowerCase();
    if (SECRET_NEXT_TOKEN_FLAGS.has(bare) && i + 1 < parts.length) {
      redacted.push(raw);
      redacted.push("[REDACTED]");
      i += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=.+$/.test(stripQuotes(raw))) {
      const eq = stripQuotes(raw).indexOf("=");
      const name = stripQuotes(raw).slice(0, eq);
      redacted.push(`${name}=[REDACTED]`);
      continue;
    }
    let token = raw;
    token = token.replace(BEARER_RE, "Bearer [REDACTED]");
    token = token.replace(BASIC_AUTH_RE, "Basic [REDACTED]");
    redacted.push(token);
  }
  let joined = redacted.join(" ");
  joined = joined.replace(BEARER_RE, "Bearer [REDACTED]");
  joined = joined.replace(BASIC_AUTH_RE, "Basic [REDACTED]");
  return joined;
}