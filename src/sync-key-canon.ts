/** Canonical Grok Build clone prefixes. Local folders stay Cursor/User and .cursor. */
export const GROKBUILD_USER_PREFIX = "grokbuild-user/";
export const DOT_GROKBUILD_PREFIX = "dot-grokbuild/";

const LEGACY_GROKBUILD_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ["cursor-user/", GROKBUILD_USER_PREFIX],
  ["dot-cursor/", DOT_GROKBUILD_PREFIX],
  ["cursor-user--", "grokbuild-user--"],
  ["dot-cursor--", "dot-grokbuild--"],
];

/** Map a legacy Cursor-era sync key onto the canonical Grok Build key. */
export function canonicalSyncKey(syncKey: string): string {
  for (const [legacy, canonical] of LEGACY_GROKBUILD_PREFIXES) {
    if (syncKey.startsWith(legacy)) {
      return canonical + syncKey.slice(legacy.length);
    }
  }
  return syncKey;
}

export function canonicalManifestHost(
  host: string | undefined
): "grokbuild" | "devin" | "antigravity" | undefined {
  if (host === undefined) {
    return undefined;
  }
  if (host === "cursor" || host === "grokbuild") {
    return "grokbuild";
  }
  if (host === "devin" || host === "antigravity") {
    return host;
  }
  return undefined;
}

export function canonicalManifestFiles<T>(
  files: Record<string, T>
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(files)) {
    const canonical = canonicalSyncKey(key);
    const alreadyCanonical = key === canonical;
    if (next[canonical] === undefined || alreadyCanonical) {
      next[canonical] = value;
    }
  }
  return next;
}
