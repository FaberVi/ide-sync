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
function isBlankDestinationPath(value: unknown): boolean {
  return typeof value === "string" && value.trim() === "";
}

/** Host default for destination.path, or undefined on the cursor host. */
export function hostDefaultDestinationPath(): string | undefined {
  const host = detectSyncHost(vscode.env.appName ?? "");
  if (host === "devin") {
    return "devin-sync";
  }
  if (host === "antigravity") {
    return "antigravity-sync";
  }
  return undefined;
}

export function readSyncSetting<T>(key: string): T | undefined {
  const ide = inspectConfig<T>("ideSync", key);
  const fromIde = userValue(ide);
  // A blank destination.path user value counts as unset, not as a folder
  // named "": it must fall through to the host default below.
  if (fromIde !== undefined && !(key === "destination.path" && isBlankDestinationPath(fromIde))) {
    return fromIde;
  }
  const legacy = inspectConfig<T>("cursorSync", key);
  const fromLegacy = userValue(legacy);
  if (
    fromLegacy !== undefined &&
    !(key === "destination.path" && isBlankDestinationPath(fromLegacy))
  ) {
    return fromLegacy;
  }
  if (key === "destination.path") {
    // No inspect available (fallback configurations) must still get the
    // host default, not the contributed cursor-sync default.
    const hostDefault = hostDefaultDestinationPath();
    if (hostDefault !== undefined) {
      return hostDefault as T;
    }
  }
  if (ide?.defaultValue !== undefined) {
    return ide.defaultValue;
  }
  if (legacy?.defaultValue !== undefined) {
    return legacy.defaultValue;
  }
  // No inspect available: still prefer the ideSync namespace (it may
  // carry workspaceFolder/workspace values the legacy lookup misses).
  const fromIdeGet = vscode.workspace.getConfiguration("ideSync").get<T>(key);
  if (fromIdeGet !== undefined) {
    return fromIdeGet;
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
          // Blank destination.path counts as unset here too, exactly as
          // in readSyncSetting: inspect() must not report a user value
          // that get() ignores.
          const usable = <U>(inspected: Inspected<U> | undefined): U | undefined => {
            const value = userValue(inspected);
            if (key === "destination.path" && isBlankDestinationPath(value)) {
              return undefined;
            }
            return value;
          };
          const ideInspect = ide.inspect<T>(key);
          if (usable(ideInspect) !== undefined) {
            return ideInspect;
          }
          const legacyInspect = legacy.inspect<T>(key);
          if (usable(legacyInspect) !== undefined) {
            return legacyInspect;
          }
          if (key === "destination.path") {
            // Keep inspect().defaultValue consistent with get(): host-aware.
            const hostDefault = hostDefaultDestinationPath();
            if (hostDefault !== undefined) {
              return {
                ...(ideInspect ?? {}),
                defaultValue: hostDefault as T,
              };
            }
          }
          return ideInspect ?? legacyInspect;
        };
      }
      if (prop === "update") {
        return (key: string, value: unknown, target?: vscode.ConfigurationTarget) =>
          ide.update(key, value, target ?? vscode.ConfigurationTarget.Global);
      }
      if (prop === "has") {
        // Truthful has(): a key counts as present only when the same
        // fallback chain as get() yields a value (user, legacy, host
        // default, or contributed default).
        return (key: string) => readSyncSetting(key) !== undefined;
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
