import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  STALE_SYNC_LOCK_MS,
  enterSyncLock,
  isSyncLocked,
  isSyncLockStale,
  leaveSyncLock,
  recoverStaleSyncLockOnly,
  resetSyncLock,
  __resetSyncLockForTests,
  __setSyncLockStartedAtForTests,
  type SyncLockHold,
} from "../src/sync-lock.js";

function acquiredHold(): SyncLockHold {
  const hold = enterSyncLock();
  expect(hold).toMatchObject({ kind: "acquired" });
  if (hold === "busy") {
    throw new Error("expected an acquired sync lock");
  }
  return hold;
}

describe("sync-lock", () => {
  afterEach(() => {
    __resetSyncLockForTests();
  });

  it("refuses a second acquire until released", () => {
    const hold = acquiredHold();
    expect(isSyncLocked()).toBe(true);
    expect(enterSyncLock()).toBe("busy");
    leaveSyncLock(hold);
    expect(isSyncLocked()).toBe(false);
    expect(enterSyncLock()).toMatchObject({ kind: "acquired" });
  });

  it("skipLock nests when already held and acquires when not", () => {
    const hold = enterSyncLock({ skipLock: true });
    expect(hold).toMatchObject({ kind: "acquired" });
    if (hold === "busy") {
      throw new Error("expected an acquired sync lock");
    }
    expect(enterSyncLock({ skipLock: true })).toBe("nested");
    leaveSyncLock("nested");
    expect(isSyncLocked()).toBe(true);
    leaveSyncLock(hold);
    expect(isSyncLocked()).toBe(false);
  });

  it("does not treat a fresh lock as stale", () => {
    const hold = acquiredHold();
    expect(isSyncLockStale()).toBe(false);
    // enterSyncLock itself stamps lockedAt: with no test setter involved,
    // the lock must read stale once the threshold has passed.
    expect(isSyncLockStale(Date.now() + STALE_SYNC_LOCK_MS + 1)).toBe(true);
    expect(recoverStaleSyncLockOnly()).toBe(false);
    leaveSyncLock(hold);
  });

  it("pins the exact staleness boundary", () => {
    const hold = acquiredHold();
    const t0 = Date.now();
    __setSyncLockStartedAtForTests(t0);
    expect(isSyncLockStale(t0 + STALE_SYNC_LOCK_MS)).toBe(false);
    expect(isSyncLockStale(t0 + STALE_SYNC_LOCK_MS + 1)).toBe(true);
    leaveSyncLock(hold);
  });

  it("recovers a lock held past the stale threshold", () => {
    const staleHold = acquiredHold();
    const staleAt = Date.now() - STALE_SYNC_LOCK_MS - 1;
    __setSyncLockStartedAtForTests(staleAt);
    expect(isSyncLockStale()).toBe(true);
    // enterSyncLock does NOT auto-recover: recovery is the caller's job.
    expect(enterSyncLock()).toBe("busy");
    expect(recoverStaleSyncLockOnly()).toBe(true);
    expect(isSyncLocked()).toBe(false);
    const next = acquiredHold();
    leaveSyncLock(staleHold);
    expect(isSyncLocked()).toBe(true);
    leaveSyncLock(next);
    expect(isSyncLocked()).toBe(false);
  });

  it("ignores a hold released after the latch was reset", () => {
    const hold = acquiredHold();
    resetSyncLock();
    const next = acquiredHold();
    leaveSyncLock(hold);
    expect(isSyncLocked()).toBe(true);
    leaveSyncLock(next);
    expect(isSyncLocked()).toBe(false);
  });
});
