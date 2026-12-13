import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Icon } from "@/components/ui/icon";
import { Button } from "@/components/ui/button";
import { PaneCentered } from "./FilePaneChrome";
import { formatBytes } from "@/lib/file-kind";
import type { ScopeRef } from "@/lib/route";
import type { rpcContract, ReadResult } from "../server.js";

/**
 * Office / PDF / ePub preview — ala vscode-office, tapi di dalam Finder.
 *
 * Semua file office datang sebagai `kind: "office"` dari `server.ts` (base64
 * + sha256). Viewer tidak pernah mengubah file di disk sampai user menekan
 * Save, dan Save memakai `writeOffice` (base64 + expectedSha256) sehingga
 * guard conflict yang sama dengan editor teks tetap jalan.
 *
 * Berat library sengaja tidak dibayar di awal: setiap family di-load lewat
 * `import()` hanya saat file itu yang dibuka, jadi `dist/app.js` tetap ringan
 * untuk yang tidak buka office (lazy-load ala "buka kompor kalau ada pesanan").
 */

type OfficeFile = Extract<ReadResult, { kind: "office" }>;

interface OfficePreviewProps {
  path: string;
  file: OfficeFile;
  scope: ScopeRef | null;
  onSave(path: string, options?: { force: boolean }): void;
}

function b64ToUint8(base64: string): Uint8Array {
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function downloadFromBase64(path: string, base64: string, mime: string): void {
  const bytes = b64ToUint8(base64);
  const blob = new Blob([bytes as unknown as BlobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = path.slice(path.lastIndexOf("/") + 1) || "download";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ---------- Spreadsheet (XLSX/CSV/ODS editable, XLS/XLSM view-only) ----------

function SpreadsheetView({
  file,
  path,
  scope,
}: {
  file: OfficeFile;
  path: string;
  scope: ScopeRef | null;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sheets, setSheets] = useState<string[]>([]);
  const [activeSheet, setActiveSheet] = useState(0);
  const [data, setData] = useState<string[][]>([]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [filter, setFilter] = useState("");
  const workbookRef = useRef<unknown>(null);
  const originalB64Ref = useRef(file.dataBase64);

  const editable = file.editable && file.officeKind === "spreadsheet-editable";
  const tooLarge = file.sizeBytes > 4 * 1024 * 1024;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const XLSX = await import("xlsx");
      const bytes = b64ToUint8(file.dataBase64);
      const wb = XLSX.read(bytes, { type: "array", cellDates: true });
      workbookRef.current = wb;
      const names: string[] = (wb as { SheetNames: string[] }).SheetNames;
      setSheets(names);
      const idx = Math.min(activeSheet, names.length - 1);
      const sheetName = names[idx] ?? names[0];
      if (sheetName) {
        const ws = (wb as { Sheets: Record<string, unknown> }).Sheets[sheetName];
        const json = (XLSX.utils as { sheet_to_json: (ws: unknown, opts: unknown) => string[][] }).sheet_to_json(ws, {
          header: 1,
          defval: "",
          blankrows: false,
        }) as string[][];
        // cap: 5000 rows x 100 cols, each cell max 300 chars
        const capped = json.slice(0, 5000).map((row) => row.slice(0, 100).map((c) => String(c).slice(0, 300)));
        setData(capped.length === 0 ? [[""]] : capped);
      }
      originalB64Ref.current = file.dataBase64;
      setDirty(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [file.dataBase64, activeSheet]);

  useEffect(() => {
    void load();
  }, [load]);

  const switchSheet = useCallback(
    async (idx: number) => {
      setActiveSheet(idx);
      try {
        const XLSX = await import("xlsx");
        const wb = workbookRef.current as { Sheets: Record<string, unknown>; SheetNames: string[] } | null;
        if (!wb) return;
        const name = wb.SheetNames[idx];
        if (!name) return;
        const ws = wb.Sheets[name];
        const json = (XLSX.utils as { sheet_to_json: (ws: unknown, opts: unknown) => string[][] }).sheet_to_json(ws, {
          header: 1,
          defval: "",
          blankrows: false,
        }) as string[][];
        const capped = json.slice(0, 5000).map((row) => row.slice(0, 100).map((c) => String(c).slice(0, 300)));
        setData(capped.length === 0 ? [[""]] : capped);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [],
  );

  const onCellChange = useCallback(
    (r: number, c: number, value: string) => {
      if (!editable) return;
      setData((prev) => {
        const next = prev.map((row) => [...row]);
        if (!next[r]) next[r] = [];
        next[r]![c] = value;
        return next;
      });
      setDirty(true);
    },
    [editable],
  );

  const onSave = useCallback(async () => {
    if (!editable || !scope) return;
    setSaving(true);
    try {
      const XLSX = await import("xlsx");
      const wb = workbookRef.current as {
        Sheets: Record<string, unknown>;
        SheetNames: string[];
      } | null;
      if (!wb) throw new Error("Workbook not loaded");
      // update active sheet from edited data
      const name = wb.SheetNames[activeSheet] ?? wb.SheetNames[0];
      if (name) {
        const newWs = (XLSX.utils as { aoa_to_sheet: (data: string[][]) => unknown }).aoa_to_sheet(data);
        wb.Sheets[name] = newWs;
      }
      const out = (XLSX as { write: (wb: unknown, opts: unknown) => Uint8Array }).write(wb, {
        type: "array",
        bookType: file.extension === "csv" ? "csv" : file.extension === "ods" ? "ods" : "xlsx",
      }) as Uint8Array;
      let bin = "";
      for (let i = 0; i < out.length; i++) bin += String.fromCharCode(out[i]!);
      const b64 = btoa(bin);
      const result = await rpc.call("writeOffice", {
        scope,
        path,
        contentBase64: b64,
        expectedSha256: file.sha256,
      });
      if (result.outcome === "conflict") {
        toast.error("File changed on disk — Reload and try again.");
        return;
      }
      toast.success("Saved");
      setDirty(false);
      originalB64Ref.current = b64;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }, [editable, scope, file.sha256, file.extension, path, rpc, data, activeSheet]);

  const filtered = useMemo(() => {
    if (!filter.trim()) return data;
    const q = filter.toLowerCase();
    return data.filter((row) => row.some((c) => String(c).toLowerCase().includes(q)));
  }, [data, filter]);

  const mimeForDownload =
    file.extension === "csv"
      ? "text/csv"
      : file.extension === "ods"
        ? "application/vnd.oasis.opendocument.spreadsheet"
        : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

  if (loading) {
    return (
      <PaneCentered>
        <Icon name="Loading" aria-hidden className="size-4 animate-spin" />
        <span>Loading spreadsheet…</span>
      </PaneCentered>
    );
  }
  if (error) {
    return <PaneCentered tone="error">{error}</PaneCentered>;
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-2 py-1.5">
        <span className="mr-1 truncate font-mono text-xs text-muted-foreground" title={path}>
          {path}
        </span>
        <span className="text-xs text-muted-foreground">· {formatBytes(file.sizeBytes)}</span>
        {tooLarge ? <span className="text-xs text-amber-600">large file</span> : null}
        <div className="ml-auto flex items-center gap-1.5">
          <div className="relative">
            <Icon name="Search" aria-hidden className="pointer-events-none absolute left-1.5 top-1/2 size-3 -translate-y-1/2 text-muted-foreground" />
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter"
              className="h-6 w-28 rounded border border-border bg-background pl-6 pr-2 text-xs outline-none placeholder:text-muted-foreground focus:border-ring"
            />
          </div>
          <Button size="sm" variant="outline" onClick={() => downloadFromBase64(path, file.dataBase64, mimeForDownload)}>
            Download
          </Button>
          {editable ? (
            <Button size="sm" disabled={!dirty || saving} onClick={() => void onSave()}>
              {saving ? "Saving…" : "Save"}
            </Button>
          ) : null}
        </div>
      </div>
      {!editable ? (
        <div className="border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-800">
          This <b>.{file.extension.toUpperCase()}</b> file is <b>view-only</b> to protect macros and formulas. Use Download to edit locally.
        </div>
      ) : dirty ? (
        <div className="border-b border-amber-200 bg-amber-50 px-3 py-1 text-xs text-amber-800">Unsaved changes — press Save.</div>
      ) : null}
      {sheets.length > 1 ? (
        <div className="flex items-center gap-1 border-b border-border bg-muted/20 px-2 py-1">
          {sheets.map((name, idx) => (
            <button
              key={name}
              type="button"
              onClick={() => void switchSheet(idx)}
              className={`rounded px-2 py-0.5 text-xs ${idx === activeSheet ? "bg-primary text-primary-foreground" : "bg-background text-muted-foreground hover:bg-accent"}`}
            >
              {name}
            </button>
          ))}
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse text-xs">
          <tbody>
            {filtered.map((row, r) => (
              <tr key={r} className={r === 0 ? "bg-muted/30 font-medium" : ""}>
                <td className="sticky left-0 w-8 border border-border bg-muted/20 px-1 py-0.5 text-center font-mono text-[10px] text-muted-foreground">
                  {r + 1}
                </td>
                {row.map((cell, c) => (
                  <td key={c} className="border border-border px-1.5 py-0.5">
                    {editable ? (
                      <input
                        value={cell}
                        onChange={(e) => onCellChange(r, c, e.target.value)}
                        className="w-full bg-transparent outline-none"
                      />
                    ) : (
                      <span className="whitespace-pre-wrap break-words">{cell}</span>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {filtered.length === 0 ? <div className="p-4 text-xs text-muted-foreground">No rows.</div> : null}
        {data.length >= 5000 ? (
          <div className="border-t border-border bg-muted/20 px-3 py-1.5 text-xs text-muted-foreground">
            Showing first 5,000 rows — download for full file.
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ---------- Word (DOCX/DOTX) ----------

function WordView({ file, path }: { file: OfficeFile; path: string }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { renderAsync } = await import("docx-preview");
        if (cancelled || !containerRef.current) return;
        containerRef.current.innerHTML = "";
        const bytes = b64ToUint8(file.dataBase64);
        await renderAsync(bytes, containerRef.current, undefined, {
          ignoreLastRenderedInPageBreak: true,
        } as unknown as Record<string, unknown>);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [file.dataBase64]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex items-center gap-2 border-b border-border px-2 py-1.5">
        <span className="truncate font-mono text-xs text-muted-foreground" title={path}>
          {path}
        </span>
        <span className="text-xs text-muted-foreground">· {formatBytes(file.sizeBytes)}</span>
        <Button
          size="sm"
          variant="outline"
          className="ml-auto"
          onClick={() => downloadFromBase64(path, file.dataBase64, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")}
        >
          Download
        </Button>
      </div>
      <div className="border-b border-amber-200 bg-amber-50 px-3 py-1 text-xs text-amber-800">
        Word preview is <b>view-only</b> — download to edit in Word / LibreOffice.
      </div>
      {loading ? (
        <PaneCentered>
          <Icon name="Loading" aria-hidden className="size-4 animate-spin" />
          <span>Rendering document…</span>
        </PaneCentered>
      ) : error ? (
        <PaneCentered tone="error">{error}</PaneCentered>
      ) : null}
      <div ref={containerRef} className="min-h-0 flex-1 overflow-auto bg-white p-4 text-sm leading-relaxed text-zinc-800 [&_table]:border-collapse [&_td]:border [&_td]:border-zinc-200 [&_td]:px-2 [&_td]:py-1" />
    </div>
  );
}

// ---------- PowerPoint (PPTX/PPTM) ----------

function PptView({ file, path }: { file: OfficeFile; path: string }) {
  const [slides, setSlides] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [active, setActive] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        // Lightweight: unzip and extract text per slide. Full fidelity needs a
        // heavy renderer (pptxjs) — text + tables + images is enough for review,
        // matches vscode-office's first pass.
        const JSZip = (await import("@/lib/office-zip")).default;
        const zip = await JSZip.loadAsync(b64ToUint8(file.dataBase64));
        const slideFiles = Object.keys(zip.files)
          .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
          .sort((a, b) => {
            const na = Number(a.match(/slide(\d+)\.xml/)?.[1] ?? 0);
            const nb = Number(b.match(/slide(\d+)\.xml/)?.[1] ?? 0);
            return na - nb;
          });
        if (slideFiles.length === 0) throw new Error("No slides found.");
        const texts: string[] = [];
        for (const name of slideFiles) {
          const xml = await zip.files[name]!.async("string");
          // pull <a:t> text nodes
          const parts = [...xml.matchAll(/<a:t[^>]*>([^<]*)<\/a:t>/g)].map((m) => m[1]);
          texts.push(parts.join(" ").trim() || "(empty slide)");
        }
        if (!cancelled) setSlides(texts);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [file.dataBase64]);

  if (loading) {
    return (
      <PaneCentered>
        <Icon name="Loading" aria-hidden className="size-4 animate-spin" />
        <span>Reading presentation…</span>
      </PaneCentered>
    );
  }
  if (error) return <PaneCentered tone="error">{error}</PaneCentered>;
  if (!slides) return <PaneCentered>No slides.</PaneCentered>;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex items-center gap-2 border-b border-border px-2 py-1.5">
        <span className="truncate font-mono text-xs text-muted-foreground" title={path}>
          {path}
        </span>
        <span className="text-xs text-muted-foreground">
          · {slides.length} slide{slides.length === 1 ? "" : "s"} · {formatBytes(file.sizeBytes)}
        </span>
        <Button
          size="sm"
          variant="outline"
          className="ml-auto"
          onClick={() => downloadFromBase64(path, file.dataBase64, "application/vnd.openxmlformats-officedocument.presentationml.presentation")}
        >
          Download
        </Button>
      </div>
      <div className="border-b border-amber-200 bg-amber-50 px-3 py-1 text-xs text-amber-800">
        PowerPoint preview is <b>view-only</b> (text extraction) — download for full fidelity with images & animations.
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="w-40 shrink-0 overflow-auto border-r border-border bg-muted/20 p-1">
          {slides.map((text, idx) => (
            <button
              key={idx}
              type="button"
              onClick={() => setActive(idx)}
              className={`mb-1 w-full rounded border p-2 text-left text-xs ${idx === active ? "border-primary bg-background" : "border-border bg-background hover:bg-accent"}`}
            >
              <div className="font-mono text-[10px] text-muted-foreground">Slide {idx + 1}</div>
              <div className="line-clamp-3 break-words">{text.slice(0, 120)}</div>
            </button>
          ))}
        </div>
        <div className="min-h-0 flex-1 overflow-auto bg-white p-6">
          <div className="mx-auto max-w-2xl rounded border border-zinc-200 bg-white p-8 shadow-sm">
            <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-zinc-800">{slides[active]}</div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- PDF ----------

function PdfView({ file, path }: { file: OfficeFile; path: string }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [numPages, setNumPages] = useState(0);
  const [page, setPage] = useState(1);
  const docRef = useRef<unknown>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        const bytes = b64ToUint8(file.dataBase64);
        const doc = await (pdfjs as unknown as { getDocument: (opts: unknown) => { promise: Promise<unknown> } }).getDocument({
          data: bytes,
          // avoid needing a separate worker file in the plugin bundle
          disableWorker: true,
        } as unknown as Record<string, unknown>).promise;
        if (cancelled) return;
        docRef.current = doc;
        const n = (doc as { numPages: number }).numPages;
        setNumPages(n);
        setPage(1);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [file.dataBase64]);

  const renderPage = useCallback(async (n: number) => {
    const doc = docRef.current as { getPage: (num: number) => Promise<unknown> } | null;
    const host = containerRef.current;
    if (!doc || !host) return;
    host.innerHTML = "";
    const pdfPage = (await doc.getPage(n)) as {
      getViewport: (opts: { scale: number }) => { width: number; height: number };
      render: (opts: unknown) => { promise: Promise<void> };
    };
    const viewport = pdfPage.getViewport({ scale: 1.35 });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
    host.appendChild(canvas);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    await pdfPage.render({ canvasContext: ctx, viewport }).promise;
  }, []);

  useEffect(() => {
    if (!loading && !error) void renderPage(page);
  }, [page, loading, error, renderPage]);

  if (loading) {
    return (
      <PaneCentered>
        <Icon name="Loading" aria-hidden className="size-4 animate-spin" />
        <span>Loading PDF…</span>
      </PaneCentered>
    );
  }
  if (error) return <PaneCentered tone="error">{error}</PaneCentered>;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex items-center gap-2 border-b border-border px-2 py-1.5">
        <span className="truncate font-mono text-xs text-muted-foreground" title={path}>
          {path}
        </span>
        <span className="text-xs text-muted-foreground">
          · {numPages} page{numPages === 1 ? "" : "s"} · {formatBytes(file.sizeBytes)}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
            Prev
          </Button>
          <span className="px-1 font-mono text-xs">
            {page} / {numPages}
          </span>
          <Button size="sm" variant="outline" disabled={page >= numPages} onClick={() => setPage((p) => Math.min(numPages, p + 1))}>
            Next
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => downloadFromBase64(path, file.dataBase64, "application/pdf")}
          >
            Download
          </Button>
        </div>
      </div>
      <div ref={containerRef} className="flex min-h-0 flex-1 items-start justify-center overflow-auto bg-zinc-100 p-4" />
    </div>
  );
}

// ---------- ePub ----------

function EpubView({ file, path }: { file: OfficeFile; path: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const renditionRef = useRef<unknown>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const host = hostRef.current;
    if (!host) return;
    void (async () => {
      try {
        const ePubMod = await import("epubjs");
        const ePub = (ePubMod.default ?? ePubMod) as (data: ArrayBuffer) => {
          renderTo: (el: HTMLElement, opts: unknown) => unknown;
          ready: Promise<void>;
        };
        const bytes = b64ToUint8(file.dataBase64);
        const slice = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        const book = ePub(slice);
        await book.ready;
        if (cancelled) return;
        const rendition = book.renderTo(host, { width: "100%", height: "100%", flow: "paginated" });
        renditionRef.current = rendition;
        (rendition as { display: () => Promise<void> }).display();
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      try {
        (renditionRef.current as { destroy?: () => void } | null)?.destroy?.();
      } catch {
        // ignore
      }
      if (host) host.innerHTML = "";
    };
  }, [file.dataBase64]);

  if (error) return <PaneCentered tone="error">{error}</PaneCentered>;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex items-center gap-2 border-b border-border px-2 py-1.5">
        <span className="truncate font-mono text-xs text-muted-foreground" title={path}>
          {path}
        </span>
        <span className="text-xs text-muted-foreground">· {formatBytes(file.sizeBytes)}</span>
        <div className="ml-auto flex items-center gap-1">
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              const r = renditionRef.current as { prev?: () => void } | null;
              r?.prev?.();
            }}
          >
            Prev
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              const r = renditionRef.current as { next?: () => void } | null;
              r?.next?.();
            }}
          >
            Next
          </Button>
          <Button size="sm" variant="outline" onClick={() => downloadFromBase64(path, file.dataBase64, "application/epub+zip")}>
            Download
          </Button>
        </div>
      </div>
      {loading ? (
        <PaneCentered>
          <Icon name="Loading" aria-hidden className="size-4 animate-spin" />
          <span>Opening book…</span>
        </PaneCentered>
      ) : null}
      <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden bg-white" />
    </div>
  );
}

// ---------- Router ----------

export function OfficePreview({ path, file, scope }: OfficePreviewProps) {
  switch (file.officeKind) {
    case "spreadsheet-editable":
    case "spreadsheet-viewonly":
      return <SpreadsheetView file={file} path={path} scope={scope} />;
    case "word":
      return <WordView file={file} path={path} />;
    case "powerpoint":
      return <PptView file={file} path={path} />;
    case "pdf":
      return <PdfView file={file} path={path} />;
    case "epub":
      return <EpubView file={file} path={path} />;
    default:
      return <PaneCentered tone="error">Unsupported office file.</PaneCentered>;
  }
}
