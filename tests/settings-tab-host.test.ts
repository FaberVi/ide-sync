import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import {
  renderSettingsPane,
  readSettingsValues,
  updateSettingValue,
  sidebarSettingKeysForHost,
  CURSOR_ONLY_SIDEBAR_SETTING_KEYS,
} from "../src/sidebar/settings-tab.js";
import * as hostProfile from "../src/host-profile.js";

describe("settings tab host", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("omits Cursor-only keys from Devin allowlist", () => {
    const devinKeys = sidebarSettingKeysForHost("devin");
    for (const key of CURSOR_ONLY_SIDEBAR_SETTING_KEYS) {
      expect(devinKeys).not.toContain(key);
    }
    expect(devinKeys).toContain("mcp.syncEnabled");
  });

  it("hides chat sections in Devin settings HTML", () => {
    const values = readSettingsValues();
    const html = renderSettingsPane(values, "devin");
    expect(html).not.toContain('data-setting-key="chats.syncEnabled"');
    expect(html).not.toContain('data-setting-key="chatImport.activateDefault"');
  });

  it("rejects Cursor-only updates on Devin", async () => {
    vi.spyOn(hostProfile, "activeHostKind").mockReturnValue("devin");
    await expect(updateSettingValue("chats.syncEnabled", true)).rejects.toThrow(
      /not available on this host/i
    );
  });
});