import { t } from "./sidebar/i18n.js";
import { escapeHtml } from "./sidebar/sync-tab.js";
import {
  syncKeyChangeLabel,
  syncKeyChangeTone,
  type SyncKeyPreviewEntry,
} from "./sync-key-picker.js";

type PreviewTreeFile = {
  type: "file";
  entry: SyncKeyPreviewEntry;
};

type PreviewTreeFolder = {
  type: "folder";
  prefix: string;
  name: string;
  children: PreviewTreeNode[];
};

type PreviewTreeNode = PreviewTreeFile | PreviewTreeFolder;

function fileName(syncKey: string): string {
  const slash = syncKey.lastIndexOf("/");
  return slash === -1 ? syncKey : syncKey.slice(slash + 1);
}

function buildPreviewTree(
  entries: readonly SyncKeyPreviewEntry[]
): PreviewTreeFolder {
  const root: PreviewTreeFolder = {
    type: "folder",
    prefix: "",
    name: "",
    children: [],
  };
  for (const entry of entries) {
    const parts = entry.syncKey.split("/");
    let current = root;
    for (let index = 0; index < parts.length - 1; index++) {
      const prefix = parts.slice(0, index + 1).join("/");
      const segment = parts[index] ?? "";
      let child = current.children.find(
        (node): node is PreviewTreeFolder =>
          node.type === "folder" && node.prefix === prefix
      );
      if (!child) {
        child = { type: "folder", prefix, name: segment, children: [] };
        current.children.push(child);
      }
      current = child;
    }
    current.children.push({ type: "file", entry });
  }
  sortTreeChildren(root);
  return root;
}

function sortTreeChildren(folder: PreviewTreeFolder): void {
  for (const child of folder.children) {
    if (child.type === "folder") {
      sortTreeChildren(child);
    }
  }
  folder.children.sort((left, right) => {
    if (left.type !== right.type) {
      return left.type === "folder" ? -1 : 1;
    }
    const leftName = left.type === "folder" ? left.name : fileName(left.entry.syncKey);
    const rightName = right.type === "folder" ? right.name : fileName(right.entry.syncKey);
    return leftName.localeCompare(rightName);
  });
}

const FOLDER_SUMMARY_ORDER = [
  "modified",
  "added",
  "removed",
  "incoming",
  "created",
  "updated",
  "deleted",
] as const;

function collectEntryChanges(
  node: PreviewTreeNode,
  counts: Map<SyncKeyPreviewEntry["change"], number>
): void {
  if (node.type === "file") {
    counts.set(node.entry.change, (counts.get(node.entry.change) ?? 0) + 1);
    return;
  }
  for (const child of node.children) {
    collectEntryChanges(child, counts);
  }
}

function folderSummaryLabel(
  change: SyncKeyPreviewEntry["change"],
  n: number
): string {
  if (n === 1) {
    return syncKeyChangeLabel(change) ?? t("historyCountFiles", { n });
  }
  switch (change) {
    case "modified":
      return t("statusPreviewCountModified", { n });
    case "added":
      return t("statusPreviewCountAdded", { n });
    case "removed":
      return t("statusPreviewCountRemoved", { n });
    case "incoming":
      return t("statusPreviewCountIncoming", { n });
    case "created":
      return t("historyCountCreated", { n });
    case "updated":
      return t("historyCountUpdated", { n });
    case "deleted":
      return t("historyCountDeleted", { n });
    default:
      return t("historyCountFiles", { n });
  }
}

/** Per-state rollup of every descendant entry, rendered on the folder row. */
function renderFolderSummary(node: PreviewTreeFolder): string {
  const counts = new Map<SyncKeyPreviewEntry["change"], number>();
  for (const child of node.children) {
    collectEntryChanges(child, counts);
  }
  const segments: string[] = [];
  const pushSegment = (change: SyncKeyPreviewEntry["change"]) => {
    const n = counts.get(change) ?? 0;
    if (n === 0) {
      return;
    }
    const tone = syncKeyChangeTone(change) ?? "plain";
    const hint =
      change === "removed"
        ? ` title="${escapeHtml(t("fileChangeRemovedHint"))}"`
        : "";
    segments.push(
      `<span class="preview-change preview-change-${tone}"${hint}>${escapeHtml(folderSummaryLabel(change, n))}</span>`
    );
  };
  for (const change of FOLDER_SUMMARY_ORDER) {
    pushSegment(change);
  }
  pushSegment(undefined);
  if (segments.length === 0) {
    return "";
  }
  return `<span class="preview-folder-summary">${segments.join("")}</span>`;
}

function renderNode(node: PreviewTreeNode): string {
  if (node.type === "file") {
    const change = syncKeyChangeLabel(node.entry.change);
    const tone = syncKeyChangeTone(node.entry.change);
    const changeClass =
      change && tone ? `preview-change preview-change-${tone}` : "preview-change";
    const removedHint =
      node.entry.change === "removed"
        ? ` title="${escapeHtml(t("fileChangeRemovedHint"))}"`
        : "";
    const badge = change
      ? `<span class="${changeClass}"${removedHint}>${escapeHtml(change)}</span>`
      : "";
    return `<div class="preview-row" data-sync-key="${escapeHtml(node.entry.syncKey)}" role="button" tabindex="0">
        <span class="preview-path">${escapeHtml(fileName(node.entry.syncKey))}</span>
        ${badge}
      </div>`;
  }
  const children = node.children.map((child) => renderNode(child)).join("");
  return `<div class="preview-folder" data-prefix="${escapeHtml(node.prefix)}">
      <div class="preview-folder-head">
        <button type="button" class="folder-toggle" aria-expanded="true" aria-label="${escapeHtml(t("conflictFolderToggle"))}">▾</button>
        <span class="preview-folder-name" title="${escapeHtml(node.prefix)}">${escapeHtml(node.name)}/</span>
        ${renderFolderSummary(node)}
      </div>
      <div class="preview-folder-children">${children}</div>
    </div>`;
}

/** HTML for the status-preview file list, grouped by sync-key folders. */
export function renderStatusPreviewTree(
  entries: readonly SyncKeyPreviewEntry[]
): string {
  const root = buildPreviewTree(entries);
  const children = root.children.map((child) => renderNode(child)).join("");
  return `<div class="preview-list" id="preview-list">${children}</div>`;
}
