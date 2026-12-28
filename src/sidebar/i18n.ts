import * as vscode from "vscode";
import { EN } from "./i18n-en.js";
import { IT } from "./i18n-it.js";
import { getSyncConfiguration } from "../ide-config.js";
import { activeHostKind } from "../host-profile.js";
import { productNameForHostKind } from "../product-display.js";

export type UiLanguage = "en" | "it";

export type MessageKey =
  | "tabSync"
  | "tabSettings"
  | "synced"
  | "notSynced"
  | "syncing"
  | "syncError"
  | "never"
  | "push"
  | "pull"
  | "resetToRemote"
  | "resetToRemoteHint"
  | "syncInProgress"
  | "resetRemote"
  | "resetRemoteHint"
  | "resetRemoteConfirmPrompt"
  | "resetRemoteTypeMismatch"
  | "resetRemoteConfirmDetail"
  | "resetRemoteShadowNote"
  | "resetRemoteDefaultBranchRefused"
  | "resetRemoteIncomplete"
  | "resetRemoteNotConfigured"
  | "resetRemoteApiFailed"
  | "resetRemoteDeleteFailed"
  | "resetRemoteRecreateFailed"
  | "resetRemotePushFailed"
  | "resetRemoteDone"
  | "resetRemoteFailed"
  | "openSyncClone"
  | "openSyncCloneHint"
  | "syncNowHint"
  | "pushHint"
  | "pullHint"
  | "openCursorFolder"
  | "openCursorFolderHint"
  | "openCursorFolderPick"
  | "openCursorFolderDotCursor"
  | "openCursorFolderUser"
  | "stopSyncHint"
  | "tabSyncHint"
  | "tabSettingsHint"
  | "clearHint"
  | "prevHint"
  | "nextHint"
  | "filesTracked"
  | "fileTracked"
  | "notLinked"
  | "syncNow"
  | "firstSync"
  | "firstSyncHint"
  | "firstSyncChoiceMessage"
  | "firstSyncChoiceDifferences"
  | "actions"
  | "folders"
  | "history"
  | "noHistory"
  | "prev"
  | "next"
  | "historyShowFiles"
  | "historyNoFiles"
  | "historyFiles"
  | "historyFilesRatio"
  | "historyFilesCount"
  | "historyFilesCountRatio"
  | "historyFilesPlaceholder"
  | "historyFileNotFound"
  | "auto"
  | "autoSync"
  | "enablePeriodicAutoSync"
  | "interval"
  | "seconds"
  | "minutes"
  | "minIntervalHint"
  | "destination"
  | "githubRepository"
  | "repositoryOwnerName"
  | "branch"
  | "pathInRepo"
  | "connectRepository"
  | "connectRepoHint"
  | "changeGithubToken"
  | "createRepository"
  | "tokenSavedPickRepo"
  | "hostBranchHint"
  | "migrateMainConfirm"
  | "migrateMainConfirmNoCreate"
  | "migrateMainProceed"
  | "migrateAdoptConfirm"
  | "migrateAdoptConfirmNoCreate"
  | "migrateAdoptProceed"
  | "migrateNotAligned"
  | "migrateCloneNotHost"
  | "storedTokenRejected"
  | "reconfigureToken"
  | "debugWithHost"
  | "debugClipboardFallback"
  | "debugClipboardFailure"
  | "language"
  | "languageEn"
  | "languageIt"
  | "appearance"
  | "mcpSync"
  | "includeMcp"
  | "mcpSyncHint"
  | "clear"
  | "loading"
  | "bootLoading"
  | "sidebarLoadFailed"
  | "timeJustNow"
  | "timeMinutesAgo"
  | "timeHoursAgo"
  | "timeDaysAgo"
  | "open"
  | "files"
  | "invalidSetting"
  | "syncFailed"
  | "destBadgeRepo"
  | "extensionVersionTitle"
  | "historyEntryNotFound"
  | "historyNoFileListRecorded"
  | "historyClearHint"
  | "historyDeleteHint"
  | "historyDelete"
  | "historyDeleteConfirm"
  | "historyClearAllConfirm"
  | "historyErrorCancelled"
  | "historyErrorPullRequired"
  | "cancel"
  | "stopSync"
  | "behind"
  | "diverged"
  | "later"
  | "proceed"
  | "remoteAheadBanner"
  | "remoteDivergedBanner"
  | "firstSyncRemoteAheadBanner"
  | "firstSyncRemoteDivergedBanner"
  | "localUnsyncedWarning"
  | "localUnsyncedLink"
  | "unsyncedBulkTitle"
  | "unsyncedBulkHint"
  | "unsyncedBulkBadge"
  | "unsyncedBulkConfirm"
  | "unsyncedBulkFileCount"
  | "unsyncedBulkFileCountOne"
  | "unsyncedBulkFileCountCapped"
  | "unsyncedBulkPick"
  | "remoteAheadUpdatesLink"
  | "remoteAheadLocalOnlyLink"
  | "remoteDivergedLink"
  | "statusPreviewLocalTitle"
  | "statusPreviewIncomingTitle"
  | "statusPreviewLocalOnlyTitle"
  | "statusPreviewDivergedTitle"
  | "statusPreviewPlaceholder"
  | "syncKeyDiffTitle"
  | "remoteBlobUnavailable"
  | "statusPreviewEmpty"
  | "statusPreviewFailed"
  | "statusPreviewLoading"
  | "statusPreviewRefresh"
  | "statusPreviewRefreshHint"
  | "statusPreviewCountsLabel"
  | "statusPreviewCountModified"
  | "statusPreviewCountAdded"
  | "statusPreviewCountRemoved"
  | "statusPreviewCountIncoming"
  | "previewUnavailable"
  | "previewNotConfigured"
  | "previewTokenMissing"
  | "syncNotConfiguredTitle"
  | "syncNotConfiguredDetail"
  | "syncTokenMissingTitle"
  | "syncTokenMissingDetail"
  | "setupOpenSettings"
  | "syncProbeFailedTitle"
  | "syncProbeFailedDetail"
  | "previewProbeFailed"
  | "previewHashFailures"
  | "previewSkippedPaths"
  | "previewCloneDegraded"
  | "previewCloneUnreadable"
  | "previewCloneMissingEntry"
  | "previewOversizedBlocked"
  | "previewAbsentRoots"
  | "previewShadowBlocked"
  | "previewShadowResolveHint"
  | "statusPreviewResolveShadow"
  | "statusPreviewResolveShadowHint"
  | "shadowResolveConfirmTitle"
  | "shadowResolveConfirmDetail"
  | "shadowResolveConfirmDetailPartial"
  | "shadowResolvePullFirst"
  | "shadowResolveConfirmOk"
  | "shadowResolveDone"
  | "shadowResolveNone"
  | "shadowResolveFailed"
  | "shadowResolveUnavailable"
  | "pushShadowRefused"
  | "pushShadowResolveHint"
  | "fileChangeAdded"
  | "fileChangeModified"
  | "fileChangeRemoved"
  | "fileChangeRemovedHint"
  | "historyActionCreated"
  | "historyActionUpdated"
  | "historyActionDeleted"
  | "historyCountCreated"
  | "historyCountUpdated"
  | "historyCountDeleted"
  | "historyCountFiles"
  | "goalSettings"
  | "goalKeybindings"
  | "goalSnippets"
  | "goalExtensions"
  | "goalVsix"
  | "goalHooks"
  | "goalSkills"
  | "goalAgents"
  | "goalRules"
  | "goalMcp"
  | "goalAgentsMd"
  | "goalGeminiMd"
  | "goalDotAgents"
  | "goalConfig"
  | "fileChangeIncoming"
  | "syncTabBadge"
  | "conflictsPendingReopen"
  | "conflictPanelTitle"
  | "keepAllLocal"
  | "keepAllRemote"
  | "keepLocal"
  | "keepRemote"
  | "conflictFolderToggle"
  | "applyConflicts"
  | "cancelSync"
  | "thisMachine"
  | "repository"
  | "fileMissing"
  | "fileOutsideSyncRoots"
  | "conflictFileEmpty"
  | "conflictFileUnreadable"
  | "invalidDestinationRepo"
  | "binaryOrTooLarge"
  | "conflictBothModified"
  | "conflictDeletedRemote"
  | "conflictDeletedLocal"
  | "conflictsResolveToast"
  | "conflictsReopenNone"
  | "openConflictTab"
  | "syncConfirmTitleSyncNow"
  | "syncConfirmTitlePull"
  | "syncConfirmTitleReset"
  | "syncConfirmSubtitleSyncNow"
  | "syncConfirmSubtitlePull"
  | "syncConfirmSubtitleReset"
  | "syncConfirmChipUpdate"
  | "syncConfirmChipNew"
  | "syncConfirmChipDelete"
  | "syncConfirmChipConflict"
  | "syncConfirmChipLocalOnly"
  | "syncConfirmFilterChipsLabel"
  | "syncConfirmSectionCommits"
  | "syncConfirmSectionUpdate"
  | "syncConfirmSectionNew"
  | "syncConfirmSectionIncoming"
  | "syncConfirmActionUpdate"
  | "syncConfirmActionCreate"
  | "syncConfirmActionDelete"
  | "syncConfirmActionKeep"
  | "syncConfirmActionConflict"
  | "syncConfirmActionKeptDeleted"
  | "syncConfirmSectionDelete"
  | "syncConfirmSectionLocalOnlyKept"
  | "syncConfirmSectionLocalOnlyDeleted"
  | "syncConfirmSectionConflicts"
  | "syncConfirmChipKeptDeleted"
  | "syncConfirmSectionKeptDeleted"
  | "pathLockBlocked"
  | "pathLockRetry"
  | "pathLockCancel"
  | "pathLockForce"
  | "pathLockForceConfirm"
  | "pathLockForceProceed"
  | "pathLockNoExternalProcess"
  | "pathLockReloadWindow"
  | "pathLockForceUnsupported"
  | "pathLockStopped"
  | "pathLockStopFailed"
  | "pathLockTargetTooShallow"
  | "syncConfirmWaitingReview"
  | "syncConfirmWaitingConflicts"
  | "resolvedCount"
  | "selectConflictFile";

const CATALOG: Record<UiLanguage, Record<MessageKey, string>> = {
  en: EN,
  it: IT,
};

export function readUiLanguage(): UiLanguage {
  try {
    const raw = getSyncConfiguration()
      ?.get<string>("ui.language");
    if (raw === "it" || raw === "en") {
      return raw;
    }
    const env = vscode.env?.language?.toLowerCase() ?? "";
    return env.startsWith("it") ? "it" : "en";
  } catch {
    return "en";
  }
}

export function t(
  key: MessageKey,
  vars?: Record<string, string | number>,
  lang: UiLanguage = readUiLanguage()
): string {
  const text = CATALOG[lang][key] ?? EN[key] ?? key;
  if (!vars) {
    return text;
  }
  // Single pass: one regex over the template, replacer looks the name up in
  // vars. Inserted values are never rescanned, so a value containing
  // "{other}" cannot be substituted again, and no RegExp is ever built
  // from a variable name.
  return text.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : match
  );
}

export function statusWarningPlain(
  kind: "not-synced" | "behind" | "diverged",
  lang: UiLanguage = readUiLanguage()
): string {
  if (kind === "behind") {
    return t(
      "remoteAheadBanner",
      {
        updates: t("remoteAheadUpdatesLink", undefined, lang),
        localOnly: t("remoteAheadLocalOnlyLink", undefined, lang),
      },
      lang
    );
  }
  if (kind === "diverged") {
    return t(
      "remoteDivergedBanner",
      { link: t("remoteDivergedLink", undefined, lang) },
      lang
    );
  }
  return t(
    "localUnsyncedWarning",
    { link: t("localUnsyncedLink", undefined, lang) },
    lang
  );
}

export function formatRelativeTime(
  isoString: string,
  lang: UiLanguage = readUiLanguage()
): string {
  const diffMs = Date.now() - new Date(isoString).getTime();
  if (diffMs < 0) {
    return t("timeJustNow", undefined, lang);
  }
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) {
    return t("timeJustNow", undefined, lang);
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return t("timeMinutesAgo", { n: minutes }, lang);
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return t("timeHoursAgo", { n: hours }, lang);
  }
  const days = Math.floor(hours / 24);
  if (days < 30) {
    return t("timeDaysAgo", { n: days }, lang);
  }
  return new Date(isoString).toLocaleDateString(lang === "it" ? "it-IT" : "en-US");
}

/** Strings the webview JS needs for dynamic UI. */
export function webviewI18nPayload(lang: UiLanguage = readUiLanguage()): Record<string, string> {
  const keys: MessageKey[] = [
    "loading",
    "connectRepository",
    "connectRepoHint",
    "changeGithubToken",
    "prev",
    "next",
    "clear",
    "syncNow",
    "firstSync",
    "firstSyncHint",
    "push",
    "pull",
    "resetToRemote",
    "resetToRemoteHint",
    "resetRemote",
    "resetRemoteHint",
    "openSyncClone",
    "openSyncCloneHint",
    "syncNowHint",
    "pushHint",
    "pullHint",
    "stopSyncHint",
    "prevHint",
    "nextHint",
    "stopSync",
    "open",
    "files",
    "invalidSetting",
    "timeJustNow",
    "timeMinutesAgo",
    "timeHoursAgo",
    "timeDaysAgo",
    "tabSync",
  ];
  const out: Record<string, string> = {};
  const product = productNameForHostKind(activeHostKind());
  for (const key of keys) {
    out[key] = t(key, undefined, lang).replace(/\{product\}/g, product);
  }
  return out;
}
