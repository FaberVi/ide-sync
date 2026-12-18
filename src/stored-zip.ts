/** ZIP general-purpose bit 11: file names are UTF-8. */
const ZIP_UTF8_FLAG = 0x800;

export type PackedFile = {
  zipPath: string;
  data: Buffer;
  mtimeMs: number;
  /** POSIX mode (with file-type bits) preserved into external attributes. */
  mode?: number;
};

function assertSafeZipPath(zipPath: string): void {
  if (
    zipPath.length === 0 ||
    zipPath.startsWith("/") ||
    zipPath.includes("\\") ||
    /^[A-Za-z]:/.test(zipPath) ||
    /^[/\\]{2}/.test(zipPath) ||
    /[\u0000-\u001f\u007f]/.test(zipPath) ||
    zipPath
      .split("/")
      .some(
        (seg) =>
          seg === "" || seg === "." || seg === ".." || /[. ]+$/.test(seg)
      )
  ) {
    throw new Error(`Unsafe ZIP entry path: ${zipPath}`);
  }
}

/**
 * Sanitize a POSIX mode for ZIP external attributes: force regular-file
 * type bits, strip group/other write bits, and synthesize sane defaults
 * when the source carried no meaningful Unix bits (e.g. Windows stat
 * reporting 0o100666 for everything).
 */
function sanitizedZipMode(mode: number | undefined): number {
  if (mode === undefined) {
    return (0o100644 << 16) >>> 0;
  }
  const typeBits = mode & 0o170000;
  if (typeBits !== 0 && typeBits !== 0o100000 && typeBits !== 0o040000) {
    throw new Error(`Refusing non-regular ZIP entry mode: ${mode.toString(8)}`);
  }
  let perm = mode & 0o777;
  perm &= ~0o022;
  if (perm === 0) {
    perm = 0o644;
  }
  return (((0o100000 | perm) & 0xffff) << 16) >>> 0;
}

export function writeStoredZip(files: readonly PackedFile[]): Buffer {
  if (files.length >= 0xffff) {
    throw new Error(`Too many files for stored ZIP: ${files.length}`);
  }
  const seenPaths = new Set<string>();
  let runningOffset = 0;
  let centralSize = 0;
  for (const file of files) {
    assertSafeZipPath(file.zipPath);
    // Normalized duplicate key: case-folded (Windows/macOS extractors are
    // case-insensitive) so case variants cannot smuggle second writers.
    const normalizedKey = file.zipPath.toLowerCase();
    if (seenPaths.has(normalizedKey)) {
      throw new Error(`Duplicate ZIP entry path: ${file.zipPath}`);
    }
    seenPaths.add(normalizedKey);
    sanitizedZipMode(file.mode);
    const nameLength = Buffer.byteLength(file.zipPath, "utf-8");
    if (
      file.data.length >= 0xffffffff ||
      nameLength > 0xffff ||
      runningOffset >= 0xffffffff
    ) {
      throw new Error(`Stored ZIP entry too large: ${file.zipPath}`);
    }
    runningOffset += 30 + nameLength + file.data.length;
    centralSize += 46 + nameLength;
  }
  if (runningOffset >= 0xffffffff || centralSize >= 0xffffffff) {
    throw new Error("Stored ZIP archive too large");
  }
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.zipPath, "utf-8");
    const crc = crc32(file.data);
    const epoch = Date.UTC(1980, 0, 1);
    const ms =
      Number.isFinite(file.mtimeMs) && file.mtimeMs > 0
        ? Math.min(file.mtimeMs, Date.UTC(2100, 0, 1))
        : epoch;
    let date = new Date(ms);
    if (Number.isNaN(date.getTime())) {
      date = new Date(epoch);
    }
    const dosTime =
      (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2);
    const dosDate =
      ((Math.min(2107, Math.max(1980, date.getUTCFullYear())) - 1980) << 9) |
      ((date.getUTCMonth() + 1) << 5) |
      date.getUTCDate();
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(file.data.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, file.data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    // Version made by: low byte = ZIP version, high byte = host OS
    // (3 = Unix; external attributes always carry sanitized POSIX modes).
    central.writeUInt16LE(20 | (3 << 8), 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(file.data.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(sanitizedZipMode(file.mode), 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + file.data.length;
  }
  const centralDir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralDir, end]);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}
