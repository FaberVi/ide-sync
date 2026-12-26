import * as fs from "node:fs/promises";
import * as path from "node:path";
import { minimatch } from "minimatch";
import {
  normalizeForContainment,
  pathCrossesLink,
  resolveExistingAncestor,
  resolveLinkTargetPath,
  targetInsideOrEqual,
} from "./path-link-guard.js";
import { parseScopedPath, pathStaysInside } from "./scoped-sync-patterns.js";
import {
  platformFoldsCase,
  win32TrimSegment,
} from "./sync-prefixes.js";

export type PublishedSyncTargets = {
  treeRoots: Array<{ root: string; scope: string; child: string }>;
  files: Set<string>;
};

type LinkPublicationConfig = {
  mcpEnabled: boolean;
  scopes: ReadonlySet<string>;
  scopeBases: Record<string, string>;
  isMcpFile: (scope: string, relativeFile: string) => boolean;
  isExcluded: (denyRelative: string) => boolean;
  denySegments: ReadonlySet<string>;
  excludeGlobs?: readonly string[];
  includeTreeFile?: (scope: string, child: string, rel: string) => boolean;
};

type TargetKind = "file" | "directory" | "missing";

async function linkTargetKind(target: string): Promise<TargetKind | undefined> {
  try {
    const stat = await fs.stat(target);
    if (stat.isDirectory()) {
      return "directory";
    }
    if (stat.isFile()) {
      return "file";
    }
    return undefined;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return "missing";
    }
    return undefined;
  }
}

export async function collectPublishedSyncTargets(
  patterns: readonly string[],
  config: LinkPublicationConfig
): Promise<PublishedSyncTargets> {
  const treeRoots = new Map<string, { root: string; scope: string; child: string }>();
  const files = new Set<string>();

  for (const raw of patterns) {
    const scoped = parseScopedPath(raw, config.scopes);
    if (!scoped) {
      continue;
    }
    const base = config.scopeBases[scoped.scope];
    if (!base) {
      continue;
    }
    const relative = scoped.kind === "file" ? scoped.relativeFile : scoped.child;
    if (
      !config.mcpEnabled &&
      config.isMcpFile(scoped.scope, scoped.kind === "file" ? scoped.relativeFile : "")
    ) {
      continue;
    }
    const absolutePath = path.resolve(base, ...relative.split("/"));
    if (!pathStaysInside(base, absolutePath)) {
      continue;
    }
    // Mirror the enumeration's walk condition: a tree root or file pattern
    // whose own logical path crosses a link is never walked or published
    // (enumeration skips it at the pathCrossesLink gate). Its resolved
    // location must not join the published set, or the link would attest
    // to its own target — a self-referential proof that silently drops
    // the whole tree/file from the sync set without any incompleteDirs
    // tripwire, and mirror-delete then destroys the remote copies.
    if (await pathCrossesLink(absolutePath, base)) {
      continue;
    }
    const publishedPath = await resolveExistingAncestor(absolutePath);
    if (!publishedPath) {
      continue;
    }
    if (scoped.kind === "file") {
      // Deny segments are enforced here on the pattern-relative path
      // (same fold as linkedTargetIsPublished), so the published
      // `files` set never attests a deny-segment path even if a
      // caller's isExcluded does not fold them itself.
      const relSegs = relative.split("/");
      const denyFolded = platformFoldsCase()
        ? new Set(
            [...config.denySegments].map((s) =>
              win32TrimSegment(s).toLowerCase()
            )
          )
        : undefined;
      const hasDenySegment = relSegs.some((seg) =>
        denyFolded
          ? denyFolded.has(win32TrimSegment(seg).toLowerCase())
          : config.denySegments.has(seg)
      );
      if (
        !hasDenySegment &&
        !config.isExcluded(relative) &&
        !config.excludeGlobs?.some((glob) => minimatch(relative, glob))
      ) {
        files.add(normalizeForContainment(publishedPath));
      }
    } else {
      const normalized = normalizeForContainment(publishedPath);
      treeRoots.set(normalized, {
        root: normalized,
        scope: scoped.scope,
        child: scoped.child,
      });
    }
  }

  return { treeRoots: [...treeRoots.values()], files };
}

export async function linkedTargetIsPublished(
  linkedPath: string,
  published: PublishedSyncTargets,
  config: LinkPublicationConfig
): Promise<boolean> {
  const target = await resolveLinkTargetPath(linkedPath);
  if (!target) {
    return false;
  }
  const normalized = normalizeForContainment(target);
  const kind = await linkTargetKind(normalized);
  if (!kind) {
    return false;
  }
  if (published.files.has(normalized)) {
    return kind === "file" || kind === "missing";
  }
  // Deny-segment check folds on case-insensitive filesystems (with
  // win32 trailing-space/dot trim): a link target under `Projects/`
  // or `SECRETS/` must not publish through a casing variant.
  const denyFolded = platformFoldsCase()
    ? new Set(
        [...config.denySegments].map((s) => win32TrimSegment(s).toLowerCase())
      )
    : undefined;
  const isDeniedSegment = (segment: string): boolean =>
    denyFolded
      ? denyFolded.has(win32TrimSegment(segment).toLowerCase())
      : config.denySegments.has(segment);
  for (const tree of published.treeRoots) {
    if (!targetInsideOrEqual(normalized, tree.root)) {
      continue;
    }
    const rel = path.relative(tree.root, normalized);
    if (rel === "") {
      // The tree root itself: publishable only when the pattern's
      // child path carries no deny segment (the per-file check below
      // cannot see an empty rel).
      return !tree.child.split("/").some(isDeniedSegment);
    }
    const relPosix = rel.split(path.sep).join("/");
    const keyRel = `${tree.child}/${relPosix}`;
    if (
      relPosix.split("/").some(isDeniedSegment) ||
      config.isExcluded(keyRel) ||
      config.excludeGlobs?.some((glob) => minimatch(keyRel, glob)) ||
      (!config.mcpEnabled && config.isMcpFile(tree.scope, keyRel))
    ) {
      continue;
    }
    if (
      kind !== "directory" &&
      config.includeTreeFile &&
      !config.includeTreeFile(tree.scope, tree.child, relPosix)
    ) {
      continue;
    }
    return true;
  }
  return false;
}
