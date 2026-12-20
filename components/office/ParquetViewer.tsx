import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  parquetMetadataAsync,
  parquetReadObjects,
  parquetSchema,
  type AsyncBuffer,
  type FileMetaData,
  type ParquetRow,
  type SchemaElement,
} from "hyparquet";
import { getPhysicalColumns } from "hyparquet/src/schema.js";
import { parquetWriteBuffer, type BasicType, type ColumnSource } from "hyparquet-writer";
import { base64ToBytes, bytesToBase64 } from "@/lib/text";
import { PaneCentered } from "@/components/FilePaneChrome";
import type { OfficeViewerProps } from "./OfficeViewer";

/**
 * The Parquet viewer: hyparquet decodes the columnar file into rows, the grid
 * pages through them, and double-clicking a scalar cell edits it. A save
 * re-encodes every row with hyparquet-writer so the file stays real Parquet.
 *
 * Rows are read eagerly because Parquet's row groups make random access cheap
 * only through a full column scan; the grid pages the decoded table instead of
 * re-reading the file.
 */

const PAGE_SIZE = 100;

interface ColumnInfo {
  name: string;
  type: string;
}

interface ParquetState {
  file: AsyncBuffer;
  metadata: FileMetaData;
  columns: ColumnInfo[];
  rowCount: number;
  createdBy: string | null;
}

function asyncBufferFromBytes(bytes: Uint8Array): AsyncBuffer {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return {
    byteLength: buffer.byteLength,
    slice(start: number, end?: number): ArrayBuffer {
      return buffer.slice(start, end ?? buffer.byteLength);
    },
  };
}

function formatSchemaType(element: SchemaElement | undefined): string {
  if (element === undefined) return "UNKNOWN";
  if (element.logical_type?.type !== undefined) return String(element.logical_type.type);
  if (element.converted_type !== undefined) return String(element.converted_type);
  return element.type !== undefined ? String(element.type) : "UNKNOWN";
}

function findLeaf(
  tree: ReturnType<typeof parquetSchema>,
  pathParts: string[],
): ReturnType<typeof parquetSchema>["element"] | null {
  if (pathParts.length === 0) return tree.element.type !== undefined ? tree.element : null;
  const [head, ...rest] = pathParts;
  for (const child of tree.children) {
    if (child.element.name === head) return findLeaf(child, rest);
  }
  return null;
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function inferType(values: unknown[]): BasicType {
  let hasFloat = false;
  let hasBigInt = false;
  let hasDate = false;
  let hasBoolean = false;
  let hasNumber = false;
  let nonNull = 0;
  for (const value of values) {
    if (value === null || value === undefined) continue;
    nonNull += 1;
    if (typeof value === "boolean") hasBoolean = true;
    else if (typeof value === "bigint") hasBigInt = true;
    else if (value instanceof Date) hasDate = true;
    else if (typeof value === "number") {
      hasNumber = true;
      if (!Number.isInteger(value)) hasFloat = true;
    } else {
      return "STRING";
    }
  }
  if (nonNull === 0) return "STRING";
  if (hasBoolean && !hasNumber && !hasBigInt && !hasDate) return "BOOLEAN";
  if (hasDate && !hasNumber && !hasBigInt && !hasBoolean) return "TIMESTAMP";
  if (hasBigInt && !hasFloat && !hasDate && !hasBoolean) return "INT64";
  if (hasNumber && !hasFloat && !hasBigInt && !hasDate && !hasBoolean) return "INT32";
  if (hasNumber && !hasBigInt && !hasDate && !hasBoolean) return "DOUBLE";
  return "STRING";
}

function normalizeForWrite(value: unknown, type: BasicType): unknown {
  if (value === null || value === undefined) return null;
  if (type === "STRING") {
    if (typeof value === "object") {
      if (value instanceof Date) return value.toISOString();
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    }
    return String(value);
  }
  if (type === "BOOLEAN") return Boolean(value);
  if (type === "TIMESTAMP") {
    if (value instanceof Date) return value;
    const date = new Date(value as string | number);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (type === "INT64") {
    if (typeof value === "bigint") return value;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? BigInt(Math.trunc(numeric)) : 0n;
  }
  if (type === "INT32" || type === "FLOAT" || type === "DOUBLE") {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return String(value);
}

function parseInput(text: string, type: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const upper = type.toUpperCase();
  if (upper.includes("BOOL")) {
    if (/^(true|1|yes)$/i.test(trimmed)) return true;
    if (/^(false|0|no)$/i.test(trimmed)) return false;
    return trimmed;
  }
  if (
    upper.includes("INT") ||
    upper.includes("FLOAT") ||
    upper.includes("DOUBLE") ||
    upper.includes("DECIMAL") ||
    upper.includes("NUM")
  ) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric)) return trimmed;
    return upper.includes("INT") && !upper.includes("INTERVAL") ? Math.trunc(numeric) : numeric;
  }
  if (upper.includes("JSON") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function isNestedType(type: string): boolean {
  const upper = type.toUpperCase();
  return upper.includes("STRUCT") || upper.includes("MAP") || upper.includes("LIST");
}

function writeParquet(columns: ColumnInfo[], rows: Array<Record<string, unknown>>): ArrayBuffer {
  const columnData: ColumnSource[] = [];
  for (const column of columns) {
    const values = rows.map((row) => row[column.name]);
    const type = inferType(values);
    columnData.push({
      name: column.name,
      data: values.map((value) => normalizeForWrite(value, type)) as ColumnSource["data"],
      type,
      nullable: true,
    });
  }
  return parquetWriteBuffer({ columnData }) as ArrayBuffer;
}

export default function ParquetViewer({
  value,
  encoding,
  handle,
  onChange,
}: OfficeViewerProps) {
  const [state, setState] = useState<ParquetState | null>(null);
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [page, setPage] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [editing, setEditing] = useState<{ row: number; column: string; draft: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const lastEmitted = useRef<string | null>(null);
  const emitTimer = useRef<number | null>(null);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    if (value === lastEmitted.current) return;
    let cancelled = false;
    setError(null);
    setBusy(true);
    setRows([]);
    setPage(0);
    setState(null);
    const bytes = encoding === "base64" ? base64ToBytes(value) : new TextEncoder().encode(value);
    void (async () => {
      const file = asyncBufferFromBytes(bytes);
      const metadata = await parquetMetadataAsync(file);
      const schema = parquetSchema(metadata);
      const physical = getPhysicalColumns(schema);
      const columns: ColumnInfo[] = physical.map((name) => ({
        name,
        type: formatSchemaType(findLeaf(schema, name.split(".")) ?? undefined),
      }));
      const rowCount = Number(metadata.num_rows);
      const loaded =
        rowCount > 0
          ? await parquetReadObjects({ file, metadata, rowStart: 0, rowEnd: rowCount })
          : [];
      if (cancelled) return;
      setState({
        file,
        metadata,
        columns,
        rowCount,
        createdBy: metadata.created_by ?? null,
      });
      setRows(loaded as Array<Record<string, unknown>>);
      lastEmitted.current = null;
    })()
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [value, encoding]);

  const serialize = useCallback(
    (nextRows: Array<Record<string, unknown>>): string | null => {
      const info = stateRef.current;
      if (info === null) return null;
      try {
        const buffer = writeParquet(info.columns, nextRows);
        return bytesToBase64(new Uint8Array(buffer));
      } catch (cause) {
        setNotice(failureText(cause));
        return null;
      }
    },
    [],
  );

  const scheduleEmit = useCallback(
    (nextRows: Array<Record<string, unknown>>) => {
      if (emitTimer.current !== null) window.clearTimeout(emitTimer.current);
      emitTimer.current = window.setTimeout(() => {
        emitTimer.current = null;
        const serialized = serialize(nextRows);
        if (serialized === null) return;
        lastEmitted.current = serialized;
        onChange(serialized);
      }, 500);
    },
    [onChange, serialize],
  );

  const flush = useCallback((): string | null => {
    if (emitTimer.current !== null) {
      window.clearTimeout(emitTimer.current);
      emitTimer.current = null;
    }
    const serialized = serialize(rowsRef.current);
    if (serialized !== null) {
      lastEmitted.current = serialized;
      onChange(serialized);
    }
    return serialized;
  }, [onChange, serialize]);

  useEffect(() => {
    handle.flush = flush;
    return () => {
      handle.flush = null;
      if (emitTimer.current !== null) window.clearTimeout(emitTimer.current);
    };
  }, [flush, handle]);

  const commitEdit = useCallback(() => {
    const current = editing;
    if (current === null) return;
    setEditing(null);
    const info = stateRef.current;
    if (info === null) return;
    const column = info.columns.find((entry) => entry.name === current.column);
    if (column === undefined || isNestedType(column.type)) return;
    const nextValue = parseInput(current.draft, column.type);
    const nextRows = rowsRef.current.map((row, index) =>
      index === current.row ? { ...row, [current.column]: nextValue } : row,
    );
    setRows(nextRows);
    scheduleEmit(nextRows);
  }, [editing, scheduleEmit]);

  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageRows = useMemo(
    () => rows.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE),
    [rows, safePage],
  );

  if (error !== null) {
    return <PaneCentered tone="error">Could not read this Parquet file: {error}</PaneCentered>;
  }
  if (busy || state === null) {
    return <PaneCentered>Reading the Parquet file…</PaneCentered>;
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/60 px-2 py-1 text-[11px] text-muted-foreground">
        <span>{state.rowCount.toLocaleString()} rows</span>
        <span>·</span>
        <span>{state.columns.length} columns</span>
        {state.createdBy !== null ? (
          <>
            <span>·</span>
            <span className="truncate">written by {state.createdBy}</span>
          </>
        ) : null}
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={() => setPage((current) => Math.max(0, current - 1))}
            disabled={safePage <= 0}
            className="rounded border border-border px-2 py-0.5 hover:bg-accent disabled:opacity-40"
          >
            ◀ Prev
          </button>
          <span className="font-mono">
            {safePage + 1} / {totalPages}
          </span>
          <button
            type="button"
            onClick={() => setPage((current) => Math.min(totalPages - 1, current + 1))}
            disabled={safePage >= totalPages - 1}
            className="rounded border border-border px-2 py-0.5 hover:bg-accent disabled:opacity-40"
          >
            Next ▶
          </button>
        </div>
        {notice !== null ? <span className="text-destructive">{notice}</span> : null}
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="sticky top-0 z-10 bg-muted/90 backdrop-blur">
            <tr>
              <th className="w-14 border-b border-r border-border/60 px-2 py-1 text-right font-mono text-[10px] font-normal text-muted-foreground">
                #
              </th>
              {state.columns.map((column) => (
                <th
                  key={column.name}
                  className="border-b border-r border-border/60 px-2 py-1 align-bottom"
                >
                  <div className="font-medium">{column.name}</div>
                  <div className="font-mono text-[10px] font-normal text-muted-foreground">
                    {column.type}
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pageRows.map((row, index) => {
              const absolute = safePage * PAGE_SIZE + index;
              return (
                <tr key={absolute} className="hover:bg-accent/20">
                  <td className="border-b border-r border-border/60 px-2 py-1 text-right font-mono text-[10px] text-muted-foreground">
                    {absolute + 1}
                  </td>
                  {state.columns.map((column) => {
                    const value = row[column.name];
                    const nested = isNestedType(column.type);
                    const isEditing =
                      editing !== null &&
                      editing.row === absolute &&
                      editing.column === column.name;
                    return (
                      <td
                        key={column.name}
                        className="border-b border-r border-border/60 px-2 py-1 align-top"
                        onDoubleClick={() => {
                          if (nested) return;
                          setEditing({
                            row: absolute,
                            column: column.name,
                            draft: formatValue(value),
                          });
                        }}
                        title={nested ? "Nested column (read-only)" : "Double-click to edit"}
                      >
                        {isEditing ? (
                          <input
                            autoFocus
                            value={editing.draft}
                            onChange={(event) =>
                              setEditing({ ...editing, draft: event.target.value })
                            }
                            onBlur={commitEdit}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                event.preventDefault();
                                commitEdit();
                              } else if (event.key === "Escape") {
                                setEditing(null);
                              }
                            }}
                            className="h-6 w-full min-w-24 rounded border border-ring bg-background px-1 text-xs outline-none"
                          />
                        ) : (
                          <span className={value === null || value === undefined ? "text-muted-foreground" : "whitespace-pre-wrap break-words"}>
                            {value === null || value === undefined ? "null" : formatValue(value)}
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function failureText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
