import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  renderSettingsPane,
  readSettingsValues,
  updateSettingValue,
  sidebarSettingKeysForHost,
} from "../src/sidebar/settings-tab.js";

describe("settings tab host", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps MCP on every host and has no chat settings", () => {
    const keys = sidebarSettingKeysForHost();
    expect(keys).toContain("mcp.syncEnabled");
    expect(keys).not.toContain("chats.syncEnabled");
    const html = renderSettingsPane(readSettingsValues());
    expect(html).toContain('data-setting-key="mcp.syncEnabled"');
    expect(html).not.toContain('data-setting-key="chats.syncEnabled"');
    expect(html).not.toContain("chats-pane");
  });

  it("rejects unknown setting keys", async () => {
    await expect(updateSettingValue("chats.syncEnabled", true)).rejects.toThrow(
      /not allowed from sidebar/i
    );
  });
});