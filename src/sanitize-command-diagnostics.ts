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

const SECRET_EQUALS_FLAG = /^--(?:token|api[_-]?key|secret|password|passwd|auth(?:-token)?)=/i;

const BEARER_RE = /\bBearer\s+\S+/gi;
const BASIC_AUTH_RE = /\bBasic\s+\S+/gi;
const URL_EMBEDDED_CREDS_RE = /(https?:\/\/)[^:@\s/]+:[^@\s/]+@/gi;
const POWERSHELL_ENV_ASSIGN_RE = /\$env:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*[^;\s]+/gi;
const CMD_SET_RE = /\bset\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*[^\s&|]+/gi;

const TOKEN_LIKE_VALUE =
  /^(?:ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|sk-[a-zA-Z0-9]{10,}|xai-[a-zA-Z0-9]{10,}|AKIA[0-9A-Z]{16})$/;

function redactSensitiveLiterals(text: string): string {
  let out = text;
  out = out.replace(URL_EMBEDDED_CREDS_RE, "$1[REDACTED]@");
  out = out.replace(BEARER_RE, "Bearer [REDACTED]");
  out = out.replace(BASIC_AUTH_RE, "Basic [REDACTED]");
  out = out.replace(POWERSHELL_ENV_ASSIGN_RE, "$env:$1=[REDACTED]");
  out = out.replace(CMD_SET_RE, "set $1=[REDACTED]");
  return out;
}

/** Redact secret-bearing tokens in command lines before logs, reports, or Agent handoff. */
export function sanitizeCommandForDiagnostics(command: string): string {
  const parts = splitCommandLine(command);
  const redacted: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const raw = parts[i]!;
    const unquoted = stripQuotes(raw);
    const bare = unquoted.toLowerCase();
    if (SECRET_NEXT_TOKEN_FLAGS.has(bare) && i + 1 < parts.length) {
      redacted.push(raw);
      redacted.push("[REDACTED]");
      i += 1;
      continue;
    }
    if (SECRET_EQUALS_FLAG.test(unquoted)) {
      const eq = unquoted.indexOf("=");
      redacted.push(`${unquoted.slice(0, eq)}=[REDACTED]`);
      continue;
    }
    if (bare === "set" && i + 1 < parts.length) {
      const next = stripQuotes(parts[i + 1]!);
      if (/^[A-Za-z_][A-Za-z0-9_]*=.+$/.test(next)) {
        const eq = next.indexOf("=");
        redacted.push(raw);
        redacted.push(`${next.slice(0, eq)}=[REDACTED]`);
        i += 1;
        continue;
      }
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=.+$/.test(unquoted)) {
      const eq = unquoted.indexOf("=");
      redacted.push(`${unquoted.slice(0, eq)}=[REDACTED]`);
      continue;
    }
    if (TOKEN_LIKE_VALUE.test(unquoted)) {
      redacted.push("[REDACTED]");
      continue;
    }
    redacted.push(redactSensitiveLiterals(raw));
  }
  return redactSensitiveLiterals(redacted.join(" "));
}