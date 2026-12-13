import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import ePub from "epubjs";
import type { Book, Rendition } from "epubjs";
import { base64ToBytes } from "@/lib/text";
import { PaneToolbarButton } from "@/components/FilePaneChrome";
import type { OfficeViewerProps } from "./OfficeViewer";

/**
 * The eBook viewer: epub.js paginating the book inside the pane. Read-only —
 * the pane offers page turning and nothing else, as in VS Code's Office
 * Viewer.
 */
export default function EpubViewer({ value, encoding }: OfficeViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const renditionRef = useRef<Rendition | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const bytes =
      encoding === "base64"
        ? base64ToBytes(value)
        : new TextEncoder().encode(value);
    const book: Book = ePub(bytes.buffer as ArrayBuffer);
    const rendition = book.renderTo(container, {
      width: "100%",
      height: "100%",
      flow: "paginated",
      spread: "none",
    });
    renditionRef.current = rendition;
    void rendition.display().catch((cause: unknown) => {
      setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => {
      renditionRef.current = null;
      book.destroy();
    };
  }, [value, encoding]);

  const step = useCallback((direction: 1 | -1) => {
    const rendition = renditionRef.current;
    if (rendition === null) return;
    void (direction === 1 ? rendition.next() : rendition.prev());
  }, []);

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      switch (event.key) {
        case "ArrowRight":
        case "ArrowDown":
        case "PageDown":
        case " ":
          event.preventDefault();
          step(1);
          return;
        case "ArrowLeft":
        case "ArrowUp":
        case "PageUp":
          event.preventDefault();
          step(-1);
          return;
        default:
          break;
      }
    },
    [step],
  );

  if (error !== null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground">
        <span>This eBook could not be parsed.</span>
        <span className="max-w-prose font-mono text-xs">{error}</span>
      </div>
    );
  }

  return (
    <div
      tabIndex={0}
      className="flex h-full min-h-0 flex-col outline-none"
      onKeyDown={onKeyDown}
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-border/60 px-2 py-1">
        <PaneToolbarButton label="Previous page" icon="ArrowLeft" onClick={() => step(-1)} />
        <PaneToolbarButton label="Next page" icon="ArrowRight" onClick={() => step(1)} />
        <span className="ml-1 text-[11px] text-muted-foreground">
          Arrow keys turn the page
        </span>
      </div>
      {/* The book's pages render on white: a page of prose in the theme's dark
          background would be as hard to read as ink on charcoal. */}
      <div ref={containerRef} className="min-h-0 flex-1 overflow-hidden bg-white" />
    </div>
  );
}