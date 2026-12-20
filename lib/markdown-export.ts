/**
 * Markdown → standalone HTML and DOCX for the pane's "Export" menu.
 *
 * Both exporters read the same intermediate model — the `marked` token tree
 * reduced to the handful of block shapes Markdown actually has — so the HTML
 * and Word output agree about headings, lists, tables, code, quotes, callouts
 * and diagrams.
 *
 * The HTML file is self-contained: KaTeX renders math inline and the CSS is
 * embedded, Mermaid diagrams are rendered to inline SVG before export, and
 * callouts become coloured `<aside>` blocks. Images referenced by URL stay
 * URLs; the file is meant to be opened where the original was.
 *
 * The DOCX is a small Office Open XML package built with JSZip: one
 * `document.xml`, a styles part with the six heading styles, and a numbering
 * part for bullet/numbered lists. That covers everything a Markdown export
 * needs without carrying a full Word document editor in the bundle.
 */
import JSZip from "jszip";
import katex from "katex";
import { marked, type Token, type Tokens } from "marked";

/* -------------------------------------------------------------------------- */
/* Inline/block model                                                          */
/* -------------------------------------------------------------------------- */

interface TextStyle {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
}

type InlineRun =
  | ({ kind: "text"; text: string } & TextStyle)
  | { kind: "link"; href: string; runs: InlineRun[] }
  | { kind: "image"; src: string; alt: string }
  | { kind: "math"; tex: string; display: boolean }
  | { kind: "break" };

type Block =
  | { kind: "heading"; depth: number; runs: InlineRun[] }
  | { kind: "paragraph"; runs: InlineRun[] }
  | { kind: "code"; language: string; text: string; html?: string }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "list"; ordered: boolean; start: number; items: Block[][] }
  | { kind: "table"; header: InlineRun[][]; rows: InlineRun[][][] }
  | { kind: "rule" }
  | { kind: "callout"; label: string; title: string; blocks: Block[] };

const CALLOUT_RE = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION|INFO|DANGER|SUCCESS|QUESTION|EXAMPLE|QUOTE)\]([+-]?)[ \t]*(.*)$/i;

const CALLOUT_COLORS: Record<string, string> = {
  note: "#2563eb",
  info: "#2563eb",
  tip: "#059669",
  success: "#059669",
  important: "#7c3aed",
  question: "#7c3aed",
  warning: "#b45309",
  caution: "#b45309",
  danger: "#dc2626",
  example: "#0891b2",
  quote: "#6b7280",
};

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Split a document into front-matter key/values and the Markdown body. */
export function splitFrontMatter(markdown: string): {
  frontMatter: Record<string, string>;
  body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (match === null) return { frontMatter: {}, body: markdown };
  const frontMatter: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (pair !== null) frontMatter[pair[1]] = pair[2].trim().replace(/^["']|["']$/g, "");
  }
  return { frontMatter, body: markdown.slice(match[0].length) };
}

/* -------------------------------------------------------------------------- */
/* Marked extensions: math and Mermaid                                         */
/* -------------------------------------------------------------------------- */

interface ExportContext {
  /** Mermaid source → rendered SVG, filled before parsing. */
  mermaid: Map<string, string>;
}

const MATH_BLOCK_RE = /^\$\$([\s\S]+?)\$\$(?:\n|$)/;
const MATH_INLINE_RE = /^\$\$([^$\n]+?)\$\$|^\$([^$\n]+?)\$/;

function inlineMathExtension(): { name: string; level: "inline"; start(src: string): number | undefined; tokenizer(src: string): { type: string; raw: string; text: string } | undefined; renderer(token: { text: string }): string } {
  return {
    name: "finderInlineMath",
    level: "inline",
    start(src: string) {
      const index = src.indexOf("$");
      return index < 0 ? undefined : index;
    },
    tokenizer(src: string) {
      const match = MATH_INLINE_RE.exec(src);
      if (match === null) return undefined;
      const text = (match[1] ?? match[2] ?? "").trim();
      if (text === "") return undefined;
      return { type: "finderInlineMath", raw: match[0], text };
    },
    renderer(token: { text: string }) {
      return katex.renderToString(token.text, { displayMode: false, throwOnError: false });
    },
  } as never;
}

function blockMathExtension(): { name: string; level: "block"; tokenizer(src: string): { type: string; raw: string; text: string } | undefined; renderer(token: { text: string }): string } {
  return {
    name: "finderBlockMath",
    level: "block",
    tokenizer(src: string) {
      const match = MATH_BLOCK_RE.exec(src);
      if (match === null) return undefined;
      return { type: "finderBlockMath", raw: match[0], text: match[1].trim() };
    },
    renderer(token: { text: string }) {
      return `<p class="math-block">${katex.renderToString(token.text, { displayMode: true, throwOnError: false })}</p>`;
    },
  } as never;
}

/* -------------------------------------------------------------------------- */
/* Tokens → model                                                              */
/* -------------------------------------------------------------------------- */

function textRun(text: string, style: TextStyle): InlineRun {
  return { kind: "text", text, ...style };
}

function inlineFromTokens(tokens: Token[] | undefined, style: TextStyle = {}): InlineRun[] {
  if (tokens === undefined) return [];
  const runs: InlineRun[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case "text": {
        const text = token as Tokens.Text;
        if (text.tokens !== undefined && text.tokens.length > 0) {
          runs.push(...inlineFromTokens(text.tokens, style));
        } else if (text.text !== "") {
          runs.push(textRun(decodeHtmlEntities(text.text), style));
        }
        break;
      }
      case "escape": {
        runs.push(textRun((token as Tokens.Escape).text, style));
        break;
      }
      case "strong": {
        runs.push(...inlineFromTokens((token as Tokens.Strong).tokens, { ...style, bold: true }));
        break;
      }
      case "em": {
        runs.push(...inlineFromTokens((token as Tokens.Em).tokens, { ...style, italic: true }));
        break;
      }
      case "del": {
        runs.push(...inlineFromTokens((token as Tokens.Del).tokens, { ...style, strike: true }));
        break;
      }
      case "codespan": {
        runs.push(textRun((token as Tokens.Codespan).text, { ...style, code: true }));
        break;
      }
      case "br": {
        runs.push({ kind: "break" });
        break;
      }
      case "link": {
        const link = token as Tokens.Link;
        runs.push({ kind: "link", href: link.href, runs: inlineFromTokens(link.tokens, style) });
        break;
      }
      case "image": {
        const image = token as Tokens.Image;
        runs.push({ kind: "image", src: image.href, alt: image.text });
        break;
      }
      default: {
        const loose = token as { type?: string; text?: string };
        if (loose.type === "finderInlineMath" && typeof loose.text === "string") {
          runs.push({ kind: "math", tex: loose.text, display: false });
          break;
        }
        if (typeof loose.text === "string" && loose.text !== "") {
          runs.push(textRun(decodeHtmlEntities(loose.text), style));
        }
        break;
      }
    }
  }
  return runs;
}

/**
 * Pull the leading `[!TYPE]` marker out of a callout quote's first paragraph.
 * Marked keeps a paragraph's soft-wrapped lines in one text run, so the match
 * runs against the first line only and the remaining lines stay as body text.
 */
function calloutOf(label: string, title: string, parsed: Block[]): Block {
  const cleaned: Block[] = [];
  let stripped = false;
  for (const block of parsed) {
    if (!stripped && block.kind === "paragraph") {
      const runs = [...block.runs];
      const first = runs[0];
      if (first?.kind === "text") {
        const newline = first.text.indexOf("\n");
        const head = newline < 0 ? first.text : first.text.slice(0, newline);
        const tail = newline < 0 ? "" : first.text.slice(newline + 1);
        const marker = CALLOUT_RE.exec(head);
        if (marker !== null) {
          // The whole first line is the callout header (type + optional title);
          // only the remaining lines are body text.
          const restRuns: InlineRun[] = [];
          if (tail.trim() !== "") restRuns.push({ kind: "text", text: tail });
          restRuns.push(...runs.slice(1));
          if (restRuns.length > 0) cleaned.push({ kind: "paragraph", runs: restRuns });
          stripped = true;
          continue;
        }
      }
    }
    cleaned.push(block);
  }
  return { kind: "callout", label, title, blocks: cleaned };
}

function blocksFromTokens(tokens: Token[], context: ExportContext): Block[] {
  const blocks: Block[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case "heading": {
        const heading = token as Tokens.Heading;
        blocks.push({ kind: "heading", depth: heading.depth, runs: inlineFromTokens(heading.tokens) });
        break;
      }
      case "paragraph": {
        blocks.push({ kind: "paragraph", runs: inlineFromTokens((token as Tokens.Paragraph).tokens) });
        break;
      }
      case "code": {
        const code = token as Tokens.Code;
        const language = code.lang ?? "";
        if (language.toLowerCase() === "mermaid") {
          blocks.push({
            kind: "code",
            language,
            text: code.text,
            html: context.mermaid.get(code.text.trim()) ?? undefined,
          });
        } else {
          blocks.push({ kind: "code", language, text: code.text });
        }
        break;
      }
      case "space":
        break;
      case "hr":
        blocks.push({ kind: "rule" });
        break;
      case "blockquote": {
        const quote = token as Tokens.Blockquote;
        const parsed = blocksFromTokens(quote.tokens, context);
        const raw = quote.text.split("\n")[0] ?? "";
        const marker = CALLOUT_RE.exec(raw);
        if (marker !== null) {
          blocks.push(calloutOf(marker[1].toUpperCase(), (marker[3] ?? "").trim(), parsed));
        } else {
          blocks.push({ kind: "quote", blocks: parsed });
        }
        break;
      }
      case "list": {
        const list = token as Tokens.List;
        blocks.push({
          kind: "list",
          ordered: list.ordered === true,
          start: typeof list.start === "number" ? list.start : Number(list.start) || 1,
          items: list.items.map((item) => blocksFromTokens(item.tokens, context)),
        });
        break;
      }
      case "table": {
        const table = token as Tokens.Table;
        blocks.push({
          kind: "table",
          header: table.header.map((cell) => inlineFromTokens(cell.tokens)),
          rows: table.rows.map((row) => row.map((cell) => inlineFromTokens(cell.tokens))),
        });
        break;
      }
      default: {
        const loose = token as { type?: string; text?: string };
        if (loose.type === "finderBlockMath" && typeof loose.text === "string") {
          blocks.push({ kind: "paragraph", runs: [{ kind: "math", tex: loose.text, display: true }] });
          break;
        }
        if (typeof loose.text === "string" && loose.text.trim() !== "") {
          blocks.push({ kind: "paragraph", runs: [{ kind: "text", text: loose.text }] });
        }
        break;
      }
    }
  }
  return blocks;
}

/* -------------------------------------------------------------------------- */
/* Mermaid rendering                                                           */
/* -------------------------------------------------------------------------- */

/** Render every Mermaid fence in the document to SVG, keyed by its source. */
async function renderMermaid(markdown: string): Promise<Map<string, string>> {
  const rendered = new Map<string, string>();
  const sources: string[] = [];
  for (const match of markdown.matchAll(/^```mermaid\s*\n([\s\S]*?)^```/gm)) {
    sources.push(match[1].trim());
  }
  if (sources.length === 0) return rendered;
  let mermaid: { initialize(options: Record<string, unknown>): void; render(id: string, text: string): Promise<{ svg?: string }> };
  try {
    const module = await import("mermaid");
    mermaid = module.default;
  } catch {
    return rendered;
  }
  mermaid.initialize({ startOnLoad: false, securityLevel: "loose", theme: "default" });
  let index = 0;
  for (const source of new Set(sources)) {
    try {
      const result = await mermaid.render(`finder-export-${Date.now()}-${index}`, source);
      index += 1;
      if (typeof result.svg === "string" && result.svg !== "") rendered.set(source, result.svg);
    } catch {
      // A diagram that will not render stays a visible code block in the export.
    }
  }
  return rendered;
}

// The math extensions are registered once on the shared parser; both exports
// go through `marked.lexer` so they see the same token tree.
marked.use({ extensions: [inlineMathExtension(), blockMathExtension()] as never });

function parseModel(markdown: string, mermaid: Map<string, string>): Block[] {
  const { body } = splitFrontMatter(markdown);
  // Options are deliberately not passed: in marked 18 a per-call options
  // object replaces the defaults the extensions were registered against, and
  // the math tokenizer stops being consulted.
  const tokens = marked.lexer(body);
  return blocksFromTokens(tokens, { mermaid });
}

/* -------------------------------------------------------------------------- */
/* Markdown → standalone HTML                                                  */
/* -------------------------------------------------------------------------- */

function renderInlineHtml(runs: InlineRun[]): string {
  return runs
    .map((run) => {
      switch (run.kind) {
        case "break":
          return "<br>";
        case "image":
          return `<img src="${escapeHtml(run.src)}" alt="${escapeHtml(run.alt)}">`;
        case "link":
          return `<a href="${escapeHtml(run.href)}">${renderInlineHtml(run.runs)}</a>`;
        case "math":
          return run.display
            ? `<span class="math-block">${katex.renderToString(run.tex, { displayMode: true, throwOnError: false })}</span>`
            : katex.renderToString(run.tex, { displayMode: false, throwOnError: false });
        case "text": {
          let html = escapeHtml(run.text);
          if (run.code) html = `<code>${html}</code>`;
          if (run.strike) html = `<del>${html}</del>`;
          if (run.italic) html = `<em>${html}</em>`;
          if (run.bold) html = `<strong>${html}</strong>`;
          return html;
        }
      }
    })
    .join("");
}

function renderBlocksHtml(blocks: Block[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.kind) {
      case "heading":
        parts.push(`<h${block.depth}>${renderInlineHtml(block.runs)}</h${block.depth}>`);
        break;
      case "paragraph":
        parts.push(`<p>${renderInlineHtml(block.runs)}</p>`);
        break;
      case "rule":
        parts.push("<hr>");
        break;
      case "code": {
        if (block.html !== undefined) {
          parts.push(`<div class="mermaid">${block.html}</div>`);
        } else {
          const languageClass = block.language === "" ? "" : ` class="language-${escapeHtml(block.language)}"`;
          parts.push(`<pre><code${languageClass}>${escapeHtml(block.text)}</code></pre>`);
        }
        break;
      }
      case "quote":
        parts.push(`<blockquote>${renderBlocksHtml(block.blocks)}</blockquote>`);
        break;
      case "callout": {
        const color = CALLOUT_COLORS[block.label.toLowerCase()] ?? "#2563eb";
        const title = block.title === "" ? block.label : `${block.label} — ${block.title}`;
        parts.push(
          `<aside class="callout callout-${block.label.toLowerCase()}" style="border-left:4px solid ${color};background:${color}14;padding:10px 14px;margin:14px 0;border-radius:0 6px 6px 0">` +
            `<p class="callout-title" style="font-weight:600;color:${color};margin:0 0 6px">${escapeHtml(title)}</p>` +
            `${renderBlocksHtml(block.blocks)}</aside>`,
        );
        break;
      }
      case "list": {
        const tag = block.ordered ? "ol" : "ul";
        const start = block.ordered && block.start !== 1 ? ` start="${block.start}"` : "";
        const items = block.items
          .map((item) => {
            // The first paragraph joins the <li> directly so a single-line
            // item is one line of HTML, the way Markdown renders it.
            const [first, ...rest] = item;
            const head =
              first?.kind === "paragraph"
                ? renderInlineHtml(first.runs)
                : first === undefined
                  ? ""
                  : renderBlocksHtml([first]);
            return `<li>${head}${rest.length === 0 ? "" : renderBlocksHtml(rest)}</li>`;
          })
          .join("");
        parts.push(`<${tag}${start}>${items}</${tag}>`);
        break;
      }
      case "table": {
        const head = block.header.map((cell) => `<th>${renderInlineHtml(cell)}</th>`).join("");
        const body = block.rows
          .map((row) => `<tr>${row.map((cell) => `<td>${renderInlineHtml(cell)}</td>`).join("")}</tr>`)
          .join("");
        parts.push(`<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`);
        break;
      }
    }
  }
  return parts.join("\n");
}

const KATEX_CSS = (() => {
  // The `katex` package ships its stylesheet as a plain `.css` asset. Reading it
  // at build time is not available in the browser bundle, so the classes that
  // actually change how the rendered math looks are inlined below — the rest is
  // metrics and spacing that already read correctly at default browser styles.
  return `
.katex { font: normal 1.1em KaTeX_Main, "Times New Roman", serif; line-height: 1.2; white-space: nowrap; text-indent: 0; }
.katex .mathnormal, .katex .mord { font-family: KaTeX_Main, "Times New Roman", serif; }
.katex .mord.mathit { font-family: KaTeX_Math, "Times New Roman", serif; font-style: italic; }
.katex .mbin, .katex .mrel { padding: 0 0.28em; }
.katex .mop { padding: 0 0.12em; }
.katex sup { font-size: 0.7em; vertical-align: super; }
.katex sub { font-size: 0.7em; vertical-align: sub; }
.katex .vlist-t { display: inline-table; table-layout: fixed; border-collapse: collapse; }
.katex .vlist-r { display: table-row; }
.katex .vlist { display: table-cell; vertical-align: bottom; position: relative; }
.katex .vlist > span { display: block; height: 0; position: relative; }
.katex .vlist > span > span { display: inline-block; }
.katex .mfrac { display: inline-block; vertical-align: middle; text-align: center; }
.katex .mfrac > span { display: block; padding: 0.1em 0.2em; }
.katex .mfrac .frac-line { border-bottom: 1px solid currentColor; }
.katex .math-block { display: block; margin: 1em 0; text-align: center; }
.math-block { display: block; margin: 1em 0; text-align: center; overflow-x: auto; }
`;
})();

export interface HtmlExportOptions {
  title: string;
}

/** Render Markdown into one standalone HTML document. */
export async function exportMarkdownHtml(markdown: string, options: HtmlExportOptions): Promise<string> {
  const { frontMatter } = splitFrontMatter(markdown);
  const mermaid = await renderMermaid(markdown);
  const blocks = parseModel(markdown, mermaid);
  const body = renderBlocksHtml(blocks);
  const title = options.title || frontMatter.title || "Document";
  const meta = Object.entries(frontMatter)
    .filter(([key]) => key !== "title")
    .map(([key, value]) => `${escapeHtml(key)}: ${escapeHtml(value)}`)
    .join(" · ");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: light dark; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; line-height: 1.65; max-width: 860px; margin: 0 auto; padding: 32px 24px; color: #1f2937; background: #ffffff; }
@media (prefers-color-scheme: dark) {
  body { color: #e5e7eb; background: #111827; }
  code, pre, th { background: #1f2937; }
  a { color: #93c5fd; }
  blockquote, table th, table td, h1, h2 { border-color: #374151; }
  .front-matter { border-color: #374151; }
}
h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 1.4em 0 0.5em; }
h1 { font-size: 2em; border-bottom: 1px solid #e5e7eb; padding-bottom: 0.2em; }
h2 { font-size: 1.5em; border-bottom: 1px solid #e5e7eb; padding-bottom: 0.15em; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; background: #f3f4f6; padding: 0.1em 0.35em; border-radius: 4px; }
pre { background: #f3f4f6; padding: 12px 14px; border-radius: 6px; overflow-x: auto; }
pre code { background: transparent; padding: 0; }
blockquote { margin: 1em 0; padding: 0.2em 1em; border-left: 4px solid #d1d5db; color: #4b5563; }
table { border-collapse: collapse; margin: 1em 0; }
th, td { border: 1px solid #d1d5db; padding: 6px 10px; text-align: left; }
th { background: #f3f4f6; }
img { max-width: 100%; height: auto; }
hr { border: 0; border-top: 1px solid #d1d5db; margin: 2em 0; }
.front-matter { font-size: 0.85em; color: #6b7280; border: 1px solid #e5e7eb; border-radius: 6px; padding: 8px 12px; margin-bottom: 24px; }
.callout p:last-child { margin-bottom: 0; }
.callout-title { margin-bottom: 6px; }
.mermaid svg { max-width: 100%; height: auto; }
${KATEX_CSS}
@media print { body { max-width: none; padding: 0; } }
</style>
</head>
<body>
${meta !== "" ? `<div class="front-matter">${meta}</div>\n` : ""}${body}
</body>
</html>
`;
}

/* -------------------------------------------------------------------------- */
/* Markdown → DOCX                                                             */
/* -------------------------------------------------------------------------- */

function docxRunXml(run: InlineRun): string {
  if (run.kind === "break") return "<w:r><w:br/></w:r>";
  if (run.kind === "image") return "";
  if (run.kind === "link") return run.runs.map(docxRunXml).join("");
  if (run.kind === "math") {
    const text = run.display ? `$$${run.tex}$$` : `$${run.tex}$`;
    return `<w:r><w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/></w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
  }
  const text = run.text.replace(/\t/g, " ");
  if (text === "") return "";
  const props: string[] = [];
  if (run.code) {
    props.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>');
    props.push('<w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/>');
  }
  if (run.bold) props.push("<w:b/>");
  if (run.italic) props.push("<w:i/>");
  if (run.strike) props.push("<w:strike/>");
  const rPr = props.length > 0 ? `<w:rPr>${props.join("")}</w:rPr>` : "";
  return `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
}

function docxInlineXml(runs: InlineRun[]): string {
  return runs.map(docxRunXml).join("");
}

function docxParagraph(runs: InlineRun[], style?: string, extraPPr = ""): string {
  const props = `${style === undefined ? "" : `<w:pStyle w:val="${style}"/>`}${extraPPr}`;
  const pPr = props === "" ? "" : `<w:pPr>${props}</w:pPr>`;
  return `<w:p>${pPr}${docxInlineXml(runs)}</w:p>`;
}

function docxBlocksXml(blocks: Block[], depth = 0): string {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.kind) {
      case "heading":
        parts.push(docxParagraph(block.runs, `Heading${Math.min(6, Math.max(1, block.depth))}`));
        break;
      case "paragraph":
        parts.push(docxParagraph(block.runs));
        break;
      case "rule":
        parts.push(
          '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="D1D5DB"/></w:pBdr></w:pPr></w:p>',
        );
        break;
      case "code": {
        const lines = block.text.split("\n");
        for (const line of lines) {
          parts.push(
            `<w:p><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/></w:pPr>${docxRunXml({
              kind: "text",
              text: line === "" ? " " : line,
              code: true,
            })}</w:p>`,
          );
        }
        break;
      }
      case "callout": {
        const titleRuns: InlineRun[] = [
          {
            kind: "text",
            text: block.title === "" ? block.label : `${block.label} — ${block.title}`,
            bold: true,
          },
        ];
        const color = (CALLOUT_COLORS[block.label.toLowerCase()] ?? "#2563eb").replace("#", "");
        parts.push(
          docxParagraph(titleRuns, undefined, `<w:ind w:left="360"/><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="${color}"/></w:pBdr>`),
        );
        for (const inner of block.blocks) {
          parts.push(
            docxBlocksXml([inner], depth + 1).replace(
              /<w:p>/g,
              '<w:p><w:pPr><w:ind w:left="360"/><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="D1D5DB"/></w:pBdr></w:pPr>',
            ),
          );
        }
        break;
      }
      case "quote":
        for (const inner of block.blocks) {
          parts.push(
            docxBlocksXml([inner], depth + 1).replace(
              /<w:p>/g,
              '<w:p><w:pPr><w:ind w:left="480"/><w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="D1D5DB"/></w:pBdr></w:pPr>',
            ),
          );
        }
        break;
      case "list": {
        const numId = block.ordered ? 2 : 1;
        const ilvl = Math.min(2, depth);
        for (const item of block.items) {
          const runs: InlineRun[] = [];
          const rest: Block[] = [];
          for (const child of item) {
            if (child.kind === "paragraph" && runs.length === 0) runs.push(...child.runs);
            else rest.push(child);
          }
          const pPr = `<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr>`;
          parts.push(`<w:p><w:pPr>${pPr}</w:pPr>${docxInlineXml(runs)}</w:p>`);
          if (rest.length > 0) parts.push(docxBlocksXml(rest, depth + 1));
        }
        break;
      }
      case "table": {
        const cell = (runs: InlineRun[], header: boolean): string =>
          `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/>${
            header ? '<w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/>' : ""
          }</w:tcPr>${docxParagraph(header ? runs.map((run) => ({ ...run, bold: true })) : runs)}</w:tc>`;
        const row = (cells: InlineRun[][], header: boolean): string =>
          `<w:tr>${cells.map((runs) => cell(runs, header)).join("")}</w:tr>`;
        const width = Math.max(1, block.header.length);
        parts.push(
          `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>` +
            ["top", "left", "bottom", "right", "insideH", "insideV"]
              .map((side) => `<w:${side} w:val="single" w:sz="4" w:color="D1D5DB"/>`)
              .join("") +
            `</w:tblBorders></w:tblPr><w:tblGrid>${Array.from({ length: width }, () => "<w:gridCol/>").join(
              "",
            )}</w:tblGrid>${row(block.header, true)}${block.rows.map((cells) => row(cells, false)).join("")}</w:tbl>`,
        );
        break;
      }
    }
  }
  return parts.join("");
}

const DOCX_CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
</Types>`;

const DOCX_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

const DOCX_DOC_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
</Relationships>`;

const DOCX_STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr><w:sz w:val="22"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/><w:spacing w:before="240" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="40"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="1"/><w:spacing w:before="200" w:after="100"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="2"/><w:spacing w:before="160" w:after="80"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="3"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading5"><w:name w:val="heading 5"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="4"/></w:pPr><w:rPr><w:b/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading6"><w:name w:val="heading 6"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="5"/></w:pPr><w:rPr><w:b/><w:i/></w:rPr></w:style>
</w:styles>`;

const DOCX_NUMBERING = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/></w:lvl>
    <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="◦"/><w:lvlJc w:val="left"/></w:lvl>
    <w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="▪"/><w:lvlJc w:val="left"/></w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/></w:lvl>
    <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2."/><w:lvlJc w:val="left"/></w:lvl>
    <w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="lowerRoman"/><w:lvlText w:val="%3."/><w:lvlJc w:val="left"/></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`;

/** Build a `.docx` package for the given Markdown. */
export async function exportMarkdownDocx(markdown: string): Promise<Uint8Array> {
  const blocks = parseModel(markdown, new Map());
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${docxBlocksXml(blocks)}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`;
  const zip = new JSZip();
  zip.file("[Content_Types].xml", DOCX_CONTENT_TYPES);
  zip.file("_rels/.rels", DOCX_RELS);
  zip.file("word/document.xml", documentXml);
  zip.file("word/_rels/document.xml.rels", DOCX_DOC_RELS);
  zip.file("word/styles.xml", DOCX_STYLES);
  zip.file("word/numbering.xml", DOCX_NUMBERING);
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}
