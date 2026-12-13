import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import * as pdfjsLib from "pdfjs-dist";
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";
// The worker module sets `globalThis.pdfjsWorker`, so pdf.js runs its worker
// on the main thread through it: no worker file to resolve at runtime, and one
// PDF in a pane does not justify a second thread. A large document parses on
// the main thread — the trade for a bundle that stays one chunk.
import "pdfjs-dist/build/pdf.worker.min.mjs";
import { base64ToBytes } from "@/lib/text";
import { PaneToolbarButton } from "@/components/FilePaneChrome";
import type { OfficeViewerProps } from "./OfficeViewer";

const MIN_SCALE = 0.5;
const MAX_SCALE = 3;

/**
 * The PDF viewer: pdf.js rendering one page at a time. The pane offers page
 * navigation and zoom; editing an PDF is not on the table for this plugin,
 * exactly as in VS Code's Office Viewer.
 */
export default function PdfViewer({ value, encoding }: OfficeViewerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const taskRef = useRef<PDFDocumentLoadingTask | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [pageIndex, setPageIndex] = useState(0);
  const [pageCount, setPageCount] = useState(0);
  const [scale, setScale] = useState(1);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const bytes =
      encoding === "base64"
        ? base64ToBytes(value)
        : new TextEncoder().encode(value);
    // pdf.js takes ownership of the buffer it is handed, so the conversion
    // above builds a fresh one per read.
    const task = pdfjsLib.getDocument({ data: bytes });
    taskRef.current?.destroy();
    taskRef.current = task;
    void task.promise.then((pdf) => {
      if (cancelled) return;
      setDoc(pdf);
      setPageCount(pdf.numPages);
      setPageIndex(0);
      setScale(1);
      setError(null);
    }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => {
      cancelled = true;
    };
  }, [value, encoding]);

  useEffect(
    () => () => {
      void taskRef.current?.destroy();
      taskRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (doc === null) return;
    let cancelled = false;
    void doc.getPage(pageIndex + 1).then((page) => {
      if (cancelled) return;
      const canvas = canvasRef.current;
      if (canvas === null) return;
      // The canvas is sized in device pixels and displayed in CSS pixels, so
      // text stays crisp on a hidpi screen instead of being upscaled.
      const devicePixelRatio = window.devicePixelRatio || 1;
      const viewport = page.getViewport({ scale: scale * devicePixelRatio });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = `${Math.floor(viewport.width / devicePixelRatio)}px`;
      canvas.style.height = `${Math.floor(viewport.height / devicePixelRatio)}px`;
      const context = canvas.getContext("2d");
      if (context === null) return;
      return page.render({ canvas, viewport }).promise;
    }).catch(() => {
      // A page that fails to rasterize (a corrupted stream) simply keeps the
      // previous canvas; the page counter still moves.
    });
    return () => {
      cancelled = true;
    };
  }, [doc, pageIndex, scale]);

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (pageCount === 0) return;
      switch (event.key) {
        case "ArrowRight":
        case "ArrowDown":
        case "PageDown":
        case " ":
          event.preventDefault();
          setPageIndex((current) => Math.min(current + 1, pageCount - 1));
          return;
        case "ArrowLeft":
        case "ArrowUp":
        case "PageUp":
          event.preventDefault();
          setPageIndex((current) => Math.max(current - 1, 0));
          return;
        case "Home":
          event.preventDefault();
          setPageIndex(0);
          return;
        case "End":
          event.preventDefault();
          setPageIndex(pageCount - 1);
          return;
        default:
          break;
      }
    },
    [pageCount],
  );

  if (error !== null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground">
        <span>This PDF could not be parsed.</span>
        <span className="max-w-prose font-mono text-xs">{error}</span>
      </div>
    );
  }

  return (
    <div
      tabIndex={0}
      className="relative flex h-full min-h-0 flex-col outline-none"
      onKeyDown={onKeyDown}
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-border/60 px-2 py-1">
        <PaneToolbarButton
          label="Previous page"
          icon="ArrowLeft"
          disabled={pageCount === 0 || pageIndex <= 0}
          onClick={() => setPageIndex((current) => Math.max(current - 1, 0))}
        />
        <PaneToolbarButton
          label="Next page"
          icon="ArrowRight"
          disabled={pageCount === 0 || pageIndex >= pageCount - 1}
          onClick={() => setPageIndex((current) => Math.min(current + 1, pageCount - 1))}
        />
        <span className="ml-1 text-[11px] text-muted-foreground">
          {pageCount === 0 ? "Loading…" : `Page ${pageIndex + 1} of ${pageCount}`}
        </span>
        <span className="mx-2 h-4 w-px bg-border" aria-hidden />
        <PaneToolbarButton
          label="Zoom out"
          icon="ZoomOut"
          disabled={scale <= MIN_SCALE}
          onClick={() => setScale((current) => Math.max(MIN_SCALE, current - 0.25))}
        />
        <span className="w-10 text-center text-[11px] text-muted-foreground">
          {Math.round(scale * 100)}%
        </span>
        <PaneToolbarButton
          label="Zoom in"
          icon="ZoomIn"
          disabled={scale >= MAX_SCALE}
          onClick={() => setScale((current) => Math.min(MAX_SCALE, current + 0.25))}
        />
      </div>
      <div className="flex min-h-0 flex-1 justify-center overflow-auto bg-muted/30 p-4">
        <canvas ref={canvasRef} className="bg-white shadow" aria-label={pageCount === 0 ? undefined : `Page ${pageIndex + 1}`} />
      </div>
      {pageCount === 0 ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <span className="text-xs text-muted-foreground">Loading…</span>
        </div>
      ) : null}
    </div>
  );
}