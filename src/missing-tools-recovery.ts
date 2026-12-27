import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { getLogger } from "./diagnostics.js";
import { activeHostKind } from "./host-profile.js";
import { productNameForHostKind } from "./product-display.js";
import { refreshSidebar } from "./sidebar/index.js";
import type {
  MissingToolItem,
  MissingToolsDestination,
  MissingToolsReport,
} from "./missing-tools-types.js";
import type { MachineAdaptDiagnostics } from "./sync-machine-adapt.js";
import { machineAdaptPullSkipSuffix } from "./sync-machine-adapt.js";
import { buildMachinePathContext } from "./machine-path-context.js";
import { hookCommandSatisfiabilityReport } from "./sync-hook-command.js";
import {
  clearMissingToolsReport,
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

type AgentHandoffResult = "prompt-injected" | "panel-only" | "unavailable";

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
    "composer.startComposerPrompt",
    "cursor.composer.openAgent",
    "workbench.action.chat.open",
    "aichat.newchataction",
  ],
  devin: ["devin.openAgent", "devin.chat.open"],
  antigravity: ["antigravity.openAgent", "antigravity.chat.open"],
};

const PROMPT_ARG_SHAPES = (prompt: string): unknown[] => [
  { prompt },
  { query: prompt },
  prompt,
];

function platformKey(): "windows" | "darwin" | "linux" {
  if (process.platform === "win32") {
    return "windows";
  }
  if (process.platform === "darwin") {
    return "darwin";
  }
  return "linux";
}

function installerLookupKeys(missingTarget: string): string[] {
  const base =
    missingTarget.split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat|com)$/i, "") ??
    missingTarget;
  return [
    missingTarget,
    base,
    missingTarget.toLowerCase(),
    base.toLowerCase(),
  ];
}

export function resolveToolInstallerCommand(
  missingTarget: string,
  installers: ToolInstallersSetting | undefined
): { command: string; label: string } | undefined {
  if (!installers || typeof installers !== "object") {
    return undefined;
  }
  const plat = platformKey();
  for (const key of installerLookupKeys(missingTarget)) {
    const recipe =
      installers[key] ??
      Object.entries(installers).find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1];
    if (!recipe || typeof recipe !== "object" || Array.isArray(recipe)) {
      continue;
    }
    const command = recipe[plat];
    if (typeof command === "string" && command.trim().length > 0) {
      const label = recipe.label;
      return {
        command: command.trim(),
        label: typeof label === "string" && label.trim().length > 0 ? label.trim() : `Install ${key}`,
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

async function invokeCommand(id: string, ...args: unknown[]): Promise<boolean> {
  try {
    await Promise.resolve(vscode.commands.executeCommand(id, ...args));
    return true;
  } catch {
    return false;
  }
}

async function tryLaunchIdeAgent(prompt: string): Promise<AgentHandoffResult> {
  let commands: string[];
  try {
    commands = await Promise.resolve(vscode.commands.getCommands(true));
  } catch {
    return "unavailable";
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
    for (const args of PROMPT_ARG_SHAPES(prompt)) {
      if (await invokeCommand(id, args)) {
        return "prompt-injected";
      }
    }
    if (await invokeCommand(id)) {
      return "panel-only";
    }
  }
  return "unavailable";
}

const liveSatisfiabilityProbe = {
  existsSync: (p: string): boolean => {
    try {
      fs.accessSync(p, fs.constants.F_OK);
      return true;
    } catch {
      return false;
    }
  },
  pathInPath: (name: string): boolean => {
    const pathEnv = process.env["PATH"] ?? "";
    const sep = process.platform === "win32" ? ";" : ":";
    const exts =
      process.platform === "win32"
        ? (process.env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM")
            .split(";")
            .map((e) => e.toLowerCase())
        : [""];
    for (const dir of pathEnv.split(sep)) {
      if (!dir) {
        continue;
      }
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        try {
          fs.accessSync(candidate, fs.constants.F_OK);
          return true;
        } catch {
          // keep scanning PATH
        }
      }
    }
    return false;
  },
};

export function missingToolItemStillMissing(item: MissingToolItem): boolean {
  const ctx = buildMachinePathContext(process.platform);
  return !hookCommandSatisfiabilityReport(
    item.localizedCommand,
    ctx,
    liveSatisfiabilityProbe
  ).satisfiable;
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
  let clipboardOk = false;
  try {
    await vscode.env.clipboard.writeText(prompt);
    clipboardOk = true;
  } catch (err) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] Clipboard copy failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const launch = await tryLaunchIdeAgent(prompt);
  const needsBrief = launch !== "prompt-injected" || !clipboardOk;
  if (needsBrief) {
    await openRepairBriefDocument(prompt);
  }
  const ide = productNameForHostKind(activeHostKind());
  if (launch === "prompt-injected") {
    void vscode.window.showInformationMessage(
      clipboardOk
        ? `IDE Sync: repair prompt sent to the ${ide} Agent and copied to clipboard (${effective.items.length} item(s)).`
        : `IDE Sync: repair prompt sent to the ${ide} Agent; full brief is open in the editor (${effective.items.length} item(s)).`
    );
    return;
  }
  if (launch === "panel-only") {
    void vscode.window.showInformationMessage(
      clipboardOk
        ? `IDE Sync: opened the ${ide} Agent panel — paste the repair prompt from your clipboard (${effective.items.length} item(s)). The Markdown brief is also open.`
        : `IDE Sync: opened the ${ide} Agent panel — use the open Markdown repair brief (${effective.items.length} item(s)).`
    );
    return;
  }
  void vscode.window.showInformationMessage(
    clipboardOk
      ? `IDE Sync: repair brief is open; prompt copied to clipboard (${effective.items.length} item(s)). Paste it into the ${ide} Agent.`
      : `IDE Sync: repair brief is open (${effective.items.length} item(s)). Paste it into the ${ide} Agent.`
  );
}

export async function runOptionalToolInstaller(
  missingTarget: string,
  installers: ToolInstallersSetting | undefined
): Promise<void> {
  let resolved: { command: string; label: string } | undefined;
  try {
    resolved = resolveToolInstallerCommand(missingTarget, installers);
  } catch (err) {
    getLogger().appendLine(
      `[${new Date().toISOString()}] toolInstallers lookup failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return;
  }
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
  diagnostics: MachineAdaptDiagnostics,
  destination?: MissingToolsDestination
): Promise<void> {
  await persistMissingToolsReport(context, diagnostics, destination);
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
  if (report.hostKind !== activeHostKind()) {
    void vscode.window.showWarningMessage(
      `IDE Sync: missing-tools report was recorded for a different IDE host. Run Pull on this machine to refresh the report.`
    );
    return;
  }
  const stillMissing = report.items.filter((item) => missingToolItemStillMissing(item));
  if (stillMissing.length === 0) {
    await clearMissingToolsReport(context);
    void vscode.window.showInformationMessage(
      "IDE Sync: all previously missing tools appear installed. Run Pull to restore skipped hooks and MCP servers."
    );
    return;
  }
  const installers = vscode.workspace
    .getConfiguration("ideSync")
    .get<ToolInstallersSetting>("toolInstallers");
  const seen = new Set<string>();
  for (const item of stillMissing) {
    if (seen.has(item.missingTarget)) {
      continue;
    }
    seen.add(item.missingTarget);
    await runOptionalToolInstaller(item.missingTarget, installers);
  }
  await handoffMissingToolsToIdeAgent(context, { ...report, items: stillMissing });
}