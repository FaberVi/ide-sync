import * as fs from "node:fs/promises";
import * as vscode from "vscode";
import { resolveSyncRoots } from "./paths.js";
import { activeHostKind, resolveAntigravityLayout, resolveDevinLayout } from "./host-profile.js";
import { productNameForHostKind, UNSUPPORTED_IDE_MESSAGE } from "./product-display.js";
import { revealFsPathInOs } from "./reveal-fs-path.js";
import { t } from "./sidebar/i18n.js";
import { getLogger } from "./diagnostics.js";

type CursorDataFolder = "dotCursor" | "cursorUser";

interface FolderTarget {
  id: CursorDataFolder;
  fsPath: string;
  label: string;
}

function listCursorDataFolders(): FolderTarget[] {
  if (activeHostKind() === "antigravity") {
    const layout = resolveAntigravityLayout();
    return [
      {
        id: "cursorUser",
        fsPath: layout.ideUser,
        label: "Antigravity IDE User",
      },
      {
        id: "dotCursor",
        fsPath: layout.geminiConfig,
        label: "Antigravity agent config (~/.gemini/config)",
      },
    ];
  }
  if (activeHostKind() === "devin") {
    const layout = resolveDevinLayout();
    return [
      {
        id: "cursorUser",
        fsPath: layout.ideUser,
        label: "Devin User",
      },
      {
        id: "dotCursor",
        fsPath: layout.agentDir,
        label: "Devin agent config",
      },
    ];
  }
  const roots = resolveSyncRoots();
  return [
    {
      id: "dotCursor",
      fsPath: roots.dotCursor,
      label: t("openCursorFolderDotCursor", {
        product: productNameForHostKind(activeHostKind()),
      }),
    },
    {
      id: "cursorUser",
      fsPath: roots.cursorUser,
      label: t("openCursorFolderUser", {
        product: productNameForHostKind(activeHostKind()),
      }),
    },
  ];
}

async function ensureFolderExists(fsPath: string): Promise<void> {
  try {
    await fs.mkdir(fsPath, { recursive: true });
  } catch (err) {
    // Reveal may still work if the parent exists, but a failed mkdir is
    // worth a log line: silent swallowing made "open folder" failures
    // undebuggable.
    try {
      getLogger().appendLine(
        `[${new Date().toISOString()}] Open folder: could not create ${fsPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    } catch {
      // Logger unavailable (early activation): nothing else to do.
    }
  }
}

async function openFolderTarget(target: FolderTarget): Promise<void> {
  await ensureFolderExists(target.fsPath);
  await revealFsPathInOs(target.fsPath);
}

/** Open ~/.cursor or Grok Build User in the OS file manager. */
export async function executeOpenCursorFolder(
  options: { pick?: boolean; folder?: CursorDataFolder } = {}
): Promise<void> {
  if (activeHostKind() === "unsupported") {
    // Never mkdir/reveal Cursor folders on a host IDE Sync does not support.
    vscode.window.showInformationMessage(UNSUPPORTED_IDE_MESSAGE);
    return;
  }
  const folders = listCursorDataFolders();
  const preset = options.folder
    ? folders.find((entry) => entry.id === options.folder)
    : undefined;

  if (preset && !options.pick) {
    await openFolderTarget(preset);
    return;
  }

  const picked = await vscode.window.showQuickPick(
    folders.map((entry) => ({
      id: entry.id,
      label: entry.label,
      description: entry.fsPath,
    })),
    {
      placeHolder: t("openCursorFolderPick", {
        product: productNameForHostKind(activeHostKind()),
      }),
    }
  );
  if (!picked) {
    return;
  }
  const target = folders.find((entry) => entry.id === picked.id);
  if (!target) {
    return;
  }
  await openFolderTarget(target);
}
