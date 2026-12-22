import * as fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { getLogger } from "./diagnostics.js";
import type { ExtensionEntry } from "./extensions.js";
import { writeStoredZip, type PackedFile } from "./stored-zip.js";

/** Logging must never abort pack/prune per-entry isolation. */
function logSafely(message: string): void {
  try {
    getLogger().appendLine(message);
  } catch {
    // Best-effort only.
  }
}

/** Same cap as `vsix/**` in the sync file scan. */
const MAX_PRIVATE_VSIX_BYTES = 50 * 1024 * 1024;

const EXTENSION_ID_RE =
  /^[A-Za-z0-9][A-Za-z0-9_-]*\.[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function privateExtensionPackageKey(id: string, version: string): string {
  const safeVersion = version.replace(/[^A-Za-z0-9._-]/g, "_");
  return `vsix/${id}-${safeVersion}.vsix`;
}

const PRIVATE_VSIX_HOST_PREFIXES = [
  "grokbuild-user/",
  "cursor-user/",
  "devin-ide/",
  "antigravity-user/",
] as const;

const PRIVATE_VSIX_FILE_RE =
  /^([A-Za-z0-9][A-Za-z0-9_-]*\.[A-Za-z0-9][A-Za-z0-9_-]*)-(\d+\.\d+\.\d+.*)\.vsix$/;

/** Host-prefixed private package key, or undefined when the name is not `<id>-<semver>.vsix`. */
export function parsePrivateVsixSyncKey(
  key: string
): { prefix: string; id: string; version: string } | undefined {
  for (const prefix of PRIVATE_VSIX_HOST_PREFIXES) {
    const head = `${prefix}vsix/`;
    if (!key.startsWith(head)) {
      continue;
    }
    const name = key.slice(head.length);
    if (!name || name.includes("/")) {
      return undefined;
    }
    const match = PRIVATE_VSIX_FILE_RE.exec(name);
    if (!match || !EXTENSION_ID_RE.test(match[1] ?? "")) {
      return undefined;
    }
    return { prefix, id: match[1]!, version: match[2]! };
  }
  return undefined;
}

/**
 * True when a leftover backup still holds an older/other package of an
 * extension whose current `.vsix` is already on this machine. Pull restores
 * that leftover package, then pack/prune deletes it because the installed
 * version differs. The leftover Push guard must not treat that prune as an
 * unrestored backup.
 */
export function leftoverPrivateVsixReplacedLocally(
  leftoverKey: string,
  localKeys: ReadonlySet<string>
): boolean {
  const leftover = parsePrivateVsixSyncKey(leftoverKey);
  if (!leftover) {
    return false;
  }
  for (const localKey of localKeys) {
    if (localKey === leftoverKey) {
      continue;
    }
    const local = parsePrivateVsixSyncKey(localKey);
    if (local && local.prefix === leftover.prefix && local.id === leftover.id) {
      return true;
    }
  }
  return false;
}

/** Gallery entries stay id + version + source. VSIX entries also name the synced package. */
export function annotateExtensionPackages(
  entries: readonly ExtensionEntry[]
): ExtensionEntry[] {
  return entries.map((entry) => {
    if (entry.source === "vsix") {
      return {
        id: entry.id,
        version: entry.version,
        source: "vsix",
        package: privateExtensionPackageKey(entry.id, entry.version),
      };
    }
    if (entry.source === "gallery") {
      return { id: entry.id, version: entry.version, source: "gallery" };
    }
    return { id: entry.id, version: entry.version };
  });
}

type PrivateInstall = {
  id: string;
  version: string;
  folder: string;
};

/**
 * Writes a `.vsix` under Cursor User for every extension installed from a
 * local package (`metadata.source === "vsix"`). Gallery installs are not copied.
 * Returns the number of packages written.
 */
export async function syncPrivateExtensionPackages(
  cursorUser: string,
  dotCursor: string
): Promise<number> {
  const installs = await readPrivateInstalls(dotCursor);
  let written = 0;
  for (const install of installs) {
    const relative = privateExtensionPackageKey(install.id, install.version);
    const destination = path.join(cursorUser, ...relative.split("/"));
    try {
      const didWrite = await writePrivateVsix(install, destination);
      if (didWrite) {
        written += 1;
      }
    } catch (err) {
      // One failing install must not abort packing the remaining ones or
      // skip superseded-package pruning; its stale destination goes too.
      logSafely(
        `[${new Date().toISOString()}] Skipping private extension ${install.id}: pack failed: ${err instanceof Error ? err.message : String(err)}`
      );
      await fs.rm(destination, { force: true }).catch(() => undefined);
    }
  }
  await pruneSupersededPrivateVsixFiles(cursorUser, installs);
  return written;
}

/**
 * Relative `vsix/…` paths that would exist and stay under the 50MB cap
 * after {@link syncPrivateExtensionPackages}, without writing or deleting.
 * A packable install whose existing archive is already valid, newer than
 * its sources, and over the cap is omitted: pack would leave it in place
 * and enumeration would skip it.
 */
export async function predictCountablePrivateVsixRelatives(
  packageRoot: string,
  extensionsRoot: string
): Promise<string[]> {
  const installs = await readPrivateInstalls(extensionsRoot);
  const vsixDir = path.join(packageRoot, "vsix");
  let names: string[] = [];
  try {
    names = await fs.readdir(vsixDir);
  } catch {
    names = [];
  }
  const present = new Set<string>();
  const removed = new Set<string>();
  for (const install of installs) {
    const relative = privateExtensionPackageKey(install.id, install.version);
    const destination = path.join(packageRoot, ...relative.split("/"));
    if (await privateVsixWouldBeCounted(install, destination)) {
      present.add(relative);
    } else {
      removed.add(relative);
    }
  }
  const expected = new Set(
    installs.map((install) =>
      path.basename(privateExtensionPackageKey(install.id, install.version))
    )
  );
  for (const name of names) {
    if (!name.endsWith(".vsix") || expected.has(name)) {
      continue;
    }
    for (const install of installs) {
      const prefix = `${install.id}-`;
      if (!name.startsWith(prefix)) {
        continue;
      }
      const remainder = name.slice(prefix.length);
      if (!/^\d+\.\d+\.\d+/.test(remainder)) {
        continue;
      }
      removed.add(`vsix/${name}`);
      break;
    }
  }
  for (const name of names) {
    if (!name.endsWith(".vsix")) {
      continue;
    }
    const relative = `vsix/${name}`;
    if (removed.has(relative) || present.has(relative)) {
      continue;
    }
    try {
      const st = await fs.lstat(path.join(vsixDir, name));
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_PRIVATE_VSIX_BYTES) {
        continue;
      }
      present.add(relative);
    } catch {
      // Vanished between listing and stat: pack would not publish it.
    }
  }
  return [...present].sort();
}

/** True when pack would leave a countable archive for this install. */
async function privateVsixWouldBeCounted(
  install: PrivateInstall,
  destination: string
): Promise<boolean> {
  const listed: ListedFile[] = [];
  let withinLimit = false;
  try {
    withinLimit = await listExtensionFiles(install.folder, "extension", listed, { total: 0 });
  } catch {
    return false;
  }
  if (!withinLimit || listed.length === 0 || listed.length > 0xfffc) {
    return false;
  }
  const newest = listed.reduce((max, file) => Math.max(max, file.mtimeMs), 0);
  try {
    const existing = await fs.stat(destination);
    if (
      existing.isFile() &&
      existing.mtimeMs >= newest &&
      existing.size > 0 &&
      (await looksLikeValidZipArchive(destination))
    ) {
      return existing.size <= MAX_PRIVATE_VSIX_BYTES;
    }
  } catch {
    // Missing archive: pack would write one from sources already under the cap.
  }
  return true;
}

/**
 * Deletes `.vsix` files of superseded versions of an installed extension id.
 * Only ids in `installs` are considered: packages of uninstalled extensions
 * are left alone. The remainder after the `<id>-` prefix must start with a
 * semver core (`x.y.z`): id parts never contain dots, so a different extension
 * whose id merely extends this one (e.g. `a.b` vs `a.b-extra` or `a.b-2nd`)
 * can never produce that shape and stays untouched.
 */
export async function pruneSupersededPrivateVsixFiles(
  cursorUser: string,
  installs: readonly PrivateInstall[]
): Promise<number> {
  if (installs.length === 0) {
    return 0;
  }
  const vsixDir = path.join(cursorUser, "vsix");
  let names: string[];
  try {
    names = await fs.readdir(vsixDir);
  } catch {
    return 0;
  }
  const expected = new Set(
    installs.map((install) => path.basename(privateExtensionPackageKey(install.id, install.version)))
  );
  let pruned = 0;
  for (const name of names) {
    if (!name.endsWith(".vsix") || expected.has(name)) {
      continue;
    }
    for (const install of installs) {
      const prefix = `${install.id}-`;
      if (!name.startsWith(prefix)) {
        continue;
      }
      const remainder = name.slice(prefix.length);
      if (!/^\d+\.\d+\.\d+/.test(remainder)) {
        continue;
      }
      try {
        await fs.rm(path.join(vsixDir, name), { force: true });
        pruned += 1;
        logSafely(
          `[${new Date().toISOString()}] Pruned superseded private extension package ${name}`
        );
      } catch (err) {
        logSafely(
          `[${new Date().toISOString()}] Could not prune superseded package ${name}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      break;
    }
  }
  return pruned;
}

async function readPrivateInstalls(dotCursor: string): Promise<PrivateInstall[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(
      await fs.readFile(path.join(dotCursor, "extensions", "extensions.json"), "utf-8")
    );
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) {
    return [];
  }
  const installs: PrivateInstall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const record = item as {
      identifier?: { id?: unknown };
      version?: unknown;
      relativeLocation?: unknown;
      metadata?: { source?: unknown; isBuiltin?: unknown };
    };
    if (record.metadata?.isBuiltin === true || record.metadata?.source !== "vsix") {
      continue;
    }
    const id = record.identifier?.id;
    const version = record.version;
    const location = record.relativeLocation;
    if (typeof id !== "string" || !EXTENSION_ID_RE.test(id)) {
      continue;
    }
    if (typeof version !== "string" || version.length === 0) {
      continue;
    }
    if (typeof location !== "string" || !isSafeExtensionFolder(location)) {
      logSafely(
        `[${new Date().toISOString()}] Skipping private extension ${id}: installed folder is missing or not a single directory name`
      );
      continue;
    }
    installs.push({
      id,
      version,
      folder: path.join(dotCursor, "extensions", location),
    });
  }
  return installs;
}

function isSafeExtensionFolder(location: string): boolean {
  if (location.includes("..") || location.includes("/") || location.includes("\\")) {
    return false;
  }
  return location.length > 0 && location !== "." && location !== "..";
}

async function looksLikeValidZipArchive(absPath: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(absPath, "r");
    const st = await handle.stat();
    if (!st.isFile() || st.size < 22) {
      return false;
    }
    const head = Buffer.alloc(4);
    await handle.read(head, 0, 4, 0);
    if (!(head[0] === 0x50 && head[1] === 0x4b && head[2] === 3 && head[3] === 4)) {
      return false;
    }
    const tailLength = Math.min(st.size, 66000);
    const tail = Buffer.alloc(tailLength);
    await handle.read(tail, 0, tailLength, st.size - tailLength);
    const eocdAt = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocdAt < 0 || tail.length - eocdAt < 22) {
      return false;
    }
    // Validate the central directory itself (count + bounds + signature),
    // not just head/tail markers: a corrupt or wrong-content zip with a
    // fresh mtime must be repacked, not trusted forever.
    const totalEntries = tail.readUInt16LE(eocdAt + 10);
    const cdSize = tail.readUInt32LE(eocdAt + 12);
    const cdOffset = tail.readUInt32LE(eocdAt + 16);
    const eocdAbsPos = st.size - tailLength + eocdAt;
    if (totalEntries === 0 || cdOffset + cdSize > eocdAbsPos) {
      return false;
    }
    const cdHead = Buffer.alloc(4);
    await handle.read(cdHead, 0, 4, cdOffset);
    return cdHead[0] === 0x50 && cdHead[1] === 0x4b && cdHead[2] === 1 && cdHead[3] === 2;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function writePrivateVsix(
  install: PrivateInstall,
  destination: string
): Promise<boolean> {
  // On any pack failure the destination must not survive: a stale archive
  // for the same id+version would otherwise be kept by pruning and trusted
  // by the existence check when generating extensions.json.
  const removeDestination = async (): Promise<void> => {
    await fs.rm(destination, { force: true }).catch(() => undefined);
  };
  const listed: ListedFile[] = [];
  try {
    const withinLimit = await listExtensionFiles(install.folder, "extension", listed, {
      total: 0,
    });
    if (!withinLimit) {
      logSafely(
        `[${new Date().toISOString()}] Skipping private extension ${install.id}: package is over the ${MAX_PRIVATE_VSIX_BYTES} byte sync limit`
      );
      await removeDestination();
      return false;
    }
  } catch (err) {
    logSafely(
      `[${new Date().toISOString()}] Could not read private extension ${install.id}: ${err instanceof Error ? err.message : String(err)}`
    );
    await removeDestination();
    return false;
  }
  if (listed.length === 0) {
    await removeDestination();
    return false;
  }
  // buildStoredZip prepends [Content_Types].xml + extension.vsixmanifest.
  if (listed.length > 0xfffc) {
    logSafely(
      `[${new Date().toISOString()}] Skipping private extension ${install.id}: too many files to pack (${listed.length})`
    );
    await removeDestination();
    return false;
  }
  const newest = listed.reduce((max, file) => Math.max(max, file.mtimeMs), 0);
  try {
    const existing = await fs.stat(destination);
    if (existing.mtimeMs >= newest && existing.size > 0) {
      if (await looksLikeValidZipArchive(destination)) {
        return false;
      }
      logSafely(
        `[${new Date().toISOString()}] Repacking private extension ${install.id}: existing package is not a readable archive`
      );
    }
  } catch {
    // Missing package — write below.
  }

  const files: PackedFile[] = [];
  for (const file of listed) {
    files.push({
      zipPath: file.zipPath,
      data: await fs.readFile(file.abs),
      mtimeMs: file.mtimeMs,
      mode: file.mode,
    });
  }
  files.sort((a, b) => a.zipPath.localeCompare(b.zipPath, "en"));
  let archive: Buffer;
  try {
    archive = buildStoredZip(install, files);
  } catch (err) {
    logSafely(
      `[${new Date().toISOString()}] Skipping private extension ${install.id}: packed archive failed: ${err instanceof Error ? err.message : String(err)}`
    );
    await removeDestination();
    return false;
  }
  const temporary = path.join(
    os.tmpdir(),
    `ide-sync-${install.id}-${process.pid}-${Date.now()}-${randomUUID()}.vsix.tmp`
  );
  try {
    await fs.writeFile(temporary, archive, { flag: "wx" });
    const written = await fs.stat(temporary);
    if (written.size > MAX_PRIVATE_VSIX_BYTES) {
      logSafely(
        `[${new Date().toISOString()}] Skipping private extension ${install.id}: packed file is ${written.size} bytes, over the ${MAX_PRIVATE_VSIX_BYTES} byte sync limit`
      );
      await removeDestination();
      return false;
    }
    await fs.mkdir(path.dirname(destination), { recursive: true });
    try {
      await fs.rename(temporary, destination);
    } catch {
      // Cross-device fallback: stage beside the destination and rename, so
      // an interrupted copy never truncates the destination in place.
      const staged = `${destination}.tmp-${process.pid}`;
      try {
        await fs.copyFile(temporary, staged);
        await fs.rename(staged, destination);
      } finally {
        await fs.rm(staged, { force: true }).catch(() => undefined);
      }
    }
    return true;
  } finally {
    // Guarded: a locked temp (AV/indexer) must not override the successful
    // install above or make the caller delete the good destination.
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

type ListedFile = {
  abs: string;
  zipPath: string;
  mtimeMs: number;
  mode: number;
};

async function listExtensionFiles(
  dir: string,
  zipDir: string,
  listed: ListedFile[],
  budget: { total: number }
): Promise<boolean> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.name === ".git") {
      continue;
    }
    const abs = path.join(dir, entry.name);
    const zipPath = `${zipDir}/${entry.name}`;
    if (entry.isDirectory()) {
      const ok = await listExtensionFiles(abs, zipPath, listed, budget);
      if (!ok) {
        return false;
      }
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    const stat = await fs.stat(abs);
    budget.total += stat.size;
    if (budget.total > MAX_PRIVATE_VSIX_BYTES) {
      return false;
    }
    listed.push({ abs, zipPath, mtimeMs: stat.mtimeMs, mode: stat.mode });
  }
  return true;
}

function buildStoredZip(install: PrivateInstall, files: readonly PackedFile[]): Buffer {
  const [publisher, name] = install.id.split(".");
  const manifest = Buffer.from(vsixManifest(publisher ?? install.id, name ?? install.id, install.version), "utf-8");
  const contentTypes = Buffer.from(contentTypesXml(files), "utf-8");
  const payload: PackedFile[] = [
    { zipPath: "[Content_Types].xml", data: contentTypes, mtimeMs: 0 },
    { zipPath: "extension.vsixmanifest", data: manifest, mtimeMs: 0 },
    ...files,
  ];
  return writeStoredZip(payload);
}

function vsixManifest(publisher: string, name: string, version: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xmlEscape(name)}" Version="${xmlEscape(version)}" Publisher="${xmlEscape(publisher)}" />
    <DisplayName>${xmlEscape(name)}</DisplayName>
    <Description>Synced local extension package</Description>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
`;
}

function contentTypeForExtension(ext: string): string {
  if (ext === "json") {
    return "application/json";
  }
  if (ext === "xml" || ext === "vsixmanifest") {
    return "text/xml";
  }
  return "application/octet-stream";
}

function contentTypesXml(files: readonly PackedFile[]): string {
  const defaults = new Set<string>(["vsixmanifest", "xml", "json"]);
  const overrides: string[] = [];
  for (const file of files) {
    const base = file.zipPath.split("/").pop() ?? "";
    const dot = base.lastIndexOf(".");
    if (dot <= 0 || dot === base.length - 1) {
      overrides.push(
        `  <Override PartName="/${xmlEscape(file.zipPath)}" ContentType="application/octet-stream" />`
      );
      continue;
    }
    defaults.add(base.slice(dot + 1).toLowerCase());
  }
  const defaultLines = [...defaults]
    .sort()
    .map(
      (ext) =>
        `  <Default Extension="${xmlEscape(ext)}" ContentType="${contentTypeForExtension(ext)}" />`
    );
  return `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
${defaultLines.join("\n")}
${overrides.join("\n")}
</Types>
`;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
