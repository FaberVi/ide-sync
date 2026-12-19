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
      if (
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
  for (const tree of published.treeRoots) {
    if (!targetInsideOrEqual(normalized, tree.root)) {
      continue;
    }
    const rel = path.relative(tree.root, normalized);
    if (rel === "") {
      return true;
    }
    const relPosix = rel.split(path.sep).join("/");
    const keyRel = `${tree.child}/${relPosix}`;
    if (
      relPosix.split("/").some((segment) => config.denySegments.has(segment)) ||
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
