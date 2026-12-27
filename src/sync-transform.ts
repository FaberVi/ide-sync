import type { SyncRoots } from "./paths.js";
import { excludeJsonKeysForSyncKey, stripExcludedJsonKeys } from "./json-key-filter.js";
import {
  canonicalizeMachinePaths,
  localizeMachinePaths,
  type FileIoProbe,
  type MachineAdaptDiagnostics,
} from "./sync-machine-adapt.js";

/** Bytes used for checksum comparison and for writing into the sync clone. */
export function transformForSyncRepository(
  buf: Buffer,
  syncKey: string,
  options?: { roots?: SyncRoots; cloneBuf?: Buffer; probe?: FileIoProbe; platform?: NodeJS.Platform }
): Buffer {
  const stripped = stripExcludedJsonKeys(buf, excludeJsonKeysForSyncKey(syncKey));
  return canonicalizeMachinePaths(stripped, syncKey, options?.roots, {
    cloneBuf: options?.cloneBuf,
    probe: options?.probe,
    platform: options?.platform,
  });
}

/** Apply portable/foreign path adaptation when writing clone bytes locally. */
export function transformForLocalMachine(
  buf: Buffer,
  syncKey: string,
  roots?: SyncRoots,
  options?: { probe?: FileIoProbe; platform?: NodeJS.Platform }
): { buf: Buffer; diagnostics: MachineAdaptDiagnostics } {
  return localizeMachinePaths(buf, syncKey, roots, {
    probe: options?.probe,
    platform: options?.platform,
  });
}