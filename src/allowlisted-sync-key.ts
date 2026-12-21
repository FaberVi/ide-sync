import { minimatch } from "minimatch";
import {
  activeHostKind,
  DEFAULT_ANTIGRAVITY_ENABLED_PATHS,
  DEFAULT_DEVIN_ENABLED_PATHS,
  parseAntigravityScopedPath,
  parseDevinScopedPath,
  type ScopedPathEntry,
} from "./host-profile.js";
import { getDefaultEnabledPaths, isMcpSyncEnabled } from "./paths.js";

const CURSOR_PREFIXES = [
  "grokbuild-user/",
  "dot-grokbuild/",
  "cursor-user/",
  "dot-cursor/",
] as const;

const DEVIN_PREFIX_BY_SCOPE: Record<string, string> = {
  ide: "devin-ide/",
  agent: "devin-agent/",
  dot: "dot-devin/",
  codeium: "codeium-legacy/",
  dotagents: "dot-agents/",
};

const ANTIGRAVITY_PREFIX_BY_SCOPE: Record<string, string> = {
  user: "antigravity-user/",
  geminiconfig: "dot-gemini/",
  geminiroot: "dot-gemini-root/",
  dotagents: "dot-agents/",
};

/** Empty, dot, dot-dot or backslash segments can never appear in a canonical sync key. */
function hasMalformedSegments(relative: string): boolean {
  return relative
    .split("/")
    .some((seg) => seg === "" || seg === "." || seg === ".." || seg.includes("\\"));
}

/** True when a clone key belongs to the active host's fixed sync set. */
export function isActiveAllowlistedSyncKey(syncKey: string): boolean {
  const host = activeHostKind();
  if (host === "cursor") {
    return cursorKeyOnAllowlist(syncKey);
  }
  if (host === "devin") {
    return devinKeyOnAllowlist(syncKey);
  }
  if (host === "antigravity") {
    return antigravityKeyOnAllowlist(syncKey);
  }
  return false;
}

function cursorKeyOnAllowlist(syncKey: string): boolean {
  const prefix = CURSOR_PREFIXES.find((item) => syncKey.startsWith(item));
  if (!prefix) {
    return false;
  }
  const relative = syncKey.slice(prefix.length);
  if (!relative || hasMalformedSegments(relative)) {
    return false;
  }
  const patterns = isMcpSyncEnabled()
    ? [...getDefaultEnabledPaths(), "mcp.json"]
    : getDefaultEnabledPaths();
  return patterns.some((pattern) => minimatch(relative, pattern, { dot: true }));
}

function scopedKeyOnAllowlist(
  syncKey: string,
  prefixByScope: Record<string, string>,
  patterns: readonly string[],
  parse: (raw: string) => ScopedPathEntry | undefined,
  includeTreeFile?: (scope: string, child: string, relative: string) => boolean
): boolean {
  const scope = Object.keys(prefixByScope).find((name) =>
    syncKey.startsWith(prefixByScope[name]!)
  );
  if (!scope) {
    return false;
  }
  const relative = syncKey.slice(prefixByScope[scope]!.length);
  if (!relative || hasMalformedSegments(relative)) {
    return false;
  }
  return patterns.some((raw) => {
    const scoped = parse(raw);
    if (!scoped || scoped.scope !== scope) {
      return false;
    }
    if (scoped.kind === "file") {
      return relative === scoped.relativeFile;
    }
    // A tree pattern matches files below the child, never the bare child.
    if (!relative.startsWith(`${scoped.child}/`)) {
      return false;
    }
    const rel = relative.slice(scoped.child.length + 1);
    return includeTreeFile ? includeTreeFile(scope, scoped.child, rel) : true;
  });
}

function devinKeyOnAllowlist(syncKey: string): boolean {
  const patterns = [...DEFAULT_DEVIN_ENABLED_PATHS];
  if (isMcpSyncEnabled()) {
    patterns.push(
      "agent:mcp_config.json",
      "codeium:mcp_config.json",
      "codeium:windsurf/mcp_config.json"
    );
  }
  return scopedKeyOnAllowlist(syncKey, DEVIN_PREFIX_BY_SCOPE, patterns, parseDevinScopedPath);
}

function antigravityKeyOnAllowlist(syncKey: string): boolean {
  const patterns = [...DEFAULT_ANTIGRAVITY_ENABLED_PATHS];
  if (isMcpSyncEnabled()) {
    patterns.push("geminiconfig:mcp_config.json");
  }
  return scopedKeyOnAllowlist(
    syncKey,
    ANTIGRAVITY_PREFIX_BY_SCOPE,
    patterns,
    parseAntigravityScopedPath,
    (scope, child, rel) =>
      !(scope === "geminiconfig" && child === "agents" && !rel.toLowerCase().endsWith(".md"))
  );
}
