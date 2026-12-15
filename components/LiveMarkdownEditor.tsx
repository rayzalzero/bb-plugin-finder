import { useEffect, useRef } from "react";
import { experimental_useCodeTheme } from "@get-bb/plugin-sdk/app";
import "vditor/dist/index.css";

type VditorInstance = {
  getValue(): string;
  setValue(value: string, clearStack?: boolean): void;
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

type VditorConstructor = new (
  element: HTMLElement,
  options: Record<string, unknown>,
) => VditorInstance;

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
}: LiveMarkdownEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<VditorInstance | null>(null);
  const changeRef = useRef(onChange);
  const saveRef = useRef(onSave);
  const selectionChangeRef = useRef(onSelectionChange);
  const selectionActiveRef = useRef(onSelectionActive);
  const lastEmittedRef = useRef<string | null>(null);
  const applyingExternalRef = useRef<string | null>(null);
  const { theme, mode } = experimental_useCodeTheme();
  const isDark = mode === "dark" || theme?.type === "dark";
  const assetBase = pluginAssetUrl("/vditor");

  changeRef.current = onChange;
  saveRef.current = onSave;
  selectionChangeRef.current = onSelectionChange;
  selectionActiveRef.current = onSelectionActive;

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    let cancelled = false;
    let editor: VditorInstance | null = null;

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
          toolbar: [],
          toolbarConfig: { hide: true, pin: false },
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
          hint: { enable: false },
          comment: { enable: false },
          upload: {},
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
          },
        });
        editorRef.current = editor;
        if (!editable) editor.disabled();
      })
      .catch(() => {
        if (!cancelled && hostRef.current === host) {
          host.textContent = text;
        }
      });

    return () => {
      cancelled = true;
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
  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    const sync = () => {
      const domSelection = window.getSelection();
      if (domSelection === null || !host.contains(domSelection.anchorNode)) {
        selectionChangeRef.current?.(null);
        selectionActiveRef.current?.(false);
        return;
      }
      const active = !domSelection.isCollapsed;
      selectionActiveRef.current?.(active);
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

  return (
    <div
      ref={hostRef}
      data-finder-live-markdown={path}
      className="finder-live-markdown h-full w-full overflow-auto bg-background"
      style={{
        backgroundColor: theme?.bg,
        color: theme?.fg,
      }}
      onKeyDownCapture={handleKeyDown}
    />
  );
}
