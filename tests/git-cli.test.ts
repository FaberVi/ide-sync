import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  gitAuthConfigArgs,
  githubHttpsUrl,
  redactGitArgs,
  runGit,
  __resetGitPathCacheForTests,
  __setGitSpawnForTests,
} from "../src/git-cli.js";

describe("git-cli auth", () => {
  it("puts the PAT in http.extraHeader, never in the GitHub URL", () => {
    const pat = "ghp_super_secret_token";
    const args = gitAuthConfigArgs(pat);
    expect(args).toEqual([
      "-c",
      "credential.helper=",
      "-c",
      expect.stringMatching(/^http\.extraHeader=AUTHORIZATION: basic /i),
    ]);
    expect(args.join(" ")).not.toContain(pat);
    // The basic credentials must decode to x-access-token:<pat>, the exact
    // username GitHub requires for PAT auth over HTTPS.
    const header = args.find((a) => a.startsWith("http.extraHeader="))!;
    const encoded = header.slice("http.extraHeader=AUTHORIZATION: basic ".length);
    expect(Buffer.from(encoded, "base64").toString("utf8")).toBe(
      `x-access-token:${pat}`
    );
    expect(githubHttpsUrl("acme", "backup")).toBe("https://github.com/acme/backup.git");
    expect(githubHttpsUrl("acme", "backup")).not.toContain("@");
  });

  it("githubHttpsUrl interpolates owner/repo raw (callers gate via parseOwnerRepo)", () => {
    expect(githubHttpsUrl("a b", "c/d")).toBe("https://github.com/a b/c/d.git");
    expect(githubHttpsUrl("..", "x@y")).toBe("https://github.com/../x@y.git");
  });

  it("redacts extraHeader values in logged args", () => {
    const args = [
      ...gitAuthConfigArgs("ghp_secret"),
      "fetch",
      "origin",
    ];
    const redacted = redactGitArgs(args);
    expect(redacted).toContain("http.extraHeader=<redacted>");
    expect(redacted.join(" ")).not.toContain("ghp_secret");
    expect(redacted).toContain("fetch");
  });

  it("refuses git args that embed a token in a GitHub URL", async () => {
    __resetGitPathCacheForTests();
    await expect(
      runGit({
        args: ["clone", "https://x-access-token:ghp_secret@github.com/acme/backup.git"],
      })
    ).rejects.toThrow(/token embedded in a URL/i);
    __resetGitPathCacheForTests();
  });

  it("kills the git child when the command times out", async () => {
    __resetGitPathCacheForTests();
    let killed = false;
    __setGitSpawnForTests((_command, args) => {
      const child = new EventEmitter() as ChildProcess;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      child.stdout = stdout;
      child.stderr = stderr;
      // No pid: killChildProcess on win32 would otherwise run a REAL
      // `taskkill /PID <pid> /T /F` against a possibly-live process.
      // exitCode/signalCode must be null (like a real running child):
      // killChildProcess treats a non-null exitCode as already exited.
      Object.assign(child, { killed: false, exitCode: null, signalCode: null });
      child.kill = (() => {
        killed = true;
        Object.assign(child, { killed: true });
        queueMicrotask(() => child.emit("close", 1));
        return true;
      }) as ChildProcess["kill"];
      if (args[0] === "--version") {
        queueMicrotask(() => child.emit("close", 0));
      }
      return child;
    });
    try {
      await expect(runGit({ args: ["status"], timeoutMs: 30 })).rejects.toThrow(/timed out/i);
      expect(killed).toBe(true);
    } finally {
      __setGitSpawnForTests(undefined);
      __resetGitPathCacheForTests();
    }
  });
});
