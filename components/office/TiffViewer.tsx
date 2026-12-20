import { useEffect, useRef, useState } from "react";
import UTIF from "utif";
import { base64ToBytes } from "@/lib/text";
import { PaneCentered } from "@/components/FilePaneChrome";
import type { OfficeViewerProps } from "./OfficeViewer";

/**
 * The TIFF viewer: UTIF decodes each page's pixels, the canvas turns the RGBA
 * buffer into a PNG data URL, and multi-page files get a page selector (TIFF
 * is the one common image container that carries several images).
 */
interface TiffPage {
  width: number;
  height: number;
  dataUrl: string;
}

function rgbaToDataUrl(rgba: Uint8Array, width: number, height: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("Could not create a 2D canvas.");
  const image = new ImageData(width, height);
  image.data.set(rgba.subarray(0, width * height * 4));
  ctx.putImageData(image, 0, 0);
  return canvas.toDataURL("image/png");
}

export default function TiffViewer({ value, encoding }: OfficeViewerProps) {
  const [pages, setPages] = useState<TiffPage[]>([]);
  const [pageIndex, setPageIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const objectUrlRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setPages([]);
    setError(null);
    setBusy(true);
    setPageIndex(0);
    const bytes = encoding === "base64" ? base64ToBytes(value) : new TextEncoder().encode(value);
    void Promise.resolve()
      .then(() => {
        const buffer = bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer;
        const ifds = UTIF.decode(buffer);
        const decoded: TiffPage[] = [];
        for (const ifd of ifds) {
          try {
            UTIF.decodeImage(buffer, ifd, ifds);
            const rgba = UTIF.toRGBA8(ifd);
            decoded.push({
              width: ifd.width,
              height: ifd.height,
              dataUrl: rgbaToDataUrl(rgba, ifd.width, ifd.height),
            });
          } catch {
            // A page with an exotic compression is skipped; the others show.
          }
        }
        if (decoded.length === 0) throw new Error("No decodable image pages were found.");
        return decoded;
      })
      .then((decoded) => {
        if (cancelled) return;
        setPages(decoded);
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
      if (objectUrlRef.current !== null) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
  }, [value, encoding]);

  if (error !== null) {
    return <PaneCentered tone="error">Could not decode this TIFF image: {error}</PaneCentered>;
  }
  if (busy || pages.length === 0) {
    return <PaneCentered>Decoding the TIFF image…</PaneCentered>;
  }
  const page = pages[Math.min(pageIndex, pages.length - 1)];
  return (
    <div className="flex h-full min-h-0 flex-col bg-muted/30">
      <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-1 text-[11px] text-muted-foreground">
        <span>
          {page.width} × {page.height} px
        </span>
        {pages.length > 1 ? (
          <>
            <span>·</span>
            <label className="flex items-center gap-1">
              <span>Page</span>
              <select
                value={pageIndex}
                onChange={(event) => setPageIndex(Number(event.target.value))}
                className="h-6 rounded border border-border bg-background px-1 text-[11px] text-foreground"
              >
                {pages.map((_, index) => (
                  <option key={index} value={index}>
                    {index + 1} / {pages.length}
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto p-4">
        <img src={page.dataUrl} alt="" className="max-h-full max-w-full object-contain" />
      </div>
    </div>
  );
}
