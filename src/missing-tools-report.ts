import * as os from "node:os";
import * as vscode from "vscode";
import { writeAtomic } from "./clone-sync-files.js";
import type { MachineAdaptDiagnostics } from "./sync-machine-adapt.js";
import type { MissingToolsReport } from "./missing-tools-types.js";
import { activeHostKind } from "./host-profile.js";
import { productNameForHostKind } from "./product-display.js";

export const MISSING_TOOLS_REPORT_BASENAME = "missing-tools-report.json";

export function missingToolsReportUri(context: vscode.ExtensionContext): vscode.Uri {
  return vscode.Uri.joinPath(context.globalStorageUri, MISSING_TOOLS_REPORT_BASENAME);
}

export async function loadMissingToolsReport(
  context: vscode.ExtensionContext
): Promise<MissingToolsReport | undefined> {
  try {
    const raw = await vscode.workspace.fs.readFile(missingToolsReportUri(context));
    return JSON.parse(Buffer.from(raw).toString("utf8")) as MissingToolsReport;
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
  diagnostics: MachineAdaptDiagnostics
): MissingToolsReport | undefined {
  if (diagnostics.missingTools.length === 0) {
    return undefined;
  }
  const hostKind = activeHostKind();
  const userHome = os.homedir();
  return {
    updatedAt: new Date().toISOString(),
    hostKind,
    platform: process.platform,
    arch: process.arch,
    userHome,
    ideName: productNameForHostKind(hostKind),
    items: diagnostics.missingTools,
  };
}

export async function persistMissingToolsReport(
  context: vscode.ExtensionContext,
  diagnostics: MachineAdaptDiagnostics
): Promise<MissingToolsReport | undefined> {
  const report = buildMissingToolsReport(diagnostics);
  if (!report) {
    await clearMissingToolsReport(context);
    return undefined;
  }
  const abs = missingToolsReportUri(context).fsPath;
  await writeAtomic(abs, Buffer.from(JSON.stringify(report, null, 2), "utf8"));
  return report;
}