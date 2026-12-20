import { useCallback, useEffect, useRef, useState } from "react";
import JSZip from "jszip";
import MindElixir, {
  type MindElixirData,
  type NodeObj,
  type Theme,
} from "mind-elixir";
import "mind-elixir/style.css";
import { convertXmindToMindElixir, importXMindFile } from "@mind-elixir/import-xmind";
import type { Sheet, Topic } from "@mind-elixir/import-xmind";
import { base64ToBytes, bytesToBase64 } from "@/lib/text";
import { PaneCentered } from "@/components/FilePaneChrome";
import type { OfficeViewerProps } from "./OfficeViewer";

/**
 * The XMind viewer: a `.xmind` package holds a `content.json` (or legacy
 * `content.xml`) mind map plus image resources. `@mind-elixir/import-xmind`
 * converts a sheet to MindElixir's data model; MindElixir renders and edits
 * it, and a save writes the edited tree back into the same zip.
 *
 * Both packages are heavy, so this module is its own lazy chunk.
 */

const XAP_PREFIX = /^xap:(resources|attachments|resource)\//i;
const XAP_DIRS = ["resources/", "attachments/"];
const DEFAULT_SHEET_ID = "sheet-1";
const DEFAULT_ROOT_TOPIC_ID = "root-topic";

type MindElixirInstance = InstanceType<typeof MindElixir>;

interface XmindSheet {
  id: string;
  title: string;
  data: MindElixirData;
}

function mimeFor(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".bmp")) return "image/bmp";
  return "application/octet-stream";
}

function createEmptySheet(): Sheet {
  return {
    id: DEFAULT_SHEET_ID,
    title: "Sheet 1",
    rootTopic: { id: DEFAULT_ROOT_TOPIC_ID, title: "" },
    style: { id: "", type: "", properties: {} },
    topicPositioning: "balanced",
    topicOverlapping: "",
    theme: { id: "", title: "" },
    relationships: [],
    legend: {
      visibility: "visible",
      position: { x: 0, y: 0 },
      markers: {} as Sheet["legend"]["markers"],
      groups: {} as Sheet["legend"]["groups"],
    },
    settings: { "infoItems/infoItem": [], "tab-color": [] },
  };
}

function resolveXapUrl(url: string, map: Map<string, string>): string {
  if (!url || !/^xap:/i.test(url)) return url;
  const direct = map.get(url) ?? map.get(url.toLowerCase());
  if (direct !== undefined) return direct;
  const withoutScheme = url.replace(/^xap:/i, "");
  const fromScheme = map.get(withoutScheme) ?? map.get(withoutScheme.toLowerCase());
  if (fromScheme !== undefined) return fromScheme;
  const zipPath = url.replace(XAP_PREFIX, "$1/");
  const fromZip = map.get(zipPath) ?? map.get(zipPath.toLowerCase());
  if (fromZip !== undefined) return fromZip;
  const fileName = zipPath.split("/").pop();
  if (fileName !== undefined) {
    const fromName = map.get(fileName) ?? map.get(fileName.toLowerCase());
    if (fromName !== undefined) return fromName;
  }
  return url;
}

function patchImages(node: NodeObj, resolve: (url: string) => string): void {
  if (node.image?.url !== undefined) {
    node.image = { ...node.image, url: resolve(node.image.url) };
  }
  if (node.children !== undefined) {
    for (const child of node.children) patchImages(child, resolve);
  }
}

function cloneTree(node: NodeObj): NodeObj {
  const { parent: _parent, children, ...rest } = node;
  return {
    ...rest,
    ...(children === undefined ? {} : { children: children.map(cloneTree) }),
  };
}

function normalizeTags(tags: NodeObj["tags"]): string | undefined {
  if (tags === undefined || tags.length === 0) return undefined;
  return tags
    .map((tag) => (typeof tag === "string" ? tag : tag.text))
    .filter((text) => Boolean(text))
    .join(",");
}

function nodeToTopic(node: NodeObj, restore: (url: string) => string): Topic {
  const topic: Topic = { id: node.id, title: node.topic ?? "Untitled" };
  if (node.expanded === false) topic.branch = "folded";
  const labels = normalizeTags(node.tags);
  if (labels !== undefined) topic.labels = labels;
  if (node.hyperLink !== undefined && node.hyperLink !== "") topic.href = node.hyperLink;
  if (node.note !== undefined && node.note !== "") {
    topic.notes = { plain: { content: node.note }, html: { content: { paragraphs: [] } } };
  }
  if (node.image?.url !== undefined) {
    topic.image = {
      src: restore(node.image.url),
      width: node.image.width,
      height: node.image.height,
      align: "center",
    };
  }
  if (node.children !== undefined && node.children.length > 0) {
    topic.children = { attached: node.children.map((child) => nodeToTopic(child, restore)) };
  }
  return topic;
}

function arrowsToRelationships(data: MindElixirData) {
  if (data.arrows === undefined || data.arrows.length === 0) return [];
  return data.arrows.map((arrow) => ({
    id: arrow.id,
    title: arrow.label ?? "",
    style: { id: "", type: "", properties: {} },
    class: "",
    end1Id: arrow.from,
    end2Id: arrow.to,
    controlPoints: {
      "0": arrow.delta1 ?? { x: 50, y: 50 },
      "1": arrow.delta2 ?? { x: 50, y: 50 },
    },
  }));
}

function collectSummaries(topic: Topic, data: MindElixirData): void {
  if (data.summaries === undefined || data.summaries.length === 0) return;
  const own = data.summaries.filter((summary) => summary.parent === topic.id);
  if (own.length > 0) {
    topic.children = topic.children ?? {};
    topic.children.summary = [
      ...(topic.children.summary ?? []),
      ...own.map((summary) => ({
        id: `${summary.id}-topic`,
        title: summary.label || "summary",
      })),
    ];
    topic.summaries = own.map((summary) => ({
      id: summary.id,
      style: { id: "", type: "", properties: {} },
      class: "",
      range: `(${summary.start},${summary.end})`,
      topicId: `${summary.id}-topic`,
    }));
  }
  topic.children?.attached?.forEach((child) => collectSummaries(child, data));
}

function sheetToTopic(sheet: XmindSheet, original: Sheet, restore: (url: string) => string): Sheet {
  const data: MindElixirData = {
    ...sheet.data,
    nodeData: cloneTree(sheet.data.nodeData),
  };
  const rootTopic = nodeToTopic(data.nodeData, restore);
  collectSummaries(rootTopic, data);
  return {
    ...original,
    id: sheet.id,
    title: sheet.title || data.nodeData.topic || original.title || "Sheet",
    rootTopic,
    relationships: arrowsToRelationships(data),
    topicPositioning: data.direction === 2 ? (original.topicPositioning || "balanced") : original.topicPositioning,
  };
}

function xmindTheme(isDark: boolean): Theme {
  return isDark ? MindElixir.DARK_THEME : MindElixir.THEME;
}

export default function XmindViewer({
  path,
  value,
  encoding,
  handle,
  onChange,
  onRequestSave,
}: OfficeViewerProps) {
  const [sheets, setSheets] = useState<XmindSheet[]>([]);
  const [sheetIndex, setSheetIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [scale, setScale] = useState(1);
  const [dark, setDark] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const mindRef = useRef<MindElixirInstance | null>(null);
  const sheetsRef = useRef<XmindSheet[]>(sheets);
  sheetsRef.current = sheets;
  const sourceRef = useRef<{
    sheets: Sheet[];
    zip: JSZip;
    reverseMap: Map<string, string>;
    blobUrls: string[];
  } | null>(null);
  const lastEmitted = useRef<string | null>(null);
  const emitTimer = useRef<number | null>(null);

  // Drop the previous MindElixir instance's DOM and listeners, and the blob
  // URLs the old document's images pointed at.
  const destroyMind = useCallback(() => {
    mindRef.current?.destroy();
    mindRef.current = null;
  }, []);

  useEffect(() => {
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (media === undefined) return;
    setDark(media.matches);
    const onChangeTheme = (event: MediaQueryListEvent) => setDark(event.matches);
    media.addEventListener("change", onChangeTheme);
    return () => media.removeEventListener("change", onChangeTheme);
  }, []);

  useEffect(() => {
    if (value === lastEmitted.current) return;
    let cancelled = false;
    destroyMind();
    setSheets([]);
    setSheetIndex(0);
    setError(null);
    setBusy(true);
    const bytes = encoding === "base64" ? base64ToBytes(value) : new TextEncoder().encode(value);
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    void (async () => {
      if (buffer.byteLength === 0) {
        const sheet = createEmptySheet();
        return {
          sheets: [sheet],
          zip: new JSZip(),
          reverseMap: new Map<string, string>(),
          blobUrls: [] as string[],
        };
      }
      const zip = await JSZip.loadAsync(buffer);
      const map = new Map<string, string>();
      const reverseMap = new Map<string, string>();
      const blobUrls: string[] = [];
      for (const [entryPath, entry] of Object.entries(zip.files)) {
        if (entry.dir) continue;
        const normalized = entryPath.replace(/\\/g, "/");
        const lower = normalized.toLowerCase();
        if (!XAP_DIRS.some((dir) => lower.startsWith(dir))) continue;
        const data = await entry.async("uint8array");
        const blobUrl = URL.createObjectURL(new Blob([data.slice()], { type: mimeFor(normalized) }));
        blobUrls.push(blobUrl);
        const fileName = normalized.split("/").pop() ?? normalized;
        const zipPath = normalized.replace(/^\/+/, "");
        for (const variant of [
          normalized,
          zipPath,
          fileName,
          `xap:resources/${fileName}`,
          `xap:attachments/${fileName}`,
          `xap:resource/${fileName}`,
          `xap:resources/${zipPath}`,
          `xap:attachments/${zipPath}`,
          `xap:resource/${zipPath}`,
        ]) {
          map.set(variant, blobUrl);
        }
        reverseMap.set(blobUrl, `xap:${zipPath}`);
      }
      const fileName = path.slice(path.lastIndexOf("/") + 1) || "document.xmind";
      const file = new File([buffer], fileName, { type: "application/vnd.xmind.workbook" });
      const parsed = await importXMindFile(file);
      if (parsed.length === 0) throw new Error("This XMind file has no sheets.");
      const converted: XmindSheet[] = parsed.map((sheet) => {
        const data = convertXmindToMindElixir(sheet);
        patchImages(data.nodeData, (url) => resolveXapUrl(url, map));
        return { id: sheet.id, title: sheet.title || "Untitled", data };
      });
      return { sheets: parsed, zip, reverseMap, blobUrls, converted };
    })()
      .then((result) => {
        if (cancelled) return;
        const converted = "converted" in result && result.converted !== undefined
          ? result.converted
          : [
              (() => {
                const data = convertXmindToMindElixir(result.sheets[0]);
                return { id: result.sheets[0].id, title: result.sheets[0].title || "Sheet", data };
              })(),
            ];
        sourceRef.current = {
          sheets: result.sheets,
          zip: result.zip,
          reverseMap: result.reverseMap,
          blobUrls: result.blobUrls,
        };
        setSheets(converted);
        setSheetIndex(0);
        lastEmitted.current = null;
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
  }, [value, encoding, path, destroyMind]);

  useEffect(() => {
    return () => {
      destroyMind();
      const source = sourceRef.current;
      if (source !== null) {
        for (const url of source.blobUrls) URL.revokeObjectURL(url);
        sourceRef.current = null;
      }
    };
  }, [destroyMind]);

  const currentSheet = sheets[Math.min(sheetIndex, Math.max(0, sheets.length - 1))] ?? null;

  useEffect(() => {
    const host = hostRef.current;
    const sheet = currentSheet;
    if (host === null || sheet === null) return;
    const mind = new MindElixir({
      el: host,
      direction: MindElixir.SIDE,
      editable: true,
      contextMenu: true,
      toolBar: true,
      keypress: true,
      theme: xmindTheme(dark),
      allowUndo: true,
    });
    mind.init(sheet.data);
    mind.scaleFit();
    mindRef.current = mind;
    const onScale = (value: number) => setScale(value);
    mind.bus.addListener("scale", onScale);
    return () => {
      mind.bus.removeListener("scale", onScale);
      if (mindRef.current === mind) mindRef.current = null;
      mind.destroy();
      host.replaceChildren();
    };
  }, [currentSheet, dark]);

  const syncCurrent = useCallback((): XmindSheet[] => {
    const mind = mindRef.current;
    const sheet = currentSheet;
    if (mind === null || sheet === null) return sheetsRef.current;
    const next = sheetsRef.current.map((entry) =>
      entry.id === sheet.id ? { ...entry, data: mind.getData() } : entry,
    );
    sheetsRef.current = next;
    setSheets(next);
    return next;
  }, [currentSheet]);

  const serialize = useCallback(async (): Promise<string | null> => {
    const source = sourceRef.current;
    if (source === null) return null;
    const nextSheets = syncCurrent();
    const restore = (url: string): string => source.reverseMap.get(url) ?? url;
    const content = nextSheets.map((sheet) => {
      const original = source.sheets.find((entry) => entry.id === sheet.id) ?? source.sheets[0];
      return sheetToTopic(sheet, original, restore);
    });
    source.zip.file("content.json", JSON.stringify(content));
    source.zip.file("metadata.json", JSON.stringify({ creator: { name: "Finder" } }));
    source.zip.file(
      "manifest.json",
      JSON.stringify({ "file-entries": { "content.json": {}, "metadata.json": {} } }),
    );
    const bytes = await source.zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    return bytesToBase64(bytes);
  }, [syncCurrent]);

  const scheduleEmit = useCallback(() => {
    if (emitTimer.current !== null) window.clearTimeout(emitTimer.current);
    emitTimer.current = window.setTimeout(() => {
      emitTimer.current = null;
      void serialize().then((serialized) => {
        if (serialized === null) return;
        lastEmitted.current = serialized;
        onChange(serialized);
      });
    }, 600);
  }, [onChange, serialize]);

  const flush = useCallback(async (): Promise<string | null> => {
    if (emitTimer.current !== null) {
      window.clearTimeout(emitTimer.current);
      emitTimer.current = null;
    }
    const serialized = await serialize();
    if (serialized !== null) {
      lastEmitted.current = serialized;
      onChange(serialized);
    }
    return serialized;
  }, [onChange, serialize]);

  useEffect(() => {
    handle.flush = flush;
    return () => {
      handle.flush = null;
      if (emitTimer.current !== null) window.clearTimeout(emitTimer.current);
    };
  }, [flush, handle]);

  // A MindElixir operation (drag, edit, add, delete) changes the tree; sync it
  // back into `sheets` and schedule a draft emit.
  useEffect(() => {
    const mind = mindRef.current;
    if (mind === null) return;
    const onOperation = () => {
      const next = syncCurrent();
      sheetsRef.current = next;
      scheduleEmit();
    };
    mind.bus.addListener("operation", onOperation);
    return () => {
      mind.bus.removeListener("operation", onOperation);
    };
  }, [currentSheet, syncCurrent, scheduleEmit]);

  if (error !== null) {
    return <PaneCentered tone="error">Could not read this XMind file: {error}</PaneCentered>;
  }
  if (busy || currentSheet === null) {
    return <PaneCentered>Reading the mind map…</PaneCentered>;
  }

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background"
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          onRequestSave();
        }
      }}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/60 px-2 py-1 text-[11px] text-muted-foreground">
        {sheets.length > 1 ? (
          <div className="flex items-center gap-1">
            {sheets.map((sheet, index) => (
              <button
                key={sheet.id}
                type="button"
                onClick={() => setSheetIndex(index)}
                className={[
                  "rounded px-2 py-0.5",
                  index === sheetIndex
                    ? "bg-accent text-accent-foreground"
                    : "hover:bg-accent/50",
                ].join(" ")}
              >
                {sheet.title}
              </button>
            ))}
          </div>
        ) : (
          <span className="px-1 font-medium text-foreground">{currentSheet.title}</span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              const mind = mindRef.current;
              if (mind === null) return;
              mind.scale(Math.max(mind.scaleMin, mind.scaleVal - 0.1));
            }}
            className="rounded border border-border px-2 py-0.5 hover:bg-accent"
            title="Zoom out"
          >
            −
          </button>
          <span className="w-12 text-center font-mono">{Math.round(scale * 100)}%</span>
          <button
            type="button"
            onClick={() => {
              const mind = mindRef.current;
              if (mind === null) return;
              mind.scale(Math.min(mind.scaleMax, mind.scaleVal + 0.1));
            }}
            className="rounded border border-border px-2 py-0.5 hover:bg-accent"
            title="Zoom in"
          >
            +
          </button>
          <button
            type="button"
            onClick={() => mindRef.current?.scaleFit()}
            className="rounded border border-border px-2 py-0.5 hover:bg-accent"
            title="Fit the map"
          >
            Fit
          </button>
        </div>
      </div>
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div ref={hostRef} className="h-full w-full" />
      </div>
    </div>
  );
}
