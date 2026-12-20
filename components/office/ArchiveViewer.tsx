import { useCallback, useEffect, useMemo, useState } from "react";
import JSZip from "jszip";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { base64ToBytes } from "@/lib/text";
import { parseTar, type TarEntry } from "@/lib/tar";
import { PaneCentered } from "@/components/FilePaneChrome";
import type { OfficeViewerProps } from "./OfficeViewer";
import type { rpcContract } from "../../server.js";
import { OfficeScopeContext } from "./OfficeViewer";
import { useContext } from "react";
import type { ScopeRef } from "@/lib/route";

function useWorkspaceScope(): ScopeRef | null {
  return useContext(OfficeScopeContext);
}

/**
 * The archive viewer: lists a `.zip`/`.jar`/`.vsix` (JSZip) or a `.tar`
 * (lib/tar) and extracts selected entries or the whole archive into the
 * workspace beside the archive. Extraction goes through the `extractArchive`
 * RPC so every written path is root-confined and reported as a structure
 * change — the viewer never writes to the workspace itself.
 */

interface ArchiveEntry {
  path: string;
  size: number;
  compressedSize: number | null;
  kind: "file" | "directory" | "symlink" | "other";
  mtime: number | null;
}

interface ArchiveSource {
  kind: "zip" | "tar";
  entries: ArchiveEntry[];
  /** Read one entry's uncompressed bytes. */
  readBytes(path: string): Promise<Uint8Array | null>;
  totalSize: number;
}

const MAX_LISTED_ENTRIES = 5_000;
/** The extract RPC carries base64 through JSON; a whole archive in one call
 *  would be bounded by the request body, so extraction sends files in slices. */
const EXTRACT_BATCH_BYTES = 4 * 1024 * 1024;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

function dirnameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

async function openArchive(path: string, bytes: Uint8Array): Promise<ArchiveSource> {
  const lower = path.toLowerCase();
  if (lower.endsWith(".tar")) {
    const tar = parseTar(bytes);
    const entries: ArchiveEntry[] = tar.entries.map((entry: TarEntry) => ({
      path: entry.path,
      size: entry.size,
      compressedSize: null,
      kind: entry.kind,
      mtime: entry.mtime || null,
    }));
    return {
      kind: "tar",
      entries,
      readBytes: async (entryPath: string) => tar.read(entryPath),
      totalSize: entries.reduce((sum, entry) => sum + entry.size, 0),
    };
  }
  const zip = await JSZip.loadAsync(bytes);
  const entries: ArchiveEntry[] = [];
  for (const [name, entry] of Object.entries(zip.files)) {
    const data = entry as unknown as {
      dir: boolean;
      date?: Date;
      _data?: { uncompressedSize?: number; compressedSize?: number };
    };
    entries.push({
      path: name,
      size: entry.dir ? 0 : (data._data?.uncompressedSize ?? 0),
      compressedSize: entry.dir ? null : (data._data?.compressedSize ?? null),
      kind: entry.dir ? "directory" : "file",
      mtime: data.date instanceof Date ? data.date.getTime() : null,
    });
  }
  return {
    kind: "zip",
    entries,
    readBytes: async (entryPath: string) => {
      const entry = zip.file(entryPath);
      if (entry === null) return null;
      return entry.async("uint8array");
    },
    totalSize: entries.reduce((sum, entry) => sum + entry.size, 0),
  };
}

export default function ArchiveViewer({ path, value, encoding }: OfficeViewerProps) {
  const rpc = useRpc<typeof rpcContract>();
  const scope = useWorkspaceScope();
  const [source, setSource] = useState<ArchiveSource | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [extracting, setExtracting] = useState<string | null>(null);
  const [preview, setPreview] = useState<{
    path: string;
    kind: "text" | "image" | "binary";
    content: string;
  } | null>(null);
  const [lastExtracted, setLastExtracted] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    setSource(null);
    setError(null);
    setBusy(true);
    setSelected(new Set());
    setPreview(null);
    setLastExtracted([]);
    const bytes = encoding === "base64" ? base64ToBytes(value) : new TextEncoder().encode(value);
    void openArchive(path, bytes)
      .then((opened) => {
        if (cancelled) return;
        setSource(opened);
      })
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
  }, [path, value, encoding]);

  const entries = source?.entries ?? [];

  const visibleEntries = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const list = needle === "" ? entries : entries.filter((entry) => entry.path.toLowerCase().includes(needle));
    return list.slice(0, MAX_LISTED_ENTRIES);
  }, [entries, filter]);

  const toggle = useCallback((entryPath: string, checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(entryPath);
      else next.delete(entryPath);
      return next;
    });
  }, []);

  const extractFiles = useCallback(
    async (paths: string[]) => {
      if (source === null || scope === null || paths.length === 0) return;
      setExtracting(`${paths.length} file(s)`);
      try {
        const archiveDir = dirnameOf(path);
        const files: Array<{ relativePath: string; contentBase64: string }> = [];
        let batchBytes = 0;
        const written: string[] = [];
        const flushBatch = async () => {
          if (files.length === 0) return;
          const result = await rpc.call("extractArchive", {
            scope,
            directory: archiveDir,
            files: files.splice(0, files.length),
          });
          written.push(...result.written);
          batchBytes = 0;
        };
        for (const entryPath of paths) {
          const data = await source.readBytes(entryPath);
          if (data === null) continue;
          files.push({ relativePath: entryPath, contentBase64: toBase64(data) });
          batchBytes += data.byteLength;
          if (batchBytes >= EXTRACT_BATCH_BYTES) await flushBatch();
        }
        await flushBatch();
        setLastExtracted(written);
        toast.success(
          written.length === 1 ? `Extracted ${written[0]}` : `Extracted ${written.length} files`,
        );
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setExtracting(null);
      }
    },
    [rpc, scope, source],
  );

  const extractSelected = useCallback(() => {
    const paths = [...selected].filter((entryPath) => !entryPath.endsWith("/"));
    void extractFiles(paths);
  }, [extractFiles, selected]);

  const extractAll = useCallback(() => {
    const paths = entries.filter((entry) => entry.kind === "file").map((entry) => entry.path);
    void extractFiles(paths);
  }, [entries, extractFiles]);

  const openEntry = useCallback(
    async (entryPath: string) => {
      if (source === null) return;
      const data = await source.readBytes(entryPath);
      if (data === null) {
        setPreview(null);
        return;
      }
      const lower = entryPath.toLowerCase();
      const isImage =
        lower.endsWith(".png") ||
        lower.endsWith(".jpg") ||
        lower.endsWith(".jpeg") ||
        lower.endsWith(".gif") ||
        lower.endsWith(".webp") ||
        lower.endsWith(".bmp");
      if (isImage) {
        const mime = lower.endsWith(".png")
          ? "image/png"
          : lower.endsWith(".gif")
            ? "image/gif"
            : lower.endsWith(".webp")
              ? "image/webp"
              : lower.endsWith(".bmp")
                ? "image/bmp"
                : "image/jpeg";
        setPreview({ path: entryPath, kind: "image", content: `data:${mime};base64,${toBase64(data)}` });
        return;
      }
      if (data.byteLength > 256 * 1024) {
        setPreview({ path: entryPath, kind: "binary", content: `${formatSize(data.byteLength)} — too large to preview` });
        return;
      }
      let printable = true;
      for (let index = 0; index < Math.min(data.length, 4096); index += 1) {
        if (data[index] === 0) {
          printable = false;
          break;
        }
      }
      if (!printable) {
        setPreview({ path: entryPath, kind: "binary", content: `${formatSize(data.byteLength)} binary` });
        return;
      }
      setPreview({
        path: entryPath,
        kind: "text",
        content: new TextDecoder("utf-8").decode(data),
      });
    },
    [source],
  );

  if (error !== null) {
    return <PaneCentered tone="error">Could not read this archive: {error}</PaneCentered>;
  }
  if (busy || source === null) {
    return <PaneCentered>Reading the archive…</PaneCentered>;
  }

  const fileEntries = entries.filter((entry) => entry.kind === "file");
  const selectedCount = [...selected].filter((entryPath) => !entryPath.endsWith("/")).length;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/60 px-2 py-1 text-[11px] text-muted-foreground">
        <span>{entries.length.toLocaleString()} entries</span>
        <span>·</span>
        <span>{formatSize(source.totalSize)}</span>
        <span>·</span>
        <span className="uppercase">{source.kind}</span>
        <input
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder="Filter entries…"
          className="ml-2 h-6 w-48 rounded border border-border bg-background px-1.5 text-[11px] outline-none focus:border-ring"
        />
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={extractSelected}
            disabled={selectedCount === 0 || extracting !== null || scope === null}
            className="rounded border border-border px-2 py-0.5 hover:bg-accent disabled:opacity-40"
          >
            Extract selected ({selectedCount})
          </button>
          <button
            type="button"
            onClick={extractAll}
            disabled={fileEntries.length === 0 || extracting !== null || scope === null}
            className="rounded border border-border px-2 py-0.5 hover:bg-accent disabled:opacity-40"
          >
            Extract all
          </button>
        </div>
        {extracting !== null ? <span>Extracting {extracting}…</span> : null}
      </div>

      {lastExtracted.length > 0 ? (
        <div className="shrink-0 border-b border-border/60 bg-emerald-500/10 px-3 py-1 text-[11px] text-emerald-700">
          Extracted {lastExtracted.length} file(s) into{" "}
          <span className="font-mono">{dirnameOf(path) || "the workspace root"}</span>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1">
        <div className="min-h-0 min-w-0 flex-1 overflow-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 bg-muted/90 backdrop-blur">
              <tr>
                <th className="w-8 border-b border-r border-border/60 px-2 py-1" />
                <th className="border-b border-r border-border/60 px-2 py-1 font-medium">Path</th>
                <th className="w-24 border-b border-r border-border/60 px-2 py-1 text-right font-medium">
                  Size
                </th>
                <th className="w-24 border-b border-r border-border/60 px-2 py-1 text-right font-medium">
                  Packed
                </th>
                <th className="w-40 border-b border-border/60 px-2 py-1 font-medium">Modified</th>
              </tr>
            </thead>
            <tbody>
              {visibleEntries.map((entry) => {
                const isDir = entry.kind === "directory";
                return (
                  <tr
                    key={entry.path}
                    className={[
                      "hover:bg-accent/20",
                      preview?.path === entry.path ? "bg-accent/30" : "",
                    ].join(" ")}
                  >
                    <td className="border-b border-r border-border/60 px-2 py-0.5 text-center">
                      {isDir ? (
                        <span className="text-muted-foreground">/</span>
                      ) : (
                        <input
                          type="checkbox"
                          checked={selected.has(entry.path)}
                          onChange={(event) => toggle(entry.path, event.target.checked)}
                          aria-label={`Select ${entry.path}`}
                        />
                      )}
                    </td>
                    <td className="border-b border-r border-border/60 px-2 py-0.5">
                      {isDir ? (
                        <span className="text-muted-foreground">{entry.path}</span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void openEntry(entry.path)}
                          title={entry.path}
                          className={[
                            "truncate text-left hover:underline",
                            entry.kind === "symlink" ? "italic text-muted-foreground" : "",
                          ].join(" ")}
                        >
                          {entry.path}
                        </button>
                      )}
                    </td>
                    <td className="border-b border-r border-border/60 px-2 py-0.5 text-right font-mono text-[11px] text-muted-foreground">
                      {isDir ? "" : formatSize(entry.size)}
                    </td>
                    <td className="border-b border-r border-border/60 px-2 py-0.5 text-right font-mono text-[11px] text-muted-foreground">
                      {entry.compressedSize === null || isDir ? "" : formatSize(entry.compressedSize)}
                    </td>
                    <td className="border-b border-border/60 px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                      {entry.mtime === null ? "" : new Date(entry.mtime).toLocaleString()}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {entries.length > MAX_LISTED_ENTRIES ? (
            <div className="py-2 text-center text-[11px] text-muted-foreground">
              Listing the first {MAX_LISTED_ENTRIES.toLocaleString()} of {entries.length.toLocaleString()} entries;
              filter to find the rest.
            </div>
          ) : null}
        </div>

        <aside className="flex w-80 shrink-0 flex-col overflow-auto border-l border-border/60">
          {preview === null ? (
            <div className="p-4 text-center text-[11px] text-muted-foreground">
              Select a file in the archive to preview it.
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 border-b border-border/60 px-3 py-1.5">
                <span className="min-w-0 flex-1 truncate font-mono text-[11px]" title={preview.path}>
                  {preview.path}
                </span>
                <button
                  type="button"
                  onClick={() => setPreview(null)}
                  className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent"
                >
                  Close
                </button>
              </div>
              {preview.kind === "image" ? (
                <div className="flex items-start justify-center p-3">
                  <img src={preview.content} alt="" className="max-w-full object-contain" />
                </div>
              ) : preview.kind === "text" ? (
                <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-[11px]">
                  {preview.content}
                </pre>
              ) : (
                <div className="p-4 text-center text-[11px] text-muted-foreground">{preview.content}</div>
              )}
            </>
          )}
        </aside>
      </div>
    </div>
  );
}

