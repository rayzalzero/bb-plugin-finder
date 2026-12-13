import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import * as XLSX from "xlsx";
import { extensionOf, type OfficeKind } from "@/lib/file-kind";
import { base64ToBytes, bytesToBase64 } from "@/lib/text";
import type { OfficeViewerProps } from "./OfficeViewer";

/**
 * The spreadsheet viewer: a virtualized grid over a SheetJS workbook, in the
 * shape VS Code's Office Viewer gave spreadsheets — open, edit cells and
 * formulas, save back to the same file.
 *
 * The workbook object is the model: parsing fills it, a cell edit mutates it,
 * and saving serializes the whole workbook back. The grid renders only the
 * visible window, so a hundred-thousand-row sheet costs what the screen costs.
 */

const ROW_HEIGHT = 24;
const HEADER_HEIGHT = 24;
const ROW_HEADER_WIDTH = 48;
const DEFAULT_COLUMN_WIDTH = 96;
/** Cells rendered beyond the viewport on every side, so scrolling never whites out. */
const OVERSCAN_CELLS = 8;
/** A draft emit waits for the keystrokes to settle; Save flushes it anyway. */
const EMIT_DEBOUNCE_MS = 400;
const UNDO_LIMIT = 200;

const BOOK_TYPES: Record<string, "xlsx" | "xlsm" | "xls" | "ods" | "csv"> = {
  xlsx: "xlsx",
  xlsm: "xlsm",
  xls: "xls",
  ods: "ods",
  csv: "csv",
};

interface CellPos {
  r: number;
  c: number;
}

interface Selection {
  anchor: CellPos;
  focus: CellPos;
}

interface CellChange {
  sheet: string;
  addr: string;
  /** The cell before the edit; undefined when the edit created it. */
  prev: XLSX.CellObject | undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function encodeAddress(pos: CellPos): string {
  return XLSX.utils.encode_cell(pos);
}

/**
 * The text a cell shows. `w` is the formatted value the file itself carries
 * (read with `cellText`), so a number stays a number and a date stays a date;
 * a formula with no cached result shows itself, because the alternative — an
 * empty cell — would look like the edit was lost until Excel recalculates.
 */
function displayOf(cell: XLSX.CellObject | undefined): string {
  if (cell === undefined) return "";
  if (cell.w !== undefined) return cell.w;
  if (cell.f !== undefined) return `=${cell.f}`;
  const value = cell.v;
  if (value === undefined || value === null) return "";
  if (value instanceof Date) return value.toLocaleDateString();
  return String(value);
}

/** The unformatted content for the formula bar and the clipboard. */
function rawOf(cell: XLSX.CellObject | undefined): string {
  if (cell === undefined) return "";
  if (cell.f !== undefined) return `=${cell.f}`;
  const value = cell.v;
  if (value === undefined || value === null) return "";
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/** What a typed cell becomes. Numbers stay numbers; `=…` becomes a formula. */
function cellFromDraft(draft: string): XLSX.CellObject | null {
  if (draft.trim() === "") return null;
  if (draft.startsWith("=")) {
    // The cached value is whatever the cell held before (or zero): the pane
    // cannot recalculate, so the formula shows until Excel does.
    return { t: "n", v: 0, f: draft.slice(1) };
  }
  const number = Number(draft);
  if (Number.isFinite(number)) return { t: "n", v: number };
  const lower = draft.toLowerCase();
  if (lower === "true") return { t: "b", v: true };
  if (lower === "false") return { t: "b", v: false };
  return { t: "s", v: draft };
}

export default function SheetViewer({
  path,
  value,
  encoding,
  handle,
  onChange,
  onRequestSave,
}: OfficeViewerProps) {
  const workbookRef = useRef<XLSX.WorkBook | null>(null);
  const [sheetNames, setSheetNames] = useState<string[]>([]);
  const [sheetIndex, setSheetIndex] = useState(0);
  const [parseError, setParseError] = useState<string | null>(null);
  // The workbook mutates in place; this counter is what makes the grid re-read
  // it after a cell edit, undo, or paste.
  const [revision, setRevision] = useState(0);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [editing, setEditing] = useState<{ r: number; c: number; draft: string } | null>(null);
  const [formulaDraft, setFormulaDraft] = useState<string | null>(null);
  const [scroll, setScroll] = useState({ left: 0, top: 0 });
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const undoStack = useRef<CellChange[]>([]);
  const redoStack = useRef<CellChange[]>([]);
  const emitTimer = useRef<number | null>(null);
  const lastEmitted = useRef<string | null>(null);
  const dragRef = useRef(false);

  const bump = useCallback(() => setRevision((count) => count + 1), []);

  const bookType = useMemo(() => BOOK_TYPES[extensionOf(path)] ?? "xlsx", [path]);

  const parse = useCallback(
    (input: string, inputEncoding: "utf8" | "base64") => {
      try {
        const workbook =
          inputEncoding === "base64"
            ? XLSX.read(base64ToBytes(input), {
                type: "array",
                cellText: true,
                cellNF: true,
                cellStyles: true,
                cellDates: true,
              })
            : XLSX.read(input, {
                type: "string",
                cellText: true,
                cellNF: true,
                cellStyles: true,
                cellDates: true,
              });
        workbookRef.current = workbook;
        setSheetNames([...workbook.SheetNames]);
        setSheetIndex(0);
        setSelection(null);
        setEditing(null);
        setFormulaDraft(null);
        undoStack.current = [];
        redoStack.current = [];
        setParseError(null);
        // A fresh parse is a new document: whatever the tab held is stale.
        lastEmitted.current = null;
        bump();
      } catch (cause) {
        workbookRef.current = null;
        setSheetNames([]);
        setParseError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [bump],
  );

  // The tab hands over the draft over the file, so a value equal to the last
  // emit is the viewer's own work landing (or a save writing those bytes back)
  // — re-parsing it would throw away the caret, the selection, and the undo
  // stack for nothing.
  useEffect(() => {
    if (value === lastEmitted.current) return;
    parse(value, encoding);
  }, [value, encoding, parse]);

  const serialize = useCallback((): string | null => {
    const workbook = workbookRef.current;
    if (workbook === null) return null;
    try {
      if (bookType === "csv") {
        // A CSV is one sheet: the first one, as text.
        return XLSX.write(workbook, {
          type: "string",
          bookType: "csv",
          sheet: workbook.SheetNames[0],
        });
      }
      const out = XLSX.write(workbook, {
        type: "array",
        bookType,
        cellStyles: true,
      });
      return bytesToBase64(new Uint8Array(out));
    } catch {
      return null;
    }
  }, [bookType]);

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
      emit(serialize());
    }, EMIT_DEBOUNCE_MS);
  }, [emit, serialize]);

  const flush = useCallback((): string | null => {
    if (emitTimer.current !== null) {
      window.clearTimeout(emitTimer.current);
      emitTimer.current = null;
    }
    const serialized = serialize();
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
  const worksheet = useMemo(
    () => (workbookRef.current !== null && sheetName !== null ? workbookRef.current.Sheets[sheetName] : null),
    // The workbook mutates in place, so `revision` — not the sheet name — is
    // what makes this memo re-read the cells after an edit.
    [sheetName, revision],
  );

  const dimensions = useMemo(() => {
    if (worksheet === null || worksheet["!ref"] === undefined) {
      return { rowCount: 1, colCount: 1 };
    }
    const range = XLSX.utils.decode_range(worksheet["!ref"]);
    return {
      rowCount: Math.max(1, range.e.r + 1),
      colCount: Math.max(1, range.e.c + 1),
    };
  }, [worksheet, revision]);

  const { rowCount, colCount } = dimensions;

  const columnWidths = useMemo(() => {
    const widths = new Array<number>(colCount).fill(DEFAULT_COLUMN_WIDTH);
    const cols = worksheet?.["!cols"];
    if (Array.isArray(cols)) {
      cols.forEach((col, index) => {
        if (index < colCount && col !== undefined && typeof col.wch === "number") {
          widths[index] = clamp(Math.round(col.wch * 7) + 5, 40, 600);
        }
      });
    }
    return widths;
  }, [worksheet, colCount, revision]);

  // Prefix sums turn "which column is under x" into one binary search, and the
  // same array positions every visible header and cell.
  const columnOffsets = useMemo(() => {
    const offsets = new Float64Array(colCount + 1);
    for (let index = 0; index < colCount; index += 1) {
      offsets[index + 1] = offsets[index] + columnWidths[index];
    }
    return offsets;
  }, [columnWidths, colCount]);

  const totalWidth = columnOffsets[colCount] ?? 0;
  const totalHeight = rowCount * ROW_HEIGHT;

  const columnAtOffset = useCallback(
    (offset: number): number => {
      // First column whose right edge passes `offset`.
      let low = 0;
      let high = colCount - 1;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (columnOffsets[mid + 1] <= offset) low = mid + 1;
        else high = mid;
      }
      return clamp(low, 0, colCount - 1);
    },
    [columnOffsets, colCount],
  );

  const firstVisibleColumn = columnAtOffset(Math.max(0, scroll.left - OVERSCAN_CELLS * DEFAULT_COLUMN_WIDTH));
  const lastVisibleColumn = columnAtOffset(
    scroll.left + Math.max(viewportSize.width, DEFAULT_COLUMN_WIDTH * 2) +
      OVERSCAN_CELLS * DEFAULT_COLUMN_WIDTH,
  );
  const firstVisibleRow = clamp(
    Math.floor(scroll.top / ROW_HEIGHT) - OVERSCAN_CELLS,
    0,
    Math.max(0, rowCount - 1),
  );
  const lastVisibleRow = clamp(
    Math.floor((scroll.top + Math.max(viewportSize.height, ROW_HEIGHT * 2)) / ROW_HEIGHT) +
      OVERSCAN_CELLS,
    0,
    Math.max(0, rowCount - 1),
  );

  // Merged regions: the anchor carries the content, the covered cells render
  // nothing. Merges are not edited in this version, so the maps are built once
  // per worksheet rather than per revision.
  const mergeInfo = useMemo(() => {
    const covered = new Map<string, CellPos>();
    const anchors = new Map<string, CellPos>();
    const merges = worksheet?.["!merges"] ?? [];
    for (const merge of merges) {
      anchors.set(`${merge.s.r},${merge.s.c}`, { r: merge.e.r, c: merge.e.c });
      for (let r = merge.s.r; r <= merge.e.r; r += 1) {
        for (let c = merge.s.c; c <= merge.e.c; c += 1) {
          if (r !== merge.s.r || c !== merge.s.c) covered.set(`${r},${c}`, { r: merge.s.r, c: merge.s.c });
        }
      }
    }
    return { covered, anchors };
  }, [worksheet]);

  const selectionRange = useMemo(() => {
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
      selectionRange !== null && r >= selectionRange.s.r && r <= selectionRange.e.r && c >= selectionRange.s.c && c <= selectionRange.e.c,
    [selectionRange],
  );

  // Keep `!ref` growing with the edits: a paste past the used range would
  // otherwise land outside the grid the pane draws.
  const expandRange = useCallback(
    (worksheet: XLSX.WorkSheet, pos: CellPos) => {
      const existing =
        worksheet["!ref"] !== undefined
          ? XLSX.utils.decode_range(worksheet["!ref"])
          : { s: { r: 0, c: 0 }, e: { r: -1, c: -1 } };
      existing.s.r = Math.min(existing.s.r, pos.r);
      existing.s.c = Math.min(existing.s.c, pos.c);
      existing.e.r = Math.max(existing.e.r, pos.r);
      existing.e.c = Math.max(existing.e.c, pos.c);
      worksheet["!ref"] = XLSX.utils.encode_range(existing);
    },
    [],
  );

  const applyCell = useCallback(
    (worksheet: XLSX.WorkSheet, sheet: string, pos: CellPos, next: XLSX.CellObject | null) => {
      const addr = encodeAddress(pos);
      const prev = worksheet[addr];
      if (next === null) delete worksheet[addr];
      else worksheet[addr] = next;
      if (next !== null) expandRange(worksheet, pos);
      undoStack.current.push({ sheet, addr, prev });
      if (undoStack.current.length > UNDO_LIMIT) undoStack.current.shift();
      redoStack.current = [];
      bump();
      scheduleEmit();
    },
    [bump, expandRange, scheduleEmit],
  );

  const applyCells = useCallback(
    (worksheet: XLSX.WorkSheet, sheet: string, changes: Array<{ pos: CellPos; cell: XLSX.CellObject | null }>) => {
      for (const change of changes) {
        const addr = encodeAddress(change.pos);
        const prev = worksheet[addr];
        if (change.cell === null) delete worksheet[addr];
        else worksheet[addr] = change.cell;
        if (change.cell !== null) expandRange(worksheet, change.pos);
        undoStack.current.push({ sheet, addr, prev });
      }
      if (undoStack.current.length > UNDO_LIMIT) {
        undoStack.current = undoStack.current.slice(-UNDO_LIMIT);
      }
      redoStack.current = [];
      bump();
      scheduleEmit();
    },
    [bump, expandRange, scheduleEmit],
  );

  const walkUndo = useCallback(
    (stack: { current: CellChange[] }, into: { current: CellChange[] }) => {
      const change = stack.current.pop();
      if (change === undefined) return;
      const workbook = workbookRef.current;
      if (workbook === null) return;
      const worksheet = workbook.Sheets[change.sheet];
      if (worksheet === undefined) return;
      if (change.prev === undefined) delete worksheet[change.addr];
      else worksheet[change.addr] = change.prev;
      into.current.push(change);
      bump();
      scheduleEmit();
    },
    [bump, scheduleEmit],
  );

  const undo = useCallback(() => walkUndo(undoStack, redoStack), [walkUndo, redoStack]);
  const redo = useCallback(() => walkUndo(redoStack, undoStack), [walkUndo, undoStack]);

  // A cell under the pointer: the viewport scrolls, so the position is the
  // pointer relative to the scroll content, not the client box.
  const cellAtClient = useCallback(
    (clientX: number, clientY: number): CellPos | null => {
      const viewport = viewportRef.current;
      if (viewport === null) return null;
      const rect = viewport.getBoundingClientRect();
      const r = Math.floor((clientY - rect.top + viewport.scrollTop) / ROW_HEIGHT);
      const c = columnAtOffset(clientX - rect.left + viewport.scrollLeft);
      return { r: clamp(r, 0, rowCount - 1), c };
    },
    [columnAtOffset, rowCount],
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

  const startEdit = useCallback((pos: CellPos, initial?: string) => {
    const worksheet =
      workbookRef.current !== null && sheetName !== null
        ? workbookRef.current.Sheets[sheetName]
        : null;
    const cell = worksheet?.[encodeAddress(pos)];
    setEditing({
      r: pos.r,
      c: pos.c,
      draft: initial ?? rawOf(cell),
    });
  }, [sheetName]);

  const commitEdit = useCallback(
    (movement: "down" | "right" | "none") => {
      const current = editing;
      if (current === null) return;
      setEditing(null);
      const worksheet =
        workbookRef.current !== null && sheetName !== null
          ? workbookRef.current.Sheets[sheetName]
          : null;
      if (worksheet === null) return;
      applyCell(worksheet, sheetName, { r: current.r, c: current.c }, cellFromDraft(current.draft));
      if (movement === "down") moveFocus(1, 0, false);
      else if (movement === "right") moveFocus(0, 1, false);
      else viewportRef.current?.focus();
    },
    [applyCell, editing, moveFocus, sheetName],
  );

  const clearSelection = useCallback(() => {
    const range = selectionRange;
    const worksheet =
      range !== null && workbookRef.current !== null && sheetName !== null
        ? workbookRef.current.Sheets[sheetName]
        : null;
    if (range === null || worksheet === null) return;
    const changes: Array<{ pos: CellPos; cell: XLSX.CellObject | null }> = [];
    for (let r = range.s.r; r <= range.e.r; r += 1) {
      for (let c = range.s.c; c <= range.e.c; c += 1) {
        if (worksheet[encodeAddress({ r, c })] !== undefined) changes.push({ pos: { r, c }, cell: null });
      }
    }
    if (changes.length > 0) applyCells(worksheet, sheetName, changes);
  }, [applyCells, selectionRange, sheetName]);

  const copySelection = useCallback(
    (cut: boolean) => {
      const range = selectionRange;
      const worksheet =
        range !== null && workbookRef.current !== null && sheetName !== null
          ? workbookRef.current.Sheets[sheetName]
          : null;
      if (range === null || worksheet === null) return;
      const lines: string[] = [];
      for (let r = range.s.r; r <= range.e.r; r += 1) {
        const cells: string[] = [];
        for (let c = range.s.c; c <= range.e.c; c += 1) {
          cells.push(rawOf(worksheet[encodeAddress({ r, c })]));
        }
        lines.push(cells.join("\t"));
      }
      void navigator.clipboard.writeText(lines.join("\n"));
      if (cut) clearSelection();
    },
    [clearSelection, selectionRange, sheetName],
  );

  const pasteFromClipboard = useCallback(() => {
    void navigator.clipboard.readText().then((text) => {
      const worksheet =
        workbookRef.current !== null && sheetName !== null
          ? workbookRef.current.Sheets[sheetName]
          : null;
      if (worksheet === null) return;
      const rows = text
        .split("\n")
        .map((line) => line.replace(/\r$/, ""))
        .filter((line, index, all) => line !== "" || index < all.length - 1);
      const origin = selection?.focus ?? { r: 0, c: 0 };
      const changes: Array<{ pos: CellPos; cell: XLSX.CellObject | null }> = [];
      rows.forEach((line, rowOffset) => {
        line.split("\t").forEach((field, columnOffset) => {
          changes.push({
            pos: { r: origin.r + rowOffset, c: origin.c + columnOffset },
            cell: cellFromDraft(field),
          });
        });
      });
      if (changes.length > 0) {
        applyCells(worksheet, sheetName, changes);
        const last = rows[rows.length - 1];
        setFocus(
          { r: origin.r + Math.max(0, rows.length - 1), c: origin.c + (last?.split("\t").length ?? 1) - 1 },
          false,
        );
      }
    });
  }, [applyCells, selection, setFocus, sheetName]);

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
          moveFocus(Math.max(1, Math.floor(viewportSize.height / ROW_HEIGHT) - 1), 0, event.shiftKey);
          return;
        case "PageUp":
          event.preventDefault();
          moveFocus(-Math.max(1, Math.floor(viewportSize.height / ROW_HEIGHT) - 1), 0, event.shiftKey);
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

      // A printable character starts an edit with that character, the way a
      // spreadsheet replaces the cell instead of appending to it.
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
      setFocus(pos, event.shiftKey);
      dragRef.current = true;
    },
    [cellAtClient, commitEdit, editing, setFocus],
  );

  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      if (!dragRef.current) return;
      const pos = cellAtClient(event.clientX, event.clientY);
      if (pos !== null) setSelection((current) => (current === null ? null : { anchor: current.anchor, focus: pos }));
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
  }, []);

  // Focus the grid once the document is there, so the keyboard works at once.
  useEffect(() => {
    if (sheetNames.length > 0 && parseError === null) viewportRef.current?.focus();
  }, [sheetNames.length, parseError]);

  if (parseError !== null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground">
        <span>This workbook could not be parsed.</span>
        <span className="max-w-prose font-mono text-xs">{parseError}</span>
      </div>
    );
  }
  if (sheetName === null || worksheet === null) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-sm text-muted-foreground">
        {value === "" ? "This file is empty." : "Reading the workbook…"}
      </div>
    );
  }

  const activeCell = selection?.focus ?? null;
  const activeWorksheet = worksheet;
  const activeRaw = activeCell !== null ? rawOf(activeWorksheet[encodeAddress(activeCell)]) : "";

  const cells: ReactNode[] = [];
  const columnHeaders: ReactNode[] = [];
  const rowHeaders: ReactNode[] = [];

  for (let r = firstVisibleRow; r <= lastVisibleRow; r += 1) {
    rowHeaders.push(
      <div
        key={`row-${r}`}
        className="absolute flex items-center justify-end border-b border-r border-border/60 bg-muted/40 px-1.5 font-mono text-[10px] text-muted-foreground"
        style={{ top: r * ROW_HEIGHT, height: ROW_HEIGHT, left: 0, width: ROW_HEADER_WIDTH }}
      >
        {r + 1}
      </div>,
    );
    for (let c = firstVisibleColumn; c <= lastVisibleColumn; c += 1) {
      const covered = mergeInfo.covered.get(`${r},${c}`);
      if (covered !== undefined && (covered.r !== r || covered.c !== c)) continue;
      const cell = activeWorksheet[encodeAddress({ r, c })];
      // A merge anchor spans its whole region; every other cell is one box.
      const mergeEnd = mergeInfo.anchors.get(`${r},${c}`);
      const width =
        mergeEnd !== undefined ? columnOffsets[mergeEnd.c + 1] - columnOffsets[c] : columnWidths[c];
      const height =
        mergeEnd !== undefined ? (mergeEnd.r - r + 1) * ROW_HEIGHT : ROW_HEIGHT;
      const selected = isInSelection(r, c);
      const isActive = selection !== null && selection.focus.r === r && selection.focus.c === c;
      const isEditing = editing !== null && editing.r === r && editing.c === c;
      cells.push(
        <div
          key={`cell-${r}-${c}`}
          className={[
            "absolute overflow-hidden whitespace-nowrap border-b border-r border-border/40 px-1.5 text-xs",
            cell !== undefined && cell.t === "n" ? "text-right" : "",
            selected ? "bg-accent/30" : "",
            isActive ? "outline outline-1 -outline-offset-1 outline-ring" : "",
          ].join(" ")}
          style={{
            left: columnOffsets[c],
            top: r * ROW_HEIGHT,
            width: Math.max(width, 1),
            height: Math.max(height, 1),
            lineHeight: `${ROW_HEIGHT - 2}px`,
          }}
          title={displayOf(cell)}
        >
          {isEditing ? null : displayOf(cell)}
        </div>,
      );
    }
  }

  for (let c = firstVisibleColumn; c <= lastVisibleColumn; c += 1) {
    columnHeaders.push(
      <div
        key={`col-${c}`}
        className="absolute bottom-0 flex items-center justify-center border-b border-r border-border/60 bg-muted/40 font-mono text-[10px] text-muted-foreground"
        style={{
          left: columnOffsets[c],
          width: columnWidths[c],
          height: HEADER_HEIGHT,
        }}
      >
        {XLSX.utils.encode_col(c)}
      </div>,
    );
  }

  const editOverlay =
    editing !== null &&
    editing.r >= firstVisibleRow &&
    editing.r <= lastVisibleRow &&
    editing.c >= firstVisibleColumn &&
    editing.c <= lastVisibleColumn ? (
      <input
        autoFocus
        value={editing.draft}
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
        className="absolute z-10 border border-ring bg-background px-1.5 text-xs outline-none"
        style={{
          left: columnOffsets[editing.c],
          top: editing.r * ROW_HEIGHT,
          width: Math.max(columnWidths[editing.c], 48),
          height: ROW_HEIGHT,
          lineHeight: `${ROW_HEIGHT - 2}px`,
        }}
      />
    ) : null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Formula bar: the active cell's reference and raw content — a formula
          shows as `=…`, everything else as the value it holds. */}
      <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border/60 px-2">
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
                applyCell(worksheet, sheetName, activeCell, cellFromDraft(next));
              }
              viewportRef.current?.focus();
            }
          }}
          onBlur={() => {
            if (formulaDraft !== null && activeCell !== null) {
              applyCell(worksheet, sheetName, activeCell, cellFromDraft(formulaDraft));
            }
            setFormulaDraft(null);
          }}
          disabled={activeCell === null}
          placeholder={activeCell === null ? "Select a cell" : ""}
          className="h-5 flex-1 border-0 bg-transparent font-mono text-[11px] outline-none placeholder:text-muted-foreground/60 disabled:opacity-50"
        />
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        {/* Header row: corner + the column letters, scrolled in sync. */}
        <div className="flex shrink-0">
          <div
            className="shrink-0 border-b border-r border-border/60 bg-muted/40"
            style={{ width: ROW_HEADER_WIDTH, height: HEADER_HEIGHT }}
          />
          <div className="relative flex-1 overflow-hidden" style={{ height: HEADER_HEIGHT }}>
            <div
              className="absolute top-0 left-0"
              style={{ width: totalWidth, transform: `translateX(${-scroll.left}px)` }}
            >
              {columnHeaders}
            </div>
          </div>
        </div>

        <div className="flex min-h-0 flex-1">
          {/* Row headers, scrolled in sync. */}
          <div
            className="relative shrink-0 overflow-hidden"
            style={{ width: ROW_HEADER_WIDTH }}
          >
            <div
              className="absolute top-0 left-0"
              style={{ height: totalHeight, transform: `translateY(${-scroll.top}px)` }}
            >
              {rowHeaders}
            </div>
          </div>

          <div
            ref={viewportRef}
            tabIndex={0}
            className="min-h-0 flex-1 overflow-auto outline-none"
            onScroll={(event) => {
              const target = event.currentTarget;
              setScroll({ left: target.scrollLeft, top: target.scrollTop });
            }}
            onMouseDown={onViewportMouseDown}
            onKeyDown={onKeyDown}
          >
            <div className="relative" style={{ width: totalWidth, height: totalHeight }}>
              {cells}
              {editOverlay}
            </div>
          </div>
        </div>
      </div>

      {sheetNames.length > 1 ? (
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-t border-border/60 px-2 py-1">
          {sheetNames.map((name, index) => (
            <button
              key={name}
              type="button"
              className={[
                "shrink-0 rounded px-2 py-0.5 text-[11px]",
                index === sheetIndex
                  ? "bg-accent text-accent-foreground"
                  : "text-muted-foreground hover:bg-accent/50",
              ].join(" ")}
              onClick={() => {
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
              }}
            >
              {name}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}