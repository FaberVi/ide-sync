import * as vscode from "vscode";
import { clearImports } from "./import-history.js";
import { emitSyncActionsIdle } from "../sync-progress-events.js";
import {
  isComposerConversationId,
  isSafePathSegment,
} from "../composer-id.js";
import { t } from "./i18n.js";
import { activeHostKind } from "../host-profile.js";

export type SidebarMessage =
  | {
      command: "syncNow" | "push" | "pull" | "resetToRemote" | "openSyncClone" | "configure" | "openCursorFolder";
      destination?: {
        repo?: string;
        branch?: string;
        path?: string;
      };
    }
  | { command: "chats:listLocal" }
  | { command: "chats:loadGroup"; projectKey: string }
  | { command: "chats:listImports" }
  | { command: "chats:listBundles" }
  | { command: "chats:export"; conversationId: string }
  | { command: "chats:importBundle"; bundlePath?: string }
  | {
      command: "chats:open";
      conversationId: string;
      workspaceKey?: string;
      projectKey?: string;
      backupTier?: string;
    }
  | {
      command: "chats:revealFiles";
      conversationId: string;
      workspaceKey?: string;
      projectKey?: string;
    }
  | {
      command: "chats:reactivate";
      conversationId: string;
      workspaceKey?: string;
      projectKey?: string;
      backupTier?: string;
    }
  | { command: "chats:revealTranscripts"; conversationId: string; workspaceKey?: string; projectKey?: string }
  | { command: "chats:clearHistory" }
  | { command: "history:details"; timestamp: string }
  | { command: "status:preview"; previewKind?: string }
  | { command: "history:delete"; timestamp: string; page?: number }
  | { command: "history:clearAll" }
  | { command: "history:page"; page: number }
  | { command: "settings:get" }
  | { command: "settings:set"; key: string; value: unknown }
  | { command: "sync:cancel" }
  | { command: "conflicts:reveal" }
  | { command: "bulk:reveal" };

const KNOWN_COMMANDS = new Set<string>([
  "syncNow",
  "push",
  "pull",
  "resetToRemote",
  "openSyncClone",
  "openCursorFolder",
  "configure",
  "chats:listLocal",
  "chats:loadGroup",
  "chats:listImports",
  "chats:listBundles",
  "chats:export",
  "chats:importBundle",
  "chats:open",
  "chats:revealFiles",
  "chats:reactivate",
  "chats:revealTranscripts",
  "chats:clearHistory",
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

function assertSafeChatIds(msg: {
  conversationId?: string;
  workspaceKey?: string;
  projectKey?: string;
}): string | undefined {
  if (msg.conversationId !== undefined && msg.conversationId !== "") {
    if (!isComposerConversationId(msg.conversationId)) {
      return t("invalidConversationId");
    }
  }
  if (msg.workspaceKey !== undefined && msg.workspaceKey !== "") {
    if (!isSafePathSegment(msg.workspaceKey)) {
      return t("invalidWorkspaceKey");
    }
  }
  if (msg.projectKey !== undefined && msg.projectKey !== "") {
    if (!isSafePathSegment(msg.projectKey)) {
      return t("invalidProjectKey");
    }
  }
  return undefined;
}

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
  if (msg.command.startsWith("chats:") && activeHostKind() !== "cursor") {
    await webview.postMessage({
      type: "chats:disabled",
      message: t("chatsHostUnavailable"),
    });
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
      const { revealConflictPanel } = await import("../conflict-panel.js");
      revealConflictPanel();
      break;
    }
    case "bulk:reveal": {
      const { revealUnsyncedBulk } = await import("../unsynced-bulk.js");
      await revealUnsyncedBulk();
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
    case "chats:listLocal": {
      const { listLocalConversationsGrouped } = await import("./chats-tab.js");
      const result = await listLocalConversationsGrouped();
      await webview.postMessage({
        type: "chats:grouped",
        groups: result.groups,
        totalConversations: result.totalConversations,
      });
      break;
    }
    case "chats:loadGroup": {
      const projectKey =
        typeof msg.projectKey === "string" ? msg.projectKey : "";
      if (!projectKey || !isSafePathSegment(projectKey)) {
        void vscode.window.showWarningMessage(t("invalidProjectKey"));
        await webview.postMessage({
          type: "chats:groupRows",
          projectKey,
          rows: [],
        });
        break;
      }
      try {
        const { loadConversationGroupRows } = await import("./chats-tab.js");
        const rows = await loadConversationGroupRows(projectKey);
        await webview.postMessage({
          type: "chats:groupRows",
          projectKey,
          rows,
        });
      } catch (err) {
        const logger = (await import("../diagnostics.js")).getLogger();
        logger.appendLine(
          `[${new Date().toISOString()}] chats:loadGroup failed for ${projectKey}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        await webview.postMessage({
          type: "chats:groupRows",
          projectKey,
          rows: [],
          error: err instanceof Error ? err.message : String(err),
        });
      }
      break;
    }
    case "chats:listImports": {
      const { listImportHistory } = await import("./chats-tab.js");
      const result = listImportHistory(context);
      await webview.postMessage({ type: "chats:imports", rows: result.rows });
      break;
    }
    case "chats:listBundles": {
      const { listBundles } = await import("./chats-tab.js");
      const result = await listBundles(context);
      await webview.postMessage({ type: "chats:bundles", entries: result.entries });
      break;
    }
    case "chats:export":
      await vscode.commands.executeCommand("cursorSync.exportChatBundle");
      break;
    case "chats:importBundle":
      await vscode.commands.executeCommand(
        "cursorSync.importChatBundle",
        msg.bundlePath
      );
      break;
    case "chats:open":
    case "chats:reactivate": {
      const conversationId = msg.conversationId;
      const idError = assertSafeChatIds(msg);
      if (idError) {
        void vscode.window.showWarningMessage(idError);
        break;
      }
      try {
        const folders = vscode.workspace.workspaceFolders;
        if (!conversationId) {
          void vscode.window.showWarningMessage(t("missingConversationIdOpen"));
        } else if (!folders || folders.length === 0) {
          void vscode.window.showWarningMessage(t("openWorkspaceFirst"));
        } else {
          try {
            const { openConversation } = await import("./chats-tab.js");
            await openConversation(context, conversationId, {
              workspaceKey: msg.workspaceKey,
              projectKey: msg.projectKey,
              backupTier: msg.backupTier,
            });
          } catch (err) {
            void vscode.window.showErrorMessage(t("couldNotOpenChat", { error: String(err) }));
          }
        }
      } finally {
        if (conversationId && isComposerConversationId(conversationId)) {
          await webview.postMessage({
            type: "chats:openComplete",
            conversationId,
          });
        }
      }
      break;
    }
    case "chats:revealFiles":
    case "chats:revealTranscripts": {
      if (!msg.conversationId) {
        void vscode.window.showWarningMessage(t("missingConversationIdFiles"));
        break;
      }
      const idError = assertSafeChatIds(msg);
      if (idError) {
        void vscode.window.showWarningMessage(idError);
        break;
      }
      try {
        const { revealConversationFiles } = await import("./chats-tab.js");
        await revealConversationFiles(msg.conversationId, msg.workspaceKey, msg.projectKey);
      } catch (err) {
        void vscode.window.showErrorMessage(t("couldNotRevealFiles", { error: String(err) }));
      }
      break;
    }
    case "chats:clearHistory":
      await clearImports(context);
      await webview.postMessage({ type: "chats:history-cleared" });
      break;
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
      if (msg.key === "chats.syncEnabled" || msg.key === "mcp.syncEnabled" || msg.key.startsWith("destination.")) {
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
