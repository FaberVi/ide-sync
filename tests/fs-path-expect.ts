import * as path from "node:path";
import { expect } from "vitest";

export function normFsPath(p: string): string {
  return path.normalize(p).toLowerCase();
}

export function fsPathsEqual(a: string, b: string): boolean {
  return normFsPath(a) === normFsPath(b);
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