import { beforeEach, describe, expect, it, vi } from "vitest";

const { showQuickPickMock, revealFsPathInOs, mockAppName, showInfoMock } =
  vi.hoisted(() => ({
    showQuickPickMock: vi.fn(),
    revealFsPathInOs: vi.fn(async (..._args: unknown[]) => undefined),
    mockAppName: { current: undefined as string | undefined },
    showInfoMock: vi.fn(async (..._args: unknown[]) => undefined),
  }));

vi.mock("vscode", () => ({
  window: {
    showQuickPick: showQuickPickMock,
    showInformationMessage: showInfoMock,
  },
  workspace: {
    getConfiguration: () => ({
      get: () => "en",
    }),
  },
  env: {
    language: "en",
    get appName() {
      return mockAppName.current;
    },
  },
  ConfigurationTarget: { Global: 1 },
}));

vi.mock("../src/reveal-fs-path.js", () => ({
  revealFsPathInOs: (...args: unknown[]) => revealFsPathInOs(...args),
}));

const mkdirCalls = vi.hoisted(() => ({ list: [] as string[] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdir: async (
      target: Parameters<typeof actual.mkdir>[0],
      options?: Parameters<typeof actual.mkdir>[1]
    ) => {
      mkdirCalls.list.push(String(target));
      return actual.mkdir(target, options);
    },
  };
});

import { resolveSyncRoots } from "../src/paths.js";

describe("executeOpenCursorFolder", () => {
  beforeEach(() => {
    revealFsPathInOs.mockClear();
    showQuickPickMock.mockReset();
    showInfoMock.mockClear();
    mockAppName.current = "Cursor";
  });

  it("opens ~/.cursor when folder is dotCursor", async () => {
    const { executeOpenCursorFolder } = await import("../src/open-cursor-folder.js");
    const roots = resolveSyncRoots();
    await executeOpenCursorFolder({ folder: "dotCursor" });
    expect(revealFsPathInOs).toHaveBeenCalledWith(roots.dotCursor);
  });

  it("opens Antigravity IDE folders when the host is Antigravity", async () => {
    mockAppName.current = "Antigravity IDE";
    const { resolveAntigravityLayout } = await import("../src/host-profile.js");
    const layout = resolveAntigravityLayout();
    const { executeOpenCursorFolder } = await import("../src/open-cursor-folder.js");
    await executeOpenCursorFolder({ folder: "cursorUser" });
    expect(revealFsPathInOs).toHaveBeenCalledWith(layout.ideUser);
    await executeOpenCursorFolder({ folder: "dotCursor" });
    expect(revealFsPathInOs).toHaveBeenCalledWith(layout.geminiConfig);
  });

  it("opens Grok Build User when folder is cursorUser", async () => {
    const { executeOpenCursorFolder } = await import("../src/open-cursor-folder.js");
    const roots = resolveSyncRoots();
    await executeOpenCursorFolder({ folder: "cursorUser" });
    expect(revealFsPathInOs).toHaveBeenCalledWith(roots.cursorUser);
  });

  it("opens Devin folders when the host is Devin", async () => {
    mockAppName.current = "Devin Desktop";
    const { resolveDevinLayout } = await import("../src/host-profile.js");
    const layout = resolveDevinLayout();
    const { executeOpenCursorFolder } = await import("../src/open-cursor-folder.js");
    await executeOpenCursorFolder({ folder: "cursorUser" });
    expect(revealFsPathInOs).toHaveBeenCalledWith(layout.ideUser);
    await executeOpenCursorFolder({ folder: "dotCursor" });
    expect(revealFsPathInOs).toHaveBeenCalledWith(layout.agentDir);
  });

  it("does nothing on an unsupported host (no mkdir, no reveal)", async () => {
    mockAppName.current = "Visual Studio Code";
    mkdirCalls.list.length = 0;
    const { executeOpenCursorFolder } = await import("../src/open-cursor-folder.js");
    await executeOpenCursorFolder({ folder: "dotCursor" });
    expect(revealFsPathInOs).not.toHaveBeenCalled();
    expect(showInfoMock).toHaveBeenCalled();
    expect(mkdirCalls.list).toEqual([]);
  });

  it("reveals the quick-pick selection when pick is true", async () => {
    const roots = resolveSyncRoots();
    showQuickPickMock.mockResolvedValueOnce({
      id: "cursorUser",
      label: "Grok Build User",
      description: roots.cursorUser,
    });

    const { executeOpenCursorFolder } = await import("../src/open-cursor-folder.js");
    await executeOpenCursorFolder({ pick: true });
    expect(revealFsPathInOs).toHaveBeenCalledWith(roots.cursorUser);
  });
});
