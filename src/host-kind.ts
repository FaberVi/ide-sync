export type SyncHostKind = "cursor" | "devin" | "unsupported";

/** `appName` match is case-insensitive. Devin and Windsurf win over a name that also contains "cursor". */
export function detectSyncHost(appName: string | undefined): SyncHostKind {
  const name = (appName ?? "").toLowerCase();
  if (name.includes("devin") || name.includes("windsurf")) {
    return "devin";
  }
  if (name.includes("grok") || name.includes("cursor")) {
    return "cursor";
  }
  return "unsupported";
}
