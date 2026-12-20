import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import opentype, { type OpenTypeFont, type OpenTypeGlyph } from "opentype.js";
import { base64ToBytes } from "@/lib/text";
import { PaneCentered } from "@/components/FilePaneChrome";
import type { OfficeViewerProps } from "./OfficeViewer";

/**
 * The font viewer: parse a TTF/OTF/WOFF with opentype.js, then show the
 * specimen text, font metrics, and a searchable glyph browser drawn on
 * canvases. WOFF2 needs a Brotli decompressor opentype.js does not carry, so
 * the viewer names that limit instead of failing obscurely.
 */

/** The grid draws canvases eagerly, so past this many the list is truncated. */
const MAX_GLYPHS = 1_200;
const GLYPH_CELL_WIDTH = 88;
const GLYPH_CELL_HEIGHT = 78;
const GLYPH_MARGIN_TOP = 16;
const GLYPH_MARGIN_BOTTOM = 18;

interface GlyphCell {
  index: number;
  name: string;
  unicode: string | null;
  char: string | null;
}

function firstEnglish(record: Record<string, Record<string, string>> | undefined, key: string): string | null {
  if (record === undefined) return null;
  for (const platform of Object.values(record)) {
    const value = platform?.[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return null;
}

function fontFamily(font: OpenTypeFont): string {
  return (
    firstEnglish(font.names?.fontFamily as unknown as Record<string, Record<string, string>>, "fontFamily") ??
    firstEnglish(font.names?.fullName as unknown as Record<string, Record<string, string>>, "fullName") ??
    "Untitled font"
  );
}

function fontSubfamily(font: OpenTypeFont): string {
  return (
    firstEnglish(font.names?.fontSubfamily as unknown as Record<string, Record<string, string>>, "fontSubfamily") ??
    "Regular"
  );
}

function unicodeLabel(code: number): string {
  return `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
}

function drawGlyph(
  ctx: CanvasRenderingContext2D,
  font: OpenTypeFont,
  glyph: OpenTypeGlyph,
  width: number,
  height: number,
  options: { label?: string; foreground: string; background: string },
): void {
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = options.background;
  ctx.fillRect(0, 0, width, height);
  const head = font.tables?.head;
  if (head === undefined) return;
  const fontHeight = Math.max(1, head.yMax - head.yMin);
  const fontWidth = Math.max(1, head.xMax - head.xMin);
  const innerWidth = width - 8;
  const innerHeight = height - GLYPH_MARGIN_TOP - GLYPH_MARGIN_BOTTOM;
  const scale = Math.min(innerWidth / fontWidth, innerHeight / fontHeight);
  const fontSize = Math.max(1, scale * font.unitsPerEm);
  const baseline = GLYPH_MARGIN_TOP + innerHeight * (head.yMax / fontHeight);
  const advance = (glyph.advanceWidth ?? 0) * scale;
  const x = (width - advance) / 2;
  try {
    const path = glyph.getPath(x, baseline, fontSize);
    ctx.fillStyle = options.foreground;
    ctx.beginPath();
    // opentype.js' Path.draw expects a canvas context and calls fill itself.
    (path as unknown as { draw(ctx: CanvasRenderingContext2D): void }).draw(ctx);
    ctx.fill();
  } catch {
    // A broken outline should leave an empty cell, not throw the grid.
  }
  if (options.label !== undefined) {
    ctx.fillStyle = options.foreground;
    ctx.globalAlpha = 0.55;
    ctx.font = "10px ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    const clipped = options.label.length > 12 ? `${options.label.slice(0, 11)}…` : options.label;
    ctx.fillText(clipped, width / 2, height - 5);
    ctx.globalAlpha = 1;
  }
}

/** Draw a line of specimen text onto a canvas, fitting the width. */
function drawSpecimen(
  canvas: HTMLCanvasElement,
  font: OpenTypeFont,
  text: string,
  size: number,
  foreground: string,
  background: string,
): void {
  const ctx = canvas.getContext("2d");
  if (ctx === null) return;
  const dpr = window.devicePixelRatio || 1;
  const cssWidth = canvas.clientWidth || 480;
  const cssHeight = Math.max(48, Math.round(size * 1.6));
  canvas.width = Math.round(cssWidth * dpr);
  canvas.height = Math.round(cssHeight * dpr);
  canvas.style.height = `${cssHeight}px`;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, cssWidth, cssHeight);
  const sample = text === "" ? "The quick brown fox jumps over the lazy dog 0123456789" : text;
  try {
    let fontSize = size;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const path = font.getPath(sample, 8, cssHeight - Math.round(size * 0.3), fontSize);
      const box = path.getBoundingBox();
      if (box.x2 - box.x1 <= cssWidth - 16 || fontSize <= 8) {
        ctx.fillStyle = foreground;
        ctx.beginPath();
        (path as unknown as { draw(ctx: CanvasRenderingContext2D): void }).draw(ctx);
        ctx.fill();
        return;
      }
      fontSize = Math.max(8, Math.floor(fontSize * 0.9));
    }
  } catch {
    // Leave the canvas blank when a sample cannot be laid out.
  }
}

export default function FontViewer({ value, encoding }: OfficeViewerProps) {
  const [font, setFont] = useState<OpenTypeFont | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<GlyphCell | null>(null);
  const [specimen, setSpecimen] = useState("");
  const [size, setSize] = useState(40);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const specimenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const detailCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const isDark = useMemo(
    () => typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches === true,
    [],
  );

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setFont(null);
    setSelected(null);
    const bytes = encoding === "base64" ? base64ToBytes(value) : new TextEncoder().encode(value);
    if (bytes.length >= 4 && bytes[0] === 0x77 && bytes[1] === 0x4f && bytes[2] === 0x46 && bytes[3] === 0x32) {
      setError("WOFF2 fonts need a Brotli decoder opentype.js does not bundle. Convert to TTF, OTF or WOFF to preview it.");
      return;
    }
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    // Parsing is synchronous and can take tens of milliseconds on a large
    // font; a microtask yields the frame first so the loading state paints.
    void Promise.resolve()
      .then(() => opentype.parse(buffer))
      .then((parsed) => {
        if (cancelled) return;
        setFont(parsed);
        setSelected(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [value, encoding]);

  const glyphs = useMemo<GlyphCell[]>(() => {
    if (font === null) return [];
    const cells: GlyphCell[] = [];
    const table = font.glyphs.glyphs;
    for (const key of Object.keys(table)) {
      const glyph = table[key];
      if (glyph === undefined) continue;
      const unicodes = glyph.unicodes ?? (glyph.unicode === undefined ? [] : [glyph.unicode]);
      const first = unicodes.length > 0 ? unicodes[0] : null;
      cells.push({
        index: glyph.index,
        name: glyph.name || `glyph${glyph.index}`,
        unicode: first === null ? null : unicodeLabel(first),
        char: first === null ? null : String.fromCodePoint(first),
      });
    }
    return cells;
  }, [font]);

  const filteredGlyphs = useMemo(() => {
    if (search.trim() === "") return glyphs;
    const needle = search.trim().toLowerCase();
    return glyphs.filter(
      (glyph) =>
        glyph.name.toLowerCase().includes(needle) ||
        (glyph.unicode ?? "").toLowerCase().includes(needle),
    );
  }, [glyphs, search]);

  // Draw every visible cell after mount/paint; the grid is capped so this
  // stays a bounded synchronous pass.
  useEffect(() => {
    const host = gridRef.current;
    if (host === null || font === null) return;
    const foreground = isDark ? "#e5e7eb" : "#111827";
    const background = isDark ? "#18181b" : "#ffffff";
    let cancelled = false;
    const draw = () => {
      if (cancelled) return;
      for (const canvas of Array.from(host.querySelectorAll<HTMLCanvasElement>("canvas[data-glyph]"))) {
        const index = Number(canvas.dataset.glyph);
        const glyph = font.glyphs.get(index);
        if (glyph === undefined) continue;
        const ctx = canvas.getContext("2d");
        if (ctx === null) continue;
        drawGlyph(ctx, font, glyph, GLYPH_CELL_WIDTH, GLYPH_CELL_HEIGHT, {
          label: glyph.name,
          foreground,
          background,
        });
      }
    };
    const frame = window.requestAnimationFrame(draw);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
    };
  }, [filteredGlyphs, font, isDark]);

  useEffect(() => {
    const canvas = specimenCanvasRef.current;
    if (canvas === null || font === null) return;
    drawSpecimen(
      canvas,
      font,
      specimen,
      size,
      isDark ? "#f4f4f5" : "#111827",
      isDark ? "#09090b" : "#ffffff",
    );
  }, [font, specimen, size, isDark]);

  const selectedGlyph = useMemo<OpenTypeGlyph | null>(() => {
    if (selected === null || font === null) return null;
    return font.glyphs.get(selected.index) ?? null;
  }, [font, selected]);

  useEffect(() => {
    const canvas = detailCanvasRef.current;
    if (canvas === null || font === null || selectedGlyph === null) return;
    const ctx = canvas.getContext("2d");
    if (ctx === null) return;
    drawGlyph(ctx, font, selectedGlyph, 180, 120, {
      foreground: isDark ? "#f4f4f5" : "#111827",
      background: isDark ? "#18181b" : "#ffffff",
    });
  }, [font, selectedGlyph, isDark]);

  const copySelectedChar = useCallback(() => {
    if (selectedGlyph === null) return;
    const unicodes = selectedGlyph.unicodes ?? [];
    if (unicodes.length === 0) return;
    void navigator.clipboard.writeText(String.fromCodePoint(unicodes[0]));
  }, [selectedGlyph]);

  if (error !== null) {
    return <PaneCentered tone="error">{error}</PaneCentered>;
  }
  if (font === null) {
    return <PaneCentered>Reading the font…</PaneCentered>;
  }

  const head = font.tables?.head;
  const os2 = font.tables?.os2;

  return (
    <div className="flex h-full min-h-0 bg-background">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="shrink-0 border-b border-border/60 p-3">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold">{fontFamily(font)}</span>
            <span className="text-xs text-muted-foreground">{fontSubfamily(font)}</span>
            <span className="ml-auto text-[11px] text-muted-foreground">
              {font.numGlyphs} glyphs · {font.unitsPerEm} UPM
            </span>
          </div>
          <canvas ref={specimenCanvasRef} className="block w-full rounded border border-border/60" />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input
              value={specimen}
              onChange={(event) => setSpecimen(event.target.value)}
              placeholder="Type specimen text…"
              className="h-7 min-w-40 flex-1 rounded border border-border bg-background px-2 text-xs outline-none focus:border-ring"
            />
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <span>Size</span>
              <input
                type="range"
                min={12}
                max={96}
                value={size}
                onChange={(event) => setSize(Number(event.target.value))}
                className="w-24"
              />
              <span className="w-8 text-right font-mono">{size}</span>
            </label>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-1.5">
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search glyph name or U+ code…"
            className="h-7 w-64 rounded border border-border bg-background px-2 text-xs outline-none focus:border-ring"
          />
          <span className="text-[11px] text-muted-foreground">
            {filteredGlyphs.length} / {glyphs.length} glyphs
          </span>
        </div>

        <div ref={gridRef} className="min-h-0 flex-1 overflow-auto p-2">
          <div
            className="grid gap-1"
            style={{ gridTemplateColumns: `repeat(auto-fill, ${GLYPH_CELL_WIDTH}px)` }}
          >
            {filteredGlyphs.slice(0, MAX_GLYPHS).map((glyph) => (
              <button
                key={`${glyph.index}-${glyph.name}`}
                type="button"
                onClick={() => setSelected(glyph)}
                title={`${glyph.name}${glyph.unicode !== null ? ` · ${glyph.unicode}` : ""}`}
                className={[
                  "rounded border p-0",
                  selected?.index === glyph.index
                    ? "border-ring ring-1 ring-ring"
                    : "border-transparent hover:border-border",
                ].join(" ")}
                style={{ width: GLYPH_CELL_WIDTH, height: GLYPH_CELL_HEIGHT }}
              >
                <canvas
                  data-glyph={glyph.index}
                  width={GLYPH_CELL_WIDTH}
                  height={GLYPH_CELL_HEIGHT}
                  style={{ width: GLYPH_CELL_WIDTH, height: GLYPH_CELL_HEIGHT, display: "block" }}
                />
              </button>
            ))}
          </div>
          {filteredGlyphs.length > MAX_GLYPHS ? (
            <div className="py-2 text-center text-[11px] text-muted-foreground">
              Showing the first {MAX_GLYPHS.toLocaleString()} matches; type a search to narrow the list.
            </div>
          ) : null}
        </div>
      </div>

      <aside className="flex w-60 shrink-0 flex-col gap-3 overflow-auto border-l border-border/60 p-3">
        <div>
          <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Glyph
          </div>
          {selectedGlyph === null ? (
            <div className="rounded border border-dashed border-border/70 p-3 text-center text-[11px] text-muted-foreground">
              Select a glyph
            </div>
          ) : (
            <>
              <canvas ref={detailCanvasRef} width={180} height={120} className="mx-auto block rounded border border-border/60" />
              <dl className="mt-2 grid grid-cols-[64px_1fr] gap-x-2 gap-y-1 text-[11px]">
                <dt className="text-muted-foreground">Name</dt>
                <dd className="truncate font-mono">{selectedGlyph.name || "—"}</dd>
                <dt className="text-muted-foreground">Unicode</dt>
                <dd className="font-mono">
                  {(selectedGlyph.unicodes ?? []).length === 0
                    ? "—"
                    : selectedGlyph.unicodes.map(unicodeLabel).join(", ")}
                </dd>
                <dt className="text-muted-foreground">Advance</dt>
                <dd className="font-mono">{selectedGlyph.advanceWidth ?? "—"}</dd>
              </dl>
              <button
                type="button"
                onClick={copySelectedChar}
                disabled={(selectedGlyph.unicodes ?? []).length === 0}
                className="mt-2 w-full rounded border border-border px-2 py-1 text-[11px] hover:bg-accent disabled:opacity-40"
              >
                Copy character
              </button>
            </>
          )}
        </div>

        <div>
          <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Metrics
          </div>
          <dl className="grid grid-cols-[84px_1fr] gap-x-2 gap-y-1 text-[11px]">
            <dt className="text-muted-foreground">Family</dt>
            <dd className="truncate">{fontFamily(font)}</dd>
            <dt className="text-muted-foreground">Style</dt>
            <dd className="truncate">{fontSubfamily(font)}</dd>
            <dt className="text-muted-foreground">Units/em</dt>
            <dd className="font-mono">{font.unitsPerEm}</dd>
            <dt className="text-muted-foreground">Ascender</dt>
            <dd className="font-mono">{font.ascender}</dd>
            <dt className="text-muted-foreground">Descender</dt>
            <dd className="font-mono">{font.descender}</dd>
            {os2?.sTypoAscender !== undefined ? (
              <>
                <dt className="text-muted-foreground">Typo asc.</dt>
                <dd className="font-mono">{os2.sTypoAscender}</dd>
              </>
            ) : null}
            {head !== undefined ? (
              <>
                <dt className="text-muted-foreground">Bounding box</dt>
                <dd className="font-mono">
                  {head.xMin},{head.yMin} – {head.xMax},{head.yMax}
                </dd>
              </>
            ) : null}
          </dl>
        </div>
      </aside>
    </div>
  );
}
