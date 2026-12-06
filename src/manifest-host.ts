import type { Manifest } from "./types.js";
import { detectSyncHost, type SyncHostKind } from "./host-kind.js";
import { UNSUPPORTED_IDE_MESSAGE, legacyGrokBuildBackupMessage } from "./product-display.js";
import * as vscode from "vscode";

export type ManifestHost = "cursor" | "devin";

/**
 * A missing manifest can be created. A manifest with no host is an existing
 * Legacy backup without host (Grok Build line): Devin must not adopt it.
 */
export function manifestHostBlockReason(
  manifest: Manifest | undefined,
  host: SyncHostKind
): string | undefined {
  if (host === "unsupported") {
    return UNSUPPORTED_IDE_MESSAGE;
  }
  if (!manifest) {
    return undefined;
  }
  if (manifest.host === undefined) {
    if (host === "devin") {
      return legacyGrokBuildBackupMessage();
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
