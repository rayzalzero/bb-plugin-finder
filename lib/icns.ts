/**
 * A small reader for Apple `.icns` icon sets: a header, then a sequence of
 * four-byte-type + four-byte-length entries. Modern entries are PNG; older
 * ones store RLE-compressed RGB(A) channels plus a mask entry. This decodes
 * both into data URLs so the viewer can list every size in the file.
 */

export interface IcnsIcon {
  id: string;
  /** The four-character entry type, e.g. `ic09`. */
  type: string;
  /** Square edge length in pixels. */
  size: number;
  label: string;
  dataUrl: string;
}

interface IcnsEntry {
  type: string;
  data: Uint8Array;
}

const META: Record<string, { size: number; label?: string }> = {
  icp4: { size: 16 },
  icp5: { size: 32 },
  icp6: { size: 64 },
  ic07: { size: 128 },
  ic08: { size: 256 },
  ic09: { size: 512 },
  ic10: { size: 1024 },
  ic11: { size: 32, label: "16×16 @2x" },
  ic12: { size: 64, label: "32×32 @2x" },
  ic13: { size: 256, label: "128×128 @2x" },
  ic14: { size: 512, label: "256×256 @2x" },
  ic04: { size: 16 },
  ic05: { size: 32 },
  is32: { size: 16 },
  il32: { size: 32 },
  ih32: { size: 48 },
  it32: { size: 128 },
};

const MASK_TYPES = new Set(["s8mk", "l8mk", "h8mk", "t8mk"]);
const RGB_MASK: Record<string, string> = {
  is32: "s8mk",
  il32: "l8mk",
  ih32: "h8mk",
  it32: "t8mk",
};
const PNG_MASK: Record<string, { maskType: string; maskSize: number }> = {
  icp4: { maskType: "s8mk", maskSize: 16 },
  icp5: { maskType: "l8mk", maskSize: 32 },
  ic07: { maskType: "t8mk", maskSize: 128 },
  ic11: { maskType: "s8mk", maskSize: 16 },
  ic12: { maskType: "l8mk", maskSize: 32 },
  ic13: { maskType: "t8mk", maskSize: 128 },
};

const DISPLAY_ORDER = [
  "icp4", "icp5", "icp6", "ic07", "ic08", "ic09", "ic10",
  "ic11", "ic12", "ic13", "ic14", "ic04", "ic05",
  "is32", "il32", "ih32", "it32",
];

function isPng(data: Uint8Array): boolean {
  return (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  );
}

function pngColorType(data: Uint8Array): number | null {
  return isPng(data) && data.length >= 26 ? data[25] : null;
}

function parseEntries(bytes: Uint8Array): IcnsEntry[] {
  if (bytes.length < 8) throw new Error("Not an ICNS file (too short).");
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== "icns") throw new Error("Not an ICNS file (bad magic).");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fileLength = Math.min(view.getUint32(4, false), bytes.length);
  const entries: IcnsEntry[] = [];
  let pos = 8;
  while (pos + 8 <= fileLength) {
    const type = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const length = view.getUint32(pos + 4, false);
    if (length < 8 || pos + length > bytes.length) break;
    entries.push({ type, data: bytes.slice(pos + 8, pos + length) });
    pos += length;
  }
  if (entries.length === 0) throw new Error("ICNS file has no entries.");
  return entries;
}

/** Decode one RLE PackBits-like channel (the format Apple's icons use). */
function decodeChannel(
  data: Uint8Array,
  start: number,
  expectedLength: number,
): { channel: Uint8Array; nextPos: number } {
  const parts: Uint8Array[] = [];
  let pos = start;
  let produced = 0;
  while (produced < expectedLength && pos < data.length) {
    const header = data[pos];
    if (header >= 128) {
      const count = header - 125;
      const value = data[pos + 1] ?? 0;
      parts.push(new Uint8Array(count).fill(value));
      produced += count;
      pos += 2;
    } else {
      const count = header + 1;
      parts.push(data.slice(pos + 1, pos + 1 + count));
      produced += count;
      pos += 1 + count;
    }
  }
  const channel = new Uint8Array(expectedLength);
  let offset = 0;
  for (const part of parts) {
    const copy = Math.min(part.length, expectedLength - offset);
    channel.set(part.subarray(0, copy), offset);
    offset += copy;
  }
  return { channel, nextPos: pos };
}

function channels(
  data: Uint8Array,
  count: number,
  pixels: number,
  skipHeader: boolean,
): Uint8Array[] {
  let pos = skipHeader ? 4 : 0;
  const out: Uint8Array[] = [];
  for (let index = 0; index < count; index += 1) {
    const decoded = decodeChannel(data, pos, pixels);
    out.push(decoded.channel);
    pos = decoded.nextPos;
  }
  return out;
}

function rgbaDataUrl(rgba: Uint8ClampedArray, size: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("Could not create a 2D canvas.");
  const frame = new ImageData(size, size);
  frame.data.set(rgba);
  ctx.putImageData(frame, 0, 0);
  return canvas.toDataURL("image/png");
}

async function decodePngEntry(data: Uint8Array): Promise<string> {
  const blob = new Blob([data.slice()], { type: "image/png" });
  return await new Promise<string>((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext("2d");
      if (ctx === null) {
        URL.revokeObjectURL(url);
        reject(new Error("Could not create a 2D canvas."));
        return;
      }
      ctx.drawImage(image, 0, 0);
      const result = canvas.toDataURL("image/png");
      URL.revokeObjectURL(url);
      resolve(result);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      // Let the <img> read the PNG directly rather than failing the entry.
      resolve(`data:image/png;base64,${btoa(String.fromCharCode(...data.slice(0, 4096)))}`);
    };
    image.src = url;
  });
}

function maskPngAlpha(
  dataUrl: string,
  mask: Uint8Array,
  maskSize: number,
): Promise<string> {
  return new Promise<string>((resolve) => {
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext("2d");
      if (ctx === null) {
        resolve(dataUrl);
        return;
      }
      ctx.drawImage(image, 0, 0);
      const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const { width, height, data } = frame;
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const mx = Math.min(maskSize - 1, Math.floor((x * maskSize) / width));
          const my = Math.min(maskSize - 1, Math.floor((y * maskSize) / height));
          data[(y * width + x) * 4 + 3] = mask[my * maskSize + mx];
        }
      }
      ctx.putImageData(frame, 0, 0);
      resolve(canvas.toDataURL("image/png"));
    };
    image.onerror = () => resolve(dataUrl);
    image.src = dataUrl;
  });
}

function decodeArgb(data: Uint8Array, size: number): string {
  const pixels = size * size;
  const hasHeader = data.length >= 4 &&
    data[0] === 0x41 && data[1] === 0x52 && data[2] === 0x47 && data[3] === 0x42;
  const [a, r, g, b] = channels(data, 4, pixels, hasHeader);
  const rgba = new Uint8ClampedArray(pixels * 4);
  for (let index = 0; index < pixels; index += 1) {
    rgba[index * 4] = r[index];
    rgba[index * 4 + 1] = g[index];
    rgba[index * 4 + 2] = b[index];
    rgba[index * 4 + 3] = a[index];
  }
  return rgbaDataUrl(rgba, size);
}

function decodeRgb(
  data: Uint8Array,
  size: number,
  skipOffset: boolean,
  mask: Uint8Array | undefined,
): string {
  const pixels = size * size;
  const red = decodeChannel(data, skipOffset ? 4 : 0, pixels);
  const green = decodeChannel(data, red.nextPos, pixels);
  const blue = decodeChannel(data, green.nextPos, pixels);
  const alpha = mask === undefined ? new Uint8Array(pixels).fill(255) : decodeChannel(mask, 0, pixels).channel;
  const rgba = new Uint8ClampedArray(pixels * 4);
  for (let index = 0; index < pixels; index += 1) {
    rgba[index * 4] = red.channel[index];
    rgba[index * 4 + 1] = green.channel[index];
    rgba[index * 4 + 2] = blue.channel[index];
    rgba[index * 4 + 3] = alpha[index];
  }
  return rgbaDataUrl(rgba, size);
}

export async function parseIcns(bytes: Uint8Array): Promise<IcnsIcon[]> {
  const entries = parseEntries(bytes);
  const byType = new Map<string, IcnsEntry>();
  for (const entry of entries) {
    if (!MASK_TYPES.has(entry.type)) byType.set(entry.type, entry);
  }
  const icons: IcnsIcon[] = [];
  for (const type of DISPLAY_ORDER) {
    const entry = byType.get(type);
    const meta = META[type];
    if (entry === undefined || meta === undefined) continue;
    let dataUrl: string | null = null;
    try {
      if (isPng(entry.data)) {
        dataUrl = await decodePngEntry(entry.data);
        const pngMask = PNG_MASK[type];
        const colorType = pngColorType(entry.data);
        if (pngMask !== undefined && (colorType === 2 || colorType === 3)) {
          const maskEntry = byType.get(pngMask.maskType);
          if (maskEntry !== undefined) {
            const mask = decodeChannel(maskEntry.data, 0, pngMask.maskSize * pngMask.maskSize).channel;
            dataUrl = await maskPngAlpha(dataUrl, mask, pngMask.maskSize);
          }
        }
      } else if (type === "ic04" || type === "ic05") {
        dataUrl = decodeArgb(entry.data, meta.size);
      } else if (RGB_MASK[type] !== undefined) {
        const maskEntry = byType.get(RGB_MASK[type]);
        dataUrl = decodeRgb(entry.data, meta.size, type === "it32", maskEntry?.data);
      }
    } catch {
      dataUrl = null;
    }
    if (dataUrl === null) continue;
    icons.push({
      id: type,
      type,
      size: meta.size,
      label: meta.label ?? `${meta.size}×${meta.size}`,
      dataUrl,
    });
  }
  if (icons.length === 0) throw new Error("No decodable icon sizes found in this ICNS file.");
  icons.sort((a, b) => a.size - b.size || a.type.localeCompare(b.type));
  return icons;
}
