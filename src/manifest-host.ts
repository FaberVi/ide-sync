import type { Manifest } from "./types.js";
import { detectSyncHost, type SyncHostKind } from "./host-kind.js";
import * as vscode from "vscode";

export type ManifestHost = "cursor" | "devin";

/**
 * A missing manifest can be created. A manifest with no host is an existing
 * Cursor backup: Devin must not adopt it. A different host blocks the write.
 */
export function manifestHostBlockReason(
  manifest: Manifest | undefined,
  host: SyncHostKind
): string | undefined {
  if (host === "unsupported") {
    return "This IDE is not supported. IDE Sync runs in Cursor and Devin Desktop.";
  }
  if (!manifest) {
    return undefined;
  }
  if (manifest.host === undefined) {
    if (host === "devin") {
      return "This sync folder has no host and is treated as a Cursor backup. Choose another destination path for Devin.";
    }
    return undefined;
  }
  if (manifest.host !== host) {
    return `This sync folder belongs to ${manifest.host}. Push and pull stay on that host.`;
  }
  return undefined;
}

export async function blockReasonForClone(
  clonePath: string,
  basePath: string
): Promise<string | undefined> {
  const host = detectSyncHost(vscode.env.appName);
  if (host === "unsupported") {
    return manifestHostBlockReason(undefined, host);
  }
  const { readCloneManifest } = await import("./sync-copy.js");
  const manifest = await readCloneManifest(clonePath, basePath);
  return manifestHostBlockReason(manifest, host);
}
