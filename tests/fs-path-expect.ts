import * as fs from "node:fs";
import * as path from "node:path";
import { expect } from "vitest";

function stripExtendedLengthPath(p: string): string {
  let r = p.trim();
  if (process.platform === "win32" && r.startsWith("\\\\?\\")) {
    r = r.slice(4);
    if (r.startsWith("UNC\\")) {
      r = "\\\\" + r.slice(4);
    }
  }
  return r;
}

function canonicalFsPath(p: string): string {
  let r = stripExtendedLengthPath(p);
  try {
    r = fs.realpathSync.native(r);
    r = stripExtendedLengthPath(r);
  } catch {
    // File may not exist; lexical normalize only.
  }
  return path.normalize(r).toLowerCase();
}

export function normFsPath(p: string): string {
  return canonicalFsPath(p);
}

export function fsPathsEqual(a: string, b: string): boolean {
  return canonicalFsPath(a) === canonicalFsPath(b);
}

/** objectContaining matcher for vscode.Uri.fsPath that tolerates Windows normalization. */
export function objectWithFsPath(expectedAbs: string) {
  const resolved = path.resolve(expectedAbs);
  return expect.objectContaining({
    fsPath: expect.toSatisfy((p: string) => fsPathsEqual(p, resolved)),
  });
}

/** file URI matcher (scheme + fsPath) for vscode.diff sides. */
export function fileUriLike(expectedAbs: string) {
  const resolved = path.resolve(expectedAbs);
  return expect.objectContaining({
    scheme: "file",
    fsPath: expect.toSatisfy((p: string) => fsPathsEqual(p, resolved)),
  });
}