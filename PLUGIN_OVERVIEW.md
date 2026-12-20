Browse, edit, and save the files of a project, environment, or thread workspace
without leaving BB.

## What you get

- A **Finder** page in the sidebar with a workspace picker, and a **Finder**
  tab beside every thread, toggled by the folder button in the thread header.
- A file tree with a dotfile toggle, a path filter, expand/collapse all,
  refresh, new file, new folder, upload, rename, and delete. Right-click a row
  for the same actions plus copy-path.
- An **Outline** under the tree: the symbol tree of the file in front — classes,
  functions, methods, headings, keys — read from the same grammar the editor
  highlights with. Clicking a symbol puts the caret on it, and the panel's
  height is resizable and remembered.
- **Uncommitted changes**, read from git: a status letter on each changed file
  in the tree, a count on every folder that holds one, and one list of the whole
  change set. A click opens that file's diff, unified or side by side, and the
  layout you pick is remembered.
- Search in files: reads file contents across the whole workspace or one
  folder, with match case, regexp, and whole-word toggles. Results group under
  a sticky file header and a hit opens the file at its line.
- A CodeMirror editor with syntax highlighting in your BB code theme, find in
  file, go to line, multi-cursor, and code folding.
- **Rich markdown editing**: edit a `.md` file with its formatting drawn —
  headings, bold, italic, strikethrough, inline code, links, quotes, fenced code
  and rules — instead of the markup around it. A markdown file reads as a
  document, the way VSCodium's markdown editor draws it: heading levels are
  labelled `H1`–`H6` in the gutter (no line numbers on prose), headings get the
  Vditor type scale with a rule under H1/H2, and the active-line band is gone.
  A formatting toolbar handles the syntax for you: paragraph style, bold,
  italic, strikethrough, inline code, bullet/numbered/task list, quote, code
  block, link and divider, each with its keyboard shortcut. Only the element
  the caret is inside shows its source, so the rest keeps its formatting while
  a marker is fixed, and one toolbar toggle (remembered) returns the whole file
  to plain source. A `mermaid` fence draws as its diagram — clicking it puts
  the caret in the source. Tables and raw HTML stay as source.
- **Automatic file reloading**: Open files detect changes made on disk by agents
  or external tools, seamlessly refreshing clean tabs while preserving your caret
  and scroll position. Dirty tabs with unsaved edits flag a conflict notice
  instead of clobbering your work.
- **Auto-save** (off by default) and a **line-wrap** toggle, both remembered
  between sessions.
- A markdown file that opens **straight in preview — and that preview is
  editable**: click the rendered text, heading, table or **Mermaid** diagram
  and type; the block you are editing expands to its markers while the rest
  stays rendered. The CodeMirror source editor is one toggle away.
- An **HTML preview** for `.html`/`.htm`: the page renders in a sandboxed iframe,
  so a generated report or a demo runs its own scripts, forms, and dialogs while
  staying out of the editor, the workspace, and BB.
- **Office documents open in their own viewer**, modelled on VS Code's Office
  Viewer. Spreadsheets (`.xlsx`, `.xlsm`, `.xls`, `.csv`, `.ods`, `.tsv`) open
  as an editable grid — cell editing, formulas, sheet tabs, undo — that keeps
  cell styles, merged cells, freeze panes, auto-filter, sort state, data
  validation, protection, images, hyperlinks, and macros (`.xlsm`) on save, and
  offers find/replace plus "Save a copy" to xlsx, xlsm, xls, ods, csv, or tsv.
  CSV decoding detects UTF-8, UTF-16, GBK, and Shift-JIS, with a selector to
  re-read the bytes in another encoding. Word documents (`.docx`, `.dotx`) open
  as a WYSIWYG editor, both saving back through the same conflict-guarded write
  as text. PowerPoint (`.pptx`, `.pptm`), PDF, and eBook (`.epub`) render
  slide-by-slide, page-by-page, and paginated.
- **More file kinds, each in its own viewer**: Parquet tables (paged, editable
  cells written back with hyparquet-writer), Photoshop documents (composite and
  layer tree), XMind mind maps (editable on mind-elixir and written back to the
  `.xmind` container), TTF/OTF/WOFF fonts (specimen, metrics, searchable glyph
  browser), macOS `.icns` icon sets, HEIC/HEIF and TIFF images, SVG with
  zoom/pan plus a source tab, and archives (`.zip`, `.jar`, `.vsix`, `.tar`)
  with a listing, entry preview, and **Extract** that writes selected entries
  into the workspace beside the archive. Every viewer is a lazy chunk, so
  nothing weighs on files that do not need it.
- **Markdown, beyond the basics**: front matter renders as a metadata card,
  GitHub-style callouts (`> [!NOTE]`, `[!TIP]`, `[!WARNING]`, …) read as coloured
  blocks, math renders with KaTeX, `mermaid` fences draw their diagram, and a
  pasted or dropped image is uploaded beside the document and linked into it.
  **Export** writes the current draft as a standalone HTML file (with rendered
  diagrams and math) or a Word `.docx`. A **Read aloud** button speaks the
  document through the browser's speech engine.
- Copy the file's contents or its path in one click.
- **Add a file, or just the selected lines, to the prompt**: it becomes an `@`
  mention whose contents are resolved when the message is sent, so the agent
  reads the file — or exactly those lines — as they are then. Select lines in
  the editor and the toolbar button narrows to that range; Mod-Alt-A does the
  same from the keyboard.
- File references BB opens from chat render in this editor instead of BB's
  read-only preview, with line targeting, find, edit, and save. Markdown keeps
  BB's preview.

## How it works

The plugin resolves a workspace to a directory and a machine, then reads and
writes through BB's host-aware file API, so a workspace on another machine
works the same way. Paths are confined to the workspace root.

Every save carries the hash the edit was based on. If an agent changed the file
while you were typing, the save stops with a conflict notice and offers Reload
or Save again rather than overwriting the agent's work. When a file is not being
edited, changes made externally on disk reload automatically into the active tab
without disturbing your cursor or scroll position.

A write from anywhere, another tab, another device, or the plugin's CLI,
refreshes every open tree over realtime.

## For agents

The bundled skill teaches an agent to resolve the workspace with `bb finder
root` before touching paths, list it with `bb finder tree`, and read a file with
`bb finder read <path>`. That matters because the workspace is not always on the
machine the agent runs on.
