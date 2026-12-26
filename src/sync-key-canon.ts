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
  const lower = syncKey.toLowerCase();
  for (const [legacy, canonical] of LEGACY_GROKBUILD_PREFIXES) {
    if (lower.startsWith(legacy)) {
      return canonical + syncKey.slice(legacy.length);
    }
  }
  return syncKey;
}

/** True when the key's prefix is a legacy (cursor-era) spelling, any case. */
function isLegacySpelling(syncKey: string): boolean {
  const lower = syncKey.toLowerCase();
  return LEGACY_GROKBUILD_PREFIXES.some(([legacy]) =>
    lower.startsWith(legacy)
  );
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

/**
 * Case-variant structural segments admitted by the nocase allowlist
 * (win32 enumeration preserves on-disk case) must land on the exact
 * path the IDE reads on case-sensitive filesystems: a pushed
 * `SKILLS/...` key canonicalizes to `skills/...` instead of creating
 * a shadow tree, and `SETTINGS.JSON` to `settings.json`. Skill
 * folder/file name casing below the structural segment is preserved.
 */
const CANONICAL_USER_FILES = new Set([
  "settings.json",
  "keybindings.json",
  "extensions.json",
  "mcp.json",
  "hooks.json",
  ".skill-lock.json",
]);

const CANONICAL_TREE_ROOTS = new Set([
  "skills",
  "snippets",
  "vsix",
  "hooks",
  "agents",
]);

export function canonicalizeCursorRest(rest: string): string {
  const segments = rest.split("/");
  const first = segments[0]!.toLowerCase();
  if (CANONICAL_TREE_ROOTS.has(first)) {
    segments[0] = first;
    // agents/**/*.md is loaded by exact lowercase extension.
    if (first === "agents") {
      const last = segments.length - 1;
      if (segments[last]!.toLowerCase().endsWith(".md")) {
        segments[last] = `${segments[last]!.slice(0, -3)}.md`;
      }
    }
  } else if (segments.length === 1 && CANONICAL_USER_FILES.has(first)) {
    segments[0] = first;
  }
  return segments.join("/");
}

const SCOPED_SINGLE_FILES = new Set([
  "settings.json",
  "keybindings.json",
  "extensions.json",
  "hooks.json",
  "hooks.v1.json",
  "config.json",
  "mcp.json",
  "mcp_config.json",
  ".skill-lock.json",
]);

/**
 * Single files whose canonical spelling is title-case, not lowercase.
 * Title-case is an Antigravity ~/.gemini/config fact only: the other
 * scoped hosts read lowercase names, so folding agents.md→AGENTS.md
 * under e.g. devin-agent/ would invent a file those IDEs never read.
 */
const SCOPED_TITLE_FILES: Record<string, string> = {
  "agents.md": "AGENTS.md",
  "gemini.md": "GEMINI.md",
};
const TITLE_FILE_PREFIXES = new Set(["dot-gemini/", "dot-gemini-root/"]);

const SCOPED_TREE_ROOTS = new Set([
  "skills",
  "rules",
  "agents",
  "hooks",
  "snippets",
  "vsix",
]);

/**
 * Canonical casing for Devin/Antigravity scoped rests, mirroring
 * `canonicalizeCursorRest`: nocase-allowlisted case variants pushed
 * from win32 must land on the exact paths those IDEs read on
 * case-sensitive filesystems. Casing rules are host/scope-independent.
 */
export function canonicalizeScopedRest(
  relative: string,
  scopePrefix?: string
): string {
  const segments = relative.split("/");
  const first = segments[0]!.toLowerCase();
  if (first === "windsurf") {
    // codeium-legacy/windsurf/... — the windsurf segment itself is
    // structural, as are a following tree root (skills/) and the known
    // nested files (mcp_config.json, memories/global_rules.md).
    segments[0] = "windsurf";
    const second = segments[1]?.toLowerCase();
    if (second && SCOPED_TREE_ROOTS.has(second)) {
      segments[1] = second;
    } else if (
      segments.length === 2 &&
      SCOPED_SINGLE_FILES.has(second ?? "")
    ) {
      segments[1] = second;
    }
    if (
      segments.length === 3 &&
      segments[1]!.toLowerCase() === "memories" &&
      segments[2]!.toLowerCase() === "global_rules.md"
    ) {
      segments[1] = "memories";
      segments[2] = "global_rules.md";
    }
    if (segments[1]?.toLowerCase() === "global_workflows") {
      // windsurf/global_workflows/<name>.md — structural directory,
      // loaded by exact lowercase extension like agents/**/*.md, at
      // any depth below the workflows root.
      segments[1] = "global_workflows";
      const lastIndex = segments.length - 1;
      const last = segments[lastIndex]!;
      if (last.toLowerCase().endsWith(".md")) {
        segments[lastIndex] = `${last.slice(0, -3)}.md`;
      }
    }
    return segments.join("/");
  }
  if (SCOPED_TREE_ROOTS.has(first)) {
    segments[0] = first;
    if (first === "agents") {
      const last = segments.length - 1;
      if (segments[last]!.toLowerCase().endsWith(".md")) {
        segments[last] = `${segments[last]!.slice(0, -3)}.md`;
      }
    }
  } else if (segments.length === 1) {
    const title =
      scopePrefix !== undefined && TITLE_FILE_PREFIXES.has(scopePrefix)
        ? SCOPED_TITLE_FILES[first]
        : undefined;
    if (title) {
      segments[0] = title;
    } else if (SCOPED_SINGLE_FILES.has(first)) {
      segments[0] = first;
    }
  }
  return segments.join("/");
}

const CURSOR_REST_PREFIXES = ["grokbuild-user/", "dot-grokbuild/"] as const;

const SCOPED_REST_PREFIXES = [
  "devin-ide/",
  "devin-agent/",
  "dot-devin/",
  "codeium-legacy/",
  "antigravity-user/",
  "dot-gemini/",
  "dot-gemini-root/",
  "dot-agents/",
] as const;

/**
 * Dashed (gist-era) cursor keys: `grokbuild-user--settings.json`,
 * `dot-grokbuild--skills--foo--SKILL.md`. The `--` separator splits
 * segments exactly like `/`; legacy cursor-era dashed prefixes map
 * onto the canonical dashed prefixes. Matching is case-insensitive
 * on the prefix (a win32-pushed `CURSOR-USER--SETTINGS.JSON` dashed
 * leftover must still canonicalize).
 */
const DASHED_CURSOR_PREFIXES: ReadonlyArray<
  readonly [string, string]
> = [
  ["grokbuild-user--", "grokbuild-user--"],
  ["dot-grokbuild--", "dot-grokbuild--"],
  ["cursor-user--", "grokbuild-user--"],
  ["dot-cursor--", "dot-grokbuild--"],
];

function canonicalizeDashedCursorKey(syncKey: string): string | undefined {
  const lower = syncKey.toLowerCase();
  for (const [dashed, canonical] of DASHED_CURSOR_PREFIXES) {
    if (lower.startsWith(dashed)) {
      const rest = syncKey.slice(dashed.length);
      const folded = canonicalizeCursorRest(rest.split("--").join("/"));
      return canonical + folded.split("/").join("--");
    }
  }
  return undefined;
}

/**
 * Single canonical form for a sync key's structural casing, applied at
 * every ingestion point (local enumeration, clone indexing, manifest
 * keys) so remote, local and state keys always share one spelling.
 * Legacy prefixes are mapped first; folder/file name casing below the
 * structural segments is preserved.
 */
export function canonicalizeSyncKeyCase(syncKey: string): string {
  const dashed = canonicalizeDashedCursorKey(syncKey);
  if (dashed !== undefined) {
    return dashed;
  }
  const key = canonicalSyncKey(syncKey);
  // Prefix matching is case-insensitive (probe on the lowercased
  // key, slice by canonical length): a manifest/clone key spelled
  // `DOT-GROKBUILD/SKILLS/...` or `DEVIN-IDE/SETTINGS.JSON` must
  // canonicalize like its dashed twin already does, instead of
  // surviving verbatim as a distinct sync key that Push then
  // mirror-deletes as "absent locally".
  const lowerKey = key.toLowerCase();
  for (const prefix of CURSOR_REST_PREFIXES) {
    if (lowerKey.startsWith(prefix)) {
      return prefix + canonicalizeCursorRest(key.slice(prefix.length));
    }
  }
  for (const prefix of SCOPED_REST_PREFIXES) {
    if (lowerKey.startsWith(prefix)) {
      return prefix + canonicalizeScopedRest(key.slice(prefix.length), prefix);
    }
  }
  return key;
}

/**
 * Canonicalize manifest file keys, resolving collisions
 * deterministically: an already-canonical exact key wins, then a
 * case-variant, then a legacy-prefix spelling; within a rank the
 * lexicographically smallest original key wins. Object insertion
 * order (i.e. whatever order a past push wrote variants in) must
 * never decide which entry survives. Keys whose canonical form has
 * an empty segment (double slash, trailing slash) are discarded —
 * they name no real sync file. This stays a pure leaf function (no
 * logger import, to avoid cycles from hot ingestion paths); the
 * clone-index collision surface (indexCloneSyncFiles) is where a
 * case-variant twin is reported to the user.
 */
export function canonicalManifestFiles<T>(
  files: Record<string, T>,
  onDiscard?: (key: string) => void
): Record<string, T> {
  const groups = new Map<
    string,
    Array<{ key: string; rank: number; value: T }>
  >();
  for (const [key, value] of Object.entries(files)) {
    const canonical = canonicalizeSyncKeyCase(key);
    const isDashed =
      canonical.startsWith("grokbuild-user--") ||
      canonical.startsWith("dot-grokbuild--");
    const hasEmptySegment =
      canonical.split("/").some((seg) => seg.length === 0) ||
      (isDashed && canonical.split("--").some((seg) => seg.length === 0));
    if (hasEmptySegment || canonical.includes("\\")) {
      onDiscard?.(key);
      continue;
    }
    // Legacy rank detection is case-insensitive too: an uppercase
    // legacy dashed spelling must not win over an exact canonical
    // variant merely by sorting first.
    const rank = key === canonical ? 0 : isLegacySpelling(key) ? 2 : 1;
    const group = groups.get(canonical);
    if (group) {
      group.push({ key, rank, value });
    } else {
      groups.set(canonical, [{ key, rank, value }]);
    }
  }
  const entries: Array<[string, T]> = [];
  for (const [canonical, candidates] of groups) {
    candidates.sort(
      (a, b) =>
        a.rank - b.rank || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    );
    // fromEntries defines own properties: a canonical `__proto__`
    // key must become data, not mutate the result's prototype.
    entries.push([canonical, candidates[0]!.value]);
  }
  return Object.fromEntries(entries) as Record<string, T>;
}
