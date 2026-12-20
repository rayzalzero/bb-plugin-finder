import type * as ExcelJS from "exceljs";
import * as XLSX from "xlsx";
import type { SheetSortState } from "./xlsx-sort-state";

/**
 * The geometry and sheet-level metadata the grid draws: variable row heights,
 * column widths, merged regions, frozen panes, the autofilter range, data
 * validations, embedded images and whether the sheet is protected.
 *
 * Everything here is derived from the live ExcelJS worksheet, so an edit only
 * has to bump the revision and the next render sees the new shape.
 */

export const DEFAULT_ROW_HEIGHT = 20;
export const DEFAULT_COLUMN_WIDTH = 96;
/** A grid past this many rows/columns is not worth laying out in the DOM. */
const MAX_ROWS = 200_000;
const MAX_COLS = 10_000;

export interface CellPos {
  r: number;
  c: number;
}

export interface Range0 {
  s: CellPos;
  e: CellPos;
}

export interface SheetImage {
  x: number;
  y: number;
  width: number;
  height: number;
  dataUrl: string;
}

export interface ValidationRange {
  ref: string;
  s: CellPos;
  e: CellPos;
  validation: ExcelJS.DataValidation;
}

export interface SheetMetrics {
  rowCount: number;
  colCount: number;
  rowHeights: Float64Array;
  rowOffsets: Float64Array;
  colWidths: Float64Array;
  colOffsets: Float64Array;
  mergeCovered: Map<string, CellPos>;
  mergeAnchors: Map<string, CellPos>;
  freezeRows: number;
  freezeCols: number;
  autoFilter: Range0 | null;
  sortState: SheetSortState | undefined;
  validations: ValidationRange[];
  protectedSheet: boolean;
  background: string | null;
}

interface InternalRow {
  height?: number;
  _cells?: Array<unknown>;
}

interface InternalColumn {
  width?: number;
}

interface InternalWorksheet {
  _rows?: Array<InternalRow | undefined>;
  _columns?: Array<InternalColumn | undefined>;
  sheetProtection?: Record<string, unknown> | null;
  dataValidations?: {
    model?: Record<string, ExcelJS.DataValidation | undefined>;
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function fromXlsxRange(range: XLSX.Range): Range0 {
  return {
    s: { r: range.s.r, c: range.s.c },
    e: { r: range.e.r, c: range.e.c },
  };
}

function decodeRef(ref: string): Range0 | null {
  try {
    const decoded = XLSX.utils.decode_range(ref);
    if (!Number.isFinite(decoded.s.r) || !Number.isFinite(decoded.s.c)) return null;
    return fromXlsxRange(decoded);
  } catch {
    return null;
  }
}

function normalizeAutoFilter(autoFilter: unknown): Range0 | null {
  if (autoFilter === null || autoFilter === undefined) return null;
  if (typeof autoFilter === "string") return decodeRef(autoFilter);
  if (typeof autoFilter !== "object") return null;
  const raw = autoFilter as {
    from?: string | { row?: number; column?: number };
    to?: string | { row?: number; column?: number };
  };
  const point = (
    value: string | { row?: number; column?: number } | undefined,
  ): CellPos | null => {
    if (value === undefined) return null;
    if (typeof value === "string") {
      const cell = XLSX.utils.decode_cell(value);
      return Number.isFinite(cell.r) ? { r: cell.r, c: cell.c } : null;
    }
    if (typeof value.row !== "number" || typeof value.column !== "number") return null;
    // ExcelJS' AutoFilter location shape is 1-based row/column.
    return { r: value.row - 1, c: value.column - 1 };
  };
  const start = point(raw.from);
  const end = point(raw.to);
  if (start === null || end === null) return null;
  return {
    s: { r: Math.min(start.r, end.r), c: Math.min(start.c, end.c) },
    e: { r: Math.max(start.r, end.r), c: Math.max(start.c, end.c) },
  };
}

function readFreeze(ws: ExcelJS.Worksheet): { rows: number; cols: number } {
  const views = ws.views;
  if (!Array.isArray(views)) return { rows: 0, cols: 0 };
  for (const view of views) {
    if (view.state === "frozen") {
      return {
        rows: Math.max(0, Math.floor(view.ySplit ?? 0)),
        cols: Math.max(0, Math.floor(view.xSplit ?? 0)),
      };
    }
  }
  return { rows: 0, cols: 0 };
}

/**
 * The merge ranges, read from ExcelJS' internal merge table. `ws.model` would
 * walk and re-serialize every row and cell in the sheet just to hand over the
 * same list, which on a large workbook costs more than the grid render.
 */
function readMerges(ws: ExcelJS.Worksheet): Array<Range0 & { ref: string }> {
  const table = (ws as unknown as { _merges?: Record<string, { range?: string }> })._merges;
  if (table === undefined || table === null) return [];
  const out: Array<Range0 & { ref: string }> = [];
  for (const merge of Object.values(table)) {
    if (typeof merge?.range !== "string") continue;
    const range = decodeRef(merge.range);
    if (range !== null) out.push({ ...range, ref: merge.range });
  }
  return out;
}

function readValidations(ws: ExcelJS.Worksheet): ValidationRange[] {
  const out: ValidationRange[] = [];
  const model = (ws as unknown as InternalWorksheet).dataValidations?.model;
  if (model === undefined || model === null) return out;
  for (const [ref, validation] of Object.entries(model)) {
    if (validation === undefined || validation === null) continue;
    const range = decodeRef(ref);
    if (range === null) continue;
    out.push({ ref, s: range.s, e: range.e, validation });
  }
  return out;
}

function toBytes(buffer: unknown): Uint8Array | null {
  if (buffer instanceof Uint8Array) return buffer;
  if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
  if (ArrayBuffer.isView(buffer)) {
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

function imageExtension(extension: string | undefined): string {
  const lower = (extension ?? "png").toLowerCase();
  if (lower === "jpg" || lower === "jpeg") return "jpeg";
  if (lower === "gif") return "gif";
  return "png";
}

function mediaDataUrl(
  workbook: ExcelJS.Workbook,
  imageId: number,
): string | null {
  const media = workbook.getImage(imageId) as
    | { extension?: string; base64?: string; buffer?: unknown }
    | undefined;
  if (media === undefined || media === null) return null;
  let base64 = typeof media.base64 === "string" ? media.base64 : "";
  const dataMatch = /^data:image\/[a-z0-9+.-]+;base64,(.+)$/i.exec(base64);
  if (dataMatch !== null) base64 = dataMatch[1];
  if (base64 === "") {
    const bytes = toBytes(media.buffer);
    if (bytes === null || bytes.length === 0) return null;
    base64 = bytesToBase64(bytes);
  }
  return `data:image/${imageExtension(media.extension)};base64,${base64}`;
}

function readImages(
  workbook: ExcelJS.Workbook,
  ws: ExcelJS.Worksheet,
  colWidths: Float64Array,
  colOffsets: Float64Array,
  rowHeights: Float64Array,
  rowOffsets: Float64Array,
): SheetImage[] {
  const items = ws.getImages();
  if (!Array.isArray(items) || items.length === 0) return [];
  const images: SheetImage[] = [];
  const xAt = (col: number): number => {
    const whole = Math.floor(col);
    const frac = col - whole;
    const clamped = clamp(whole, 0, Math.max(0, colWidths.length - 1));
    const base = colOffsets[clamped] ?? 0;
    const width = colWidths[clamped] ?? DEFAULT_COLUMN_WIDTH;
    return whole >= colWidths.length ? base + width + (col - colWidths.length) * DEFAULT_COLUMN_WIDTH : base + frac * width;
  };
  const yAt = (row: number): number => {
    const whole = Math.floor(row);
    const frac = row - whole;
    const clamped = clamp(whole, 0, Math.max(0, rowHeights.length - 1));
    const base = rowOffsets[clamped] ?? 0;
    const height = rowHeights[clamped] ?? DEFAULT_ROW_HEIGHT;
    return whole >= rowHeights.length ? base + height + (row - rowHeights.length) * DEFAULT_ROW_HEIGHT : base + frac * height;
  };
  for (const item of items) {
    const imageId = Number(item.imageId);
    if (!Number.isFinite(imageId)) continue;
    const dataUrl = mediaDataUrl(workbook, imageId);
    if (dataUrl === null) continue;
    const range = item.range as
      | {
          tl?: { col?: number; row?: number };
          br?: { col?: number; row?: number };
          ext?: { width?: number; height?: number };
        }
      | undefined;
    const tlCol = range?.tl?.col;
    const tlRow = range?.tl?.row;
    if (typeof tlCol !== "number" || typeof tlRow !== "number") continue;
    const x = xAt(tlCol);
    const y = yAt(tlRow);
    let width = range?.ext?.width;
    let height = range?.ext?.height;
    if (
      (width === undefined || height === undefined) &&
      typeof range?.br?.col === "number" &&
      typeof range.br.row === "number"
    ) {
      width = Math.max(1, xAt(range.br.col) - x);
      height = Math.max(1, yAt(range.br.row) - y);
    }
    if (width === undefined || height === undefined) {
      width = 64;
      height = 64;
    }
    images.push({
      x,
      y,
      width: Math.max(1, width),
      height: Math.max(1, height),
      dataUrl,
    });
  }
  return images;
}

export interface BuiltSheetMetrics {
  metrics: SheetMetrics;
  images: SheetImage[];
}

export function buildSheetMetrics(
  workbook: ExcelJS.Workbook,
  ws: ExcelJS.Worksheet,
  sortState: SheetSortState | undefined,
): BuiltSheetMetrics {
  const internal = ws as unknown as InternalWorksheet;
  const rawRows = internal._rows ?? [];
  const rawColumns = internal._columns ?? [];

  const merges = readMerges(ws);
  let maxMergeRow = 0;
  let maxMergeCol = 0;
  for (const merge of merges) {
    maxMergeRow = Math.max(maxMergeRow, merge.e.r + 1);
    maxMergeCol = Math.max(maxMergeCol, merge.e.c + 1);
  }

  let lastRow = 0;
  let maxCol = 0;
  const rowScanLimit = Math.min(rawRows.length, MAX_ROWS);
  for (let index = 0; index < rowScanLimit; index += 1) {
    const row = rawRows[index];
    if (row === undefined || row === null) continue;
    lastRow = index + 1;
    const cellCount = row._cells?.length ?? 0;
    if (cellCount > maxCol) maxCol = cellCount;
  }

  const filtered = normalizeAutoFilter(ws.autoFilter);
  if (filtered !== null) {
    maxMergeRow = Math.max(maxMergeRow, filtered.e.r + 1);
    maxMergeCol = Math.max(maxMergeCol, filtered.e.c + 1);
  }

  // `ws.rowCount`/`ws.columnCount` walk every row; the scan above already
  // collected the same bounds without materializing missing cells.
  const rowCount = clamp(Math.max(1, lastRow, maxMergeRow), 1, MAX_ROWS);
  const colCount = clamp(Math.max(1, maxCol, rawColumns.length, maxMergeCol), 1, MAX_COLS);

  const rowHeights = new Float64Array(rowCount);
  rowHeights.fill(DEFAULT_ROW_HEIGHT);
  for (let index = 0; index < rowScanLimit && index < rowCount; index += 1) {
    const row = rawRows[index];
    if (row === undefined || row === null) continue;
    if (typeof row.height === "number" && row.height > 0) {
      // Excel heights are points; the grid draws CSS pixels.
      rowHeights[index] = clamp(Math.round((row.height * 96) / 72), 10, 800);
    }
  }
  const rowOffsets = new Float64Array(rowCount + 1);
  for (let index = 0; index < rowCount; index += 1) {
    rowOffsets[index + 1] = rowOffsets[index] + rowHeights[index];
  }

  const colWidths = new Float64Array(colCount);
  colWidths.fill(DEFAULT_COLUMN_WIDTH);
  for (let index = 0; index < rawColumns.length && index < colCount; index += 1) {
    const column = rawColumns[index];
    if (column === undefined || column === null) continue;
    if (typeof column.width === "number" && column.width > 0) {
      // Excel column width is in character units; 7px per char + 5px padding.
      colWidths[index] = clamp(Math.round(column.width * 7 + 5), 24, 800);
    }
  }
  const colOffsets = new Float64Array(colCount + 1);
  for (let index = 0; index < colCount; index += 1) {
    colOffsets[index + 1] = colOffsets[index] + colWidths[index];
  }

  const mergeCovered = new Map<string, CellPos>();
  const mergeAnchors = new Map<string, CellPos>();
  for (const merge of merges) {
    mergeAnchors.set(`${merge.s.r},${merge.s.c}`, { r: merge.e.r, c: merge.e.c });
    for (let r = merge.s.r; r <= Math.min(merge.e.r, rowCount - 1); r += 1) {
      for (let c = merge.s.c; c <= Math.min(merge.e.c, colCount - 1); c += 1) {
        if (r !== merge.s.r || c !== merge.s.c) {
          mergeCovered.set(`${r},${c}`, { r: merge.s.r, c: merge.s.c });
        }
      }
    }
  }

  const freeze = readFreeze(ws);
  const freezeRows = Math.min(freeze.rows, rowCount);
  const freezeCols = Math.min(freeze.cols, colCount);

  const protection = internal.sheetProtection;
  const protectedSheet =
    protection !== null &&
    protection !== undefined &&
    (protection as { sheet?: unknown }).sheet !== false;

  const rawBackgroundId = ws.getBackgroundImageId();
  const backgroundId = Number(rawBackgroundId);
  const background = Number.isFinite(backgroundId)
    ? mediaDataUrl(workbook, backgroundId)
    : null;

  return {
    metrics: {
      rowCount,
      colCount,
      rowHeights,
      rowOffsets,
      colWidths,
      colOffsets,
      mergeCovered,
      mergeAnchors,
      freezeRows,
      freezeCols,
      autoFilter: filtered,
      sortState,
      validations: readValidations(ws),
      protectedSheet,
      background,
    },
    images: readImages(workbook, ws, colWidths, colOffsets, rowHeights, rowOffsets),
  };
}

/** A protected sheet only allows edits on cells explicitly marked unlocked. */
export function isCellEditable(
  ws: ExcelJS.Worksheet,
  metrics: SheetMetrics,
  r: number,
  c: number,
): boolean {
  if (metrics.mergeCovered.has(`${r},${c}`)) return false;
  if (!metrics.protectedSheet) return true;
  const cell = ws.findCell(r + 1, c + 1);
  return cell?.protection?.locked === false;
}

/** First column whose right edge passes `offset` (binary search on prefix sums). */
export function indexAtOffset(offsets: Float64Array, count: number, offset: number): number {
  if (count <= 0) return 0;
  let low = 0;
  let high = count - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((offsets[mid + 1] ?? 0) <= offset) low = mid + 1;
    else high = mid;
  }
  return clamp(low, 0, count - 1);
}

/** The data validation covering a cell, if any. */
export function validationAt(
  metrics: SheetMetrics,
  r: number,
  c: number,
): ValidationRange | undefined {
  for (const entry of metrics.validations) {
    if (r >= entry.s.r && r <= entry.e.r && c >= entry.s.c && c <= entry.e.c) return entry;
  }
  return undefined;
}

/** The text of a validated inline list, if the validation is one. */
export function validationListOf(
  validation: ExcelJS.DataValidation | undefined,
): string[] | null {
  if (validation === undefined || validation.type !== "list") return null;
  const formula = validation.formulae?.[0];
  if (typeof formula !== "string") return null;
  const trimmed = formula.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) return null;
  return trimmed
    .slice(1, -1)
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}
