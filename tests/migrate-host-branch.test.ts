import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

// Capture channel for destination.ts warn-once diagnostics (dynamic
// import of ../diagnostics.js). `fail` makes appendLine throw so tests
// can prove a failed log does not record the warned key.
const warnLog = vi.hoisted(() => ({ lines: [] as string[], fail: false }));
vi.mock("../src/diagnostics.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/diagnostics.js")>();
  const channel = {
    name: "ide-sync-test",
    appendLine: (line: string) => {
      if (warnLog.fail) {
        throw new Error("log unavailable");
      }
      warnLog.lines.push(line);
    },
    append: () => undefined,
    show: () => undefined,
    hide: () => undefined,
    replace: () => undefined,
    clear: () => undefined,
    dispose: () => undefined,
  };
  return {
    ...actual,
    getLogger: () =>
      channel as unknown as ReturnType<typeof actual.getLogger>,
  };
});

import { collectRepoFullNames, placeholderTreeBody } from "../src/github-repo.js";
import {
  migrationConfirmModalText,
  runMainBranchMigration,
  type MainBranchMigrationDeps,
} from "../src/migrate-host-branch.js";
import {
  activeManifestHost,
  buildRepoSyncState,
  effectiveSyncBranch,
  hostSyncBranch,
} from "../src/remote/destination.js";
import { renderSettingsPane, readSettingsValues, updateSettingValue } from "../src/sidebar/settings-tab.js";

const settings = {
  type: "repo" as const,
  repo: "acme/backup",
  branch: "main",
  path: "sync-data",
};

function migrationDeps(
  patch: Partial<MainBranchMigrationDeps> = {}
): MainBranchMigrationDeps & { calls: string[] } {
  const calls: string[] = [];
  const shas = new Map<string, string>([["main", "aaa"]]);
  let defaultBranch = "main";
  const deps: MainBranchMigrationDeps = {
    savedBranch: "main",
    hostBranch: "grok-build",
    otherBranches: ["devin", "antigravity"],
    repoId: "acme/backup",
    migratedFor: undefined,
    getBranchSha: async (branch) => {
      calls.push(`get:${branch}`);
      return { ok: true, sha: shas.get(branch) };
    },
    createBranch: async (branch, sha) => {
      calls.push(`create:${branch}:${sha}`);
      shas.set(branch, sha);
      return { ok: true };
    },
    createEmptyBranch: async (branch) => {
      calls.push(`empty:${branch}`);
      shas.set(branch, `empty-${branch}`);
      return { ok: true };
    },
    setDefaultBranch: async (branch) => {
      calls.push(`default:${branch}`);
      defaultBranch = branch;
      return { ok: true };
    },
    readDefaultBranch: async () => {
      calls.push("read-default");
      return { ok: true, branch: defaultBranch };
    },
    deleteBranch: async (branch) => {
      calls.push(`delete:${branch}`);
      shas.delete(branch);
      return { ok: true };
    },
    cloneExists: async () => false,
    assertAlignedWithMain: async () => ({ ok: true }),
    assertCloneMatchesSha: async () => ({ ok: true }),
    confirm: async () => {
      calls.push("confirm");
      return true;
    },
    reclone: async () => {
      calls.push("reclone");
      return { ok: true };
    },
  };
  return { calls, ...deps, ...patch };
}

describe("host branch", () => {
  it("names Grok Build and Devin branches", () => {
    expect(hostSyncBranch("Grok Build")).toBe("grok-build");
    expect(hostSyncBranch("Cursor")).toBe("grok-build");
    expect(hostSyncBranch("Devin Desktop")).toBe("devin");
    expect(hostSyncBranch("Windsurf")).toBe("devin");
    expect(hostSyncBranch("Antigravity IDE")).toBe("antigravity");
    expect(hostSyncBranch("Antigravity")).toBe("antigravity");
  });

  it("keeps the saved branch until the repo is marked migrated", () => {
    expect(effectiveSyncBranch(settings, undefined, "Grok Build")).toBe("main");
    expect(effectiveSyncBranch(settings, "acme/backup", "Grok Build")).toBe("grok-build");
    expect(effectiveSyncBranch(settings, "acme/backup", "Devin Desktop")).toBe("devin");
  });

  it("never trusts another host's fleet branch as the saved branch", () => {
    const onDevinBranch = { ...settings, branch: "devin" };
    expect(effectiveSyncBranch(onDevinBranch, undefined, "Grok Build")).toBe("main");
    expect(effectiveSyncBranch(onDevinBranch, undefined, "Antigravity IDE")).toBe("main");
    const onGrokBranch = { ...settings, branch: "grok-build" };
    expect(effectiveSyncBranch(onGrokBranch, undefined, "Devin Desktop")).toBe("main");
    // The host's own fleet branch remains a legitimate saved value.
    expect(effectiveSyncBranch(onGrokBranch, undefined, "Grok Build")).toBe("grok-build");
    expect(effectiveSyncBranch(onDevinBranch, undefined, "Devin Desktop")).toBe("devin");
    // Antigravity completes the matrix: foreign on Grok Build and
    // Devin, its own on Antigravity; grok-build is foreign there.
    const onAntigravityBranch = { ...settings, branch: "antigravity" };
    expect(effectiveSyncBranch(onAntigravityBranch, undefined, "Grok Build")).toBe("main");
    expect(effectiveSyncBranch(onAntigravityBranch, undefined, "Devin Desktop")).toBe("main");
    expect(effectiveSyncBranch(onAntigravityBranch, undefined, "Antigravity IDE")).toBe("antigravity");
    expect(effectiveSyncBranch(onGrokBranch, undefined, "Antigravity IDE")).toBe("main");
    // A non-fleet custom branch is untouched by this guard.
    expect(
      effectiveSyncBranch({ ...settings, branch: "my-branch" }, undefined, "Grok Build")
    ).toBe("my-branch");
  });

  it("treats case-variant fleet branch names as foreign (S-6)", () => {
    // Foreign host branch in the wrong case.
    expect(
      effectiveSyncBranch({ ...settings, branch: "Devin" }, undefined, "Grok Build")
    ).toBe("main");
    expect(
      effectiveSyncBranch({ ...settings, branch: "Antigravity" }, undefined, "Devin Desktop")
    ).toBe("main");
    // Own fleet branch in the wrong case also falls back: the saved
    // value is never trusted verbatim, migration stays available.
    expect(
      effectiveSyncBranch({ ...settings, branch: "GROK-BUILD" }, undefined, "Grok Build")
    ).toBe("main");
    expect(
      effectiveSyncBranch({ ...settings, branch: "DEVIN" }, undefined, "Devin Desktop")
    ).toBe("main");
    // Exact own-branch spelling still passes through.
    expect(
      effectiveSyncBranch({ ...settings, branch: "devin" }, undefined, "Devin Desktop")
    ).toBe("devin");
  });

  it("never trusts case variants of the default branch", () => {
    // `Main` is a different branch from `main` on case-sensitive
    // remotes: trusting the spelling would fork the sync.
    expect(
      effectiveSyncBranch({ ...settings, branch: "Main" }, undefined, "Grok Build")
    ).toBe("main");
    expect(
      effectiveSyncBranch({ ...settings, branch: "MAIN" }, undefined, "Devin Desktop")
    ).toBe("main");
    expect(
      effectiveSyncBranch({ ...settings, branch: "main" }, undefined, "Grok Build")
    ).toBe("main");
  });

  it("gives an unsupported host no fleet branch (fails closed to main)", () => {
    expect(hostSyncBranch("Visual Studio Code")).toBe("main");
    expect(activeManifestHost("Visual Studio Code")).toBeUndefined();
    // Pre-migration saved grok-build reads as foreign for unsupported.
    expect(
      effectiveSyncBranch(
        { ...settings, branch: "grok-build" },
        undefined,
        "Visual Studio Code"
      )
    ).toBe("main");
    // Even post-migration an unsupported host lands on main, never on
    // a fleet branch it does not own.
    expect(
      effectiveSyncBranch(settings, "acme/backup", "Visual Studio Code")
    ).toBe("main");
  });

  it("maps manifest hosts per IDE, undefined for unsupported", () => {
    expect(activeManifestHost("Grok Build")).toBe("grokbuild");
    expect(activeManifestHost("Cursor")).toBe("grokbuild");
    expect(activeManifestHost("Devin Desktop")).toBe("devin");
    expect(activeManifestHost("Antigravity IDE")).toBe("antigravity");
  });

  it("does not Unicode-fold lookalike branch names into the guards", () => {
    // ASCII-only folding: `MA\u0130N` (Latin capital I with dot) and a
    // Kelvin-sign `gro\u212A-build` are NOT main/fleet variants — they
    // pass through verbatim as the distinct branch names git sees,
    // instead of being folded (or rejected) by Unicode lowercasing.
    expect(
      effectiveSyncBranch({ ...settings, branch: "MA\u0130N" }, undefined, "Grok Build")
    ).toBe("MA\u0130N");
    expect(
      effectiveSyncBranch({ ...settings, branch: "gro\u212A-build" }, undefined, "Grok Build")
    ).toBe("gro\u212A-build");
    expect(
      effectiveSyncBranch({ ...settings, branch: "DEV\u0130N" }, undefined, "Grok Build")
    ).toBe("DEV\u0130N");
  });

  it("warns once per unsafe branch value, LRU-evicted past the 32-key cap", async () => {
    warnLog.lines.length = 0;
    warnLog.fail = false;
    const unsafeLinesFor = (branch: string): number =>
      warnLog.lines.filter((l) => l.includes(`"${branch}"`)).length;
    const trigger = (branch: string): void => {
      expect(
        effectiveSyncBranch({ ...settings, branch }, undefined, "Grok Build")
      ).toBe("main");
    };
    const branchName = (i: number): string => `-warn-${String(i).padStart(2, "0")}`;

    // Fill the warn set to its 32-key cap, one flush per value so the
    // recording order matches insertion order.
    for (let i = 1; i <= 33; i += 1) {
      const branch = branchName(i);
      trigger(branch);
      await vi.waitFor(() => expect(unsafeLinesFor(branch)).toBe(1));
    }
    // Adding the 33rd value evicted only the oldest (-warn-01):
    // -warn-02 stays silent, -warn-01 warns again (evicting -warn-02).
    trigger(branchName(2));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(unsafeLinesFor(branchName(2))).toBe(1);
    trigger(branchName(1));
    await vi.waitFor(() => expect(unsafeLinesFor(branchName(1))).toBe(2));
    trigger(branchName(2));
    await vi.waitFor(() => expect(unsafeLinesFor(branchName(2))).toBe(2));
    // -warn-04 was never evicted: still silent.
    trigger(branchName(4));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(unsafeLinesFor(branchName(4))).toBe(1);
  });

  it("does not record a warned key when the log write fails (retries later)", async () => {
    warnLog.lines.length = 0;
    const branch = "-warnfail";
    const linesFor = (): number =>
      warnLog.lines.filter((l) => l.includes(`"${branch}"`)).length;
    const trigger = (): void => {
      expect(
        effectiveSyncBranch({ ...settings, branch }, undefined, "Grok Build")
      ).toBe("main");
    };
    warnLog.fail = true;
    trigger();
    trigger();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(linesFor()).toBe(0);
    // The failures above must not have silenced the value: once the
    // log works again the next trigger warns exactly once.
    warnLog.fail = false;
    trigger();
    await vi.waitFor(() => expect(linesFor()).toBe(1));
    trigger();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(linesFor()).toBe(1);
  });
});

describe("migration confirm modal text", () => {
  it("interpolates the host branch into the adoption proceed label", () => {
    const { proceed } = migrationConfirmModalText("adoptHost", [], "antigravity");
    expect(proceed).toBe("Switch to antigravity");
    expect(proceed).not.toContain("{host}");
  });

  it("claims no creation when the other host branches already exist", () => {
    const { message } = migrationConfirmModalText("adoptHost", [], "antigravity");
    expect(message).toContain("already exist");
    expect(message).not.toContain("create empty branch");
    expect(message).not.toContain("{");
  });

  it("names only the missing branches it will create", () => {
    const { message } = migrationConfirmModalText("adoptHost", ["grok-build"], "antigravity");
    expect(message).toContain("grok-build");
    expect(message).not.toContain("devin");
    expect(message).not.toContain("{");
  });

  it("interpolates every placeholder on the move-main path too", () => {
    const withCreates = migrationConfirmModalText("moveMain", ["devin"], "grok-build");
    expect(withCreates.message).toContain("devin");
    expect(withCreates.message).not.toContain("{");
    const withoutCreates = migrationConfirmModalText("moveMain", [], "grok-build");
    expect(withoutCreates.message).toContain("already exist");
    expect(withoutCreates.message).not.toContain("create empty branch");
    expect(withoutCreates.message).not.toContain("{");
  });
});

describe("empty branch tree", () => {
  it("does not send an empty tree array", () => {
    const first = placeholderTreeBody();
    expect(first.tree.map((entry) => entry.path)).toEqual([
      "README.md",
      "ide-sync/.gitkeep",
    ]);
  });
});

describe("repository list", () => {
  it("collects full names across pages", () => {
    expect(
      collectRepoFullNames([
        [{ full_name: "acme/zeta" }, { full_name: "acme/backup" }],
        [{ full_name: "acme/backup" }, {}],
      ])
    ).toEqual(["acme/backup", "acme/zeta"]);
  });
});

describe("main branch migration", () => {
  it("adopts the host branch when leftover main diverges but GitHub default is already the host", async () => {
    const deps = migrationDeps({
      getBranchSha: async (branch) => ({
        ok: true,
        sha: branch === "main" ? "aaa" : branch === "grok-build" ? "bbb" : "ccc",
      }),
      readDefaultBranch: async () => ({ ok: true, branch: "grok-build" }),
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("done");
    expect(deps.calls).toContain("reclone");
    expect(deps.calls).not.toContain("delete:main");
  });

  it.each(["devin", "antigravity"] as const)(
    "adopts %s when leftover main diverges and GitHub default is already a fleet branch",
    async (hostBranch) => {
      const deps = migrationDeps({
        hostBranch,
        otherBranches: ["grok-build", "devin", "antigravity"].filter(
          (branch) => branch !== hostBranch
        ),
        getBranchSha: async (branch) => ({
          ok: true,
          sha:
            branch === "main"
              ? "aaa"
              : branch === hostBranch
                ? "bbb"
                : "ccc",
        }),
        readDefaultBranch: async () => ({ ok: true, branch: "grok-build" }),
      });
      const result = await runMainBranchMigration(deps);
      expect(result.status).toBe("done");
      expect(deps.calls).toContain("reclone");
      expect(deps.calls).not.toContain("delete:main");
    }
  );

  it("creates and adopts a missing host branch when leftover main exists and the default is already a fleet branch", async () => {
    const deps = migrationDeps({
      hostBranch: "devin",
      otherBranches: ["grok-build", "antigravity"],
      readDefaultBranch: async () => ({ ok: true, branch: "grok-build" }),
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("done");
    expect(deps.calls).toContain("empty:devin");
    expect(deps.calls).not.toContain("delete:main");
  });

  it("does not move main when leftover main still matches the host SHA and the default is already a fleet branch", async () => {
    const deps = migrationDeps({
      hostBranch: "devin",
      otherBranches: ["grok-build", "antigravity"],
      getBranchSha: async (branch) => ({
        ok: true,
        sha: branch === "main" || branch === "devin" ? "aaa" : "ccc",
      }),
      readDefaultBranch: async () => ({ ok: true, branch: "grok-build" }),
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("done");
    expect(deps.calls).not.toContain("delete:main");
    expect(deps.calls).not.toContain("default:devin");
  });

  it("skips leftover-main adoption when the clone has unpublished commits", async () => {
    const deps = migrationDeps({
      cloneExists: async () => true,
      assertCloneMatchesSha: async () => ({
        ok: false,
        message: "unpublished",
      }),
      getBranchSha: async (branch) => ({
        ok: true,
        sha: branch === "main" ? "aaa" : branch === "grok-build" ? "bbb" : "ccc",
      }),
      readDefaultBranch: async () => ({ ok: true, branch: "grok-build" }),
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("skipped");
    expect(deps.calls).not.toContain("reclone");
    expect(deps.calls).not.toContain("delete:main");
  });

  it("keeps main when it diverges from the host and GitHub default is still main", async () => {
    const deps = migrationDeps({
      getBranchSha: async (branch) => ({
        ok: true,
        sha: branch === "main" ? "aaa" : branch === "grok-build" ? "bbb" : undefined,
      }),
      readDefaultBranch: async () => ({ ok: true, branch: "main" }),
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("skipped");
    expect(result.notify).toBe(true);
    expect(result.message).toMatch(/already exists and does not match main/);
    expect(deps.calls).not.toContain("reclone");
  });

  it("does not delete main when the clone is not aligned", async () => {
    const deps = migrationDeps({
      cloneExists: async () => true,
      assertAlignedWithMain: async () => ({ ok: false, message: "not aligned" }),
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("skipped");
    expect(deps.calls).not.toContain("confirm");
    expect(deps.calls.some((call) => call.startsWith("delete:"))).toBe(false);
    expect(deps.calls).not.toContain("default:grok-build");
  });

  it("does not delete main when the default branch does not change", async () => {
    const deps = migrationDeps({
      setDefaultBranch: async () => ({ ok: false, message: "protected" }),
      readDefaultBranch: async () => ({ ok: true, branch: "main" }),
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("skipped");
    expect(result.notify).toBe(true);
    expect(result.message).toMatch(/main was kept/);
    expect(deps.calls).toContain("delete:grok-build");
    expect(deps.calls).toContain("delete:devin");
    expect(deps.calls).toContain("delete:antigravity");
    expect(deps.calls.indexOf("delete:antigravity")).toBeLessThan(
      deps.calls.indexOf("delete:devin")
    );
    expect(deps.calls).not.toContain("delete:main");
    expect(deps.calls).not.toContain("reclone");
  });

  it("rolls back created host and devin branches when the antigravity empty branch fails", async () => {
    const deps = migrationDeps();
    const original = deps.createEmptyBranch;
    deps.createEmptyBranch = async (branch) =>
      branch === "antigravity"
        ? { ok: false as const, message: "empty failed" }
        : original(branch);
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("skipped");
    expect(result.message).toMatch(/empty failed/);
    expect(deps.calls).toContain("delete:devin");
    expect(deps.calls).toContain("delete:grok-build");
    expect(deps.calls).not.toContain("delete:main");
    expect(deps.calls).not.toContain("reclone");
  });

  it("does not delete a branch that appears after a failed empty create", async () => {
    let antigravityReads = 0;
    let grokReads = 0;
    let devinCreated = false;
    const deps = migrationDeps({
      getBranchSha: async (branch) => {
        if (branch === "antigravity") {
          antigravityReads += 1;
          // Reads: pre-confirm snapshot, in-loop re-read, post-failure check.
          return { ok: true, sha: antigravityReads > 2 ? "zzz" : undefined };
        }
        if (branch === "grok-build") {
          grokReads += 1;
          return { ok: true, sha: grokReads > 1 ? "aaa" : undefined };
        }
        if (branch === "devin") {
          return { ok: true, sha: devinCreated ? "empty-devin" : undefined };
        }
        return { ok: true, sha: branch === "main" ? "aaa" : undefined };
      },
    });
    const originalCreate = deps.createEmptyBranch;
    deps.createEmptyBranch = async (branch) => {
      if (branch === "antigravity") {
        return { ok: false as const, message: "empty failed" };
      }
      devinCreated = true;
      return originalCreate(branch);
    };
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("skipped");
    expect(deps.calls).not.toContain("delete:antigravity");
    expect(deps.calls).toContain("delete:devin");
    expect(deps.calls).toContain("delete:grok-build");
    expect(deps.calls).not.toContain("delete:main");
  });

  it("surfaces rollback failures in the migration result message", async () => {
    const deps = migrationDeps({
      setDefaultBranch: async () => ({ ok: false, message: "protected" }),
      readDefaultBranch: async () => ({ ok: true, branch: "main" }),
    });
    const originalDelete = deps.deleteBranch;
    deps.deleteBranch = async (branch) =>
      branch === "devin"
        ? { ok: false as const, message: "cannot delete" }
        : originalDelete(branch);
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("skipped");
    expect(result.notify).toBe(true);
    expect(result.message).toMatch(/Rollback incomplete/);
    expect(result.message).toContain("devin");
  });

  it("creates missing other branches empty when main is already gone", async () => {
    const deps = migrationDeps({
      getBranchSha: async (branch) => ({
        ok: true,
        sha: branch === "grok-build" ? "bbb" : undefined,
      }),
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("done");
    expect(deps.calls).toContain("empty:devin");
    expect(deps.calls).toContain("empty:antigravity");
    expect(deps.calls.indexOf("empty:devin")).toBeLessThan(deps.calls.indexOf("reclone"));
    expect(deps.calls.indexOf("empty:antigravity")).toBeLessThan(deps.calls.indexOf("reclone"));
  });

  it("rolls back branches created in this attempt when the clone changes after confirm", async () => {
    let checks = 0;
    const deps = migrationDeps({
      cloneExists: async () => true,
      assertAlignedWithMain: async () => {
        checks += 1;
        return checks === 1 ? { ok: true } : { ok: false, message: "dirty now" };
      },
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("skipped");
    expect(result.message).toBe("dirty now");
    expect(deps.calls).not.toContain("delete:main");
    expect(deps.calls).not.toContain("reclone");
    expect(deps.calls).toContain("delete:grok-build");
  });

  it("does not reclone when the clone moves after confirm and main is already gone", async () => {
    let checks = 0;
    const deps = migrationDeps({
      getBranchSha: async (branch) => ({
        ok: true,
        sha: branch === "grok-build" ? "bbb" : undefined,
      }),
      cloneExists: async () => true,
      assertCloneMatchesSha: async () => {
        checks += 1;
        return checks === 1 ? { ok: true } : { ok: false, message: "moved" };
      },
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("failed");
    expect(result.message).toBe("moved");
    expect(deps.calls).not.toContain("reclone");
  });

  it("fails instead of postponing when an other-branch read fails after main is gone", async () => {
    const deps = migrationDeps({
      getBranchSha: async (branch) =>
        branch === "devin"
          ? { ok: false as const, message: "read boom" }
          : { ok: true, sha: branch === "grok-build" ? "bbb" : undefined },
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("failed");
    expect(deps.calls).not.toContain("reclone");
  });

  it("fails instead of postponing when an other-branch create fails after main is gone", async () => {
    const deps = migrationDeps({
      getBranchSha: async (branch) => ({
        ok: true,
        sha: branch === "grok-build" ? "bbb" : undefined,
      }),
    });
    const originalCreate = deps.createEmptyBranch;
    deps.createEmptyBranch = async (branch) =>
      branch === "devin"
        ? { ok: false as const, message: "create boom" }
        : originalCreate(branch);
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("failed");
    expect(deps.calls).not.toContain("reclone");
  });

  it("surfaces default-restore and host-delete rollback failures in the message", async () => {
    const deps = migrationDeps({
      readDefaultBranch: async () => ({ ok: true, branch: "main" }),
    });
    deps.setDefaultBranch = async (branch) => {
      deps.calls.push(`default:${branch}`);
      return branch === "grok-build"
        ? { ok: true as const }
        : { ok: false as const, message: "restore boom" };
    };
    const originalDelete = deps.deleteBranch;
    deps.deleteBranch = async (branch) =>
      branch === "grok-build"
        ? { ok: false as const, message: "host delete boom" }
        : originalDelete(branch);
    const result = await runMainBranchMigration(deps);
    // Default-restore failure stops the rollback before any branch delete:
    // the Push fails with the uncertain-outcome note instead of postponing
    // on main while the host branch may still be the GitHub default.
    expect(result.status).toBe("failed");
    expect(result.message).toContain("restore boom");
    expect(result.message).toMatch(/default branch may already have moved/);
    expect(deps.calls).not.toContain("delete:grok-build");
    expect(deps.calls).not.toContain("delete:devin");
    expect(deps.calls).not.toContain("delete:antigravity");
  });

  it("adopts a lost-response empty create in the main-gone recovery loop", async () => {
    let devinReads = 0;
    const deps = migrationDeps({
      getBranchSha: async (branch) => {
        if (branch === "devin") {
          devinReads += 1;
          return { ok: true, sha: devinReads > 1 ? "empty-devin" : undefined };
        }
        return {
          ok: true,
          sha: branch === "grok-build" ? "bbb" : undefined,
        };
      },
    });
    const originalCreate = deps.createEmptyBranch;
    deps.createEmptyBranch = async (branch) =>
      branch === "devin"
        ? { ok: false as const, message: "response lost" }
        : originalCreate(branch);
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("done");
    expect(deps.calls).toContain("reclone");
  });

  it("fails with the uncertain-outcome note when the default switch and its verification read both fail", async () => {
    const deps = migrationDeps({
      readDefaultBranch: async () => ({ ok: false as const, message: "read boom" }),
    });
    deps.setDefaultBranch = async (branch) => {
      deps.calls.push(`default:${branch}`);
      return { ok: false as const, message: "switch boom" };
    };
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/default branch may already have moved/);
    expect(deps.calls.some((c) => c.startsWith("delete:"))).toBe(false);
    expect(deps.calls).not.toContain("default:main");
  });

  it("fails with the uncertain-outcome note when delete-main fails and the re-read also fails", async () => {
    let mainReads = 0;
    const deps = migrationDeps({
      getBranchSha: async (branch) => {
        if (branch === "main") {
          mainReads += 1;
          // Reads: initial, pre-delete verify, final pre-delete re-read,
          // then the post-delete-failure re-read fails.
          return mainReads > 3
            ? { ok: false as const, message: "main re-read boom" }
            : { ok: true, sha: "aaa" };
        }
        if (branch === "grok-build") {
          return { ok: true, sha: "aaa" };
        }
        return { ok: true, sha: undefined };
      },
    });
    const originalDelete = deps.deleteBranch;
    deps.deleteBranch = async (branch) => {
      if (branch === "main") {
        deps.calls.push("delete:main");
        return { ok: false as const, message: "response lost" };
      }
      return originalDelete(branch);
    };
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/default branch may already have moved/);
    expect(deps.calls).not.toContain("delete:devin");
    expect(deps.calls).not.toContain("delete:grok-build");
  });

  it("fails instead of postponing when host-branch creation verification itself fails", async () => {
    let grokReads = 0;
    const deps = migrationDeps({
      getBranchSha: async (branch) => {
        if (branch === "grok-build") {
          grokReads += 1;
          return grokReads === 1
            ? { ok: true, sha: undefined }
            : { ok: false as const, message: "verify boom" };
        }
        return { ok: true, sha: branch === "main" ? "aaa" : undefined };
      },
    });
    const originalCreate = deps.createBranch;
    deps.createBranch = async (branch, sha) => {
      deps.calls.push(`create:${branch}:${sha}`);
      return branch === "grok-build"
        ? { ok: false as const, message: "response lost" }
        : originalCreate(branch, sha);
    };
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("failed");
    expect(result.message).toContain("verify boom");
    expect(deps.calls.some((c) => c.startsWith("empty:"))).toBe(false);
  });

  it("does not delete a created other branch whose SHA changed before rollback", async () => {
    let devinSha: string | undefined;
    let grokReads = 0;
    const deps = migrationDeps({
      getBranchSha: async (branch) => {
        if (branch === "devin") {
          return { ok: true, sha: devinSha };
        }
        if (branch === "main") {
          return { ok: true, sha: "aaa" };
        }
        if (branch === "grok-build") {
          grokReads += 1;
          return { ok: true, sha: grokReads > 1 ? "aaa" : undefined };
        }
        return { ok: true, sha: undefined };
      },
    });
    const originalCreate = deps.createEmptyBranch;
    deps.createEmptyBranch = async (branch) => {
      if (branch === "devin") {
        devinSha = "empty-devin";
        return originalCreate(branch);
      }
      if (branch === "antigravity") {
        // Another host pushed real content onto its branch meanwhile.
        devinSha = "real-content";
        return { ok: false as const, message: "empty boom" };
      }
      return originalCreate(branch);
    };
    const result = await runMainBranchMigration(deps);
    // Foreign content on the branch fails the Push: advancing main could
    // recreate a diverged main if that host's migration already completed.
    expect(result.status).toBe("failed");
    expect(deps.calls).not.toContain("delete:devin");
    expect(result.message).toMatch(/devin changed since creation/);
    expect(result.message).toMatch(/do not delete without verifying/);
  });

  it("does not delete a created other branch when its creation SHA could not be recorded", async () => {
    let devinReads = 0;
    let grokReads = 0;
    const deps = migrationDeps({
      getBranchSha: async (branch) => {
        if (branch === "devin") {
          devinReads += 1;
          // Snapshot + in-loop re-read: absent. All three record attempts
          // fail; the rollback re-read finds the branch the server created.
          if (devinReads >= 3 && devinReads <= 5) {
            return { ok: false as const, message: "record boom" };
          }
          return { ok: true, sha: devinReads > 5 ? "empty-devin" : undefined };
        }
        if (branch === "grok-build") {
          grokReads += 1;
          return { ok: true, sha: grokReads > 1 ? "aaa" : undefined };
        }
        return { ok: true, sha: branch === "main" ? "aaa" : undefined };
      },
    });
    const originalCreate = deps.createEmptyBranch;
    deps.createEmptyBranch = async (branch) =>
      branch === "antigravity"
        ? { ok: false as const, message: "empty boom" }
        : originalCreate(branch);
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("failed");
    expect(deps.calls).not.toContain("delete:devin");
    expect(result.message).toMatch(/devin creation SHA unknown/);
  });

  it("records default-restore, host re-read, and host delete rollback failures", async () => {
    let grokReads = 0;
    const deps = migrationDeps({
      readDefaultBranch: async () => ({ ok: true, branch: "main" }),
    });
    deps.setDefaultBranch = async (branch) => {
      deps.calls.push(`default:${branch}`);
      return branch === "grok-build"
        ? { ok: true as const }
        : { ok: false as const, message: "restore boom" };
    };
    const originalSha = deps.getBranchSha;
    deps.getBranchSha = async (branch) => {
      if (branch === "grok-build") {
        grokReads += 1;
        // Snapshot read (1) and post-create verification reads succeed via
        // the default map; the rollback re-read (after creation) fails.
        if (grokReads > 2) {
          return { ok: false as const, message: "host re-read boom" };
        }
      }
      return originalSha(branch);
    };
    const result = await runMainBranchMigration(deps);
    // Rollback stops at the failed default restore: no host re-read/delete
    // is attempted, and the attempt fails with the uncertain-outcome note.
    expect(result.status).toBe("failed");
    expect(result.message).toContain("restore boom");
    expect(result.message).not.toContain("host re-read boom");
    expect(deps.calls.filter((c) => c.startsWith("delete:"))).toEqual([]);
  });

  it("adopts a lost-response host branch without deleting it on later rollback", async () => {
    const deps = migrationDeps({
      readDefaultBranch: async () => ({ ok: true, branch: "main" }),
    });
    const originalCreate = deps.createBranch;
    deps.createBranch = async (branch, sha) => {
      deps.calls.push(`create:${branch}:${sha}`);
      if (branch === "grok-build") {
        return { ok: false as const, message: "response lost" };
      }
      return originalCreate(branch, sha);
    };
    const originalSha = deps.getBranchSha;
    let grokReads = 0;
    deps.getBranchSha = async (branch) => {
      if (branch === "grok-build") {
        grokReads += 1;
        if (grokReads === 1) {
          return { ok: true, sha: undefined };
        }
        return { ok: true, sha: "aaa" };
      }
      return originalSha(branch);
    };
    const result = await runMainBranchMigration(deps);
    // Adopted host branch left at mainSha: the Push must fail so the next
    // attempt resumes the migration instead of advancing main past it.
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/not deleted by rollback/);
    expect(deps.calls).toContain("delete:devin");
    expect(deps.calls).not.toContain("delete:grok-build");
    expect(deps.calls).not.toContain("delete:main");
  });

  it("does not delete an adopted host branch on later rollback", async () => {
    let grokReads = 0;
    const created = new Set<string>();
    const deps = migrationDeps({
      readDefaultBranch: async () => ({ ok: true, branch: "main" }),
      getBranchSha: async (branch) => {
        if (branch === "grok-build") {
          grokReads += 1;
          return { ok: true, sha: grokReads > 1 ? "aaa" : undefined };
        }
        if (created.has(branch)) {
          return { ok: true, sha: `empty-${branch}` };
        }
        return { ok: true, sha: branch === "main" ? "aaa" : undefined };
      },
    });
    const originalCreateEmpty = deps.createEmptyBranch;
    deps.createEmptyBranch = async (branch) => {
      created.add(branch);
      return originalCreateEmpty(branch);
    };
    const originalCreate = deps.createBranch;
    deps.createBranch = async (branch, sha) => {
      if (branch === "grok-build") {
        deps.calls.push(`create:${branch}:${sha}`);
        return { ok: false as const, message: "response lost" };
      }
      return originalCreate(branch, sha);
    };
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("failed");
    expect(deps.calls).toContain("delete:devin");
    expect(deps.calls).toContain("delete:antigravity");
    expect(deps.calls).not.toContain("delete:grok-build");
    expect(deps.calls).not.toContain("delete:main");
  });

  it("restores main default before deleting branches after a lost-response default switch", async () => {
    let defaultReads = 0;
    const deps = migrationDeps();
    deps.setDefaultBranch = async (branch) => {
      deps.calls.push(`default:${branch}`);
      return branch === "grok-build"
        ? { ok: false as const, message: "response lost" }
        : { ok: true as const };
    };
    deps.readDefaultBranch = async () => {
      defaultReads += 1;
      if (defaultReads === 1) {
        return { ok: true, branch: "main" };
      }
      return defaultReads === 2
        ? { ok: true, branch: "grok-build" }
        : { ok: true, branch: "main" };
    };
    const originalDelete = deps.deleteBranch;
    deps.deleteBranch = async (branch) =>
      branch === "main"
        ? { ok: false as const, message: "cannot delete main" }
        : originalDelete(branch);
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("skipped");
    expect(deps.calls.indexOf("default:main")).toBeGreaterThan(-1);
    expect(deps.calls.indexOf("default:main")).toBeLessThan(
      deps.calls.indexOf("delete:antigravity")
    );
    expect(deps.calls).toContain("delete:grok-build");
  });

  it("falls through to reclone when delete-main response is lost but main is gone", async () => {
    let mainReads = 0;
    let grokReads = 0;
    const deps = migrationDeps({
      getBranchSha: async (branch) => {
        if (branch === "main") {
          mainReads += 1;
          // Reads: initial, pre-delete verify, final pre-delete re-read,
          // then the post-delete-failure check sees main gone.
          return { ok: true, sha: mainReads <= 3 ? "aaa" : undefined };
        }
        if (branch === "grok-build") {
          grokReads += 1;
          return { ok: true, sha: grokReads > 1 ? "aaa" : undefined };
        }
        return { ok: true, sha: undefined };
      },
    });
    const originalDelete = deps.deleteBranch;
    deps.deleteBranch = async (branch) => {
      if (branch === "main") {
        deps.calls.push("delete:main");
        return { ok: false as const, message: "response lost" };
      }
      return originalDelete(branch);
    };
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("done");
    expect(deps.calls).toContain("reclone");
    expect(deps.calls).not.toContain("delete:devin");
  });

  it("restores main as the default when the new default cannot be read", async () => {
    const deps = migrationDeps({
      readDefaultBranch: async () => ({ ok: false, message: "read failed" }),
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("skipped");
    expect(result.notify).toBe(true);
    const restoredAt = deps.calls.indexOf("default:main");
    const deletedHostAt = deps.calls.indexOf("delete:grok-build");
    expect(restoredAt).toBeGreaterThan(-1);
    expect(deletedHostAt).toBeGreaterThan(restoredAt);
    expect(deps.calls).not.toContain("delete:main");
  });

  it("reclones only after main is deleted", async () => {
    const deps = migrationDeps();
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("done");
    const deletedAt = deps.calls.indexOf("delete:main");
    const reclonedAt = deps.calls.indexOf("reclone");
    expect(deletedAt).toBeGreaterThan(-1);
    expect(reclonedAt).toBeGreaterThan(deletedAt);
    expect(deps.calls).toContain("create:grok-build:aaa");
    expect(deps.calls).toContain("empty:devin");
    expect(deps.calls).toContain("empty:antigravity");
  });

  it("creates and adopts the host branch when main and the host branch are both missing", async () => {
    // A host kind joining after the migration completed (or a fresh
    // repository): the host branch is created empty and adopted instead of
    // letting the sync continue on the saved branch, which would recreate
    // main seeded from the clone's default branch.
    const deps = migrationDeps({
      getBranchSha: async (branch) => ({ ok: true, sha: undefined }),
    });
    const shas = new Map<string, string>();
    deps.getBranchSha = async (branch) => {
      deps.calls.push(`get:${branch}`);
      return { ok: true, sha: shas.get(branch) };
    };
    deps.createEmptyBranch = async (branch) => {
      deps.calls.push(`empty:${branch}`);
      shas.set(branch, `empty-${branch}`);
      return { ok: true };
    };
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("done");
    expect(deps.calls).toContain("empty:grok-build");
    expect(deps.calls).toContain("empty:devin");
    expect(deps.calls).toContain("empty:antigravity");
    expect(deps.calls.indexOf("empty:grok-build")).toBeLessThan(deps.calls.indexOf("reclone"));
    expect(deps.calls).toContain("reclone");
    // The adoption path is non-destructive: it never moves or deletes main.
    expect(deps.calls.some((call) => call.startsWith("delete:"))).toBe(false);
    expect(deps.calls).not.toContain("default:grok-build");
  });

  it("confirms the adoption path with the adoption kind", async () => {
    const kinds: string[] = [];
    const missing: string[][] = [];
    const deps = migrationDeps({
      getBranchSha: async (branch) => ({
        ok: true,
        sha: branch === "grok-build" ? "bbb" : undefined,
      }),
      confirm: async (kind, missingOthers) => {
        kinds.push(kind);
        missing.push(missingOthers);
        return true;
      },
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("done");
    expect(kinds).toEqual(["adoptHost"]);
    expect(missing).toEqual([["devin", "antigravity"]]);
  });

  it("names no branches at the adoption confirm when the other hosts already have theirs", async () => {
    const missing: string[][] = [];
    const deps = migrationDeps({
      getBranchSha: async (branch) => ({
        ok: true,
        sha: branch === "main" ? undefined : `${branch}-sha`,
      }),
      confirm: async (_kind, missingOthers) => {
        missing.push(missingOthers);
        return true;
      },
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("done");
    expect(missing).toEqual([[]]);
    // Existing branches keep their content: nothing is created for them.
    expect(deps.calls).not.toContain("empty:devin");
    expect(deps.calls).not.toContain("empty:antigravity");
  });

  it("names only the missing branches at the adoption confirm", async () => {
    const missing: string[][] = [];
    const deps = migrationDeps({
      getBranchSha: async (branch) => ({
        ok: true,
        sha: branch === "antigravity" ? undefined : branch === "main" ? undefined : `${branch}-sha`,
      }),
      confirm: async (_kind, missingOthers) => {
        missing.push(missingOthers);
        return true;
      },
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("done");
    expect(missing).toEqual([["antigravity"]]);
    expect(deps.calls).toContain("empty:antigravity");
    expect(deps.calls).not.toContain("empty:devin");
  });

  it("confirms the legacy path with the move-main kind", async () => {
    const kinds: string[] = [];
    const missing: string[][] = [];
    const deps = migrationDeps({
      confirm: async (kind, missingOthers) => {
        kinds.push(kind);
        missing.push(missingOthers);
        return true;
      },
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("done");
    expect(kinds).toEqual(["moveMain"]);
    expect(missing).toEqual([["devin", "antigravity"]]);
  });

  it("fails instead of postponing when the host branch create fails and main is gone", async () => {
    const deps = migrationDeps({
      getBranchSha: async () => ({ ok: true, sha: undefined }),
      createEmptyBranch: async () => ({ ok: false as const, message: "create boom" }),
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("failed");
    expect(result.message).toContain("create boom");
    expect(deps.calls).not.toContain("reclone");
  });

  it("adopts a lost-response host branch create when main is gone", async () => {
    const shas = new Map<string, string>();
    const deps = migrationDeps({
      getBranchSha: async (branch) => ({ ok: true, sha: shas.get(branch) }),
    });
    deps.createEmptyBranch = async (branch) => {
      deps.calls.push(`empty:${branch}`);
      // The server did create it, but the response was lost.
      shas.set(branch, `empty-${branch}`);
      return { ok: false as const, message: "response lost" };
    };
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("done");
    expect(deps.calls).toContain("empty:grok-build");
    expect(deps.calls).toContain("reclone");
  });

  it("does not adopt when the created host branch never appears", async () => {
    const deps = migrationDeps({
      getBranchSha: async () => ({ ok: true, sha: undefined }),
    });
    deps.createEmptyBranch = async (branch) => {
      deps.calls.push(`empty:${branch}`);
      return { ok: true };
    };
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("failed");
    expect(result.message).toContain("missing right after its creation");
    expect(deps.calls).not.toContain("confirm");
    expect(deps.calls).not.toContain("reclone");
  });

  it("resumes when the host branch already matches main and the other branch exists", async () => {
    const shas = new Map<string, string>([
      ["main", "aaa"],
      ["grok-build", "aaa"],
      ["devin", "empty"],
    ]);
    const deps = migrationDeps({
      getBranchSha: async (branch) => ({ ok: true, sha: shas.get(branch) }),
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("done");
    expect(deps.calls).not.toContain("create:grok-build:aaa");
    expect(deps.calls).not.toContain("empty:devin");
    expect(deps.calls).toContain("delete:main");
    expect(deps.calls.indexOf("reclone")).toBeGreaterThan(deps.calls.indexOf("delete:main"));
  });

  it("does not delete a local clone that is not the host commit after main is gone", async () => {
    const deps = migrationDeps({
      getBranchSha: async (branch) => ({
        ok: true,
        sha: branch === "grok-build" ? "bbb" : undefined,
      }),
      cloneExists: async () => true,
      assertCloneMatchesSha: async () => ({ ok: false, message: "clone differs" }),
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("failed");
    expect(result.message).toBe("clone differs");
    expect(deps.calls).not.toContain("confirm");
    expect(deps.calls).not.toContain("reclone");
    expect(deps.calls.some((call) => call.startsWith("delete:"))).toBe(false);
  });
});

describe("settings repository picker", () => {
  it("lists repositories and does not edit branch or path", async () => {
    const html = renderSettingsPane(readSettingsValues(), {
      githubConnected: true,
      repositories: ["acme/backup"],
    });
    expect(html).toContain("acme/backup");
    const failedList = renderSettingsPane(readSettingsValues(), {
      githubConnected: true,
      repositories: [],
      repositoryError: "Authentication failed (401)",
    });
    expect(failedList).toContain("Authentication failed (401)");
    expect(html).toContain("next Push");
    expect(html).toContain('id="destination.repo"');
    expect(html).not.toContain('id="destination.branch"');
    expect(html).not.toContain('id="destination.path"');
    await expect(updateSettingValue("destination.branch", "dev")).rejects.toThrow(
      /not allowed/i
    );
  });
});

describe("sync state after migration", () => {
  it("keeps the migration flag when the same repository is written again", () => {
    const previous = {
      lastSyncTimestamp: "2020-01-01T00:00:00.000Z",
      lastSyncDirection: "push" as const,
      localChecksums: {},
      remoteChecksums: {},
      destination: { type: "repo" as const, owner: "acme", repo: "backup", branch: "grok-build" },
      mainBranchMigratedFor: "acme/backup",
    };
    const next = buildRepoSyncState({
      previous,
      owner: "acme",
      repo: "backup",
      branch: "grok-build",
      basePath: "sync-data",
      checksums: {},
      direction: "push",
      completedFileSync: true,
    });
    expect(next.mainBranchMigratedFor).toBe("acme/backup");
  });
});
