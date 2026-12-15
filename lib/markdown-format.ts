import { syntaxTree } from "@codemirror/language";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { EditorView, KeyBinding } from "@codemirror/view";

/**
 * Markdown formatting as a command, not as a rich-text model.
 *
 * Every button in the toolbar edits the Markdown text: `**` around a selection,
 * `## ` at the start of a line, `> ` on a block. That is what keeps the file a
 * file — no serializer round-trip, no reflow of paragraphs nobody touched, and
 * the text that reaches `onChangeDraft`/save is still exactly Markdown.
 *
 * Commands are pure: `markdownEdit` turns a state and a command into a
 * transaction spec (null when there is nothing to do), and `runMarkdownCommand`
 * is the thin CodeMirror wrapper that dispatches it. Keeping the two apart is
 * what lets the toolbar, the keymap, and a test share one implementation.
 */

export type MarkdownCommand =
  | { kind: "inline"; marker: "**" | "*" | "~~" | "`" }
  | { kind: "heading"; level: 0 | 1 | 2 | 3 | 4 | 5 | 6 }
  | { kind: "prefix"; prefix: "bullet" | "ordered" | "quote" | "task" }
  | { kind: "fence" }
  | { kind: "link" }
  | { kind: "rule" };

/** What the toolbar should show as pressed/selected for the current selection. */
export interface MarkdownFormatState {
  /** 0 for a plain paragraph. */
  heading: number;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  quote: boolean;
  bullet: boolean;
  ordered: boolean;
  task: boolean;
}

const LINK_URL = "url";
const LINK_TEXT = "text";

interface SourceLine {
  from: number;
  to: number;
  text: string;
}

const HEADING_PREFIX = /^(#{1,6})\s+/;

/** Whole lines covered by the main selection; a selection ending at a line start does not claim that line. */
function selectedLines(state: EditorState): SourceLine[] {
  const { from, to } = state.selection.main;
  const first = state.doc.lineAt(from);
  const last = state.doc.lineAt(to > from ? to - 1 : to);
  const lines: SourceLine[] = [];
  for (let number = first.number; number <= last.number; number += 1) {
    const line = state.doc.line(number);
    lines.push({ from: line.from, to: line.to, text: line.text });
  }
  return lines;
}

const PREFIX_PATTERN: Readonly<Record<"bullet" | "ordered" | "quote" | "task", RegExp>> = {
  // A task line is a bullet too; the negative lookahead keeps the two buttons
  // from both claiming it.
  bullet: /^(\s*)[-*+]\s+(?!\[[ xX]\])/,
  ordered: /^(\s*)\d+[.)]\s+/,
  quote: /^(\s*)>\s?/,
  task: /^(\s*)[-*+]\s+\[[ xX]\]\s*/,
};

function prefixOf(kind: "bullet" | "ordered" | "quote" | "task"): string {
  if (kind === "ordered") return "1. ";
  if (kind === "quote") return "> ";
  if (kind === "task") return "- [ ] ";
  return "- ";
}

function inlineEdit(state: EditorState, marker: string): TransactionSpec {
  const { from, to } = state.selection.main;
  const before = state.sliceDoc(Math.max(0, from - marker.length), from);
  const after = state.sliceDoc(to, Math.min(state.doc.length, to + marker.length));
  const selected = state.sliceDoc(from, to);

  // Already wrapped outside the selection (`**|bold|**` with the text selected).
  if (before === marker && after === marker) {
    return {
      changes: [
        { from: from - marker.length, to: from, insert: "" },
        { from: to, to: to + marker.length, insert: "" },
      ],
      selection: { anchor: from - marker.length, head: to - marker.length },
    };
  }

  // The markers came along with the selection (`**bold**` selected whole).
  if (
    selected.length >= marker.length * 2 &&
    selected.startsWith(marker) &&
    selected.endsWith(marker)
  ) {
    return {
      changes: { from, to, insert: selected.slice(marker.length, -marker.length) },
      selection: { anchor: from, head: to - marker.length * 2 },
    };
  }

  // An empty caret becomes the middle of a fresh pair.
  if (from === to) {
    return {
      changes: { from, insert: marker + marker },
      selection: { anchor: from + marker.length },
    };
  }

  return {
    changes: { from, to, insert: marker + selected + marker },
    selection: { anchor: from + marker.length, head: to + marker.length },
  };
}

function headingEdit(state: EditorState, level: number): TransactionSpec {
  const changes = selectedLines(state).map((line) => {
    const match = HEADING_PREFIX.exec(line.text);
    const contentFrom = line.from + (match === null ? 0 : match[0].length);
    return { from: line.from, to: contentFrom, insert: level === 0 ? "" : `${"#".repeat(level)} ` };
  });
  // The caret cannot be placed after a change that happened before it by hand;
  // CodeMirror maps a selection the transaction does not name, which is what a
  // heading toggle wants.
  return { changes };
}

function prefixEdit(
  state: EditorState,
  kind: "bullet" | "ordered" | "quote" | "task",
): TransactionSpec | null {
  const lines = selectedLines(state).filter((line) => line.text.trim() !== "");
  if (lines.length === 0) return null;

  const pattern = PREFIX_PATTERN[kind];
  const alreadyPrefixed = lines.every((line) => pattern.test(line.text));
  const changes = [];
  let ordinal = 0;
  for (const line of lines) {
    if (alreadyPrefixed) {
      const match = pattern.exec(line.text);
      if (match !== null) changes.push({ from: line.from, to: line.from + match[0].length, insert: "" });
      continue;
    }
    ordinal += 1;
    const prefix = kind === "ordered" ? `${ordinal}. ` : prefixOf(kind);
    changes.push({ from: line.from, insert: prefix });
  }
  return changes.length === 0 ? null : { changes };
}

function fenceEdit(state: EditorState): TransactionSpec {
  const lines = selectedLines(state);
  const first = lines[0];
  const last = lines[lines.length - 1];
  if (first === undefined || last === undefined) return { changes: { from: state.selection.main.head, insert: "```\n\n```" } };
  return {
    changes: [
      { from: first.from, insert: "```\n" },
      { from: last.to, insert: "\n```" },
    ],
  };
}

function linkEdit(state: EditorState): TransactionSpec {
  const { from, to } = state.selection.main;
  if (from === to) {
    const insert = `[${LINK_TEXT}](${LINK_URL})`;
    return {
      changes: { from, insert },
      selection: { anchor: from + 1, head: from + 1 + LINK_TEXT.length },
    };
  }
  const selected = state.sliceDoc(from, to);
  const insert = `[${selected}](${LINK_URL})`;
  const urlFrom = from + selected.length + 3;
  return {
    changes: { from, to, insert },
    selection: { anchor: urlFrom, head: urlFrom + LINK_URL.length },
  };
}

function ruleEdit(state: EditorState): TransactionSpec {
  const line = state.doc.lineAt(state.selection.main.head);
  const at = line.from + (line.text.trim() === "" ? 0 : line.text.length);
  const insert = line.text.trim() === "" ? "---\n" : "\n\n---";
  return { changes: { from: at, insert }, selection: { anchor: at + insert.length } };
}

/**
 * The transaction a command would make, or null when the command does not apply
 * to the current selection.
 */
export function markdownEdit(state: EditorState, command: MarkdownCommand): TransactionSpec | null {
  if (state.readOnly) return null;
  switch (command.kind) {
    case "inline":
      return inlineEdit(state, command.marker);
    case "heading":
      return headingEdit(state, command.level);
    case "prefix":
      return prefixEdit(state, command.prefix);
    case "fence":
      return fenceEdit(state);
    case "link":
      return linkEdit(state);
    case "rule":
      return ruleEdit(state);
  }
}

/** Run a command against a live view and put the caret back in the editor. */
export function runMarkdownCommand(view: EditorView, command: MarkdownCommand): boolean {
  const spec = markdownEdit(view.state, command);
  if (spec === null) return false;
  view.dispatch(spec);
  view.focus();
  return true;
}

/**
 * What the toolbar reads. Line-prefix constructs come from the line text, not
 * the tree: the tree is the parse of the document as last parsed, and a heading
 * typed just now is still a paragraph in it. Inline emphasis is the other way
 * around — the tree is the only thing that knows which `**` pair is a mark.
 */
export function markdownFormatState(state: EditorState): MarkdownFormatState {
  const { head } = state.selection.main;
  const line = state.doc.lineAt(head);
  const heading = HEADING_PREFIX.exec(line.text);
  const task = PREFIX_PATTERN.task.test(line.text);
  const tree = syntaxTree(state);

  const names = new Set<string>();
  for (const pos of new Set([head, state.selection.main.from, state.selection.main.to])) {
    for (const side of [-1, 1] as const) {
      let node = tree.resolveInner(pos, side);
      while (node.parent !== null) {
        names.add(node.name);
        node = node.parent;
      }
    }
  }

  return {
    heading: heading === null ? 0 : heading[1].length,
    bold: names.has("StrongEmphasis"),
    italic: names.has("Emphasis"),
    strike: names.has("Strikethrough"),
    code: names.has("InlineCode") || names.has("CodeText"),
    quote: PREFIX_PATTERN.quote.test(line.text),
    bullet: PREFIX_PATTERN.bullet.test(line.text) && !task,
    ordered: PREFIX_PATTERN.ordered.test(line.text),
    task,
  };
}

/** Keyboard equivalents of the toolbar, active only in a markdown document. */
export const markdownKeymap: readonly KeyBinding[] = [
  { key: "Mod-b", preventDefault: true, run: (view) => runMarkdownCommand(view, { kind: "inline", marker: "**" }) },
  { key: "Mod-i", preventDefault: true, run: (view) => runMarkdownCommand(view, { kind: "inline", marker: "*" }) },
  { key: "Mod-Alt-x", preventDefault: true, run: (view) => runMarkdownCommand(view, { kind: "inline", marker: "~~" }) },
  { key: "Mod-e", preventDefault: true, run: (view) => runMarkdownCommand(view, { kind: "inline", marker: "`" }) },
  { key: "Mod-k", preventDefault: true, run: (view) => runMarkdownCommand(view, { kind: "link" }) },
  { key: "Mod-Alt-0", preventDefault: true, run: (view) => runMarkdownCommand(view, { kind: "heading", level: 0 }) },
  ...([1, 2, 3, 4, 5, 6] as const).map<KeyBinding>((level) => ({
    key: `Mod-Alt-${level}`,
    preventDefault: true,
    run: (view) => runMarkdownCommand(view, { kind: "heading", level }),
  })),
  { key: "Mod-Alt-q", preventDefault: true, run: (view) => runMarkdownCommand(view, { kind: "prefix", prefix: "quote" }) },
];
