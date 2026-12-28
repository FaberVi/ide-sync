import type { PushGoalId, SyncHistoryEntry } from "../types.js";
import { formatUnsyncedBulkCount } from "../unsynced-bulk.js";
import { activeHostKind } from "../host-profile.js";
import { productNameForHostKind } from "../product-display.js";
import { formatRelativeTime, t, type MessageKey } from "./i18n.js";

/** Visible sync-history rows per page in the sidebar. */
export const HISTORY_PAGE_SIZE = 5;

export interface SyncTabState {
  status: "synced" | "not-synced" | "syncing" | "error" | "loading" | "behind" | "diverged";
  lastSyncTime: string | undefined;
  lastSyncDirection: "push" | "pull" | undefined;
  fileCount: number;
  /** Human-readable remote destination (owner/repo@branch). */
  remoteLabel: string | undefined;
  remoteUrl: string | undefined;
  /** Active remote kind for the status badge. */
  destinationKind: "repo" | undefined;
  /** Extension package version (e.g. 0.10.0). */
  extensionVersion: string;
  history: SyncHistoryEntry[];
  /** True while sync history is still being loaded (startup shell). */
  historyLoading?: boolean;
  behindCount?: number;
  conflictCount?: number;
  /** Large workspace-copy folders that this sync does not include. */
  unsyncedBulk?: { label: string; fileCount: number; capped: boolean }[];
  /**
   * True until the local sync folder exists and the first sync succeeded.
   * The pane then shows only Start first sync.
   */
  firstSyncOnly?: boolean;
  /**
   * False when no destination repository is configured in settings.
   * The pane then shows a setup warning instead of presenting the
   * last persisted state as current truth. Undefined (older states,
   * shells) renders no warning.
   */
  destinationConfigured?: boolean;
  /** False when no GitHub token is stored in SecretStorage. */
  tokenConfigured?: boolean;
  /**
   * Set when the latest remote probe failed (network, auth, invalid
   * token): shown values are then the last known snapshot, not
   * current remote truth.
   */
  probeError?: string;
}

export function relativeTime(isoString: string): string {
  return formatRelativeTime(isoString);
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderLinkedStatusWarning(
  template: string,
  links: Record<string, { label: string; kind: string }>
): string {
  const re = /\{(\w+)\}/g;
  let result = "";
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(template)) !== null) {
    result += escapeHtml(template.slice(last, match.index));
    const token = match[1] ?? "";
    const link = links[token];
    if (link) {
      result += `<a href="#" class="status-warning-link" data-command="status:preview" data-preview-kind="${escapeHtml(link.kind)}">${escapeHtml(link.label)}</a>`;
    } else {
      result += escapeHtml(match[0]);
    }
    last = match.index + match[0].length;
  }
  result += escapeHtml(template.slice(last));
  return result;
}

export function statusWarningMarkup(
  status: SyncTabState["status"],
  options?: { firstSyncOnly?: boolean }
): string {
  // In the first-sync-only pane the only action is Start first sync, so
  // the banner must describe that run's Reset-vs-differences choice
  // instead of pointing at Sync Now / Pull buttons that are not shown.
  const firstSyncOnly = options?.firstSyncOnly === true;
  if (status === "behind") {
    return renderLinkedStatusWarning(
      t(firstSyncOnly ? "firstSyncRemoteAheadBanner" : "remoteAheadBanner"),
      {
        updates: { label: t("remoteAheadUpdatesLink"), kind: "incoming" },
        localOnly: { label: t("remoteAheadLocalOnlyLink"), kind: "localOnly" },
      }
    );
  }
  if (status === "diverged") {
    return renderLinkedStatusWarning(
      t(firstSyncOnly ? "firstSyncRemoteDivergedBanner" : "remoteDivergedBanner"),
      {
        link: { label: t("remoteDivergedLink"), kind: "diverged" },
      }
    );
  }
  if (status === "not-synced") {
    return renderLinkedStatusWarning(t("localUnsyncedWarning"), {
      link: { label: t("localUnsyncedLink"), kind: "local" },
    });
  }
  return "";
}

const HISTORY_DELETE_ICON = `<svg class="history-delete-icon" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M5.5 2h5v1.25h3.5V5H2V3.25h3.5V2zm1.25 0v1.25h2.5V2h-2.5zM4.15 6h7.7l-.5 7.15A1.2 1.2 0 0 1 10.16 14.4H5.84a1.2 1.2 0 0 1-1.19-1.25L4.15 6zm2.35 1.5v4h1.15v-4H6.5zm3 0v4h1.15v-4H9.5z"/></svg>`;

export function historyPageCount(
  totalEntries: number,
  pageSize: number = HISTORY_PAGE_SIZE
): number {
  return Math.max(1, Math.ceil(Math.max(0, totalEntries) / pageSize));
}

export function clampHistoryPage(
  page: number,
  totalEntries: number,
  pageSize: number = HISTORY_PAGE_SIZE
): number {
  const totalPages = historyPageCount(totalEntries, pageSize);
  if (!Number.isFinite(page) || page < 0) {
    return 0;
  }
  if (page >= totalPages) {
    return totalPages - 1;
  }
  return page;
}

export function sliceHistoryPage(
  history: SyncHistoryEntry[],
  page: number,
  pageSize: number = HISTORY_PAGE_SIZE
): SyncHistoryEntry[] {
  const safePage = clampHistoryPage(page, history.length, pageSize);
  const start = safePage * pageSize;
  return history.slice(start, start + pageSize);
}

export function formatHistoryError(error?: string): string {
  if (!error) {
    return t("syncFailed");
  }
  const normalized = error.trim().toLowerCase();
  if (normalized === "cancelled" || normalized === "canceled") {
    return t("historyErrorCancelled");
  }
  if (normalized === "pull required") {
    return t("historyErrorPullRequired");
  }
  return error;
}

export function formatHistoryFileDetail(entry: {
  fileCount: number;
  totalFileCount?: number;
  success: boolean;
  error?: string;
  host?: SyncHistoryEntry["host"];
}): string {
  if (!entry.success) {
    return escapeHtml(formatHistoryError(entry.error));
  }
  if (entry.host) {
    return escapeHtml(t("historyFiles", { n: entry.fileCount }));
  }
  if (
    typeof entry.totalFileCount === "number" &&
    entry.totalFileCount > 0
  ) {
    return escapeHtml(
      t("historyFilesRatio", {
        changed: entry.fileCount,
        total: entry.totalFileCount,
      })
    );
  }
  return escapeHtml(t("historyFiles", { n: entry.fileCount }));
}

const GOAL_MESSAGE: Record<PushGoalId, MessageKey> = {
  settings: "goalSettings",
  keybindings: "goalKeybindings",
  snippets: "goalSnippets",
  extensions: "goalExtensions",
  vsix: "goalVsix",
  hooks: "goalHooks",
  skills: "goalSkills",
  agents: "goalAgents",
  rules: "goalRules",
  mcp: "goalMcp",
  agentsMd: "goalAgentsMd",
  geminiMd: "goalGeminiMd",
  dotAgents: "goalDotAgents",
  config: "goalConfig",
};

/** Local `YYYY-MM-DD HH:mm` for a history row. */
export function formatHistoryDateTime(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return isoString;
  }
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function historyHostLabel(entry: SyncHistoryEntry): string | undefined {
  const stored = entry.hostLabel?.trim();
  if (stored) {
    return stored;
  }
  if (entry.host) {
    return productNameForHostKind(entry.host === "grokbuild" ? "cursor" : entry.host);
  }
  return undefined;
}

function renderHistoryGoals(goals: readonly PushGoalId[] | undefined): string {
  if (!goals || goals.length === 0) {
    return "";
  }
  const chips = goals
    .filter((goal): goal is PushGoalId => goal in GOAL_MESSAGE)
    .map(
      (goal) =>
        `<span class="history-goal">${escapeHtml(t(GOAL_MESSAGE[goal]))}</span>`
    );
  if (chips.length === 0) {
    return "";
  }
  return `<span class="history-goals">${chips.join("")}</span>`;
}

export function renderHistoryEntry(entry: SyncHistoryEntry): string {
  const icon = entry.direction === "push" ? "arrow-up" : "arrow-down";
  const dirLabel = entry.direction === "push" ? t("push") : t("pull");
  const triggerBadge = entry.trigger === "scheduled" ? `<span class="badge badge-auto">${escapeHtml(t("auto"))}</span>` : "";
  const statusClass = entry.success ? "success" : "failure";
  const statusDot = `<span class="status-dot ${statusClass}"></span>`;
  const time = relativeTime(entry.timestamp);
  const when = formatHistoryDateTime(entry.timestamp);
  const detail = formatHistoryFileDetail(entry);
  const hasFiles = Array.isArray(entry.files) && entry.files.length > 0;
  const title = hasFiles ? t("historyShowFiles") : t("historyNoFiles");
  const hostLabel = historyHostLabel(entry);
  const goalsHtml = renderHistoryGoals(entry.goals);
  const meta =
    hostLabel || goalsHtml
      ? `<div class="history-entry-meta">${
          hostLabel
            ? `<span class="history-host">${escapeHtml(hostLabel)}</span>`
            : ""
        }${goalsHtml}</div>`
      : "";

  return `<div class="history-entry" role="button" tabindex="0" data-command="history:details" data-timestamp="${escapeHtml(entry.timestamp)}" title="${escapeHtml(title)}">
    <div class="history-entry-main">
    <div class="history-entry-left">
      ${statusDot}
      <span class="codicon codicon-${icon}"></span>
      <span class="history-dir">${dirLabel}</span>
      ${triggerBadge}
    </div>
    <div class="history-entry-right">
      <span class="history-detail">${detail}</span>
      <span class="history-time" title="${escapeHtml(time)}">${escapeHtml(when)}</span>
      <button type="button" class="history-delete-btn" data-command="history:delete" data-timestamp="${escapeHtml(entry.timestamp)}" title="${escapeHtml(t("historyDeleteHint"))}" aria-label="${escapeHtml(t("historyDeleteHint"))}">
        ${HISTORY_DELETE_ICON}
      </button>
      <span class="codicon codicon-chevron-right history-chevron" aria-hidden="true"></span>
    </div>
    </div>
    ${meta}
  </div>`;
}

export function renderHistoryPager(
  totalEntries: number,
  page: number,
  pageSize: number = HISTORY_PAGE_SIZE
): string {
  if (totalEntries <= pageSize) {
    return "";
  }
  const totalPages = historyPageCount(totalEntries, pageSize);
  const safePage = clampHistoryPage(page, totalEntries, pageSize);
  return `<div class="history-pager" data-history-page="${safePage}" data-history-total="${totalEntries}" data-history-page-size="${pageSize}">
    <div class="pager-row">
      <button type="button" class="pager-btn" data-command="history:prev" title="${escapeHtml(t("prevHint"))}"${
        safePage <= 0 ? " disabled" : ""
      }>${escapeHtml(t("prev"))}</button>
      <span class="pager-label">${safePage + 1} / ${totalPages}</span>
      <button type="button" class="pager-btn" data-command="history:next" title="${escapeHtml(t("nextHint"))}"${
        safePage >= totalPages - 1 ? " disabled" : ""
      }>${escapeHtml(t("next"))}</button>
    </div>
  </div>`;
}

export function renderHistorySection(
  history: SyncHistoryEntry[],
  page: number = 0,
  options: { loading?: boolean } = {}
): string {
  if (options.loading) {
    return `<div class="history-list" data-history-page="0" data-history-page-size="${HISTORY_PAGE_SIZE}">
      <div class="empty-state">${escapeHtml(t("loading"))}</div>
    </div>`;
  }
  if (history.length === 0) {
    return `<div class="history-list" data-history-page="0" data-history-page-size="${HISTORY_PAGE_SIZE}">
      <div class="empty-state">${escapeHtml(t("noHistory"))}</div>
    </div>`;
  }

  const safePage = clampHistoryPage(page, history.length);
  const pageEntries = sliceHistoryPage(history, safePage);

  return `<div class="history-list" data-history-page="${safePage}" data-history-page-size="${HISTORY_PAGE_SIZE}">
      ${pageEntries.map(renderHistoryEntry).join("")}
    </div>
    ${renderHistoryPager(history.length, safePage)}`;
}

function renderSyncActionButtons(
  state: SyncTabState,
  isLoading: boolean,
  product: string
): string {
  if (isLoading) {
    return "";
  }
  if (state.firstSyncOnly === true) {
    return `<button class="sync-now-btn" data-command="syncNow" title="${escapeHtml(t("firstSyncHint"))}">
    <span class="codicon codicon-sync" aria-hidden="true"></span>
    <span class="sync-now-label">${escapeHtml(t("firstSync"))}</span>
  </button>`;
  }
  return `<button class="sync-now-btn" data-command="syncNow" title="${escapeHtml(t("syncNowHint"))}">
    <span class="codicon codicon-sync" aria-hidden="true"></span>
    <span class="sync-now-label">${escapeHtml(t("syncNow"))}</span>
  </button>

  <div class="section">
    <div class="section-header">${escapeHtml(t("actions"))}</div>
    <div class="action-grid">
      <button class="action-btn" data-command="push" title="${escapeHtml(t("pushHint", { product }))}"><span class="codicon codicon-cloud-upload"></span> ${escapeHtml(t("push"))}</button>
      <button class="action-btn" data-command="pull" title="${escapeHtml(t("pullHint", { product }))}"><span class="codicon codicon-cloud-download"></span> ${escapeHtml(t("pull"))}</button>
      <button class="action-btn action-btn-span" data-command="resetToRemote" title="${escapeHtml(t("resetToRemoteHint", { product }))}"><span class="codicon codicon-discard"></span> ${escapeHtml(t("resetToRemote"))}</button>
      <button class="action-btn action-btn-span action-btn-danger" data-command="resetRemote" title="${escapeHtml(t("resetRemoteHint", { product }))}"><span class="codicon codicon-trash"></span> ${escapeHtml(t("resetRemote"))}</button>
    </div>
  </div>

  <div class="section">
    <div class="section-header">${escapeHtml(t("folders"))}</div>
    <div class="shortcut-row">
      <button class="shortcut-btn" data-command="openSyncClone" title="${escapeHtml(t("openSyncCloneHint"))}"><span class="codicon codicon-repo"></span> ${escapeHtml(t("openSyncClone"))}</button>
      <button class="shortcut-btn" data-command="openCursorFolder" title="${escapeHtml(t("openCursorFolderHint", { product }))}"><span class="codicon codicon-folder-opened"></span> ${escapeHtml(t("openCursorFolder", { product }))}</button>
    </div>
  </div>`;
}

export function renderSyncPane(state: SyncTabState, historyPage: number = 0): string {
  const isLoading = state.status === "loading";
  const statusIconMap = {
    synced: "check",
    "not-synced": "warning",
    syncing: "sync~spin",
    loading: "sync~spin",
    error: "error",
    behind: "cloud-download",
    diverged: "warning",
  };
  const statusLabelMap = {
    synced: t("synced"),
    "not-synced": t("notSynced"),
    syncing: t("syncing"),
    loading: t("loading"),
    error: t("syncError"),
    behind: t("behind"),
    diverged: t("diverged"),
  };

  const statusIcon = statusIconMap[state.status];
  const statusLabel = statusLabelMap[state.status];
  const lastSyncText = state.lastSyncTime ? relativeTime(state.lastSyncTime) : t("never");
  const directionIcon = state.lastSyncDirection === "push" ? "arrow-up" : state.lastSyncDirection === "pull" ? "arrow-down" : "";
  const directionLabel =
    state.lastSyncDirection === "push"
      ? t("push")
      : state.lastSyncDirection === "pull"
        ? t("pull")
        : "";
  const cursorLogoSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 746.78 746.78">
    <rect fill="transparent" width="746.78" height="746.78"/>
    <g>
      <path class="st0" d="M373.39,373.39l239.25,138.13c-1.47,2.55-3.6,4.72-6.24,6.24l-223.63,129.11c-5.81,3.35-12.97,3.35-18.78,0l-223.63-129.11c-2.64-1.52-4.77-3.7-6.24-6.24l239.25-138.13h.02Z"/>
      <path class="st1" d="M373.39,97.39v276l-239.25,138.13c-1.47-2.55-2.29-5.49-2.29-8.53V243.79c0-6.1,3.25-11.72,8.53-14.77l223.62-129.11c2.91-1.68,6.15-2.52,9.39-2.52h.01s-.01,0-.01,0Z"/>
      <path class="st3" d="M612.64,235.26c-1.47-2.55-3.6-4.72-6.24-6.24l-223.63-129.11c-2.9-1.68-6.14-2.52-9.38-2.52v276l239.25,138.13c1.47-2.55,2.29-5.49,2.29-8.53V243.79c0-3.05-.81-5.97-2.29-8.53h-.01.01Z"/>
      <path class="st4" d="M595.9,244.93c1.36,2.34,1.54,5.34,0,8.01l-217.18,376.15c-1.46,2.55-5.34,1.5-5.34-1.43v-247.87c0-1.98-.53-3.88-1.49-5.55l224-129.33h.01v.02Z"/>
      <path class="st2" d="M595.9,244.93l-224,129.33c-.95-1.66-2.34-3.06-4.06-4.06l-214.65-123.93c-2.55-1.46-1.5-5.34,1.43-5.34h434.34c3.08,0,5.59,1.67,6.93,4.01h.01Z"/>
    </g>
  </svg>`;

  const historyHtml = renderHistorySection(state.history, historyPage, {
    loading: state.historyLoading === true,
  });

  const remoteAhead =
    state.status === "behind" || state.status === "diverged" ? state.status : "";
  const conflictCount = state.conflictCount ?? 0;
  const badgeText =
    conflictCount > 0
      ? String(conflictCount)
      : remoteAhead
        ? state.behindCount && state.behindCount > 0
          ? String(state.behindCount)
          : t("syncTabBadge")
        : "";
  const warningMarkup = statusWarningMarkup(state.status, {
    firstSyncOnly: state.firstSyncOnly === true,
  });
  const warningHtml = warningMarkup
    ? `<p class="status-warning" role="status">${warningMarkup}</p>`
    : "";
  const setupWarning =
    !isLoading && state.destinationConfigured === false
      ? {
          title: t("syncNotConfiguredTitle"),
          detail: t("syncNotConfiguredDetail"),
        }
      : !isLoading && state.tokenConfigured === false
        ? {
            title: t("syncTokenMissingTitle"),
            detail: t("syncTokenMissingDetail"),
          }
        : !isLoading && state.probeError
          ? {
              title: t("syncProbeFailedTitle"),
              detail: t("syncProbeFailedDetail"),
            }
          : undefined;
  const setupWarningHtml = setupWarning
    ? `<div class="setup-warning" role="alert">
    <div class="setup-warning-title"><span class="codicon codicon-warning"></span> ${escapeHtml(setupWarning.title)}</div>
    <p class="setup-warning-detail">${escapeHtml(setupWarning.detail)}</p>
    <button type="button" class="tab-btn setup-warning-btn" data-tab="settings-pane">${escapeHtml(t("setupOpenSettings"))}</button>
  </div>`
    : "";
  const bulk = state.unsyncedBulk ?? [];
  const bulkHtml =
    bulk.length > 0
      ? `<details class="unsynced-bulk">
    <summary class="unsynced-bulk-summary">
      <span class="codicon codicon-chevron-right unsynced-bulk-chevron" aria-hidden="true"></span>
      <span class="unsynced-bulk-title">${escapeHtml(t("unsyncedBulkTitle"))}</span>
      <span class="unsynced-bulk-total">${bulk.length}</span>
    </summary>
    <p class="unsynced-bulk-hint">${escapeHtml(t("unsyncedBulkHint"))}</p>
    <ul class="unsynced-bulk-list">
      ${bulk
        .map(
          (dir) => `<li>
        <button type="button" class="unsynced-bulk-row" data-command="bulk:reveal" data-bulk-label="${escapeHtml(dir.label)}">
          <span class="unsynced-bulk-name">${escapeHtml(dir.label)}</span>
          <span class="unsynced-bulk-count">${escapeHtml(formatUnsyncedBulkCount(dir.fileCount, dir.capped))}</span>
        </button>
      </li>`
        )
        .join("")}
    </ul>
  </details>`
      : "";
  const conflictRow =
    conflictCount > 0
      ? `<button type="button" class="conflicts-reopen" data-command="conflicts:reveal">${escapeHtml(
          t("conflictsPendingReopen", { n: conflictCount })
        )}</button>`
      : "";
  const product = productNameForHostKind(activeHostKind());

  return `<div id="sync-pane" class="tab-pane" data-remote-ahead="${escapeHtml(remoteAhead)}" data-conflict-count="${conflictCount}" data-sync-badge="${escapeHtml(badgeText)}">
  ${setupWarningHtml}
  ${conflictRow}
  ${bulkHtml}
  <div class="status-card ${state.status}">
    <div class="status-icon-wrapper">
      ${state.status === "synced" ? cursorLogoSvg : `<span class="codicon codicon-${statusIcon}"></span>`}
    </div>
    <div class="status-info">
      <div class="status-header">
        <span class="status-label">${escapeHtml(statusLabel)}</span>
        <span class="status-version" title="${escapeHtml(t("extensionVersionTitle"))}">v${escapeHtml(state.extensionVersion)}</span>
      </div>
      <div class="status-meta">
        ${
          isLoading
            ? `<span class="status-loading">${escapeHtml(t("loading"))}</span>`
            : `<span>${escapeHtml(lastSyncText)}</span>
        ${directionLabel ? `<span class="codicon codicon-${directionIcon}"></span><span>${escapeHtml(directionLabel)}</span>` : ""}`
        }
      </div>
      ${!isLoading && state.fileCount > 0 ? `<div class="file-count">${state.fileCount} ${state.fileCount !== 1 ? t("filesTracked") : t("fileTracked")}</div>` : ""}
      ${
        !isLoading && (state.remoteLabel || state.destinationKind)
          ? `<div class="remote-row">
        ${
          state.remoteLabel
            ? `<div class="file-count remote-dest">${
                state.remoteUrl
                  ? `<a href="${escapeHtml(state.remoteUrl)}">${escapeHtml(state.remoteLabel)}</a>`
                  : escapeHtml(state.remoteLabel)
              }</div>`
            : `<div class="file-count remote-dest">${escapeHtml(t("notLinked"))}</div>`
        }
        ${
          state.destinationKind
            ? `<span class="dest-badge dest-badge-repo">${escapeHtml(t("destBadgeRepo"))}</span>`
            : ""
        }
      </div>`
          : ""
      }
      ${warningHtml}
    </div>
  </div>

  ${renderSyncActionButtons(state, isLoading, product)}

  <div class="section">
    <div class="section-header history-section-header">
      <span>${escapeHtml(t("history"))}</span>
      ${
        state.history.length > 0
          ? `<button type="button" class="clear-btn" data-command="history:clearAll" title="${escapeHtml(t("historyClearHint"))}">${escapeHtml(t("clear"))}</button>`
          : ""
      }
    </div>
    <div id="history-section-body">
    ${historyHtml}
    </div>
    <div id="sync-active-section" class="sync-active-section" style="display:none" aria-live="polite">
      <div id="sync-active"></div>
    </div>
  </div>
</div>`;
}
