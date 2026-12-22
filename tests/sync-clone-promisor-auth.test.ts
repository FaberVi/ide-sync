import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const runGitMock = vi.hoisted(() => vi.fn());

vi.mock("../src/git-cli.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/git-cli.js")>();
  return {
    ...actual,
    runGit: runGitMock,
  };
});

vi.mock("../src/diagnostics.js", () => ({
  getLogger: () => ({ appendLine: vi.fn() }),
}));

vi.mock("../src/sync-abort.js", () => ({
  throwIfAborted: vi.fn(),
}));

import { GitError } from "../src/git-cli.js";
import { maybeDiscoverDestinationPath } from "../src/sync-clone.js";

describe("partial clone destination discovery auth", () => {
  let tmp: string | undefined;

  afterEach(async () => {
    runGitMock.mockReset();
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = undefined;
    }
  });

  it("passes the token to cat-file and sparse-checkout so missing blobs can be fetched", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-promisor-auth-"));
    await fs.mkdir(path.join(tmp, "cursor-sync"), { recursive: true });
    await fs.writeFile(
      path.join(tmp, "cursor-sync", "manifest.json"),
      JSON.stringify({ schemaVersion: 1, host: "cursor", files: {} })
    );

    runGitMock.mockImplementation(
      async (options: { args: string[]; pat?: string }) => {
        if (options.args[0] === "cat-file") {
          const spec = options.args[2] ?? "";
          if (spec === "HEAD:cursor-sync/manifest.json") {
            return { stdout: "", stderr: "", code: 0 };
          }
          throw new GitError("path does not exist", {
            code: 128,
            stdout: "",
            stderr: "path does not exist",
            args: options.args,
          });
        }
        return { stdout: "", stderr: "", code: 0 };
      }
    );

    await maybeDiscoverDestinationPath(
      tmp,
      {
        owner: "FaberVi",
        repo: "ide-sync-data",
        branch: "grok-build",
        basePath: "ide-sync",
      },
      "ghp_test_token"
    );

    const promisorCalls = runGitMock.mock.calls.filter((call) => {
      const args = (call[0] as { args: string[] }).args;
      return (
        args[0] === "cat-file" ||
        args[0] === "sparse-checkout" ||
        args[0] === "ls-tree"
      );
    });
    expect(promisorCalls.length).toBeGreaterThan(0);
    for (const call of promisorCalls) {
      expect((call[0] as { pat?: string }).pat).toBe("ghp_test_token");
    }
    expect(
      runGitMock.mock.calls.some((call) => {
        const args = (call[0] as { args: string[] }).args;
        return args[0] === "cat-file" && args[2] === "HEAD:sync-data/manifest.json";
      })
    ).toBe(true);
  });
});
