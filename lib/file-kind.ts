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

/**
 * Office kinds this plugin renders in place of the text editor, modelled on
 * VS Code's Office Viewer: spreadsheets, Word documents, mind maps and Parquet
 * tables are editable in their own surface; slides, PDFs/eBooks, PSDs, fonts,
 * icon sets, image codecs, SVG previews and archives are renders over the
 * bytes (SVG keeps a source editor inside its viewer).
 *
 * One list drives the server's read enum (`readResultSchema`), the viewer
 * dispatch map (`OfficeViewer.tsx`) and `openableExtensions()`, so a new kind
 * added here is claimed, read and dispatched from one place.
 */
export const OFFICE_KINDS = [
  "sheet",
  "word",
  "slide",
  "pdf",
  "ebook",
  "parquet",
  "psd",
  "xmind",
  "font",
  "icns",
  "heic",
  "tiff",
  "svg",
  "archive",
] as const;

export type OfficeKind = (typeof OFFICE_KINDS)[number];

const SHEET_EXTENSIONS = new Set(["xlsx", "xlsm", "xls", "csv", "ods", "tsv"]);
const WORD_EXTENSIONS = new Set(["docx", "dotx"]);
const SLIDE_EXTENSIONS = new Set(["pptx", "pptm"]);
const PDF_EXTENSIONS = new Set(["pdf"]);
const EBOOK_EXTENSIONS = new Set(["epub"]);
const PARQUET_EXTENSIONS = new Set(["parquet"]);
const PSD_EXTENSIONS = new Set(["psd", "psb"]);
const XMIND_EXTENSIONS = new Set(["xmind"]);
const FONT_EXTENSIONS = new Set(["ttf", "otf", "woff", "woff2"]);
const ICNS_EXTENSIONS = new Set(["icns"]);
const HEIC_EXTENSIONS = new Set(["heic", "heif"]);
const TIFF_EXTENSIONS = new Set(["tif", "tiff"]);
const SVG_EXTENSIONS = new Set(["svg"]);
const ARCHIVE_EXTENSIONS = new Set(["zip", "jar", "vsix", "tar"]);

/**
 * The office kind a path belongs to, or null when it is not an office file.
 * One source of truth for both sides: the server decides how to read the file
 * from it, and the pane decides which viewer renders it.
 */
export function officeKindFor(path: string): OfficeKind | null {
  const extension = extensionOf(path);
  if (SHEET_EXTENSIONS.has(extension)) return "sheet";
  if (WORD_EXTENSIONS.has(extension)) return "word";
  if (SLIDE_EXTENSIONS.has(extension)) return "slide";
  if (PDF_EXTENSIONS.has(extension)) return "pdf";
  if (EBOOK_EXTENSIONS.has(extension)) return "ebook";
  if (PARQUET_EXTENSIONS.has(extension)) return "parquet";
  if (PSD_EXTENSIONS.has(extension)) return "psd";
  if (XMIND_EXTENSIONS.has(extension)) return "xmind";
  if (FONT_EXTENSIONS.has(extension)) return "font";
  if (ICNS_EXTENSIONS.has(extension)) return "icns";
  if (HEIC_EXTENSIONS.has(extension)) return "heic";
  if (TIFF_EXTENSIONS.has(extension)) return "tiff";
  if (SVG_EXTENSIONS.has(extension)) return "svg";
  if (ARCHIVE_EXTENSIONS.has(extension)) return "archive";
  return null;
}

export function isOfficePath(path: string): boolean {
  return officeKindFor(path) !== null;
}

/** A short label for the office kind, for the pane's status strip. */
export function officeLabel(kind: OfficeKind): string {
  switch (kind) {
    case "sheet":
      return "Spreadsheet";
    case "word":
      return "Word document";
    case "slide":
      return "Presentation";
    case "pdf":
      return "PDF";
    case "ebook":
      return "eBook";
    case "parquet":
      return "Parquet table";
    case "psd":
      return "Photoshop document";
    case "xmind":
      return "Mind map";
    case "font":
      return "Font";
    case "icns":
      return "ICNS icon set";
    case "heic":
      return "HEIC image";
    case "tiff":
      return "TIFF image";
    case "svg":
      return "SVG image";
    case "archive":
      return "Archive";
  }
}

/** Every extension the office viewers claim. */
export function officeExtensions(): string[] {
  return [
    ...SHEET_EXTENSIONS,
    ...WORD_EXTENSIONS,
    ...SLIDE_EXTENSIONS,
    ...PDF_EXTENSIONS,
    ...EBOOK_EXTENSIONS,
    ...PARQUET_EXTENSIONS,
    ...PSD_EXTENSIONS,
    ...XMIND_EXTENSIONS,
    ...FONT_EXTENSIONS,
    ...ICNS_EXTENSIONS,
    ...HEIC_EXTENSIONS,
    ...TIFF_EXTENSIONS,
    ...SVG_EXTENSIONS,
    ...ARCHIVE_EXTENSIONS,
  ];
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
 * has a language for, plus every extension an office viewer renders. This is
 * what BB's `fileOpener` slot matches a file against, so it stays derived from
 * the tables that drive highlighting and rendering: an extension neither the
 * editor nor an office viewer can open must never be claimed here.
 *
 * Markdown is included: a reference to a `.md` file in chat is exactly the case
 * that should land in this editor, and it opens straight in the editor with its
 * formatting drawn. BB still lets a user send any extension back to its own
 * preview under Settings → Files.
 */
export function openableExtensions(): string[] {
  const extensions = new Set(Object.keys(LANGUAGE_BY_EXTENSION));
  for (const extension of officeExtensions()) extensions.add(extension);
  return [...extensions];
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
 * Markdown opens in **preview**, and that preview is itself the editor when
 * the file is editable: the rendered document is where the caret goes, with
 * the block under it expanding to its markers (live Markdown). The CodeMirror
 * editor remains one toggle away for source-level work, and HTML still opens
 * as a preview because it cannot be edited as text meaningfully.
 */
export function defaultFileViewMode(path: string): FileViewMode {
  return isMarkdownPath(path) || isHtmlPath(path) ? "preview" : "edit";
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
