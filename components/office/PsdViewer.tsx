import { useEffect, useState } from "react";
import { readPsd, type Layer } from "ag-psd";
import { base64ToBytes } from "@/lib/text";
import { PaneCentered } from "@/components/FilePaneChrome";
import type { OfficeViewerProps } from "./OfficeViewer";

/**
 * The PSD viewer: ag-psd decodes the layer tree and renders each layer (and
 * the composite) to a canvas. The sidebar lists layers with nesting and
 * visibility; clicking one shows it alone on a checkerboard.
 *
 * `useImageData` keeps decoded pixels as ImageData instead of canvases, so the
 * viewer owns the one canvas it draws into and the read stays wedged in the
 * main thread's memory budget.
 */
interface PsdLayer {
  id: string;
  name: string;
  depth: number;
  hidden: boolean;
  isGroup: boolean;
  thumbUrl: string | null;
  dataUrl: string | null;
}

interface PsdDocument {
  width: number;
  height: number;
  channels: number;
  bitsPerChannel: number;
  colorMode: string;
  compositeDataUrl: string | null;
  layers: PsdLayer[];
}

const COMPOSITE_ID = "__composite__";

interface PixelDataLike {
  width: number;
  height: number;
  data: Uint8ClampedArray | Uint8Array | Uint16Array | Float32Array;
}

function imageDataToPngDataUrl(pixels: PixelDataLike): string | null {
  const canvas = document.createElement("canvas");
  canvas.width = pixels.width;
  canvas.height = pixels.height;
  const ctx = canvas.getContext("2d");
  if (ctx === null) return null;
  const frame = ctx.createImageData(pixels.width, pixels.height);
  const source = pixels.data;
  if (source instanceof Uint8ClampedArray) {
    frame.data.set(source.subarray(0, frame.data.length));
  } else {
    // 16-bit or float channel data: scale into 8-bit bytes.
    let max = 0;
    for (let index = 0; index < source.length; index += 1) {
      if (source[index] > max) max = source[index];
    }
    const scale = max > 255 ? 255 / max : 1;
    const length = Math.min(source.length, frame.data.length);
    for (let index = 0; index < length; index += 1) {
      frame.data[index] = Math.max(0, Math.min(255, Math.round(source[index] * scale)));
    }
  }
  ctx.putImageData(frame, 0, 0);
  return canvas.toDataURL("image/png");
}

function downsample(pixels: PixelDataLike, maxEdge: number): PixelDataLike {
  const { width, height, data } = pixels;
  if (width <= maxEdge && height <= maxEdge) return pixels;
  const scale = maxEdge / Math.max(width, height);
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const sourceCtx = canvas.getContext("2d");
  if (sourceCtx === null) return pixels;
  const frame = sourceCtx.createImageData(width, height);
  frame.data.set(data.subarray(0, frame.data.length));
  sourceCtx.putImageData(frame, 0, 0);
  const target = document.createElement("canvas");
  target.width = targetWidth;
  target.height = targetHeight;
  const targetCtx = target.getContext("2d");
  if (targetCtx === null) return pixels;
  targetCtx.imageSmoothingQuality = "high";
  targetCtx.drawImage(canvas, 0, 0, targetWidth, targetHeight);
  const scaled = targetCtx.getImageData(0, 0, targetWidth, targetHeight);
  return { width: targetWidth, height: targetHeight, data: scaled.data };
}

function flattenLayers(
  layers: Layer[] | undefined,
  depth = 0,
  prefix = "",
  out: PsdLayer[] = [],
): PsdLayer[] {
  if (layers === undefined) return out;
  for (let index = 0; index < layers.length; index += 1) {
    const layer = layers[index];
    const id = `${prefix}${index}`;
    const children = layer.children;
    const isGroup = children !== undefined && children.length > 0;
    const pixels = layer.imageData as PixelDataLike | undefined;
    let dataUrl: string | null = null;
    let thumbUrl: string | null = null;
    if (pixels !== undefined) {
      try {
        dataUrl = imageDataToPngDataUrl(pixels);
        thumbUrl = dataUrl === null ? null : imageDataToPngDataUrl(downsample(pixels, 64));
      } catch {
        dataUrl = null;
        thumbUrl = null;
      }
    }
    out.push({
      id,
      name: layer.name || "Layer",
      depth,
      hidden: layer.hidden === true,
      isGroup,
      thumbUrl,
      dataUrl,
    });
    if (isGroup) flattenLayers(children, depth + 1, `${id}-`, out);
  }
  return out;
}

export default function PsdViewer({ value, encoding }: OfficeViewerProps) {
  const [document_, setDocument] = useState<PsdDocument | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setDocument(null);
    setSelectedId(null);
    setError(null);
    setBusy(true);
    const bytes = encoding === "base64" ? base64ToBytes(value) : new TextEncoder().encode(value);
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    void Promise.resolve()
      .then(() => {
        const psd = readPsd(buffer, {
          useImageData: true,
          skipThumbnail: true,
          // A PSD's layer stack can be huge; keep the decode inside a budget
          // that still allows a large artwork while refusing a zip-bomb file.
          totalMemoryLimit: 512 * 1024 * 1024,
        });
        const compositePixels = psd.imageData as PixelDataLike | undefined;
        const composite = compositePixels === undefined ? null : imageDataToPngDataUrl(compositePixels);
        const layers = flattenLayers(psd.children);
        const info: PsdDocument = {
          width: psd.width,
          height: psd.height,
          channels: psd.channels ?? 0,
          bitsPerChannel: psd.bitsPerChannel ?? 0,
          colorMode: String(psd.colorMode ?? ""),
          compositeDataUrl: composite,
          layers,
        };
        return info;
      })
      .then((info) => {
        if (cancelled) return;
        setDocument(info);
        setSelectedId(
          info.compositeDataUrl !== null
            ? COMPOSITE_ID
            : (info.layers.find((layer) => layer.dataUrl !== null)?.id ?? info.layers[0]?.id ?? null),
        );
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
  }, [value, encoding]);

  if (error !== null) {
    return <PaneCentered tone="error">Could not read this Photoshop file: {error}</PaneCentered>;
  }
  if (busy || document_ === null) {
    return <PaneCentered>Reading the Photoshop document…</PaneCentered>;
  }

  const selected = document_.layers.find((layer) => layer.id === selectedId) ?? null;
  const preview =
    selectedId === COMPOSITE_ID ? document_.compositeDataUrl : (selected?.dataUrl ?? null);

  return (
    <div className="flex h-full min-h-0 bg-background">
      <aside className="flex w-60 shrink-0 flex-col overflow-auto border-r border-border/60 p-2">
        <div className="mb-2 px-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          Layers
        </div>
        {document_.compositeDataUrl !== null ? (
          <button
            type="button"
            onClick={() => setSelectedId(COMPOSITE_ID)}
            className={[
              "flex items-center gap-2 rounded px-2 py-1.5 text-left text-[11px]",
              selectedId === COMPOSITE_ID
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:bg-accent/50",
            ].join(" ")}
          >
            <img src={document_.compositeDataUrl} alt="" className="size-8 shrink-0 object-contain" />
            <span className="truncate">Composite</span>
          </button>
        ) : null}
        {document_.layers.map((layer) => (
          <button
            key={layer.id}
            type="button"
            onClick={() => setSelectedId(layer.id)}
            style={{ paddingLeft: `${8 + layer.depth * 14}px` }}
            className={[
              "flex items-center gap-2 rounded py-1.5 pr-2 text-left text-[11px]",
              layer.id === selectedId
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:bg-accent/50",
              layer.hidden ? "opacity-50" : "",
            ].join(" ")}
            title={layer.name}
          >
            {layer.thumbUrl !== null ? (
              <img
                src={layer.thumbUrl}
                alt=""
                draggable={false}
                className="size-7 shrink-0 object-contain"
                style={{
                  backgroundImage:
                    "linear-gradient(45deg, #d4d4d8 25%, transparent 25%, transparent 75%, #d4d4d8 75%), linear-gradient(45deg, #d4d4d8 25%, transparent 25%, transparent 75%, #d4d4d8 75%)",
                  backgroundSize: "6px 6px",
                  backgroundPosition: "0 0, 3px 3px",
                }}
              />
            ) : (
              <span className="size-7 shrink-0 rounded border border-dashed border-border/60" />
            )}
            <span className="flex min-w-0 flex-col">
              <span className="truncate">
                {layer.isGroup ? "▸ " : ""}
                {layer.name}
              </span>
              {layer.hidden ? <span className="text-[10px] opacity-70">hidden</span> : null}
            </span>
          </button>
        ))}
        {document_.layers.length === 0 ? (
          <div className="px-2 py-3 text-[11px] text-muted-foreground">No layers in this file.</div>
        ) : null}
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center gap-3 border-b border-border/60 px-3 py-1 text-[11px] text-muted-foreground">
          <span>
            {document_.width} × {document_.height} px
          </span>
          {document_.bitsPerChannel > 0 ? <span>{document_.bitsPerChannel}-bit</span> : null}
          {document_.channels > 0 ? <span>{document_.channels} channels</span> : null}
          <span className="ml-auto font-mono text-[10px]">
            {selected === null && selectedId !== COMPOSITE_ID ? "—" : selected?.name ?? "Composite"}
          </span>
        </div>
        <div
          className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4"
          style={{
            backgroundImage:
              "linear-gradient(45deg, rgba(127,127,127,0.16) 25%, transparent 25%, transparent 75%, rgba(127,127,127,0.16) 75%), linear-gradient(45deg, rgba(127,127,127,0.16) 25%, transparent 25%, transparent 75%, rgba(127,127,127,0.16) 75%)",
            backgroundSize: "16px 16px",
            backgroundPosition: "0 0, 8px 8px",
          }}
        >
          {preview !== null ? (
            <img
              src={preview}
              alt={selected?.name ?? "Composite"}
              draggable={false}
              className="max-h-full max-w-full object-contain"
            />
          ) : (
            <div className="text-xs text-muted-foreground">
              {selected?.isGroup === true
                ? "Groups have no pixels of their own; pick a layer."
                : "This layer has no pixel data."}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
