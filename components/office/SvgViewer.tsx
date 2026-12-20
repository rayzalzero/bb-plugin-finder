import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { base64ToBytes, bytesToBase64 } from "@/lib/text";
import type { OfficeViewerProps } from "./OfficeViewer";

/**
 * The SVG viewer: renders the markup inside an `<img>` blob (so scripts in the
 * SVG never run in the app's origin) with pan/zoom, plus a source tab that
 * edits the markup through the ordinary text draft/save path.
 */
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 16;

function decodeSvg(value: string, encoding: "utf8" | "base64"): string {
  if (encoding !== "base64") return value;
  return new TextDecoder("utf-8").decode(base64ToBytes(value));
}

export default function SvgViewer({
  path,
  value,
  encoding,
  handle,
  onChange,
  onRequestSave,
}: OfficeViewerProps) {
  const initialText = useMemo(() => decodeSvg(value, encoding), [value, encoding]);
  const [text, setText] = useState(initialText);
  const [tab, setTab] = useState<"preview" | "source">("preview");
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ x: number; y: number; offsetX: number; offsetY: number } | null>(null);
  const lastEmitted = useRef<string | null>(null);
  const emitTimer = useRef<number | null>(null);
  const textRef = useRef(text);
  textRef.current = text;

  useEffect(() => {
    if (value === lastEmitted.current) return;
    setText(decodeSvg(value, encoding));
    lastEmitted.current = null;
  }, [value, encoding]);

  const serialize = useCallback(
    (next: string): string =>
      encoding === "base64"
        ? bytesToBase64(new TextEncoder().encode(next))
        : next,
    [encoding],
  );

  const scheduleEmit = useCallback(
    (next: string) => {
      if (emitTimer.current !== null) window.clearTimeout(emitTimer.current);
      emitTimer.current = window.setTimeout(() => {
        emitTimer.current = null;
        const serialized = serialize(next);
        lastEmitted.current = serialized;
        onChange(serialized);
      }, 400);
    },
    [onChange, serialize],
  );

  const flush = useCallback((): string => {
    if (emitTimer.current !== null) {
      window.clearTimeout(emitTimer.current);
      emitTimer.current = null;
    }
    const serialized = serialize(textRef.current);
    lastEmitted.current = serialized;
    onChange(serialized);
    return serialized;
  }, [onChange, serialize]);

  useEffect(() => {
    handle.flush = flush;
    return () => {
      handle.flush = null;
      if (emitTimer.current !== null) window.clearTimeout(emitTimer.current);
    };
  }, [flush, handle]);

  const blobUrl = useMemo(() => {
    if (text.trim() === "") return null;
    const blob = new Blob([text], { type: "image/svg+xml" });
    return URL.createObjectURL(blob);
  }, [text]);

  useEffect(() => {
    return () => {
      if (blobUrl !== null) URL.revokeObjectURL(blobUrl);
    };
  }, [blobUrl]);

  // Native wheel listener so preventDefault can keep the pane from scrolling
  // while zooming; React's onWheel is passive.
  useEffect(() => {
    const surface = surfaceRef.current;
    if (surface === null) return;
    const onWheel = (event: WheelEvent) => {
      if (tab !== "preview") return;
      event.preventDefault();
      const rect = surface.getBoundingClientRect();
      const cursorX = event.clientX - rect.left;
      const cursorY = event.clientY - rect.top;
      setZoom((current) => {
        const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
        const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, current * factor));
        setOffset((o) => ({
          x: cursorX - (cursorX - o.x) * (next / current),
          y: cursorY - (cursorY - o.y) * (next / current),
        }));
        return next;
      });
    };
    surface.addEventListener("wheel", onWheel, { passive: false });
    return () => surface.removeEventListener("wheel", onWheel);
  }, [tab]);

  const fit = useCallback(() => {
    const surface = surfaceRef.current;
    if (surface === null || natural === null || natural.width === 0 || natural.height === 0) return;
    const rect = surface.getBoundingClientRect();
    const scale = Math.min(rect.width / natural.width, rect.height / natural.height) * 0.95;
    const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, scale));
    setZoom(next);
    setOffset({
      x: (rect.width - natural.width * next) / 2,
      y: (rect.height - natural.height * next) / 2,
    });
  }, [natural]);

  const reset = useCallback(() => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const onMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    dragRef.current = {
      x: event.clientX,
      y: event.clientY,
      offsetX: offset.x,
      offsetY: offset.y,
    };
    setDragging(true);
  }, [offset.x, offset.y]);

  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      const drag = dragRef.current;
      if (drag === null) return;
      setOffset({
        x: drag.offsetX + (event.clientX - drag.x),
        y: drag.offsetY + (event.clientY - drag.y),
      });
    };
    const onUp = () => {
      dragRef.current = null;
      setDragging(false);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  const downloadSvg = useCallback(() => {
    if (blobUrl === null) return;
    const anchor = document.createElement("a");
    anchor.href = blobUrl;
    anchor.download = path.slice(path.lastIndexOf("/") + 1) || "image.svg";
    anchor.click();
  }, [blobUrl, path]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border/60 px-2 py-1">
        <div className="flex rounded border border-border p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => setTab("preview")}
            className={[
              "rounded px-2 py-0.5",
              tab === "preview" ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-accent/50",
            ].join(" ")}
          >
            Preview
          </button>
          <button
            type="button"
            onClick={() => setTab("source")}
            className={[
              "rounded px-2 py-0.5",
              tab === "source" ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-accent/50",
            ].join(" ")}
          >
            Source
          </button>
        </div>
        {tab === "preview" ? (
          <>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(MIN_ZOOM, z / 1.2))}
              className="rounded border border-border px-2 py-0.5 text-[11px] hover:bg-accent"
              title="Zoom out"
            >
              −
            </button>
            <span className="w-12 text-center font-mono text-[11px] text-muted-foreground">
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z * 1.2))}
              className="rounded border border-border px-2 py-0.5 text-[11px] hover:bg-accent"
              title="Zoom in"
            >
              +
            </button>
            <button
              type="button"
              onClick={fit}
              className="rounded border border-border px-2 py-0.5 text-[11px] hover:bg-accent"
              title="Fit to pane"
            >
              Fit
            </button>
            <button
              type="button"
              onClick={reset}
              className="rounded border border-border px-2 py-0.5 text-[11px] hover:bg-accent"
              title="Reset zoom and pan"
            >
              100%
            </button>
            <button
              type="button"
              onClick={downloadSvg}
              className="rounded border border-border px-2 py-0.5 text-[11px] hover:bg-accent"
            >
              Save SVG
            </button>
            {natural !== null ? (
              <span className="ml-auto font-mono text-[11px] text-muted-foreground">
                {natural.width} × {natural.height}
              </span>
            ) : null}
          </>
        ) : (
          <span className="ml-auto text-[11px] text-muted-foreground">
            Editing the SVG source; save writes the markup back
          </span>
        )}
      </div>

      {tab === "preview" ? (
        <div
          ref={surfaceRef}
          onMouseDown={onMouseDown}
          className={[
            "relative min-h-0 flex-1 overflow-hidden",
            dragging ? "cursor-grabbing" : "cursor-grab",
          ].join(" ")}
          style={{
            backgroundImage:
              "linear-gradient(45deg, rgba(127,127,127,0.14) 25%, transparent 25%, transparent 75%, rgba(127,127,127,0.14) 75%), linear-gradient(45deg, rgba(127,127,127,0.14) 25%, transparent 25%, transparent 75%, rgba(127,127,127,0.14) 75%)",
            backgroundSize: "16px 16px",
            backgroundPosition: "0 0, 8px 8px",
          }}
        >
          {error !== null ? (
            <div className="flex h-full items-center justify-center p-4 text-center text-xs text-destructive">
              {error}
            </div>
          ) : blobUrl === null ? (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              This SVG is empty.
            </div>
          ) : (
            <img
              src={blobUrl}
              alt=""
              draggable={false}
              onLoad={(event) => {
                const image = event.currentTarget;
                setNatural({ width: image.naturalWidth, height: image.naturalHeight });
                setError(null);
              }}
              onError={() => setError("This file is not valid SVG markup.")}
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                transformOrigin: "0 0",
                transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
                maxWidth: "none",
                pointerEvents: "none",
              }}
            />
          )}
        </div>
      ) : (
        <textarea
          value={text}
          onChange={(event) => {
            const next = event.target.value;
            setText(next);
            scheduleEmit(next);
          }}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
              event.preventDefault();
              onRequestSave();
            }
          }}
          spellCheck={false}
          className="min-h-0 flex-1 resize-none bg-background p-3 font-mono text-xs leading-relaxed text-foreground outline-none"
        />
      )}
    </div>
  );
}
