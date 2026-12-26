import type { Manifest } from "./types.js";
import { detectSyncHost, type SyncHostKind } from "./host-kind.js";
import {
  UNSUPPORTED_IDE_MESSAGE,
  legacyGrokBuildBackupMessage,
  productNameForHostKind,
} from "./product-display.js";
import * as vscode from "vscode";

export type ManifestHost = Exclude<SyncHostKind, "unsupported">;

/**
 * A missing manifest can be created. A manifest with no host is an existing
 * legacy backup without host (Grok Build line): non-cursor hosts must not
 * adopt it, because their sync prefixes cannot represent that backup.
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
  // JSON null/empty host is treated exactly like a missing host (legacy backup).
  const hostField = manifest.host as unknown;
  if (
    hostField === undefined ||
    hostField === null ||
    (typeof hostField === "string" && hostField.trim() === "")
  ) {
    if (host !== "cursor") {
      return legacyGrokBuildBackupMessage(productNameForHostKind(host));
    }
    return undefined;
  }
  const manifestHost =
    manifest.host === "cursor" || manifest.host === "grokbuild"
      ? "cursor"
      : manifest.host;
  if (manifestHost !== host) {
    return `This sync folder belongs to ${manifest.host}. Push and pull stay on that host.`;
  }
  return undefined;
}

/** Active IDE host kind, resolved from the running product name. */
export function activeSyncHostKind(appName?: string): SyncHostKind {
  return detectSyncHost(appName ?? vscode.env.appName);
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
  let manifest: Manifest | undefined;
  try {
    manifest = await readCloneManifest(clonePath, basePath);
  } catch (err) {
    return `Clone manifest is present but unreadable (${err instanceof Error ? err.message : String(err)}). Fix or delete manifest.json in the sync folder, then retry.`;
  }
  return manifestHostBlockReason(manifest, host);
}
