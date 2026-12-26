import * as os from "node:os";
import * as path from "node:path";
import { isUsableHomePath } from "./home-path.js";
import { resolveSyncRoots, type SyncRoots } from "./paths.js";
import { resolveDevinLayout } from "./host-profile.js";
import { resolveAntigravityLayout } from "./host-antigravity.js";

/** Portable tokens stored in the sync repository (round-trip stable). */
export const MACHINE_PATH_PLACEHOLDERS = {
  home: "${ideSync:home}",
  userProfile: "${ideSync:userProfile}",
  appData: "${ideSync:appdata}",
  localAppData: "${ideSync:localAppData}",
  cursor: "${ideSync:cursor}",
  cursorUser: "${ideSync:cursorUser}",
  devinAgent: "${ideSync:devinAgent}",
  dotDevin: "${ideSync:dotDevin}",
  dotAgents: "${ideSync:dotAgents}",
  geminiConfig: "${ideSync:geminiConfig}",
  geminiRoot: "${ideSync:geminiRoot}",
  codeium: "${ideSync:codeium}",
} as const;

export type MachinePathContext = {
  platform: NodeJS.Platform;
  home: string;
  userProfile: string;
  appData: string;
  localAppData: string;
  cursor: string;
  cursorUser: string;
  devinAgent: string;
  dotDevin: string;
  dotAgents: string;
  geminiConfig: string;
  geminiRoot: string;
  codeium: string;
  username: string;
  /** Longest-first literal spellings → placeholder token. */
  literalToPlaceholder: Array<{ literal: string; placeholder: string }>;
  /** Placeholder token → primary literal for this machine. */
  placeholderToLiteral: Record<string, string>;
};

function homeFallback(platform: NodeJS.Platform): string {
  const envHome =
    platform === "win32" ? process.env["USERPROFILE"] : process.env["HOME"];
  if (isUsableHomePath(envHome, platform)) {
    return envHome;
  }
  const hd = os.homedir();
  if (isUsableHomePath(hd, platform)) {
    return hd;
  }
  try {
    const uiHome = os.userInfo().homedir;
    if (isUsableHomePath(uiHome, platform)) {
      return uiHome;
    }
  } catch {
    // fall through
  }
  throw new Error("Cannot determine an absolute home directory for machine-path context");
}

function profileUsername(userProfile: string, platform: NodeJS.Platform): string {
  const platPath = platform === "win32" ? path.win32 : path.posix;
  const base = platPath.basename(userProfile);
  return base || "user";
}

/** Spellings of one absolute path that may appear inside synced text/JSON. */
export function pathLiteralVariants(absPath: string): string[] {
  const out = new Set<string>();
  const add = (s: string): void => {
    if (s.length > 0) {
      out.add(s);
    }
  };
  add(absPath);
  add(absPath.replace(/\\/g, "/"));
  add(absPath.replace(/\//g, "\\"));
  add(absPath.replace(/\\/g, "\\\\"));
  const forward = absPath.replace(/\\/g, "/");
  add(forward.replace(/\//g, "\\\\"));
  return [...out].sort((a, b) => b.length - a.length);
}

function buildMaps(
  pairs: Array<{ literal: string; placeholder: string }>
): MachinePathContext["literalToPlaceholder"] {
  const expanded: Array<{ literal: string; placeholder: string }> = [];
  for (const pair of pairs) {
    for (const variant of pathLiteralVariants(pair.literal)) {
      expanded.push({ literal: variant, placeholder: pair.placeholder });
    }
  }
  expanded.sort((a, b) => b.literal.length - a.literal.length);
  return expanded;
}

export function buildMachinePathContext(
  platform: NodeJS.Platform = process.platform,
  roots?: SyncRoots
): MachinePathContext {
  const platPath = platform === "win32" ? path.win32 : path.posix;
  const envAbs = (v: string | undefined): string | undefined =>
    isUsableHomePath(v, platform) ? v : undefined;
  const home = homeFallback(platform);
  const userProfile =
    platform === "win32"
      ? envAbs(process.env["USERPROFILE"]) || home
      : envAbs(process.env["HOME"]) || home;
  const appData =
    platform === "win32"
      ? envAbs(process.env["APPDATA"]) || platPath.join(home, "AppData", "Roaming")
      : "";
  const localAppData =
    platform === "win32"
      ? envAbs(process.env["LOCALAPPDATA"]) ||
        platPath.join(home, "AppData", "Local")
      : "";
  const syncRoots = roots ?? resolveSyncRoots(platform);
  let devinAgent = "";
  let dotDevin = "";
  let dotAgents = "";
  let geminiConfig = "";
  let geminiRoot = "";
  let codeium = "";
  try {
    const devin = resolveDevinLayout(platform);
    devinAgent = devin.agentDir;
    dotDevin = devin.dotDevin;
    dotAgents = devin.dotAgents;
    codeium = devin.codeium;
  } catch {
    dotAgents = platPath.join(home, ".agents");
    dotDevin = platPath.join(home, ".devin");
    codeium = platPath.join(home, ".codeium");
  }
  try {
    const anti = resolveAntigravityLayout(platform);
    geminiConfig = anti.geminiConfig;
    geminiRoot = anti.geminiRoot;
    dotAgents = anti.dotAgents;
  } catch {
    geminiRoot = platPath.join(home, ".gemini");
    geminiConfig = platPath.join(geminiRoot, "config");
  }

  const placeholderToLiteral: Record<string, string> = {
    [MACHINE_PATH_PLACEHOLDERS.home]: home,
    [MACHINE_PATH_PLACEHOLDERS.userProfile]: userProfile,
    [MACHINE_PATH_PLACEHOLDERS.appData]: appData || home,
    [MACHINE_PATH_PLACEHOLDERS.localAppData]: localAppData || home,
    [MACHINE_PATH_PLACEHOLDERS.cursor]: syncRoots.dotCursor,
    [MACHINE_PATH_PLACEHOLDERS.cursorUser]: syncRoots.cursorUser,
    [MACHINE_PATH_PLACEHOLDERS.devinAgent]: devinAgent || platPath.join(home, ".config", "devin"),
    [MACHINE_PATH_PLACEHOLDERS.dotDevin]: dotDevin,
    [MACHINE_PATH_PLACEHOLDERS.dotAgents]: dotAgents,
    [MACHINE_PATH_PLACEHOLDERS.geminiConfig]: geminiConfig,
    [MACHINE_PATH_PLACEHOLDERS.geminiRoot]: geminiRoot,
    [MACHINE_PATH_PLACEHOLDERS.codeium]: codeium,
  };

  const literalToPlaceholder = buildMaps(
    Object.entries(placeholderToLiteral).map(([placeholder, literal]) => ({
      literal,
      placeholder,
    }))
  );

  return {
    platform,
    home,
    userProfile,
    appData,
    localAppData,
    cursor: syncRoots.dotCursor,
    cursorUser: syncRoots.cursorUser,
    devinAgent: placeholderToLiteral[MACHINE_PATH_PLACEHOLDERS.devinAgent]!,
    dotDevin,
    dotAgents,
    geminiConfig,
    geminiRoot,
    codeium,
    username: profileUsername(userProfile, platform),
    literalToPlaceholder,
    placeholderToLiteral,
  };
}