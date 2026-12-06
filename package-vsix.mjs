import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const version = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
const out = `ide-sync-${version}.vsix`;
execSync(`npx vsce package --no-dependencies -o ${out}`, { stdio: "inherit" });
console.log(`VSIX: ${out}`);
