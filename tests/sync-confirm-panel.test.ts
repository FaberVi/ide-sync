import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import * as vscode from "vscode";
import {
  __resetSyncConfirmPanelForTests,
  openSyncConfirmPanel,
  renderSyncConfirmHtml,
} from "../src/sync-confirm-panel.js";
import { buildSyncConfirmModel } from "../src/pull-confirm.js";
import {
  beginSyncAbort,
  endSyncAbort,
  requestSyncCancel,
} from "../src/sync-abort.js";
import { disposeSyncProgress } from "../src/sync-progress-events.js";

function extensionContext(): vscode.ExtensionContext {
  return {
    extensionUri: { fsPath: "/ext" },
    globalStorageUri: { fsPath: "/tmp/sync-confirm-panel" },
  } as unknown as vscode.ExtensionContext;
}

function emptyIncoming() {
  return {
    subjects: [] as string[],
    incomingSyncKeys: [] as string[],
    incomingDisplayNames: [] as string[],
  };
}

function stubConfirmPanel() {
  const webview = {
    html: "",
    cspSource: "https://mock",
    asWebviewUri: (uri: { fsPath?: string }) => ({
      toString: () => uri.fsPath ?? "uri",
    }),
    onDidReceiveMessage: () => ({ dispose: () => {} }),
    postMessage: async () => true,
  };
  const panel = {
    webview,
    reveal: vi.fn(),
    dispose: vi.fn(),
    onDidDispose: () => ({ dispose: () => {} }),
  };
  vi.spyOn(vscode.window, "createWebviewPanel").mockReturnValue(
    panel as unknown as vscode.WebviewPanel
  );
  return panel;
}

describe("renderSyncConfirmHtml", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const incoming = {
    subjects: ["ide-sync: sync from VincenzoMSI"],
    incomingSyncKeys: [
      "grokbuild-user/extensions.json",
      "dot-grokbuild/agents/plan-reviewer.md",
      "dot-grokbuild/agents/post-task-reviewer.md",
      "dot-grokbuild/agents/precise-image-generator.md",
      "dot-grokbuild/rules/coding-principles.mdc",
      "dot-grokbuild/rules/direttive-core.mdc",
      "dot-grokbuild/rules/post-task-review.mdc",
      "dot-grokbuild/skills/fhub-adversarial-review-workspace/SKILL.md",
      "dot-grokbuild/skills/extra-one.md",
      "dot-grokbuild/skills/extra-two.md",
      "dot-grokbuild/skills/extra-three.md",
      "dot-grokbuild/skills/extra-four.md",
    ],
    incomingDisplayNames: ["foo"],
  };

  it("lists every incoming path and never concatenates a wall of text", () => {
    const model = buildSyncConfirmModel({
      mode: "syncNow",
      incoming,
      localOnlyKeys: ["dot-grokbuild/skills/precise-image-gen/SKILL.md"],
      conflictKeys: ["grokbuild-user/settings.json"],
      n: 68,
      m: 0,
    });
    const html = renderSyncConfirmHtml({
      model,
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(html).toContain("Review Sync Now");
    expect(html).toContain("68 to update");
    expect(html).not.toContain("0 to delete");
    expect(html).toContain("1 conflict");
    expect(html).toContain("1 local-only");
    expect(html).toContain('data-filter="update"');
    expect(html).toContain('data-filter="local"');
    expect(html).toContain('data-section-filters="update new"');
    expect(html).toContain('data-section-filters="local"');
    expect(html).toContain("ide-sync: sync from VincenzoMSI");
    expect(html).toContain("extensions.json");
    expect(html).toContain("extra-four.md");
    expect(html).toContain("precise-image-gen");
    expect(html).toContain("settings.json");
    expect(html).toContain('data-sync-key="grokbuild-user/settings.json"');
    expect(html).toContain('role="button"');
    expect(html).toContain('id="proceed"');
    expect(html).not.toContain('id="proceed" disabled');
    expect(html).not.toContain("and 4 more");
    expect(html).not.toContain("This will update 68");
  });

  it("uses mirror copy for Pull and lists local-only as deleted", () => {
    const html = renderSyncConfirmHtml({
      model: buildSyncConfirmModel({
        mode: "pullMirror",
        incoming: {
          subjects: [],
          incomingSyncKeys: [],
          incomingDisplayNames: [],
        },
        deleteKeys: [
          "dot-grokbuild/skills/bar/SKILL.md",
          "grokbuild-user/extensions.json",
        ],
        localOnlyKeys: ["dot-grokbuild/skills/bar/SKILL.md"],
        n: 2,
        m: 2,
        k: 3,
      }),
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(html).toContain("Review Pull");
    expect(html).toContain("will be deleted");
    expect(html).toContain('data-section-filters="delete"');
    expect(html).toContain('data-section-filters="local"');
    expect(html).toContain('data-filter="delete"');
    expect(html).toContain("extensions.json");
    expect(html).toContain("bar/SKILL.md");
    expect(html).toContain("Delete");
    expect(html).not.toContain("will be kept");
  });

  it("lists every file the pull will write when the git diff is empty", () => {
    const html = renderSyncConfirmHtml({
      model: buildSyncConfirmModel({
        mode: "pullMirror",
        incoming: emptyIncoming(),
        writeKeys: [
          "dot-grokbuild/skills/fhub-skill-forge/SKILL.md",
          "grokbuild-user/settings.json",
        ],
        localOnlyKeys: ["dot-grokbuild/skills/fhub-adversarial-review/SKILL.md"],
        n: 2,
        m: 0,
      }),
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(html).toContain("Files to update");
    expect(html).toContain("fhub-skill-forge/SKILL.md");
    expect(html).toContain("settings.json");
    expect(html).toContain('data-section-filters="update"');
    expect(html).toContain("confirm-action-update");
    expect(html).toContain(">Update<");
    expect(html).toContain("confirm-action-delete");
    expect(html).toContain(">Delete<");
    expect(html).not.toContain("Incoming files");
  });

  it("separates brand-new files from updates of existing local copies", () => {
    const html = renderSyncConfirmHtml({
      model: buildSyncConfirmModel({
        mode: "pullMirror",
        incoming: emptyIncoming(),
        writeKeys: [
          "devin-agent/agents/plan-reviewer.md",
          "devin-ide/settings.json",
          "devin-ide/keybindings.json",
        ],
        newKeys: ["devin-agent/agents/plan-reviewer.md"],
        n: 3,
        m: 0,
      }),
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(html).toContain("1 incoming");
    expect(html).toContain("2 to update");
    expect(html).toContain("New files");
    expect(html).toContain("Files to update");
    expect(html).toContain('data-filter="new"');
    expect(html).toContain('data-section-filters="new"');
    expect(html).toContain("confirm-action-new");
    expect(html).toContain(">Create<");
    expect(html).toContain(">Update<");
    expect(html).toContain("plan-reviewer.md");
    expect(html).toContain("settings.json");
  });

  it("calls an all-new incoming set new, never to update (virgin Reset target)", () => {
    const html = renderSyncConfirmHtml({
      model: buildSyncConfirmModel({
        mode: "resetMirror",
        incoming: emptyIncoming(),
        writeKeys: [
          "devin-agent/agents/plan-reviewer.md",
          "devin-agent/skills/foo/SKILL.md",
        ],
        newKeys: [
          "devin-agent/agents/plan-reviewer.md",
          "devin-agent/skills/foo/SKILL.md",
        ],
        n: 2,
        m: 0,
      }),
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(html).toContain("2 incoming");
    expect(html).toContain("New files");
    expect(html).not.toContain("Files to update");
    expect(html).not.toContain("2 to update");
    expect(html).not.toContain('data-filter="update"');
  });

  it("counts every Reset write as incoming, even overwrites of divergent local copies", () => {
    const html = renderSyncConfirmHtml({
      model: buildSyncConfirmModel({
        mode: "resetMirror",
        incoming: emptyIncoming(),
        writeKeys: [
          "devin-agent/agents/plan-reviewer.md",
          "devin-ide/settings.json",
          "devin-ide/keybindings.json",
        ],
        // All three exist locally with different content (newKeys empty):
        // a Reset discards those copies, so none of them is an update.
        newKeys: [],
        n: 3,
        m: 0,
      }),
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(html).toContain("3 incoming");
    expect(html).toContain("New files");
    expect(html).toContain(">Create<");
    expect(html).not.toContain("to update");
    expect(html).not.toContain("Files to update");
    expect(html).not.toContain('data-filter="update"');
    expect(html).toContain("settings.json");
  });

  it("lists intentional deletions only when present", () => {
    const withDeletions = renderSyncConfirmHtml({
      model: buildSyncConfirmModel({
        mode: "syncNow",
        incoming: emptyIncoming(),
        intentionalDeletionKeys: ["dot-grokbuild/rules/old.mdc"],
        n: 0,
        m: 0,
      }),
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(withDeletions).toContain("Removed on this machine (will stay deleted)");
    expect(withDeletions).toContain("rules/old.mdc");
    expect(withDeletions).toContain("1 kept deleted");

    const without = renderSyncConfirmHtml({
      model: buildSyncConfirmModel({
        mode: "syncNow",
        incoming: emptyIncoming(),
        n: 0,
        m: 0,
      }),
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(without).not.toContain("Removed on this machine (will stay deleted)");
  });

  it("uses Reset title for resetMirror", () => {
    const html = renderSyncConfirmHtml({
      model: buildSyncConfirmModel({
        mode: "resetMirror",
        incoming: {
          subjects: [],
          incomingSyncKeys: [],
          incomingDisplayNames: [],
        },
        n: 1,
        m: 0,
      }),
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(html).toContain("Review Reset");
  });

});

describe("openSyncConfirmPanel abort", () => {
  afterEach(() => {
    __resetSyncConfirmPanelForTests();
    disposeSyncProgress();
    endSyncAbort();
    vi.restoreAllMocks();
  });

  it("resolves false when Stop Sync aborts the in-flight review", async () => {
    stubConfirmPanel();
    beginSyncAbort();
    const opened = openSyncConfirmPanel({
      context: extensionContext(),
      model: buildSyncConfirmModel({
        mode: "syncNow",
        incoming: emptyIncoming(),
        n: 1,
        m: 0,
      }),
    });
    expect(requestSyncCancel()).toBe(true);
    await expect(opened).resolves.toBe(false);
  });

  it("resolves false immediately when the abort signal is already aborted", async () => {
    stubConfirmPanel();
    beginSyncAbort();
    expect(requestSyncCancel()).toBe(true);
    await expect(
      openSyncConfirmPanel({
        context: extensionContext(),
        model: buildSyncConfirmModel({
          mode: "syncNow",
          incoming: emptyIncoming(),
          n: 1,
          m: 0,
        }),
      })
    ).resolves.toBe(false);
  });
});
