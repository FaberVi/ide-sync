import * as vscode from "vscode";
import { loadSyncState, loadSyncHistory } from "../diagnostics.js";
import {
  countLocalDiscoveredChats,
  isChatSyncEnabled,
  fetchRemoteChatCollectionFromFiles,
} from "../chat-sync.js";
import {
  hasRemoteDestination,
  remoteUrlForState,
  syncStateIdentity,
  readDestinationSettings,
  normalizeSyncStateDestination,
} from "../remote/index.js";
import { readExtensionVersion } from "../extension-version.js";
import type { SyncTabState } from "./sync-tab.js";
import { renderSyncPane } from "./sync-tab.js";
import { renderSettingsPane, readSettingsValues } from "./settings-tab.js";
import { t, webviewI18nPayload } from "./i18n.js";
import { escapeHtml } from "./sync-tab.js";
import { activeHostKind } from "../host-profile.js";
import { readCloneChatRaw } from "../sync-copy.js";
import { enumerateActiveHostFiles } from "../host-profile.js";
import { findUnsyncedBulkDirs } from "../unsynced-bulk.js";
import { getSyncClonePath, readRepoIdentity } from "../sync-clone.js";
import {
  getRemoteAheadCache,
  syncStatusBarWithRemoteAheadCache,
} from "../remote-ahead.js";
import { getPendingConflictCount } from "../conflict-panel.js";
import {
  computeCursorDiffers,
  getLocalDiffersCache,
  recordLocalDiffers,
  resolveSyncCardStatus,
} from "../cursor-differs.js";
import { CURSOR_CHAT_GIST_FILE_NAME } from "../chat-bundle-format.js";

export interface BuildSyncTabStateOptions {
  /** Skip filesystem chat discovery (slow). */
  deferHeavyMetrics?: boolean;
}

function extensionVersionForContext(context: vscode.ExtensionContext): string {
  return readExtensionVersion(context);
}

function buildSyncTabStateShell(context: vscode.ExtensionContext): SyncTabState {
  return {
    status: "loading",
    lastSyncTime: undefined,
    lastSyncDirection: undefined,
    fileCount: 0,
    remoteLabel: undefined,
    remoteUrl: undefined,
    destinationKind: "repo",
    extensionVersion: extensionVersionForContext(context),
    history: [],
    historyLoading: true,
    chatsSyncEnabled: isChatSyncEnabled(),
    localChatCount: 0,
    remoteChatCount: undefined,
    chatCountsLoading: true,
    behindCount: undefined,
    conflictCount: 0,
  };
}

export async function buildSyncTabState(
  context: vscode.ExtensionContext,
  options: BuildSyncTabStateOptions = {}
): Promise<SyncTabState> {
  const deferHeavyMetrics = options.deferHeavyMetrics === true;
  const syncState = await loadSyncState(context);
  const history = await loadSyncHistory(context);
  const chatsSyncEnabled = isChatSyncEnabled();
  const extensionVersion = extensionVersionForContext(context);
  const destSettings = readDestinationSettings();
  const destinationKind =
    (syncState
      ? normalizeSyncStateDestination(syncState, destSettings).destination?.type
      : undefined) ?? destSettings.type;
  let localChatCount = 0;
  let remoteChatCount: number | undefined;
  let chatCountsLoading = deferHeavyMetrics;

  if (!deferHeavyMetrics && activeHostKind() === "cursor") {
    localChatCount = await countLocalDiscoveredChats();
    if (chatsSyncEnabled && hasRemoteDestination(syncState)) {
      try {
        const identity = readRepoIdentity();
        if (identity) {
          const raw = await readCloneChatRaw(getSyncClonePath(context), identity.basePath);
          if (raw !== undefined) {
            const remote = await fetchRemoteChatCollectionFromFiles(context, {
              [CURSOR_CHAT_GIST_FILE_NAME]: raw,
            });
            remoteChatCount = remote?.length ?? 0;
          } else {
            remoteChatCount = 0;
          }
        }
      } catch {
        remoteChatCount = undefined;
      }
    }
  }

  const cursorDiffers = await resolveCursorDiffersForTab(context, deferHeavyMetrics);
  let fileCount = syncState ? Object.keys(syncState.localChecksums).length : 0;
  if (!deferHeavyMetrics) {
    if (syncState) {
      try {
        const localEntries = await enumerateActiveHostFiles();
        fileCount = localEntries.length;
      } catch {
        // Keep syncState checksum count fallback
      }
    }
    const lastSync = syncState
      ? new Date(syncState.lastSyncTimestamp)
      : undefined;
    syncStatusBarWithRemoteAheadCache(lastSync);
  }

  let unsyncedBulk: SyncTabState["unsyncedBulk"];
  if (!deferHeavyMetrics) {
    try {
      const found = await findUnsyncedBulkDirs();
      unsyncedBulk = found.map(({ label, fileCount, capped }) => ({
        label,
        fileCount,
        capped,
      }));
    } catch {
      unsyncedBulk = [];
    }
  }

  return applyRemoteAheadToTabState(
    {
      status: "not-synced",
      lastSyncTime: syncState?.lastSyncTimestamp,
      lastSyncDirection: syncState?.lastSyncDirection,
      fileCount,
      remoteLabel: syncState ? syncStateIdentity(syncState) || undefined : undefined,
      remoteUrl: syncState ? remoteUrlForState(syncState) : undefined,
      destinationKind,
      extensionVersion,
      history,
      chatsSyncEnabled,
      localChatCount,
      remoteChatCount,
      chatCountsLoading,
      unsyncedBulk,
    },
    { hasSyncState: Boolean(syncState), cursorDiffers }
  );
}

async function resolveCursorDiffersForTab(
  context: vscode.ExtensionContext,
  deferHeavyMetrics: boolean
): Promise<boolean | undefined> {
  if (deferHeavyMetrics) {
    return getLocalDiffersCache();
  }
  const identity = readRepoIdentity();
  if (!identity) {
    recordLocalDiffers(true);
    return true;
  }
  try {
    const differs = await computeCursorDiffers(
      context,
      getSyncClonePath(context),
      identity.basePath
    );
    recordLocalDiffers(differs);
    return differs;
  } catch {
    recordLocalDiffers(true);
    return true;
  }
}

function applyRemoteAheadToTabState(
  state: SyncTabState,
  options: { hasSyncState: boolean; cursorDiffers: boolean | undefined }
): SyncTabState {
  const cache = getRemoteAheadCache();
  const conflictCount = getPendingConflictCount();
  const next = { ...state, conflictCount, behindCount: cache?.behindCount };
  next.status = resolveSyncCardStatus({
    status: state.status,
    relation: cache?.relation,
    hasSyncState: options.hasSyncState,
    cursorDiffers: options.cursorDiffers,
  });
  return next;
}

function assembleSidebarDocument(params: {
  webview: vscode.Webview;
  context: vscode.ExtensionContext;
  syncPaneHtml: string;
  settingsPaneHtml: string;
  htmlLang: string;
  bootId?: number;
}): string {
  const { webview, context, syncPaneHtml, settingsPaneHtml, htmlLang, bootId } = params;
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(context.extensionUri, "resources", "sidebar", "webview.js")
  );
  const sidebarAsset = (name: string) =>
    webview.asWebviewUri(
      vscode.Uri.joinPath(context.extensionUri, "resources", "sidebar", name)
    );
  const shellCssUri = sidebarAsset("webview-shell.css");
  const chatsCssUri = sidebarAsset("webview-chats.css");
  const settingsCssUri = sidebarAsset("webview-settings.css");
  const coreJsUri = sidebarAsset("webview-core.js");
  const progressJsUri = sidebarAsset("webview-progress.js");
  const chatsJsUri = sidebarAsset("webview-chats.js");
  const handlersJsUri = sidebarAsset("webview-handlers.js");
  const csp = [
    `default-src 'none'`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
    `img-src ${webview.cspSource} data:`,
  ].join("; ");

  return `<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${shellCssUri}">
  <link rel="stylesheet" href="${chatsCssUri}">
  <link rel="stylesheet" href="${settingsCssUri}">
</head>
<body>
  <script type="application/json" id="ui-i18n">${JSON.stringify(webviewI18nPayload()).replace(/</g, "\\u003c")}</script>
  ${
    bootId === undefined
      ? ""
      : `<div id="boot-overlay" class="boot-overlay" data-boot="${bootId}" role="status" aria-live="polite" aria-busy="true">
    <div class="boot-overlay-card">
      <div class="boot-spinner" aria-hidden="true"></div>
      <div class="boot-overlay-label">${escapeHtml(t("bootLoading"))}</div>
    </div>
  </div>`
  }
  <div class="tab-bar">
    <button class="tab-btn active" data-tab="sync-pane" title="${escapeHtml(t("tabSyncHint"))}">${escapeHtml(t("tabSync"))}</button>
    <button class="tab-btn" data-tab="chats-pane" title="${escapeHtml(t("tabChatsHint"))}">${escapeHtml(t("tabChats"))}</button>
    <button class="tab-btn" data-tab="settings-pane" title="${escapeHtml(t("tabSettingsHint"))}">${escapeHtml(t("tabSettings"))}</button>
  </div>

  ${syncPaneHtml}

  ${activeHostKind() === "cursor" ? `<div id="chats-pane" class="tab-pane" style="display:none">
    <div class="chats-section" id="chats-active-section" style="display:none">
      <div class="chats-section-header">${escapeHtml(t("activeOperation"))}</div>
      <div id="chats-active"></div>
    </div>
    <div class="chats-section">
      <div class="chats-section-header">
        <span>${escapeHtml(t("localChatsByProject"))}</span>
      </div>
      <div id="chats-grouped" class="chats-grouped">
        <div class="empty-state">${escapeHtml(t("loading"))}</div>
      </div>
    </div>
    <div class="chats-section">
      <div class="chats-section-header">
        <span>${escapeHtml(t("importsAndBundles"))}</span>
        <button class="clear-btn" data-command="chats:clearHistory" title="${escapeHtml(t("clearHint"))}">${escapeHtml(t("clear"))}</button>
      </div>
      <div id="chats-imports" class="chats-list">
        <div class="empty-state">${escapeHtml(t("loading"))}</div>
      </div>
    </div>
    <div class="chats-section">
      <div class="chats-section-header">${escapeHtml(t("bundleFiles"))}</div>
      <div id="chats-bundles" class="chats-list">
        <div class="empty-state">${escapeHtml(t("loading"))}</div>
      </div>
    </div>
  </div>` : `<div id="chats-pane" class="tab-pane" style="display:none">
    <div class="chats-section">
      <div class="empty-state">${escapeHtml(t("chatsHostUnavailable"))}</div>
    </div>
  </div>`}

  ${settingsPaneHtml}

  <script src="${coreJsUri}"></script>
  <script src="${progressJsUri}"></script>
  <script src="${chatsJsUri}"></script>
  <script src="${handlersJsUri}"></script>
  <script src="${scriptUri}"></script>
</body>
</html>`;
}

export function renderSidebarShellHtml(
  context: vscode.ExtensionContext,
  webview: vscode.Webview,
  bootId: number
): string {
  const settingsValues = readSettingsValues();
  return assembleSidebarDocument({
    webview,
    context,
    syncPaneHtml: renderSyncPane(buildSyncTabStateShell(context)),
    settingsPaneHtml: renderSettingsPane(settingsValues),
    htmlLang: settingsValues["ui.language"] === "it" ? "it" : "en",
    bootId,
  });
}

export async function renderSyncPaneHtml(
  context: vscode.ExtensionContext,
  options: BuildSyncTabStateOptions = {}
): Promise<string> {
  const state = await buildSyncTabState(context, options);
  return renderSyncPane(state);
}

export async function renderSidebarHtml(
  context: vscode.ExtensionContext,
  webview: vscode.Webview
): Promise<string> {
  const state = await buildSyncTabState(context, { deferHeavyMetrics: true });
  const settingsValues = readSettingsValues();
  return assembleSidebarDocument({
    webview,
    context,
    syncPaneHtml: renderSyncPane(state),
    settingsPaneHtml: renderSettingsPane(settingsValues),
    htmlLang: settingsValues["ui.language"] === "it" ? "it" : "en",
  });
}
