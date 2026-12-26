import * as vscode from "vscode";
import { t } from "./sidebar/i18n.js";
import { escapeHtml } from "./sidebar/sync-tab.js";
import {
  listStatusPreviewEntries,
  PreviewUnavailableError,
  type StatusPreviewKind,
} from "./status-preview.js";
import { loadSyncHistory } from "./diagnostics.js";
import { renderStatusPreviewTree } from "./status-preview-tree.js";
import { openSyncKeyComparison } from "./sync-key-diff.js";
import {
  openSyncKeyFile,
  type SyncKeyPreviewEntry,
} from "./sync-key-picker.js";
import type { SyncHistoryEntry } from "./types.js";
import {
  historyPreviewEntries,
  renderPreviewCounts,
} from "./status-preview-counts.js";

export {
  countPreviewChanges,
  historyPreviewEntries,
  renderPreviewCounts,
  type PreviewChangeCounts,
} from "./status-preview-counts.js";

export type StatusPreviewBody =
  | { kind: "loading" }
  | { kind: "list"; entries: readonly SyncKeyPreviewEntry[] }
  | { kind: "empty"; message?: string }
  | {
      kind: "error";
      error: string;
      /** >0 when divergent shadow skill copies block the preview/Push:
       *  the panel offers the one-click resolution action. */
      shadowBlockedCount?: number;
    };

type PanelSource =
  | { type: "status"; kind: StatusPreviewKind }
  | { type: "history"; timestamp: string };

type PanelSession = {
  panel: vscode.WebviewPanel;
  source: PanelSource;
  generation: number;
  loading: boolean;
  context: vscode.ExtensionContext;
  /** True after the webview script is listening, so later paints do not reload the page. */
  webviewReady: boolean;
  /** Last render payload, replayed when a reloaded webview signals ready. */
  lastRender?: {
    heading: string;
    generation: number;
    countsHtml: string;
    bodyHtml: string;
    refreshDisabled: boolean;
  };
};

type LoadedPanel = {
  heading: string;
  title: string;
  entries: SyncKeyPreviewEntry[];
  emptyMessage?: string;
};

let session: PanelSession | undefined;

export function __resetStatusPreviewPanelForTests(): void {
  session = undefined;
}

function sourcesMatch(left: PanelSource, right: PanelSource): boolean {
  if (left.type !== right.type) {
    return false;
  }
  if (left.type === "status" && right.type === "status") {
    return left.kind === right.kind;
  }
  if (left.type === "history" && right.type === "history") {
    return left.timestamp === right.timestamp;
  }
  return false;
}

function statusHeading(kind: StatusPreviewKind): string {
  if (kind === "incoming") {
    return t("statusPreviewIncomingTitle");
  }
  if (kind === "localOnly") {
    return t("statusPreviewLocalOnlyTitle");
  }
  if (kind === "diverged") {
    return t("statusPreviewDivergedTitle");
  }
  return t("statusPreviewLocalTitle");
}

function headingFor(source: PanelSource): string {
  if (source.type === "history") {
    return t("history");
  }
  return statusHeading(source.kind);
}

function historyCountLabel(entry: SyncHistoryEntry, fileCount: number): string {
  // Host-tagged entries (3.2.1+) record written files as both fileCount and
  // totalFileCount, so the ratio is redundant — and deletions can make the
  // listed operations outnumber it. Match the Sync tab row: plain count.
  if (entry.host) {
    return t("historyFiles", { n: fileCount });
  }
  return typeof entry.totalFileCount === "number" && entry.totalFileCount > 0
    ? t("historyFilesCountRatio", { changed: fileCount, total: entry.totalFileCount })
    : t("historyFiles", { n: fileCount });
}

function historyHeading(entry: SyncHistoryEntry, fileCount: number): string {
  const dirLabel = entry.direction === "push" ? t("push") : t("pull");
  return `${dirLabel} · ${historyCountLabel(entry, fileCount)}`;
}

function renderBody(body: StatusPreviewBody): string {
  if (body.kind === "loading") {
    return `<div class="preview-loading" role="status">
      <span class="preview-spinner" aria-hidden="true"></span>
      <p>${escapeHtml(t("statusPreviewLoading"))}</p>
    </div>`;
  }
  if (body.kind === "empty") {
    return `<p class="preview-empty">${escapeHtml(body.message ?? t("statusPreviewEmpty"))}</p>`;
  }
  if (body.kind === "error") {
    const resolveButton =
      (body.shadowBlockedCount ?? 0) > 0
        ? `<button type="button" class="preview-action" data-command="resolveShadowSkills" title="${escapeHtml(t("statusPreviewResolveShadowHint"))}">${escapeHtml(t("statusPreviewResolveShadow"))}</button>`
        : "";
    return `<p class="preview-error">${escapeHtml(
      t("statusPreviewFailed", { error: body.error })
    )}</p>${resolveButton}`;
  }
  return renderStatusPreviewTree(body.entries);
}

export function renderStatusPreviewHtml(options: {
  heading: string;
  body: StatusPreviewBody;
  cssUri: string;
  jsUri: string;
  csp: string;
  generation?: number;
}): string {
  const lang = escapeHtml(vscode.env.language || "en");
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${options.csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="preview-generation" content="${options.generation ?? 0}">
  <link rel="stylesheet" href="${options.cssUri}">
</head>
<body>
  <header class="preview-header">
    <div class="preview-heading-row">
      <h1 id="preview-heading">${escapeHtml(options.heading)}</h1>
      <button type="button" id="preview-refresh" class="preview-refresh" data-command="refresh"${
        options.body.kind === "loading" ? " disabled" : ""
      } title="${escapeHtml(t("statusPreviewRefreshHint"))}">${escapeHtml(t("statusPreviewRefresh"))}</button>
    </div>
    <p class="preview-subtitle">${escapeHtml(t("statusPreviewPlaceholder"))}</p>
    <div id="preview-counts">${
      options.body.kind === "list" ? renderPreviewCounts(options.body.entries) : ""
    }</div>
  </header>
  <main id="preview-main" class="preview-main">${renderBody(options.body)}</main>
  <script src="${options.jsUri}"></script>
</body>
</html>`;
}

function resourceUris(
  panel: vscode.WebviewPanel,
  context: vscode.ExtensionContext
): { cssUri: string; jsUri: string; csp: string } {
  const root = vscode.Uri.joinPath(
    context.extensionUri,
    "resources",
    "status-preview"
  );
  const cssUri = panel.webview
    .asWebviewUri(vscode.Uri.joinPath(root, "webview.css"))
    .toString();
  const jsUri = panel.webview
    .asWebviewUri(vscode.Uri.joinPath(root, "webview.js"))
    .toString();
  const csp = [
    `default-src 'none'`,
    `style-src ${panel.webview.cspSource}`,
    `script-src ${panel.webview.cspSource}`,
  ].join("; ");
  return { cssUri, jsUri, csp };
}

function assignHtml(
  current: PanelSession,
  body: StatusPreviewBody,
  heading?: string
): void {
  const resolvedHeading = heading ?? headingFor(current.source);
  const payload = {
    heading: resolvedHeading,
    generation: current.generation,
    countsHtml: body.kind === "list" ? renderPreviewCounts(body.entries) : "",
    bodyHtml: renderBody(body),
    refreshDisabled: body.kind === "loading",
  };
  current.lastRender = payload;
  if (current.webviewReady) {
    void current.panel.webview.postMessage({ type: "render", ...payload });
    return;
  }
  const { cssUri, jsUri, csp } = resourceUris(current.panel, current.context);
  current.panel.webview.html = renderStatusPreviewHtml({
    heading: resolvedHeading,
    body,
    cssUri,
    jsUri,
    csp,
    generation: current.generation,
  });
}

async function loadPanel(current: PanelSession): Promise<LoadedPanel> {
  const source = current.source;
  if (source.type === "history") {
    const history = await loadSyncHistory(current.context);
    const entry = history.find((item) => item.timestamp === source.timestamp);
    if (!entry) {
      throw new Error(t("historyEntryNotFound"));
    }
    const entries = historyPreviewEntries(entry);
    const heading = historyHeading(entry, entries.length);
    return {
      heading,
      title: heading,
      entries,
      emptyMessage: t("historyNoFileListRecorded"),
    };
  }
  const entries = await listStatusPreviewEntries(current.context, source.kind);
  const heading = statusHeading(source.kind);
  return {
    heading,
    title: `${heading} · ${t("historyFiles", { n: entries.length })}`,
    entries,
  };
}

async function reloadCurrent(current: PanelSession): Promise<void> {
  if (session !== current || current.loading) {
    return;
  }
  current.generation += 1;
  current.loading = true;
  current.panel.title = headingFor(current.source);
  assignHtml(current, { kind: "loading" });
  await fetchSource(current, current.generation);
}

function wirePanel(current: PanelSession): void {
  current.panel.webview.onDidReceiveMessage((raw: unknown) => {
    if (!raw || typeof raw !== "object") {
      return;
    }
    const msg = raw as { type?: string; syncKey?: string; generation?: unknown };
    const generationOk =
      Number.isSafeInteger(msg.generation) &&
      msg.generation === current.generation;
    if (msg.type === "ready") {
      // A ready from a previous page instance (queued across an HTML
      // replacement) must not flip the flag for the new page; a ready from
      // a reloaded page replays the last render so nothing is lost.
      if (typeof msg.generation === "number" && msg.generation !== current.generation) {
        return;
      }
      const wasReady = current.webviewReady;
      current.webviewReady = true;
      if (wasReady && current.lastRender) {
        void current.panel.webview
          .postMessage({ type: "render", ...current.lastRender })
          .then(() => undefined, () => undefined);
      }
      return;
    }
    if (msg.type === "open" && typeof msg.syncKey === "string") {
      // Stale-generation click (previous source still visible while a
      // repaint/load is in flight): dispatching with the NEW source
      // semantics would open the wrong thing. The shipped webview always
      // sends a numeric generation; anything else is dropped.
      if (!generationOk) {
        return;
      }
      if (current.source.type === "status" && current.source.kind !== "localOnly") {
        void openSyncKeyComparison(msg.syncKey, current.context, current.source.kind);
        return;
      }
      void openSyncKeyFile(msg.syncKey, current.context);
      return;
    }
    if (msg.type === "refresh") {
      if (!generationOk) {
        return;
      }
      return reloadCurrent(current);
    }
    if (msg.type === "resolveShadowSkills") {
      if (!generationOk) {
        return;
      }
      void vscode.commands
        .executeCommand<boolean>("cursorSync.resolveShadowSkills")
        .then((resolved) => {
          if (resolved === true && session === current) {
            void reloadCurrent(current);
          }
        }, () => undefined);
      return;
    }
  });
  current.panel.onDidDispose(() => {
    if (session === current) {
      session = undefined;
    }
  });
}

async function fetchSource(current: PanelSession, generation: number): Promise<void> {
  try {
    const loaded = await loadPanel(current);
    if (session !== current || current.generation !== generation) {
      return;
    }
    current.loading = false;
    current.panel.title = loaded.title;
    if (loaded.entries.length === 0) {
      assignHtml(current, { kind: "empty", message: loaded.emptyMessage }, loaded.heading);
      return;
    }
    assignHtml(current, { kind: "list", entries: loaded.entries }, loaded.heading);
  } catch (err) {
    if (session !== current || current.generation !== generation) {
      return;
    }
    current.loading = false;
    const error = err instanceof Error ? err.message : String(err);
    const shadowBlockedCount =
      err instanceof PreviewUnavailableError ? err.shadowBlockedCount : 0;
    assignHtml(current, { kind: "error", error, shadowBlockedCount });
  }
}

async function openPanel(
  context: vscode.ExtensionContext,
  source: PanelSource
): Promise<void> {
  if (session) {
    session.panel.reveal(vscode.ViewColumn.Beside);
    if (sourcesMatch(session.source, source)) {
      return;
    }
    session.source = source;
    session.generation += 1;
    session.loading = true;
    session.panel.title = headingFor(source);
    assignHtml(session, { kind: "loading" });
    await fetchSource(session, session.generation);
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    "cursorSync.statusPreview",
    headingFor(source),
    vscode.ViewColumn.Beside,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [
        vscode.Uri.joinPath(context.extensionUri, "resources", "status-preview"),
      ],
    }
  );
  const current: PanelSession = {
    panel,
    source,
    generation: 1,
    loading: true,
    context,
    webviewReady: false,
  };
  session = current;
  wirePanel(current);
  assignHtml(current, { kind: "loading" });
  await fetchSource(current, current.generation);
}

export async function openStatusPreviewPanel(
  context: vscode.ExtensionContext,
  kind: StatusPreviewKind
): Promise<void> {
  await openPanel(context, { type: "status", kind });
}

/** Show one history entry's files in the shared file-list panel. */
export async function openHistoryFilesPanel(
  context: vscode.ExtensionContext,
  timestamp: string
): Promise<void> {
  const history = await loadSyncHistory(context);
  if (!history.some((entry) => entry.timestamp === timestamp)) {
    void vscode.window.showWarningMessage(t("historyEntryNotFound"));
    return;
  }
  await openPanel(context, { type: "history", timestamp });
}
