import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { PPTXViewer } from "pptxviewjs";
import { base64ToBytes } from "@/lib/text";
import { PaneToolbarButton } from "@/components/FilePaneChrome";
import type { OfficeViewerProps } from "./OfficeViewer";

/**
 * The slide viewer: pptx rendered to a canvas, slide by slide — the same
 * library VS Code's Office Viewer uses. Read-only here: editing a deck is a
 * later phase, so the pane offers navigation and nothing else.
 */
export default function SlideViewer({ value, encoding }: OfficeViewerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewerRef = useRef<PPTXViewer | null>(null);
  const [slideCount, setSlideCount] = useState(0);
  const [slideIndex, setSlideIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const bytes =
      encoding === "base64"
        ? base64ToBytes(value)
        : new TextEncoder().encode(value);
    const viewer = new PPTXViewer({ backgroundColor: "#ffffff" });
    viewerRef.current = viewer;
    void (async () => {
      try {
        await viewer.loadFile(bytes);
        if (cancelled) return;
        setSlideCount(viewer.getSlideCount());
        setSlideIndex(0);
        await viewer.render(canvasRef.current, { slideIndex: 0 });
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      }
    })();
    return () => {
      cancelled = true;
      viewer.destroy();
      viewerRef.current = null;
    };
  }, [value, encoding]);

  const goTo = useCallback((index: number) => {
    const viewer = viewerRef.current;
    if (viewer === null) return;
    const clamped = Math.max(0, Math.min(index, viewer.getSlideCount() - 1));
    void viewer.renderSlide(clamped, canvasRef.current).then(() => {
      setSlideIndex(clamped);
    });
  }, []);

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (slideCount === 0) return;
      switch (event.key) {
        case "ArrowRight":
        case "ArrowDown":
        case "PageDown":
        case " ":
          event.preventDefault();
          goTo(slideIndex + 1);
          return;
        case "ArrowLeft":
        case "ArrowUp":
        case "PageUp":
          event.preventDefault();
          goTo(slideIndex - 1);
          return;
        case "Home":
          event.preventDefault();
          goTo(0);
          return;
        case "End":
          event.preventDefault();
          goTo(slideCount - 1);
          return;
        default:
          break;
      }
    },
    [goTo, slideCount, slideIndex],
  );

  if (error !== null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground">
        <span>This presentation could not be parsed.</span>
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
          label="Previous slide"
          icon="ArrowLeft"
          disabled={slideCount === 0 || slideIndex <= 0}
          onClick={() => goTo(slideIndex - 1)}
        />
        <PaneToolbarButton
          label="Next slide"
          icon="ArrowRight"
          disabled={slideCount === 0 || slideIndex >= slideCount - 1}
          onClick={() => goTo(slideIndex + 1)}
        />
        <span className="ml-1 text-[11px] text-muted-foreground">
          {slideCount === 0 ? "Loading…" : `Slide ${slideIndex + 1} of ${slideCount}`}
        </span>
      </div>
      <div className="flex min-h-0 flex-1 justify-center overflow-auto bg-muted/30 p-4">
        <canvas
          ref={canvasRef}
          className="max-h-full max-w-full bg-white shadow"
          aria-label={slideCount === 0 ? undefined : `Slide ${slideIndex + 1}`}
        />
      </div>
      {slideCount === 0 && error === null ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <span className="text-xs text-muted-foreground">Loading…</span>
        </div>
      ) : null}
    </div>
  );
}