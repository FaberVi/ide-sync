import * as vscode from "vscode";
import { emitSyncActionsIdle } from "../sync-progress-events.js";
import { t } from "./i18n.js";

export type SidebarMessage =
  | {
      command: "syncNow" | "push" | "pull" | "resetToRemote" | "openSyncClone" | "configure" | "openCursorFolder";
      destination?: {
        repo?: string;
        branch?: string;
        path?: string;
      };
    }
  | { command: "history:details"; timestamp: string }
  | { command: "status:preview"; previewKind?: string }
  | { command: "history:delete"; timestamp: string; page?: number }
  | { command: "history:clearAll" }
  | { command: "history:page"; page: number }
  | { command: "settings:get" }
  | { command: "settings:set"; key: string; value: unknown }
  | { command: "sync:cancel" }
  | { command: "conflicts:reveal" }
  | { command: "bulk:reveal"; label?: string };

const KNOWN_COMMANDS = new Set<string>([
  "syncNow",
  "push",
  "pull",
  "resetToRemote",
  "openSyncClone",
  "openCursorFolder",
  "configure",
  "history:details",
  "status:preview",
  "history:delete",
  "history:clearAll",
  "history:page",
  "settings:get",
  "settings:set",
  "sync:cancel",
  "conflicts:reveal",
  "bulk:reveal",
]);

async function postHistorySection(
  context: vscode.ExtensionContext,
  webview: vscode.Webview,
  page: number
): Promise<void> {
  const { loadSyncHistory } = await import("../diagnostics.js");
  const { renderHistorySection, clampHistoryPage } = await import("./sync-tab.js");
  const history = await loadSyncHistory(context);
  const safePage = clampHistoryPage(page, history.length);
  await webview.postMessage({
    type: "history:update",
    html: renderHistorySection(history, safePage),
    page: safePage,
    empty: history.length === 0,
  });
}

export async function dispatchSidebarMessage(
  context: vscode.ExtensionContext,
  webview: vscode.Webview,
  raw: unknown
): Promise<void> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return;
  }
  const msg = raw as SidebarMessage;
  if (typeof (msg as { command?: unknown }).command !== "string") {
    return;
  }
  if (!KNOWN_COMMANDS.has(msg.command)) {
    return;
  }

  switch (msg.command) {
    case "syncNow":
    case "push":
    case "pull":
    case "resetToRemote": {
      try {
        await vscode.commands.executeCommand(`cursorSync.${msg.command}`);
      } finally {
        emitSyncActionsIdle();
      }
      break;
    }
    case "sync:cancel":
      await vscode.commands.executeCommand("cursorSync.cancelSync");
      break;
    case "conflicts:reveal": {
      const { revealConflictPanelFromSidebar } = await import("../conflict-panel.js");
      await revealConflictPanelFromSidebar(context);
      break;
    }
    case "bulk:reveal": {
      const { revealUnsyncedBulk } = await import("../unsynced-bulk.js");
      const label = typeof msg.label === "string" ? msg.label : undefined;
      await revealUnsyncedBulk(label);
      break;
    }
    case "openSyncClone":
      await vscode.commands.executeCommand("cursorSync.openSyncClone");
      break;
    case "openCursorFolder": {
      const { executeOpenCursorFolder } = await import("../open-cursor-folder.js");
      await executeOpenCursorFolder({ folder: "dotCursor" });
      break;
    }
    case "configure": {
      if (msg.destination) {
        const { persistDestinationSettings } = await import("../remote/destination.js");
        await persistDestinationSettings(msg.destination);
      }
      await vscode.commands.executeCommand("cursorSync.configureGithub");
      break;
    }
    case "status:preview": {
      const { isStatusPreviewKind, showStatusPreview } = await import(
        "../status-preview.js"
      );
      if (!isStatusPreviewKind(msg.previewKind)) {
        break;
      }
      await showStatusPreview(context, msg.previewKind);
      break;
    }
    case "history:details": {
      const { openHistoryFilesPanel } = await import("../status-preview-panel.js");
      await openHistoryFilesPanel(context, msg.timestamp);
      break;
    }
    case "history:delete": {
      const deleteLabel = t("historyDelete");
      const confirmed = await vscode.window.showWarningMessage(
        t("historyDeleteConfirm"),
        { modal: true },
        deleteLabel,
        t("cancel")
      );
      if (confirmed !== deleteLabel) {
        break;
      }
      const { removeSyncHistoryEntry } = await import("../diagnostics.js");
      const removed = await removeSyncHistoryEntry(context, msg.timestamp);
      if (!removed) {
        void vscode.window.showWarningMessage(t("historyEntryNotFound"));
        break;
      }
      await postHistorySection(context, webview, Number(msg.page) || 0);
      break;
    }
    case "history:clearAll": {
      const clearLabel = t("clear");
      const confirmed = await vscode.window.showWarningMessage(
        t("historyClearAllConfirm"),
        { modal: true },
        clearLabel,
        t("cancel")
      );
      if (confirmed !== clearLabel) {
        break;
      }
      const { clearSyncHistory } = await import("../diagnostics.js");
      await clearSyncHistory(context);
      await postHistorySection(context, webview, 0);
      break;
    }
    case "history:page": {
      await postHistorySection(context, webview, Number(msg.page) || 0);
      break;
    }
    case "settings:get": {
      const { readSettingsValues } = await import("./settings-tab.js");
      const values = readSettingsValues();
      await webview.postMessage({ type: "settings:current", values });
      break;
    }
    case "settings:set": {
      const { updateSettingValue, readSettingsValues } = await import("./settings-tab.js");
      try {
        await updateSettingValue(msg.key, msg.value);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await webview.postMessage({ type: "settings:error", message });
        await webview.postMessage({ type: "settings:current", values: readSettingsValues() });
        break;
      }
      if (msg.key === "ui.language") {
        const { rebuildSidebar } = await import("./index.js");
        rebuildSidebar();
        break;
      }
      await webview.postMessage({ type: "settings:current", values: readSettingsValues() });
      if (msg.key === "mcp.syncEnabled" || msg.key.startsWith("destination.")) {
        const { refreshSidebar } = await import("./index.js");
        refreshSidebar();
        if (msg.key.startsWith("destination.")) {
          const { refreshConfiguredContext } = await import("../auth.js");
          await refreshConfiguredContext(context);
        }
      }
      break;
    }
    default:
      break;
  }
}
