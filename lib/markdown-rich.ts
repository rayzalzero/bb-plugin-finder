import { syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Range } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  lineNumbers,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";

/**
 * Markdown rendered in place while editing: headings are headings, `**bold**`
 * is bold, a mermaid fence is its diagram, and the markup characters are not
 * drawn. The document itself is never touched — every change here is a
 * decoration, so the text that reaches `onChangeDraft` is still exactly the
 * Markdown a user typed, and undo, save, drafts, and the `sha256` guard keep
 * working unchanged.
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

/** The heading level a line is, or 0 when it is not a heading. ATX is read from
 * the text (the tree lags a just-typed `#`), setext from the tree — which knows
 * whether the underline belongs to the paragraph or is a thematic break. */
function headingLevelAt(state: EditorState, lineNo: number): number {
  const line = state.doc.line(lineNo);
  const atx = /^(#{1,6})(?:\s|$)/.exec(line.text);
  if (atx !== null) return atx[1].length;
  const tree = syntaxTree(state);
  let node = tree.resolveInner(line.from, 1);
  while (node.parent !== null) {
    if (node.name === "SetextHeading1") return 1;
    if (node.name === "SetextHeading2") return 2;
    node = node.parent;
  }
  return 0;
}

/**
 * The markdown editor's gutter: a heading level sits beside a heading line,
 * the way a WYSIWYG markdown editor labels its blocks — no line numbers on
 * prose. A line that is not a heading has no label at all.
 */
export function markdownHeadingGutter(): Extension {
  return lineNumbers({
    formatNumber: (lineNo, state) => {
      // The gutter measures its width with a spacer line past the end of the
      // document; `doc.line` throws there, which takes the whole gutter down.
      if (lineNo < 1 || lineNo > state.doc.lines) return "";
      const level = headingLevelAt(state, lineNo);
      return level === 0 ? "" : `H${level}`;
    },
  });
}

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

type MermaidApi = typeof import("mermaid").default;

// mermaid loads with the first mermaid fence — a chunk no other editor pays
// for, and the diagram modules inside it load lazily per diagram type.
let mermaidPromise: Promise<MermaidApi> | null = null;

function loadMermaid(): Promise<MermaidApi> {
  mermaidPromise ??= import("mermaid").then((module) => module.default);
  return mermaidPromise;
}

let mermaidRenderCount = 0;

/**
 * Whether the editor paints its surface dark. The diagram palette follows it
 * the way the decoration theme follows `currentColor`: a flowchart drawn in
 * dark-on-dark is unreadable, and BB's theme is not the OS theme, so the
 * painted background is the only honest signal.
 */
function isDarkSurface(element: HTMLElement): boolean {
  let node: HTMLElement | null = element;
  while (node !== null) {
    const background = getComputedStyle(node).backgroundColor;
    const parts = /rgba?\(([^)]+)\)/.exec(background)?.[1].split(",").map(Number) ?? [];
    const alpha = parts.length >= 4 ? parts[3] : 1;
    if (parts.length >= 3 && alpha >= 0.5) {
      const [r, g, b] = parts;
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.5;
    }
    node = node.parentElement;
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/**
 * A mermaid fence drawn as its diagram, standing where the block was: the
 * diagram replaces the fence line and the block's other lines collapse.
 * The click puts the caret at the start of the mermaid source, which
 * reveals the block as source — the same reveal-on-cursor rule every other
 * element follows, so the diagram is one click away from being editable.
 * Until the diagram arrives (and whenever the mermaid itself does not
 * parse) the source is what the block shows: it is what the fence holds, so
 * nothing is ever lost.
 */
class MermaidWidget extends WidgetType {
  constructor(
    private readonly code: string,
    private readonly enterAt: number,
    private readonly view: EditorView,
  ) {
    super();
  }

  toDOM(): HTMLElement {
    const container = document.createElement("div");
    container.className = "cm-md-mermaid";
    container.title = "Click to edit the diagram source";
    container.setAttribute("aria-label", "Mermaid diagram");
    const showSource = (): void => {
      container.textContent = this.code;
    };
    showSource();
    void loadMermaid()
      .then((mermaid) => {
        mermaid.initialize({
          startOnLoad: false,
          theme: isDarkSurface(this.view.dom) ? "dark" : "default",
        });
        mermaidRenderCount += 1;
        return mermaid.render(`cm-md-mermaid-${mermaidRenderCount}`, this.code);
      })
      .then(({ svg }) => {
        // The decoration may have been rebuilt while the render was in
        // flight; a detached container takes the diagram nowhere.
        if (!container.isConnected) return;
        container.innerHTML = svg;
        // The diagram arrives after CodeMirror measured the placeholder, so
        // the line box has to be measured again or the diagram clips.
        this.view.requestMeasure();
      })
      .catch(() => {
        // Bad mermaid is not an error pane: the source is already on show.
      });
    container.addEventListener("click", () => {
      this.view.dispatch({ selection: { anchor: this.enterAt } });
    });
    return container;
  }

  // An unchanged diagram never needs its DOM rebuilt; a changed one does.
  eq(other: WidgetType): boolean {
    return other instanceof MermaidWidget && other.code === this.code;
  }

  // The click is the edit affordance, so the widget keeps it.
  ignoreEvent(): boolean {
    return false;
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

      // A heading stays a heading while it is being edited — the caret only
      // brings the `#` markers back, the way a WYSIWYG editor does; the block
      // itself never shrinks back to prose.
      const heading = HEADING_LEVEL[name];
      if (heading !== undefined) {
        decorateLines(node.from, node.to, line(`cm-md-h${heading}`));
        if (revealedIn(node.from, node.to)) return false;
        return;
      }

      // A node the caret is inside is shown as source, subtree included: that
      // is what makes `**` and `#` editable. Block nodes are multi-line and
      // keep their own styling (a quote stays a quote) while the caret is in
      // them; only the exact markers of other elements get hidden, so the rest
      // of a line keeps its formatting while a neighbouring word is edited.
      if (firstLine.number === lastLine.number && revealedIn(node.from, node.to)) {
        return false;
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
          const info = /^\s*(?:`{3,}|~{3,})\s*(\S*)/.exec(firstLine.text)?.[1] ?? "";

          // A mermaid fence draws its diagram while the caret is away from it;
          // the click — or the caret stepping into the block — reveals the
          // source, the same reveal-on-cursor rule every other element
          // follows. An unterminated fence has no diagram to draw.
          if (
            info.toLowerCase() === "mermaid" &&
            closed &&
            !revealedIn(node.from, node.to) &&
            !lineActive(node.from, node.to)
          ) {
            // The diagram replaces the fence line itself — a replacement
            // spanning line breaks cannot come from a view plugin — and the
            // block's other lines collapse to nothing, so the diagram stands
            // exactly where the block was.
            const contentFrom = doc.lineAt(node.from).to + 1;
            const code = doc.sliceString(contentFrom, lastLine.from).replace(/\n$/, "");
            ranges.push(
              Decoration.replace({
                widget: new MermaidWidget(code, contentFrom, view),
              }).range(firstLine.from, firstLine.to),
            );
            for (let number = firstLine.number + 1; number <= lastLine.number; number += 1) {
              ranges.push(line("cm-md-collapsed").range(doc.line(number).from));
            }
            return false;
          }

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
  // Prose reads as a document: the Vditor scale (the editor vscode-office
  // embeds), a roomier line height, and no active-line band. The editor font
  // stays what the code theme gives it — VSCodium's markdown editor keeps the
  // monospace face for prose too.
  ".cm-scroller": {
    lineHeight: "1.7",
  },
  ".cm-content": { padding: "12px 24px 48px" },
  ".cm-activeLine": { backgroundColor: "transparent" },
  ".cm-gutters": { backgroundColor: "transparent", border: "none" },
  ".cm-lineNumbers .cm-gutterElement": {
    minWidth: "2.2em",
    padding: "0 10px 0 0",
    textAlign: "right",
    fontSize: "10px",
    letterSpacing: "0.04em",
  },
  ".cm-md-h1": {
    fontSize: "1.75em",
    fontWeight: "600",
    lineHeight: "1.25",
    paddingTop: "0.45em",
    paddingBottom: "0.2em",
    borderBottom: "1px solid color-mix(in srgb, currentColor 22%, transparent)",
  },
  ".cm-md-h2": {
    fontSize: "1.55em",
    fontWeight: "600",
    lineHeight: "1.25",
    paddingTop: "0.4em",
    paddingBottom: "0.15em",
    borderBottom: "1px solid color-mix(in srgb, currentColor 16%, transparent)",
  },
  ".cm-md-h3": {
    fontSize: "1.38em",
    fontWeight: "600",
    lineHeight: "1.25",
    paddingTop: "0.35em",
  },
  ".cm-md-h4": { fontSize: "1.25em", fontWeight: "600", lineHeight: "1.25", paddingTop: "0.3em" },
  ".cm-md-h5": { fontSize: "1.13em", fontWeight: "600", paddingTop: "0.25em" },
  ".cm-md-h6": { fontSize: "1em", fontWeight: "600" },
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
    paddingLeft: "0.9em",
    paddingTop: "0.1em",
    paddingBottom: "0.1em",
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
  // A mermaid fence's diagram. The source is the placeholder until the diagram
  // arrives (and the error case), so the container is pre-wrapped monospace;
  // the diagram itself scales with the editor.
  ".cm-md-mermaid": {
    display: "block",
    width: "100%",
    padding: "0.35em 0",
    cursor: "pointer",
    whiteSpace: "pre",
    fontFamily: MONOSPACE,
    fontSize: "0.9em",
  },
  ".cm-md-mermaid svg": {
    display: "block",
    maxWidth: "100%",
    height: "auto",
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
  return [richPlugin, richTheme];
}
