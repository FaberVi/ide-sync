import * as fs from "node:fs";
import * as path from "node:path";
import { getLogger } from "./diagnostics.js";
import {
  buildMachinePathContext,
  pathLiteralVariants,
  type MachinePathContext,
  MACHINE_PATH_PLACEHOLDERS,
} from "./machine-path-context.js";
import type { SyncRoots } from "./paths.js";

export type MachineAdaptDiagnostics = {
  skippedHooks: string[];
  adaptedPaths: number;
};

export type FileIoProbe = {
  existsSync: (absPath: string) => boolean;
  pathInPath: (commandName: string) => boolean;
};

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

function isHookConfigSyncKey(syncKey: string): boolean {
  const file = syncKey.split("/").pop()?.toLowerCase();
  return file === "hooks.json" || file === "hooks.v1.json";
}

function bufferLooksBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

function replaceLiteralsWithPlaceholders(text: string, ctx: MachinePathContext): string {
  let out = normalizeSlashyPathText(text);
  for (const { literal, placeholder } of ctx.literalToPlaceholder) {
    if (literal.length < 3) {
      continue;
    }
    if (out.includes(literal)) {
      out = out.split(literal).join(placeholder);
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

function adaptForeignProfilePaths(text: string, ctx: MachinePathContext): string {
  let out = normalizeSlashyPathText(text);
  const currentUser = ctx.username;
  if (ctx.platform === "win32") {
    out = out.replace(
      /([A-Za-z]:)[/\\]Users[/\\]([^/\\"'`\s]+)/gi,
      (match, drive: string, user: string) => {
        if (user.toLowerCase() === currentUser.toLowerCase()) {
          return match;
        }
        const idx = match.toLowerCase().indexOf("/users/");
        const sep = match.includes("\\") ? "\\" : "/";
        const suffix = match.slice(match.indexOf(user) + user.length);
        return `${drive}${sep}Users${sep}${currentUser}${suffix}`;
      }
    );
  }
  out = out.replace(/\/Users\/([^/"'`\s]+)\//g, (match, user: string) => {
    if (user === currentUser) {
      return match;
    }
    return `/Users/${currentUser}/`;
  });
  out = out.replace(/\/home\/([^/"'`\s]+)\//g, (match, user: string) => {
    if (user === currentUser) {
      return match;
    }
    return `/home/${currentUser}/`;
  });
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
  out = out.replace(
    /([A-Za-z]:)([/\\])Users\2([^/\\"'`\s]+)/gi,
    (_match, _drive: string, _sep: string, user: string, offset: number, whole: string) => {
      const suffixStart = whole.indexOf(user, offset) + user.length;
      const suffix = whole.slice(suffixStart);
      return ph + suffix;
    }
  );
  out = out.replace(/\/Users\/([^/"'`\s]+)/g, (match, user: string) => {
    const suffix = match.slice(match.indexOf(user) + user.length);
    return ph + suffix;
  });
  out = out.replace(/\/home\/([^/"'`\s]+)/g, (match, user: string) => {
    const suffix = match.slice(match.indexOf(user) + user.length);
    return ph + suffix;
  });
  return out;
}

function adaptTextPaths(text: string, ctx: MachinePathContext, direction: "toRemote" | "toLocal"): string {
  let out = text;
  if (direction === "toRemote") {
    out = replaceLiteralsWithPlaceholders(out, ctx);
    out = profilePrefixToPlaceholder(out, ctx);
  } else {
    out = expandPlaceholders(out, ctx);
    out = adaptForeignProfilePaths(out, ctx);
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
  if (t.includes(MACHINE_PATH_PLACEHOLDERS.home)) {
    return true;
  }
  if (/^[A-Za-z]:[\\/]/.test(t) || /^[A-Za-z]:\/[^/]/.test(t)) {
    return true;
  }
  if (t.startsWith("\\\\")) {
    return true;
  }
  if (t.startsWith("/") && !t.startsWith("//")) {
    return true;
  }
  if (t.startsWith("/Users/") || t.startsWith("/home/")) {
    return true;
  }
  if (t.includes("/.cursor/") || t.includes("\\.cursor\\")) {
    return true;
  }
  if (t.includes("AppData")) {
    return true;
  }
  return false;
}

function adaptJsonValuePaths(
  obj: Record<string, unknown>,
  ctx: MachinePathContext,
  direction: "toRemote" | "toLocal"
): { value: Record<string, unknown>; changed: boolean } {
  let changed = false;
  const value = walkJsonStrings(obj, (s) => {
    if (!looksLikeAbsolutePath(s) && !s.includes("${ideSync:")) {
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
  const body = JSON.stringify(obj, null, indent);
  return text.endsWith("\n") ? `${body}\n` : body;
}

function splitCommandLine(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let quoteChar = "";
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if ((ch === '"' || ch === "'") && (quoteChar === "" || quoteChar === ch)) {
      if (inQuotes && quoteChar === ch) {
        inQuotes = false;
        quoteChar = "";
      } else if (!inQuotes) {
        inQuotes = true;
        quoteChar = ch;
      }
      current += ch;
      continue;
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (current.length > 0) {
        parts.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    parts.push(current);
  }
  return parts;
}

function stripQuotes(token: string): string {
  const t = token.trim();
  if (
    (t.startsWith('"') && t.endsWith('"')) ||
    (t.startsWith("'") && t.endsWith("'"))
  ) {
    return t.slice(1, -1);
  }
  return t;
}

function pathLikeToken(token: string): boolean {
  const t = stripQuotes(token);
  return looksLikeAbsolutePath(t) || t.includes("/") || t.includes("\\");
}

export function hookCommandSatisfiable(
  command: string,
  ctx: MachinePathContext,
  probe: FileIoProbe = defaultProbe
): boolean {
  const localized = adaptTextPaths(command, ctx, "toLocal");
  const parts = splitCommandLine(localized);
  if (parts.length === 0) {
    return false;
  }
  const exe = stripQuotes(parts[0]!);
  if (pathLikeToken(parts[0]!)) {
    if (!probe.existsSync(exe)) {
      return false;
    }
  } else if (!probe.pathInPath(exe)) {
    return false;
  }
  for (let i = 1; i < parts.length; i += 1) {
    const token = stripQuotes(parts[i]!);
    if (!pathLikeToken(parts[i]!)) {
      continue;
    }
    if (!probe.existsSync(token)) {
      return false;
    }
  }
  return true;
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
  ctx: MachinePathContext,
  probe: FileIoProbe,
  diagnostics: string[]
): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
  const filterArray = (arr: unknown[], label: string): unknown[] => {
    const kept: unknown[] = [];
    for (const item of arr) {
      if (!isHookEntry(item)) {
        kept.push(item);
        continue;
      }
      if (hookCommandSatisfiable(item.command!, ctx, probe)) {
        kept.push(item);
      } else {
        diagnostics.push(`Skipped hook (${label}): ${item.command}`);
      }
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
    label: string
  ): unknown[] => {
    const byFp = new Map<string, HookEntry>();
    const passthrough: unknown[] = [];
    for (const item of remoteArr) {
      if (isHookEntry(item)) {
        byFp.set(hookFingerprint(item, ctx), item);
      } else {
        passthrough.push(item);
      }
    }
    const localFps = new Set<string>();
    for (const item of localArr) {
      if (!isHookEntry(item)) {
        continue;
      }
      const portableLocal: HookEntry = {
        ...item,
        command: adaptTextPaths(item.command!, ctx, "toRemote"),
      };
      const fp = hookFingerprint(portableLocal, ctx);
      localFps.add(fp);
      byFp.set(fp, portableLocal);
    }
    for (const fp of [...byFp.keys()]) {
      if (localFps.has(fp)) {
        continue;
      }
      const item = byFp.get(fp)!;
      const satisfiable = hookCommandSatisfiable(
        adaptTextPaths(item.command!, ctx, "toLocal"),
        ctx,
        probe
      );
      if (satisfiable) {
        byFp.delete(fp);
      }
    }
    return [...passthrough, ...byFp.values()];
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
            options.probe ?? defaultProbe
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
  const diagnostics: MachineAdaptDiagnostics = { skippedHooks: [], adaptedPaths: 0 };
  if (!isPortablePathAdaptationSyncKey(syncKey) || bufferLooksBinary(buf)) {
    return { buf, diagnostics };
  }
  const ctx = buildMachinePathContext(options?.platform ?? process.platform, roots);
  const probe = options?.probe ?? defaultProbe;
  const text = buf.toString("utf8");
  const parsed = parseJsonObject(text);
  if (parsed) {
    const pathAdapted = adaptJsonValuePaths(parsed, ctx, "toLocal");
    let doc = pathAdapted.value;
    let changed = pathAdapted.changed;
    if (isHookConfigSyncKey(syncKey)) {
      const skippedBefore = diagnostics.skippedHooks.length;
      const beforeHooks = JSON.stringify(doc);
      const filtered = filterHookDocument(doc, ctx, probe, diagnostics.skippedHooks);
      if (JSON.stringify(filtered) !== beforeHooks) {
        doc = filtered;
        changed = true;
      }
      if (diagnostics.skippedHooks.length > skippedBefore) {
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
    for (const line of diagnostics.skippedHooks) {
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