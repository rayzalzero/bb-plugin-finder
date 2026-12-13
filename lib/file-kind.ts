/** Extension → language, for the editor's syntax mode and the file glyphs. */
const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  bash: "shell",
  c: "cpp",
  cc: "cpp",
  cfg: "ini",
  cjs: "javascript",
  clj: "clojure",
  conf: "ini",
  cpp: "cpp",
  cs: "csharp",
  css: "css",
  csv: "plaintext",
  cxx: "cpp",
  dart: "dart",
  diff: "diff",
  dockerfile: "dockerfile",
  env: "ini",
  ex: "elixir",
  exs: "elixir",
  go: "go",
  gradle: "groovy",
  groovy: "groovy",
  h: "cpp",
  hpp: "cpp",
  hs: "haskell",
  htm: "html",
  html: "html",
  ini: "ini",
  java: "java",
  js: "javascript",
  json: "json",
  json5: "json",
  jsonc: "json",
  jsx: "javascript",
  kt: "kotlin",
  kts: "kotlin",
  less: "less",
  log: "plaintext",
  lua: "lua",
  md: "markdown",
  markdown: "markdown",
  mjs: "javascript",
  mkd: "markdown",
  mm: "cpp",
  patch: "diff",
  php: "php",
  pl: "perl",
  properties: "properties",
  ps1: "powershell",
  py: "python",
  pyi: "python",
  r: "r",
  rb: "ruby",
  rs: "rust",
  sass: "sass",
  scala: "scala",
  scss: "scss",
  sh: "shell",
  sql: "sql",
  svelte: "html",
  swift: "swift",
  tf: "hcl",
  toml: "toml",
  ts: "typescript",
  tsx: "typescript",
  txt: "plaintext",
  vue: "html",
  xml: "xml",
  yaml: "yaml",
  yml: "yaml",
  zsh: "shell",
};

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown"]);
const HTML_EXTENSIONS = new Set(["html", "htm"]);
const OFFICE_SPREADSHEET_EDITABLE = new Set(["xlsx", "csv", "ods"]);
const OFFICE_SPREADSHEET_VIEWONLY = new Set(["xls", "xlsm"]);
const OFFICE_WORD = new Set(["docx", "dotx"]);
const OFFICE_POWERPOINT = new Set(["pptx", "pptm"]);
const OFFICE_PDF = new Set(["pdf"]);
const OFFICE_EPUB = new Set(["epub"]);
const OFFICE_ALL = new Set([
  ...OFFICE_SPREADSHEET_EDITABLE,
  ...OFFICE_SPREADSHEET_VIEWONLY,
  ...OFFICE_WORD,
  ...OFFICE_POWERPOINT,
  ...OFFICE_PDF,
  ...OFFICE_EPUB,
]);
export type OfficeKind =
  | "spreadsheet-editable"
  | "spreadsheet-viewonly"
  | "word"
  | "powerpoint"
  | "pdf"
  | "epub";
export function officeKindOf(path: string): OfficeKind | null {
  const ext = extensionOf(path);
  if (OFFICE_SPREADSHEET_EDITABLE.has(ext)) return "spreadsheet-editable";
  if (OFFICE_SPREADSHEET_VIEWONLY.has(ext)) return "spreadsheet-viewonly";
  if (OFFICE_WORD.has(ext)) return "word";
  if (OFFICE_POWERPOINT.has(ext)) return "powerpoint";
  if (OFFICE_PDF.has(ext)) return "pdf";
  if (OFFICE_EPUB.has(ext)) return "epub";
  return null;
}
export function isOfficePath(path: string): boolean {
  return OFFICE_ALL.has(extensionOf(path));
}
export function isSpreadsheetEditable(path: string): boolean {
  return OFFICE_SPREADSHEET_EDITABLE.has(extensionOf(path));
}

export function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return name.slice(dot + 1).toLowerCase();
}

export function languageForPath(path: string): string {
  return LANGUAGE_BY_EXTENSION[extensionOf(path)] ?? "plaintext";
}

/**
 * The extensions this plugin claims when BB opens a file — every one its editor
 * has a language for. This is what BB's `fileOpener` slot matches a file
 * against, so it stays derived from the same table that drives highlighting: an
 * extension the editor cannot read must never be claimed here.
 *
 * Markdown is included: a reference to a `.md` file in chat is exactly the case
 * that should land in this editor, and it opens straight in the editor with its
 * formatting drawn. BB still lets a user send any extension back to its own
 * preview under Settings → Files.
 */
export function openableExtensions(): string[] {
  // Office files have no CodeMirror language, but this pane renders them, so
  // the opener claims them too. Settings → Files still lets a user send any
  // extension back to BB's own preview.
  return [...Object.keys(LANGUAGE_BY_EXTENSION), ...OFFICE_ALL];
}

/** A short label for the editor's status strip. */
export function languageLabel(path: string): string {
  const language = languageForPath(path);
  return language === "plaintext" ? extensionOf(path).toUpperCase() || "Text" : language;
}

/**
 * `.mdx` is deliberately absent: it is JSX wearing markdown's extension, and a
 * CommonMark renderer either prints the components as literal text or drops
 * them — strictly worse than reading the source.
 */
export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXTENSIONS.has(extensionOf(path));
}

/**
 * HTML renders in a sandboxed iframe from its own text: scripts run, but in an
 * opaque origin with no access to BB, its cookies, the plugin's RPC, or storage
 * of its own — `localStorage`, `sessionStorage`, and `document.cookie` throw
 * `SecurityError` there, so a page that persists state on load breaks.
 * Relative assets do not resolve either: the document's base URL is the host
 * page, so `./style.css` asks BB's own origin and 404s.
 */
export function isHtmlPath(path: string): boolean {
  return HTML_EXTENSIONS.has(extensionOf(path));
}

/**
 * The mode a file opens in, before any stored request.
 *
 * Markdown opens in the **editor**, with its formatting drawn by
 * `lib/markdown-rich.ts`: reading it and fixing a typo are the same act, so
 * asking for a mode switch first is a click nobody wants. The rendered
 * read-only preview (Mermaid, tables) stays one toolbar click away. HTML still
 * opens as a preview because it cannot be edited as text meaningfully, and the
 * office families render in their own pane whatever the mode says.
 */
export function defaultFileViewMode(path: string): FileViewMode {
  return isMarkdownPath(path) ? "edit" : isHtmlPath(path) ? "preview" : "edit";
}

/** Files that open as a rendered preview, with the source one click away. */
export function isPreviewablePath(path: string): boolean {
  return isMarkdownPath(path) || isHtmlPath(path) || isOfficePath(path);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * BB's markdown renderer is its chat message renderer: it parses the whole
 * document and builds the entire element tree in one synchronous pass, with no
 * virtualization. A long README is tens of kilobytes, so a million characters
 * already allows an order of magnitude more than anything written to be read;
 * past it the parse blocks the surface long enough to look like a hang.
 *
 * Counted in characters, not bytes: the parse costs what the text costs, and
 * every caller has the text in hand.
 */
export const OFFICE_PREVIEW_MAX_BYTES = 15 * 1024 * 1024;
export const PDF_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
export const EPUB_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
export const MARKDOWN_PREVIEW_MAX_CHARS = 1024 * 1024;

export function canPreviewMarkdown(path: string, text: string): boolean {
  return isMarkdownPath(path) && text.length <= MARKDOWN_PREVIEW_MAX_CHARS;
}

/**
 * Measured in Chromium (the engine behind the pane) with a table-heavy generated
 * document, iframe load to `load` event: 250 KB 27 ms, 500 KB 83 ms, 1 MB 165 ms,
 * 2 MB 397 ms, 4 MB 875 ms, 8 MB 1.5 s. The cap is where a single preview stops
 * being worth the wait — not where copying the string does, since the text is
 * already in the tab either way.
 */
export const HTML_PREVIEW_MAX_CHARS = 8 * 1024 * 1024;

export function canPreviewHtml(path: string, text: string): boolean {
  return isHtmlPath(path) && text.length <= HTML_PREVIEW_MAX_CHARS;
}

export function canPreview(path: string, text: string): boolean {
  return canPreviewMarkdown(path, text) || canPreviewHtml(path, text);
}

/** What the pane shows: rendered markdown or HTML, the source viewer, or the editor. */
export type FileViewMode = "preview" | "read" | "edit";

/**
 * The mode a tab may hold, given the one asked for. `text` is what the tab
 * would render — the draft over the file — or null when it has no text: not
 * read yet, an image, a binary. Preview is the only mode with a precondition,
 * and a tab that fails it shows the source instead.
 */
export function allowedMode(
  requested: FileViewMode,
  path: string,
  text: string | null,
): FileViewMode {
  if (requested !== "preview") return requested;
  return text !== null && canPreview(path, text) ? "preview" : "read";
}
