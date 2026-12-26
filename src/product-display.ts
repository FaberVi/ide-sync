import type { SyncHostKind } from "./host-kind.js";

/** User-visible product name for the Cursor-line IDE host (paths and ids stay `cursor*`). */
export const GROK_BUILD_PRODUCT_NAME = "Grok Build";
export const DEVIN_DESKTOP_PRODUCT_NAME = "Devin Desktop";
export const ANTIGRAVITY_PRODUCT_NAME = "Antigravity IDE";

export const UNSUPPORTED_IDE_MESSAGE = `This IDE is not supported. IDE Sync runs in ${GROK_BUILD_PRODUCT_NAME}, Devin Desktop, and ${ANTIGRAVITY_PRODUCT_NAME}.`;

export function legacyGrokBuildBackupMessage(
  forProductName: string = productNameForHostKind("unsupported")
): string {
  return `This sync folder has no host and is treated as a ${GROK_BUILD_PRODUCT_NAME} backup. To unblock ${forProductName}, either choose a different destination folder in ${forProductName}, or deliberately remove the legacy folder (or its manifest.json) from the sync repository, then sync again.`;
}

/** User-visible product name for a host kind; never returns a raw kind id. */
export function productNameForHostKind(kind: SyncHostKind): string {
  switch (kind) {
    case "cursor":
      return GROK_BUILD_PRODUCT_NAME;
    case "devin":
      return DEVIN_DESKTOP_PRODUCT_NAME;
    case "antigravity":
      return ANTIGRAVITY_PRODUCT_NAME;
    case "unsupported":
      return "this IDE";
  }
}
