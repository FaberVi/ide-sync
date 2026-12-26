import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const version = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
// The version lands in the output filename and the packaging command:
// never interpolate an unvalidated value into a shell string.
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error(`Refusing to package: package.json version is not a plain semver: ${JSON.stringify(version)}`);
}
const out = `ide-sync-${version}.vsix`;
execFileSync("pnpm", ["exec", "vsce", "package", "--no-dependencies", "-o", out], {
  stdio: "inherit",
  shell: process.platform === "win32",
});
console.log(`VSIX: ${out}`);
