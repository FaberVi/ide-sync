import * as vscode from "vscode";
import { renderSidebarShellHtml, renderSyncPaneHtml } from "./html.js";
import { dispatchSidebarMessage } from "./messages.js";
import { onSyncProgress } from "../sync-progress-events.js";
import { getLogger } from "../diagnostics.js";
import { escapeHtml } from "./sync-tab.js";
import { t } from "./i18n.js";
let sidebarProviderInstance: SidebarProvider | undefined;

export function initializeSidebar(context: vscode.ExtensionContext): SidebarProvider {
  sidebarProviderInstance = new SidebarProvider(context);
  return sidebarProviderInstance;
}

export function refreshSidebar(): void {
  sidebarProviderInstance?.refresh();
}

/** Same as {@link refreshSidebar}, but resolves after the pane is posted. */
export async function refreshSidebarAndWait(): Promise<void> {
  await sidebarProviderInstance?.refreshAndWait();
}

export function isSidebarVisible(): boolean {
  return sidebarProviderInstance?.isVisible() === true;
}

export function revealSidebar(): void {
  sidebarProviderInstance?.reveal();
}

/** Force a full sidebar HTML rebuild (e.g. after UI language change). */
export function rebuildSidebar(): void {
  sidebarProviderInstance?.rebuild();
}

/** Explicit post-Reset settings refresh: reapplies persisted (default)
 * values and clears any banner, including keyed ones. */
export function notifySidebarSettingsResetRefresh(): void {
  void sidebarProviderInstance?.postSettingsResetRefresh();
}

export class SidebarProvider implements vscode.WebviewViewProvider {
  private _view: vscode.WebviewView | undefined;
  private _syncProgressSub: vscode.Disposable | undefined;
  private _messageSub: vscode.Disposable | undefined;
  private _disposeSub: vscode.Disposable | undefined;
  private _visSub: vscode.Disposable | undefined;
  private _htmlInitialized = false;
  private _shellView: vscode.WebviewView | undefined;
  private _shellRetries = 0;
  private _shellFailed = false;
  private _shellFallbackSince: number | undefined;
  private _hydrateGeneration = 0;
  private _bootId = 0;
  private _bootFinishedId = -1;

  constructor(private context: vscode.ExtensionContext) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this._view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    // Re-resolving the same view must not stack duplicate listeners.
    this._messageSub?.dispose();
    this._syncProgressSub?.dispose();
    this._disposeSub?.dispose();
    this._visSub?.dispose();
    this._visSub = webviewView.onDidChangeVisibility(() => {
      if (this._shellFailed && webviewView.visible && this._view === webviewView) {
        this._shellRetries = 0;
        this._shellFallbackSince = undefined;
        void this._renderShell();
      }
    });
    this._messageSub = webviewView.webview.onDidReceiveMessage((message: unknown) => {
      void dispatchSidebarMessage(this.context, webviewView.webview, message);
    });
    this._syncProgressSub = onSyncProgress((event) => {
      if (this._view !== webviewView) {
        return;
      }
      Promise.resolve(
        webviewView.webview.postMessage({ type: "sync:progress", event })
      ).catch(() => undefined);
    });
    this._disposeSub = webviewView.onDidDispose(() => {
      if (this._view !== webviewView) {
        return;
      }
      this._messageSub?.dispose();
      this._messageSub = undefined;
      this._syncProgressSub?.dispose();
      this._syncProgressSub = undefined;
      this._view = undefined;
      this._shellView = undefined;
      this._disposeSub = undefined;
      this._visSub?.dispose();
      this._visSub = undefined;
      this._shellRetries = 0;
      this._shellFailed = false;
      this._shellFallbackSince = undefined;
      this._htmlInitialized = false;
      this._hydrateGeneration += 1;
    });
    if (!this._htmlInitialized || this._shellView !== webviewView) {
      // (Re-)resolve shows the shell again: restore the full retry budget
      // so a shell that failed during a previous showing can recover.
      this._shellRetries = 0;
      this._shellFallbackSince = undefined;
      this._showShell();
      return;
    }
    void this._update();
  }

  refresh(): void {
    void this._update();
  }

  refreshAndWait(): Promise<void> {
    return this._update();
  }

  isVisible(): boolean {
    return this._view?.visible === true;
  }

  async postSettingsResetRefresh(): Promise<void> {
    const view = this._view;
    if (!view) {
      return;
    }
    try {
      const { postSettingsCurrent } = await import("./messages.js");
      await postSettingsCurrent(this.context, view.webview, "refresh", "*reset*");
    } catch {
      // Best-effort: the next tab switch re-reads settings anyway.
    }
  }

  reveal(): void {
    this._view?.show?.(true);
  }

  rebuild(): void {
    this._shellRetries = 0;
    this._shellFallbackSince = undefined;
    this._htmlInitialized = false;
    this._hydrateGeneration += 1;
    if (!this._view) {
      return;
    }
    this._showShell();
  }

  private _showShell(): void {
    void this._renderShell();
  }

  private _shellRenderInFlight: Promise<void> | undefined;

  /** Coalesces concurrent render attempts (refresh storms during failure
   * must not launch parallel GitHub repo listings). */
  private _renderShell(): Promise<void> {
    if (this._shellRenderInFlight) {
      return this._shellRenderInFlight;
    }
    const run = this._renderShellOnce().finally(() => {
      if (this._shellRenderInFlight === run) {
        this._shellRenderInFlight = undefined;
      }
    });
    this._shellRenderInFlight = run;
    return run;
  }

  private async _renderShellOnce(): Promise<void> {
    const view = this._view;
    if (!view) {
      return;
    }
    this._bootId += 1;
    this._hydrateGeneration += 1;
    const bootId = this._bootId;
    try {
    const { getToken } = await import("../auth.js");
    const { listUserRepos } = await import("../github-repo.js");
    const token = await getToken(this.context);
    let repositories: string[] = [];
    let repositoryError: string | undefined;
    if (token) {
      const listed = await listUserRepos(token);
      if (listed.ok) {
        repositories = listed.data;
      } else {
        repositoryError = listed.error.message;
      }
    }
    if (this._view !== view || bootId !== this._bootId) {
      return;
    }
    view.webview.html = renderSidebarShellHtml(this.context, view.webview, bootId, {
      githubConnected: Boolean(token),
      repositories,
      repositoryError,
    });
    this._shellView = view;
    this._shellRetries = 0;
    this._shellFailed = false;
    this._shellFallbackSince = undefined;
    this._htmlInitialized = true;
    void this._hydrateSidebar(bootId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        getLogger().appendLine(
          `[${new Date().toISOString()}] Sidebar shell render failed: ${message}`
        );
      } catch {
        // Logging must never skip the fallback shell or the retry below.
      }
      if (this._view === view && bootId === this._bootId) {
        // Never leave a permanently blank sidebar: show a fallback shell
        // and retry a bounded number of times. With
        // retainContextWhenHidden no re-resolve can be relied on.
        try {
          view.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:12px"><p>${escapeHtml(t("sidebarLoadFailed"))}</p><p>${escapeHtml(message)}</p></body></html>`;
        } catch {
          // Even the fallback failed; the bounded retry below still runs.
        }
        this._shellView = view;
        this._shellFailed = true;
        this._shellFallbackSince ??= Date.now();
        if (this._shellRetries < 2) {
          this._shellRetries += 1;
          setTimeout(() => {
            if (this._view === view && this._bootId === bootId) {
              void this._renderShell();
            }
          }, 500);
        } else {
          // Retries exhausted: arm the 30s time-based recovery so a sidebar
          // that stays visible (no refresh ever arrives) still recovers
          // without hide/show or a window reload.
          setTimeout(() => {
            if (
              this._view === view &&
              this._bootId === bootId &&
              this._shellFailed &&
              view.visible
            ) {
              this._shellRetries = 0;
              this._shellFallbackSince = Date.now();
              void this._renderShell();
            }
          }, 30_000);
        }
      }
    }
  }

  private async _finishBoot(view: vscode.WebviewView, bootId: number): Promise<void> {
    if (this._view !== view || bootId !== this._bootId) {
      return;
    }
    // sidebar:ready signals boot completion ONCE per boot: refreshes
    // (_update) also funnel here, and re-emitting ready on every refresh
    // made the webview re-request settings hydration after each sync.
    // The guard is set only after a SUCCESSFUL post, so a transient
    // failure retries on the next refresh instead of stranding the
    // boot overlay.
    if (this._bootFinishedId === bootId) {
      return;
    }
    try {
      await view.webview.postMessage({ type: "sidebar:ready", bootId });
      this._bootFinishedId = bootId;
    } catch {
      // Webview disposed mid-flight: callers invoke this from catch paths
      // where a rejection would escape as an unhandled rejection.
    }
  }

  private async _hydrateSidebar(bootId: number): Promise<void> {
    this._hydrateGeneration += 1;
    const generation = this._hydrateGeneration;
    const view = this._view;
    if (!view) {
      return;
    }

    try {
      const syncPaneHtml = await renderSyncPaneHtml(this.context, {
        deferHeavyMetrics: true,
      });
      if (generation !== this._hydrateGeneration || this._view !== view) {
        return;
      }
      await view.webview.postMessage({ type: "sync:update", html: syncPaneHtml });

      const fullSyncPaneHtml = await renderSyncPaneHtml(this.context, {
        deferHeavyMetrics: false,
      });
      if (generation !== this._hydrateGeneration || this._view !== view) {
        return;
      }
      await view.webview.postMessage({ type: "sync:update", html: fullSyncPaneHtml });
      await this._finishBoot(view, bootId);
    } catch (err) {
      try {
        getLogger().appendLine(
          `[${new Date().toISOString()}] Sidebar hydration failed: ${err instanceof Error ? err.message : String(err)}`
        );
      } catch {
        // Logging must never skip _finishBoot below.
      }
      if (generation === this._hydrateGeneration) {
        await this._finishBoot(view, bootId);
      }
    }
  }

  private async _update(): Promise<void> {
    if (this._shellFailed && this._view) {
      // Current shell is the scriptless fallback: re-render instead of
      // posting pane fragments that no listener will ever receive. Do not
      // reset _shellRetries on every refresh (several per sync would
      // defeat the bounded retry); it resets on success, rebuild,
      // re-resolve — and here on a 30s time-based recovery so a sidebar
      // that stays visible while the shell keeps failing is not stranded
      // on the scriptless fallback until hide/show.
      const since = this._shellFallbackSince ?? 0;
      if (Date.now() - since > 30_000) {
        this._shellRetries = 0;
        this._shellFallbackSince = Date.now();
      }
      void this._renderShell();
      return;
    }
    this._hydrateGeneration += 1;
    const generation = this._hydrateGeneration;
    const bootId = this._bootId;
    const view = this._view;
    if (!view) {
      return;
    }
    try {
      const syncPaneHtml = await renderSyncPaneHtml(this.context);
      if (generation !== this._hydrateGeneration || this._view !== view) {
        return;
      }
      await view.webview.postMessage({ type: "sync:update", html: syncPaneHtml });
      await this._finishBoot(view, bootId);
    } catch (err) {
      try {
        getLogger().appendLine(
          `[${new Date().toISOString()}] Sidebar refresh failed: ${err instanceof Error ? err.message : String(err)}`
        );
      } catch {
        // Logging must never skip _finishBoot below.
      }
      if (generation === this._hydrateGeneration) {
        await this._finishBoot(view, bootId);
      }
    }
  }
}
