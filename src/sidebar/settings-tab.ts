import * as vscode from "vscode";
import { escapeHtml } from "./sync-tab.js";
import { resolveScheduleInterval } from "../schedule-interval.js";
import { readDestinationSettings } from "../remote/destination.js";
import { readUiLanguage, t, type UiLanguage } from "./i18n.js";
import { getSyncConfiguration } from "../ide-config.js";

/** Extension settings exposed in the sidebar Settings tab (persisted globally). */
export const SIDEBAR_SETTING_KEYS = [
  "ui.language",
  "schedule.enabled",
  "schedule.interval",
  "schedule.intervalUnit",
  "destination.repo",
  "destination.branch",
  "destination.path",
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
    "destination.branch": dest.branch,
    "destination.path": dest.path,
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
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new Error(`${settingKey} must be a non-negative number`);
      }
      next = value;
      break;
    case "schedule.intervalUnit":
      if (value !== "seconds" && value !== "minutes") {
        throw new Error("schedule.intervalUnit must be seconds or minutes");
      }
      next = value;
      break;
    case "destination.repo":
    case "destination.branch":
    case "destination.path":
      if (typeof value !== "string") {
        throw new Error(`${settingKey} must be a string`);
      }
      next = value;
      if (settingKey === "destination.path") {
        const { normalizeBasePath } = await import("../remote/destination.js");
        next = normalizeBasePath(value);
      }
      break;
    default: {
      const _exhaustive: never = settingKey;
      throw new Error(`Unhandled setting key: ${_exhaustive}`);
    }
  }

  await cfg.update(settingKey, next, vscode.ConfigurationTarget.Global);
}

export function renderSettingsPane(values: SettingsTabValues): string {
  function checkbox(id: SidebarSettingKey, label: string, checked: boolean): string {
    return `<div class="settings-row settings-row-check">
      <label class="settings-label">
        <input type="checkbox" id="${id}" data-setting-key="${id}" ${checked ? "checked" : ""} />
        <span>${escapeHtml(label)}</span>
      </label>
    </div>`;
  }

  const lang = String(values["ui.language"]) as UiLanguage;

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
      <div id="destination-repo-fields">
        <div class="settings-row settings-row-field">
          <label class="settings-label" for="destination.repo">${escapeHtml(t("repositoryOwnerName"))}</label>
          <input type="text" id="destination.repo" data-setting-key="destination.repo" value="${escapeHtml(String(values["destination.repo"]))}" class="settings-input settings-input-text settings-input-wide" placeholder="owner/repo" />
        </div>
        <div class="settings-row settings-row-field">
          <label class="settings-label" for="destination.branch">${escapeHtml(t("branch"))}</label>
          <input type="text" id="destination.branch" data-setting-key="destination.branch" value="${escapeHtml(String(values["destination.branch"]))}" class="settings-input settings-input-text" />
        </div>
        <div class="settings-row settings-row-field">
          <label class="settings-label" for="destination.path">${escapeHtml(t("pathInRepo"))}</label>
          <input type="text" id="destination.path" data-setting-key="destination.path" value="${escapeHtml(String(values["destination.path"]))}" class="settings-input settings-input-text settings-input-wide" />
        </div>
      </div>
      <button type="button" class="configure-btn settings-connect-btn" data-command="configure" title="${escapeHtml(
        t("connectRepoHint")
      )}">
        <span class="codicon codicon-github-alt"></span>
        ${escapeHtml(t("connectRepository"))}
      </button>
      <div class="settings-hint">${escapeHtml(t("connectRepoHint"))}</div>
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
