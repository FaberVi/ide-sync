import * as vscode from "vscode";
import { getLogger } from "./diagnostics.js";
import { activeHostKind } from "./host-profile.js";
import { productNameForHostKind } from "./product-display.js";
import { refreshSidebar } from "./sidebar/index.js";
import type { MissingToolsReport } from "./missing-tools-types.js";
import type { MachineAdaptDiagnostics } from "./sync-machine-adapt.js";
import { machineAdaptPullSkipSuffix } from "./sync-machine-adapt.js";
import {
  loadMissingToolsReport,
  persistMissingToolsReport,
} from "./missing-tools-report.js";

export type ToolInstallerRecipe = {
  windows?: string;
  darwin?: string;
  linux?: string;
  label?: string;
};

export type ToolInstallersSetting = Record<string, ToolInstallerRecipe>;

export const FIX_WITH_AGENT_LABEL = "Fix with IDE Agent";
export const SHOW_OUTPUT_LABEL = "Show Output";

export function buildAgentRepairPrompt(report: MissingToolsReport): string {
  const lines: string[] = [
    `# IDE Sync — repair missing external tools`,
    ``,
    `Active IDE: **${report.ideName}**`,
    `OS: \`${report.platform}\` (${report.arch})`,
    `User home: \`${report.userHome}\``,
    ``,
    `During the last IDE Sync pull, the following hook commands or MCP stdio servers could not be restored because required binaries or scripts are missing on this PC.`,
    ``,
  ];
  let index = 1;
  for (const item of report.items) {
    lines.push(`## ${index}. ${item.kind === "hook" ? "Hook" : "MCP server"} — ${item.entryId}`);
    lines.push(`- Sync key: \`${item.syncKey}\``);
    lines.push(`- Portable command: \`${item.canonicalCommand}\``);
    lines.push(`- Localized command: \`${item.localizedCommand}\``);
    lines.push(`- Missing target: \`${item.missingTarget}\``);
    lines.push(`- Reason: ${item.reason}`);
    lines.push(``);
    index += 1;
  }
  lines.push(`## Your tasks`);
  lines.push(
    `1. For each missing target above, identify the official installer or package manager command for **${report.ideName}** on **${report.platform}**. Install cleanly — do not break existing configs or add fake shims.`
  );
  lines.push(
    `2. Verify each executable or script exists at the expected path or is available on PATH.`
  );
  lines.push(
    `3. Run **IDE Sync: Pull** (or Sync Now) so ide-sync re-applies the skipped hooks and MCP servers from the sync repository.`
  );
  lines.push(``);
  return lines.join("\n");
}

/** Known agent/composer entry points per host; only invoked when registered. */
const AGENT_COMMAND_CANDIDATES: Record<string, string[]> = {
  cursor: [
    "workbench.action.chat.open",
    "composer.startComposerPrompt",
    "cursor.composer.openAgent",
    "aichat.newchataction",
  ],
  devin: ["devin.openAgent", "devin.chat.open"],
  antigravity: ["antigravity.openAgent", "antigravity.chat.open"],
};

function platformKey(): "windows" | "darwin" | "linux" {
  if (process.platform === "win32") {
    return "windows";
  }
  if (process.platform === "darwin") {
    return "darwin";
  }
  return "linux";
}

export function resolveToolInstallerCommand(
  missingTarget: string,
  installers: ToolInstallersSetting | undefined
): { command: string; label: string } | undefined {
  if (!installers || typeof installers !== "object") {
    return undefined;
  }
  const bare =
    missingTarget.split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat)$/i, "") ?? missingTarget;
  const keys = [missingTarget, bare];
  for (const key of keys) {
    const recipe = installers[key];
    if (!recipe) {
      continue;
    }
    const plat = platformKey();
    const command = recipe[plat];
    if (typeof command === "string" && command.trim().length > 0) {
      return {
        command: command.trim(),
        label: recipe.label?.trim() || `Install ${key}`,
      };
    }
  }
  return undefined;
}

async function openRepairBriefDocument(prompt: string): Promise<void> {
  try {
    const doc = await vscode.workspace.openTextDocument({
      language: "markdown",
      content: prompt,
    });
    await vscode.window.showTextDocument(doc, { preview: false });
  } catch (err) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Repair brief could not be opened: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

async function tryLaunchIdeAgent(prompt: string): Promise<boolean> {
  let commands: string[];
  try {
    commands = await vscode.commands.getCommands(true);
  } catch {
    return false;
  }
  const registered = new Set(commands);
  const host = activeHostKind();
  const candidates =
    host === "cursor" || host === "devin" || host === "antigravity"
      ? AGENT_COMMAND_CANDIDATES[host]
      : [
          ...AGENT_COMMAND_CANDIDATES.cursor,
          ...AGENT_COMMAND_CANDIDATES.devin,
          ...AGENT_COMMAND_CANDIDATES.antigravity,
        ];
  for (const id of candidates) {
    if (!registered.has(id)) {
      continue;
    }
    try {
      await vscode.commands.executeCommand(id, { prompt });
      return true;
    } catch {
      try {
        await vscode.commands.executeCommand(id);
        return true;
      } catch {
        // try next candidate
      }
    }
  }
  return false;
}

export async function handoffMissingToolsToIdeAgent(
  context: vscode.ExtensionContext,
  report?: MissingToolsReport
): Promise<void> {
  const effective = report ?? (await loadMissingToolsReport(context));
  if (!effective || effective.items.length === 0) {
    void vscode.window.showInformationMessage("IDE Sync: no missing tools were recorded.");
    return;
  }
  const prompt = buildAgentRepairPrompt(effective);
  try {
    await vscode.env.clipboard.writeText(prompt);
  } catch (err) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Clipboard copy failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const launched = await tryLaunchIdeAgent(prompt);
  if (!launched) {
    await openRepairBriefDocument(prompt);
    void vscode.window.showInformationMessage(
      `IDE Sync: repair brief opened and copied to clipboard (${effective.items.length} item(s)). Paste it into the ${productNameForHostKind(activeHostKind())} Agent if needed.`
    );
    return;
  }
  void vscode.window.showInformationMessage(
    `IDE Sync: repair prompt copied to clipboard (${effective.items.length} item(s)). Confirm installation steps in the Agent terminal before running them.`
  );
}

export async function runOptionalToolInstaller(
  missingTarget: string,
  installers: ToolInstallersSetting | undefined
): Promise<void> {
  const resolved = resolveToolInstallerCommand(missingTarget, installers);
  if (!resolved) {
    return;
  }
  const confirm = await vscode.window.showWarningMessage(
    `IDE Sync: run installer for missing tool?\n${resolved.label}\n${resolved.command}`,
    { modal: true },
    "Run in Terminal"
  );
  if (confirm !== "Run in Terminal") {
    return;
  }
  const terminal = vscode.window.createTerminal({
    name: "IDE Sync — tool install",
  });
  terminal.show();
  terminal.sendText(resolved.command, true);
}

export async function recordPullMissingTools(
  context: vscode.ExtensionContext,
  diagnostics: MachineAdaptDiagnostics
): Promise<void> {
  await persistMissingToolsReport(context, diagnostics);
}

export function missingToolsCount(diagnostics: MachineAdaptDiagnostics): number {
  return diagnostics.skippedHooks.length + diagnostics.skippedMcpServers.length;
}

export async function notifyPullCompletionWithMissingTools(
  writtenCount: number,
  diagnostics: MachineAdaptDiagnostics
): Promise<void> {
  const skipSuffix = machineAdaptPullSkipSuffix(diagnostics);
  const message = `Pulled ${writtenCount} file(s).${skipSuffix}`;
  getLogger().appendLine(`[${new Date().toISOString()}] ${message}`);
  refreshSidebar();
  if (missingToolsCount(diagnostics) === 0) {
    return;
  }
  const choice = await vscode.window.showWarningMessage(
    message,
    FIX_WITH_AGENT_LABEL,
    SHOW_OUTPUT_LABEL
  );
  if (choice === SHOW_OUTPUT_LABEL) {
    getLogger().show(true);
  }
  if (choice === FIX_WITH_AGENT_LABEL) {
    await vscode.commands.executeCommand("cursorSync.fixMissingTools");
  }
}

export async function executeFixMissingTools(context: vscode.ExtensionContext): Promise<void> {
  const report = await loadMissingToolsReport(context);
  if (!report || report.items.length === 0) {
    void vscode.window.showInformationMessage("IDE Sync: no missing tools were recorded.");
    return;
  }
  const installers = vscode.workspace
    .getConfiguration("ideSync")
    .get<ToolInstallersSetting>("toolInstallers");
  const seen = new Set<string>();
  for (const item of report.items) {
    if (seen.has(item.missingTarget)) {
      continue;
    }
    seen.add(item.missingTarget);
    await runOptionalToolInstaller(item.missingTarget, installers);
  }
  await handoffMissingToolsToIdeAgent(context, report);
}