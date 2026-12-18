import * as vscode from "vscode";
import { t } from "./sidebar/i18n.js";
import { applyResolutionToFolder } from "./conflict-tree.js";
import { allConflictsResolved } from "./sync-conflicts.js";
import {
  getSyncAbortSignal,
  requestSyncCancel,
} from "./sync-abort.js";
import {
  beginSyncChoiceUi,
  endSyncChoiceUi,
} from "./sync-progress-events.js";
import {
  loadConflictPreview,
  type ConflictPreview,
} from "./conflict-preview.js";
import { renderConflictPanelHtml } from "./conflict-panel-html.js";
import type {
  ConflictEntry,
  ConflictResolution,
  ResolvedConflict,
} from "./types.js";

export {
  CONFLICT_PREVIEW_MAX_BYTES,
  loadConflictPreview,
  type ConflictPreview,
} from "./conflict-preview.js";
export { renderConflictPanelHtml } from "./conflict-panel-html.js";
export { unifiedDiff } from "./unified-diff.js";

type PanelSession = {
  panel: vscode.WebviewPanel;
  extensionContext: vscode.ExtensionContext;
  conflicts: ConflictEntry[];
  clonePath: string;
  basePath: string;
  resolutions: Record<string, ConflictResolution | undefined>;
  selectedKey: string | undefined;
  render: () => Promise<void>;
  finish: (result: ResolvedConflict[] | undefined) => void;
  settled: boolean;
  /** Every caller waiting on this session (re-entry adds another). */
  waiters: Array<(result: ResolvedConflict[] | undefined) => void>;
  /** Monotonic render generation: stale previews never overwrite newer HTML. */
  renderSeq: number;
};

let session: PanelSession | undefined;

function refreshConflictSidebar(): void {
  void import("./sidebar/index.js").then(({ refreshSidebar }) => refreshSidebar());
}

function attachConflictPanelHandlers(active: PanelSession, panel: vscode.WebviewPanel): void {
  const context = active.extensionContext;

  active.render = async () => {
    const seq = ++active.renderSeq;
    // Capture the render inputs up front: a re-entry replacing the
    // session state mid-load must not mix new keys with an old preview.
    const conflicts = active.conflicts;
    const resolutions = active.resolutions;
    const selectedKey = active.selectedKey;
    const selected = conflicts.find(
      (row) => row.relativeSyncKey === selectedKey
    );
    const preview: ConflictPreview | undefined = selected
      ? await loadConflictPreview(selected, active.clonePath, active.basePath)
      : undefined;
    if (seq !== active.renderSeq || active.settled) {
      return;
    }
    const cssUri = panel.webview
      .asWebviewUri(
        vscode.Uri.joinPath(context.extensionUri, "resources", "conflicts", "webview.css")
      )
      .toString();
    const jsUri = panel.webview
      .asWebviewUri(
        vscode.Uri.joinPath(context.extensionUri, "resources", "conflicts", "webview.js")
      )
      .toString();
    const csp = [
      `default-src 'none'`,
      `style-src ${panel.webview.cspSource}`,
      `script-src ${panel.webview.cspSource}`,
    ].join("; ");
    panel.webview.html = renderConflictPanelHtml({
      conflicts,
      resolutions,
      selectedKey,
      preview,
      cssUri,
      jsUri,
      csp,
    });
  };

  panel.webview.onDidReceiveMessage((raw: unknown) => {
    if (active.settled || panel !== active.panel) {
      return;
    }
    if (!raw || typeof raw !== "object") {
      return;
    }
    const msg = raw as {
      type?: string;
      key?: string;
      prefix?: string;
      side?: string;
    };
    const sideResolution =
      msg.side === "remote"
        ? ("keepRemote" as const)
        : msg.side === "local"
          ? ("keepLocal" as const)
          : undefined;
    if (msg.type === "select" && typeof msg.key === "string") {
      if (!active.conflicts.some((row) => row.relativeSyncKey === msg.key)) {
        return;
      }
      active.selectedKey = msg.key;
      void active.render();
      return;
    }
    if (msg.type === "choose" && typeof msg.key === "string") {
      if (
        !sideResolution ||
        !active.conflicts.some((row) => row.relativeSyncKey === msg.key)
      ) {
        return;
      }
      active.resolutions[msg.key] = sideResolution;
      active.selectedKey = msg.key;
      void active.render();
      return;
    }
    if (msg.type === "chooseFolder" && typeof msg.prefix === "string") {
      if (
        !sideResolution ||
        !active.conflicts.some(
          (row) =>
            row.relativeSyncKey === msg.prefix ||
            row.relativeSyncKey.startsWith(`${msg.prefix}/`)
        )
      ) {
        return;
      }
      applyResolutionToFolder(
        active.conflicts,
        active.resolutions,
        msg.prefix,
        sideResolution
      );
      void active.render();
      return;
    }
    if (msg.type === "keepAll") {
      if (!sideResolution) {
        return;
      }
      const resolution: ConflictResolution = sideResolution;
      for (const row of active.conflicts) {
        active.resolutions[row.relativeSyncKey] = resolution;
      }
      void active.render();
      return;
    }
    if (msg.type === "apply") {
      if (!allConflictsResolved(active.conflicts, active.resolutions)) {
        return;
      }
      active.finish(
        active.conflicts.map((row) => ({
          relativeSyncKey: row.relativeSyncKey,
          resolution: active.resolutions[row.relativeSyncKey] ?? "skip",
        }))
      );
      return;
    }
    if (msg.type === "cancel") {
      requestSyncCancel();
      active.finish(undefined);
    }
  });

  panel.onDidDispose(() => {
    if (active.settled || panel !== active.panel) {
      // Stale panel from a reattach (or already finished): disposing it
      // must not cancel the live sync.
      return;
    }
    requestSyncCancel();
    active.finish(undefined);
  });
}

function reattachConflictPanelWebview(): void {
  if (!session) {
    return;
  }
  const active = session;
  const stalePanel = active.panel;
  const panel = vscode.window.createWebviewPanel(
    "cursorSync.conflicts",
    t("conflictPanelTitle"),
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [
        vscode.Uri.joinPath(
          active.extensionContext.extensionUri,
          "resources",
          "conflicts"
        ),
      ],
    }
  );
  // Swap identity BEFORE disposing the stale panel: its dispose handler
  // compares panel identity and ignores itself. Toggling `settled`
  // around the dispose instead could swallow a real finish() landing in
  // the window and hang the waiting sync forever.
  active.panel = panel;
  attachConflictPanelHandlers(active, panel);
  try {
    stalePanel.dispose();
  } catch {
    // Panel may already be gone.
  }
  void active.render();
}

function revealConflictPanelSafe(): void {
  if (!session) {
    return;
  }
  try {
    session.panel.reveal(vscode.ViewColumn.Active, false);
  } catch {
    reattachConflictPanelWebview();
    try {
      session?.panel.reveal(vscode.ViewColumn.Active, false);
    } catch {
      // Panel is unrecoverable this round; the session stays pending and
      // the next reveal retries.
    }
  }
}

export function getPendingConflictCount(): number {
  return session?.conflicts.length ?? 0;
}

export function revealConflictPanel(): void {
  revealConflictPanelSafe();
}

export async function revealConflictPanelFromSidebar(
  context: vscode.ExtensionContext
): Promise<void> {
  if (!session) {
    refreshConflictSidebar();
    await vscode.window.showInformationMessage(t("conflictsReopenNone"));
    return;
  }
  if (!session.extensionContext) {
    session.extensionContext = context;
  }
  revealConflictPanelSafe();
}

export function __resetConflictPanelForTests(): void {
  if (session) {
    const waiters = session.waiters;
    session.waiters = [];
    for (const waiter of waiters) {
      waiter(undefined);
    }
    try {
      session.panel.dispose();
    } catch {
      // Test teardown: panel may already be gone.
    }
  }
  session = undefined;
}

export async function openConflictPanel(options: {
  context: vscode.ExtensionContext;
  conflicts: ConflictEntry[];
  clonePath: string;
  basePath: string;
}): Promise<ResolvedConflict[] | undefined> {
  if (options.conflicts.length === 0) {
    return [];
  }
  if (session) {
    // Supersede prior waiters BEFORE mutating state: their callers are
    // waiting on a DIFFERENT conflict set, so resolving them later with
    // this set's resolutions would corrupt their plans. Undefined reads
    // as cancelled/aborted to those callers (fail-closed rollback).
    // Register the new waiter before mutating too, so a finish() landing
    // in between can never orphan the new caller.
    const active = session;
    const superseded = active.waiters;
    active.waiters = [];
    for (const waiter of superseded) {
      waiter(undefined);
    }
    const pending = new Promise<ResolvedConflict[] | undefined>((resolve) => {
      active.waiters.push(resolve);
    });
    active.conflicts = options.conflicts;
    active.clonePath = options.clonePath;
    active.basePath = options.basePath;
    active.resolutions = {};
    active.selectedKey = options.conflicts[0]?.relativeSyncKey;
    refreshConflictSidebar();
    revealConflictPanelSafe();
    void active.render();
    return pending;
  }

  const panel = vscode.window.createWebviewPanel(
    "cursorSync.conflicts",
    t("conflictPanelTitle"),
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [
        vscode.Uri.joinPath(options.context.extensionUri, "resources", "conflicts"),
      ],
    }
  );

  return new Promise((resolve) => {
    beginSyncChoiceUi(t("syncConfirmWaitingConflicts"));
    const signal = getSyncAbortSignal();
    let onAbort = (): void => undefined;

    const current: PanelSession = {
      panel,
      extensionContext: options.context,
      conflicts: options.conflicts,
      clonePath: options.clonePath,
      basePath: options.basePath,
      resolutions: {},
      selectedKey: options.conflicts[0]?.relativeSyncKey,
      settled: false,
      waiters: [resolve],
      renderSeq: 0,
      render: async () => undefined,
      finish: (result) => {
        if (current.settled) {
          return;
        }
        current.settled = true;
        signal?.removeEventListener("abort", onAbort);
        session = undefined;
        refreshConflictSidebar();
        endSyncChoiceUi();
        const waiters = current.waiters;
        current.waiters = [];
        for (const waiter of waiters) {
          waiter(result);
        }
        // Dispose the CURRENT panel: after a reattach the creation panel
        // is already gone and disposing it would be a no-op that leaves
        // the live panel open.
        try {
          current.panel.dispose();
        } catch {
          // Panel may already be gone.
        }
      },
    };
    session = current;
    refreshConflictSidebar();
    onAbort = () => current.finish(undefined);
    signal?.addEventListener("abort", onAbort);

    attachConflictPanelHandlers(current, panel);

    void current.render();
    if (signal?.aborted) {
      current.finish(undefined);
    }
  });
}
