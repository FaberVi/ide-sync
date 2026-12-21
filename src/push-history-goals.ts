import { PUSH_GOAL_IDS, type PushGoalId } from "./types.js";

const SYNC_KEY_PREFIXES = [
  "dot-gemini-root/",
  "dot-gemini/",
  "antigravity-user/",
  "grokbuild-user/",
  "dot-grokbuild/",
  "cursor-user/",
  "dot-cursor/",
  "devin-ide/",
  "devin-agent/",
  "dot-devin/",
  "codeium-legacy/",
  "dot-agents/",
];

function relativeOf(syncKey: string): string {
  const prefix = SYNC_KEY_PREFIXES.find((item) => syncKey.startsWith(item));
  return prefix ? syncKey.slice(prefix.length) : syncKey;
}

/** One category for a sync key, or undefined when the key is not a named goal. */
export function pushGoalForSyncKey(syncKey: string): PushGoalId | undefined {
  const normalized = syncKey.replace(/\\/g, "/");
  const leaf = normalized.split("/").pop() ?? "";
  // The cross-vendor folder is a host-scope distinction and wins over both
  // the tree-shape and leaf-name checks below.
  if (normalized.startsWith("dot-agents/")) {
    return "dotAgents";
  }
  const rel = relativeOf(normalized);
  if (rel === "settings.json") {
    return "settings";
  }
  if (rel === "keybindings.json") {
    return "keybindings";
  }
  if (rel === "extensions.json") {
    return "extensions";
  }
  if (rel === "hooks.json" || rel === "hooks.v1.json" || rel.startsWith("hooks/")) {
    return "hooks";
  }
  if (
    rel === "mcp.json" ||
    rel === "mcp_config.json" ||
    rel.endsWith("/mcp_config.json")
  ) {
    return "mcp";
  }
  if (rel === "config.json") {
    return "config";
  }
  if (rel.startsWith("snippets/")) {
    return "snippets";
  }
  if (rel.startsWith("vsix/") || leaf.toLowerCase().endsWith(".vsix")) {
    return "vsix";
  }
  if (rel.startsWith("skills/") || rel.includes("/skills/")) {
    return "skills";
  }
  if (rel.startsWith("agents/") || rel.includes("/agents/")) {
    return "agents";
  }
  if (rel.startsWith("rules/") || rel.includes("/rules/")) {
    return "rules";
  }
  // Leaf-name categories come last: a skill's own AGENTS.md belongs to the
  // skill, while the standalone instruction files (dot-gemini,
  // dot-gemini-root) have no tree shape of their own.
  if (leaf === "AGENTS.md") {
    return "agentsMd";
  }
  if (leaf === "GEMINI.md") {
    return "geminiMd";
  }
  if (leaf === ".skill-lock.json") {
    return "dotAgents";
  }
  return undefined;
}

/** Unique goal ids in display order, taken from the keys a Push wrote. */
export function pushGoalsFromSyncKeys(keys: readonly string[]): PushGoalId[] {
  const found = new Set<PushGoalId>();
  for (const key of keys) {
    const goal = pushGoalForSyncKey(key);
    if (goal) {
      found.add(goal);
    }
  }
  return PUSH_GOAL_IDS.filter((id) => found.has(id));
}
