export {
  LAST_REMOTE_EXTENSIONS_STATE_KEY,
  cacheLastRemoteExtensions,
  clearLastRemoteExtensions,
  isInstallCandidateExtensionId,
  isLikelyProductBuiltinId,
  isPublisherAllowed,
  isSyncableExtension,
  isValidMarketplaceExtensionId,
  parseExtensionEntries,
  parseRemoteExtensionsFileContent,
  readLastRemoteExtensions,
  type ExtensionEntry,
  type ExtensionSyncLogger,
} from "./extension-entries.js";
export {
  ensureExtensionsJsonOnDisk,
  entriesFromExtensionManifest,
  findExtraExtensions,
  findMissingExtensions,
  generateExtensionsJson,
  generateResolvedExtensionsJson,
  listSyncableExtensionEntries,
  mergeInstalledExtensionEntries,
  prepareExtensionsJsonForSync,
  readInstalledExtensionManifest,
  writeExtensionsFile,
} from "./extension-manifest.js";
export {
  promptAndInstallMissingExtensions,
  syncExtensionsFromRemoteEntries,
  syncExtensionsFromRemoteFiles,
} from "./extension-install.js";
