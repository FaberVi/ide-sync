import * as vscode from "vscode";
import { t } from "./sidebar/i18n.js";
import { escapeHtml } from "./sidebar/sync-tab.js";
import {
  buildConflictTree,
  folderPickState,
  type ConflictTreeNode,
} from "./conflict-tree.js";
import {
  allConflictsResolved,
  conflictDisplayPath,
} from "./sync-conflicts.js";
import type { ConflictPreview } from "./conflict-preview.js";
import type {
  ConflictEntry,
  ConflictKind,
  ConflictResolution,
} from "./types.js";

export function renderConflictPanelHtml(options: {
  conflicts: ConflictEntry[];
  resolutions: Record<string, ConflictResolution | undefined>;
  selectedKey: string | undefined;
  preview: ConflictPreview | undefined;
  cssUri: string;
  jsUri: string;
  csp: string;
}): string {
  const { conflicts, resolutions, selectedKey, preview, csp } = options;
  // URI scheme guard: escaping prevents attribute breakout, but a
  // javascript:/data:/file: URI in src/href must never reach the webview
  // (https: webview resources stay governed by the caller's CSP which
  // already restricts script-src/style-src to the webview origin).
  const safeUri = (uri: string): string => {
    const cleaned = uri.replace(/[\u0000-\u001f\u007f]/g, "");
    return /^\s*(?:javascript|data|vbscript|file):/i.test(cleaned) ? "" : cleaned;
  };
  const cssUri = safeUri(options.cssUri);
  const jsUri = safeUri(options.jsUri);
  const chosen = conflicts.filter((row) => {
    const r = resolutions[row.relativeSyncKey];
    return r === "keepLocal" || r === "keepRemote";
  }).length;
  const canApply = allConflictsResolved(conflicts, resolutions);
  const selected = conflicts.find((row) => row.relativeSyncKey === selectedKey);

  const tree = buildConflictTree(conflicts);
  const rows = tree.children
    .map((node) =>
      renderConflictTreeNode(node, conflicts, resolutions, selectedKey)
    )
    .join("");

  const localPane = previewPane(preview, "local");
  const remotePane = previewPane(preview, "remote");

  return `<!DOCTYPE html>
<html lang="${escapeHtml(vscode.env.language || "en")}">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${escapeHtml(cssUri)}">
</head>
<body>
  <header class="conflict-header">
    <div>
      <h1>${escapeHtml(t("conflictPanelTitle"))}</h1>
      <p class="resolved">${escapeHtml(t("resolvedCount", { k: chosen, n: conflicts.length }))}</p>
    </div>
    <div class="header-actions">
      <button type="button" id="keep-all-local">${escapeHtml(t("keepAllLocal"))}</button>
      <button type="button" id="keep-all-remote">${escapeHtml(t("keepAllRemote"))}</button>
    </div>
  </header>
  <main class="conflict-layout">
    <aside class="conflict-list" id="conflict-list">${rows}</aside>
    <section class="conflict-preview">
      ${
        selected
          ? `<div class="preview-grid">
        <article class="preview-col${resolutions[selected.relativeSyncKey] === "keepLocal" ? " is-chosen" : ""}">
          <h2>${escapeHtml(t("thisMachine"))}</h2>
          ${localPane}
        </article>
        <article class="preview-col${resolutions[selected.relativeSyncKey] === "keepRemote" ? " is-chosen" : ""}">
          <h2>${escapeHtml(t("repository"))}</h2>
          ${remotePane}
        </article>
      </div>
      <pre class="unified-diff">${preview && !preview.binary ? escapeHtml(preview.unified) : ""}</pre>`
          : `<p class="empty-preview">${escapeHtml(t("selectConflictFile"))}</p>`
      }
    </section>
  </main>
  <footer class="conflict-footer">
    <button type="button" id="cancel-sync">${escapeHtml(t("cancelSync"))}</button>
    <button type="button" id="apply" ${canApply ? "" : "disabled"}>${escapeHtml(t("applyConflicts"))}</button>
  </footer>
  <script src="${escapeHtml(jsUri)}"></script>
</body>
</html>`;
}

function renderConflictTreeNode(
  node: ConflictTreeNode,
  conflicts: ConflictEntry[],
  resolutions: Record<string, ConflictResolution | undefined>,
  selectedKey: string | undefined
): string {
  if (node.type === "file") {
    const row = node.entry;
    const res = resolutions[row.relativeSyncKey];
    const active = row.relativeSyncKey === selectedKey ? " is-selected" : "";
    const localPressed = res === "keepLocal" ? "true" : "false";
    const remotePressed = res === "keepRemote" ? "true" : "false";
    const fileName =
      row.relativeSyncKey.split("/").pop() ?? row.relativeSyncKey;
    return `<div class="conflict-row conflict-file${active}" data-key="${escapeHtml(row.relativeSyncKey)}" role="button" tabindex="0">
        <span class="conflict-path">${escapeHtml(fileName)}</span>
        <span class="conflict-kind">${escapeHtml(kindLabel(row.kind))}</span>
        <span class="conflict-picks">
          <button type="button" class="pick${res === "keepLocal" ? " is-on" : ""}" data-side="local" aria-pressed="${localPressed}">${escapeHtml(t("keepLocal"))}</button>
          <button type="button" class="pick${res === "keepRemote" ? " is-on" : ""}" data-side="remote" aria-pressed="${remotePressed}">${escapeHtml(t("keepRemote"))}</button>
        </span>
      </div>`;
  }

  const pick = folderPickState(conflicts, resolutions, node.syncKeyPrefix);
  const localClass =
    pick === "local" ? " is-on" : pick === "mixed" ? " is-mixed" : "";
  const remoteClass =
    pick === "remote" ? " is-on" : pick === "mixed" ? " is-mixed" : "";
  const localPressed = pick === "local" ? "true" : "false";
  const remotePressed = pick === "remote" ? "true" : "false";
  const childHtml = node.children
    .map((child) =>
      renderConflictTreeNode(child, conflicts, resolutions, selectedKey)
    )
    .join("");
  return `<div class="conflict-folder" data-prefix="${escapeHtml(node.syncKeyPrefix)}">
      <div class="conflict-folder-head">
        <button type="button" class="folder-toggle" aria-expanded="true" aria-label="${escapeHtml(t("conflictFolderToggle"))}">▾</button>
        <span class="folder-name" title="${escapeHtml(conflictDisplayPath(node.syncKeyPrefix))}">${escapeHtml(node.name)}/</span>
        <span class="conflict-picks">
          <button type="button" class="pick${localClass}" data-side="local" aria-pressed="${localPressed}">${escapeHtml(t("keepLocal"))}</button>
          <button type="button" class="pick${remoteClass}" data-side="remote" aria-pressed="${remotePressed}">${escapeHtml(t("keepRemote"))}</button>
        </span>
      </div>
      <div class="conflict-folder-children">${childHtml}</div>
    </div>`;
}

function kindLabel(kind: ConflictKind): string {
  if (kind === "deletedRemote") {
    return t("conflictDeletedRemote");
  }
  if (kind === "deletedLocal") {
    return t("conflictDeletedLocal");
  }
  return t("conflictBothModified");
}

function previewPane(
  preview: ConflictPreview | undefined,
  side: "local" | "remote"
): string {
  if (!preview) {
    return `<pre class="file-body">${escapeHtml(t("fileMissing"))}</pre>`;
  }
  if (preview.binary) {
    return `<p class="file-body">${escapeHtml(t("binaryOrTooLarge"))}</p>`;
  }
  const text = side === "local" ? preview.localText : preview.remoteText;
  const state = side === "local" ? preview.localState : preview.remoteState;
  if (state === "empty") {
    return `<pre class="file-body">${escapeHtml(t("conflictFileEmpty"))}</pre>`;
  }
  if (state === "missing") {
    return `<pre class="file-body">${escapeHtml(t("fileMissing"))}</pre>`;
  }
  if (state === "error") {
    return `<pre class="file-body">${escapeHtml(t("conflictFileUnreadable"))}</pre>`;
  }
  if (!text) {
    return `<pre class="file-body">${escapeHtml(t("fileMissing"))}</pre>`;
  }
  return `<pre class="file-body">${escapeHtml(text)}</pre>`;
}
