import * as fs from "node:fs";
import * as path from "node:path";
import { getLogger } from "./diagnostics.js";
import {
  buildMachinePathContext,
  pathLiteralVariants,
  type MachinePathContext,
  MACHINE_PATH_PLACEHOLDERS,
} from "./machine-path-context.js";
import { isMcpSyncKey } from "./paths.js";
import type { SyncRoots } from "./paths.js";
import {
  filterMcpDocument,
  mergeMcpDocuments,
  type PathStringAdapter,
} from "./sync-mcp-server.js";
import {
  hookCommandSatisfiabilityReport,
  hookCommandSatisfiableWithContext,
  type FileIoProbe,
} from "./sync-hook-command.js";
import type { MissingToolItem } from "./missing-tools-types.js";
import { sanitizeCommandForDiagnostics } from "./sanitize-command-diagnostics.js";
import {
  platformFoldsCase,
  win32TrimSegment,
} from "./sync-prefixes.js";

export type MachineAdaptDiagnostics = {
  skippedHooks: string[];
  skippedMcpServers: string[];
  adaptedPaths: number;
  missingTools: MissingToolItem[];
};

export type { FileIoProbe };
export type { MissingToolItem } from "./missing-tools-types.js";

const defaultProbe: FileIoProbe = {
  existsSync: (absPath) => {
    try {
      fs.accessSync(absPath, fs.constants.F_OK);
      return true;
    } catch {
      return false;
    }
  },
  pathInPath: (commandName) => {
    if (commandName.includes("/") || commandName.includes("\\")) {
      return defaultProbe.existsSync(commandName);
    }
    const pathEnv = process.env["PATH"] ?? "";
    const sep = process.platform === "win32" ? ";" : ":";
    const exts =
      process.platform === "win32"
        ? (process.env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM")
            .split(";")
            .map((e) => e.toLowerCase())
        : [""];
    for (const dir of pathEnv.split(sep)) {
      if (!dir) {
        continue;
      }
      for (const ext of exts) {
        const candidate = path.join(dir, commandName + ext);
        if (defaultProbe.existsSync(candidate)) {
          return true;
        }
      }
    }
    return false;
  },
};

/** Normalize absolute paths so pending-pull `existsSync` matches hook dependency resolution. */
export function normalizeAbsPathForProbeMatch(
  abs: string,
  platform: NodeJS.Platform = process.platform
): string {
  const platPath = platform === "win32" ? path.win32 : path.posix;
  let normalized = platPath.normalize(abs);
  try {
    normalized = platPath.resolve(normalized);
  } catch {
    // keep normalize-only spelling
  }
  if (!platformFoldsCase()) {
    return normalized;
  }
  return normalized
    .split(/[\\/]/)
    .map((seg) => win32TrimSegment(seg).toLowerCase())
    .join("\\");
}

function foldAbsPathForProbe(abs: string): string {
  return normalizeAbsPathForProbeMatch(abs);
}

/** Treat paths being written in the current pull as present for hook/MCP checks. */
export function createPendingPullProbe(
  pendingAbsolutePaths: ReadonlySet<string>,
  base: FileIoProbe = defaultProbe
): FileIoProbe {
  const pending = new Set(
    [...pendingAbsolutePaths].map((p) => foldAbsPathForProbe(p))
  );
  return {
    existsSync: (absPath) => {
      if (pending.has(foldAbsPathForProbe(absPath))) {
        return true;
      }
      return base.existsSync(absPath);
    },
    pathInPath: (commandName) => base.pathInPath(commandName),
  };
}

export function isPortablePathAdaptationSyncKey(syncKey: string): boolean {
  const lower = syncKey.toLowerCase();
  const file = lower.split("/").pop() ?? "";
  if (file === "hooks.json" || file === "hooks.v1.json") {
    return true;
  }
  if (file === "mcp.json" || file === "mcp_config.json") {
    return true;
  }
  if (file === "settings.json" || file === "config.json" || file === "keybindings.json") {
    return true;
  }
  if (lower.endsWith(".md") || lower.endsWith(".json") || lower.endsWith(".jsonc")) {
    return true;
  }
  if (lower.includes("/hooks/") && (lower.endsWith(".sh") || lower.endsWith(".ps1") || lower.endsWith(".js"))) {
    return true;
  }
  return false;
}

export function isHookConfigSyncKey(syncKey: string): boolean {
  const file = syncKey.split("/").pop()?.toLowerCase();
  return file === "hooks.json" || file === "hooks.v1.json";
}

/** MCP configs that participate in merge-on-push and skip-on-pull. */
export function isMcpConfigSyncKey(syncKey: string): boolean {
  return isMcpSyncKey(syncKey);
}

export function usesCloneMergeForPush(syncKey: string): boolean {
  return isHookConfigSyncKey(syncKey) || isMcpConfigSyncKey(syncKey);
}

export function mergeMachineAdaptDiagnostics(
  into: MachineAdaptDiagnostics,
  from: MachineAdaptDiagnostics
): void {
  into.skippedHooks.push(...from.skippedHooks);
  into.skippedMcpServers.push(...from.skippedMcpServers);
  into.adaptedPaths += from.adaptedPaths;
  into.missingTools.push(...from.missingTools);
}

export function emptyMachineAdaptDiagnostics(): MachineAdaptDiagnostics {
  return { skippedHooks: [], skippedMcpServers: [], adaptedPaths: 0, missingTools: [] };
}

/** Short suffix for pull completion toasts when hooks/MCP were skipped. */
export function machineAdaptPullSkipSuffix(diagnostics: MachineAdaptDiagnostics): string {
  const hookCount = diagnostics.skippedHooks.length;
  const mcpCount = diagnostics.skippedMcpServers.length;
  if (hookCount === 0 && mcpCount === 0) {
    return "";
  }
  const parts: string[] = [];
  if (hookCount > 0) {
    parts.push(`${hookCount} unavailable hook${hookCount === 1 ? "" : "s"}`);
  }
  if (mcpCount > 0) {
    parts.push(`${mcpCount} unavailable MCP server${mcpCount === 1 ? "" : "s"}`);
  }
  return ` — skipped ${parts.join(" and ")} on this PC (see Output)`;
}

function isDocTemplateProfileUsername(username: string): boolean {
  return /[<>*?]/.test(username);
}

function bufferLooksBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceLiteralsWithPlaceholders(text: string, ctx: MachinePathContext): string {
  if (text.includes("${ideSync:")) {
    // Only replace remaining machine literals outside placeholders.
    let out = text;
    for (const { literal, placeholder } of ctx.literalToPlaceholder) {
      if (literal.length < 3) {
        continue;
      }
      const esc = escapeRegexLiteral(literal);
      const boundary = new RegExp(`${esc}(?=($|[\\\\/]))`, "gi");
      out = out.replace(boundary, placeholder);
    }
    return out;
  }
  let out = normalizeSlashyPathText(text);
  for (const { literal, placeholder } of ctx.literalToPlaceholder) {
    if (literal.length < 3) {
      continue;
    }
    if (!out.toLowerCase().includes(literal.toLowerCase())) {
      continue;
    }
  // Require a path boundary after the literal so `...\Utente` does not match `...\Utente2`.
    const esc = escapeRegexLiteral(literal);
    const boundary = new RegExp(`${esc}(?=($|[\\\\/]))`, "gi");
    out = out.replace(boundary, placeholder);
  }
  return out;
}

/** After profile-prefix adaptation, prefer `${ideSync:cursor}` over `${ideSync:userProfile}/.cursor`. */
function compactUserProfileCursorPlaceholder(text: string): string {
  const up = MACHINE_PATH_PLACEHOLDERS.userProfile;
  const cur = MACHINE_PATH_PLACEHOLDERS.cursor;
  let out = text;
  const prefixes = [
    `${up}/.cursor`,
    `${up}\\.cursor`,
    `${up}\\\\.cursor`,
  ];
  for (const prefix of prefixes) {
    if (out.includes(prefix)) {
      out = out.split(prefix).join(cur);
    }
  }
  return out;
}

function expandPlaceholders(text: string, ctx: MachinePathContext): string {
  let out = text;
  for (const [placeholder, literal] of Object.entries(ctx.placeholderToLiteral)) {
    if (out.includes(placeholder)) {
      out = out.split(placeholder).join(literal);
    }
  }
  return out;
}

function replaceFirst(
  text: string,
  pattern: string,
  flags: string,
  build: (match: RegExpExecArray, source: string) => string
): string {
  const match = new RegExp(pattern, flags).exec(text);
  if (!match) {
    return text;
  }
  const replacement = build(match, text);
  if (replacement === match[0]) {
    return text;
  }
  return text.slice(0, match.index) + replacement + text.slice(match.index + match[0].length);
}

function adaptForeignProfilePaths(text: string, ctx: MachinePathContext): string {
  let out = normalizeSlashyPathText(text);
  const currentUser = ctx.username;
  if (ctx.platform === "win32") {
    const winPat = "([A-Za-z]:)([/\\\\])Users\\2([^/\\\\]+)(?=[/\\\\]|$)";
    for (let guard = 0; guard < 50; guard += 1) {
      const next = replaceFirst(out, winPat, "i", (match) => {
        const user = match[3]!;
        if (isDocTemplateProfileUsername(user)) {
          return match[0];
        }
        if (user.toLowerCase() === currentUser.toLowerCase()) {
          return match[0];
        }
        const drive = match[1]!;
        const sep = match[2]!;
        return `${drive}${sep}Users${sep}${currentUser}`;
      });
      if (next === out) {
        break;
      }
      out = next;
    }
  }
  const usersPat = "(?:^|[\\s\"'`(]|\\\\)/Users/([^/]+)(?=/|$)";
  for (let guard = 0; guard < 50; guard += 1) {
    const next = replaceFirst(out, usersPat, "", (match) => {
      const user = match[1]!;
      if (user.toLowerCase() === currentUser.toLowerCase()) {
        return match[0];
      }
      const prefix = match[0]!.slice(0, match[0]!.length - `/Users/${user}`.length);
      return `${prefix}/Users/${currentUser}`;
    });
    if (next === out) {
      break;
    }
    out = next;
  }
  const homePat = "(?:^|[\\s\"'`(]|\\\\)/home/([^/]+)(?=/|$)";
  for (let guard = 0; guard < 50; guard += 1) {
    const next = replaceFirst(out, homePat, "", (match) => {
      const user = match[1]!;
      if (user.toLowerCase() === currentUser.toLowerCase()) {
        return match[0];
      }
      const prefix = match[0]!.slice(0, match[0]!.length - `/home/${user}`.length);
      return `${prefix}/home/${currentUser}`;
    });
    if (next === out) {
      break;
    }
    out = next;
  }
  return out;
}

/** Collapse JSON-style doubled backslashes so path regexes see single separators. */
function normalizeSlashyPathText(text: string): string {
  let out = text;
  for (let i = 0; i < 4; i += 1) {
    const next = out.replace(/\\\\/g, "\\");
    if (next === out) {
      break;
    }
    out = next;
  }
  return out;
}

function profilePrefixToPlaceholder(text: string, ctx: MachinePathContext): string {
  text = normalizeSlashyPathText(text);
  const ph = MACHINE_PATH_PLACEHOLDERS.userProfile;
  let out = text;
  const winPat = "([A-Za-z]:)([/\\\\])Users\\2([^/\\\\]+)(?=[/\\\\]|$)";
  for (let guard = 0; guard < 50; guard += 1) {
    const next = replaceFirst(out, winPat, "i", (match) => {
      const user = match[3]!;
      if (isDocTemplateProfileUsername(user)) {
        return match[0]!;
      }
      return ph;
    });
    if (next === out) {
      break;
    }
    out = next;
  }
  const usersPat = "(?:^|[\\s\"'`(]|\\\\)/Users/([^/]+)(?=/|$)";
  for (let guard = 0; guard < 50; guard += 1) {
    const next = replaceFirst(out, usersPat, "", (match) => {
      const user = match[1]!;
      const prefix = match[0]!.slice(0, match[0]!.length - `/Users/${user}`.length);
      return `${prefix}${ph}`;
    });
    if (next === out) {
      break;
    }
    out = next;
  }
  const homePat = "(?:^|[\\s\"'`(]|\\\\)/home/([^/]+)(?=/|$)";
  for (let guard = 0; guard < 50; guard += 1) {
    const next = replaceFirst(out, homePat, "", (match) => {
      const user = match[1]!;
      const prefix = match[0]!.slice(0, match[0]!.length - `/home/${user}`.length);
      return `${prefix}${ph}`;
    });
    if (next === out) {
      break;
    }
    out = next;
  }
  return out;
}

function adaptTextPaths(text: string, ctx: MachinePathContext, direction: "toRemote" | "toLocal"): string {
  let out = text;
  if (direction === "toRemote") {
    // Map any Users\<name> profile prefix before local literal replacement
    // so `Utente2` is never partially matched as `Utente`.
    out = profilePrefixToPlaceholder(out, ctx);
    out = replaceLiteralsWithPlaceholders(out, ctx);
    out = compactUserProfileCursorPlaceholder(out);
  } else {
    out = expandPlaceholders(out, ctx);
    out = adaptForeignProfilePaths(out, ctx);
    if (ctx.platform !== "win32" && looksLikeAbsolutePath(out)) {
      out = out.replace(/\\/g, "/");
    }
  }
  return out;
}

function walkJsonStrings(
  value: unknown,
  visitor: (s: string, pathSegs: string[]) => string,
  pathSegs: string[] = []
): unknown {
  if (typeof value === "string") {
    return visitor(value, pathSegs);
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => walkJsonStrings(item, visitor, [...pathSegs, String(index)]));
  }
  if (value !== null && typeof value === "object") {
    const next: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      next[key] = walkJsonStrings(child, visitor, [...pathSegs, key]);
    }
    return next;
  }
  return value;
}

function looksLikeAbsolutePath(s: string): boolean {
  const t = s.trim();
  if (t.includes("${ideSync:")) {
    return true;
  }
  if (/^https?:\/\//i.test(t) || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
    return false;
  }
  if (/^Bearer\s+/i.test(t) || /^[A-Za-z0-9._-]{20,}$/.test(t) && !t.includes("\\") && !t.includes("/")) {
    return false;
  }
  if (/^[A-Za-z]:[/\\]Users[/\\]/i.test(t)) {
    return true;
  }
  if (/^[A-Za-z]:[/\\].*[/\\]AppData[/\\]/i.test(t)) {
    return true;
  }
  if (/^[A-Za-z]:[\\/]/.test(t) && (t.includes(".cursor") || t.includes("AppData"))) {
    return true;
  }
  if (t.startsWith("\\\\")) {
    return true;
  }
  if (t.startsWith("/Users/") || t.startsWith("/home/") || /^\/tmp\//.test(t)) {
    return true;
  }
  if (t.includes("/.cursor/") || t.includes("\\.cursor\\")) {
    return true;
  }
  if (t.startsWith("./") || t.startsWith(".\\") || t.startsWith("../") || t.startsWith("..\\")) {
    return true;
  }
  return false;
}

function stringMayContainMachinePaths(s: string): boolean {
  if (s.includes("${ideSync:")) {
    return true;
  }
  if (looksLikeAbsolutePath(s)) {
    return true;
  }
  return (
    /[/\\]Users[/\\]/i.test(s) ||
    /\/Users\//.test(s) ||
    /\/home\//.test(s) ||
    /^\/tmp\//.test(s) ||
    /AppData/i.test(s)
  );
}

function adaptJsonValuePaths(
  obj: Record<string, unknown>,
  ctx: MachinePathContext,
  direction: "toRemote" | "toLocal"
): { value: Record<string, unknown>; changed: boolean } {
  let changed = false;
  const value = walkJsonStrings(obj, (s) => {
    if (!stringMayContainMachinePaths(s)) {
      return s;
    }
    const next = adaptTextPaths(s, ctx, direction);
    if (next !== s) {
      changed = true;
    }
    return next;
  }, []) as Record<string, unknown>;
  return { value, changed };
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function stringifyPreserving(text: string, obj: Record<string, unknown>): string {
  const indentMatch = text.match(/\n([ \t]+)"/);
  const indent = indentMatch?.[1]?.length
    ? indentMatch[1]!.includes("\t")
      ? "\t"
      : indentMatch[1]!.length
    : 2;
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = JSON.stringify(obj, null, indent);
  const suffix = text.endsWith("\n") ? "\n" : "";
  return `${bom}${body}${suffix}`;
}

export function hookCommandSatisfiable(
  command: string,
  ctx: MachinePathContext,
  probe: FileIoProbe = defaultProbe
): boolean {
  const localized = adaptTextPaths(command, ctx, "toLocal");
  return hookCommandSatisfiableWithContext(localized, ctx, probe);
}

type HookEntry = Record<string, unknown> & { command?: string };

function isHookEntry(value: unknown): value is HookEntry {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as HookEntry).command === "string"
  );
}

function filterHookDocument(
  doc: Record<string, unknown>,
  syncKey: string,
  ctx: MachinePathContext,
  probe: FileIoProbe,
  diagnostics: string[],
  missingTools: MissingToolItem[]
): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
  const filterArray = (arr: unknown[], label: string): unknown[] => {
    const kept: unknown[] = [];
    let hookIndex = 0;
    for (const item of arr) {
      if (!isHookEntry(item)) {
        kept.push(item);
        continue;
      }
      const canonicalCommand = item.command!;
      const localizedCommand = adaptTextPaths(canonicalCommand, ctx, "toLocal");
      const report = hookCommandSatisfiabilityReport(localizedCommand, ctx, probe);
      if (report.satisfiable) {
        kept.push(item);
      } else {
        const entryId = `${label}[${hookIndex}]`;
        const safeCanonical = sanitizeCommandForDiagnostics(canonicalCommand);
        const safeLocalized = sanitizeCommandForDiagnostics(localizedCommand);
        const safeMissing = sanitizeCommandForDiagnostics(
          report.missingTarget ?? localizedCommand
        );
        diagnostics.push(`Skipped hook (${label}): ${safeCanonical}`);
        missingTools.push({
          kind: "hook",
          syncKey,
          entryId,
          canonicalCommand: safeCanonical,
          localizedCommand: safeLocalized,
          missingTarget: safeMissing,
          reason: report.reason ?? "executable not found",
        });
      }
      hookIndex += 1;
    }
    return kept;
  };

  if (Array.isArray(clone["hooks"])) {
    clone["hooks"] = filterArray(clone["hooks"] as unknown[], "hooks");
  }
  const hooksObj = clone["hooks"];
  if (hooksObj !== null && typeof hooksObj === "object" && !Array.isArray(hooksObj)) {
    const next: Record<string, unknown> = {};
    for (const [event, value] of Object.entries(hooksObj as Record<string, unknown>)) {
      if (Array.isArray(value)) {
        next[event] = filterArray(value, event);
      } else {
        next[event] = value;
      }
    }
    clone["hooks"] = next;
  }
  return clone;
}

function hookFingerprint(entry: HookEntry, ctx: MachinePathContext): string {
  const cmd = adaptTextPaths(entry.command ?? "", ctx, "toRemote");
  return cmd.trim().toLowerCase();
}

function mergeHookDocuments(
  remoteDoc: Record<string, unknown>,
  localDoc: Record<string, unknown>,
  ctx: MachinePathContext,
  probe: FileIoProbe
): Record<string, unknown> {
  const merged = JSON.parse(JSON.stringify(remoteDoc)) as Record<string, unknown>;

  const applyMergeOnArray = (
    remoteArr: unknown[],
    localArr: unknown[],
    _label: string
  ): unknown[] => {
    const localPortable = new Map<string, HookEntry>();
    for (const item of localArr) {
      if (!isHookEntry(item)) {
        continue;
      }
      const portableLocal: HookEntry = {
        ...item,
        command: adaptTextPaths(item.command!, ctx, "toRemote"),
      };
      localPortable.set(hookFingerprint(portableLocal, ctx), portableLocal);
    }
    const emittedRemoteFp = new Set<string>();
    const output: unknown[] = [];
    for (const item of remoteArr) {
      if (!isHookEntry(item)) {
        output.push(item);
        continue;
      }
      const fp = hookFingerprint(item, ctx);
      const localMatch = localPortable.get(fp);
      if (localMatch) {
        output.push(localMatch);
        emittedRemoteFp.add(fp);
        continue;
      }
      const satisfiable = hookCommandSatisfiable(
        adaptTextPaths(item.command!, ctx, "toLocal"),
        ctx,
        probe
      );
      if (!satisfiable) {
        output.push(item);
        emittedRemoteFp.add(fp);
      }
    }
    for (const [fp, item] of localPortable) {
      if (!emittedRemoteFp.has(fp)) {
        output.push(item);
      }
    }
    for (const item of localArr) {
      if (isHookEntry(item)) {
        continue;
      }
      const serialized = JSON.stringify(item);
      if (
        !output.some(
          (existing) => !isHookEntry(existing) && JSON.stringify(existing) === serialized
        )
      ) {
        output.push(item);
      }
    }
    return output;
  };

  if (Array.isArray(merged["hooks"]) || Array.isArray(localDoc["hooks"])) {
    merged["hooks"] = applyMergeOnArray(
      Array.isArray(merged["hooks"]) ? (merged["hooks"] as unknown[]) : [],
      Array.isArray(localDoc["hooks"]) ? (localDoc["hooks"] as unknown[]) : [],
      "hooks"
    );
  }

  const remoteHooks = merged["hooks"];
  const localHooks = localDoc["hooks"];
  if (
    remoteHooks !== null &&
    typeof remoteHooks === "object" &&
    !Array.isArray(remoteHooks) &&
    localHooks !== null &&
    typeof localHooks === "object" &&
    !Array.isArray(localHooks)
  ) {
    const next: Record<string, unknown> = { ...(remoteHooks as Record<string, unknown>) };
    for (const [event, localValue] of Object.entries(localHooks as Record<string, unknown>)) {
      const remoteValue = next[event];
      if (Array.isArray(localValue)) {
        next[event] = applyMergeOnArray(
          Array.isArray(remoteValue) ? remoteValue : [],
          localValue,
          event
        );
      } else if (localValue !== undefined) {
        next[event] = localValue;
      }
    }
    merged["hooks"] = next;
  }

  return merged;
}

export function canonicalizeMachinePaths(
  buf: Buffer,
  syncKey: string,
  roots?: SyncRoots,
  options?: { cloneBuf?: Buffer; probe?: FileIoProbe; platform?: NodeJS.Platform }
): Buffer {
  if (!isPortablePathAdaptationSyncKey(syncKey) || bufferLooksBinary(buf)) {
    return buf;
  }
  const ctx = buildMachinePathContext(options?.platform ?? process.platform, roots);
  const probe = options?.probe ?? defaultProbe;
  const adapt: PathStringAdapter = (value, direction) =>
    adaptTextPaths(value, ctx, direction);
  const text = buf.toString("utf8");
  const parsed = parseJsonObject(text);
  if (parsed) {
    if (isHookConfigSyncKey(syncKey)) {
      const localAdapted = adaptJsonValuePaths(parsed, ctx, "toRemote");
      let remoteDoc = localAdapted.value;
      let changed = localAdapted.changed;
      if (options?.cloneBuf) {
        const remoteParsed = parseJsonObject(options.cloneBuf.toString("utf8"));
        if (remoteParsed) {
          const expandedRemote = adaptJsonValuePaths(remoteParsed, ctx, "toRemote");
          remoteDoc = mergeHookDocuments(
            expandedRemote.value,
            localAdapted.value,
            ctx,
            probe
          );
          changed = true;
        }
      }
      if (!changed) {
        return buf;
      }
      return Buffer.from(stringifyPreserving(text, remoteDoc), "utf8");
    }
    if (isMcpConfigSyncKey(syncKey)) {
      const localAdapted = adaptJsonValuePaths(parsed, ctx, "toRemote");
      let remoteDoc = localAdapted.value;
      let changed = localAdapted.changed;
      if (options?.cloneBuf) {
        const remoteParsed = parseJsonObject(options.cloneBuf.toString("utf8"));
        if (remoteParsed) {
          const expandedRemote = adaptJsonValuePaths(remoteParsed, ctx, "toRemote");
          remoteDoc = mergeMcpDocuments(
            expandedRemote.value,
            localAdapted.value,
            ctx,
            probe,
            adapt
          );
          changed = true;
        }
      }
      if (!changed) {
        return buf;
      }
      return Buffer.from(stringifyPreserving(text, remoteDoc), "utf8");
    }
    const adapted = adaptJsonValuePaths(parsed, ctx, "toRemote");
    if (!adapted.changed) {
      return buf;
    }
    return Buffer.from(stringifyPreserving(text, adapted.value), "utf8");
  }
  return Buffer.from(adaptTextPaths(text, ctx, "toRemote"), "utf8");
}

export function localizeMachinePaths(
  buf: Buffer,
  syncKey: string,
  roots?: SyncRoots,
  options?: { probe?: FileIoProbe; platform?: NodeJS.Platform }
): { buf: Buffer; diagnostics: MachineAdaptDiagnostics } {
  const diagnostics = emptyMachineAdaptDiagnostics();
  if (!isPortablePathAdaptationSyncKey(syncKey) || bufferLooksBinary(buf)) {
    return { buf, diagnostics };
  }
  const ctx = buildMachinePathContext(options?.platform ?? process.platform, roots);
  const probe = options?.probe ?? defaultProbe;
  const adapt: PathStringAdapter = (value, direction) =>
    adaptTextPaths(value, ctx, direction);
  const text = buf.toString("utf8");
  const parsed = parseJsonObject(text);
  if (parsed) {
    const pathAdapted = adaptJsonValuePaths(parsed, ctx, "toLocal");
    let doc = pathAdapted.value;
    let changed = pathAdapted.changed;
    if (isHookConfigSyncKey(syncKey)) {
      const skippedBefore = diagnostics.skippedHooks.length;
      const beforeHooks = JSON.stringify(doc);
      const filtered = filterHookDocument(
        doc,
        syncKey,
        ctx,
        probe,
        diagnostics.skippedHooks,
        diagnostics.missingTools
      );
      if (JSON.stringify(filtered) !== beforeHooks) {
        doc = filtered;
        changed = true;
      }
      if (diagnostics.skippedHooks.length > skippedBefore) {
        logDiagnostics(syncKey, diagnostics);
      }
    }
    if (isMcpConfigSyncKey(syncKey)) {
      const skippedBefore = diagnostics.skippedMcpServers.length;
      const beforeMcp = JSON.stringify(doc);
      const filtered = filterMcpDocument(
        doc,
        syncKey,
        ctx,
        probe,
        diagnostics.skippedMcpServers,
        diagnostics.missingTools,
        adapt
      );
      if (JSON.stringify(filtered) !== beforeMcp) {
        doc = filtered;
        changed = true;
      }
      if (diagnostics.skippedMcpServers.length > skippedBefore) {
        logDiagnostics(syncKey, diagnostics);
      }
    }
    if (!changed) {
      return { buf, diagnostics };
    }
    return { buf: Buffer.from(stringifyPreserving(text, doc), "utf8"), diagnostics };
  }
  const adapted = adaptTextPaths(text, ctx, "toLocal");
  if (adapted !== text) {
    diagnostics.adaptedPaths += 1;
  }
  return { buf: Buffer.from(adapted, "utf8"), diagnostics };
}

function logDiagnostics(syncKey: string, diagnostics: MachineAdaptDiagnostics): void {
  try {
    const logger = getLogger();
    for (const line of [...diagnostics.skippedHooks, ...diagnostics.skippedMcpServers]) {
      logger.appendLine(
        `[${new Date().toISOString()}] Machine adapt (${syncKey}): ${line}`
      );
    }
  } catch {
    // logging must not break sync
  }
}

/** Exported for tests: adapt one path's literal spellings. */
export function adaptPathStringForTests(
  value: string,
  ctx: MachinePathContext,
  direction: "toRemote" | "toLocal"
): string {
  return adaptTextPaths(value, ctx, direction);
}

export function machinePathVariantsForTests(absPath: string): string[] {
  return pathLiteralVariants(absPath);
}