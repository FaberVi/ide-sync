import * as vscode from "vscode";
import { escapeHtml } from "./sync-tab.js";
import {
  MAX_INTERVAL_SECONDS,
  MIN_INTERVAL_SECONDS,
  resolveScheduleInterval,
} from "../schedule-interval.js";
import { hostSyncBranch, parseOwnerRepo, readDestinationSettings } from "../remote/destination.js";
import { readUiLanguage, t, type UiLanguage } from "./i18n.js";
import { getSyncConfiguration } from "../ide-config.js";

/** Extension settings exposed in the sidebar Settings tab (persisted globally). */
export const SIDEBAR_SETTING_KEYS = [
  "ui.language",
  "schedule.enabled",
  "schedule.interval",
  "schedule.intervalUnit",
  "destination.repo",
  "mcp.syncEnabled",
] as const;

export type SidebarSettingKey = (typeof SIDEBAR_SETTING_KEYS)[number];

export function sidebarSettingKeysForHost(): readonly SidebarSettingKey[] {
  return SIDEBAR_SETTING_KEYS;
}

export type SettingsTabValues = Record<SidebarSettingKey, boolean | number | string>;

const INTERVAL_UNITS = ["seconds", "minutes"] as const;
const UI_LANGUAGES: UiLanguage[] = ["en", "it"];

export function readSettingsValues(): SettingsTabValues {
  const cfg = getSyncConfiguration();
  const schedule = resolveScheduleInterval(cfg);
  const dest = readDestinationSettings();
  return {
    "ui.language": readUiLanguage(),
    "schedule.enabled": schedule.enabled,
    "schedule.interval": schedule.displayValue,
    "schedule.intervalUnit": schedule.unit,
    "destination.repo": dest.repo,
    "mcp.syncEnabled": cfg.get<boolean>("mcp.syncEnabled", true),
  };
}

export async function updateSettingValue(
  key: string,
  value: unknown
): Promise<void> {
  if (!(SIDEBAR_SETTING_KEYS as readonly string[]).includes(key)) {
    throw new Error(`Setting key not allowed from sidebar: ${key}`);
  }
  const settingKey = key as SidebarSettingKey;
  const cfg = getSyncConfiguration();

  let next: boolean | number | string = value as boolean | number | string;
  switch (settingKey) {
    case "ui.language":
      if (value !== "en" && value !== "it") {
        throw new Error("ui.language must be en or it");
      }
      next = value;
      break;
    case "schedule.enabled":
    case "mcp.syncEnabled":
      if (typeof value !== "boolean") {
        throw new Error(`${settingKey} must be a boolean`);
      }
      next = value;
      break;
    case "schedule.interval":
      if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
        throw new Error(`${settingKey} must be a positive number`);
      }
      // Persist the EFFECTIVE (clamped) display value, mirroring
      // resolveScheduleInterval, so stored config and UI never diverge
      // (e.g. 15s stored vs 30s displayed).
      {
        const unit = cfg.get<string>("schedule.intervalUnit") ?? "minutes";
        const seconds = Math.max(
          MIN_INTERVAL_SECONDS,
          Math.min(MAX_INTERVAL_SECONDS, Math.floor(unit === "seconds" ? value : value * 60))
        );
        next = unit === "seconds" ? seconds : Math.max(1, Math.round(seconds / 60));
      }
      break;
    case "schedule.intervalUnit":
      if (value !== "seconds" && value !== "minutes") {
        throw new Error("schedule.intervalUnit must be seconds or minutes");
      }
      next = value;
      break;
    case "destination.repo":
      if (typeof value !== "string") {
        throw new Error(`${settingKey} must be a string`);
      }
      next = value.trim();
      if (next.length > 0) {
        const parsed = parseOwnerRepo(next);
        if (!parsed) {
          throw new Error(t("invalidDestinationRepo"));
        }
        next = `${parsed.owner}/${parsed.repo}`;
      }
      break;
    default: {
      const _exhaustive: never = settingKey;
      throw new Error(`Unhandled setting key: ${_exhaustive}`);
    }
  }

  await cfg.update(settingKey, next, vscode.ConfigurationTarget.Global);
}

export function renderSettingsPane(
  values: SettingsTabValues,
  options: {
    githubConnected?: boolean;
    repositories?: string[];
    repositoryError?: string;
  } = {}
): string {
  function checkbox(id: SidebarSettingKey, label: string, checked: boolean): string {
    return `<div class="settings-row settings-row-check">
      <label class="settings-label">
        <input type="checkbox" id="${id}" data-setting-key="${id}" ${checked ? "checked" : ""} />
        <span>${escapeHtml(label)}</span>
      </label>
    </div>`;
  }

  const lang = String(values["ui.language"]) as UiLanguage;
  const currentRepo = String(values["destination.repo"] ?? "");
  const repositories = [...(options.repositories ?? [])];
  const currentRepoValid = currentRepo.length > 0 && parseOwnerRepo(currentRepo) !== undefined;
  const sameRepo = (a: string, b: string): boolean =>
    a.toLowerCase() === b.toLowerCase();
  // Only a parseable persisted repo is presented as a selectable option:
  // offering a malformed legacy value loops Connect into the same error
  // forever. Dedupe/selection are case-insensitive (GitHub canonical case
  // may differ from the persisted case).
  if (
    currentRepoValid &&
    !repositories.some((name) => sameRepo(name, currentRepo))
  ) {
    repositories.unshift(currentRepo);
  }
  const repoOptions = repositories
    .map(
      (name) =>
        `<option value="${escapeHtml(name)}"${sameRepo(name, currentRepo) ? " selected" : ""}>${escapeHtml(name)}</option>`
    )
    .join("");
  const connected = options.githubConnected === true;
  const connectLabel = connected ? t("changeGithubToken") : t("connectRepository");

  return `<div id="settings-pane" class="tab-pane" style="display:none">
  <div class="section">
    <div class="section-header">${escapeHtml(t("appearance"))}</div>
    <div class="settings-list">
      <div class="settings-row settings-row-field">
        <label class="settings-label" for="ui.language">${escapeHtml(t("language"))}</label>
        <select id="ui.language" data-setting-key="ui.language" class="settings-input settings-input-text">
          ${UI_LANGUAGES.map(
            (opt) =>
              `<option value="${opt}"${lang === opt ? " selected" : ""}>${escapeHtml(
                opt === "it" ? t("languageIt") : t("languageEn")
              )}</option>`
          ).join("")}
        </select>
      </div>
    </div>
  </div>
  <div class="section">
    <div class="section-header">${escapeHtml(t("autoSync"))}</div>
    <div class="settings-list">
      ${checkbox("schedule.enabled", t("enablePeriodicAutoSync"), Boolean(values["schedule.enabled"]))}
      <div class="settings-row settings-row-field settings-row-inline">
        <label class="settings-label" for="schedule.interval">${escapeHtml(t("interval"))}</label>
        <div class="settings-controls">
          <input type="number" id="schedule.interval" data-setting-key="schedule.interval" value="${values["schedule.interval"]}" min="1" class="settings-input" />
          <select id="schedule.intervalUnit" data-setting-key="schedule.intervalUnit" class="settings-input settings-input-text">
            ${INTERVAL_UNITS.map(
              (opt) =>
                `<option value="${opt}"${values["schedule.intervalUnit"] === opt ? " selected" : ""}>${escapeHtml(
                  opt === "seconds" ? t("seconds") : t("minutes")
                )}</option>`
            ).join("")}
          </select>
        </div>
      </div>
      <div class="settings-hint">${escapeHtml(t("minIntervalHint"))}</div>
    </div>
  </div>
  <div class="section">
    <div class="section-header">${escapeHtml(t("destination"))}</div>
    <div class="settings-list">
      <div class="settings-row settings-row-field">
        <label class="settings-label">${escapeHtml(t("githubRepository"))}</label>
      </div>
      ${
        connected
          ? `<div class="settings-row settings-row-field">
          <label class="settings-label" for="destination.repo">${escapeHtml(t("repositoryOwnerName"))}</label>
          <select id="destination.repo" data-setting-key="destination.repo" class="settings-input settings-input-text settings-input-wide">
            <option value=""${currentRepo ? "" : " selected"}></option>
            ${
              currentRepo && !currentRepoValid
                ? `<option value="${escapeHtml(currentRepo)}" selected disabled>${escapeHtml(currentRepo)}</option>`
                : ""
            }
            ${repoOptions}
          </select>
          ${
            currentRepo && !currentRepoValid
              ? `<div class="settings-hint">${escapeHtml(t("invalidDestinationRepo"))}</div>`
              : ""
          }
        </div>
        <button type="button" class="configure-btn" data-command="createRepo">${escapeHtml(t("createRepository"))}</button>`
          : ""
      }
      <button type="button" class="configure-btn settings-connect-btn" data-command="configure" data-github-connected="${connected ? "true" : "false"}" title="${escapeHtml(
        t("connectRepoHint")
      )}">
        <span class="codicon codicon-github-alt"></span>
        ${escapeHtml(connectLabel)}
      </button>
      <div class="settings-hint">${escapeHtml(t("connectRepoHint"))}</div>
      ${
        options.repositoryError
          ? `<div class="settings-hint">${escapeHtml(options.repositoryError)}</div>`
          : ""
      }
      <div class="settings-hint">${escapeHtml(t("hostBranchHint", { branch: hostSyncBranch() }))}</div>
    </div>
  </div>
  <div class="section">
    <div class="section-header">${escapeHtml(t("mcpSync"))}</div>
    <div class="settings-list">
      ${checkbox("mcp.syncEnabled", t("includeMcp"), Boolean(values["mcp.syncEnabled"]))}
      <div class="settings-hint">${escapeHtml(t("mcpSyncHint"))}</div>
    </div>
  </div>
</div>`;
}
