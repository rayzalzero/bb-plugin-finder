import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import ExcelJS from "exceljs";
import * as XLSX from "xlsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { extensionOf } from "@/lib/file-kind";
import { base64ToBytes, bytesToBase64 } from "@/lib/text";
import {
  CSV_ENCODINGS,
  csvEncodingLabel,
  decodeCsvBytes,
  type CsvEncoding,
} from "@/lib/csv-encoding";
import { downloadBytes } from "@/lib/download";
import {
  buildSheetMetrics,
  indexAtOffset,
  isCellEditable,
  validationAt,
  validationListOf,
  type CellPos,
  type Range0,
  type SheetImage,
  type SheetMetrics,
} from "@/lib/sheet-metrics";
import {
  defaultAlignFor,
  draftToExcelValue,
  formatValueText,
  formulaBarValueText,
  hyperlinkOf,
  parseDraft,
  styleToCss,
  themePalette,
  type SheetCellCss,
  type ThemePalette,
} from "@/lib/sheet-format";
import {
  loadWorkbook,
  sheetFormatOf,
  writeWorkbook,
  type SheetFormat,
  type LoadedWorkbook,
} from "@/lib/xlsx-io";
import { detectCsvEncoding } from "@/lib/csv-encoding";
import type { OfficeViewerProps } from "./OfficeViewer";

/**
 * The spreadsheet viewer: a virtualized grid over an ExcelJS workbook.
 *
 * ExcelJS is the model because it is the library that writes `.xlsx` back
 * without losing what makes a workbook a workbook — cell styles, merges,
 * images, hyperlinks, data validations, freeze panes, sheet protection,
 * autofilter ranges, row heights and column widths. SheetJS still handles the
 * formats ExcelJS cannot write (`.xls`, `.ods`, `.csv`/`.tsv`), read into the
 * same model so the grid has one shape regardless of where the file came from.
 */

const HEADER_HEIGHT = 24;
const ROW_HEADER_WIDTH = 48;
/** Cells rendered beyond the viewport on every side, so scrolling never whites out. */
const OVERSCAN_CELLS = 8;
/** A draft emit waits for the keystrokes to settle; Save flushes it anyway. */
const EMIT_DEBOUNCE_MS = 400;
const UNDO_LIMIT = 200;

const GRID_TEXT = "#111827";
const GRID_BORDER = "#e5e7eb";
const HEADER_BG = "#f3f4f6";
const HEADER_TEXT = "#6b7280";

interface Selection {
  anchor: CellPos;
  focus: CellPos;
}

interface CellChange {
  sheet: string;
  r: number;
  c: number;
  prevValue: ExcelJS.CellValue;
  prevHadCell: boolean;
  prevStyle: Partial<ExcelJS.Style> | null;
}

interface FindMatch {
  sheetIndex: number;
  r: number;
  c: number;
}

interface WorkbookMeta {
  palette: ThemePalette;
  sortStates: Map<string, { column: number; descending: boolean }>;
  vbaProject: Uint8Array | null;
  date1904: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function cellKey(r: number, c: number): string {
  return `${r},${c}`;
}

function encodeAddress(pos: CellPos): string {
  return XLSX.utils.encode_cell({ r: pos.r, c: pos.c });
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const FORMAT_LABELS: Record<SheetFormat, string> = {
  xlsx: "Excel Workbook (.xlsx)",
  xlsm: "Excel Macro-Enabled Workbook (.xlsm)",
  xls: "Excel 97–2003 Workbook (.xls)",
  ods: "OpenDocument Spreadsheet (.ods)",
  csv: "CSV (.csv)",
  tsv: "TSV (.tsv)",
};

const COPY_FORMATS: SheetFormat[] = ["xlsx", "xlsm", "xls", "ods", "csv", "tsv"];

const MIME_BY_FORMAT: Record<SheetFormat, string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xlsm: "application/vnd.ms-excel.sheet.macroEnabled.12",
  xls: "application/vnd.ms-excel",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  csv: "text/csv;charset=utf-8",
  tsv: "text/tab-separated-values;charset=utf-8",
};

export default function SheetViewer({
  path,
  value,
  encoding,
  handle,
  onChange,
  onRequestSave,
}: OfficeViewerProps) {
  const workbookRef = useRef<ExcelJS.Workbook | null>(null);
  const metaRef = useRef<WorkbookMeta>({
    palette: themePalette(new ExcelJS.Workbook()),
    sortStates: new Map(),
    vbaProject: null,
    date1904: false,
  });
  /** Raw bytes of the file when it arrived as base64, kept for re-decoding a CSV. */
  const sourceBytesRef = useRef<Uint8Array | null>(null);

  const [sheetNames, setSheetNames] = useState<string[]>([]);
  const [sheetIndex, setSheetIndex] = useState(0);
  const [parseError, setParseError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [editing, setEditing] = useState<{ r: number; c: number; draft: string } | null>(null);
  const [formulaDraft, setFormulaDraft] = useState<string | null>(null);
  const [scroll, setScroll] = useState({ left: 0, top: 0 });
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const [csvEncoding, setCsvEncoding] = useState<CsvEncoding>("utf-8");
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [wholeCell, setWholeCell] = useState(false);
  const [allSheets, setAllSheets] = useState(false);
  const [matchIndex, setMatchIndex] = useState(0);
  const [copyBusy, setCopyBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const undoStack = useRef<CellChange[][]>([]);
  const redoStack = useRef<CellChange[][]>([]);
  const emitTimer = useRef<number | null>(null);
  const lastEmitted = useRef<string | null>(null);
  const dragRef = useRef(false);
  const parseSequence = useRef(0);

  const format = useMemo<SheetFormat>(() => sheetFormatOf(extensionOf(path)) ?? "xlsx", [path]);
  const isDelimited = format === "csv" || format === "tsv";
  const inputEncoding = encoding;

  const bump = useCallback(() => setRevision((count) => count + 1), []);

  const loadIntoModel = useCallback(
    (loaded: LoadedWorkbook) => {
      workbookRef.current = loaded.workbook;
      metaRef.current = {
        palette: themePalette(loaded.workbook),
        sortStates: loaded.sortStates,
        vbaProject: loaded.vbaProject,
        date1904: loaded.date1904,
      };
      const names = loaded.workbook.worksheets.map((worksheet) => worksheet.name);
      setSheetNames(names);
      setSheetIndex((current) => clamp(current, 0, Math.max(0, names.length - 1)));
      setSelection(null);
      setEditing(null);
      setFormulaDraft(null);
      setCsvEncoding(loaded.csvEncoding);
      setParseError(null);
      undoStack.current = [];
      redoStack.current = [];
      setMatchIndex(0);
      bump();
    },
    [bump],
  );

  const loadFromBytes = useCallback(
    async (bytes: Uint8Array, forcedEncoding?: CsvEncoding) => {
      if (format === "csv" || format === "tsv") {
        const detected = forcedEncoding ?? detectCsvEncoding(bytes);
        const text = decodeCsvBytes(bytes, detected);
        const loaded = await loadWorkbook({
          text,
          format,
          csvEncoding: detected,
        });
        loaded.csvEncoding = detected;
        loadIntoModel(loaded);
        return;
      }
      const loaded = await loadWorkbook({ bytes, format });
      loadIntoModel(loaded);
    },
    [format, loadIntoModel],
  );

  // Load the document when the tab hands over a file (or an external change
  // lands). A value equal to the last emit is this viewer's own work coming
  // back through the draft store, so re-parsing it would throw away the
  // selection and the undo stack for nothing.
  useEffect(() => {
    if (value === lastEmitted.current) return;
    const sequence = (parseSequence.current += 1);
    setLoading(true);
    void (async () => {
      try {
        if (isDelimited && inputEncoding === "utf8") {
          sourceBytesRef.current = null;
          const loaded = await loadWorkbook({
            text: value,
            format,
            csvEncoding: "utf-8",
          });
          if (sequence !== parseSequence.current) return;
          loadIntoModel(loaded);
        } else {
          const bytes = base64ToBytes(value);
          sourceBytesRef.current = bytes;
          await loadFromBytes(bytes);
          if (sequence !== parseSequence.current) return;
        }
        lastEmitted.current = null;
        setNotice(null);
      } catch (cause) {
        if (sequence !== parseSequence.current) return;
        workbookRef.current = null;
        setSheetNames([]);
        setParseError(errorMessage(cause));
      } finally {
        if (sequence === parseSequence.current) setLoading(false);
      }
    })();
  }, [value, encoding, format, isDelimited, inputEncoding, loadFromBytes, loadIntoModel]);

  const serialize = useCallback(async (): Promise<string | null> => {
    const workbook = workbookRef.current;
    if (workbook === null) return null;
    try {
      const effectiveCsvEncoding = isDelimited && inputEncoding === "utf8" ? "utf-8" : csvEncoding;
      const bytes = await writeWorkbook({
        workbook,
        write: {
          format,
          sortStates: metaRef.current.sortStates,
          vbaProject: metaRef.current.vbaProject,
          csvEncoding: effectiveCsvEncoding,
        },
      });
      if (isDelimited && inputEncoding === "utf8") {
        // A UTF-8 CSV arrived as text and the tab's save path will write text;
        // a non-UTF-8 encoding is a "save a copy" concern, not an in-place one.
        return new TextDecoder("utf-8").decode(bytes);
      }
      return bytesToBase64(bytes);
    } catch (cause) {
      setNotice(`Could not serialize the workbook: ${errorMessage(cause)}`);
      return null;
    }
  }, [csvEncoding, format, inputEncoding, isDelimited]);

  const emit = useCallback(
    (serialized: string | null) => {
      if (serialized === null) return;
      lastEmitted.current = serialized;
      onChange(serialized);
    },
    [onChange],
  );

  const scheduleEmit = useCallback(() => {
    if (emitTimer.current !== null) window.clearTimeout(emitTimer.current);
    emitTimer.current = window.setTimeout(() => {
      emitTimer.current = null;
      void serialize().then(emit);
    }, EMIT_DEBOUNCE_MS);
  }, [emit, serialize]);

  const flush = useCallback(async (): Promise<string | null> => {
    if (emitTimer.current !== null) {
      window.clearTimeout(emitTimer.current);
      emitTimer.current = null;
    }
    const serialized = await serialize();
    emit(serialized);
    return serialized;
  }, [emit, serialize]);

  useEffect(() => {
    handle.flush = flush;
    return () => {
      handle.flush = null;
      if (emitTimer.current !== null) window.clearTimeout(emitTimer.current);
    };
  }, [flush, handle]);

  const sheetName = sheetNames[clamp(sheetIndex, 0, Math.max(0, sheetNames.length - 1))] ?? null;
  const workbook = workbookRef.current;
  const worksheet = useMemo(() => {
    if (workbook === null || sheetName === null) return null;
    return workbook.getWorksheet(sheetName) ?? null;
  }, [workbook, sheetName, revision]);

  const built = useMemo(() => {
    if (workbook === null || worksheet === null) {
      return null;
    }
    const sort = metaRef.current.sortStates.get(worksheet.name);
    return buildSheetMetrics(workbook, worksheet, sort);
  }, [workbook, worksheet, revision]);

  const metrics: SheetMetrics | null = built?.metrics ?? null;
  const images: SheetImage[] = built?.images ?? [];
  const rowCount = metrics?.rowCount ?? 1;
  const colCount = metrics?.colCount ?? 1;

  const selectionRange = useMemo<Range0 | null>(() => {
    if (selection === null) return null;
    return {
      s: {
        r: Math.min(selection.anchor.r, selection.focus.r),
        c: Math.min(selection.anchor.c, selection.focus.c),
      },
      e: {
        r: Math.max(selection.anchor.r, selection.focus.r),
        c: Math.max(selection.anchor.c, selection.focus.c),
      },
    };
  }, [selection]);

  const isInSelection = useCallback(
    (r: number, c: number): boolean =>
      selectionRange !== null &&
      r >= selectionRange.s.r &&
      r <= selectionRange.e.r &&
      c >= selectionRange.s.c &&
      c <= selectionRange.e.c,
    [selectionRange],
  );

  const cellAtClient = useCallback(
    (clientX: number, clientY: number): CellPos | null => {
      const viewport = viewportRef.current;
      if (viewport === null || metrics === null) return null;
      const rect = viewport.getBoundingClientRect();
      const x = clientX - rect.left + viewport.scrollLeft;
      const y = clientY - rect.top + viewport.scrollTop;
      return {
        r: clamp(indexAtOffset(metrics.rowOffsets, rowCount, y), 0, rowCount - 1),
        c: clamp(indexAtOffset(metrics.colOffsets, colCount, x), 0, colCount - 1),
      };
    },
    [colCount, metrics, rowCount],
  );

  const editableAt = useCallback(
    (r: number, c: number): boolean => {
      if (worksheet === null || metrics === null) return false;
      return isCellEditable(worksheet, metrics, r, c);
    },
    [metrics, worksheet],
  );

  const setFocus = useCallback((pos: CellPos, extend: boolean) => {
    setSelection((current) =>
      extend && current !== null
        ? { anchor: current.anchor, focus: pos }
        : { anchor: pos, focus: pos },
    );
  }, []);

  const moveFocus = useCallback(
    (dr: number, dc: number, extend: boolean) => {
      setSelection((current) => {
        if (current === null) return { anchor: { r: 0, c: 0 }, focus: { r: 0, c: 0 } };
        return {
          anchor: current.anchor,
          focus: {
            r: clamp(current.focus.r + dr, 0, rowCount - 1),
            c: clamp(current.focus.c + dc, 0, colCount - 1),
          },
        };
      });
    },
    [colCount, rowCount],
  );

  const scrollCellIntoView = useCallback(
    (r: number, c: number) => {
      const viewport = viewportRef.current;
      if (viewport === null || metrics === null) return;
      if (r >= metrics.freezeRows) {
        const top = metrics.rowOffsets[r] ?? 0;
        const bottom = metrics.rowOffsets[r + 1] ?? top;
        if (top < viewport.scrollTop) viewport.scrollTop = top;
        else if (bottom > viewport.scrollTop + viewport.clientHeight) {
          viewport.scrollTop = bottom - viewport.clientHeight;
        }
      }
      if (c >= metrics.freezeCols) {
        const left = metrics.colOffsets[c] ?? 0;
        const right = metrics.colOffsets[c + 1] ?? left;
        if (left < viewport.scrollLeft) viewport.scrollLeft = left;
        else if (right > viewport.scrollLeft + viewport.clientWidth) {
          viewport.scrollLeft = right - viewport.clientWidth;
        }
      }
    },
    [metrics],
  );

  const recordAndSet = useCallback(
    (
      wb: ExcelJS.Workbook,
      entries: Array<{ sheet: string; r: number; c: number; value: ExcelJS.CellValue }>,
    ) => {
      if (entries.length === 0) return;
      const changes: CellChange[] = [];
      for (const entry of entries) {
        const ws = wb.getWorksheet(entry.sheet);
        if (ws === undefined) continue;
        const existing = ws.findCell(entry.r + 1, entry.c + 1);
        changes.push({
          sheet: entry.sheet,
          r: entry.r,
          c: entry.c,
          prevValue: existing?.value ?? null,
          prevHadCell: existing !== undefined,
          prevStyle: existing === undefined ? null : { ...existing.style },
        });
        ws.getCell(entry.r + 1, entry.c + 1).value = entry.value;
      }
      if (changes.length === 0) return;
      undoStack.current.push(changes);
      if (undoStack.current.length > UNDO_LIMIT) undoStack.current.shift();
      redoStack.current = [];
      bump();
      scheduleEmit();
    },
    [bump, scheduleEmit],
  );

  const applyCellValue = useCallback(
    (sheet: string, pos: CellPos, next: ExcelJS.CellValue) => {
      const wb = workbookRef.current;
      if (wb === null) return;
      recordAndSet(wb, [{ sheet, r: pos.r, c: pos.c, value: next }]);
    },
    [recordAndSet],
  );

  const walkUndo = useCallback(
    (from: { current: CellChange[][] }, into: { current: CellChange[][] }) => {
      const changes = from.current.pop();
      if (changes === undefined) return;
      const wb = workbookRef.current;
      if (wb === null) return;
      for (let index = changes.length - 1; index >= 0; index -= 1) {
        const change = changes[index];
        const ws = wb.getWorksheet(change.sheet);
        if (ws === undefined) continue;
        const cell = ws.getCell(change.r + 1, change.c + 1);
        cell.value = change.prevHadCell ? change.prevValue : null;
        if (change.prevStyle !== null) cell.style = change.prevStyle;
      }
      into.current.push(changes);
      bump();
      scheduleEmit();
    },
    [bump, scheduleEmit],
  );

  const undo = useCallback(() => walkUndo(undoStack, redoStack), [walkUndo]);
  const redo = useCallback(() => walkUndo(redoStack, undoStack), [walkUndo]);

  const startEdit = useCallback(
    (pos: CellPos, initial?: string) => {
      const ws = worksheet;
      if (ws === null || metrics === null) return;
      if (!isCellEditable(ws, metrics, pos.r, pos.c)) return;
      const cell = ws.findCell(pos.r + 1, pos.c + 1);
      setEditing({
        r: pos.r,
        c: pos.c,
        draft: initial ?? formulaBarValueText(cell?.value ?? null, cell?.formula),
      });
    },
    [metrics, worksheet],
  );

  const commitEdit = useCallback(
    (movement: "down" | "right" | "none") => {
      const current = editing;
      if (current === null || worksheet === null) return;
      setEditing(null);
      const cell = worksheet.findCell(current.r + 1, current.c + 1);
      const next = draftToExcelValue(parseDraft(current.draft), cell?.value ?? null);
      applyCellValue(worksheet.name, { r: current.r, c: current.c }, next);
      if (movement === "down") moveFocus(1, 0, false);
      else if (movement === "right") moveFocus(0, 1, false);
      else viewportRef.current?.focus();
    },
    [applyCellValue, editing, moveFocus, worksheet],
  );

  const clearSelection = useCallback(() => {
    const range = selectionRange;
    if (range === null || worksheet === null || metrics === null) return;
    const entries: Array<{ sheet: string; r: number; c: number; value: ExcelJS.CellValue }> = [];
    for (let r = range.s.r; r <= range.e.r; r += 1) {
      for (let c = range.s.c; c <= range.e.c; c += 1) {
        if (metrics.mergeCovered.has(cellKey(r, c))) continue;
        if (!isCellEditable(worksheet, metrics, r, c)) continue;
        const cell = worksheet.findCell(r + 1, c + 1);
        if (cell === undefined || cell.value === null || cell.value === undefined) continue;
        entries.push({ sheet: worksheet.name, r, c, value: null });
      }
    }
    if (entries.length === 0) return;
    const wb = workbookRef.current;
    if (wb !== null) recordAndSet(wb, entries);
  }, [metrics, recordAndSet, selectionRange, worksheet]);

  const copySelection = useCallback(
    (cut: boolean) => {
      const range = selectionRange;
      if (range === null || worksheet === null || metrics === null) return;
      const lines: string[] = [];
      for (let r = range.s.r; r <= range.e.r; r += 1) {
        const fields: string[] = [];
        for (let c = range.s.c; c <= range.e.c; c += 1) {
          const cell = worksheet.findCell(r + 1, c + 1);
          fields.push(formulaBarValueText(cell?.value ?? null, cell?.formula));
        }
        lines.push(fields.join("\t"));
      }
      void navigator.clipboard.writeText(lines.join("\n"));
      if (cut) clearSelection();
    },
    [clearSelection, metrics, selectionRange, worksheet],
  );

  const pasteFromClipboard = useCallback(() => {
    void navigator.clipboard.readText().then((text) => {
      const ws = worksheet;
      const wb = workbookRef.current;
      if (ws === null || wb === null || metrics === null) return;
      const lines = text
        .split("\n")
        .map((line) => line.replace(/\r$/, ""));
      const origin = selection?.focus ?? { r: 0, c: 0 };
      const entries: Array<{ sheet: string; r: number; c: number; value: ExcelJS.CellValue }> = [];
      lines.forEach((line, rowOffset) => {
        line.split("\t").forEach((field, columnOffset) => {
          const r = origin.r + rowOffset;
          const c = origin.c + columnOffset;
          if (r >= rowCount || c >= colCount) return;
          if (!isCellEditable(ws, metrics, r, c)) return;
          const existing = ws.findCell(r + 1, c + 1);
          entries.push({
            sheet: ws.name,
            r,
            c,
            value: draftToExcelValue(parseDraft(field), existing?.value ?? null),
          });
        });
      });
      recordAndSet(wb, entries);
      const lastRow = lines[lines.length - 1] ?? "";
      setFocus(
        {
          r: clamp(origin.r + Math.max(0, lines.length - 1), 0, rowCount - 1),
          c: clamp(origin.c + Math.max(0, lastRow.split("\t").length - 1), 0, colCount - 1),
        },
        false,
      );
    });
  }, [colCount, isCellEditable, metrics, recordAndSet, rowCount, selection, setFocus, worksheet]);

  // Find/replace across the workbook: matches are computed from the current
  // display text each time the query or the document changes.
  const matches = useMemo<FindMatch[]>(() => {
    const wb = workbookRef.current;
    const query = findQuery;
    if (wb === null || query === "") return [];
    const indices = allSheets
      ? wb.worksheets.map((_, index) => index)
      : [clamp(sheetIndex, 0, Math.max(0, wb.worksheets.length - 1))];
    const needle = matchCase ? query : query.toLowerCase();
    const found: FindMatch[] = [];
    for (const index of indices) {
      const ws = wb.worksheets[index];
      if (ws === undefined) continue;
      ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
        row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
          const text = formatValueText(cell.value, cell.numFmt, metaRef.current.date1904);
          const hay = matchCase ? text : text.toLowerCase();
          const hit = wholeCell ? hay === needle : hay.includes(needle);
          if (hit) found.push({ sheetIndex: index, r: rowNumber - 1, c: colNumber - 1 });
        });
      });
    }
    return found;
  }, [allSheets, findQuery, matchCase, revision, sheetIndex, wholeCell]);

  const safeMatchIndex = matches.length === 0 ? 0 : clamp(matchIndex, 0, matches.length - 1);

  const revealMatch = useCallback(
    (match: FindMatch | undefined) => {
      if (match === undefined) return;
      setSheetIndex(match.sheetIndex);
      setSelection({
        anchor: { r: match.r, c: match.c },
        focus: { r: match.r, c: match.c },
      });
      window.setTimeout(() => scrollCellIntoView(match.r, match.c), 0);
    },
    [scrollCellIntoView],
  );

  const stepMatch = useCallback(
    (direction: 1 | -1) => {
      if (matches.length === 0) return;
      const next = (safeMatchIndex + direction + matches.length) % matches.length;
      setMatchIndex(next);
      revealMatch(matches[next]);
    },
    [matches, revealMatch, safeMatchIndex],
  );

  useEffect(() => {
    setMatchIndex(0);
  }, [findQuery, matchCase, wholeCell, allSheets]);

  const replaceAt = useCallback(
    (match: FindMatch, replacement: string): boolean => {
      const wb = workbookRef.current;
      if (wb === null) return false;
      const ws = wb.worksheets[match.sheetIndex];
      if (ws === undefined || findQuery === "") return false;
      const cell = ws.findCell(match.r + 1, match.c + 1);
      if (cell === undefined) return false;
      const text = formatValueText(cell.value, cell.numFmt, metaRef.current.date1904);
      const pattern = new RegExp(
        findQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        matchCase ? "g" : "gi",
      );
      const next = text.replace(pattern, replacement);
      if (next === text) return false;
      recordAndSet(wb, [
        {
          sheet: ws.name,
          r: match.r,
          c: match.c,
          value: draftToExcelValue(parseDraft(next), cell.value),
        },
      ]);
      return true;
    },
    [findQuery, matchCase, recordAndSet],
  );

  const replaceCurrent = useCallback(() => {
    const match = matches[safeMatchIndex];
    if (match === undefined) return;
    replaceAt(match, replaceText);
  }, [matches, replaceAt, replaceText, safeMatchIndex]);

  const replaceAll = useCallback(() => {
    if (matches.length === 0) return;
    const wb = workbookRef.current;
    if (wb === null) return;
    const entries: Array<{ sheet: string; r: number; c: number; value: ExcelJS.CellValue }> = [];
    const pattern = new RegExp(
      findQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      matchCase ? "g" : "gi",
    );
    for (const match of matches) {
      const ws = wb.worksheets[match.sheetIndex];
      if (ws === undefined) continue;
      const cell = ws.findCell(match.r + 1, match.c + 1);
      if (cell === undefined) continue;
      const text = formatValueText(cell.value, cell.numFmt, metaRef.current.date1904);
      const next = text.replace(pattern, replaceText);
      if (next === text) continue;
      entries.push({
        sheet: ws.name,
        r: match.r,
        c: match.c,
        value: draftToExcelValue(parseDraft(next), cell.value),
      });
    }
    recordAndSet(wb, entries);
  }, [findQuery, matchCase, matches, recordAndSet, replaceText]);

  useEffect(() => {
    if (!findOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setFindOpen(false);
        viewportRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [findOpen]);

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (editing !== null) return;
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key;

      if (mod && (key === "z" || key === "Z")) {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if (mod && (key === "y" || key === "Y")) {
        event.preventDefault();
        redo();
        return;
      }
      if (mod && (key === "c" || key === "C")) {
        event.preventDefault();
        copySelection(false);
        return;
      }
      if (mod && (key === "x" || key === "X")) {
        event.preventDefault();
        copySelection(true);
        return;
      }
      if (mod && (key === "v" || key === "V")) {
        event.preventDefault();
        pasteFromClipboard();
        return;
      }
      if (mod && (key === "f" || key === "F")) {
        event.preventDefault();
        setFindOpen(true);
        return;
      }
      if (mod && (key === "s" || key === "S")) {
        event.preventDefault();
        onRequestSave();
        return;
      }

      switch (key) {
        case "ArrowUp":
          event.preventDefault();
          moveFocus(-1, 0, event.shiftKey);
          return;
        case "ArrowDown":
          event.preventDefault();
          moveFocus(1, 0, event.shiftKey);
          return;
        case "ArrowLeft":
          event.preventDefault();
          moveFocus(0, -1, event.shiftKey);
          return;
        case "ArrowRight":
          event.preventDefault();
          moveFocus(0, 1, event.shiftKey);
          return;
        case "Tab":
          event.preventDefault();
          moveFocus(0, event.shiftKey ? -1 : 1, false);
          return;
        case "Enter":
          event.preventDefault();
          if (selection !== null) startEdit(selection.focus);
          else moveFocus(1, 0, false);
          return;
        case "F2":
          event.preventDefault();
          if (selection !== null) startEdit(selection.focus);
          return;
        case "Escape":
          event.preventDefault();
          setSelection(null);
          return;
        case "Delete":
        case "Backspace":
          event.preventDefault();
          clearSelection();
          return;
        case "PageDown":
          event.preventDefault();
          moveFocus(Math.max(1, Math.floor(viewportSize.height / 20) - 1), 0, event.shiftKey);
          return;
        case "PageUp":
          event.preventDefault();
          moveFocus(-Math.max(1, Math.floor(viewportSize.height / 20) - 1), 0, event.shiftKey);
          return;
        case "Home":
          event.preventDefault();
          if (mod) setFocus({ r: 0, c: 0 }, false);
          else moveFocus(0, -(selection?.focus.c ?? 0), false);
          return;
        case "End":
          event.preventDefault();
          if (mod) setFocus({ r: rowCount - 1, c: colCount - 1 }, false);
          else moveFocus(0, colCount - 1 - (selection?.focus.c ?? 0), false);
          return;
        default:
          break;
      }

      if (!mod && key.length === 1) {
        event.preventDefault();
        if (selection !== null) startEdit(selection.focus, key);
      }
    },
    [
      clearSelection,
      colCount,
      copySelection,
      editing,
      moveFocus,
      onRequestSave,
      pasteFromClipboard,
      redo,
      rowCount,
      selection,
      setFocus,
      startEdit,
      undo,
      viewportSize.height,
    ],
  );

  const onViewportMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const pos = cellAtClient(event.clientX, event.clientY);
      if (pos === null) return;
      viewportRef.current?.focus();
      if (editing !== null) commitEdit("none");
      if (event.shiftKey) {
        setFocus(pos, true);
        dragRef.current = true;
        return;
      }
      const link =
        worksheet === null
          ? undefined
          : hyperlinkOf(worksheet.findCell(pos.r + 1, pos.c + 1)?.value ?? null);
      if (link !== undefined && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        window.open(link, "_blank", "noopener,noreferrer");
        return;
      }
      setFocus(pos, false);
      dragRef.current = true;
    },
    [cellAtClient, commitEdit, editing, setFocus, worksheet],
  );

  const onViewportDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const pos = cellAtClient(event.clientX, event.clientY);
      if (pos === null || worksheet === null) return;
      const link = hyperlinkOf(worksheet.findCell(pos.r + 1, pos.c + 1)?.value ?? null);
      if (link !== undefined) {
        window.open(link, "_blank", "noopener,noreferrer");
        return;
      }
      startEdit(pos);
    },
    [cellAtClient, startEdit, worksheet],
  );

  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      if (!dragRef.current) return;
      const pos = cellAtClient(event.clientX, event.clientY);
      if (pos !== null) {
        setSelection((current) =>
          current === null ? null : { anchor: current.anchor, focus: pos },
        );
      }
    };
    const onUp = () => {
      dragRef.current = false;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [cellAtClient]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (viewport === null) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry !== undefined) {
        setViewportSize({ width: entry.contentRect.width, height: entry.contentRect.height });
      }
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [loading, parseError, sheetName]);

  useEffect(() => {
    if (sheetNames.length > 0 && parseError === null) viewportRef.current?.focus();
  }, [sheetNames.length, parseError]);

  const reDecodeCsv = useCallback(
    (next: CsvEncoding) => {
      setCsvEncoding(next);
      const bytes = sourceBytesRef.current;
      if (bytes === null) {
        // A UTF-8 CSV arrived as text; re-interpreting it as another encoding
        // cannot recover bytes that were never there — the selector steers a
        // "Save a copy" export, while an in-place save stays UTF-8.
        setNotice("Saving in place keeps UTF-8; use Save a copy to export another encoding.");
        return;
      }
      const sequence = (parseSequence.current += 1);
      setLoading(true);
      void loadFromBytes(bytes, next)
        .then(() => {
          if (sequence === parseSequence.current) lastEmitted.current = null;
        })
        .catch((cause: unknown) => {
          if (sequence === parseSequence.current) setNotice(errorMessage(cause));
        })
        .finally(() => {
          if (sequence === parseSequence.current) setLoading(false);
        });
    },
    [loadFromBytes],
  );

  const saveCopy = useCallback(
    async (target: SheetFormat) => {
      const wb = workbookRef.current;
      if (wb === null) return;
      setCopyBusy(true);
      setNotice(null);
      try {
        const bytes = await writeWorkbook({
          workbook: wb,
          write: {
            format: target,
            sortStates: metaRef.current.sortStates,
            vbaProject: target === "xlsm" ? metaRef.current.vbaProject : null,
            csvEncoding,
          },
        });
        const filename = path.slice(path.lastIndexOf("/") + 1);
        const dot = filename.lastIndexOf(".");
        const base = dot > 0 ? filename.slice(0, dot) : filename;
        downloadBytes(`${base}.${target}`, bytes, MIME_BY_FORMAT[target]);
      } catch (cause) {
        setNotice(`Could not export the workbook: ${errorMessage(cause)}`);
      } finally {
        setCopyBusy(false);
      }
    },
    [csvEncoding, path],
  );

  const changeSheet = useCallback((index: number) => {
    setSheetIndex(index);
    setSelection(null);
    setEditing(null);
    setFormulaDraft(null);
    const viewport = viewportRef.current;
    if (viewport !== null) {
      viewport.scrollLeft = 0;
      viewport.scrollTop = 0;
      setScroll({ left: 0, top: 0 });
    }
  }, []);

  if (parseError !== null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground">
        <span>This workbook could not be parsed.</span>
        <span className="max-w-prose font-mono text-xs">{parseError}</span>
      </div>
    );
  }
  if (worksheet === null || metrics === null || sheetName === null) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-sm text-muted-foreground">
        {loading ? "Reading the workbook…" : "This workbook is empty."}
      </div>
    );
  }

  const { rowHeights, colWidths, rowOffsets, colOffsets, freezeRows, freezeCols } = metrics;
  const totalWidth = colOffsets[colCount] ?? 0;
  const totalHeight = rowOffsets[rowCount] ?? 0;

  const firstVisibleRow = clamp(
    indexAtOffset(rowOffsets, rowCount, Math.max(0, scroll.top)) - OVERSCAN_CELLS,
    0,
    Math.max(0, rowCount - 1),
  );
  const lastVisibleRow = clamp(
    indexAtOffset(rowOffsets, rowCount, scroll.top + Math.max(viewportSize.height, 80)) +
      OVERSCAN_CELLS,
    0,
    Math.max(0, rowCount - 1),
  );
  const firstVisibleCol = clamp(
    indexAtOffset(colOffsets, colCount, Math.max(0, scroll.left)) - OVERSCAN_CELLS,
    0,
    Math.max(0, colCount - 1),
  );
  const lastVisibleCol = clamp(
    indexAtOffset(colOffsets, colCount, scroll.left + Math.max(viewportSize.width, 160)) +
      OVERSCAN_CELLS,
    0,
    Math.max(0, colCount - 1),
  );

  const visibleRows: number[] = [];
  for (let r = 0; r < freezeRows; r += 1) visibleRows.push(r);
  for (let r = firstVisibleRow; r <= lastVisibleRow; r += 1) {
    if (r >= freezeRows) visibleRows.push(r);
  }
  const visibleCols: number[] = [];
  for (let c = 0; c < freezeCols; c += 1) visibleCols.push(c);
  for (let c = firstVisibleCol; c <= lastVisibleCol; c += 1) {
    if (c >= freezeCols) visibleCols.push(c);
  }

  const visualLeft = (c: number): number =>
    (colOffsets[c] ?? 0) + (c < freezeCols ? scroll.left : 0);
  const visualTop = (r: number): number =>
    (rowOffsets[r] ?? 0) + (r < freezeRows ? scroll.top : 0);

  const activeCell = selection?.focus ?? null;
  const activeWorksheetCell =
    activeCell === null || worksheet === null
      ? undefined
      : worksheet.findCell(activeCell.r + 1, activeCell.c + 1);
  const activeRaw = formulaBarValueText(
    activeWorksheetCell?.value ?? null,
    activeWorksheetCell?.formula,
  );

  const activeValidation = activeCell === null ? undefined : validationAt(metrics, activeCell.r, activeCell.c);
  const activeList = validationListOf(activeValidation?.validation);

  const matchedKeys = new Set(matches.map((match) => `${match.sheetIndex}:${match.r},${match.c}`));
  const currentMatch = matches[safeMatchIndex];
  const currentMatchKey =
    currentMatch === undefined
      ? null
      : `${currentMatch.sheetIndex}:${currentMatch.r},${currentMatch.c}`;

  const cells: ReactNode[] = [];
  for (const r of visibleRows) {
    for (const c of visibleCols) {
      if (metrics.mergeCovered.has(cellKey(r, c))) continue;
      const cell = worksheet.findCell(r + 1, c + 1);
      const mergeEnd = metrics.mergeAnchors.get(cellKey(r, c));
      const width = mergeEnd !== undefined ? colOffsets[mergeEnd.c + 1] - colOffsets[c] : colWidths[c];
      const height = mergeEnd !== undefined ? rowOffsets[mergeEnd.r + 1] - rowOffsets[r] : rowHeights[r];
      const selected = isInSelection(r, c);
      const isActive = selection !== null && selection.focus.r === r && selection.focus.c === c;
      const isEditing = editing !== null && editing.r === r && editing.c === c;
      const frozen = r < freezeRows || c < freezeCols;
      const css: SheetCellCss = styleToCss(cell?.style, metaRef.current.palette);
      const value = cell?.value ?? null;
      const text = formatValueText(value, cell?.numFmt, metaRef.current.date1904);
      const link = hyperlinkOf(value);
      const align = css.textAlign ?? defaultAlignFor(value);
      const isMatch = matchedKeys.has(`${sheetIndex}:${r},${c}`);
      const isCurrentMatch = currentMatchKey === `${sheetIndex}:${r},${c}`;
      const style: CSSProperties = {
        position: "absolute",
        left: visualLeft(c),
        top: visualTop(r),
        width: Math.max(width, 1),
        height: Math.max(height, 1),
        zIndex: frozen ? (r < freezeRows && c < freezeCols ? 4 : 3) : 1,
        ...css,
        color: css.color ?? GRID_TEXT,
        borderRight: css.borderRight ?? `1px solid ${GRID_BORDER}`,
        borderBottom: css.borderBottom ?? `1px solid ${GRID_BORDER}`,
        textAlign: align,
        backgroundColor:
          isCurrentMatch
            ? "#fde68a"
            : isMatch
              ? "#fef3c7"
              : selected
                ? "rgba(59,130,246,0.14)"
                : css.backgroundColor ?? "#ffffff",
        backgroundImage: css.backgroundImage,
        whiteSpace: css.whiteSpace ?? "nowrap",
        overflow: "hidden",
        padding: "0 6px",
        lineHeight: `${Math.max(16, Math.min(height, 40) - 2)}px`,
        display: "flex",
        alignItems:
          css.verticalAlign === "top"
            ? "flex-start"
            : css.verticalAlign === "middle"
              ? "center"
              : css.verticalAlign === "bottom"
                ? "flex-end"
                : "center",
        justifyContent: align === "center" ? "center" : align === "right" ? "flex-end" : "flex-start",
        fontSize: css.fontSize ?? "12px",
        outline: isActive ? "2px solid #3b82f6" : undefined,
        outlineOffset: isActive ? "-2px" : undefined,
        cursor: link !== undefined ? "pointer" : "default",
        boxSizing: "border-box",
      };
      cells.push(
        <div key={`cell-${r}-${c}`} style={style} title={link ?? text}>
          {isEditing ? null : (
            <span
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: css.whiteSpace === "pre-wrap" ? "pre-wrap" : "nowrap",
                textDecoration:
                  link !== undefined && css.textDecoration === undefined ? "underline" : css.textDecoration,
                width: "100%",
                textAlign: align,
              }}
            >
              {text}
            </span>
          )}
        </div>,
      );
    }
  }

  const columnHeaders: ReactNode[] = [];
  for (const c of visibleCols) {
    const letter = XLSX.utils.encode_col(c);
    const filter = metrics.autoFilter;
    const inFilter = filter !== null && c >= filter.s.c && c <= filter.e.c;
    const sorted = metrics.sortState?.column === c;
    columnHeaders.push(
      <div
        key={`col-${c}`}
        style={{
          position: "absolute",
          left: colOffsets[c] + (c < freezeCols ? scroll.left : 0),
          top: 0,
          width: colWidths[c],
          height: HEADER_HEIGHT,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 4,
          borderRight: `1px solid ${GRID_BORDER}`,
          borderBottom: `1px solid ${GRID_BORDER}`,
          backgroundColor: HEADER_BG,
          color: inFilter || sorted ? "#1d4ed8" : HEADER_TEXT,
          fontWeight: sorted ? 700 : 400,
          fontSize: 10,
          fontFamily: "ui-monospace, monospace",
          zIndex: 5,
        }}
      >
        {letter}
        {sorted ? <span>{metrics.sortState?.descending ? "▼" : "▲"}</span> : null}
        {inFilter && !sorted ? <span style={{ fontSize: 8 }}>▾</span> : null}
      </div>,
    );
  }

  const rowHeaders: ReactNode[] = [];
  for (const r of visibleRows) {
    rowHeaders.push(
      <div
        key={`row-${r}`}
        style={{
          position: "absolute",
          left: 0,
          top: rowOffsets[r] + (r < freezeRows ? scroll.top : 0),
          width: ROW_HEADER_WIDTH,
          height: rowHeights[r],
          display: "flex",
          alignItems: "center",
          justifyContent: "flex-end",
          paddingRight: 6,
          borderRight: `1px solid ${GRID_BORDER}`,
          borderBottom: `1px solid ${GRID_BORDER}`,
          backgroundColor: HEADER_BG,
          color: HEADER_TEXT,
          fontSize: 10,
          fontFamily: "ui-monospace, monospace",
          zIndex: 5,
        }}
      >
        {r + 1}
      </div>,
    );
  }

  const editOverlay =
    editing !== null && visibleRows.includes(editing.r) && visibleCols.includes(editing.c) ? (
      <input
        autoFocus
        value={editing.draft}
        list={activeList !== null ? "finder-sheet-validation-list" : undefined}
        onChange={(event) => setEditing({ ...editing, draft: event.target.value })}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Enter") commitEdit(event.shiftKey ? "right" : "down");
          else if (event.key === "Tab") commitEdit("right");
          else if (event.key === "Escape") {
            setEditing(null);
            viewportRef.current?.focus();
          }
        }}
        onBlur={() => commitEdit("none")}
        style={{
          position: "absolute",
          left: visualLeft(editing.c),
          top: visualTop(editing.r),
          width: Math.max(colWidths[editing.c] ?? 60, 72),
          height: Math.max(rowHeights[editing.r] ?? 20, 20),
          zIndex: 20,
          border: "2px solid #3b82f6",
          backgroundColor: "#ffffff",
          color: GRID_TEXT,
          padding: "0 5px",
          fontSize: 12,
          outline: "none",
          boxSizing: "border-box",
        }}
      />
    ) : null;

  const sheet = metrics.protectedSheet;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border/60 px-2 py-1">
        <span className="w-14 shrink-0 text-center font-mono text-[11px] text-muted-foreground">
          {activeCell !== null ? encodeAddress(activeCell) : ""}
        </span>
        <input
          value={formulaDraft ?? activeRaw}
          onChange={(event) => setFormulaDraft(event.target.value)}
          onFocus={() => setFormulaDraft(activeRaw)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === "Escape") {
              const next = formulaDraft;
              setFormulaDraft(null);
              if (event.key === "Enter" && next !== null && activeCell !== null && worksheet !== null) {
                const existing = worksheet.findCell(activeCell.r + 1, activeCell.c + 1);
                applyCellValue(
                  worksheet.name,
                  activeCell,
                  draftToExcelValue(parseDraft(next), existing?.value ?? null),
                );
              }
              viewportRef.current?.focus();
            }
          }}
          onBlur={() => {
            if (formulaDraft !== null && activeCell !== null && worksheet !== null) {
              const existing = worksheet.findCell(activeCell.r + 1, activeCell.c + 1);
              applyCellValue(
                worksheet.name,
                activeCell,
                draftToExcelValue(parseDraft(formulaDraft), existing?.value ?? null),
              );
            }
            setFormulaDraft(null);
          }}
          disabled={activeCell === null || (activeCell !== null && !editableAt(activeCell.r, activeCell.c))}
          placeholder={activeCell === null ? "Select a cell" : ""}
          className="h-6 min-w-24 flex-1 border-0 bg-transparent font-mono text-[11px] outline-none placeholder:text-muted-foreground/60 disabled:opacity-50"
        />

        <button
          type="button"
          onClick={() => setFindOpen((open) => !open)}
          title="Find and replace (Ctrl/Cmd+F)"
          aria-pressed={findOpen}
          className={[
            "rounded px-2 py-0.5 text-[11px]",
            findOpen
              ? "bg-accent text-accent-foreground"
              : "text-muted-foreground hover:bg-accent/60",
          ].join(" ")}
        >
          Find
        </button>

        {isDelimited ? (
          <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
            <span>Encoding</span>
            <select
              value={csvEncoding}
              onChange={(event) => reDecodeCsv(event.target.value as CsvEncoding)}
              className="h-6 rounded border border-border bg-background px-1 text-[11px] text-foreground"
            >
              {CSV_ENCODINGS.map((item) => (
                <option key={item} value={item}>
                  {csvEncodingLabel(item)}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]" disabled={copyBusy}>
              Save a copy
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64">
            <DropdownMenuLabel>Download a copy as</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {COPY_FORMATS.map((item) => (
              <DropdownMenuItem key={item} onSelect={() => void saveCopy(item)}>
                {FORMAT_LABELS[item]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        {sheet ? (
          <span
            title="This sheet is protected; only unlocked cells can be edited"
            className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700"
          >
            Protected
          </span>
        ) : null}
        {metrics.autoFilter !== null ? (
          <span
            title={`AutoFilter ${XLSX.utils.encode_range({
              s: metrics.autoFilter.s,
              e: metrics.autoFilter.e,
            })}${metrics.sortState !== undefined ? " (sorted)" : ""}`}
            className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-700"
          >
            Filter
          </span>
        ) : null}
        {freezeRows > 0 || freezeCols > 0 ? (
          <span
            title={`Frozen panes: ${freezeRows} row(s), ${freezeCols} column(s)`}
            className="rounded bg-slate-500/15 px-1.5 py-0.5 text-[10px] text-slate-600"
          >
            Frozen
          </span>
        ) : null}
        {notice !== null ? (
          <span className="ml-auto truncate text-[11px] text-destructive">{notice}</span>
        ) : null}
      </div>

      {findOpen ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border/60 bg-muted/20 px-2 py-1">
          <input
            autoFocus
            value={findQuery}
            onChange={(event) => setFindQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                stepMatch(event.shiftKey ? -1 : 1);
              }
            }}
            placeholder="Find in sheet"
            className="h-6 w-40 rounded border border-border bg-background px-1.5 text-[11px] outline-none focus:border-ring"
          />
          <input
            value={replaceText}
            onChange={(event) => setReplaceText(event.target.value)}
            placeholder="Replace with"
            className="h-6 w-40 rounded border border-border bg-background px-1.5 text-[11px] outline-none focus:border-ring"
          />
          <button
            type="button"
            onClick={() => stepMatch(-1)}
            disabled={matches.length === 0}
            title="Previous match (Shift+Enter)"
            className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent disabled:opacity-40"
          >
            ▲
          </button>
          <button
            type="button"
            onClick={() => stepMatch(1)}
            disabled={matches.length === 0}
            title="Next match (Enter)"
            className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent disabled:opacity-40"
          >
            ▼
          </button>
          <span className="min-w-16 text-[11px] text-muted-foreground">
            {matches.length === 0
              ? findQuery === ""
                ? "Type to search"
                : "No matches"
              : `${safeMatchIndex + 1} of ${matches.length}`}
          </span>
          <button
            type="button"
            onClick={replaceCurrent}
            disabled={matches.length === 0}
            className="rounded border border-border px-1.5 py-0.5 text-[11px] hover:bg-accent disabled:opacity-40"
          >
            Replace
          </button>
          <button
            type="button"
            onClick={replaceAll}
            disabled={matches.length === 0}
            className="rounded border border-border px-1.5 py-0.5 text-[11px] hover:bg-accent disabled:opacity-40"
          >
            Replace all
          </button>
          <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
            <input
              type="checkbox"
              checked={matchCase}
              onChange={(event) => setMatchCase(event.target.checked)}
            />
            Match case
          </label>
          <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
            <input
              type="checkbox"
              checked={wholeCell}
              onChange={(event) => setWholeCell(event.target.checked)}
            />
            Whole cell
          </label>
          <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
            <input
              type="checkbox"
              checked={allSheets}
              onChange={(event) => setAllSheets(event.target.checked)}
            />
            All sheets
          </label>
          <button
            type="button"
            onClick={() => setFindOpen(false)}
            className="ml-auto rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent"
          >
            Close
          </button>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0">
          <div
            className="shrink-0"
            style={{ width: ROW_HEADER_WIDTH, height: HEADER_HEIGHT, backgroundColor: HEADER_BG }}
          />
          <div className="relative flex-1 overflow-hidden" style={{ height: HEADER_HEIGHT }}>
            <div
              style={{
                position: "absolute",
                inset: 0,
                backgroundColor: HEADER_BG,
              }}
            />
            <div
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: totalWidth,
                height: HEADER_HEIGHT,
                transform: `translateX(${-scroll.left}px)`,
              }}
            >
              {columnHeaders}
            </div>
          </div>
        </div>

        <div className="flex min-h-0 flex-1">
          <div className="relative shrink-0 overflow-hidden" style={{ width: ROW_HEADER_WIDTH }}>
            <div style={{ position: "absolute", inset: 0, backgroundColor: HEADER_BG }} />
            <div
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: ROW_HEADER_WIDTH,
                height: totalHeight,
                transform: `translateY(${-scroll.top}px)`,
              }}
            >
              {rowHeaders}
            </div>
          </div>

          <div
            ref={viewportRef}
            tabIndex={0}
            className="min-h-0 flex-1 overflow-auto outline-none"
            style={{ backgroundColor: "#ffffff" }}
            onScroll={(event) => {
              const target = event.currentTarget;
              setScroll({ left: target.scrollLeft, top: target.scrollTop });
            }}
            onMouseDown={onViewportMouseDown}
            onDoubleClick={onViewportDoubleClick}
            onKeyDown={onKeyDown}
          >
            <div
              style={{
                position: "relative",
                width: totalWidth,
                height: totalHeight,
                backgroundColor: "#ffffff",
              }}
            >
              {metrics.background !== null ? (
                <div
                  aria-hidden
                  style={{
                    position: "absolute",
                    inset: 0,
                    backgroundImage: `url(${metrics.background})`,
                    backgroundRepeat: "repeat",
                    pointerEvents: "none",
                  }}
                />
              ) : null}
              {images.map((image, index) => (
                <img
                  key={`img-${index}`}
                  src={image.dataUrl}
                  alt=""
                  draggable={false}
                  style={{
                    position: "absolute",
                    left: image.x,
                    top: image.y,
                    width: image.width,
                    height: image.height,
                    pointerEvents: "none",
                    zIndex: 2,
                  }}
                />
              ))}
              {cells}
              {editOverlay}
              {activeList !== null ? (
                <datalist id="finder-sheet-validation-list">
                  {activeList.map((option) => (
                    <option key={option} value={option} />
                  ))}
                </datalist>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {sheetNames.length > 1 ? (
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-t border-border/60 px-2 py-1">
          {sheetNames.map((name, index) => {
            const ws = workbook?.getWorksheet(name);
            const hidden = ws?.state === "hidden" || ws?.state === "veryHidden";
            return (
              <button
                key={name}
                type="button"
                className={[
                  "shrink-0 rounded px-2 py-0.5 text-[11px]",
                  index === sheetIndex
                    ? "bg-accent text-accent-foreground"
                    : hidden
                      ? "text-muted-foreground/60 italic hover:bg-accent/50"
                      : "text-muted-foreground hover:bg-accent/50",
                ].join(" ")}
                title={hidden ? `${name} (hidden)` : name}
                onClick={() => changeSheet(index)}
              >
                {name}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
