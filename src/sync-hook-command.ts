import * as path from "node:path";
import type { MachinePathContext } from "./machine-path-context.js";
export type FileIoProbe = {
  existsSync: (absPath: string) => boolean;
  pathInPath: (commandName: string) => boolean;
};

/** Flags whose following argument is a directory path that may not exist yet on first run. */
const OPTIONAL_DIR_FLAG =
  /^--(?:data-dir|data_dir|log-dir|cache-dir|config-dir|output-dir|storage-dir|db-path|state-dir)$/i;

const SCRIPT_INTERPRETERS = new Set(
  [
    "node",
    "nodejs",
    "python",
    "python3",
    "pwsh",
    "powershell",
    "py",
    "bash",
    "sh",
    "zsh",
  ].map((s) => s.toLowerCase())
);

const SCRIPT_EXTENSIONS = /\.(js|mjs|cjs|ts|tsx|jsx|py|ps1|sh|bat|cmd)$/i;

export function splitCommandLine(command: string): string[] {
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

export function stripQuotes(token: string): string {
  const t = token.trim();
  if (
    (t.startsWith('"') && t.endsWith('"')) ||
    (t.startsWith("'") && t.endsWith("'"))
  ) {
    return t.slice(1, -1);
  }
  return t;
}

function isWindowsPathLike(token: string): boolean {
  return /^[A-Za-z]:[/\\]/.test(token) || token.startsWith("\\\\");
}

function isPathLikeToken(token: string): boolean {
  const t = stripQuotes(token);
  if (t.startsWith("./") || t.startsWith(".\\") || t.startsWith("../") || t.startsWith("..\\")) {
    return true;
  }
  if (isWindowsPathLike(t)) {
    return true;
  }
  if (t.startsWith("/") && !t.startsWith("//")) {
    return true;
  }
  if (t.includes("/") || t.includes("\\")) {
    return true;
  }
  return false;
}

function resolveHookFilesystemPath(raw: string, ctx: MachinePathContext): string {
  const t = stripQuotes(raw);
  const platPath = ctx.platform === "win32" ? path.win32 : path.posix;
  if (platPath.isAbsolute(t)) {
    return platPath.normalize(t);
  }
  const base = ctx.cursor || ctx.home;
  return platPath.normalize(platPath.join(base, t));
}

function interpreterBaseName(exe: string): string {
  const base = path.win32.basename(exe.replace(/"/g, ""));
  const dot = base.lastIndexOf(".");
  return (dot >= 0 ? base.slice(0, dot) : base).toLowerCase();
}

/**
 * Paths that must exist for a hook command to be considered runnable locally.
 * Does not require data-directory flag arguments or other optional dirs to exist.
 */
/** `command` must already be localized for this machine (profile paths expanded). */
export function hookFilesystemDependencies(
  localizedCommand: string,
  ctx: MachinePathContext
): string[] {
  const parts = splitCommandLine(localizedCommand);
  if (parts.length === 0) {
    return [];
  }
  const required: string[] = [];
  const exeRaw = parts[0]!;
  const exe = stripQuotes(exeRaw);
  const exeInterp = interpreterBaseName(exe);

  if (isPathLikeToken(exeRaw)) {
    required.push(resolveHookFilesystemPath(exe, ctx));
  }

  let i = 1;
  const interp =
    exeInterp === "cmd" || exeInterp === "cmd.exe"
      ? "cmd"
      : SCRIPT_INTERPRETERS.has(exeInterp)
        ? exeInterp
        : undefined;

  if (interp === "cmd") {
    while (i < parts.length) {
      const t = stripQuotes(parts[i]!).toLowerCase();
      if (t === "/c" || t === "/k") {
        i += 1;
        if (i < parts.length && isPathLikeToken(parts[i]!)) {
          required.push(resolveHookFilesystemPath(stripQuotes(parts[i]!), ctx));
        }
        break;
      }
      i += 1;
    }
    return required;
  }

  if (interp === "powershell" || interp === "pwsh") {
    while (i < parts.length) {
      const t = stripQuotes(parts[i]!);
      if (t === "-File" || t === "-file") {
        i += 1;
        if (i < parts.length) {
          required.push(resolveHookFilesystemPath(stripQuotes(parts[i]!), ctx));
        }
        break;
      }
      i += 1;
    }
    return required;
  }

  if (interp !== undefined) {
    while (i < parts.length) {
      const raw = parts[i]!;
      const token = stripQuotes(raw);
      if (token.startsWith("-") && !isPathLikeToken(raw)) {
        if (OPTIONAL_DIR_FLAG.test(token)) {
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      if (SCRIPT_EXTENSIONS.test(token) || isPathLikeToken(raw)) {
        required.push(resolveHookFilesystemPath(token, ctx));
        break;
      }
      i += 1;
    }
    return required;
  }

  // Bare executable with arguments: only the executable must exist; optional dir flags skipped.
  while (i < parts.length) {
    const token = stripQuotes(parts[i]!);
    if (token.startsWith("-")) {
      if (OPTIONAL_DIR_FLAG.test(token) && i + 1 < parts.length) {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    i += 1;
  }

  return required;
}

export function hookCommandNeedsPathOnPath(localizedCommand: string): string | undefined {
  const parts = splitCommandLine(localizedCommand);
  if (parts.length === 0) {
    return undefined;
  }
  const exeRaw = parts[0]!;
  const exe = stripQuotes(exeRaw);
  if (isPathLikeToken(exeRaw)) {
    return undefined;
  }
  return exe;
}

export function hookCommandSatisfiableWithContext(
  localizedCommand: string,
  ctx: MachinePathContext,
  probe: FileIoProbe
): boolean {
  const pathExe = hookCommandNeedsPathOnPath(localizedCommand);
  if (pathExe !== undefined && !probe.pathInPath(pathExe)) {
    return false;
  }
  const deps = hookFilesystemDependencies(localizedCommand, ctx);
  for (const dep of deps) {
    if (!probe.existsSync(dep)) {
      return false;
    }
  }
  if (pathExe === undefined && deps.length === 0) {
    const parts = splitCommandLine(localizedCommand);
    const exe = stripQuotes(parts[0] ?? "");
    if (parts.length > 0 && !isPathLikeToken(parts[0]!) && !probe.pathInPath(exe)) {
      return false;
    }
  }
  return true;
}