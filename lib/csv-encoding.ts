import iconv from "iconv-lite";

/**
 * CSV/TSV encodings the sheet viewer can decode and write. UTF-8 is the
 * default; a workbook exported from Excel on a legacy locale (GBK/Shift-JIS)
 * arrives as raw bytes the host could not hand back as UTF-8, so the viewer
 * detects it and offers the other encodings explicitly.
 */
export type CsvEncoding = "utf-8" | "utf-16le" | "utf-16be" | "gbk" | "shift_jis";

export const CSV_ENCODINGS: readonly CsvEncoding[] = [
  "utf-8",
  "gbk",
  "shift_jis",
  "utf-16le",
  "utf-16be",
];

export function csvEncodingLabel(encoding: CsvEncoding): string {
  switch (encoding) {
    case "utf-8":
      return "UTF-8";
    case "utf-16le":
      return "UTF-16 LE";
    case "utf-16be":
      return "UTF-16 BE";
    case "gbk":
      return "GBK";
    case "shift_jis":
      return "Shift-JIS";
  }
}

function stripUtf8Bom(bytes: Uint8Array): Uint8Array {
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    ? bytes.subarray(3)
    : bytes;
}

export function detectCsvEncoding(bytes: Uint8Array): CsvEncoding {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return "utf-8";
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return "utf-8";
  } catch {
    // Not valid UTF-8: the spreadsheet locale that produces most of these
    // files is GBK (Chinese Excel); Shift-JIS stays selectable in the UI.
    return "gbk";
  }
}

export function decodeCsvBytes(bytes: Uint8Array, encoding: CsvEncoding): string {
  switch (encoding) {
    case "utf-8":
      return new TextDecoder("utf-8").decode(stripUtf8Bom(bytes));
    case "utf-16le":
      return new TextDecoder("utf-16le").decode(bytes).replace(/^\ufeff/, "");
    case "utf-16be":
      return new TextDecoder("utf-16be").decode(bytes).replace(/^\ufeff/, "");
    case "gbk":
      return iconv.decode(bytes, "gbk");
    case "shift_jis":
      return iconv.decode(bytes, "shift_jis");
  }
}

export function encodeCsvText(text: string, encoding: CsvEncoding): Uint8Array {
  switch (encoding) {
    case "utf-8":
      return new TextEncoder().encode(text);
    case "utf-16le":
      return new Uint8Array(iconv.encode(text, "utf16-le", { addBOM: true }));
    case "utf-16be":
      return new Uint8Array(iconv.encode(text, "utf16-be", { addBOM: true }));
    case "gbk":
      return new Uint8Array(iconv.encode(text, "gbk"));
    case "shift_jis":
      return new Uint8Array(iconv.encode(text, "shift_jis"));
  }
}
