import * as fs from "node:fs/promises";
import * as path from "node:path";
import { platformFoldsCase } from "./sync-prefixes.js";

function escapesRoot(relative: string): boolean {
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

export function normalizeForContainment(p: string): string {
  const resolved = path.resolve(p);
  return platformFoldsCase() ? resolved.toLowerCase() : resolved;
}

export function targetInsideOrEqual(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/**
 * The first root in `roots` that contains `absTarget` (strictly below it),
 * or undefined when no root contains it.
 */
export function findContainingRoot(absTarget: string, roots: string[]): string | undefined {
  const target = path.resolve(absTarget);
  return roots.find((root) => {
    const relative = path.relative(path.resolve(root), target);
    return relative !== "" && !escapesRoot(relative);
  });
}

/**
 * True when any path component of `absTarget` at or below `absRoot` is a
 * symlink/junction. Destructive sync operations must never follow links:
 * a linked component can point outside the sync perimeter. On Windows,
 * Node reports junctions as symbolic links. Missing components stop the walk
 * (nothing below them exists to destroy); inspection errors other than
 * missing entries abort the operation instead of authorizing it.
 */
export async function pathCrossesLink(absTarget: string, absRoot: string): Promise<boolean> {
  const root = path.resolve(absRoot);
  const target = path.resolve(absTarget);
  const relative = path.relative(root, target);
  if (!relative || escapesRoot(relative)) {
    return false;
  }
  let current = root;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        return true;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return false;
      }
      throw err;
    }
  }
  return false;
}

async function resolveLinkChainPath(linkedPath: string): Promise<string | undefined> {
  let current = path.resolve(linkedPath);
  for (let hop = 0; hop < 40; hop += 1) {
    let rawTarget: string;
    try {
      rawTarget = await fs.readlink(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EINVAL" || code === "ENOENT" || code === "ENOTDIR") {
        return current;
      }
      return undefined;
    }
    current = path.resolve(path.dirname(current), rawTarget);
  }
  return undefined;
}

async function resolveExistingAncestorInner(
  p: string,
  depth: number
): Promise<string | undefined> {
  if (depth > 40) {
    return undefined;
  }
  let current = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return undefined;
      }
      const chainTarget = await resolveLinkChainPath(current);
      if (!chainTarget) {
        return undefined;
      }
      if (chainTarget !== current) {
        const suffix = [...rest].reverse();
        return resolveExistingAncestorInner(path.join(chainTarget, ...suffix), depth + 1);
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return undefined;
      }
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

export async function resolveExistingAncestor(p: string): Promise<string | undefined> {
  return resolveExistingAncestorInner(p, 0);
}

export async function resolveLinkTargetPath(linkedPath: string): Promise<string | undefined> {
  try {
    return await fs.realpath(linkedPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") {
      return undefined;
    }
    const chainTarget = await resolveLinkChainPath(linkedPath);
    return chainTarget ? resolveExistingAncestor(chainTarget) : undefined;
  }
}
