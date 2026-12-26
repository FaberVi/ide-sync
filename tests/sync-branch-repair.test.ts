import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const gitCli = vi.hoisted(() => ({
  runGit: vi.fn(),
  gitRevParse: vi.fn(),
  gitCleanFd: vi.fn(),
}));

vi.mock("../src/git-cli.js", () => gitCli);
vi.mock("../src/diagnostics.js", () => ({
  getLogger: () => ({ appendLine: vi.fn() }),
}));
vi.mock("../src/sync-abort.js", () => ({
  throwIfAborted: vi.fn(),
}));

import { repairUnrelatedBranchIfPreserved } from "../src/sync-branch-repair.js";

const LOCAL_SHA = "a".repeat(40);
const ORIGIN_SHA = "b".repeat(40);

function gitExitError(message: string, code = 1): Error & { code: number } {
  return Object.assign(new Error(message), { code });
}

function mockHostShas(): void {
  gitCli.gitRevParse.mockImplementation(async (_cwd: string, ref: string) => {
    if (ref === "refs/heads/devin") {
      return LOCAL_SHA;
    }
    if (ref === "refs/remotes/origin/devin") {
      return ORIGIN_SHA;
    }
    if (
      ref === "refs/heads/grok-build" ||
      ref === "refs/remotes/origin/grok-build"
    ) {
      return "c".repeat(40);
    }
    throw new Error(`unexpected ref ${ref}`);
  });
}

function mockUnrelatedHistories(): void {
  gitCli.runGit.mockImplementation(async (options: { args: string[] }) => {
    if (options.args[0] === "merge-base" && options.args[1] !== "--is-ancestor") {
      throw gitExitError("no merge base");
    }
    return { stdout: "", stderr: "", code: 0 };
  });
}

describe("sync branch repair", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockHostShas();
    mockUnrelatedHistories();
    gitCli.gitCleanFd.mockResolvedValue(undefined);
  });

  it("passes the token to checkout because partial clones can fetch missing blobs", async () => {
    gitCli.runGit.mockImplementation(async (options: { args: string[] }) => {
      if (options.args[0] === "merge-base" && options.args[1] !== "--is-ancestor") {
        throw gitExitError("no merge base");
      }
      if (options.args[0] === "merge-base" && options.args[3] === "refs/heads/grok-build") {
        return { stdout: "", stderr: "", code: 0 };
      }
      if (options.args[0] === "merge-base") {
        throw gitExitError("not an ancestor");
      }
      return { stdout: "", stderr: "", code: 0 };
    });

    const repaired = await repairUnrelatedBranchIfPreserved(
      "/tmp/sync-repo",
      "devin",
      "ghp_test_token"
    );

    expect(repaired).toBe(true);
    const checkout = gitCli.runGit.mock.calls
      .map(([options]) => options as { args: string[]; pat?: string })
      .find((options) => options.args[0] === "checkout");
    expect(checkout?.pat).toBe("ghp_test_token");
  });

  function mockPreservedByLocalGrokBuild(): void {
    gitCli.runGit.mockImplementation(async (options: { args: string[] }) => {
      if (options.args[0] === "merge-base" && options.args[1] !== "--is-ancestor") {
        throw gitExitError("no merge base");
      }
      if (options.args[0] === "merge-base" && options.args[3] === "refs/heads/grok-build") {
        return { stdout: "", stderr: "", code: 0 };
      }
      if (options.args[0] === "merge-base") {
        throw gitExitError("not an ancestor");
      }
      return { stdout: "", stderr: "", code: 0 };
    });
  }

  function runGitArgs(): string[][] {
    return gitCli.runGit.mock.calls.map(
      ([options]) => (options as { args: string[] }).args
    );
  }

  it("writes the preserve ref before the CAS move and checks out the full remote ref", async () => {
    mockPreservedByLocalGrokBuild();

    await expect(
      repairUnrelatedBranchIfPreserved("/tmp/sync-repo", "devin")
    ).resolves.toBe(true);

    const calls = runGitArgs();
    const preserveIdx = calls.findIndex(
      (args) => args[0] === "update-ref" && args[1] === "refs/ide-sync/preserve/devin"
    );
    const casIdx = calls.findIndex(
      (args) => args[0] === "update-ref" && args[1] === "refs/heads/devin"
    );
    const checkoutIdx = calls.findIndex((args) => args[0] === "checkout");
    expect(preserveIdx).toBeGreaterThanOrEqual(0);
    expect(casIdx).toBeGreaterThan(preserveIdx);
    expect(checkoutIdx).toBeGreaterThan(casIdx);
    expect(calls[preserveIdx]).toEqual([
      "update-ref",
      "refs/ide-sync/preserve/devin",
      LOCAL_SHA,
    ]);
    expect(calls[casIdx]).toEqual([
      "update-ref",
      "refs/heads/devin",
      ORIGIN_SHA,
      LOCAL_SHA,
    ]);
    expect(calls[checkoutIdx]).toContain("refs/remotes/origin/devin");
  });

  it("aborts before clean and checkout when the CAS update-ref fails", async () => {
    gitCli.runGit.mockImplementation(async (options: { args: string[] }) => {
      if (options.args[0] === "merge-base" && options.args[1] !== "--is-ancestor") {
        throw gitExitError("no merge base");
      }
      if (options.args[0] === "merge-base" && options.args[3] === "refs/heads/grok-build") {
        return { stdout: "", stderr: "", code: 0 };
      }
      if (options.args[0] === "merge-base") {
        throw gitExitError("not an ancestor");
      }
      if (options.args[0] === "update-ref" && options.args[1] === "refs/heads/devin") {
        throw gitExitError("branch moved");
      }
      return { stdout: "", stderr: "", code: 0 };
    });

    await expect(
      repairUnrelatedBranchIfPreserved("/tmp/sync-repo", "devin")
    ).resolves.toBe(false);
    expect(gitCli.gitCleanFd).not.toHaveBeenCalled();
    expect(runGitArgs().some((args) => args[0] === "checkout")).toBe(false);
  });

  it("aborts before clean and checkout when status fails", async () => {
    gitCli.runGit.mockImplementation(async (options: { args: string[] }) => {
      if (options.args[0] === "merge-base" && options.args[1] !== "--is-ancestor") {
        throw gitExitError("no merge base");
      }
      if (options.args[0] === "merge-base" && options.args[3] === "refs/heads/grok-build") {
        return { stdout: "", stderr: "", code: 0 };
      }
      if (options.args[0] === "merge-base") {
        throw gitExitError("not an ancestor");
      }
      if (options.args[0] === "status") {
        throw gitExitError("status exploded");
      }
      return { stdout: "", stderr: "", code: 0 };
    });

    await expect(
      repairUnrelatedBranchIfPreserved("/tmp/sync-repo", "devin")
    ).resolves.toBe(false);
    expect(gitCli.gitCleanFd).not.toHaveBeenCalled();
    expect(runGitArgs().some((args) => args[0] === "checkout")).toBe(false);
  });

  it("accepts preservation through origin of the other host branch when the local branch is missing", async () => {
    gitCli.gitRevParse.mockImplementation(async (_cwd: string, ref: string) => {
      if (ref === "refs/heads/devin") {
        return LOCAL_SHA;
      }
      if (ref === "refs/remotes/origin/devin") {
        return ORIGIN_SHA;
      }
      if (ref === "refs/remotes/origin/grok-build") {
        return "c".repeat(40);
      }
      throw new Error(`missing ref ${ref}`);
    });
    gitCli.runGit.mockImplementation(async (options: { args: string[] }) => {
      if (options.args[0] === "merge-base" && options.args[1] !== "--is-ancestor") {
        throw gitExitError("no merge base");
      }
      if (
        options.args[0] === "merge-base" &&
        options.args[3] === "refs/remotes/origin/grok-build"
      ) {
        return { stdout: "", stderr: "", code: 0 };
      }
      if (options.args[0] === "merge-base") {
        throw gitExitError("not an ancestor");
      }
      return { stdout: "", stderr: "", code: 0 };
    });

    await expect(
      repairUnrelatedBranchIfPreserved("/tmp/sync-repo", "devin")
    ).resolves.toBe(true);
    expect(
      gitCli.runGit.mock.calls.some(
        ([options]) =>
          (options as { args: string[] }).args[3] === "refs/heads/grok-build"
      )
    ).toBe(false);
  });

  it("does not repair a non-host branch even when it is unrelated", async () => {
    const repaired = await repairUnrelatedBranchIfPreserved("/tmp/sync-repo", "main");

    expect(repaired).toBe(false);
    expect(gitCli.gitRevParse).not.toHaveBeenCalled();
  });

  it("does not repair when the local head is not preserved by the other host branch", async () => {
    gitCli.runGit.mockImplementation(async (options: { args: string[] }) => {
      if (options.args[0] === "merge-base") {
        throw gitExitError("no merge base or not an ancestor");
      }
      return { stdout: "", stderr: "", code: 0 };
    });

    const repaired = await repairUnrelatedBranchIfPreserved("/tmp/sync-repo", "devin");

    expect(repaired).toBe(false);
    expect(
      gitCli.runGit.mock.calls.some(([options]) => (options as { args: string[] }).args[0] === "checkout")
    ).toBe(false);
  });

  it("does not repair branches that share a merge base", async () => {
    gitCli.runGit.mockImplementation(async (options: { args: string[] }) => {
      if (options.args[0] === "merge-base" && options.args[1] !== "--is-ancestor") {
        return { stdout: "c".repeat(40), stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 0 };
    });

    const repaired = await repairUnrelatedBranchIfPreserved("/tmp/sync-repo", "devin");

    expect(repaired).toBe(false);
    expect(
      gitCli.runGit.mock.calls.some(([options]) => (options as { args: string[] }).args[0] === "checkout")
    ).toBe(false);
  });

  it("propagates unexpected merge-base errors instead of repairing", async () => {
    gitCli.runGit.mockImplementation(async (options: { args: string[] }) => {
      if (options.args[0] === "merge-base" && options.args[1] !== "--is-ancestor") {
        throw gitExitError("object file corrupt", 128);
      }
      return { stdout: "", stderr: "", code: 0 };
    });

    await expect(
      repairUnrelatedBranchIfPreserved("/tmp/sync-repo", "devin")
    ).rejects.toThrow("object file corrupt");
    expect(
      gitCli.runGit.mock.calls.some(([options]) => (options as { args: string[] }).args[0] === "checkout")
    ).toBe(false);
  });

  it("repairs the antigravity branch when preserved by the grok-build branch", async () => {
    gitCli.gitRevParse.mockImplementation(async (_cwd: string, ref: string) => {
      if (ref === "refs/heads/antigravity") {
        return LOCAL_SHA;
      }
      if (ref === "refs/remotes/origin/antigravity") {
        return ORIGIN_SHA;
      }
      if (
        ref === "refs/heads/grok-build" ||
        ref === "refs/remotes/origin/grok-build"
      ) {
        return "c".repeat(40);
      }
      throw new Error(`missing ref ${ref}`);
    });
    gitCli.runGit.mockImplementation(async (options: { args: string[] }) => {
      if (options.args[0] === "merge-base" && options.args[1] !== "--is-ancestor") {
        throw gitExitError("no merge base");
      }
      if (
        options.args[0] === "merge-base" &&
        options.args[3] === "refs/heads/grok-build"
      ) {
        return { stdout: "", stderr: "", code: 0 };
      }
      if (options.args[0] === "merge-base") {
        throw gitExitError("not an ancestor");
      }
      return { stdout: "", stderr: "", code: 0 };
    });

    const repaired = await repairUnrelatedBranchIfPreserved(
      "/tmp/sync-repo",
      "antigravity"
    );

    expect(repaired).toBe(true);
    expect(
      gitCli.runGit.mock.calls.some(
        ([options]) =>
          (options as { args: string[] }).args[3] === "refs/heads/grok-build"
      )
    ).toBe(true);
    expect(
      gitCli.runGit.mock.calls.some(
        ([options]) => (options as { args: string[] }).args[0] === "checkout"
      )
    ).toBe(true);
  });

  it("accepts preservation through origin/antigravity only", async () => {
    gitCli.gitRevParse.mockImplementation(async (_cwd: string, ref: string) => {
      if (ref === "refs/heads/devin") {
        return LOCAL_SHA;
      }
      if (ref === "refs/remotes/origin/devin") {
        return ORIGIN_SHA;
      }
      if (ref === "refs/remotes/origin/antigravity") {
        return "c".repeat(40);
      }
      throw new Error(`missing ref ${ref}`);
    });
    gitCli.runGit.mockImplementation(async (options: { args: string[] }) => {
      if (options.args[0] === "merge-base" && options.args[1] !== "--is-ancestor") {
        throw gitExitError("no merge base");
      }
      if (
        options.args[0] === "merge-base" &&
        options.args[3] === "refs/remotes/origin/antigravity"
      ) {
        return { stdout: "", stderr: "", code: 0 };
      }
      if (options.args[0] === "merge-base") {
        throw gitExitError("not an ancestor");
      }
      return { stdout: "", stderr: "", code: 0 };
    });

    const repaired = await repairUnrelatedBranchIfPreserved("/tmp/sync-repo", "devin");

    expect(repaired).toBe(true);
    expect(
      gitCli.runGit.mock.calls.some(
        ([options]) =>
          (options as { args: string[] }).args[3] === "refs/remotes/origin/antigravity"
      )
    ).toBe(true);
    expect(
      gitCli.runGit.mock.calls.some(
        ([options]) =>
          (options as { args: string[] }).args[3] === "refs/heads/antigravity"
      )
    ).toBe(false);
  });

  // Remote branch deleted and recreated as the empty placeholder (fresh
  // root commit) while the clone still holds the unrelated local branch
  // from before the deletion: no merge base, and the local tip is not
  // preserved by any other host branch. The placeholder holds no synced
  // files, so adopting it (old tip kept in the preserve ref) unblocks
  // the first Push instead of reporting "diverged" forever.
  function mockPlaceholderOrigin(innerEntries: string): void {
    gitCli.runGit.mockImplementation(async (options: { args: string[] }) => {
      const args = options.args;
      if (args[0] === "merge-base") {
        throw gitExitError("no merge base or not an ancestor");
      }
      if (args[0] === "ls-tree" && args[2] === ORIGIN_SHA) {
        return { stdout: "README.md\nide-sync\n", stderr: "", code: 0 };
      }
      if (args[0] === "ls-tree" && args[2] === `${ORIGIN_SHA}:ide-sync`) {
        return { stdout: innerEntries, stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 0 };
    });
  }

  it("adopts an empty placeholder origin when histories are unrelated and not preserved", async () => {
    mockPlaceholderOrigin(".gitkeep\n");

    await expect(
      repairUnrelatedBranchIfPreserved("/tmp/sync-repo", "devin", "ghp_test_token")
    ).resolves.toBe(true);

    const calls = runGitArgs();
    expect(
      calls.some(
        (args) =>
          args[0] === "update-ref" && args[1] === "refs/ide-sync/preserve/devin"
      )
    ).toBe(true);
    const checkout = gitCli.runGit.mock.calls
      .map(([options]) => options as { args: string[]; pat?: string })
      .find((options) => options.args[0] === "checkout");
    expect(checkout?.args).toContain("refs/remotes/origin/devin");
    expect(checkout?.pat).toBe("ghp_test_token");
  });

  it("does not adopt a non-placeholder unrelated origin (real synced content stays diverged)", async () => {
    mockPlaceholderOrigin(".gitkeep\nmanifest.json\n");

    await expect(
      repairUnrelatedBranchIfPreserved("/tmp/sync-repo", "devin")
    ).resolves.toBe(false);
    expect(gitCli.gitCleanFd).not.toHaveBeenCalled();
    expect(runGitArgs().some((args) => args[0] === "checkout")).toBe(false);
    expect(
      runGitArgs().some(
        (args) => args[0] === "update-ref" && args[1] === "refs/heads/devin"
      )
    ).toBe(false);
  });
});
