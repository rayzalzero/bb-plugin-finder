import { lazy } from "react";
import type { OfficeKind } from "@/lib/file-kind";

/**
 * What an editable office viewer registers on the pane's handle: serialize the
 * document into the payload a write carries. The pane flushes it on Save so
 * the bytes are the edit on screen, not the last debounced emit. View-only
 * viewers leave it null.
 */
export interface OfficeHandle {
  flush: (() => string | null | Promise<string | null>) | null;
}

export interface OfficeViewerProps {
  path: string;
  kind: OfficeKind;
  /** The document as read, or as the last emitted draft — the viewer's input. */
  value: string;
  /** How `value` is encoded: base64 bytes, or UTF-8 text (`.csv`). */
  encoding: "utf8" | "base64";
  handle: OfficeHandle;
  /** The viewer's serialized document, debounced; the tab's draft. */
  onChange(content: string): void;
  /** Ctrl/Cmd+S inside the viewer routes to the pane's save. */
  onRequestSave(): void;
}

// One chunk per viewer: the renderer only loads for the file that needs it.
const viewers: Record<OfficeKind, React.ComponentType<OfficeViewerProps>> = {
  sheet: lazy(() => import("./SheetViewer")),
  word: lazy(() => import("./WordViewer")),
  slide: lazy(() => import("./SlideViewer")),
  pdf: lazy(() => import("./PdfViewer")),
  ebook: lazy(() => import("./EpubViewer")),
};

export default function OfficeViewer(props: OfficeViewerProps) {
  const Viewer = viewers[props.kind];
  return <Viewer {...props} />;
}