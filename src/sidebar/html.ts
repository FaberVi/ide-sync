import * as vscode from "vscode";
import { loadSyncState, loadSyncHistory } from "../diagnostics.js";
import {
  remoteUrlForState,
  syncStateIdentity,
  readDestinationSettings,
  normalizeSyncStateDestination,
  isRepoDestinationConfigured,
} from "../remote/index.js";
import { getToken } from "../auth.js";
import { readExtensionVersion } from "../extension-version.js";
import type { SyncTabState } from "./sync-tab.js";
import { renderSyncPane } from "./sync-tab.js";
import { renderSettingsPane, readSettingsValues } from "./settings-tab.js";
import { t, webviewI18nPayload } from "./i18n.js";
import { escapeHtml } from "./sync-tab.js";
import { countFilesAsNextPushWould } from "../sync-file-count.js";
import { findUnsyncedBulkDirs } from "../unsynced-bulk.js";
import {
  getSyncClonePath,
  readRepoIdentity,
  resolveReadableCloneBasePath,
} from "../sync-clone.js";
import {
  getRemoteAheadCache,
  syncStatusBarWithRemoteAheadCache,
} from "../remote-ahead.js";
import { getPendingConflictCount } from "../conflict-panel.js";
import { refreshFirstSyncUiContext } from "./first-sync-ui.js";
import {
  computeCursorDiffers,
  getLocalDiffersCache,
  recordLocalDiffers,
  resolveSyncCardStatus,
} from "../cursor-differs.js";
export interface BuildSyncTabStateOptions {
  /** Skip expensive local file scans on first paint (refresh loads full metrics). */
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
    behindCount: undefined,
    conflictCount: 0,
    firstSyncOnly: true,
    destinationConfigured: true,
    tokenConfigured: true,
  };
}

export async function buildSyncTabState(
  context: vscode.ExtensionContext,
  options: BuildSyncTabStateOptions = {}
): Promise<SyncTabState> {
  const deferHeavyMetrics = options.deferHeavyMetrics === true;
  const syncState = await loadSyncState(context);
  const history = await loadSyncHistory(context);
  const extensionVersion = extensionVersionForContext(context);
  const destSettings = readDestinationSettings();
  const destinationKind =
    (syncState
      ? normalizeSyncStateDestination(syncState, destSettings).destination?.type
      : undefined) ?? destSettings.type;
  const destinationConfigured = isRepoDestinationConfigured();
  let tokenConfigured = false;
  try {
    tokenConfigured = Boolean(await getToken(context));
  } catch {
    tokenConfigured = false;
  }
  const firstSyncOnly = await refreshFirstSyncUiContext(context);
  const cursorDiffers = await resolveCursorDiffersForTab(context, deferHeavyMetrics);
  let fileCount = syncState ? Object.keys(syncState.localChecksums).length : 0;
  if (!deferHeavyMetrics) {
    if (syncState) {
      try {
        const identity = readRepoIdentity();
        if (identity) {
          const clonePath = getSyncClonePath(context);
          fileCount = await countFilesAsNextPushWould({
            clonePath,
            basePath: await resolveReadableCloneBasePath(
              clonePath,
              identity.basePath
            ),
          });
        } else {
          fileCount = await countFilesAsNextPushWould();
        }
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
      destinationConfigured,
      tokenConfigured,
      probeError: getRemoteAheadCache()?.probeError,
      destinationKind,
      extensionVersion,
      history,
      unsyncedBulk,
      firstSyncOnly,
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
  const settingsCssUri = sidebarAsset("webview-settings.css");
  const coreJsUri = sidebarAsset("webview-core.js");
  const progressJsUri = sidebarAsset("webview-progress.js");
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
    <button class="tab-btn" data-tab="settings-pane" title="${escapeHtml(t("tabSettingsHint"))}">${escapeHtml(t("tabSettings"))}</button>
  </div>

  ${syncPaneHtml}

  ${settingsPaneHtml}

  <script src="${coreJsUri}"></script>
  <script src="${progressJsUri}"></script>
  <script src="${handlersJsUri}"></script>
  <script src="${scriptUri}"></script>
</body>
</html>`;
}

export function renderSidebarShellHtml(
  context: vscode.ExtensionContext,
  webview: vscode.Webview,
  bootId: number,
  settingsOptions: {
    githubConnected?: boolean;
    repositories?: string[];
    repositoryError?: string;
  } = {}
): string {
  const settingsValues = readSettingsValues();
  return assembleSidebarDocument({
    webview,
    context,
    syncPaneHtml: renderSyncPane(buildSyncTabStateShell(context)),
    settingsPaneHtml: renderSettingsPane(settingsValues, settingsOptions),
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
