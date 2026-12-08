export const SYNC_KEY_PREFIXES = [
  "cursor-user/",
  "dot-cursor/",
  "devin-ide/",
  "devin-agent/",
  "dot-devin/",
  "codeium-legacy/",
  "dot-agents/",
] as const;

/** Drop the known sync prefix. Codeium skill checks use the path under `windsurf/`. */
export function stripSyncKeyPrefix(syncKey: string): string {
  for (const prefix of SYNC_KEY_PREFIXES) {
    if (!syncKey.startsWith(prefix)) {
      continue;
    }
    let rest = syncKey.slice(prefix.length);
    if (prefix === "codeium-legacy/" && rest.startsWith("windsurf/")) {
      rest = rest.slice("windsurf/".length);
    }
    return rest;
  }
  return syncKey;
}
