import { useEffect, useState } from "react";
import heic2any from "heic2any";
import { base64ToBytes } from "@/lib/text";
import { PaneCentered } from "@/components/FilePaneChrome";
import type { OfficeViewerProps } from "./OfficeViewer";

/**
 * The HEIC/HEIF viewer: decode the container in the browser with heic2any and
 * show the resulting PNG. Browsers cannot render HEIC natively outside Safari,
 * so this is the one place the codec needs a library.
 */
export default function HeicViewer({ value, encoding }: OfficeViewerProps) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setDataUrl(null);
    setError(null);
    setBusy(true);
    const bytes = encoding === "base64" ? base64ToBytes(value) : new TextEncoder().encode(value);
    const blob = new Blob([bytes.slice()], { type: "image/heic" });
    void heic2any({ blob, toType: "image/png", quality: 0.92 })
      .then(async (result) => {
        if (cancelled) return;
        const png = Array.isArray(result) ? result[0] : result;
        if (png === undefined) throw new Error("The HEIC file contained no image.");
        // A data URL keeps the image alive through re-renders without a
        // revoke cycle; the images here are modest after conversion.
        const buffer = await png.arrayBuffer();
        const binary = new Uint8Array(buffer);
        let text = "";
        const chunk = 0x8000;
        for (let index = 0; index < binary.length; index += chunk) {
          text += String.fromCharCode(...binary.subarray(index, index + chunk));
        }
        if (cancelled) return;
        setDataUrl(`data:image/png;base64,${btoa(text)}`);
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
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    };
  }, [value, encoding]);

  if (error !== null) {
    return <PaneCentered tone="error">Could not decode this HEIC image: {error}</PaneCentered>;
  }
  if (busy || dataUrl === null) {
    return <PaneCentered>Decoding the HEIC image…</PaneCentered>;
  }
  return (
    <div className="flex h-full items-start justify-center overflow-auto bg-muted/30 p-4">
      <img src={dataUrl} alt="" className="max-h-full max-w-full object-contain" />
    </div>
  );
}
