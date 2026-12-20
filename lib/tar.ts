/**
 * A minimal reader for uncompressed `.tar` archives (ustar/GNU/PAX headers).
 * The client lists and extracts entries from it; `.zip`/`.jar`/`.vsix` go
 * through JSZip instead. Only the first 512-byte header block per entry is
 * parsed — file data is sliced by offset while the header is read, so a
 * multi-megabyte tarball costs no extra copies until an entry is chosen.
 */

export interface TarEntry {
  /** Archive-relative path, `/` separated. */
  path: string;
  /** File size in bytes (0 for directories and links). */
  size: number;
  kind: "file" | "directory" | "symlink" | "other";
  /** Modification time in milliseconds since the epoch. */
  mtime: number;
}

function readString(bytes: Uint8Array, start: number, length: number): string {
  let end = start;
  const limit = Math.min(bytes.length, start + length);
  while (end < limit && bytes[end] !== 0) end += 1;
  return new TextDecoder("utf-8").decode(bytes.subarray(start, end));
}

function readOctal(bytes: Uint8Array, start: number, length: number): number {
  const text = readString(bytes, start, length).trim();
  if (text === "") return 0;
  const value = Number.parseInt(text, 8);
  return Number.isFinite(value) ? value : 0;
}

function isZeroBlock(bytes: Uint8Array, start: number): boolean {
  for (let index = 0; index < 512; index += 1) {
    if (bytes[start + index] !== 0) return false;
  }
  return true;
}

function normalizeEntryPath(raw: string): string | null {
  const trimmed = raw.replace(/^\.\//, "").replace(/^\/+/, "");
  if (trimmed === "" || trimmed === ".") return null;
  const segments: string[] = [];
  for (const segment of trimmed.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return null;
    segments.push(segment);
  }
  return segments.length === 0 ? null : segments.join("/");
}

export interface ParsedTar {
  entries: TarEntry[];
  /** Raw file bytes per accepted entry path. */
  read: (path: string) => Uint8Array | null;
}

export function parseTar(bytes: Uint8Array): ParsedTar {
  const files = new Map<string, { start: number; size: number }>();
  const entries: TarEntry[] = [];
  let offset = 0;
  let longName: string | null = null;
  while (offset + 512 <= bytes.length) {
    if (isZeroBlock(bytes, offset)) break;
    const nameField = readString(bytes, offset, 100);
    const size = readOctal(bytes, offset + 124, 12);
    const mtimeSeconds = readOctal(bytes, offset + 136, 12);
    const typeFlag = String.fromCharCode(bytes[offset + 156] || 0x30);
    const prefix = readString(bytes, offset + 345, 155);
    const magic = readString(bytes, offset + 257, 5);
    const fullName = longName ?? (prefix !== "" && magic.startsWith("ustar") ? `${prefix}/${nameField}` : nameField);
    longName = null;
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) break;
    if (typeFlag === "L" || typeFlag === "K") {
      // GNU long name (L) or long link (K): the payload is the next entry's name.
      if (typeFlag === "L") longName = readString(bytes, dataStart, Math.min(size, 4096));
      offset = dataStart + Math.ceil(size / 512) * 512;
      continue;
    }
    const normalized = normalizeEntryPath(fullName);
    if (normalized !== null) {
      const kind: TarEntry["kind"] =
        typeFlag === "5"
          ? "directory"
          : typeFlag === "2"
            ? "symlink"
            : typeFlag === "0" || typeFlag === "\0" || typeFlag === ""
              ? "file"
              : "other";
      if (kind === "file") files.set(normalized, { start: dataStart, size });
      entries.push({
        path: kind === "directory" ? `${normalized}/` : normalized,
        size: kind === "file" ? size : 0,
        kind,
        mtime: mtimeSeconds * 1000,
      });
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return {
    entries,
    read(path: string): Uint8Array | null {
      const entry = files.get(path.replace(/\/$/, ""));
      return entry === undefined ? null : bytes.slice(entry.start, entry.start + entry.size);
    },
  };
}
