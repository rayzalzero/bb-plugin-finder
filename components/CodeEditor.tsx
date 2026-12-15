import { useEffect, useRef, useState } from "react";
import { Compartment, EditorState, StateEffect, Transaction, type Extension } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import { bracketMatching, indentOnInput } from "@codemirror/language";
import {
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
} from "@codemirror/search";
import {
  createSearchPanel,
  createSearchPanelTarget,
  SearchPanelPortal,
} from "./SearchPanel.js";
import { markdownRich, markdownHeadingGutter } from "@/lib/markdown-rich";
import {
  markdownFormatState,
  markdownKeymap,
  runMarkdownCommand,
  type MarkdownCommand,
  type MarkdownFormatState,
} from "@/lib/markdown-format";
import type { LineRange } from "@/lib/mention";

export interface CodeEditorHandle {
  /** Open CodeMirror's own find-in-file panel (Mod-F also works). */
  openFind(): void;
  /** Put the caret on a 1-based line and scroll it into view. */
  goToLine(line: number): void;
  /** Copy the editor's selection; no-op before the editor has mounted. */
  copy(): void;
  /** Cut the editor's selection; no-op before the editor has mounted. */
  cut(): void;
  /** Paste the clipboard at the caret; no-op before the editor has mounted. */
  paste(): void;
  /** Run a markdown formatting command against the current selection. */
  format(command: MarkdownCommand): void;
}

export interface CodeEditorProps {
  /** Identity of the open document. A change replaces the document and clears undo. */
  documentKey: string;
  value: string;
  language: Extension | null;
  readOnly: boolean;
  lineWrap: boolean;
  /**
   * Markdown only: draw the formatting instead of the markup. The extension is
   * additive, so undo, find, folding, and the outline keep working either way.
   */
  richMarkdown: boolean;
  /** Markdown document: the formatting keymap and the toolbar state apply. */
  markdownEditing: boolean;
  theme: Extension;
  onChange: (value: string) => void;
  onSave: () => void;
  /** Mod-Alt-g, routed to the plugin's own line field instead of the built-in dialog. */
  onGoToLine(): void;
  /**
   * The lines the main selection covers, or null when it is an empty caret.
   * Reports on mount and on every selection change, so a toolbar action can be
   * enabled exactly while there is something to attach.
   */
  onSelectionChange(range: LineRange | null): void;
  /** Mod-Alt-a: attach the current selection to the prompt. */
  onAttachSelection(): void;
  /** The formatting the selection is inside, for the toolbar. */
  onFormatStateChange?(state: MarkdownFormatState): void;
  className?: string;
  handle: CodeEditorHandle;
}

/**
 * The main selection as whole lines. `to` is exclusive, so a selection that ends
 * at the start of a line — Shift+Down from a whole line — must not claim that
 * line: the character before `to` is the newline of the line above.
 */
function selectedLines(state: EditorState): LineRange | null {
  const range = state.selection.main;
  if (range.empty) return null;
  const start = state.doc.lineAt(range.from).number;
  const end = state.doc.lineAt(range.to - 1).number;
  return start <= end ? { start, end } : { start: end, end: start };
}

/**
 * The editor surface. CodeMirror owns its own DOM and document, so the view is
 * created once and every later prop arrives as a transaction or a whole-state
 * swap — rebuilding the view would drop scroll position, selection, undo
 * history, and the find panel's state.
 */
export function CodeEditor({
  documentKey,
  value,
  language,
  readOnly,
  lineWrap,
  richMarkdown,
  markdownEditing,
  theme,
  onChange,
  onSave,
  onGoToLine,
  onSelectionChange,
  onAttachSelection,
  onFormatStateChange,
  className,
  handle,
}: CodeEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  // The search panel portal is a child component, so its effects run BEFORE
  // this component's mount effect. It therefore cannot read the view through a
  // ref; the view is published as state once it exists.
  const [readyView, setReadyView] = useState<EditorView | null>(null);

  // The search panel renders bb-styled controls instead of CodeMirror's own.
  // The target element and the compartment that carries the panel's update
  // listener have to exist before the view is built, because both go into its
  // initial configuration.
  const panelTarget = useRef(
    createSearchPanelTarget(new Compartment()),
  ).current;

  // Callbacks and the prop-driven extension set change every render; the view
  // has to read the newest without being rebuilt, so both live in refs.
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const saveRef = useRef(onSave);
  saveRef.current = onSave;
  const goToLineRef = useRef(onGoToLine);
  goToLineRef.current = onGoToLine;
  const selectionRef = useRef(onSelectionChange);
  selectionRef.current = onSelectionChange;
  const attachRef = useRef(onAttachSelection);
  attachRef.current = onAttachSelection;
  const formatStateRef = useRef(onFormatStateChange);
  formatStateRef.current = onFormatStateChange;

  const propExtensions = useRef<readonly Extension[]>([]);
  propExtensions.current = [
    ...(language === null ? [] : [language]),
    ...(lineWrap ? [EditorView.lineWrapping] : []),
    // A rich markdown document replaces the line-number gutter with a heading
    // label gutter: prose has no line numbers to read, and the WYSIWYG
    // editors (Vditor, VSCodium's) label blocks instead. Plain source keeps
    // the line numbers.
    markdownEditing && richMarkdown ? markdownHeadingGutter() : lineNumbers(),
    // The document theme comes first: the rich-markdown theme rebuilds the
    // chrome (heading gutter, roomier prose, no active-line band) and must win
    // over the code theme's editor chrome.
    theme,
    ...(richMarkdown ? [markdownRich()] : []),
    ...(markdownEditing ? [keymap.of(markdownKeymap)] : []),
    ...(readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
  ];

  const staticExtensions = useRef<readonly Extension[]>([]);
  if (staticExtensions.current.length === 0) {
    staticExtensions.current = [
      highlightActiveLineGutter(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      drawSelection(),
      rectangularSelection(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      bracketMatching(),
      indentOnInput(),
      search({ top: true, createPanel: createSearchPanel(panelTarget) }),
      panelTarget.updates.of([]),
      keymap.of([
        {
          key: "Mod-s",
          preventDefault: true,
          run: () => {
            saveRef.current();
            return true;
          },
        },
        indentWithTab,
        // Ahead of `searchKeymap` so Mod-Alt-g opens the plugin's line field
        // rather than CodeMirror's own dialog, which cannot be styled and would
        // otherwise appear beside the field as a second prompt.
        {
          key: "Mod-Alt-g",
          preventDefault: true,
          run: () => {
            goToLineRef.current();
            return true;
          },
        },
        {
          key: "Mod-Alt-a",
          preventDefault: true,
          run: () => {
            attachRef.current();
            return true;
          },
        },
        ...searchKeymap,
        ...historyKeymap,
        ...defaultKeymap,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) changeRef.current(update.state.doc.toString());
        if (update.selectionSet || update.docChanged) {
          selectionRef.current(selectedLines(update.state));
          formatStateRef.current?.(markdownFormatState(update.state));
        }
      }),
    ];
  }

  const appliedDocument = useRef<string | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;

    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: value,
        extensions: [...staticExtensions.current, ...propExtensions.current],
      }),
    });
    viewRef.current = view;
    setReadyView(view);
    appliedDocument.current = documentKey;
    selectionRef.current(selectedLines(view.state));
    formatStateRef.current?.(markdownFormatState(view.state));

    handle.openFind = () => {
      view.focus();
      openSearchPanel(view);
    };
    handle.goToLine = (line) => {
      const total = view.state.doc.lines;
      const position = view.state.doc.line(Math.min(Math.max(Math.trunc(line), 1), total)).from;
      view.dispatch({
        selection: { anchor: position },
        effects: EditorView.scrollIntoView(position, { y: "center" }),
      });
      view.focus();
    };
    handle.copy = () => {
      const { from, to } = view.state.selection.main;
      if (from !== to) void navigator.clipboard.writeText(view.state.sliceDoc(from, to));
    };
    handle.cut = () => {
      const { from, to } = view.state.selection.main;
      if (from !== to) {
        void navigator.clipboard.writeText(view.state.sliceDoc(from, to));
        view.dispatch({ changes: { from, to, insert: "" } });
      }
    };
    handle.format = (command) => {
      runMarkdownCommand(view, command);
    };
    handle.paste = () => {
      view.focus();
      // readText is the working API in Chromium; a denied read falls back to a
      // DOM paste, which CodeMirror's own input handler normalises.
      void navigator.clipboard
        .readText()
        .then((clip) => {
          if (clip !== "") view.dispatch(view.state.replaceSelection(clip));
        })
        .catch(() => {
          document.execCommand("paste");
        });
    };

    return () => {
      viewRef.current = null;
      view.destroy();
    };
    // Mount-only: later props are applied by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A different file: replace the document. Rebuilding the state is what clears
  // the undo history, which would otherwise let Mod-Z walk into the previous
  // file's text.
  useEffect(() => {
    const view = viewRef.current;
    if (view === null || appliedDocument.current === documentKey) return;
    appliedDocument.current = documentKey;
    view.setState(
      EditorState.create({
        doc: value,
        extensions: [...staticExtensions.current, ...propExtensions.current],
      }),
    );
    // A replaced state has a fresh caret; without this the toolbar could still
    // offer the previous file's selected lines.
    selectionRef.current(selectedLines(view.state));
    formatStateRef.current?.(markdownFormatState(view.state));
  }, [documentKey, value]);

  // Same file, new content (reload, save round-trip): apply as one edit so the
  // caret and scroll position survive.
  useEffect(() => {
    const view = viewRef.current;
    if (view === null || appliedDocument.current !== documentKey) return;
    if (view.state.doc.toString() === value) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: value },
      // Not an edit the user made: without this the reload lands in the undo
      // history, so Ctrl-Z resurrects the pre-reload text, the tab flips dirty,
      // and auto-save writes the stale text back over the freshly read file.
      annotations: Transaction.addToHistory.of(false),
    });
  }, [documentKey, value]);

  // `StateEffect.reconfigure` replaces the ENTIRE root extension set, so the
  // static half has to be re-supplied here — reconfiguring with only the
  // prop-driven half would drop line numbers, history, and the keymaps.
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    view.dispatch({
      effects: StateEffect.reconfigure.of([
        ...staticExtensions.current,
        ...propExtensions.current,
      ]),
    });
  }, [language, readOnly, lineWrap, markdownEditing, richMarkdown, theme]);

  return (
    <>
      <div ref={hostRef} className={className} />
      <SearchPanelPortal target={panelTarget} view={readyView} />
    </>
  );
}
