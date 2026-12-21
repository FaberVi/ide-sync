import { afterEach, describe, expect, it, vi } from "vitest";

const showInformationMessage = vi.hoisted(() => vi.fn());

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

vi.mock("../src/sidebar/index.js", () => ({
  refreshSidebar: vi.fn(),
}));

import * as vscode from "./__mocks__/vscode.js";
import {
  __resetConflictPanelForTests,
  renderConflictPanelHtml,
  revealConflictPanelFromSidebar,
  unifiedDiff,
} from "../src/conflict-panel.js";

Object.assign(vscode.window, { showInformationMessage });
import { allConflictsResolved } from "../src/sync-conflicts.js";

describe("conflict panel html", () => {
  afterEach(() => {
    __resetConflictPanelForTests();
    showInformationMessage.mockReset();
    vi.restoreAllMocks();
  });

  const conflicts = [
    {
      relativeSyncKey: "grokbuild-user/settings.json",
      localChecksum: "l",
      remoteChecksum: "r",
      baseChecksum: "b",
      kind: "bothModified" as const,
    },
  ];

  it("disables Apply while a row is undecided", () => {
    const html = renderConflictPanelHtml({
      conflicts,
      resolutions: {},
      selectedKey: "grokbuild-user/settings.json",
      preview: {
        localText: "local",
        remoteText: "remote",
        unified: "-local\n+remote",
        binary: false,
        localState: "ok",
        remoteState: "ok",
      },
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(html).toContain('id="apply" disabled');
    expect(html).toContain('data-prefix="grokbuild-user"');
    expect(html).toContain('data-key="grokbuild-user/settings.json"');
    expect(html).not.toContain("Skip");
    expect(allConflictsResolved(conflicts, {})).toBe(false);
  });

  it("enables Apply after keep-all local", () => {
    const resolutions = { "grokbuild-user/settings.json": "keepLocal" as const };
    expect(allConflictsResolved(conflicts, resolutions)).toBe(true);
    const html = renderConflictPanelHtml({
      conflicts,
      resolutions,
      selectedKey: "grokbuild-user/settings.json",
      preview: undefined,
      cssUri: "css",
      jsUri: "js",
      csp: "default-src 'none'",
    });
    expect(html).toContain('id="apply"');
    expect(html).not.toContain('id="apply" disabled');
  });
});

describe("revealConflictPanelFromSidebar", () => {
  it("shows a message when no conflict session is active", async () => {
    const context = { extensionUri: { fsPath: "/ext" } } as never;
    await revealConflictPanelFromSidebar(context);
    expect(showInformationMessage).toHaveBeenCalled();
    const message = String(showInformationMessage.mock.calls[0]?.[0] ?? "");
    expect(message.length).toBeGreaterThan(10);
  });
});

describe("unifiedDiff", () => {
  it("marks changed lines", () => {
    const diff = unifiedDiff("a\nb", "a\nc");
    expect(diff).toContain(" a");
    expect(diff).toContain("-b");
    expect(diff).toContain("+c");
  });
});
