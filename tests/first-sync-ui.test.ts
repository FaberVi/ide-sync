import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const loadSyncState = vi.hoisted(() => vi.fn());
vi.mock("../src/diagnostics.js", () => ({
  loadSyncState,
  getLogger: () => ({ appendLine: vi.fn() }),
}));

import {
  firstSyncSucceeded,
  isFirstSyncUiPending,
} from "../src/sidebar/first-sync-ui.js";
import { renderSyncPane, type SyncTabState } from "../src/sidebar/sync-tab.js";

function context(storage: string): import("vscode").ExtensionContext {
  return {
    globalStorageUri: { fsPath: storage },
  } as unknown as import("vscode").ExtensionContext;
}

function pane(firstSyncOnly: boolean): SyncTabState {
  return {
    status: "not-synced",
    lastSyncTime: undefined,
    lastSyncDirection: undefined,
    fileCount: 0,
    remoteLabel: undefined,
    remoteUrl: undefined,
    destinationKind: undefined,
    extensionVersion: "3.3.0",
    history: [],
    firstSyncOnly,
  };
}

describe("firstSyncSucceeded", () => {
  it("is false with no sync state", () => {
    expect(firstSyncSucceeded(undefined)).toBe(false);
  });

  it("is true after a completed file sync or a recorded last sync", () => {
    expect(
      firstSyncSucceeded({
        lastSyncTimestamp: "",
        lastSyncDirection: "push",
        localChecksums: {},
        remoteChecksums: {},
        completedFileSync: true,
      })
    ).toBe(true);
    expect(
      firstSyncSucceeded({
        lastSyncTimestamp: "2026-12-21T16:14:40.594Z",
        lastSyncDirection: "push",
        localChecksums: {},
        remoteChecksums: {},
        completedFileSync: false,
      })
    ).toBe(true);
  });
});

describe("isFirstSyncUiPending", () => {
  let storage: string | undefined;

  afterEach(async () => {
    loadSyncState.mockReset();
    if (storage) {
      await fs.rm(storage, { recursive: true, force: true });
      storage = undefined;
    }
  });

  it("is pending on a virgin machine with no sync folder", async () => {
    storage = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-first-ui-"));
    loadSyncState.mockResolvedValue(undefined);
    expect(await isFirstSyncUiPending(context(storage))).toBe(true);
  });

  it("stays pending when the folder exists but the first sync has not succeeded", async () => {
    storage = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-first-ui-"));
    const clone = path.join(storage, "sync-repo");
    await fs.mkdir(path.join(clone, ".git"), { recursive: true });
    await fs.mkdir(path.join(clone, "ide-sync"), { recursive: true });
    await fs.writeFile(
      path.join(clone, "ide-sync", "manifest.json"),
      JSON.stringify({ schemaVersion: 1, files: {} })
    );
    loadSyncState.mockResolvedValue(undefined);
    expect(await isFirstSyncUiPending(context(storage))).toBe(true);
  });

  it("is ready when the folder exists and the first sync succeeded", async () => {
    storage = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-first-ui-"));
    const clone = path.join(storage, "sync-repo");
    await fs.mkdir(path.join(clone, ".git"), { recursive: true });
    await fs.mkdir(path.join(clone, "cursor-sync"), { recursive: true });
    await fs.writeFile(
      path.join(clone, "cursor-sync", "manifest.json"),
      JSON.stringify({ schemaVersion: 1, files: {} })
    );
    loadSyncState.mockResolvedValue({
      lastSyncTimestamp: "2026-12-21T16:14:40.594Z",
      lastSyncDirection: "push",
      localChecksums: {},
      remoteChecksums: {},
      completedFileSync: true,
    });
    expect(await isFirstSyncUiPending(context(storage))).toBe(false);
  });
});

describe("renderSyncPane first sync", () => {
  it("shows only Start first sync before the folder and first sync are ready", () => {
    const html = renderSyncPane(pane(true), 0);
    expect(html).toContain("Start first sync");
    expect(html).toContain('data-command="syncNow"');
    expect(html).not.toContain("Sync Now");
    expect(html).not.toContain('data-command="push"');
    expect(html).not.toContain('data-command="pull"');
    expect(html).not.toContain('data-command="resetToRemote"');
    expect(html).not.toContain('data-command="openSyncClone"');
    expect(html).not.toContain('data-command="openCursorFolder"');
  });

  it("shows the other actions after the first sync is ready", () => {
    const html = renderSyncPane(pane(false), 0);
    expect(html).toContain("Sync Now");
    expect(html).toContain('data-command="push"');
    expect(html).toContain('data-command="pull"');
    expect(html).toContain('data-command="resetToRemote"');
    expect(html).toContain('data-command="openSyncClone"');
    expect(html).not.toContain("Start first sync");
  });
});
