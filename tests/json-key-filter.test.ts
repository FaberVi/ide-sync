import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  DEFAULT_EXCLUDE_JSON_KEYS,
  excludeJsonKeysForSyncKey,
  readExcludeJsonKeys,
  restoreExcludedJsonKeys,
  stripExcludedJsonKeys,
} from "../src/json-key-filter.js";

const KEY = "python.defaultInterpreterPath";

function pretty(obj: Record<string, unknown>): Buffer {
  return Buffer.from(JSON.stringify(obj, null, 4), "utf8");
}

describe("json-key-filter", () => {
  it("defaults excludeJsonKeys to python.defaultInterpreterPath", () => {
    expect(DEFAULT_EXCLUDE_JSON_KEYS).toEqual([KEY]);
    expect(readExcludeJsonKeys()).toEqual([KEY]);
  });

  it("adds the machine-local shell key only for the devin agent config", () => {
    expect(excludeJsonKeysForSyncKey("devin-agent/config.json")).toEqual([KEY, ["shell"]]);
    expect(excludeJsonKeysForSyncKey("devin-ide/settings.json")).toEqual([KEY]);
    expect(excludeJsonKeysForSyncKey("dot-agents/skills/demo/data.json")).toEqual([KEY]);
  });

  it("adds antigravity config machine-local keys (top-level and nested) only for dot-gemini/config.json", () => {
    expect(excludeJsonKeysForSyncKey("dot-gemini/config.json")).toEqual([
      KEY,
      ["plugins"],
      ["userSettings", "remoteControlHostname"],
    ]);
    expect(excludeJsonKeysForSyncKey("antigravity-user/settings.json")).toEqual([KEY]);

    const keys = excludeJsonKeysForSyncKey("dot-gemini/config.json");
    const local = pretty({
      plugins: { swarm: {} },
      userSettings: {
        autoExecutionPolicy: "prompt",
        remoteControlHostname: "this-machine",
      },
    });
    const stripped = JSON.parse(stripExcludedJsonKeys(local, keys).toString("utf8")) as {
      plugins?: unknown;
      userSettings?: Record<string, unknown>;
    };
    expect(stripped.plugins).toBeUndefined();
    expect(stripped.userSettings).toEqual({ autoExecutionPolicy: "prompt" });

    const remote = pretty({
      userSettings: { autoExecutionPolicy: "allow" },
    });
    const restored = JSON.parse(
      restoreExcludedJsonKeys(remote, local, keys).toString("utf8")
    ) as { plugins?: unknown; userSettings?: Record<string, unknown> };
    // Machine-local keys are stripped from the synced copy but the local
    // machine's own values are restored on pull.
    expect(restored.plugins).toEqual({ swarm: {} });
    expect(restored.userSettings).toEqual({
      autoExecutionPolicy: "allow",
      remoteControlHostname: "this-machine",
    });
  });

  it("creates the intermediate object only when restoring into a missing parent", () => {
    const keys = excludeJsonKeysForSyncKey("dot-gemini/config.json");
    const local = pretty({
      userSettings: { remoteControlHostname: "this-machine" },
    });
    const noParent = pretty({ other: 1 });
    const restoredMissing = JSON.parse(
      restoreExcludedJsonKeys(noParent, local, keys).toString("utf8")
    ) as { userSettings?: unknown };
    expect(restoredMissing.userSettings).toEqual({
      remoteControlHostname: "this-machine",
    });
    // A non-object parent that EXISTS is never clobbered with {}: its
    // value is remote content, and dropping it silently is worse than
    // skipping this machine-local restore.
    const badParent = pretty({ userSettings: "oops" });
    const restoredBad = JSON.parse(
      restoreExcludedJsonKeys(badParent, local, keys).toString("utf8")
    ) as { userSettings?: unknown };
    expect(restoredBad.userSettings).toBe("oops");
  });

  it("never pollutes Object.prototype via __proto__ segments", () => {
    const keys = ["__proto__/polluted"];
    const local = Buffer.from(JSON.stringify({ ["__proto__"]: { polluted: 123 } }), "utf8");
    const remote = Buffer.from("{}", "utf8");
    const restored = restoreExcludedJsonKeys(remote, local, keys).toString("utf8");
    expect(JSON.parse(restored)).toEqual({});
    expect(
      (Object.prototype as Record<string, unknown>)["polluted"]
    ).toBeUndefined();
    const stripped = stripExcludedJsonKeys(
      Buffer.from(JSON.stringify({ ["__proto__"]: { polluted: 123 }, keep: 1 }), "utf8"),
      keys
    ).toString("utf8");
    expect(JSON.parse(stripped)).toEqual({
      ["__proto__"]: { polluted: 123 },
      keep: 1,
    });
    expect(
      (Object.prototype as Record<string, unknown>)["polluted"]
    ).toBeUndefined();
  });

  it("never pollutes via a middle __proto__ segment", () => {
    const local = Buffer.from(
      JSON.stringify({ a: { ["__proto__"]: { polluted: 123 } } }),
      "utf8"
    );
    const remote = Buffer.from(JSON.stringify({ a: {} }), "utf8");
    const restored = restoreExcludedJsonKeys(
      remote,
      local,
      ["a/__proto__/polluted"]
    ).toString("utf8");
    expect(JSON.parse(restored)).toEqual({ a: {} });
    expect(
      (Object.prototype as Record<string, unknown>)["polluted"]
    ).toBeUndefined();
    const stripped = stripExcludedJsonKeys(local, ["a/__proto__/polluted"]).toString(
      "utf8"
    );
    expect(JSON.parse(stripped)).toEqual({
      a: { ["__proto__"]: { polluted: 123 } },
    });
    expect(
      (Object.prototype as Record<string, unknown>)["polluted"]
    ).toBeUndefined();
  });

  it("never pollutes via a constructor/prototype path", () => {
    const local = Buffer.from(
      JSON.stringify({ a: { constructor: { prototype: { polluted: 123 } } } }),
      "utf8"
    );
    const remote = Buffer.from(JSON.stringify({ a: {} }), "utf8");
    const restored = restoreExcludedJsonKeys(
      remote,
      local,
      ["a/constructor/prototype"]
    ).toString("utf8");
    expect(JSON.parse(restored)).toEqual({ a: {} });
    expect(
      (Object.prototype as Record<string, unknown>)["polluted"]
    ).toBeUndefined();
  });

  it("never pollutes via middle-segment array paths", () => {
    const stripKeys = [["a", "__proto__", "polluted"]] as const;
    const local = Buffer.from(
      JSON.stringify({ a: { ["__proto__"]: { polluted: 123 } } }),
      "utf8"
    );
    const stripped = stripExcludedJsonKeys(local, stripKeys).toString("utf8");
    expect(JSON.parse(stripped)).toEqual({
      a: { ["__proto__"]: { polluted: 123 } },
    });
    const remote = Buffer.from(JSON.stringify({ a: {} }), "utf8");
    const restored = restoreExcludedJsonKeys(remote, local, stripKeys).toString(
      "utf8"
    );
    expect(JSON.parse(restored)).toEqual({ a: {} });
    const ctorLocal = Buffer.from(
      JSON.stringify({ a: { constructor: { prototype: { polluted: 123 } } } }),
      "utf8"
    );
    const ctorRestored = restoreExcludedJsonKeys(remote, ctorLocal, [
      ["a", "constructor", "prototype"],
    ]).toString("utf8");
    expect(JSON.parse(ctorRestored)).toEqual({ a: {} });
    expect(
      (Object.prototype as Record<string, unknown>)["polluted"]
    ).toBeUndefined();
  });

  it("prefers a literal slash-containing top-level key over the nested path", () => {
    const obj = Buffer.from(
      JSON.stringify({ "mime/type": { secret: 1 }, keep: 2 }),
      "utf8"
    );
    expect(
      JSON.parse(stripExcludedJsonKeys(obj, ["mime/type"]).toString("utf8"))
    ).toEqual({ keep: 2 });
    const local = Buffer.from(JSON.stringify({ "mime/type": 5 }), "utf8");
    const restored = restoreExcludedJsonKeys(
      Buffer.from("{}", "utf8"),
      local,
      ["mime/type"]
    ).toString("utf8");
    expect(JSON.parse(restored)).toEqual({ "mime/type": 5 });
    const bothLocal = Buffer.from(
      JSON.stringify({ "a/b": "lit", a: { b: "nested" } }),
      "utf8"
    );
    const bothRestored = restoreExcludedJsonKeys(
      Buffer.from("{}", "utf8"),
      bothLocal,
      ["a/b"]
    ).toString("utf8");
    expect(JSON.parse(bothRestored)).toEqual({ "a/b": "lit" });
  });

  it("strips only listed own keys and keeps remaining order", () => {
    const input = pretty({
      "git.autofetch": true,
      [KEY]: "c:\\\\Users\\\\Vincenzo\\\\python.exe",
      "cursorSync.ui.language": "it",
    });
    const stripped = JSON.parse(stripExcludedJsonKeys(input, [KEY]).toString("utf8")) as Record<
      string,
      unknown
    >;
    expect(stripped).toEqual({
      "git.autofetch": true,
      "cursorSync.ui.language": "it",
    });
    expect(Object.keys(stripped)).toEqual(["git.autofetch", "cursorSync.ui.language"]);
  });

  it("returns the original buffer when listed keys are absent, JSON is invalid, or the value is an array", () => {
    const noKey = pretty({ "git.autofetch": true });
    const jsonc = Buffer.from('{"a": 1, // comment\n"b": 2}', "utf8");
    const arrayBuf = Buffer.from('["python.defaultInterpreterPath"]', "utf8");
    expect(stripExcludedJsonKeys(noKey, [KEY])).toBe(noKey);
    expect(stripExcludedJsonKeys(jsonc, [KEY])).toBe(jsonc);
    expect(stripExcludedJsonKeys(arrayBuf, [KEY])).toBe(arrayBuf);
    expect(stripExcludedJsonKeys(noKey, [])).toBe(noKey);
  });

  it("restore copies listed keys from local onto stripped remote", () => {
    const remote = pretty({
      "git.autofetch": true,
      [KEY]: "c:\\\\Users\\\\Vincenzo\\\\python.exe",
      theme: "dark",
    });
    const local = pretty({
      "git.autofetch": false,
      [KEY]: "c:\\\\Users\\\\Utente\\\\python.exe",
    });
    const restored = JSON.parse(
      restoreExcludedJsonKeys(remote, local, [KEY]).toString("utf8")
    ) as Record<string, unknown>;
    expect(restored[KEY]).toBe("c:\\\\Users\\\\Utente\\\\python.exe");
    expect(restored.theme).toBe("dark");
    expect(restored["git.autofetch"]).toBe(true);
  });

  it("restore omits excluded keys when local is empty or not a JSON object", () => {
    const remote = pretty({
      theme: "dark",
      [KEY]: "c:\\\\Users\\\\Vincenzo\\\\python.exe",
    });
    const stripped = JSON.parse(
      restoreExcludedJsonKeys(remote, Buffer.alloc(0), [KEY]).toString("utf8")
    ) as Record<string, unknown>;
    expect(stripped).toEqual({ theme: "dark" });

    const invalidLocal = restoreExcludedJsonKeys(
      remote,
      Buffer.from("{not json", "utf8"),
      [KEY]
    );
    expect(JSON.parse(invalidLocal.toString("utf8"))).toEqual({ theme: "dark" });
  });

  it("strips keys from JSONC textually, preserving comments elsewhere", () => {
    const jsonc = Buffer.from(
      [
        "{",
        "  // user settings",
        '  "plugins": { "local": true },',
        '  "userSettings": {',
        '    "remoteControlHostname": "this-machine", // per-machine',
        '    "autoExecution": "always"',
        "  },",
        '  "theme": "dark", /* keep */',
        "}",
        "",
      ].join("\n"),
      "utf8"
    );
    const out = stripExcludedJsonKeys(jsonc, [
      ["plugins"],
      ["userSettings", "remoteControlHostname"],
    ]).toString("utf8");
    expect(out).not.toContain("remoteControlHostname");
    expect(out).not.toContain("plugins");
    expect(out).toContain("// user settings");
    expect(out).toContain("/* keep */");
    expect(out).toContain('"autoExecution": "always"');
    expect(out).toContain('"theme": "dark"');
  });
});
