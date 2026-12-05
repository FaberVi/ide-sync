import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { RESET_CONFIG_KEYS } from "../src/reset-config-keys.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function ideSyncConfigKeys(): string[] {
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const props = pkg.contributes.configuration.properties as Record<string, unknown>;
  return Object.keys(props)
    .filter((key) => key.startsWith("ideSync."))
    .map((key) => key.slice("ideSync.".length));
}

describe("RESET_CONFIG_KEYS", () => {
  it("covers every ideSync configuration property", () => {
    const missing = ideSyncConfigKeys().filter((key) => !RESET_CONFIG_KEYS.includes(key as never));
    expect(missing).toEqual([]);
  });
});