export type SyncHostKind = "cursor" | "devin" | "antigravity" | "unsupported";

/**
 * `appName` match is case-insensitive. Devin and Windsurf win over a name that
 * also contains "cursor"; Antigravity wins over the Grok/Cursor fallback for
 * the same reason (its name must never be treated as the cursor-line host).
 */
export function detectSyncHost(appName: string | undefined): SyncHostKind {
  const name = (appName ?? "").toLowerCase();
  if (name.includes("devin") || name.includes("windsurf")) {
    return "devin";
  }
  if (name.includes("antigravity")) {
    return "antigravity";
  }
  if (name.includes("grok") || name.includes("cursor")) {
    return "cursor";
  }
  return "unsupported";
}
