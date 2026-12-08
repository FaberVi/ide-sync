import * as fs from "node:fs/promises";
import * as path from "node:path";

function escapesRoot(relative: string): boolean {
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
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
