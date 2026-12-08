/** User-visible product name for the Cursor-line IDE host (paths and ids stay `cursor*`). */
export const GROK_BUILD_PRODUCT_NAME = "Grok Build";
export const DEVIN_DESKTOP_PRODUCT_NAME = "Devin Desktop";

export const UNSUPPORTED_IDE_MESSAGE = `This IDE is not supported. IDE Sync runs in ${GROK_BUILD_PRODUCT_NAME} and Devin Desktop.`;

export function legacyGrokBuildBackupMessage(): string {
  return `This sync folder has no host and is treated as a ${GROK_BUILD_PRODUCT_NAME} backup. Choose another destination path for Devin.`;
}