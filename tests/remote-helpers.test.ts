import { describe, it, expect, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  applyRepoSettingsToSyncState,
  cloneIdentityKey,
  normalizeBasePath,
  parseOwnerRepo,
  persistDestinationSettings,
  readDestinationSettings,
  syncStateIdentity,
  DEFAULT_REPO_BASE_PATH,
} from "../src/remote/index.js";
import { isSafeSyncBranchName } from "../src/remote/destination.js";
import {
  __clearMockGlobalConfigKeys,
  __setAppName,
  __setMockGlobalConfig,
  __setMockIdeConfig,
  env,
} from "./__mocks__/vscode.js";
import {
  gitRelativeToRemoteName,
  joinRemotePath,
  remoteNameToGitRelative,
  repoGitPath,
  stripRemotePath,
} from "../src/remote/path-map.js";
import type { SyncState } from "../src/types.js";
import {
  MIN_INTERVAL_SECONDS,
  resolveScheduleInterval,
} from "../src/schedule-interval.js";

describe("parseOwnerRepo", () => {
  it("parses owner/name", () => {
    expect(parseOwnerRepo("acme/cursor-backup")).toEqual({
      owner: "acme",
      repo: "cursor-backup",
    });
  });

  it("parses github URL", () => {
    expect(parseOwnerRepo("https://github.com/acme/cursor-backup.git")).toEqual({
      owner: "acme",
      repo: "cursor-backup",
    });
  });

  it("parses scp, schemeless, tree and query URL forms", () => {
    expect(parseOwnerRepo("git@github.com:acme/backup.git")).toEqual({
      owner: "acme",
      repo: "backup",
    });
    expect(parseOwnerRepo("www.github.com/acme/backup/tree/main/cursor-sync")).toEqual({
      owner: "acme",
      repo: "backup",
    });
    expect(parseOwnerRepo("github.com/acme/backup")).toEqual({
      owner: "acme",
      repo: "backup",
    });
    expect(parseOwnerRepo("https://github.com/acme/backup?tab=readme")).toEqual({
      owner: "acme",
      repo: "backup",
    });
    expect(parseOwnerRepo("https://gitlab.com/acme/backup")).toBeUndefined();
    expect(parseOwnerRepo("git@github.com:2222/acme/backup")).toBeUndefined();
  });

  it("rejects invalid", () => {
    expect(parseOwnerRepo("only-one")).toBeUndefined();
    expect(parseOwnerRepo("acme/repo/extra")).toBeUndefined();
    expect(parseOwnerRepo("-acme/repo")).toBeUndefined();
    expect(parseOwnerRepo("ac me/repo")).toBeUndefined();
    expect(parseOwnerRepo("acme/re po")).toBeUndefined();
    expect(parseOwnerRepo("acme/%2e%2e")).toBeUndefined();
    expect(parseOwnerRepo("https://github.com/acme/")).toBeUndefined();
  });

  it("accepts single-character owner and dotted repo names", () => {
    expect(parseOwnerRepo("a/my.backup_1-2")).toEqual({
      owner: "a",
      repo: "my.backup_1-2",
    });
  });
});

describe("path-map", () => {
  it("joins and strips base path", () => {
    expect(joinRemotePath("cursor-sync", "manifest.json")).toBe("cursor-sync/manifest.json");
    expect(stripRemotePath("cursor-sync", "cursor-sync/manifest.json")).toBe("manifest.json");
    expect(stripRemotePath("cursor-sync", "other/file.json")).toBeUndefined();
    expect(stripRemotePath("cursor-sync", "cursor-sync/grokbuild-user/settings.json")).toBe(
      "grokbuild-user/settings.json"
    );
  });

  it("maps gist-flat names to nested Git relatives", () => {
    expect(remoteNameToGitRelative("manifest.json")).toBe("manifest.json");
    expect(remoteNameToGitRelative("cursor-chat.json")).toBe("cursor-chat.json");
    expect(remoteNameToGitRelative("grokbuild-user--settings.json")).toBe(
      "grokbuild-user/settings.json"
    );
    expect(remoteNameToGitRelative("dot-grokbuild--skills--coding--SKILL.md")).toBe(
      "dot-grokbuild/skills/coding/SKILL.md"
    );
    expect(remoteNameToGitRelative("cursor-user--settings.json")).toBe(
      "cursor-user/settings.json"
    );
    expect(remoteNameToGitRelative("dot-cursor--skills--coding--SKILL.md")).toBe(
      "dot-cursor/skills/coding/SKILL.md"
    );
    expect(repoGitPath("cursor-sync", "grokbuild-user--settings.json")).toBe(
      "cursor-sync/grokbuild-user/settings.json"
    );
    expect(repoGitPath("cursor-sync", "cursor-chat.json")).toBe(
      "cursor-sync/cursor-chat.json"
    );
  });

  it("maps Git relatives back to gist-flat names", () => {
    expect(gitRelativeToRemoteName("manifest.json")).toBe("manifest.json");
    expect(gitRelativeToRemoteName("grokbuild-user--settings.json")).toBe(
      "grokbuild-user--settings.json"
    );
    expect(gitRelativeToRemoteName("grokbuild-user/settings.json")).toBe(
      "grokbuild-user--settings.json"
    );
    expect(gitRelativeToRemoteName("dot-grokbuild/skills/coding/SKILL.md")).toBe(
      "dot-grokbuild--skills--coding--SKILL.md"
    );
  });
});

describe("applyRepoSettingsToSyncState", () => {
  it("replaces saved basePath with current settings path", () => {
    const state: SyncState = {
      lastSyncTimestamp: new Date().toISOString(),
      lastSyncDirection: "push",
      destination: {
        type: "repo",
        owner: "acme",
        repo: "backup",
        branch: "main",
        basePath: "old-path",
      },
      localChecksums: { a: "1" },
      remoteChecksums: { a: "1" },
    };
    const next = applyRepoSettingsToSyncState(state, {
      type: "repo",
      repo: "acme/backup",
      branch: "main",
      path: "new-path",
    });
    expect(next?.destination).toEqual({
      type: "repo",
      owner: "acme",
      repo: "backup",
      branch: "main",
      basePath: "new-path",
    });
    expect(next?.localChecksums).toEqual({ a: "1" });
  });

  it("preserves completedFileSync when only owner/repo case differs", () => {
    const state: SyncState = {
      lastSyncTimestamp: new Date().toISOString(),
      lastSyncDirection: "push",
      destination: {
        type: "repo",
        owner: "acme",
        repo: "backup",
        branch: "main",
        basePath: "cursor-sync",
      },
      localChecksums: {},
      remoteChecksums: {},
      completedFileSync: true,
      cloneIdentity: "acme/backup@main:cursor-sync",
    };
    const next = applyRepoSettingsToSyncState(state, {
      type: "repo",
      repo: "AcMe/BackUp",
      branch: "main",
      path: "cursor-sync",
    });
    expect(next?.completedFileSync).toBe(true);
    expect(next?.cloneIdentity).toBe("acme/backup@main:cursor-sync");
  });

  it("resets completion state when the repository identity really changes", () => {
    const state: SyncState = {
      lastSyncTimestamp: new Date().toISOString(),
      lastSyncDirection: "push",
      destination: {
        type: "repo",
        owner: "other",
        repo: "repo",
        branch: "main",
        basePath: "cursor-sync",
      },
      localChecksums: {},
      remoteChecksums: {},
      completedFileSync: true,
      cloneIdentity: "other/repo@main:cursor-sync",
    };
    const next = applyRepoSettingsToSyncState(state, {
      type: "repo",
      repo: "acme/backup",
      branch: "main",
      path: "cursor-sync",
    });
    expect(next?.completedFileSync).toBe(false);
    expect(next?.cloneIdentity).toBeUndefined();
  });

  it("uses the host branch after migration instead of regressing to the saved branch", () => {
    const state: SyncState = {
      lastSyncTimestamp: new Date().toISOString(),
      lastSyncDirection: "push",
      destination: {
        type: "repo",
        owner: "acme",
        repo: "backup",
        branch: "grok-build",
        basePath: "cursor-sync",
      },
      localChecksums: {},
      remoteChecksums: {},
      completedFileSync: true,
      cloneIdentity: "acme/backup@grok-build:cursor-sync",
      mainBranchMigratedFor: "Acme/Backup",
    };
    const next = applyRepoSettingsToSyncState(state, {
      type: "repo",
      repo: "acme/backup",
      branch: "main",
      path: "cursor-sync",
    });
    expect(next?.destination?.branch).toBe("grok-build");
    // The single effective branch feeds destination AND clone identity:
    // completion state must survive a settings apply after migration.
    expect(next?.completedFileSync).toBe(true);
    expect(next?.cloneIdentity).toBe("acme/backup@grok-build:cursor-sync");
  });

  it("keeps the saved branch when migratedFor names a different repository", () => {
    const state: SyncState = {
      lastSyncTimestamp: new Date().toISOString(),
      lastSyncDirection: "push",
      destination: {
        type: "repo",
        owner: "acme",
        repo: "backup",
        branch: "main",
        basePath: "cursor-sync",
      },
      localChecksums: {},
      remoteChecksums: {},
      mainBranchMigratedFor: "other/repo",
    };
    const next = applyRepoSettingsToSyncState(state, {
      type: "repo",
      repo: "acme/backup",
      branch: "main",
      path: "cursor-sync",
    });
    expect(next?.destination?.branch).toBe("main");
  });

  it("preserves completion when the stored clone identity itself is mixed-case", () => {
    const state: SyncState = {
      lastSyncTimestamp: new Date().toISOString(),
      lastSyncDirection: "push",
      destination: {
        type: "repo",
        owner: "acme",
        repo: "backup",
        branch: "main",
        basePath: "cursor-sync",
      },
      localChecksums: {},
      remoteChecksums: {},
      completedFileSync: true,
      cloneIdentity: "AcMe/BackUp@main:cursor-sync",
    };
    const next = applyRepoSettingsToSyncState(state, {
      type: "repo",
      repo: "ACME/BACKUP",
      branch: "main",
      path: "cursor-sync",
    });
    expect(next?.completedFileSync).toBe(true);
    expect(next?.cloneIdentity).toBe("AcMe/BackUp@main:cursor-sync");
  });

  it("identity helpers are case-insensitive on owner/repo", () => {
    expect(
      cloneIdentityKey({ owner: "AcMe", repo: "BackUp", branch: "main", basePath: "p" })
    ).toBe(
      cloneIdentityKey({ owner: "acme", repo: "backup", branch: "main", basePath: "p" })
    );
    expect(
      syncStateIdentity({
        destination: {
          type: "repo",
          owner: "ACME",
          repo: "BACKUP",
          branch: "main",
          basePath: "p",
        },
      } as SyncState)
    ).toBe("acme/backup@main");
  });

  it("returns undefined when there is no sync state yet", () => {
    expect(
      applyRepoSettingsToSyncState(undefined, {
        type: "repo",
        repo: "acme/backup",
        branch: "main",
        path: "cursor-sync",
      })
    ).toBeUndefined();
  });
});

describe("normalizeBasePath", () => {
  it("strips slashes and falls back to default", () => {
    expect(normalizeBasePath(" /foo/bar/ ")).toBe("foo/bar");
    expect(normalizeBasePath("")).toBe(DEFAULT_REPO_BASE_PATH);
  });
});

describe("readDestinationSettings precedence", () => {
  const previousAppName = () => env.appName;

  it("legacy cursorSync user value beats the host default path", () => {
    const before = previousAppName();
    try {
      __setAppName("Devin Desktop");
      __setMockIdeConfig({});
      __setMockGlobalConfig({ "destination.path": "from-cursor" });
      expect(readDestinationSettings().path).toBe("ide-sync");
    } finally {
      __setAppName(before);
      __clearMockGlobalConfigKeys("destination.path");
      __setMockIdeConfig({});
    }
  });

  it("ideSync user value beats the legacy cursorSync value", () => {
    const before = previousAppName();
    try {
      __setAppName("Devin Desktop");
      __setMockIdeConfig({ "destination.path": "from-ide" });
      __setMockGlobalConfig({ "destination.path": "from-cursor" });
      expect(readDestinationSettings().path).toBe("ide-sync");
    } finally {
      __setAppName(before);
      __setMockIdeConfig({});
      __clearMockGlobalConfigKeys("destination.path");
    }
  });

  it("uses the host default path when no user value exists", () => {
    const before = previousAppName();
    try {
      __setAppName("Devin Desktop");
      __setMockIdeConfig({});
      __clearMockGlobalConfigKeys("destination.path");
      expect(readDestinationSettings().path).toBe("ide-sync");
      __setAppName("Antigravity IDE");
      expect(readDestinationSettings().path).toBe("ide-sync");
    } finally {
      __setAppName(before);
      __setMockIdeConfig({});
    }
  });
});

describe("readDestinationSettings branch guard", () => {
  it("neutralizes case-variant and foreign fleet branches on read", () => {
    const before = env.appName;
    try {
      __setAppName("Cursor");
      __setMockIdeConfig({ "destination.branch": "Main" });
      expect(readDestinationSettings().branch).toBe("main");
      __setMockIdeConfig({ "destination.branch": "devin" });
      expect(readDestinationSettings().branch).toBe("main");
      __setMockIdeConfig({ "destination.branch": "DEVIN" });
      expect(readDestinationSettings().branch).toBe("main");
      __setMockIdeConfig({ "destination.branch": "my-branch" });
      expect(readDestinationSettings().branch).toBe("my-branch");
      __setAppName("Devin Desktop");
      __setMockIdeConfig({ "destination.branch": "DEVIN" });
      expect(readDestinationSettings().branch).toBe("main");
      __setMockIdeConfig({ "destination.branch": "devin" });
      expect(readDestinationSettings().branch).toBe("devin");
      __setMockIdeConfig({ "destination.branch": "grok-build" });
      expect(readDestinationSettings().branch).toBe("main");
      __setAppName("Antigravity IDE");
      __setMockIdeConfig({ "destination.branch": "antigravity" });
      expect(readDestinationSettings().branch).toBe("antigravity");
      __setMockIdeConfig({ "destination.branch": "GROK-BUILD" });
      expect(readDestinationSettings().branch).toBe("main");
    } finally {
      __setAppName(before);
      __setMockIdeConfig({});
    }
  });

  it("persistDestinationSettings canonicalizes main variants and refuses fleet branches", async () => {
    const before = env.appName;
    try {
      __setAppName("Cursor");
      __setMockIdeConfig({ "destination.branch": "my-branch" });
      expect(
        (await persistDestinationSettings({ branch: "Main" })).branch
      ).toBe("main");
      __setMockIdeConfig({ "destination.branch": "my-branch" });
      expect(
        (await persistDestinationSettings({ branch: "devin" })).branch
      ).toBe("my-branch");
      expect(
        (await persistDestinationSettings({ branch: "DEVIN" })).branch
      ).toBe("my-branch");
      __setAppName("Devin Desktop");
      __setMockIdeConfig({ "destination.branch": "my-branch" });
      // Own fleet branch in the wrong case is never persisted either.
      expect(
        (await persistDestinationSettings({ branch: "DEVIN" })).branch
      ).toBe("my-branch");
      expect(
        (await persistDestinationSettings({ branch: "devin" })).branch
      ).toBe("devin");
    } finally {
      __setAppName(before);
      __setMockIdeConfig({});
    }
  });

  it("isSafeSyncBranchName follows check-ref-format per component", () => {
    expect(isSafeSyncBranchName(".backup")).toBe(false);
    expect(isSafeSyncBranchName("a/.lock/b")).toBe(false);
    expect(isSafeSyncBranchName("feature/x.lock")).toBe(false);
    expect(isSafeSyncBranchName("@{1}")).toBe(false);
    expect(isSafeSyncBranchName("a/@{1}")).toBe(false);
    expect(isSafeSyncBranchName("-rf")).toBe(false);
    expect(isSafeSyncBranchName("grok-build")).toBe(true);
    expect(isSafeSyncBranchName("acme/backup")).toBe(true);
  });
});

describe("resolveScheduleInterval", () => {
  it("defaults to disabled when schedule.enabled is unset", () => {
    const resolved = resolveScheduleInterval({
      get: (_key: string) => undefined,
    } as never);
    expect(resolved.enabled).toBe(false);
  });

  it("clamps seconds below minimum", () => {
    const resolved = resolveScheduleInterval({
      get: (key: string) => {
        if (key === "schedule.enabled") return true;
        if (key === "schedule.interval") return 5;
        if (key === "schedule.intervalUnit") return "seconds";
        return undefined;
      },
      inspect: (key: string) =>
        key === "schedule.interval" ? { globalValue: 5 } : undefined,
    } as never);
    expect(resolved.intervalSeconds).toBe(MIN_INTERVAL_SECONDS);
  });

  it("uses minutes unit", () => {
    const resolved = resolveScheduleInterval({
      get: (key: string) => {
        if (key === "schedule.enabled") return true;
        if (key === "schedule.interval") return 10;
        if (key === "schedule.intervalUnit") return "minutes";
        return undefined;
      },
      inspect: (key: string) =>
        key === "schedule.interval" ? { globalValue: 10 } : undefined,
    } as never);
    expect(resolved.intervalSeconds).toBe(600);
    expect(resolved.intervalMs).toBe(600_000);
  });

  it("reads the interval value via get even when inspect reports a different explicit value", () => {
    const resolved = resolveScheduleInterval({
      get: (key: string) => {
        if (key === "schedule.enabled") return true;
        if (key === "schedule.interval") return 10;
        if (key === "schedule.intervalUnit") return "minutes";
        if (key === "schedule.intervalMin") return 99;
        return undefined;
      },
      // inspect only gates the intervalMin fallback; its VALUE is not read.
      inspect: (key: string) =>
        key === "schedule.interval" ? { globalValue: 999 } : undefined,
    } as never);
    expect(resolved.intervalSeconds).toBe(600);
  });

  it("honors workspaceValue inspect as an explicit interval", () => {
    const resolved = resolveScheduleInterval({
      get: (key: string) => {
        if (key === "schedule.enabled") return true;
        if (key === "schedule.interval") return 10;
        if (key === "schedule.intervalUnit") return "minutes";
        if (key === "schedule.intervalMin") return 99;
        return undefined;
      },
      inspect: (key: string) =>
        key === "schedule.interval" ? { workspaceValue: 10 } : undefined,
    } as never);
    expect(resolved.intervalSeconds).toBe(600);
  });

  it("prefers deprecated intervalMin when inspect shows no explicit interval", () => {
    const resolved = resolveScheduleInterval({
      get: (key: string) => {
        if (key === "schedule.enabled") return true;
        if (key === "schedule.interval") return 10;
        if (key === "schedule.intervalMin") return 15;
        if (key === "schedule.intervalUnit") return "minutes";
        return undefined;
      },
      inspect: () => undefined,
    } as never);
    expect(resolved.intervalSeconds).toBe(15 * 60);
  });

  it("falls back to deprecated intervalMin", () => {
    const resolved = resolveScheduleInterval({
      get: (key: string) => {
        if (key === "schedule.enabled") return true;
        if (key === "schedule.intervalMin") return 15;
        if (key === "schedule.intervalUnit") return "seconds";
        return undefined;
      },
      inspect: () => undefined,
    } as never);
    expect(resolved.unit).toBe("minutes");
    expect(resolved.intervalSeconds).toBe(15 * 60);
  });
});
