import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { collectRepoFullNames, placeholderTreeBody } from "../src/github-repo.js";
import {
  runMainBranchMigration,
  type MainBranchMigrationDeps,
} from "../src/migrate-host-branch.js";
import { buildRepoSyncState, effectiveSyncBranch, hostSyncBranch } from "../src/remote/destination.js";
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
  const deps: MainBranchMigrationDeps = {
    savedBranch: "main",
    hostBranch: "grok-build",
    otherBranch: "devin",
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
      return { ok: true };
    },
    setDefaultBranch: async (branch) => {
      calls.push(`default:${branch}`);
      return { ok: true };
    },
    readDefaultBranch: async () => {
      calls.push("read-default");
      return { ok: true, branch: "grok-build" };
    },
    deleteBranch: async (branch) => {
      calls.push(`delete:${branch}`);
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
  });

  it("keeps the saved branch until the repo is marked migrated", () => {
    expect(effectiveSyncBranch(settings, undefined, "Grok Build")).toBe("main");
    expect(effectiveSyncBranch(settings, "acme/backup", "Grok Build")).toBe("grok-build");
    expect(effectiveSyncBranch(settings, "acme/backup", "Devin Desktop")).toBe("devin");
  });
});

describe("empty branch tree", () => {
  it("does not send an empty tree array", () => {
    const first = placeholderTreeBody();
    expect(first.tree.length).toBe(1);
    expect(first.tree[0]?.path).toBe(".gitkeep");
    expect(first.tree[0]?.content).toBe("\n");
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
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("skipped");
    expect(result.notify).toBe(true);
    expect(result.message).toMatch(/main was kept/);
    expect(deps.calls).toContain("delete:grok-build");
    expect(deps.calls).toContain("delete:devin");
    expect(deps.calls).not.toContain("delete:main");
    expect(deps.calls).not.toContain("reclone");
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
  });

  it("continues the sync when main and the host branch are both missing", async () => {
    const deps = migrationDeps({
      getBranchSha: async () => ({ ok: true, sha: undefined }),
    });
    const result = await runMainBranchMigration(deps);
    expect(result.status).toBe("skipped");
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
