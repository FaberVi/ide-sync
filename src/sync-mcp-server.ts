import type { MachinePathContext } from "./machine-path-context.js";
import type { MissingToolItem } from "./missing-tools-types.js";
import { sanitizeCommandForDiagnostics } from "./sanitize-command-diagnostics.js";
import {
  hookCommandSatisfiabilityReport,
  hookCommandSatisfiableWithContext,
  splitCommandLine,
  type FileIoProbe,
} from "./sync-hook-command.js";

export type PathStringAdapter = (text: string, direction: "toRemote" | "toLocal") => string;

export type McpServerConfig = Record<string, unknown> & {
  command?: string;
  args?: unknown;
  url?: string;
  serverUrl?: string;
  httpUrl?: string;
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Remote / HTTP / SSE transports: never skip on pull. */
export function isRemoteMcpServer(cfg: unknown): boolean {
  if (!isRecord(cfg)) {
    return false;
  }
  const c = cfg as McpServerConfig;
  if (typeof c.url === "string" && c.url.length > 0) {
    return true;
  }
  if (typeof c.serverUrl === "string" && c.serverUrl.length > 0) {
    return true;
  }
  if (typeof c.httpUrl === "string" && c.httpUrl.length > 0) {
    return true;
  }
  if (typeof c.command !== "string") {
    return true;
  }
  return false;
}

function stringArgs(args: unknown): string[] {
  if (!Array.isArray(args)) {
    return [];
  }
  const out: string[] = [];
  for (const item of args) {
    if (typeof item === "string") {
      out.push(item);
    }
  }
  return out;
}

export function mcpStdioCommandLine(command: string, args: string[]): string {
  const quoteIfNeeded = (token: string): string => {
    if (/\s/.test(token) && !/^["']/.test(token)) {
      return `"${token.replace(/"/g, '\\"')}"`;
    }
    return token;
  };
  return [command, ...args].map(quoteIfNeeded).join(" ");
}

/** Build a localized launch line for satisfiability checks. */
export function localizedMcpStdioCommandLine(
  cfg: McpServerConfig,
  adapt: PathStringAdapter,
  direction: "toLocal" | "toRemote" = "toLocal"
): string | undefined {
  if (typeof cfg.command !== "string") {
    return undefined;
  }
  const cmd = adapt(cfg.command, direction);
  const args = stringArgs(cfg.args).map((a) => adapt(a, direction));
  return mcpStdioCommandLine(cmd, args);
}

export function mcpStdioSatisfiable(
  cfg: unknown,
  ctx: MachinePathContext,
  probe: FileIoProbe,
  adapt: PathStringAdapter
): boolean {
  if (!isRecord(cfg)) {
    return true;
  }
  const c = cfg as McpServerConfig;
  if (isRemoteMcpServer(c)) {
    return true;
  }
  const localized = localizedMcpStdioCommandLine(c, adapt, "toLocal");
  if (!localized) {
    return false;
  }
  return hookCommandSatisfiableWithContext(localized, ctx, probe);
}

function mcpServerCanonicalSummary(cfg: McpServerConfig): string {
  const args = stringArgs(cfg.args);
  return mcpStdioCommandLine(cfg.command ?? "", args);
}

export function filterMcpDocument(
  doc: Record<string, unknown>,
  syncKey: string,
  ctx: MachinePathContext,
  probe: FileIoProbe,
  diagnostics: string[],
  missingTools: MissingToolItem[],
  adapt: PathStringAdapter
): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
  const servers = clone["mcpServers"];
  if (!isRecord(servers)) {
    return clone;
  }
  const next: Record<string, unknown> = {};
  for (const [name, cfg] of Object.entries(servers)) {
    if (isRemoteMcpServer(cfg)) {
      next[name] = cfg;
      continue;
    }
    if (!isRecord(cfg)) {
      continue;
    }
    const c = cfg as McpServerConfig;
    if (mcpStdioSatisfiable(c, ctx, probe, adapt)) {
      next[name] = c;
      continue;
    }
    const canonicalCommand =
      typeof c.command === "string" ? mcpServerCanonicalSummary(c) : String(name);
    const localizedCommand =
      localizedMcpStdioCommandLine(c, adapt, "toLocal") ?? canonicalCommand;
    const report = hookCommandSatisfiabilityReport(localizedCommand, ctx, probe);
    const cmd = typeof c.command === "string" ? c.command : String(name);
    const safeCanonical = sanitizeCommandForDiagnostics(canonicalCommand);
    const safeLocalized = sanitizeCommandForDiagnostics(localizedCommand);
    const safeMissing = sanitizeCommandForDiagnostics(
      report.missingTarget ?? localizedCommand
    );
    diagnostics.push(`Skipped MCP server (${name}): ${sanitizeCommandForDiagnostics(cmd)}`);
    missingTools.push({
      kind: "mcp",
      syncKey,
      entryId: name,
      canonicalCommand: safeCanonical,
      localizedCommand: safeLocalized,
      missingTarget: safeMissing,
      reason: report.reason ?? "executable not found",
    });
  }
  clone["mcpServers"] = next;
  return clone;
}

function portableServerValue(cfg: unknown, adapt: PathStringAdapter): unknown {
  if (!isRecord(cfg)) {
    return cfg;
  }
  const c = cfg as McpServerConfig;
  const out: Record<string, unknown> = { ...c };
  if (typeof c.command === "string") {
    out.command = adapt(c.command, "toRemote");
  }
  if (Array.isArray(c.args)) {
    out.args = c.args.map((item) =>
      typeof item === "string" ? adapt(item, "toRemote") : item
    );
  }
  return out;
}

export function mergeMcpDocuments(
  remoteDoc: Record<string, unknown>,
  localDoc: Record<string, unknown>,
  ctx: MachinePathContext,
  probe: FileIoProbe,
  adapt: PathStringAdapter
): Record<string, unknown> {
  const merged = JSON.parse(JSON.stringify(remoteDoc)) as Record<string, unknown>;
  const remoteServers = isRecord(remoteDoc["mcpServers"])
    ? (remoteDoc["mcpServers"] as Record<string, unknown>)
    : {};
  const localServers = isRecord(localDoc["mcpServers"])
    ? (localDoc["mcpServers"] as Record<string, unknown>)
    : {};

  const outServers: Record<string, unknown> = {};
  for (const [name, cfg] of Object.entries(localServers)) {
    outServers[name] = portableServerValue(cfg, adapt);
  }

  for (const [name, remoteCfg] of Object.entries(remoteServers)) {
    if (name in outServers) {
      continue;
    }
    if (isRemoteMcpServer(remoteCfg)) {
      continue;
    }
    if (mcpStdioSatisfiable(remoteCfg, ctx, probe, adapt)) {
      continue;
    }
    outServers[name] = portableServerValue(
      adaptRemoteMcpServerToLocalCheck(remoteCfg, adapt),
      adapt
    );
  }

  merged["mcpServers"] = outServers;
  for (const [key, value] of Object.entries(localDoc)) {
    if (key !== "mcpServers" && value !== undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

/** Expand remote placeholders on a server config for local satisfiability. */
function adaptRemoteMcpServerToLocalCheck(cfg: unknown, adapt: PathStringAdapter): unknown {
  if (!isRecord(cfg)) {
    return cfg;
  }
  const c = cfg as McpServerConfig;
  const out: Record<string, unknown> = { ...c };
  if (typeof c.command === "string") {
    out.command = adapt(c.command, "toLocal");
  }
  if (Array.isArray(c.args)) {
    out.args = c.args.map((item) =>
      typeof item === "string" ? adapt(item, "toLocal") : item
    );
  }
  return out;
}

/** Used in tests to assert launch-line parsing. */
export function mcpStdioLaunchTokens(command: string, args: string[]): string[] {
  return splitCommandLine(mcpStdioCommandLine(command, args));
}