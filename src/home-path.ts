import * as path from "node:path";

/**
 * One home/env validation for every source (env vars, homedir(),
 * userInfo()): platform-absolute, and on win32 drive-absolute or UNC
 * with server AND share (`\\host\share`, `//host/share`) — never a
 * drive-less rooted or mixed-separator path, which path.join would
 * resolve against the current drive or a server root. A bare root
 * (`C:\`, `\\host\share\`, `/`) is never a usable home either, and
 * neither is a spelling that only reaches a real directory by
 * collapsing `.` / `..` / blank segments (`C:\..`, `/a/../..`,
 * `C:\ \x`): normalization must not launder a non-home into a home.
 * Extended-length/device spellings (`\\?\`, `//?/`, `//./`) are not
 * home paths regardless of separator style.
 *
 * Leaf module (node:path only) so every host layout resolver can share
 * it without importing the Grok Build roots module.
 */
export function isUsableHomePath(
  v: string | undefined,
  platform: NodeJS.Platform = process.platform
): v is string {
  if (!v) {
    return false;
  }
  const platPath = platform === "win32" ? path.win32 : path.posix;
  if (!platPath.isAbsolute(v)) {
    return false;
  }
  // Raw dot / dot-dot / blank segments are never a real home spelling.
  // Empty strings from leading/doubled separators are artifacts, not
  // segments; a whitespace-only segment is a segment — win32 cannot
  // even represent it faithfully (trailing-space stripping), so the
  // spelling is rejected instead of being silently reinterpreted.
  const rawSegments = v.split(/[\\/]/).filter((s) => s.length > 0);
  if (
    rawSegments.some(
      (s) => s === "." || s === ".." || s.trim().length === 0
    )
  ) {
    return false;
  }
  if (platform === "win32") {
    // Win32 strips trailing dots/spaces per segment: `...`, `.. `,
    // `me.` spellings only "work" by being reinterpreted as a
    // different path (root, parent, another folder). A home spelling
    // that needs that laundering is not a usable home.
    if (
      rawSegments.some((s) => {
        const trimmed = s.replace(/[. ]+$/, "");
        return (
          trimmed !== s || trimmed === "" || trimmed === "." || trimmed === ".."
        );
      })
    ) {
      return false;
    }
  }
  // A spelling that normalizes back to the bare root was a root in
  // disguise (`C:\.`, `//`, `/a/..`).
  const normalized = platPath.normalize(v);
  if (normalized === platPath.parse(v).root) {
    return false;
  }
  if (platform !== "win32") {
    return v !== platPath.parse(v).root;
  }
  // Separator-normalize BEFORE the device-prefix test so `//?/`,
  // `//./`, and `\\?/` spellings are all caught (`?`/` .` device
  // segments included); win32 accepts both separator styles here.
  const winNorm = v.replaceAll("/", "\\");
  if (/^\\\\[?.][\\/]/.test(winNorm)) {
    return false;
  }
  if (rawSegments.some((s) => s === "?" || s === ".")) {
    return false;
  }
  const parsed = path.win32.parse(winNorm);
  const root = parsed.root.replaceAll("/", "\\");
  const isDriveRoot = /^[A-Za-z]:\\$/.test(root);
  const isUncRoot = /^\\\\[^\\]+\\[^\\]+\\$/.test(root);
  if (!isDriveRoot && !isUncRoot) {
    return false;
  }
  // At least one segment beyond the root: `C:\` and `\\host\share\`
  // parse with an empty final name.
  return parsed.name.length > 0;
}
