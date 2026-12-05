import * as vscode from "vscode";
import { detectSyncHost } from "./host-kind.js";

type Inspected<T> = {
  defaultValue?: T;
  globalValue?: T;
  workspaceValue?: T;
  workspaceFolderValue?: T;
};

function userValue<T>(inspected: Inspected<T> | undefined): T | undefined {
  if (!inspected) {
    return undefined;
  }
  if (inspected.workspaceFolderValue !== undefined) {
    return inspected.workspaceFolderValue;
  }
  if (inspected.workspaceValue !== undefined) {
    return inspected.workspaceValue;
  }
  if (inspected.globalValue !== undefined) {
    return inspected.globalValue;
  }
  return undefined;
}

function inspectConfig<T>(section: string, key: string): Inspected<T> | undefined {
  const config = vscode.workspace.getConfiguration(section);
  if (typeof config.inspect !== "function") {
    return undefined;
  }
  return config.inspect<T>(key);
}

/**
 * User value of `ideSync.<key>`, then user value of `cursorSync.<key>`, then the
 * contributed default. `get()` cannot tell an unset key from the package default.
 * Devin uses `devin-sync` only when `destination.path` has no user value.
 * Callers whose configuration object has no `inspect` keep the `get()` result.
 */
export function readSyncSetting<T>(key: string): T | undefined {
  const ide = inspectConfig<T>("ideSync", key);
  const fromIde = userValue(ide);
  if (fromIde !== undefined) {
    return fromIde;
  }
  const legacy = inspectConfig<T>("cursorSync", key);
  const fromLegacy = userValue(legacy);
  if (fromLegacy !== undefined) {
    return fromLegacy;
  }
  if (
    key === "destination.path" &&
    detectSyncHost(vscode.env.appName ?? "") === "devin" &&
    ide !== undefined
  ) {
    return "devin-sync" as T;
  }
  if (ide?.defaultValue !== undefined) {
    return ide.defaultValue;
  }
  if (legacy?.defaultValue !== undefined) {
    return legacy.defaultValue;
  }
  return vscode.workspace.getConfiguration("cursorSync").get<T>(key);
}

export function getSyncConfiguration(): vscode.WorkspaceConfiguration {
  const ide = vscode.workspace.getConfiguration("ideSync");
  const legacy = vscode.workspace.getConfiguration("cursorSync");
  return new Proxy({} as vscode.WorkspaceConfiguration, {
    get(_target, prop) {
      if (prop === "get") {
        return <T>(key: string, defaultValue?: T): T | undefined => {
          const value = readSyncSetting<T>(key);
          return value === undefined ? defaultValue : value;
        };
      }
      if (prop === "inspect") {
        return <T>(key: string): Inspected<T> | undefined => {
          const ideInspect = ide.inspect<T>(key);
          if (userValue(ideInspect) !== undefined) {
            return ideInspect;
          }
          const legacyInspect = legacy.inspect<T>(key);
          if (userValue(legacyInspect) !== undefined) {
            return legacyInspect;
          }
          return ideInspect ?? legacyInspect;
        };
      }
      if (prop === "update") {
        return (key: string, value: unknown, target?: vscode.ConfigurationTarget) =>
          ide.update(key, value, target ?? vscode.ConfigurationTarget.Global);
      }
      if (prop === "has") {
        return () => true;
      }
      return undefined;
    },
  });
}

export async function updateSyncSetting(
  key: string,
  value: unknown
): Promise<void> {
  await vscode.workspace
    .getConfiguration("ideSync")
    .update(key, value, vscode.ConfigurationTarget.Global);
}
