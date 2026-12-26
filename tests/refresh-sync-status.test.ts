import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const { refreshSidebarAndWait, probeRemoteAhead, loadSyncState, syncStatusBarWithRemoteAheadCache } =
  vi.hoisted(() => ({
    refreshSidebarAndWait: vi.fn(),
    probeRemoteAhead: vi.fn(),
    loadSyncState: vi.fn(),
    syncStatusBarWithRemoteAheadCache: vi.fn(),
  }));

vi.mock("../src/sidebar/index.js", () => ({
  refreshSidebarAndWait,
}));

vi.mock("../src/remote-ahead.js", () => ({
  probeRemoteAhead,
  syncStatusBarWithRemoteAheadCache,
}));

vi.mock("../src/diagnostics.js", () => ({
  loadSyncState,
}));

import { executeRefreshSyncStatus } from "../src/refresh-sync-status.js";

describe("refresh-sync-status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    probeRemoteAhead.mockResolvedValue(undefined);
    refreshSidebarAndWait.mockResolvedValue(undefined);
    loadSyncState.mockResolvedValue({
      lastSyncTimestamp: "2026-12-21T16:14:40.594Z",
    });
  });

  it("probes the remote, then redraws the sidebar and clears a stuck error", async () => {
    const context = {} as import("vscode").ExtensionContext;
    const order: string[] = [];
    probeRemoteAhead.mockImplementation(async () => {
      order.push("probe");
    });
    refreshSidebarAndWait.mockImplementation(async () => {
      order.push("sidebar");
    });
    syncStatusBarWithRemoteAheadCache.mockImplementation(() => {
      order.push("statusbar");
    });

    await executeRefreshSyncStatus(context);

    expect(order).toEqual(["probe", "sidebar", "statusbar"]);
    expect(probeRemoteAhead).toHaveBeenCalledWith(context, {
      waitIfBusy: true,
      updateCloneOnBehind: true,
    });
    expect(refreshSidebarAndWait).toHaveBeenCalledTimes(1);
    expect(syncStatusBarWithRemoteAheadCache).toHaveBeenCalledWith(
      new Date("2026-12-21T16:14:40.594Z"),
      { includeError: true }
    );
  });
});
