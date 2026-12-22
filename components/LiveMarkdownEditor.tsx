import { useEffect, useRef, useState } from "react";
import { experimental_useCodeTheme, useRpc } from "@get-bb/plugin-sdk/app";
import "vditor/dist/index.css";
import "./live-markdown.css";
import { LIVE_TOOLBAR_PIN_KEY, readPrefFlag, writePref } from "@/lib/prefs";
import { dirnameOf, normalizeRelative } from "@/lib/relpath";
import type { ScopeRef } from "@/lib/route";
import type { rpcContract } from "../server.js";

type VditorInstance = {
  getValue(): string;
  setValue(value: string, clearStack?: boolean): void;
  insertMD(md: string): void;
  destroy(): void;
  focus(): void;
  disabled(): void;
  vditor?: {
    element?: HTMLElement;
    wysiwyg?: { element?: HTMLElement };
    ir?: { element?: HTMLElement };
    sv?: { element?: HTMLElement };
  };
};

type VditorConstructor = {
  new (element: HTMLElement, options: Record<string, unknown>): VditorInstance;
  /** Renders every `.language-mermaid` block under `element` to SVG. */
  mermaidRender?: (element: HTMLElement | Document, cdn: string, theme: string) => void;
};

export interface LiveMarkdownEditorProps {
  path: string;
  /** The current draft over the file; the editor is keyed by path. */
  text: string;
  /** Whether the underlying BB file is editable. */
  editable: boolean;
  /** Called with serialized Markdown whenever Vditor normalizes an edit. */
  onChange(text: string): void;
  /** Ctrl/Cmd+S inside the live editor routes to the pane's save path. */
  onSave(): void;
  /** Report the caret/selection lines for the pane toolbar + Prompt pill. */
  onSelectionChange?(range: { start: number; end: number } | null): void;
  /** Report whether the caret sits inside a live DOM selection. */
  onSelectionActive?(active: boolean): void;
  /** Workspace scope, used to upload a pasted image beside the file. */
  scope?: ScopeRef | null;
}

/** The `> [!NOTE]` marker a blockquote's first line starts with. */
const CALLOUT_RE = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION|INFO|DANGER|SUCCESS|QUESTION|EXAMPLE|QUOTE)\]/i;

/* ── Workspace-relative image resolution ──────────────────────────────
 * Vditor renders `![alt](path)` as `<img src="path">` where `path` is
 * taken verbatim from markdown. A bare `image.png` next to a doc at
 * `docs/README.md` would resolve as `http://host/image.png` (404). We
 * rewrite such relative sources to workspace-relative paths and hydrate
 * them through the `read` RPC which returns `kind:"image" → dataUrl`.
 */
const EXTERNAL_SRC_RE = /^(?:https?:)?\/\/|^(?:data|blob):/i;

function isExternalSrc(src: string): boolean {
  return EXTERNAL_SRC_RE.test(src.trim());
}

function resolveWorkspaceImagePath(src: string, markdownPath: string): string | null {
  const raw = src.trim();
  if (raw === "" || isExternalSrc(raw) || raw.startsWith("#")) return null;
  // Strip query / hash: `img.png?x=1#frag` -> `img.png`
  const bare = raw.split("?")[0]!.split("#")[0]!.trim();
  if (bare === "") return null;
  let decoded: string;
  try {
    decoded = decodeURI(bare);
  } catch {
    decoded = bare;
  }
  // `/a/b.png` is already workspace-absolute; `a/b.png` is relative to the doc dir.
  if (decoded.startsWith("/")) return normalizeRelative(decoded);
  const base = dirnameOf(markdownPath);
  return base === "" ? normalizeRelative(decoded) : normalizeRelative(`${base}/${decoded}`);
}

/** Cache so the same doc image is not fetched twice. */
const imageDataUrlCache = new Map<string, string>();

/**
 * Mark a quote as a callout by attribute only — never by touching its child
 * nodes, because Vditor serializes the live DOM back to Markdown and a marker
 * added as a child would be read as document text. The label the reader sees
 * is a CSS pseudo-element, so the document keeps exactly the `[!TYPE]` text
 * the author typed.
 */
function decorateCallouts(root: HTMLElement): void {
  for (const quote of Array.from(root.querySelectorAll<HTMLElement>("blockquote"))) {
    const first = quote.querySelector("p");
    const match = CALLOUT_RE.exec(first?.textContent ?? "");
    const label = match === null ? null : match[1].toLowerCase();
    if (label === null) {
      if (quote.hasAttribute("data-callout")) quote.removeAttribute("data-callout");
    } else if (quote.getAttribute("data-callout") !== label) {
      quote.setAttribute("data-callout", label);
    }
  }
}

/**
 * Vditor's IR toolbar from its own editor chrome, minus the entries whose
 * panels are not on this plugin's closed vendor map:
 * - `code-theme` lists every highlight.js palette but only github/github-dark
 *   are vendored; `content-theme` lists themes that are not on the map either.
 * - `export` and `devtools` fetch pages / echarts from `{cdn}/dist/...` that
 *   are not vendored, and the pane already exposes its own HTML/DOCX export.
 * - `info`/`help` load assets and links from public CDNs.
 * `edit-mode`/`both` are left out because the live surface stays in IR mode;
 * the pane's own source toggle is the CodeMirror editor.
 */
const TOOLBAR: ReadonlyArray<string | { name: string; toolbar: string[] }> = [
  "emoji",
  "headings",
  "bold",
  "italic",
  "strike",
  "link",
  "|",
  "list",
  "ordered-list",
  "check",
  "outdent",
  "indent",
  "|",
  "quote",
  "line",
  "code",
  "inline-code",
  "|",
  "upload",
  "record",
  "table",
  "|",
  "undo",
  "redo",
  "|",
  "fullscreen",
  { name: "more", toolbar: ["preview", "outline"] },
];

/** The eight common emoji Vditor's toolbar panel opens with. */
const HINT_EMOJI: Readonly<Record<string, string>> = {
  "+1": "👍",
  "-1": "👎",
  confused: "😕",
  eyes: "👀️",
  heart: "❤️",
  rocket: "🚀️",
  smile: "😄",
  tada: "🎉️",
};

function hydrateMermaid(root: HTMLElement, assetBase: string, isDark: boolean): void {
  // Vditor renders `\`\`\`mermaid` blocks as `.language-mermaid` inside
  // `.vditor-ir__preview`. The same `.language-mermaid` also exists as the
  // editable source (`<pre><code>` inside the node). Rendering the source
  // itself produces the duplicated diagram seen when the block is expanded
  // (screenshot: ```mermaid + two stacked SVGs). Only the preview copy
  // should be rendered — pass the preview container, not the whole IR root.
  const previews = root.querySelectorAll<HTMLElement>(".vditor-ir__preview");
  if (previews.length === 0) return;
  const pending = Array.from(previews).filter(
    (preview) => preview.querySelector(".language-mermaid:not([data-processed='true'])") !== null,
  );
  if (pending.length === 0) return;
  void loadVditor().then((Vditor) => {
    for (const preview of pending) {
      // Re-check after the async import — another mutation may have rendered it.
      if (preview.querySelector(".language-mermaid:not([data-processed='true'])") === null) continue;
      if (!preview.isConnected) continue;
      Vditor.mermaidRender?.(preview, assetBase, isDark ? "dark" : "classic");
    }
  });
}

/**
 * IR toggle: diagram when idle, code when editing.
 * Vditor marks the active code block with `.vditor-ir__node--expand`.
 * Its diagram lives in the immediate sibling `.vditor-ir__preview`.
 * Without hiding it, expanded state shows BOTH source (```mermaid) + SVG
 * stacked vertically — the duplication in the 1.4 screenshot.
 * CSS handles most cases (`live-markdown.css`), but Lute can recreate nodes
 * on `input` before CSS applies, so mirror it in JS for instant toggle.
 */
function syncMermaidVisibility(root: HTMLElement): void {
  for (const node of Array.from(root.querySelectorAll<HTMLElement>(".vditor-ir__node[data-type='code-block']"))) {
    const isExpanded = node.classList.contains("vditor-ir__node--expand");
    // Preview is the next sibling element after the code-block node.
    let sibling: HTMLElement | null = node.nextElementSibling as HTMLElement | null;
    // Skip <wbr> text wrappers Vditor inserts.
    while (sibling !== null && sibling.tagName === "WBR") {
      sibling = sibling.nextElementSibling as HTMLElement | null;
    }
    if (sibling !== null && sibling.classList.contains("vditor-ir__preview")) {
      sibling.style.display = isExpanded ? "none" : "";
    }
  }
}

async function hydrateWorkspaceImages(
  root: HTMLElement,
  scope: ScopeRef | null,
  markdownPath: string,
  rpc: ReturnType<typeof useRpc<typeof rpcContract>>,
): Promise<void> {
  if (scope === null) return;
  if (root.querySelector("img") === null) return;
  const imgs = Array.from(root.querySelectorAll<HTMLImageElement>("img:not(.emoji)"));
  if (imgs.length === 0) return;
  // Resolve workspace path for each image; skip externals, data: / blob:,
  // and anything already hydrated (data-finder-img="true" or dataUrl).
  const targets: Array<{ img: HTMLImageElement; workspacePath: string }> = [];
  for (const img of imgs) {
    if (img.dataset.finderImg === "true") continue;
    const src = img.getAttribute("src") ?? img.getAttribute("data-src") ?? "";
    if (src === "" || isExternalSrc(src) || src.startsWith("data:") || src.startsWith("blob:")) continue;
    const wp = resolveWorkspaceImagePath(src, markdownPath);
    if (wp === null) continue;
    targets.push({ img, workspacePath: wp });
  }
  if (targets.length === 0) return;
  for (const { img, workspacePath } of targets) {
    // Skip if another pass already started fetching this src.
    if (img.dataset.finderImg === "true") continue;
    const cached = imageDataUrlCache.get(workspacePath);
    if (cached !== undefined) {
      img.dataset.finderImg = "true";
      img.dataset.finderSrc = img.getAttribute("src") ?? "";
      img.src = cached;
      img.removeAttribute("data-src");
      continue;
    }
    try {
      img.dataset.finderImg = "pending";
      const result = await rpc.call("read", { scope, path: workspacePath });
      if (result.kind !== "image" || typeof result.dataUrl !== "string") {
        img.dataset.finderImg = "missing";
        img.alt = img.alt || workspacePath;
        continue;
      }
      imageDataUrlCache.set(workspacePath, result.dataUrl);
      // Only apply if the element is still at the same workspace path (user
      // may have edited the markdown and the node was re-rendered).
      const current = img.getAttribute("src") ?? img.getAttribute("data-src") ?? "";
      if (resolveWorkspaceImagePath(current, markdownPath) !== workspacePath) {
        continue;
      }
      img.dataset.finderImg = "true";
      img.dataset.finderSrc = current;
      img.removeAttribute("data-src");
      img.src = result.dataUrl;
    } catch {
      img.dataset.finderImg = "missing";
      img.alt = img.alt || workspacePath;
    }
  }
}

let vditorModulePromise: Promise<VditorConstructor> | null = null;

function loadVditor(): Promise<VditorConstructor> {
  vditorModulePromise ??= import("vditor").then((module) => {
    const candidate = (module as { default?: unknown }).default ?? module;
    if (typeof candidate !== "function") {
      throw new Error("Vditor did not provide an editor constructor");
    }
    return candidate as VditorConstructor;
  });
  return vditorModulePromise;
}

function pluginAssetUrl(relativePath: string): string {
  // BB mounts server HTTP routes below the current origin, in this plugin's
  // namespace. The browser's current location is the reliable base in both
  // the web app and the desktop shell.
  return `${window.location.origin.replace(/\/$/, "")}/api/v1/plugins/finder/http${relativePath}`;
}

/** Read a `File` as base64, the encoding the upload RPC carries. */
async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunk = 0x4000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

const MIME_EXTENSION: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "image/avif": "avif",
};

/** A collision-resistant name for a pasted or dropped attachment. */
function attachmentName(file: File): string {
  const stamp = Date.now().toString(36);
  const raw = file.name || "image";
  const dot = raw.lastIndexOf(".");
  const extension = dot > 0 ? raw.slice(dot + 1).toLowerCase() : (MIME_EXTENSION[file.type] ?? "");
  const stem = (dot > 0 ? raw.slice(0, dot) : raw).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 48) || "image";
  return `${stem}-${stamp}${extension === "" ? "" : `.${extension.replace(/[^a-z0-9]/g, "")}`}`;
}

/**
 * A rendered Markdown document that can be edited where it is clicked.
 *
 * Vditor's "ir" (instant rendering) mode keeps the normal preview typography
 * while the block under the caret expands to its Markdown markers. It owns
 * its DOM while mounted, so the pane hands it the draft once per file and
 * receives serialized Markdown from its `input` callback; external changes
 * to the same value are ignored to avoid resetting caret/undo state.
 */
export default function LiveMarkdownEditor({
  path,
  text,
  editable,
  onChange,
  onSave,
  onSelectionChange,
  onSelectionActive,
  scope = null,
}: LiveMarkdownEditorProps) {
  const rpc = useRpc<typeof rpcContract>();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<VditorInstance | null>(null);
  const changeRef = useRef(onChange);
  const saveRef = useRef(onSave);
  const selectionChangeRef = useRef(onSelectionChange);
  const selectionActiveRef = useRef(onSelectionActive);
  const rpcRef = useRef(rpc);
  const scopeRef = useRef(scope);
  const lastEmittedRef = useRef<string | null>(null);
  const applyingExternalRef = useRef<string | null>(null);
  const { theme, mode } = experimental_useCodeTheme();
  const isDark = mode === "dark" || theme?.type === "dark";
  const assetBase = pluginAssetUrl("/vditor");
  const [toolbarPinned, setToolbarPinned] = useState(() => readPrefFlag(LIVE_TOOLBAR_PIN_KEY, false));
  const [selecting, setSelecting] = useState(false);

  useEffect(() => {
    writePref(LIVE_TOOLBAR_PIN_KEY, String(toolbarPinned));
  }, [toolbarPinned]);

  changeRef.current = onChange;
  saveRef.current = onSave;
  selectionChangeRef.current = onSelectionChange;
  selectionActiveRef.current = onSelectionActive;
  rpcRef.current = rpc;
  scopeRef.current = scope;

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    let cancelled = false;
    let editor: VditorInstance | null = null;
    let observer: MutationObserver | null = null;

    host.replaceChildren();
    void loadVditor()
      .then((Vditor) => {
        if (cancelled || hostRef.current !== host) return;
        editor = new Vditor(host, {
          mode: "ir",
          value: text,
          theme: isDark ? "dark" : "classic",
          icon: "ant",
          lang: "en_US",
          cdn: assetBase,
          _lutePath: `${assetBase}/lute/lute.min.js`,
          height: "100%",
          minHeight: "100%",
          width: "100%",
          cache: { enable: false },
          toolbar: TOOLBAR,
          toolbarConfig: { hide: false, pin: false },
          counter: { enable: false },
          outline: { enable: false },
          preview: {
            mode: "editor",
            delay: 0,
            maxWidth: 100000,
            actions: [],
            hljs: {
              enable: true,
              style: isDark ? "github-dark" : "github",
              lineNumber: false,
            },
            math: { engine: "KaTeX", inlineDigit: false },
            markdown: {
              autoSpace: false,
              codeBlockPreview: true,
              footnotes: true,
              gfmAutoLink: true,
              linkBase: "",
              linkPrefix: "",
              listStyle: false,
              mark: false,
              mathBlockPreview: true,
              paragraphBeginningSpace: false,
              sanitize: true,
              toc: false,
            },
            theme: {
              current: isDark ? "dark" : "light",
              path: `${assetBase}/content-theme`,
            },
          },
          hint: {
            delay: 200,
            emoji: HINT_EMOJI,
            emojiPath: `${assetBase}/images/emoji`,
            extend: [],
            parse: true,
          },
          comment: { enable: false },
          upload: {
            // Record produces a .wav; it lands through the same upload RPC.
            accept: "image/*,audio/*",
            max: 10 * 1024 * 1024,
            multiple: true,
            handler: async (files: File[]): Promise<string | null> => {
              const currentScope = scopeRef.current;
              if (currentScope === null) {
                return "Open this file from a workspace to attach images.";
              }
              if (!editable) return "This file is read-only.";
              const directory = dirnameOf(path);
              const uploaded: { alt: string; link: string; image: boolean }[] = [];
              try {
                for (const file of files) {
                  const name = attachmentName(file);
                  const contentBase64 = await fileToBase64(file);
                  const result = await rpcRef.current.call("upload", {
                    scope: currentScope,
                    directory,
                    files: [{ name, contentBase64 }],
                  });
                  const written = result.written[0];
                  if (written === undefined) continue;
                  // The upload lands beside the document, so the link is the
                  // file name relative to the document itself.
                  const base = written.slice(written.lastIndexOf("/") + 1);
                  uploaded.push({
                    alt: (file.name || base).replace(/[[\]]/g, ""),
                    link: encodeURI(base),
                    image: file.type.startsWith("image/"),
                  });
                }
              } catch (cause) {
                return cause instanceof Error ? cause.message : String(cause);
              }
              if (uploaded.length === 0) return "The attachment could not be saved.";
              const markdown = uploaded
                .map(({ alt, link, image }) => (image ? `![${alt}](${link})` : `[${alt}](${link})`))
                .join("\n");
              editorRef.current?.insertMD(`${markdown}\n`);
              return null;
            },
          },
          link: { isOpen: false },
          image: { isPreview: false },
          tab: "  ",
          input: (value: string) => {
            if (!editable) return;
            if (applyingExternalRef.current !== null) return;
            lastEmittedRef.current = value;
            changeRef.current(value);
          },
          keydown: (event: KeyboardEvent) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
              event.preventDefault();
              saveRef.current();
            }
          },
          after: () => {
            if (!editable) editor?.disabled();
            const root = editor?.vditor?.ir?.element;
            if (root === undefined) return;
            decorateCallouts(root);
            // Hydrate any `![alt](relative/path.png)` images that Vditor just
            // rendered as `<img src="relative/path.png">` (which would 404).
            void hydrateWorkspaceImages(root, scopeRef.current, path, rpcRef.current);
            // Render Mermaid diagrams. Vditor loads its mermaid script lazily;
            // the first pass may race the loader, so retry once after it arrives.
            hydrateMermaid(root, assetBase, isDark);
            syncMermaidVisibility(root);
            window.setTimeout(() => {
              if (cancelled) return;
              hydrateMermaid(root, assetBase, isDark);
              syncMermaidVisibility(root);
            }, 1200);
          },
        });
        editorRef.current = editor;
        if (!editable) editor.disabled();
        // Vditor re-renders a block in place on every keystroke, which drops
        // the callout attribute and any hydrated `<img>` src we replaced;
        // re-apply both whenever the document changes. Coalesced to one pass
        // per frame so a long document never pays per character.
        let pending = 0;
        const observe = new MutationObserver(() => {
          if (pending !== 0) return;
          pending = window.requestAnimationFrame(() => {
            pending = 0;
            const root =
              editorRef.current?.vditor?.ir?.element ?? host.querySelector<HTMLElement>(".vditor-ir");
            if (root !== null && root !== undefined) {
              decorateCallouts(root);
              void hydrateWorkspaceImages(root, scopeRef.current, path, rpcRef.current);
              hydrateMermaid(root, assetBase, isDark);
              syncMermaidVisibility(root);
            }
          });
        });
        observer = observe;
        observe.observe(host, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["src", "data-src", "class", "data-type"] });
      })
      .catch(() => {
        if (!cancelled && hostRef.current === host) {
          host.textContent = text;
        }
      });

    return () => {
      cancelled = true;
      observer?.disconnect();
      if (editorRef.current === editor) editorRef.current = null;
      try {
        editor?.destroy();
      } catch {
        // Vditor owns a large DOM graph; disposal is best-effort on unmount.
      }
      host.replaceChildren();
    };
    // One editor per file/path/theme. Later text changes enter through the
    // effect below so caret and undo history are not recreated on each emit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, editable, isDark, assetBase]);

  // A reload, save round-trip, or draft restored from storage arrives as a new
  // `text` value. Vditor's own emitted value is already the draft, so only a
  // genuinely different value is pushed back into the live DOM.
  useEffect(() => {
    const editor = editorRef.current;
    if (editor === null) return;
    if (text === lastEmittedRef.current) return;
    if (text === applyingExternalRef.current) return;
    applyingExternalRef.current = text;
    try {
      editor.setValue(text, false);
    } finally {
      applyingExternalRef.current = null;
    }
    lastEmittedRef.current = text;
  }, [text]);

  // Vditor owns selection rendering; mirror its caret back to FilePane so the
  // existing "attach lines to prompt" and preview-selection affordances keep
  // working in live mode. Line mapping is intentionally approximate: the
  // rendered block containing the caret is located in the serialized text.
  // Also track whether there is an active selection so the auto-hide toolbar
  // can reveal itself when the user selects text.
  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    const sync = () => {
      const domSelection = window.getSelection();
      if (domSelection === null || !host.contains(domSelection.anchorNode)) {
        selectionChangeRef.current?.(null);
        selectionActiveRef.current?.(false);
        setSelecting(false);
        return;
      }
      const active = !domSelection.isCollapsed;
      selectionActiveRef.current?.(active);
      setSelecting(active);
      const anchorText = domSelection.anchorNode?.textContent ?? "";
      const focusText = domSelection.focusNode?.textContent ?? "";
      const selectedText = domSelection.toString();
      const needle = (selectedText || anchorText.slice(0, 24) || focusText.slice(0, 24)).trim();
      if (needle === "") { selectionChangeRef.current?.(null); return; }
      const current = editorRef.current?.getValue() ?? text;
      const index = current.indexOf(needle.split(/\s+/).filter(Boolean)[0] ?? needle);
      if (index < 0) { selectionChangeRef.current?.(null); return; }
      const before = current.slice(0, index);
      const line = before.split("\n").length;
      const endIndex = Math.max(index, current.indexOf(needle, index) + needle.length);
      const endLine = current.slice(0, Math.max(index, endIndex)).split("\n").length;
      selectionChangeRef.current?.({ start: line, end: Math.max(line, endLine) });
    };
    document.addEventListener("selectionchange", sync);
    host.addEventListener("keyup", sync);
    host.addEventListener("mouseup", sync);
    return () => {
      document.removeEventListener("selectionchange", sync);
      host.removeEventListener("keyup", sync);
      host.removeEventListener("mouseup", sync);
    };
  }, [text]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      event.stopPropagation();
      onSave();
    }
  };

  // Vditor's content theme (light.css / dark.css) already sets the
  // correct text color for its background (#24292e on white vs #d1d5da
  // on #2f363d). Keep the container in sync with Vditor's own theme.
  return (
    <div
      ref={hostRef}
      data-finder-live-markdown={path}
      data-vditor-theme={isDark ? "dark" : "light"}
      data-toolbar-pinned={toolbarPinned ? "true" : "false"}
      className={`finder-live-markdown h-full w-full overflow-auto${selecting ? " is-selecting" : ""}`}
      style={{
        backgroundColor: isDark ? "#2f363d" : "#ffffff",
        color: isDark ? "#d1d5da" : "#24292e",
      }}
      onKeyDownCapture={handleKeyDown}
    >
      <button
        type="button"
        className="finder-toolbar-pin"
        data-pinned={toolbarPinned ? "true" : "false"}
        title={toolbarPinned ? "Auto-hide toolbar (currently always visible)" : "Keep toolbar always visible"}
        aria-label={toolbarPinned ? "Auto-hide toolbar" : "Keep toolbar always visible"}
        aria-pressed={toolbarPinned}
        onClick={() => setToolbarPinned((current) => !current)}
        onMouseDown={(event) => event.preventDefault()}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden
          style={{ transform: toolbarPinned ? "rotate(45deg)" : "none", transition: "transform 120ms ease" }}
        >
          <path
            d="M8 2.5a.75.75 0 0 1 .75.75v2.19l2.22-2.22a.75.75 0 1 1 1.06 1.06L9.81 6.5h2.19a.75.75 0 0 1 0 1.5H9.81l2.22 2.22a.75.75 0 1 1-1.06 1.06L8.75 9.06V13.5a.75.75 0 0 1-1.5 0V9.06L4.97 11.28a.75.75 0 0 1-1.06-1.06L6.19 8H3.75a.75.75 0 0 1 0-1.5h2.44L3.97 4.28a.75.75 0 0 1 1.06-1.06L7.25 5.44V3.25A.75.75 0 0 1 8 2.5Z"
            fill="currentColor"
          />
        </svg>
      </button>
    </div>
  );
}
