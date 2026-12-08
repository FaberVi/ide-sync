import { minimatch } from "minimatch";
import {
  activeHostKind,
  DEFAULT_DEVIN_ENABLED_PATHS,
  parseDevinScopedPath,
} from "./host-profile.js";
import { getDefaultEnabledPaths, isMcpSyncEnabled } from "./paths.js";

const CURSOR_PREFIXES = ["cursor-user/", "dot-cursor/"] as const;

const DEVIN_PREFIX_BY_SCOPE: Record<string, string> = {
  ide: "devin-ide/",
  agent: "devin-agent/",
  dot: "dot-devin/",
  codeium: "codeium-legacy/",
  dotagents: "dot-agents/",
};

/** True when a clone key belongs to the active host's fixed sync set. */
export function isActiveAllowlistedSyncKey(syncKey: string): boolean {
  const host = activeHostKind();
  if (host === "cursor") {
    return cursorKeyOnAllowlist(syncKey);
  }
  if (host === "devin") {
    return devinKeyOnAllowlist(syncKey);
  }
  return false;
}

function cursorKeyOnAllowlist(syncKey: string): boolean {
  const prefix = CURSOR_PREFIXES.find((item) => syncKey.startsWith(item));
  if (!prefix) {
    return false;
  }
  const relative = syncKey.slice(prefix.length);
  if (!relative) {
    return false;
  }
  const patterns = isMcpSyncEnabled()
    ? [...getDefaultEnabledPaths(), "mcp.json"]
    : getDefaultEnabledPaths();
  return patterns.some((pattern) => minimatch(relative, pattern));
}

function devinKeyOnAllowlist(syncKey: string): boolean {
  const scope = Object.keys(DEVIN_PREFIX_BY_SCOPE).find((name) =>
    syncKey.startsWith(DEVIN_PREFIX_BY_SCOPE[name]!)
  );
  if (!scope) {
    return false;
  }
  const relative = syncKey.slice(DEVIN_PREFIX_BY_SCOPE[scope]!.length);
  if (!relative) {
    return false;
  }
  const patterns = [...DEFAULT_DEVIN_ENABLED_PATHS];
  if (isMcpSyncEnabled()) {
    patterns.push(
      "agent:mcp_config.json",
      "codeium:mcp_config.json",
      "codeium:windsurf/mcp_config.json"
    );
  }
  return patterns.some((raw) => {
    const scoped = parseDevinScopedPath(raw);
    if (!scoped || scoped.scope !== scope) {
      return false;
    }
    if (scoped.kind === "file") {
      return relative === scoped.relativeFile;
    }
    return relative === scoped.child || relative.startsWith(`${scoped.child}/`);
  });
}
