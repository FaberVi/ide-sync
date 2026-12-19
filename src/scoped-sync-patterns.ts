import * as path from "node:path";

type ScopedTree = { kind: "tree"; scope: string; child: string };
type ScopedFile = { kind: "file"; scope: string; relativeFile: string };
type ScopedEntry = ScopedTree | ScopedFile;

export type ScopedPathEntry = ScopedEntry;

export function pathStaysInside(base: string, candidate: string): boolean {
  const root = path.resolve(base);
  const target = path.resolve(candidate);
  const relative = path.relative(root, target);
  if (relative === "") {
    return false;
  }
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function hasDotSegment(relative: string): boolean {
  return relative.split("/").some((part) => part === "" || part === "." || part === "..");
}

export function parseScopedPath(
  entry: string,
  scopes: ReadonlySet<string>
): ScopedEntry | undefined {
  const colon = entry.indexOf(":");
  if (colon <= 0) {
    return undefined;
  }
  const scope = entry.slice(0, colon);
  const pattern = entry.slice(colon + 1);
  if (!scopes.has(scope) || !pattern || hasDotSegment(pattern.replace(/\/\*\*$/, ""))) {
    return undefined;
  }
  if (pattern.endsWith("/**")) {
    const child = pattern.slice(0, -3);
    if (!child || child.endsWith("/")) {
      return undefined;
    }
    return { kind: "tree", scope, child };
  }
  if (pattern.includes("*")) {
    return undefined;
  }
  return { kind: "file", scope, relativeFile: pattern };
}
