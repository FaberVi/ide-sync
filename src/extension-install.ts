import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { getSyncConfiguration } from "./ide-config.js";
import { extensionListSyncKey, privateVsixRoot } from "./host-profile.js";
import {
  cacheLastRemoteExtensions,
  clearLastRemoteExtensions,
  isInstallCandidateExtensionId,
  isPublisherAllowed,
  parseExtensionEntriesDetailed,
  type ExtensionEntry,
  type ExtensionSyncLogger,
} from "./extension-entries.js";
import {
  findExtraExtensions,
  findMissingExtensions,
  readInstalledExtensionManifest,
} from "./extension-manifest.js";
import { pathIsInsideDirectory } from "./rollback.js";

const REMOTE_EXTENSIONS_GIST_FILE = "grokbuild-user--extensions.json";
const LEGACY_REMOTE_EXTENSIONS_GIST_FILE = "cursor-user--extensions.json";
const CONCURRENT_INSTALLS = 2;

/** A throwing/disposed logger must never abort a per-entry install batch. */
function safeLog(logger: ExtensionSyncLogger, message: string): void {
  try {
    logger.appendLine(message);
  } catch {
    // Logging is best-effort inside install/uninstall loops.
  }
}

function filterInstallCandidates(
  remoteEntries: ExtensionEntry[],
  logger: ExtensionSyncLogger
): ExtensionEntry[] {
  const allowedPublishers =
    getSyncConfiguration().get<string[]>(
      "syncExtensions.allowedPublishers"
    ) ?? [];
  const installCandidates = remoteEntries.filter(
    (entry) =>
      isInstallCandidateExtensionId(entry.id) &&
      isPublisherAllowed(entry.id, allowedPublishers)
  );
  const skippedBuiltinRemote = remoteEntries.length - installCandidates.length;
  if (skippedBuiltinRemote > 0) {
    safeLog(logger, 
      `[${new Date().toISOString()}] Skipping ${skippedBuiltinRemote} product/builtin/invalid extension id(s) from remote install list`
    );
  }
  return installCandidates;
}

/** Gallery ids install from the store. VSIX entries install from the synced file only. */
async function resolveExtensionInstallTarget(
  entry: ExtensionEntry
): Promise<string | vscode.Uri | undefined> {
  if (entry.source !== "vsix") {
    return entry.id;
  }
  if (!entry.package) {
    return undefined;
  }
  const packageRoot = path.resolve(privateVsixRoot().packageRoot);
  const absolute = path.resolve(packageRoot, ...entry.package.split("/"));
  // Containment: the package path must stay inside the private VSIX root
  // (entry.package comes from synced data and is not trusted by itself).
  if (
    absolute !== packageRoot &&
    !absolute.startsWith(packageRoot + path.sep)
  ) {
    return undefined;
  }
  try {
    const st = await fs.lstat(absolute);
    if (!st.isFile() || st.isSymbolicLink()) {
      return undefined;
    }
    // Lexical containment is not enough: an intermediate junction could
    // redirect the package outside the private root. Resolve both sides.
    const realRoot = await fs.realpath(packageRoot);
    const realAbsolute = await fs.realpath(absolute);
    if (!pathIsInsideDirectory(realAbsolute, realRoot)) {
      return undefined;
    }
    return vscode.Uri.file(realAbsolute);
  } catch {
    return undefined;
  }
}

/** Prompt Install/Skip for missing remote extensions; never installs without Install.
 *  When autoInstall is false, skip the prompt entirely.
 */
export async function promptAndInstallMissingExtensions(
  remoteEntries: ExtensionEntry[],
  logger: ExtensionSyncLogger
): Promise<void> {
  const autoInstall =
    getSyncConfiguration().get<boolean>("syncExtensions.autoInstall") ?? true;
  if (!autoInstall) {
    return;
  }
  if (remoteEntries.length === 0) {
    return;
  }
  const disk = await readInstalledExtensionManifest();
  const missing = findMissingExtensions(
    filterInstallCandidates(remoteEntries, logger),
    disk
  ).filter((entry) => {
    if (entry.source === "vsix" && !entry.package) {
      safeLog(logger, 
        `[${new Date().toISOString()}] ${entry.id} is a local package but its synced file is not on disk`
      );
      return false;
    }
    return true;
  });
  if (missing.length === 0) {
    return;
  }
  const names = missing
    .map((entry) =>
      entry.source === "vsix" ? `${entry.id} (synced package)` : entry.id
    )
    .join(", ");
  const choice = await vscode.window.showWarningMessage(
    `Install ${missing.length} extension(s) from the synced list?\n${names}`,
    { modal: true },
    "Install",
    "Skip"
  );
  if (choice !== "Install") {
    return;
  }
  for (let i = 0; i < missing.length; i += CONCURRENT_INSTALLS) {
    const batch = missing.slice(i, i + CONCURRENT_INSTALLS);
    await Promise.all(
      batch.map(async (entry) => {
        try {
          const target = await resolveExtensionInstallTarget(entry);
          if (!target) {
            safeLog(logger, 
              `[${new Date().toISOString()}] Synced package for ${entry.id} is not on disk; store install skipped because this extension is not from the gallery`
            );
            return;
          }
          await vscode.commands.executeCommand(
            "workbench.extensions.installExtension",
            target
          );
        } catch (err) {
          safeLog(logger, 
            `[${new Date().toISOString()}] Failed to install extension ${entry.id}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      })
    );
  }
}

/** Missing-install prompt plus extra-extension uninstall prompt (pull paths). */
export async function syncExtensionsFromRemoteEntries(
  remoteEntries: ExtensionEntry[],
  logger: ExtensionSyncLogger,
  options?: { complete?: boolean }
): Promise<void> {
  // Completeness is opt-in proof: only an explicitly complete list may
  // drive installs or uninstalls. Undefined (legacy callers, cached
  // lists) is incomplete by default.
  const complete = options?.complete === true;
  if (complete) {
    await promptAndInstallMissingExtensions(remoteEntries, logger);
  } else {
    safeLog(
      logger,
      `[${new Date().toISOString()}] Remote extension list completeness unproven; skipping install prompt`
    );
  }

  if (!complete) {
    // A partial parse (dropped entries) makes "extra" meaningless: an
    // installed extension whose entry was dropped would be uninstalled.
    safeLog(
      logger,
      `[${new Date().toISOString()}] Remote extension list was incomplete; skipping extra-extension uninstall`
    );
    return;
  }
  if (remoteEntries.length === 0) {
    // An empty remote list (fresh repo, truncated file) must never trigger
    // mass-uninstall of everything installed.
    safeLog(
      logger,
      `[${new Date().toISOString()}] Remote extension list is empty; skipping extra-extension uninstall`
    );
    return;
  }
  const extras = findExtraExtensions(remoteEntries);
  if (extras.length === 0) {
    return;
  }

  const autoUninstall =
    getSyncConfiguration().get<boolean>("syncExtensions.autoUninstall") ?? false;
  if (!autoUninstall) {
    return;
  }

  for (const id of extras) {
    try {
      await vscode.commands.executeCommand(
        "workbench.extensions.uninstallExtension",
        id
      );
    } catch (err) {
      safeLog(logger, 
        `[${new Date().toISOString()}] Failed to uninstall extension ${id}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

/**
 * Cache the remote extensions list (when parseable) and run missing + extra sync.
 * Callers must skip this when Keep Local is set on extensions.json.
 */
export async function syncExtensionsFromRemoteFiles(
  context: vscode.ExtensionContext,
  remoteFiles: Record<string, string>,
  logger: ExtensionSyncLogger
): Promise<void> {
  const extContent =
    remoteFiles[REMOTE_EXTENSIONS_GIST_FILE] ??
    remoteFiles[LEGACY_REMOTE_EXTENSIONS_GIST_FILE] ??
    remoteFiles[extensionListSyncKey()] ??
    remoteFiles["grokbuild-user/extensions.json"] ??
    remoteFiles["cursor-user/extensions.json"];
  if (!extContent) {
    return;
  }
  let parsed: ReturnType<typeof parseExtensionEntriesDetailed>;
  try {
    parsed = parseExtensionEntriesDetailed(JSON.parse(extContent) as unknown);
  } catch {
    return;
  }
  if (parsed === undefined) {
    return;
  }
  // Only cache complete lists: a partial cache could later be read back
  // as if it were the authoritative remote set.
  if (parsed.complete) {
    await cacheLastRemoteExtensions(context, parsed.entries);
  } else {
    // Invalidate any previous cache: a stale authoritative-looking list
    // must not survive a newer incomplete parse.
    await clearLastRemoteExtensions(context).catch(() => undefined);
    safeLog(
      logger,
      `[${new Date().toISOString()}] Remote extension list parsed incompletely; not caching it`
    );
  }
  await syncExtensionsFromRemoteEntries(parsed.entries, logger, {
    complete: parsed.complete,
  });
}
