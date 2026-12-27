import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { getLogger } from "./diagnostics.js";
import { removePathWithRetry } from "./remove-path-with-retry.js";
import { t } from "./sidebar/i18n.js";
import { activeHostKind } from "./host-profile.js";
import { productNameForHostKind } from "./product-display.js";
import {
  LOCK_QUERY_MARKER,
  LOCK_QUERY_SCRIPT,
  parseLockQueryStdout,
} from "./windows-lock-query-script.js";

const execFileAsync = promisify(execFile);

const LOCK_MESSAGE_RE = /in use|being used|locked|sharing violation|another (process|program)/i;

export function isPathLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EBUSY") {
    return true;
  }
  // EPERM/EACCES alone usually mean plain permission denial, not a lock;
  // ENOTEMPTY (rmdir of a non-empty directory) is never a lock. Only the
  // lock-flavored messages qualify for the force-stop flow.
  if (code === "EPERM" || code === "EACCES") {
    const msg = err instanceof Error ? err.message : String(err);
    return LOCK_MESSAGE_RE.test(msg);
  }
  if (code) {
    return false;
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes("busy") || LOCK_MESSAGE_RE.test(msg);
}

type LockRecoveryChoice = "retry" | "cancel" | "force";

export interface LockingProcess {
  pid: number;
  name: string;
  path: string;
  /** Restart Manager application type. 1000 is RmCritical and is never closed. */
  appType?: number;
}

/** Restart Manager `RmCritical`: shutting these down can take the machine with them. */
export const RESTART_MANAGER_CRITICAL_APP = 1000;

const HOST_PROCESS_NAMES = new Set([
  "cursor",
  "grok",
  "grok-build",
  "grok build",
  "code",
  "code-insiders",
  "code - insiders",
  "devin",
  "devin desktop",
  "windsurf",
  "antigravity",
  "antigravity ide",
  "antigravity-ide",
  // Antigravity's agent hub backend (`~/.gemini/bin/agy.exe`) holds agent
  // config open; treat it like the host instead of force-closing it.
  "agy",
]);

const CRITICAL_PROCESS_NAMES = new Set([
  "system",
  "idle",
  "registry",
  "secure system",
  "memory compression",
  "csrss",
  "wininit",
  "winlogon",
  "logonui",
  "explorer",
  "lsass",
  "lsaiso",
  "services",
  "smss",
  "dwm",
  "fontdrvhost",
  "svchost",
]);

function processKey(name: string): string {
  return name.trim().toLowerCase().replace(/\.exe$/, "");
}

const ELECTRON_HELPER_SUFFIXES = new Set(["helper", "renderer", "gpu", "utility", "crashpad"]);
// Host name prefixes in normalized (space-joined) token form.
const HOST_NAME_PREFIXES_SPACED = new Set([
  "cursor",
  "grok",
  "grok build",
  "devin",
  "devin desktop",
  "windsurf",
  "antigravity",
  "antigravity ide",
  "code",
]);

/** Grok Build / Cursor and VS Code stay open. Match the executable, not a name that merely contains "cursor". */
export function isHostIdeProcess(name: string, executablePath: string): boolean {
  const candidates = [name, executablePath ? path.win32.basename(executablePath) : ""];
  return candidates.some((candidate) => {
    const key = processKey(candidate);
    if (HOST_PROCESS_NAMES.has(key)) {
      return true;
    }
    // Electron child processes ("Cursor Helper", "Grok-Build Helper
    // (GPU)", "Antigravity IDE Helper", "Code - Insiders Helper") must
    // stay protected too. Rule: some token after a known host prefix is
    // an Electron helper suffix. Tokenize on any whitespace run so
    // multi-word product names ("grok build", "antigravity ide",
    // "devin desktop") and stray "-" tokens don't break the match.
    // Any OTHER second word stays stoppable ("cursor-agent", "Code
    // Writer" are not the IDE).
    const tokens = key
      .replace(/-/g, " ")
      .split(/\s+/)
      .filter((token) => token.length > 0 && token !== "-");
    const helperIdx = tokens.findIndex((token) => ELECTRON_HELPER_SUFFIXES.has(token));
    if (helperIdx <= 0) {
      return false;
    }
    const prefixPart = tokens.slice(0, helperIdx).join(" ");
    return HOST_NAME_PREFIXES_SPACED.has(prefixPart);
  });
}

function normalizeExePathForCompare(p: string): string {
  let normalized = p.trim();
  if (normalized.startsWith("\\\\?\\")) {
    normalized = normalized.slice(4);
  }
  try {
    normalized = fs.realpathSync.native(normalized);
  } catch {
    // Unresolvable path spelling: lexical resolve below still applies.
  }
  return path.resolve(normalized).toLowerCase();
}

function isCriticalProcess(proc: LockingProcess): boolean {
  const keys = [processKey(proc.name)];
  if (proc.path) {
    keys.push(processKey(path.win32.basename(proc.path)));
  }
  return keys.some((key) => CRITICAL_PROCESS_NAMES.has(key));
}

/**
 * Refuses a drive root, a very short path, and the user profile so a bad target
 * cannot scan the whole disk.
 */
function pathRulesForLockTarget(targetPath: string): {
  plat: typeof path.posix | typeof path.win32;
  home: string;
} {
  const normalized = targetPath.trim();
  const win32Spelling =
    /^[A-Za-z]:/.test(normalized) ||
    /^\\\\/.test(normalized.replace(/\//g, "\\"));
  const plat = win32Spelling ? path.win32 : path;
  const resolvedHome =
    plat === path.win32
      ? (() => {
          const fromEnv = process.env.USERPROFILE;
          if (fromEnv && path.win32.isAbsolute(fromEnv)) {
            return path.win32.resolve(fromEnv);
          }
          return path.win32.resolve(os.homedir());
        })()
      : path.resolve(os.homedir());
  return { plat, home: resolvedHome };
}

export function isSafeLockReleaseTarget(targetPath: string): boolean {
  const { plat, home } = pathRulesForLockTarget(targetPath);
  const resolved = plat.resolve(targetPath);
  const root = plat.parse(resolved).root;
  if (!root || resolved.toLowerCase() === root.toLowerCase()) {
    return false;
  }
  const parts = plat.relative(root, resolved).split(plat.sep).filter(Boolean);
  if (parts.length < 3) {
    return false;
  }
  if (resolved.toLowerCase() === home.toLowerCase()) {
    return false;
  }
  // The lexical home check is bypassable through a junction alias
  // (C:\link-to-home\file). Compare realpaths when the target exists.
  try {
    const realTarget = fs.realpathSync(resolved);
    const realHome = fs.realpathSync(home);
    if (realTarget.toLowerCase() === realHome.toLowerCase()) {
      return false;
    }
  } catch {
    // Target may not exist (delete race): lexical checks already applied.
  }
  return true;
}

export function selectStoppableLockers(
  processes: readonly LockingProcess[],
  protectedIds: readonly number[]
): LockingProcess[] {
  const protectedSet = new Set(protectedIds);
  const selected: LockingProcess[] = [];
  const seen = new Set<number>();
  for (const proc of processes) {
    if (
      !Number.isInteger(proc.pid) ||
      proc.pid <= 4 ||
      seen.has(proc.pid) ||
      protectedSet.has(proc.pid) ||
      proc.appType === RESTART_MANAGER_CRITICAL_APP
    ) {
      continue;
    }
    seen.add(proc.pid);
    if (isHostIdeProcess(proc.name, proc.path) || isCriticalProcess(proc)) {
      continue;
    }
    selected.push(proc);
  }
  return selected;
}

function sameProcessImage(expected: LockingProcess, liveName: string): boolean {
  const liveKey = processKey(liveName);
  const expectedKeys = [processKey(expected.name)];
  if (expected.path) {
    expectedKeys.push(processKey(path.win32.basename(expected.path)));
  }
  return expectedKeys.includes(liveKey);
}

function protectedProcessIds(): number[] {
  const ids = [process.pid];
  if (process.ppid) {
    ids.push(process.ppid);
  }
  return ids;
}

async function listWindowsProcessesUsingPath(absPath: string): Promise<LockingProcess[]> {
  if (process.platform !== "win32" || !isSafeLockReleaseTarget(absPath)) {
    return [];
  }
  let stdout = "";
  let detail = "";
  try {
    const result = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", LOCK_QUERY_SCRIPT],
      {
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        timeout: 20_000,
        env: { ...process.env, CURSOR_SYNC_LOCK_PATH: path.resolve(absPath) },
      }
    );
    stdout = result.stdout ?? "";
    detail = (result.stderr ?? "").trim();
  } catch (err) {
    const failed = err as { stdout?: string; stderr?: string; message?: string };
    stdout = failed.stdout ?? "";
    detail = (failed.stderr || failed.message || String(err)).trim();
  }

  if (!stdout.includes(LOCK_QUERY_MARKER)) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] path-lock-recovery could not list processes locking ${absPath}: ${detail || "no LOCKS_JSON"}`
    );
    return [];
  }
  return parseLockQueryStdout(stdout);
}

async function readLiveProcessName(pid: number): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "tasklist.exe",
      ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
      { windowsHide: true, timeout: 10_000 }
    );
    for (const line of stdout.split(/\r?\n/)) {
      const match = line.trim().match(/^"([^"]*)","(\d+)"/);
      if (match && Number(match[2]) === pid) {
        return match[1];
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().appendLine(
      `[${new Date().toISOString()}] path-lock-recovery tasklist failed pid=${pid}: ${msg}`
    );
  }
  return undefined;
}

async function readLiveProcessExecutablePath(pid: number): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `(Get-Process -Id ${pid} -ErrorAction Stop).Path`,
      ],
      { windowsHide: true, timeout: 10_000 }
    );
    const out = stdout.trim();
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

async function stopWindowsProcesses(
  processes: LockingProcess[]
): Promise<{ stopped: string[]; stoppedPids: number[]; failedPids: number[] }> {
  const stopped: string[] = [];
  const stoppedPids: number[] = [];
  const failedPids: number[] = [];
  for (const proc of processes) {
    const liveName = await readLiveProcessName(proc.pid);
    if (!liveName || !sameProcessImage(proc, liveName)) {
      getLogger().appendLine(
        `[${new Date().toISOString()}] path-lock-recovery skipped pid=${proc.pid}: process image changed`
      );
      continue;
    }
    // Name-only verification cannot tell a reused PID running the same
    // image name (e.g. another node.exe) from the original locker. The
    // kill gate is fail-closed on identity: require the live executable
    // path. When Restart Manager gave us the path it must match exactly;
    // when it did not, the live path must still carry the same image
    // name. An unverifiable live path skips the kill entirely.
    const livePath = await readLiveProcessExecutablePath(proc.pid);
    if (!livePath) {
      // Fail closed even when Restart Manager supplied a path: a reused
      // PID with the same image name must never be killed on the scan-time
      // path alone. (Protected processes with an empty .Path simply stay
      // unkillable here; the prompt flow tells the user to close them.)
      getLogger().appendLine(
        `[${new Date().toISOString()}] path-lock-recovery skipped pid=${proc.pid}: live executable path unverifiable`
      );
      continue;
    }
    const effectivePath = livePath;
    if (proc.path && livePath) {
      if (normalizeExePathForCompare(livePath) !== normalizeExePathForCompare(proc.path)) {
        getLogger().appendLine(
          `[${new Date().toISOString()}] path-lock-recovery skipped pid=${proc.pid}: executable path changed (${livePath})`
        );
        continue;
      }
    } else if (!proc.path && livePath && processKey(path.win32.basename(livePath)) !== processKey(liveName)) {
      getLogger().appendLine(
        `[${new Date().toISOString()}] path-lock-recovery skipped pid=${proc.pid}: live executable does not match image name`
      );
      continue;
    }
    const stillStoppable = selectStoppableLockers(
      [{ ...proc, name: liveName, path: effectivePath }],
      protectedProcessIds()
    );
    if (stillStoppable.length !== 1) {
      getLogger().appendLine(
        `[${new Date().toISOString()}] path-lock-recovery skipped pid=${proc.pid}: no longer stoppable at re-check (host/critical/filter)`
      );
      continue;
    }
    try {
      await execFileAsync("taskkill", ["/F", "/PID", String(proc.pid)], {
        windowsHide: true,
        timeout: 15_000,
      });
      const label = proc.name || path.win32.basename(proc.path) || String(proc.pid);
      stopped.push(`${label} (${proc.pid})`);
      stoppedPids.push(proc.pid);
      getLogger().appendLine(
        `[${new Date().toISOString()}] path-lock-recovery stopped ${label} pid=${proc.pid}`
      );
    } catch (err) {
      failedPids.push(proc.pid);
      const msg = err instanceof Error ? err.message : String(err);
      getLogger().appendLine(
        `[${new Date().toISOString()}] path-lock-recovery taskkill failed pid=${proc.pid}: ${msg}`
      );
    }
  }
  return { stopped, stoppedPids, failedPids };
}

async function promptForceStopProcesses(
  absPath: string,
  processes: Array<{ pid: number; name: string }>
): Promise<boolean> {
  const list = processes.map((p) => `${p.name} (${p.pid})`).join(", ");
  const choice = await vscode.window.showWarningMessage(
    t("pathLockForceConfirm", {
      path: absPath,
      processes: list,
      product: productNameForHostKind(activeHostKind()),
    }),
    { modal: true },
    t("pathLockForceProceed"),
    t("pathLockCancel")
  );
  return choice === t("pathLockForceProceed");
}

async function promptPathLockRecovery(absPath: string): Promise<LockRecoveryChoice> {
  const displayPath = absPath;
  const choice = await vscode.window.showWarningMessage(
    t("pathLockBlocked", { path: displayPath }),
    { modal: true },
    t("pathLockForce"),
    t("pathLockRetry"),
    t("pathLockCancel")
  );
  if (choice === t("pathLockForce")) {
    return "force";
  }
  if (choice === t("pathLockRetry")) {
    return "retry";
  }
  return "cancel";
}

async function forceUnlockPath(absPath: string): Promise<void> {
  if (process.platform !== "win32") {
    void vscode.window.showInformationMessage(t("pathLockForceUnsupported"));
    return;
  }
  const candidates = selectStoppableLockers(
    await listWindowsProcessesUsingPath(absPath),
    protectedProcessIds()
  );
  if (candidates.length === 0) {
    if (!isSafeLockReleaseTarget(absPath)) {
      // The scan was refused up front (too shallow / drive root / home):
      // "no processes found" would be a lie here.
      void vscode.window.showInformationMessage(t("pathLockTargetTooShallow"));
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      t("pathLockNoExternalProcess", {
        path: absPath,
        product: productNameForHostKind(activeHostKind()),
      }),
      { modal: true },
      t("pathLockReloadWindow"),
      t("pathLockCancel")
    );
    if (choice === t("pathLockReloadWindow")) {
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
    }
    return;
  }
  const proceed = await promptForceStopProcesses(absPath, candidates);
  if (!proceed) {
    return;
  }
  const { stopped } = await stopWindowsProcesses(candidates);
  if (stopped.length === 0) {
    void vscode.window.showWarningMessage(t("pathLockStopFailed"));
    return;
  }
  void vscode.window.showInformationMessage(
    t("pathLockStopped", { processes: stopped.join(", ") })
  );
}

const MAX_FAILED_KILLS_PER_PID = 2;

interface LockKillTracker {
  stopped: Set<number>;
  failures: Map<number, number>;
}

async function stopExternalLockers(
  absPath: string,
  tracker: LockKillTracker,
  consent: { granted: boolean }
): Promise<string[]> {
  if (process.platform !== "win32") {
    return [];
  }
  const fresh = selectStoppableLockers(
    await listWindowsProcessesUsingPath(absPath),
    protectedProcessIds()
  ).filter(
    (proc) =>
      !tracker.stopped.has(proc.pid) &&
      (tracker.failures.get(proc.pid) ?? 0) < MAX_FAILED_KILLS_PER_PID
  );
  if (fresh.length === 0) {
    return [];
  }
  // Never kill a process on the automatic path without asking first.
  // Consent is asked once per removal call and covers later rounds of
  // that same call; a refusal falls through to the manual prompt flow.
  if (!consent.granted) {
    const proceed = await promptForceStopProcesses(absPath, fresh);
    if (!proceed) {
      return [];
    }
    consent.granted = true;
  }
  const { stopped, stoppedPids, failedPids } = await stopWindowsProcesses(fresh);
  // Stopped PIDs are done; failed PIDs are retried only up to a per-PID
  // cap so an unkillable process cannot burn every round's taskkill.
  for (const pid of stoppedPids) {
    tracker.stopped.add(pid);
  }
  for (const pid of failedPids) {
    tracker.failures.set(pid, (tracker.failures.get(pid) ?? 0) + 1);
  }
  return stopped;
}

/**
 * Delete path. On Windows, processes that have the path open are closed
 * (never Cursor, VS Code, or this extension host) and the delete is retried.
 * If nothing else can be closed, the user can retry or reload the window.
 */
const MAX_LOCK_RECOVERY_ROUNDS = 3;
const MAX_LOCK_ATTEMPTS = 10;

export async function removePathResolvingLocks(
  absPath: string,
  options: { recursive?: boolean; emptyDir?: boolean } = {}
): Promise<void> {
  const tracker: LockKillTracker = { stopped: new Set<number>(), failures: new Map() };
  const consent = { granted: false };
  let promptRounds = 0;
  let attempts = 0;
  for (;;) {
    attempts += 1;
    if (attempts > MAX_LOCK_ATTEMPTS) {
      throw new Error(
        `Giving up removing locked path after ${MAX_LOCK_ATTEMPTS} attempts: ${absPath}`
      );
    }
    try {
      await removePathWithRetry(absPath, options);
      return;
    } catch (err) {
      if (!isPathLockError(err)) {
        throw err;
      }
      const stopped = await stopExternalLockers(absPath, tracker, consent);
      if (stopped.length > 0) {
        void vscode.window.showInformationMessage(
          t("pathLockStopped", { processes: stopped.join(", ") })
        );
        continue;
      }
      promptRounds += 1;
      if (promptRounds > MAX_LOCK_RECOVERY_ROUNDS) {
        // Bounded: an unclosable lock (e.g. the host itself) must end in
        // an error the caller can surface, not an endless prompt loop.
        getLogger().appendLine(
          `[${new Date().toISOString()}] path-lock-recovery giving up on ${absPath} after ${MAX_LOCK_RECOVERY_ROUNDS} forced rounds`
        );
        throw err;
      }
      const choice = await promptPathLockRecovery(absPath);
      if (choice === "cancel") {
        throw err;
      }
      if (choice === "force") {
        await forceUnlockPath(absPath);
      }
    }
  }
}
