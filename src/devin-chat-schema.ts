/**
 * Devin session SQLite is not written until a schema version is on this list.
 * The list stays empty until a synthetic fixture for a known schema exists.
 * Unknown or missing versions never authorize a merge.
 */
export const RECOGNIZED_DEVIN_SESSION_SCHEMAS: readonly number[] = [];

export function devinChatWriteAllowed(schemaVersion: number | undefined): boolean {
  if (schemaVersion === undefined || !Number.isInteger(schemaVersion)) {
    return false;
  }
  return RECOGNIZED_DEVIN_SESSION_SCHEMAS.includes(schemaVersion);
}
