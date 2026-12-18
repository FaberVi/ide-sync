import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { getLogger } from "./diagnostics.js";
import { writeAtomicFile } from "./atomic-file-write.js";

/** Logging must never abort manifest generation flows. */
function logSafely(message: string): void {
  try {
    getLogger().appendLine(message);
  } catch {
    // Best-effort only.
  }
}
import {
  annotateExtensionPackages,
  syncPrivateExtensionPackages,
} from "./extension-packages.js";
import {
  extensionListAbsolutePath,
  installedExtensionsManifestPath,
  privateVsixRoot,
} from "./host-profile.js";
import {
  extensionSourceFromMetadata,
  isInstallCandidateExtensionId,
  isSyncableExtension,
  type ExtensionEntry,
} from "./extension-entries.js";

export function listSyncableExtensionEntries(): ExtensionEntry[] {
  const entries: ExtensionEntry[] = [];
  let filteredBuiltinCount = 0;

  for (const ext of vscode.extensions.all) {
    if (!isSyncableExtension(ext)) {
      filteredBuiltinCount += 1;
      continue;
    }

    entries.push({
      id: ext.id,
      version: ext.packageJSON?.version ?? "0.0.0",
    });
  }

  entries.sort((a, b) => a.id.localeCompare(b.id, "en"));

  if (filteredBuiltinCount > 0) {
    logSafely(
      `[${new Date().toISOString()}] extensions.json: filtered ${filteredBuiltinCount} builtin/product extension(s)`
    );
  }

  return entries;
}

export function generateExtensionsJson(): string {
  return JSON.stringify(listSyncableExtensionEntries(), null, 2);
}

type DiskExtensionRecord = {
  identifier?: { id?: unknown };
  version?: unknown;
  metadata?: { isBuiltin?: unknown; source?: unknown };
};

/**
 * Cursor's extensions folder is updated as soon as an install finishes.
 * `vscode.extensions.all` keeps the previous package version until reload.
 */
export function entriesFromExtensionManifest(raw: unknown): ExtensionEntry[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const byId = new Map<string, ExtensionEntry>();
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const record = item as DiskExtensionRecord;
    if (record.metadata?.isBuiltin === true) {
      continue;
    }
    const id = record.identifier?.id;
    if (typeof id !== "string" || !isInstallCandidateExtensionId(id)) {
      continue;
    }
    const version =
      typeof record.version === "string" && record.version.length > 0
        ? record.version
        : "0.0.0";
    const source = extensionSourceFromMetadata(record.metadata?.source);
    byId.set(id.toLowerCase(), source ? { id, version, source } : { id, version });
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id, "en"));
}

/** Disk version and install source win. Host-only ids stay. */
export function mergeInstalledExtensionEntries(
  host: readonly ExtensionEntry[],
  disk: readonly ExtensionEntry[]
): ExtensionEntry[] {
  const byId = new Map<string, ExtensionEntry>();
  for (const entry of host) {
    byId.set(entry.id.toLowerCase(), entry);
  }
  for (const entry of disk) {
    const key = entry.id.toLowerCase();
    const existing = byId.get(key);
    if (!existing) {
      byId.set(key, entry);
      continue;
    }
    const next: ExtensionEntry = { id: existing.id, version: entry.version };
    if (entry.source) {
      next.source = entry.source;
    }
    if (entry.package) {
      next.package = entry.package;
    }
    byId.set(key, next);
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id, "en"));
}

export async function readInstalledExtensionManifest(
  dotCursor?: string
): Promise<ExtensionEntry[]> {
  let filePath: string;
  try {
    filePath = dotCursor
      ? path.join(dotCursor, "extensions", "extensions.json")
      : installedExtensionsManifestPath();
  } catch {
    // Home-less environments: degrade to no disk entries instead of
    // aborting best-effort status/extension flows with a layout throw.
    return [];
  }
  try {
    const raw = await fs.readFile(filePath, "utf-8");
    return entriesFromExtensionManifest(JSON.parse(raw));
  } catch {
    return [];
  }
}

export async function generateResolvedExtensionsJson(
  dotCursor?: string,
  cursorUser?: string
): Promise<string> {
  const host = listSyncableExtensionEntries();
  const disk = await readInstalledExtensionManifest(dotCursor);
  const annotated = annotateExtensionPackages(
    mergeInstalledExtensionEntries(host, disk)
  );
  const entries = cursorUser
    ? await omitUnpackedVsixPackages(annotated, cursorUser)
    : annotated;
  return JSON.stringify(entries, null, 2);
}

/** Packs local extension folders, then writes extensions.json that only names packages on disk. */
export async function prepareExtensionsJsonForSync(): Promise<string> {
  const { packageRoot, extensionsRoot } = privateVsixRoot();
  try {
    await syncPrivateExtensionPackages(packageRoot, extensionsRoot);
  } catch (err) {
    logSafely(
      `[${new Date().toISOString()}] Private extension packages were not updated: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return generateResolvedExtensionsJson(extensionsRoot, packageRoot);
}

async function omitUnpackedVsixPackages(
  entries: readonly ExtensionEntry[],
  cursorUser: string
): Promise<ExtensionEntry[]> {
  const kept: ExtensionEntry[] = [];
  for (const entry of entries) {
    if (entry.source !== "vsix" || !entry.package) {
      kept.push(entry);
      continue;
    }
    try {
      await fs.access(path.join(cursorUser, ...entry.package.split("/")));
      kept.push(entry);
    } catch {
      kept.push({ id: entry.id, version: entry.version, source: "vsix" });
    }
  }
  return kept;
}

async function writeExtensionsJsonIfChanged(
  filePath: string,
  content: string
): Promise<void> {
  try {
    const existing = await fs.readFile(filePath, "utf-8");
    if (existing === content) {
      return;
    }
  } catch {
    // Missing file — write below.
  }

  await writeAtomicFile(
    filePath,
    Buffer.from(content, "utf-8"),
    async (p) => {
      await fs.mkdir(path.dirname(p), { recursive: true });
    }
  );
}

/** Writes extensions.json when content differs from disk (idempotent). */
export async function writeExtensionsFile(
  cursorUserRoot: string,
  content?: string
): Promise<string> {
  const filePath = path.join(cursorUserRoot, "extensions.json");
  const json = content ?? (await generateResolvedExtensionsJson());
  await writeExtensionsJsonIfChanged(filePath, json);
  return filePath;
}

/** Regenerates extensions.json from installed extensions before checksum/conflict checks. */
export async function ensureExtensionsJsonOnDisk(): Promise<void> {
  const filePath = extensionListAbsolutePath();
  const json = await prepareExtensionsJsonForSync();
  await writeExtensionsJsonIfChanged(filePath, json);
}

/**
 * Remote entries not present among any installed extension (including builtins).
 * Builtins already on the machine must not be treated as missing installs.
 */
export function findMissingExtensions(
  remoteEntries: ExtensionEntry[],
  diskEntries: readonly ExtensionEntry[] = []
): ExtensionEntry[] {
  const installedVersions = new Map(
    vscode.extensions.all.map((ext) => [
      ext.id.toLowerCase(),
      ext.packageJSON?.version ?? "",
    ])
  );
  const diskVersions = new Map(
    diskEntries.map((entry) => [entry.id.toLowerCase(), entry.version])
  );

  return remoteEntries.filter((entry) => {
    const installed = installedVersions.get(entry.id.toLowerCase());
    if (installed === undefined) {
      return true;
    }
    if (entry.source !== "vsix" || installed === entry.version) {
      return false;
    }
    return diskVersions.get(entry.id.toLowerCase()) !== entry.version;
  });
}

/** Syncable local extensions absent from the remote list (uninstall candidates). */
export function findExtraExtensions(
  remoteEntries: ExtensionEntry[]
): string[] {
  const remoteIds = new Set(
    remoteEntries.map((entry) => entry.id.toLowerCase())
  );
  return vscode.extensions.all
    .filter(isSyncableExtension)
    // Never uninstall the extension performing the sync, even when the
    // remote list predates it or is truncated to a valid-but-empty file.
    .filter((ext) => ext.id.toLowerCase() !== "fabervi.cursor-sync")
    .map((ext) => ext.id)
    .filter((id) => !remoteIds.has(id.toLowerCase()));
}
