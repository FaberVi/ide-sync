import * as os from "node:os";
import * as vscode from "vscode";
import { writeAtomic } from "./clone-sync-files.js";
import type { MachineAdaptDiagnostics } from "./sync-machine-adapt.js";
import type { MissingToolsDestination, MissingToolsReport } from "./missing-tools-types.js";
import { activeHostKind } from "./host-profile.js";
import { productNameForHostKind } from "./product-display.js";

export const MISSING_TOOLS_REPORT_BASENAME = "missing-tools-report.json";

export function missingToolsReportUri(context: vscode.ExtensionContext): vscode.Uri {
  return vscode.Uri.joinPath(context.globalStorageUri, MISSING_TOOLS_REPORT_BASENAME);
}

function isValidReport(value: unknown): value is MissingToolsReport {
  if (!value || typeof value !== "object") {
    return false;
  }
  const r = value as MissingToolsReport;
  return Array.isArray(r.items) && r.items.length >= 0;
}

export async function loadMissingToolsReport(
  context: vscode.ExtensionContext
): Promise<MissingToolsReport | undefined> {
  try {
    const raw = await vscode.workspace.fs.readFile(missingToolsReportUri(context));
    const parsed: unknown = JSON.parse(Buffer.from(raw).toString("utf8"));
    if (!isValidReport(parsed)) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

export async function clearMissingToolsReport(context: vscode.ExtensionContext): Promise<void> {
  try {
    await vscode.workspace.fs.delete(missingToolsReportUri(context), { useTrash: false });
  } catch {
    // absent report is fine
  }
}

export function buildMissingToolsReport(
  diagnostics: MachineAdaptDiagnostics,
  destination?: MissingToolsDestination
): MissingToolsReport | undefined {
  if (diagnostics.missingTools.length === 0) {
    return undefined;
  }
  const hostKind = activeHostKind();
  return {
    updatedAt: new Date().toISOString(),
    hostKind,
    platform: process.platform,
    arch: process.arch,
    userHome: os.homedir(),
    ideName: productNameForHostKind(hostKind),
    destinationOwner: destination?.owner,
    destinationRepo: destination?.repo,
    destinationBranch: destination?.branch,
    items: diagnostics.missingTools,
  };
}

export async function persistMissingToolsReport(
  context: vscode.ExtensionContext,
  diagnostics: MachineAdaptDiagnostics,
  destination?: MissingToolsDestination
): Promise<MissingToolsReport | undefined> {
  const report = buildMissingToolsReport(diagnostics, destination);
  if (!report) {
    await clearMissingToolsReport(context);
    return undefined;
  }
  const abs = missingToolsReportUri(context).fsPath;
  await writeAtomic(abs, Buffer.from(JSON.stringify(report, null, 2), "utf8"));
  return report;
}