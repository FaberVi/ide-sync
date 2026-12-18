import { t } from "./sidebar/i18n.js";
import { escapeHtml } from "./sidebar/sync-tab.js";
import type { SyncKeyPreviewEntry } from "./sync-key-picker.js";
import type { SyncHistoryEntry } from "./types.js";

export type PreviewChangeCounts = {
  added: number;
  modified: number;
  removed: number;
  incoming: number;
};

export function countPreviewChanges(
  entries: readonly SyncKeyPreviewEntry[]
): PreviewChangeCounts {
  const counts: PreviewChangeCounts = {
    added: 0,
    modified: 0,
    removed: 0,
    incoming: 0,
  };
  for (const entry of entries) {
    if (entry.change === "added" || entry.change === "created") {
      counts.added += 1;
    } else if (entry.change === "removed" || entry.change === "deleted") {
      counts.removed += 1;
    } else if (entry.change === "incoming") {
      counts.incoming += 1;
    } else if (entry.change === "modified" || entry.change === "updated") {
      counts.modified += 1;
    } else {
      // Unknown/missing change (e.g. files-only history fallback entries)
      // must still be accounted somewhere instead of vanishing.
      counts.incoming += 1;
    }
  }
  return counts;
}

function countChip(label: string, tone: string): string {
  return `<li class="preview-count preview-count-${tone}">${escapeHtml(label)}</li>`;
}

function isHistoryAction(change: SyncKeyPreviewEntry["change"]): boolean {
  return change === "created" || change === "updated" || change === "deleted";
}

export function historyPreviewEntries(entry: SyncHistoryEntry): SyncKeyPreviewEntry[] {
  if (entry.operations && entry.operations.length > 0) {
    return entry.operations.map((operation) => ({
      syncKey: operation.syncKey,
      change: operation.action,
    }));
  }
  // Files-only legacy entries: direction-aware fallback so a push history
  // is not mislabeled as incoming (remote-to-local).
  return (entry.files ?? []).map((syncKey) => ({
    syncKey,
    change: entry.direction === "pull" ? ("incoming" as const) : ("updated" as const),
  }));
}

export function renderPreviewCounts(
  entries: readonly SyncKeyPreviewEntry[]
): string {
  if (entries.some((entry) => isHistoryAction(entry.change))) {
    const created = entries.filter((entry) => entry.change === "created").length;
    const updated = entries.filter((entry) => entry.change === "updated").length;
    const deleted = entries.filter((entry) => entry.change === "deleted").length;
    const chips: string[] = [];
    if (updated > 0) {
      chips.push(countChip(t("historyCountUpdated", { n: updated }), "incoming"));
    }
    if (created > 0) {
      chips.push(countChip(t("historyCountCreated", { n: created }), "added"));
    }
    if (deleted > 0) {
      chips.push(countChip(t("historyCountDeleted", { n: deleted }), "removed"));
    }
    const other = entries.length - created - updated - deleted;
    if (other > 0) {
      chips.push(countChip(t("historyCountFiles", { n: other }), "incoming"));
    }
    if (chips.length === 0) {
      return "";
    }
    return `<ul class="preview-counts" aria-label="${escapeHtml(t("statusPreviewCountsLabel"))}">${chips.join("")}</ul>`;
  }
  const counts = countPreviewChanges(entries);
  const chips: string[] = [];
  const hasLocalKinds = counts.added + counts.modified + counts.removed > 0;
  if (hasLocalKinds) {
    if (counts.modified > 0) {
      chips.push(
        countChip(t("statusPreviewCountModified", { n: counts.modified }), "modified")
      );
    }
    if (counts.added > 0) {
      chips.push(
        countChip(t("statusPreviewCountAdded", { n: counts.added }), "added")
      );
    }
    if (counts.removed > 0) {
      chips.push(
        countChip(t("statusPreviewCountRemoved", { n: counts.removed }), "removed")
      );
    }
  }
  if (counts.incoming > 0) {
    chips.push(
      countChip(t("statusPreviewCountIncoming", { n: counts.incoming }), "incoming")
    );
  }
  if (chips.length === 0) {
    return "";
  }
  return `<ul class="preview-counts" aria-label="${escapeHtml(t("statusPreviewCountsLabel"))}">${chips.join("")}</ul>`;
}
