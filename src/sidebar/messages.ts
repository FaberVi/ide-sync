import * as vscode from "vscode";
import { emitSyncActionsIdle } from "../sync-progress-events.js";
import { t } from "./i18n.js";

/**
 * Monotonic epoch bumped on every destination.repo settings:set. The
 * configure revert guard compares it (plus the raw persisted string):
 * committing even the SAME repo string via settings:set during the
 * configure modal must win over the revert.
 */
let destinationRepoSetEpoch = 0;

export type SidebarMessage =
  | {
      command:
        | "syncNow"
        | "push"
        | "pull"
        | "resetToRemote"
        | "resetRemote"
        | "openSyncClone"
        | "configure"
        | "createRepo"
        | "openCursorFolder";
      destination?: {
        repo?: string;
        branch?: string;
        path?: string;
      };
    }
  | { command: "history:details"; timestamp: string }
  | { command: "status:preview"; previewKind?: string }
  | { command: "history:delete"; timestamp: string; page?: number }
  | { command: "history:clearAll" }
  | { command: "history:page"; page: number }
  | { command: "settings:get" }
  | { command: "settings:refresh" }
  | { command: "settings:set"; key: string; value: unknown }
  | { command: "sync:cancel" }
  | { command: "conflicts:reveal" }
  | { command: "bulk:reveal"; label?: string };

const KNOWN_COMMANDS = new Set<string>([
  "syncNow",
  "push",
  "pull",
  "resetToRemote",
  "resetRemote",
  "openSyncClone",
  "openCursorFolder",
  "configure",
  "createRepo",
  "history:details",
  "status:preview",
  "history:delete",
  "history:clearAll",
  "history:page",
  "settings:get",
  "settings:refresh",
  "settings:set",
  "sync:cancel",
  "conflicts:reveal",
  "bulk:reveal",
]);

let settingsSeqCounter = 0;

/**
 * Connected state is best-effort: a SecretStorage failure must never
 * suppress the settings:current post. Unknown is reported as undefined
 * (field omitted), never as a false "disconnected" verdict.
 */
async function resolveConnected(
  context: vscode.ExtensionContext
): Promise<boolean | undefined> {
  try {
    const { getToken } = await import("../auth.js");
    return Boolean(await getToken(context));
  } catch {
    return undefined;
  }
}

/**
 * Settings posts are serialized per webview: values snapshot, seq
 * allocation and the post itself happen atomically inside the queue, so
 * concurrent get/set/refresh dispatches can never post an older snapshot
 * with a higher seq.
 */
const settingsPostChains = new WeakMap<object, Promise<void>>();

function enqueueSettingsPost(
  webview: vscode.Webview,
  fn: () => Promise<void>
): Promise<void> {
  const prev = settingsPostChains.get(webview) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  settingsPostChains.set(
    webview,
    run.then(
      () => undefined,
      () => undefined
    )
  );
  return run;
}

async function postSettingsCurrentNow(
  context: vscode.ExtensionContext,
  webview: vscode.Webview,
  origin: "get" | "set" | "refresh",
  key?: string
): Promise<void> {
  const connected = await resolveConnected(context);
  const { readSettingsValues } = await import("./settings-tab.js");
  // Snapshot + seq + post with no awaits in between: sequence order is
  // snapshot order.
  const seq = ++settingsSeqCounter;
  const values = readSettingsValues();
  await webview.postMessage({
    type: "settings:current",
    values,
    origin,
    connected,
    key,
    seq,
  });
}

export async function postSettingsCurrent(
  context: vscode.ExtensionContext,
  webview: vscode.Webview,
  origin: "get" | "set" | "refresh",
  key?: string
): Promise<void> {
  return enqueueSettingsPost(webview, () =>
    postSettingsCurrentNow(context, webview, origin, key)
  );
}

async function postSettingsErrorNow(
  webview: vscode.Webview,
  message: string,
  key?: string
): Promise<void> {
  const seq = ++settingsSeqCounter;
  await webview.postMessage({ type: "settings:error", message, key, seq });
}

async function postSettingsError(
  webview: vscode.Webview,
  message: string,
  key?: string
): Promise<void> {
  return enqueueSettingsPost(webview, () =>
    postSettingsErrorNow(webview, message, key)
  );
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

  try {
  switch (msg.command) {
    case "syncNow":
    case "push":
    case "pull":
    case "resetToRemote":
    case "resetRemote": {
      try {
        await vscode.commands.executeCommand(`cursorSync.${msg.command}`);
      } catch (err) {
        try {
          const { getLogger } = await import("../diagnostics.js");
          getLogger().appendLine(
            `[${new Date().toISOString()}] Sidebar command ${msg.command} failed: ${err instanceof Error ? err.message : String(err)}`
          );
        } catch {
          // Logging must never escape the dispatch handler.
        }
      } finally {
        emitSyncActionsIdle();
      }
      break;
    }
    case "sync:cancel":
      await vscode.commands.executeCommand("cursorSync.cancelSync");
      break;
    case "conflicts:reveal": {
      const { revealConflictPanelFromSidebar } = await import("../conflict-panel.js");
      await revealConflictPanelFromSidebar(context);
      break;
    }
    case "bulk:reveal": {
      const { revealUnsyncedBulk } = await import("../unsynced-bulk.js");
      const label = typeof msg.label === "string" ? msg.label : undefined;
      await revealUnsyncedBulk(label);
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
      const repo = msg.destination?.repo?.trim();
      let persistedRepo: string | undefined;
      let persistedRawRepo: string | undefined;
      let persistedEpoch = -1;
      let previousRepo: string | undefined;
      if (repo) {
        const { parseOwnerRepo, persistDestinationSettings, readDestinationSettings } =
          await import("../remote/destination.js");
        const parsed = parseOwnerRepo(repo);
        if (!parsed) {
          await postSettingsError(webview, t("invalidDestinationRepo"), "destination.repo");
          // Realign the controls to the persisted values after the error.
          await postSettingsCurrent(context, webview, "refresh", "destination.repo").catch(
            () => undefined
          );
          break;
        }
        previousRepo = readDestinationSettings().repo;
        persistedRepo = `${parsed.owner}/${parsed.repo}`;
        await persistDestinationSettings({ repo: persistedRepo });
        persistedRawRepo = readDestinationSettings().repo;
        persistedEpoch = destinationRepoSetEpoch;
      }
      // Revert guard: the typed repo was persisted only so configure
      // validates against it. Revert ONLY if the persisted value is
      // still exactly what we wrote — a concurrent settings:set during
      // the prompt may have legitimately changed destination.repo, and
      // blindly restoring the pre-connect value would clobber it.
      const revertPersistedRepoIfUnchanged = async (): Promise<void> => {
        if (!persistedRepo || previousRepo === undefined) {
          return;
        }
        const { persistDestinationSettings, readDestinationSettings } =
          await import("../remote/destination.js");
        // Strict equality against the raw string as persisted AND no
        // intervening destination.repo settings:set (epoch): committing
        // even the same repo string during the modal must win.
        if (
          destinationRepoSetEpoch !== persistedEpoch ||
          readDestinationSettings().repo !== persistedRawRepo
        ) {
          return;
        }
        await persistDestinationSettings({ repo: previousRepo }).catch(() => undefined);
      };
      const wasConnected = await resolveConnected(context);
      let outcome: unknown;
      try {
        outcome = await vscode.commands.executeCommand("cursorSync.configureGithub");
      } catch (err) {
        await revertPersistedRepoIfUnchanged();
        // Realign the settings controls to the (possibly reverted)
        // persisted values before the outer catch reports the failure.
        await postSettingsCurrent(context, webview, "refresh", "destination.repo").catch(
          () => undefined
        );
        throw err;
      }
      if (outcome !== "stored-valid" && outcome !== "stored-pending") {
        await revertPersistedRepoIfUnchanged();
      }
      // Rebuild when connected state flipped OR the configure stored a
      // token (repo options are rendered from the account at shell time:
      // a renewed token for a different account needs fresh options).
      // A cancelled prompt leaves the pane untouched except for the
      // refresh post realigning the repo control after a revert.
      const isConnected = await resolveConnected(context);
      if (
        isConnected !== wasConnected ||
        outcome === "stored-valid" ||
        outcome === "stored-pending"
      ) {
        const { rebuildSidebar } = await import("./index.js");
        rebuildSidebar();
      } else {
        await postSettingsCurrent(context, webview, "refresh", "destination.repo");
      }
      break;
    }
    case "createRepo": {
      const { getToken } = await import("../auth.js");
      const { configureGithub, refreshConfiguredContext } = await import("../auth.js");
      let token = await getToken(context);
      if (!token) {
        await configureGithub(context);
        token = await getToken(context);
      }
      if (!token) {
        break;
      }
      const { GitHubRepoClient } = await import("../github-repo.js");
      const { parseOwnerRepo, persistDestinationSettings } = await import("../remote/destination.js");
      const { ensureRepoExistsInteractive } = await import("../remote/ensure-repo.js");
      const login = await new GitHubRepoClient(token, "login", "login").getAuthenticatedLogin();
      const entered = await vscode.window.showInputBox({
        prompt: t("createRepository"),
        ignoreFocusOut: true,
        value: login.ok ? `${login.data}/` : "",
        validateInput: (value) =>
          parseOwnerRepo(value || "") ? undefined : t("invalidDestinationRepo"),
      });
      if (!entered) {
        break;
      }
      const parsed = parseOwnerRepo(entered);
      if (!parsed) {
        break;
      }
      const created = await ensureRepoExistsInteractive(
        new GitHubRepoClient(token, parsed.owner, parsed.repo)
      );
      if (!created.ok) {
        vscode.window.showErrorMessage(created.error.message);
        break;
      }
      await persistDestinationSettings({ repo: `${parsed.owner}/${parsed.repo}` });
      // Same best-effort contract as settings:set: the repo is created
      // and persisted; a context-refresh failure must not skip the
      // rebuild that renders the new repo/connect state.
      await refreshConfiguredContext(context).catch(() => undefined);
      const { rebuildSidebar } = await import("./index.js");
      rebuildSidebar();
      break;
    }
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
      await postSettingsCurrent(context, webview, "get");
      break;
    }
    case "settings:refresh": {
      await postSettingsCurrent(context, webview, "refresh");
      break;
    }
    case "settings:set": {
      if (msg.key === "destination.repo") {
        destinationRepoSetEpoch += 1;
      }
      // Serialized per webview with the settings posts: a set, its
      // confirmation current and its error can never interleave with a
      // concurrent get/refresh snapshot.
      await enqueueSettingsPost(webview, async () => {
        const { updateSettingValue } = await import("./settings-tab.js");
        try {
          await updateSettingValue(msg.key, msg.value);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // Current (origin "set", this key) first, error second: the
          // webview clears the banner only for the key it belongs to, and
          // the error must arrive last to stay visible. The error post is
          // attempted even if the current post fails.
          await postSettingsCurrentNow(context, webview, "set", msg.key).catch(
            () => undefined
          );
          await postSettingsErrorNow(webview, message, msg.key);
          return;
        }
        if (msg.key === "ui.language") {
          const { rebuildSidebar } = await import("./index.js");
          rebuildSidebar();
          return;
        }
        await postSettingsCurrentNow(context, webview, "set", msg.key);
        if (msg.key === "mcp.syncEnabled" || msg.key.startsWith("destination.")) {
          const { refreshSidebar } = await import("./index.js");
          refreshSidebar();
          if (msg.key.startsWith("destination.")) {
            // Best-effort context refresh: the value is already saved and
            // posted; a failure here must not turn the whole set into a
            // reported failure via the outer catch.
            const { refreshConfiguredContext } = await import("../auth.js");
            await refreshConfiguredContext(context).catch(() => undefined);
          }
        }
      });
      break;
    }
    default:
      break;
  }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      const { getLogger } = await import("../diagnostics.js");
      getLogger().appendLine(
        `[${new Date().toISOString()}] Sidebar command ${msg.command} failed: ${message}`
      );
    } catch {
      // Logging must never escape the dispatch handler.
    }
    try {
      await vscode.window.showErrorMessage(`IDE Sync: ${message}`).then(
        () => undefined,
        () => undefined
      );
    } catch {
      // A synchronous toast failure must not skip the sidebar refresh.
    }
    try {
      // Never refresh from a settings-command failure: sync:update would
      // auto-request settings:refresh, which would fail identically into
      // this catch again — an unbounded toast/render loop. The settings
      // pane keeps its last good state until the next user action.
      if (!msg.command.startsWith("settings:")) {
        const { refreshSidebar } = await import("./index.js");
        refreshSidebar();
      }
    } catch {
      // The refresh is best-effort; never escape the dispatch handler.
    }
  }
}
