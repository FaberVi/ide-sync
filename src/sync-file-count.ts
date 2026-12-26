import * as fs from "node:fs/promises";
import { minimatch } from "minimatch";
import { predictCountablePrivateVsixRelatives } from "./extension-packages.js";
import {
  activeHostKind,
  enumerateActiveHostWithCompleteness,
  extensionListAbsolutePath,
  extensionListSyncKey,
  privateVsixRoot,
} from "./host-profile.js";
import { readSyncSetting } from "./ide-config.js";
import { isExcludedSyncKey, resolveSyncRoots } from "./paths.js";
import { agentStoreIsCanonicalSkillsRoot } from "./agent-store.js";
import { listVacantSkillRestoreKeys } from "./restore-vacant-skill-folders.js";
import { predictSkillForgeSyncDelta } from "./skill-artifacts-migrate.js";

export interface CountFilesAsNextPushOptions {
  /** Local clone. Vacant skill refill is predicted only when both are set. */
  clonePath?: string;
  basePath?: string;
}

/**
 * How many files the next Push would write (`writtenKeys`), including private
 * VSIX packages, vacant skill files, and on Grok Build the skill-forge
 * result. Does not pack, refill, or migrate.
 */
export async function countFilesAsNextPushWould(
  options: CountFilesAsNextPushOptions = {}
): Promise<number> {
  // One roots snapshot for enumeration AND the forge prediction:
  // resolving twice could flip the canonical skills verdict between
  // them and count a delta Push would apply oppositely.
  const roots = resolveSyncRoots();
  const enumeration = await enumerateActiveHostWithCompleteness(roots);
  const keys = new Set(enumeration.entries.map((entry) => entry.relativeSyncKey));
  await applyPrivateVsixPrediction(keys);
  await applyExtensionsJsonPrediction(keys);
  // Mirror the real push order: migration runs before the vacant refill,
  // so a vacant skill that migration would fill is no longer vacant when
  // the refill decision happens — predicting both would double-count it.
  const forgeFilledSkillPrefixes = new Set<string>();
  if (activeHostKind() === "cursor") {
    await applySkillForgePrediction(keys, forgeFilledSkillPrefixes, roots);
  }
  if (options.clonePath && options.basePath) {
    await applyVacantSkillPrediction(
      keys,
      options.clonePath,
      options.basePath,
      forgeFilledSkillPrefixes
    );
  }
  return keys.size;
}

async function applyPrivateVsixPrediction(keys: Set<string>): Promise<void> {
  try {
    const { packageRoot, extensionsRoot } = privateVsixRoot();
    const relatives = await predictCountablePrivateVsixRelatives(
      packageRoot,
      extensionsRoot
    );
    const hostPrefix = extensionListSyncKey().replace(/extensions\.json$/, "");
    const vsixPrefix = `${hostPrefix}vsix/`;
    const predicted = new Set(relatives.map((relative) => `${hostPrefix}${relative}`));
    for (const key of [...keys]) {
      if (
        key.startsWith(vsixPrefix) &&
        key.toLowerCase().endsWith(".vsix") &&
        !predicted.has(key)
      ) {
        keys.delete(key);
      }
    }
    for (const key of predicted) {
      keys.add(key);
    }
  } catch {
    // Unreadable extension layout: keep the files enumeration already saw.
  }
}

async function applyExtensionsJsonPrediction(keys: Set<string>): Promise<void> {
  let syncKey: string;
  let absolutePath: string;
  try {
    syncKey = extensionListSyncKey();
    absolutePath = extensionListAbsolutePath();
  } catch {
    return;
  }
  if (keys.has(syncKey)) {
    return;
  }
  const globs = readSyncSetting<string[]>("excludeGlobs") ?? [];
  if (
    globs.some((glob) =>
      minimatch("extensions.json", glob, {
        dot: true,
        nocase: process.platform === "win32",
      })
    )
  ) {
    return;
  }
  const maxBytes = (readSyncSetting<number>("maxFileSizeKB") ?? 512) * 1024;
  try {
    const st = await fs.stat(absolutePath);
    // Push rewrites an oversized list into a small extensions.json, which
    // the following enumeration then includes.
    if (st.isFile() && st.size > maxBytes) {
      keys.add(syncKey);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      keys.add(syncKey);
    }
  }
}

async function applyVacantSkillPrediction(
  keys: Set<string>,
  clonePath: string,
  basePath: string,
  forgeFilledSkillPrefixes?: ReadonlySet<string>
): Promise<void> {
  try {
    const restored = await listVacantSkillRestoreKeys({ clonePath, basePath });
    for (const key of restored) {
      if (forgeFilledSkillPrefixes && forgeFilledSkillPrefixes.size > 0) {
        // Sync keys look like `dot-cursor/skills/<name>/…`: skip skills the
        // migration would fill, because the refill then leaves them alone.
        const parts = key.split("/");
        const skillsAt = parts.indexOf("skills");
        if (
          skillsAt >= 0 &&
          parts.length > skillsAt + 2 &&
          forgeFilledSkillPrefixes.has(parts.slice(skillsAt, skillsAt + 2).join("/"))
        ) {
          continue;
        }
      }
      keys.add(key);
    }
  } catch {
    // Clone unreadable: refill would not run, so leave the live count.
  }
}

async function applySkillForgePrediction(
  keys: Set<string>,
  forgeFilledSkillPrefixes: Set<string> | undefined,
  roots: ReturnType<typeof resolveSyncRoots>
): Promise<void> {
  let dotCursor: string;
  try {
    // The explicit flag alone under-detects: canonicality is also the
    // folder-aware verdict agentStoreIsCanonicalSkillsRoot computes,
    // and a blocked store reads no shadow skills either. In both cases
    // skill-artifact migration on ~/.cursor (the shadow) never reaches
    // the sync keys enumeration/Push read.
    if (roots.agentStoreBlocked || agentStoreIsCanonicalSkillsRoot(roots)) {
      return;
    }
    dotCursor = roots.dotCursor;
  } catch {
    return;
  }
  let delta: Awaited<ReturnType<typeof predictSkillForgeSyncDelta>>;
  try {
    delta = await predictSkillForgeSyncDelta(dotCursor);
  } catch {
    return;
  }
  for (const prefix of delta.removedRelativePrefixes) {
    const syncPrefix = `dot-grokbuild/${prefix.replace(/\/$/, "")}/`;
    for (const key of [...keys]) {
      if (key.startsWith(syncPrefix)) {
        keys.delete(key);
      }
    }
  }
  const maxBytes = (readSyncSetting<number>("maxFileSizeKB") ?? 512) * 1024;
  for (const file of delta.added) {
    // Migration copies to disk regardless of sync-key filtering, so even an
    // excluded or oversized merge fills the once-vacant skill directory.
    forgeFilledSkillPrefixes?.add(file.relativePath.split("/").slice(0, 2).join("/"));
    const syncKey = `dot-grokbuild/${file.relativePath}`;
    if (keys.has(syncKey) || isExcludedSyncKey(syncKey)) {
      continue;
    }
    try {
      const st = await fs.lstat(file.sourceAbs);
      if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) {
        continue;
      }
    } catch {
      continue;
    }
    keys.add(syncKey);
  }
}
