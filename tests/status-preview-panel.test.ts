import { afterEach, describe, expect, it, vi } from "vitest";

const listStatusPreviewEntries = vi.hoisted(() => vi.fn());
const openSyncKeyComparison = vi.hoisted(() => vi.fn(async () => {}));
const openSyncKeyFile = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("vscode", () => import("./__mocks__/vscode.js"));
vi.mock("../src/sync-key-diff.js", () => ({
  openSyncKeyComparison,
}));
vi.mock("../src/sync-key-picker.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sync-key-picker.js")>();
  return {
    ...actual,
    openSyncKeyFile,
  };
});
vi.mock("../src/status-preview.js", () => ({
  listStatusPreviewEntries,
  PreviewUnavailableError: class PreviewUnavailableError extends Error {
    readonly shadowBlockedCount: number;
    constructor(message: string, shadowBlockedCount: number) {
      super(message);
      this.shadowBlockedCount = shadowBlockedCount;
    }
  },
  STATUS_PREVIEW_KINDS: ["local", "incoming", "localOnly", "diverged"],
  isStatusPreviewKind: (value: string | undefined) =>
    ["local", "incoming", "localOnly", "diverged"].includes(value ?? ""),
}));

import * as vscode from "vscode";
import * as diagnostics from "../src/diagnostics.js";
import {
  __resetStatusPreviewPanelForTests,
  historyPreviewEntries,
  openHistoryFilesPanel,
  openStatusPreviewPanel,
  renderStatusPreviewHtml,
} from "../src/status-preview-panel.js";
import { syncHistoryFromOperations } from "../src/diagnostics.js";
import type { SyncHistoryEntry } from "../src/types.js";

function context(): vscode.ExtensionContext {
  return {
    extensionUri: { fsPath: "/ext" },
    globalStorageUri: { fsPath: "/tmp/status-preview-panel" },
  } as unknown as vscode.ExtensionContext;
}

function stubPanel() {
  const htmlWrites: string[] = [];
  const reveal = vi.fn();
  let disposed: (() => void) | undefined;
  let messageHandler: ((raw: unknown) => void) | undefined;
  const webview = {
    _html: "",
    cspSource: "https://mock",
    asWebviewUri: (uri: { fsPath?: string }) => ({
      toString: () => uri.fsPath ?? "uri",
    }),
    onDidReceiveMessage: (cb: (raw: unknown) => void) => {
      messageHandler = cb;
      return { dispose: () => {} };
    },
    postMessage: async () => true,
    get html() {
      return this._html;
    },
    set html(value: string) {
      this._html = value;
      htmlWrites.push(value);
    },
  };
  const panel = {
    title: "",
    webview,
    reveal,
    dispose: () => {
      disposed?.();
    },
    onDidDispose: (cb: () => void) => {
      disposed = cb;
      return { dispose: () => {} };
    },
  };
  vi.spyOn(vscode.window, "createWebviewPanel").mockReturnValue(
    panel as unknown as vscode.WebviewPanel
  );
  return { htmlWrites, reveal, panel, getMessageHandler: () => messageHandler };
}

describe("renderStatusPreviewHtml", () => {
  it("renders empty and error copy and list rows", () => {
    const empty = renderStatusPreviewHtml({
      heading: "Local changes",
      body: { kind: "empty" },
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(empty).toContain("No files to list for this warning.");
    expect(empty).toContain('data-command="refresh"');
    expect(empty).toContain("Refresh");
    expect(empty).not.toContain(" disabled");

    const error = renderStatusPreviewHtml({
      heading: "Local changes",
      body: { kind: "error", error: "boom" },
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(error).toContain("Could not list files: boom");
    // No resolution action without a shadow blockage.
    expect(error).not.toContain('data-command="resolveShadowSkills"');

    const shadowBlocked = renderStatusPreviewHtml({
      heading: "Local changes",
      body: {
        kind: "error",
        error: "Preview unavailable: 3 shadow skill file(s) held by the remote diverge",
        shadowBlockedCount: 3,
      },
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(shadowBlocked).toContain('data-command="resolveShadowSkills"');
    expect(shadowBlocked).toContain("Remove divergent shadow copies");

    const list = renderStatusPreviewHtml({
      heading: "Local changes",
      body: {
        kind: "list",
        entries: [{ syncKey: "grokbuild-user/settings.json", change: "modified" }],
      },
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(list).toContain('data-sync-key="grokbuild-user/settings.json"');
    expect(list).toContain('class="preview-path">settings.json<');
    expect(list).not.toContain('class="preview-path">grokbuild-user/settings.json<');
    expect(list).toContain('data-prefix="grokbuild-user"');
    expect(list).toContain('class="preview-change preview-change-modified"');
    expect(list).toContain('data-command="refresh"');
    expect(list).toContain("1 changed");
    // Zero-count chips are omitted (only nonzero kinds render).
    expect(list).not.toContain("0 local only");
    expect(list).not.toContain("0 remote only");
  });

  it("counts mixed local change kinds including deletions", () => {
    const html = renderStatusPreviewHtml({
      heading: "Local changes",
      body: {
        kind: "list",
        entries: [
          { syncKey: "a.json", change: "modified" },
          { syncKey: "b.json", change: "modified" },
          { syncKey: "c.json", change: "added" },
          { syncKey: "d.json", change: "removed" },
        ],
      },
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(html).toContain("2 changed");
    expect(html).toContain("1 local only");
    expect(html).toContain("1 remote only");
    // The removed badge carries the Push/Pull consequence as a tooltip.
    expect(html).toContain('title="Present in the remote copy but not on this machine: Push deletes it remotely, Pull restores it locally"');
    expect(html).toContain(">Remote only<");
    expect(html).toContain('preview-change-modified');
    expect(html).toContain('preview-change-added');
    expect(html).toContain('preview-change-removed');
  });

  it("shows the recorded action for each history file", () => {
    const recorded = syncHistoryFromOperations({
      created: ["dot-grokbuild/skills/foo/NEW.md"],
      updated: ["grokbuild-user/settings.json"],
      deleted: ["dot-grokbuild/skills/foo/old.txt", "grokbuild-user/settings.json"],
    });
    expect(recorded.fileCount).toBe(3);
    expect(recorded.operations?.find((row) => row.syncKey === "grokbuild-user/settings.json")?.action).toBe(
      "updated"
    );
    const entry: SyncHistoryEntry = {
      timestamp: "2026-10-05T12:00:00.000Z",
      direction: "pull",
      trigger: "manual",
      fileCount: recorded.fileCount,
      success: true,
      files: recorded.files,
      operations: recorded.operations,
    };
    const html = renderStatusPreviewHtml({
      heading: "Pull",
      body: { kind: "list", entries: historyPreviewEntries(entry) },
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(html).toContain("Updated");
    expect(html).toContain("Added");
    expect(html).toContain("Deleted");
    expect(html).toContain("1 updated");
    expect(html).toContain("1 added");
    expect(html).toContain("1 deleted");
    expect(html).toContain('preview-change-incoming');
    expect(html).toContain('preview-change-added');
    expect(html).toContain('preview-change-removed');
  });

  it("renders nested sync keys as folders and keeps duplicate keys", () => {
    const nested = renderStatusPreviewHtml({
      heading: "Local changes",
      body: {
        kind: "list",
        entries: [
          { syncKey: "grokbuild-user/skills/foo/SKILL.md", change: "modified" },
        ],
      },
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(nested).toContain('data-prefix="grokbuild-user"');
    expect(nested).toContain('data-prefix="grokbuild-user/skills"');
    expect(nested).toContain('data-prefix="grokbuild-user/skills/foo"');
    expect(nested).toContain('class="preview-path">SKILL.md<');
    expect(nested).not.toContain('class="preview-path">grokbuild-user/skills/foo/SKILL.md<');
    expect(nested).toContain('data-sync-key="grokbuild-user/skills/foo/SKILL.md"');
    expect(nested).toContain("preview-change-modified");
    expect(nested).toContain('aria-label="Expand or collapse folder"');

    const duplicated = renderStatusPreviewHtml({
      heading: "Pull",
      body: {
        kind: "list",
        entries: [
          { syncKey: "grokbuild-user/settings.json", change: "updated" },
          { syncKey: "grokbuild-user/settings.json", change: "deleted" },
        ],
      },
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    const keyMatches = duplicated.match(/data-sync-key="grokbuild-user\/settings.json"/g) ?? [];
    expect(keyMatches).toHaveLength(2);
    expect(duplicated).toContain("preview-change-incoming");
    expect(duplicated).toContain("preview-change-removed");
  });

  it("summarizes descendant change states on each folder row", () => {
    const html = renderStatusPreviewHtml({
      heading: "Local changes",
      body: {
        kind: "list",
        entries: [
          {
            syncKey: "dot-grokbuild/skills/fhub-adversarial-review/SKILL.md",
            change: "added",
          },
          {
            syncKey: "dot-grokbuild/skills/fhub-adversarial-review/evals/files/eval-1.diff",
            change: "removed",
          },
          {
            syncKey: "dot-grokbuild/skills/fhub-adversarial-review/evals/files/eval-2.diff",
            change: "removed",
          },
        ],
      },
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(html).toContain("preview-folder-summary");
    // Mixed folder: singular badge label for 1, plural count label for 2.
    expect(html).toMatch(
      /fhub-adversarial-review\/<\/span>\s*<span class="preview-folder-summary"><span class="preview-change preview-change-added">Local only<\/span><span class="preview-change preview-change-removed" title="[^"]*">2 remote only<\/span>/
    );
    // Homogeneous subfolder: only its own descendants roll up.
    const evalsHead =
      /data-prefix="dot-grokbuild\/skills\/fhub-adversarial-review\/evals"([\s\S]*?)<div class="preview-folder-children">/.exec(
        html
      )?.[1] ?? "";
    expect(evalsHead).toContain("2 remote only");
    expect(evalsHead).not.toContain("Local only");
    expect(evalsHead).not.toContain("preview-change-added");
  });
});

describe("openStatusPreviewPanel", () => {
  afterEach(() => {
    __resetStatusPreviewPanelForTests();
    vi.restoreAllMocks();
    listStatusPreviewEntries.mockReset();
    openSyncKeyComparison.mockClear();
    openSyncKeyFile.mockClear();
  });

  it("assigns loading HTML before the listing promise resolves", async () => {
    const { htmlWrites } = stubPanel();
    const quickPick = vi.spyOn(vscode.window, "showQuickPick");
    let resolveList!: (value: unknown) => void;
    listStatusPreviewEntries.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveList = resolve;
        })
    );

    const pending = openStatusPreviewPanel(context(), "local");
    expect(htmlWrites[0]).toContain("Loading…");
    expect(htmlWrites[0]).toContain("preview-spinner");
    expect(htmlWrites[0]).toContain("disabled");
    expect(listStatusPreviewEntries).toHaveBeenCalledTimes(1);
    expect(quickPick).not.toHaveBeenCalled();

    resolveList([{ syncKey: "grokbuild-user/settings.json", change: "modified" }]);
    await pending;
    expect(htmlWrites.at(-1)).toContain('data-sync-key="grokbuild-user/settings.json"');
  });

  it("does not list again on a second same-kind click while loading", async () => {
    const { htmlWrites, reveal } = stubPanel();
    let resolveList!: (value: unknown) => void;
    listStatusPreviewEntries.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveList = resolve;
        })
    );

    const pending = openStatusPreviewPanel(context(), "local");
    await openStatusPreviewPanel(context(), "local");
    expect(listStatusPreviewEntries).toHaveBeenCalledTimes(1);
    expect(reveal).toHaveBeenCalled();
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1);

    resolveList([]);
    await pending;
    expect(htmlWrites.at(-1)).toContain("No files to list for this warning.");
  });

  it("ignores a stale list after switching kind", async () => {
    const { htmlWrites } = stubPanel();
    let resolveLocal!: (value: unknown) => void;
    let resolveIncoming!: (value: unknown) => void;
    listStatusPreviewEntries
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLocal = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveIncoming = resolve;
          })
      );

    const first = openStatusPreviewPanel(context(), "local");
    const second = openStatusPreviewPanel(context(), "incoming");
    expect(listStatusPreviewEntries).toHaveBeenCalledTimes(2);
    expect(htmlWrites.at(-1)).toContain("Loading…");

    resolveLocal([{ syncKey: "stale.json", change: "modified" }]);
    await first;
    expect(htmlWrites.join("\n")).not.toContain("stale.json");

    resolveIncoming([{ syncKey: "incoming.json", change: "incoming" }]);
    await second;
    expect(htmlWrites.at(-1)).toContain('data-sync-key="incoming.json"');
    expect(htmlWrites.at(-1)).not.toContain("stale.json");
  });

  it("renders thrown listing errors in the panel", async () => {
    const { htmlWrites } = stubPanel();
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    listStatusPreviewEntries.mockRejectedValue(new Error("disk full"));
    await openStatusPreviewPanel(context(), "local");
    expect(htmlWrites.at(-1)).toContain("Could not list files: disk full");
    expect(warn).not.toHaveBeenCalled();
  });

  it("reloads the file list when the panel posts refresh", async () => {
    const { htmlWrites, getMessageHandler } = stubPanel();
    listStatusPreviewEntries
      .mockResolvedValueOnce([{ syncKey: "old.json", change: "modified" }])
      .mockResolvedValueOnce([{ syncKey: "new.json", change: "added" }]);

    await openStatusPreviewPanel(context(), "local");
    expect(htmlWrites.at(-1)).toContain('data-sync-key="old.json"');

    const handler = getMessageHandler();
    expect(handler).toBeTypeOf("function");
    await handler!({ type: "refresh", generation: 1 });
    expect(listStatusPreviewEntries).toHaveBeenCalledTimes(2);
    expect(htmlWrites.some((html) => html.includes("Loading…") && html.includes("disabled"))).toBe(
      true
    );
    expect(htmlWrites.at(-1)).toContain('data-sync-key="new.json"');
    expect(htmlWrites.at(-1)).not.toContain("old.json");
  });

  it("ignores refresh while the first listing is still loading", async () => {
    const { getMessageHandler } = stubPanel();
    let resolveList!: (value: unknown) => void;
    listStatusPreviewEntries.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveList = resolve;
        })
    );

    const pending = openStatusPreviewPanel(context(), "local");
    getMessageHandler()?.({ type: "refresh", generation: 1 });
    expect(listStatusPreviewEntries).toHaveBeenCalledTimes(1);
    resolveList([]);
    await pending;
    expect(listStatusPreviewEntries).toHaveBeenCalledTimes(1);
  });

  it("compares local rows and opens history rows as a single file", async () => {
    const { htmlWrites, getMessageHandler } = stubPanel();
    listStatusPreviewEntries.mockResolvedValue([
      { syncKey: "grokbuild-user/settings.json", change: "modified" },
    ]);
    await openStatusPreviewPanel(context(), "local");
    expect(htmlWrites.at(-1)).toContain("only when both sides exist");
    getMessageHandler()?.({ type: "open", syncKey: "grokbuild-user/settings.json", generation: 1 });
    expect(openSyncKeyComparison).toHaveBeenCalledWith(
      "grokbuild-user/settings.json",
      expect.anything(),
      "local"
    );
    expect(openSyncKeyFile).not.toHaveBeenCalled();

    __resetStatusPreviewPanelForTests();
    openSyncKeyComparison.mockClear();
    vi.spyOn(diagnostics, "loadSyncHistory").mockResolvedValue([
      {
        timestamp: "2026-11-02T00:00:00.000Z",
        direction: "pull",
        trigger: "manual",
        fileCount: 1,
        success: true,
        files: ["grokbuild-user/settings.json"],
      },
    ]);
    await openHistoryFilesPanel(context(), "2026-11-02T00:00:00.000Z");
    getMessageHandler()?.({ type: "open", syncKey: "grokbuild-user/settings.json", generation: 1 });
    expect(openSyncKeyFile).toHaveBeenCalledWith(
      "grokbuild-user/settings.json",
      expect.anything()
    );
    expect(openSyncKeyComparison).not.toHaveBeenCalled();
  });

  it("opens local-only rows as a single file", async () => {
    const { getMessageHandler, htmlWrites } = stubPanel();
    listStatusPreviewEntries.mockResolvedValue([
      { syncKey: "dot-grokbuild/skills/foo/SKILL.md", change: "added" },
    ]);
    await openStatusPreviewPanel(context(), "localOnly");
    const lastHtml = htmlWrites.at(-1) ?? "";
    const generation = Number(/preview-generation" content="(\d+)"/.exec(lastHtml)?.[1] ?? 1);
    expect(generation, `lastHtml=${lastHtml.slice(0, 200)}`).toBeGreaterThan(0);
    getMessageHandler()?.({ type: "open", syncKey: "dot-grokbuild/skills/foo/SKILL.md", generation });
    expect(openSyncKeyFile).toHaveBeenCalledWith(
      "dot-grokbuild/skills/foo/SKILL.md",
      expect.anything()
    );
    expect(openSyncKeyComparison).not.toHaveBeenCalled();
  });
});
