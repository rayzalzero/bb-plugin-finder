import { useCallback, useEffect, useState } from "react";
import { base64ToBytes } from "@/lib/text";
import { parseIcns, type IcnsIcon } from "@/lib/icns";
import { PaneCentered } from "@/components/FilePaneChrome";
import type { OfficeViewerProps } from "./OfficeViewer";

/**
 * The `.icns` viewer: every icon size in an Apple icon set, decoded to PNG and
 * listed by pixel size, with the selected one shown large on a checkerboard so
 * transparency reads.
 */
export default function IcnsViewer({ value, encoding }: OfficeViewerProps) {
  const [icons, setIcons] = useState<IcnsIcon[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setIcons([]);
    setError(null);
    const bytes = encoding === "base64" ? base64ToBytes(value) : new TextEncoder().encode(value);
    void parseIcns(bytes)
      .then((parsed) => {
        if (cancelled) return;
        setIcons(parsed);
        setSelectedId(parsed[parsed.length - 1]?.id ?? null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [value, encoding]);

  const download = useCallback((icon: IcnsIcon) => {
    const anchor = document.createElement("a");
    anchor.href = icon.dataUrl;
    anchor.download = `icon-${icon.size}.png`;
    anchor.click();
  }, []);

  if (error !== null) {
    return <PaneCentered tone="error">{error}</PaneCentered>;
  }
  if (icons.length === 0) {
    return <PaneCentered>Decoding the icon set…</PaneCentered>;
  }
  const selected = icons.find((icon) => icon.id === selectedId) ?? icons[icons.length - 1];

  return (
    <div className="flex h-full min-h-0 bg-background">
      <aside className="flex w-48 shrink-0 flex-col overflow-auto border-r border-border/60 p-2">
        <div className="mb-2 px-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          Icon sizes
        </div>
        {icons.map((icon) => (
          <button
            key={icon.id}
            type="button"
            onClick={() => setSelectedId(icon.id)}
            className={[
              "flex items-center gap-2 rounded px-2 py-1.5 text-left text-[11px]",
              icon.id === selected.id
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:bg-accent/50",
            ].join(" ")}
          >
            <img
              src={icon.dataUrl}
              alt=""
              draggable={false}
              className="size-8 shrink-0 object-contain"
              style={{
                backgroundImage:
                  "linear-gradient(45deg, #d4d4d8 25%, transparent 25%, transparent 75%, #d4d4d8 75%), linear-gradient(45deg, #d4d4d8 25%, transparent 25%, transparent 75%, #d4d4d8 75%)",
                backgroundSize: "8px 8px",
                backgroundPosition: "0 0, 4px 4px",
              }}
            />
            <span className="flex min-w-0 flex-col">
              <span className="truncate">{icon.label}</span>
              <span className="font-mono text-[10px] opacity-60">{icon.type}</span>
            </span>
          </button>
        ))}
      </aside>
      <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto p-6">
        <img
          src={selected.dataUrl}
          alt={selected.label}
          draggable={false}
          className="max-h-[70%] max-w-full object-contain"
          style={{
            backgroundImage:
              "linear-gradient(45deg, #d4d4d8 25%, transparent 25%, transparent 75%, #d4d4d8 75%), linear-gradient(45deg, #d4d4d8 25%, transparent 25%, transparent 75%, #d4d4d8 75%)",
            backgroundSize: "16px 16px",
            backgroundPosition: "0 0, 8px 8px",
          }}
        />
        <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
          <span>{selected.label}</span>
          <span className="font-mono">{selected.type}</span>
          <button
            type="button"
            onClick={() => download(selected)}
            className="rounded border border-border px-2 py-0.5 hover:bg-accent"
          >
            Save PNG
          </button>
        </div>
      </div>
    </div>
  );
}
