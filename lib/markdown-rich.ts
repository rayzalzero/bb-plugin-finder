import { syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Range } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";

/**
 * Markdown rendered in place while editing: headings are headings, `**bold**`
 * is bold, and the markup characters are not drawn. The document itself is
 * never touched — every change here is a decoration, so the text that reaches
 * `onChangeDraft` is still exactly the Markdown a user typed, and undo, save,
 * drafts, and the `sha256` guard keep working unchanged.
 *
 * The line that holds the caret or selection is left as source ("reveal on
 * cursor"): a user who mistyped a marker can always fix it without leaving the
 * mode. Everything else is rendered.
 *
 * The decorations come from the same `syntaxTree` the editor highlights and the
 * outline panel walks, so there is no second parser to disagree with them.
 */

const HEADING_LEVEL: Readonly<Record<string, number>> = {
  ATXHeading1: 1,
  ATXHeading2: 2,
  ATXHeading3: 3,
  ATXHeading4: 4,
  ATXHeading5: 5,
  ATXHeading6: 6,
  SetextHeading1: 1,
  SetextHeading2: 2,
};

/**
 * A replacement with no widget: the range stays in the document and only stops
 * being drawn. `Decoration.replace` from a view plugin must not span a line
 * break, so every range below stops at `line.to`.
 */
const HIDDEN = Decoration.replace({});

const MONOSPACE = 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace';

const mark = (className: string): Decoration => Decoration.mark({ class: className });
const line = (className: string): Decoration => Decoration.line({ class: className });

/** The horizontal rule that stands in for a `---` line. */
class RuleWidget extends WidgetType {
  toDOM(): HTMLElement {
    const rule = document.createElement("span");
    rule.className = "cm-md-rule";
    rule.setAttribute("aria-hidden", "true");
    return rule;
  }

  // One rule looks like every other rule, so an unchanged range never needs its
  // DOM rebuilt.
  eq(): boolean {
    return true;
  }

  // A decoration must never swallow a click that belongs to the editor.
  ignoreEvent(): boolean {
    return true;
  }
}

/**
 * The line(s) the user is editing. A range that ends at the start of a line —
 * the selection after Shift-Down — still means the line above, the same rule
 * `selectedLines` in `CodeEditor` uses. Used for whole-line markup, whose
 * markers must not collapse while the caret sits anywhere on them.
 */
function activeLines(state: EditorState): ReadonlyArray<readonly [number, number]> {
  return state.selection.ranges.map((range) => {
    const start = state.doc.lineAt(range.from);
    const end = state.doc.lineAt(range.to > range.from ? range.to - 1 : range.to);
    return [start.from, end.to] as const;
  });
}

function buildDecorations(view: EditorView): DecorationSet {
  const state = view.state;
  const doc = state.doc;
  // Nothing is revealed while the editor is not focused: switching to the
  // editor and finding the first heading already drawn is the point of the
  // mode, and the first keystroke focuses the view and brings its element back.
  const selections = view.hasFocus ? state.selection.ranges.map((range) => [range.from, range.to] as const) : [];
  const revealed = view.hasFocus ? activeLines(state) : [];
  const ranges: Range<Decoration>[] = [];

  /**
   * Whether the caret or selection is inside `[from, to)` — touching a boundary
   * does not count, so typing just after a completed `**bold**` keeps it drawn.
   */
  const revealedIn = (from: number, to: number): boolean =>
    selections.some(([start, end]) => start < to && end > from);

  /** Whether a selection sits anywhere on the line span, boundaries included. */
  const lineActive = (from: number, to: number): boolean =>
    revealed.some(([start, end]) => from <= end && to >= start);

  const hide = (from: number, to: number): void => {
    if (from < to) ranges.push(HIDDEN.range(from, to));
  };

  const decorateLines = (from: number, to: number, decoration: Decoration): void => {
    const last = doc.lineAt(to).number;
    for (let number = doc.lineAt(from).number; number <= last; number += 1) {
      ranges.push(decoration.range(doc.line(number).from));
    }
  };

  /**
   * Hide a line that only carries markup — a fence, a setext underline — and
   * collapse the empty line it leaves behind. The caret's own line is never
   * collapsed, so the markup comes back the moment it is being edited.
   */
  const hideMarkupLine = (from: number, to: number): void => {
    if (lineActive(from, to)) return;
    hide(from, to);
    ranges.push(line("cm-md-collapsed").range(from));
  };

  // One span from the first visible range to the last: iterating each range
  // separately would enter a block that straddles the gap between them twice.
  const visible = view.visibleRanges;
  const firstVisible = visible[0];
  const lastVisible = visible[visible.length - 1];
  if (firstVisible === undefined || lastVisible === undefined) return Decoration.none;

  syntaxTree(state).iterate({
    from: firstVisible.from,
    to: lastVisible.to,
    enter: (node) => {
      const name = node.name;
      const parent = node.node.parent?.name ?? "";
      const firstLine = doc.lineAt(node.from);
      const lastLine = doc.lineAt(node.to);

      // A node the caret is inside is shown as source, subtree included: that
      // is what makes `**` and `#` editable. Block nodes are multi-line and
      // keep their own styling (a quote stays a quote) while the caret is in
      // them; only the exact markers of other elements get hidden, so the rest
      // of a line keeps its formatting while a neighbouring word is edited.
      if (firstLine.number === lastLine.number && revealedIn(node.from, node.to)) {
        return false;
      }

      const heading = HEADING_LEVEL[name];
      if (heading !== undefined) {
        decorateLines(node.from, node.to, line(`cm-md-h${heading}`));
        return;
      }

      switch (name) {
        case "HeaderMark": {
          if (parent.startsWith("SetextHeading")) {
            hideMarkupLine(firstLine.from, firstLine.to);
            return false;
          }
          // `#` plus the space after it: hiding only the marker leaves an
          // indent that makes every heading look one character off. Start at
          // the marker, not at the line, so a list bullet or quote marker in
          // front of the heading is left alone.
          let end = node.to;
          while (end < firstLine.to && /\s/.test(doc.sliceString(end, end + 1))) end += 1;
          hide(node.from, end);
          return false;
        }
        case "EmphasisMark":
        case "StrikethroughMark":
          hide(node.from, node.to);
          return false;
        case "LinkMark":
          // A definition (`[ref]: url`) is left as source: hiding only its
          // colon would render as `[ref] url`, which is not a link either.
          if (parent !== "LinkReference") hide(node.from, node.to);
          return false;
        case "QuoteMark": {
          // `>` plus the space after it, so the quoted text lines up with the
          // rule the block draws instead of starting one space in.
          let end = node.to;
          while (end < firstLine.to && /\s/.test(doc.sliceString(end, end + 1))) end += 1;
          hide(node.from, end);
          return false;
        }
        case "CodeMark":
          // Inside a fenced block the whole fence line is hidden above.
          if (parent === "InlineCode") hide(node.from, node.to);
          return false;
        case "LinkLabel":
          // The second half of `[text][ref]`; a definition's own label
          // (`[ref]: …`) stays as source with the rest of the definition.
          if (parent === "Link") hide(node.from, node.to);
          return false;
        case "LinkTitle":
          hide(node.from, node.to);
          return false;
        case "URL":
          // An autolink's URL is its visible text; a link's and an image's URL
          // is only a destination.
          if (parent === "Link" || parent === "Image") hide(node.from, node.to);
          return false;
        default:
          break;
      }

      switch (name) {
        case "Emphasis":
          ranges.push(mark("cm-md-em").range(node.from, node.to));
          return;
        case "StrongEmphasis":
          ranges.push(mark("cm-md-strong").range(node.from, node.to));
          return;
        case "Strikethrough":
          ranges.push(mark("cm-md-strike").range(node.from, node.to));
          return;
        case "InlineCode":
          ranges.push(mark("cm-md-code").range(node.from, node.to));
          return;
        case "Link":
        case "Autolink":
          ranges.push(mark("cm-md-link").range(node.from, node.to));
          return;
        case "Image":
          // The alt text is the image's only readable part here; the
          // destination and the `![`/`](…)` around it are markup.
          ranges.push(mark("cm-md-image").range(node.from, node.to));
          return;
        case "Blockquote":
          decorateLines(node.from, node.to, line("cm-md-quote"));
          return;
        case "ListMark":
          ranges.push(mark("cm-md-list").range(node.from, node.to));
          return false;
        case "TaskMarker":
          ranges.push(mark("cm-md-task").range(node.from, node.to));
          return false;
        case "CodeBlock":
          decorateLines(node.from, node.to, line("cm-md-codeblock"));
          return;
        case "FencedCode": {
          // The opening line is always a fence. The closing one only is when
          // the block was closed at all; an unterminated fence ends on code.
          const closeText = lastLine.text.trim();
          const closed = lastLine.number > firstLine.number && /^(`{3,}|~{3,})/.test(closeText);
          hideMarkupLine(firstLine.from, firstLine.to);
          if (closed) hideMarkupLine(lastLine.from, lastLine.to);
          const lastContent = closed ? lastLine.number - 1 : lastLine.number;
          for (let number = firstLine.number + 1; number <= lastContent; number += 1) {
            ranges.push(line("cm-md-codeblock").range(doc.line(number).from));
          }
          return false;
        }
        case "HorizontalRule":
          ranges.push(Decoration.replace({ widget: new RuleWidget() }).range(node.from, node.to));
          return false;
        default:
          return;
      }
    },
  });
  return Decoration.set(ranges, true);
}

const richPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildDecorations(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged) {
        this.decorations = buildDecorations(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

/**
 * The theme the decorations expect. Kept here rather than in Tailwind because
 * the class names are created at runtime by CodeMirror, and because the palette
 * has to follow the editor's own theme (`currentColor`) in both light and dark.
 */
const richTheme = EditorView.theme({
  ".cm-md-h1": { fontSize: "1.65em", fontWeight: "700", lineHeight: "1.35" },
  ".cm-md-h2": { fontSize: "1.4em", fontWeight: "700", lineHeight: "1.4" },
  ".cm-md-h3": { fontSize: "1.2em", fontWeight: "600" },
  ".cm-md-h4": { fontSize: "1.08em", fontWeight: "600" },
  ".cm-md-h5": { fontSize: "1em", fontWeight: "600" },
  ".cm-md-h6": { fontSize: "0.95em", fontWeight: "600", opacity: "0.8" },
  ".cm-md-em": { fontStyle: "italic" },
  ".cm-md-strong": { fontWeight: "700" },
  ".cm-md-strike": { textDecoration: "line-through", opacity: "0.7" },
  ".cm-md-code": {
    fontFamily: MONOSPACE,
    fontSize: "0.92em",
    padding: "0.05em 0.25em",
    borderRadius: "3px",
    backgroundColor: "color-mix(in srgb, currentColor 10%, transparent)",
  },
  ".cm-md-link": { textDecoration: "underline", textUnderlineOffset: "2px" },
  ".cm-md-image": { fontStyle: "italic", opacity: "0.8" },
  ".cm-md-list": { opacity: "0.7" },
  ".cm-md-task": { opacity: "0.85" },
  ".cm-md-quote": {
    borderLeft: "3px solid color-mix(in srgb, currentColor 35%, transparent)",
    paddingLeft: "0.8em",
    opacity: "0.85",
  },
  ".cm-md-codeblock": {
    fontFamily: MONOSPACE,
    backgroundColor: "color-mix(in srgb, currentColor 6%, transparent)",
  },
  // No margins: a block decoration's height is measured, and a margin would sit
  // outside the measured box.
  ".cm-md-rule": {
    display: "block",
    height: "1px",
    borderTop: "1px solid currentColor",
    opacity: "0.3",
  },
  // A line whose only content was markup. Zero height rather than `display:
  // none`, because CodeMirror measures line boxes and a removed element would
  // make the positions around it unmeasurable.
  ".cm-md-collapsed": {
    height: "0",
    lineHeight: "0",
    fontSize: "0",
    padding: "0",
    overflow: "hidden",
  },
});

/** The rich-markdown extension: decorations plus the styles they rely on. */
export function markdownRich(): Extension {
  return [richTheme, richPlugin];
}
