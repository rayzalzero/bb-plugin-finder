# bb-plugin-finder

A VS Code-style file browser for BB. It browses the workspace behind a project,
an environment, or a thread: a file tree, a CodeMirror editor with find,
go-to-line, line wrap, auto-save, and rich (WYSIWYG) markdown editing, a markdown
preview that renders Mermaid diagrams, and an "add this file, or the lines
selected in it, to the prompt" action that attaches them as agent-visible
context.

## Preview

The screenshots below come from a throwaway project, `notes-app`: a small Hono
service with a React client, picked because it has folders, a `.github`
directory, a Mermaid diagram, and a mention-worthy file name.

![The Finder page: workspace picker, file tree, and the editor showing src/server.ts](docs/screenshots/overview.png)

Search in files reads every file under the chosen scope. Hits group under a
sticky file header and a click opens the file at its line:

![Search in files for "retry": 16 matches in 5 files, grouped by file](docs/screenshots/search-in-files.png)

Markdown opens **in preview**, and that preview is live when the file is
editable: click the rendered text and edit it there — the block under the caret
expands to its markers, the rest stays rendered. The toolbar toggle still opens
the CodeMirror source editor for line-level work:

![The markdown preview rendering a Mermaid flowchart](docs/screenshots/markdown-preview.png)

The editor a markdown file opens in: formatting drawn in place, formatting
toolbar above it, the same document underneath — markers hidden by decorations
over the CodeMirror text, so a save still writes exactly what was typed:

![Rich markdown editing: a formatting toolbar above the rendered document](docs/screenshots/rich-markdown.png)

Only the element being edited shows its source — the rest of the line keeps its
formatting — so a mistyped marker is fixed in place instead of requiring a mode
switch:

![Selecting the word database inside a strikethrough brings its ~~ markers back](docs/screenshots/rich-markdown-reveal.png)

The same explorer sits beside a thread, pinned to that thread's workspace:

![The Finder tab beside a thread, editing src/server.ts](docs/screenshots/thread-panel.png)

`@` in any composer lists workspace files; the pill carries the path, and the
contents are read when the message is sent:

![The @ mention menu: typing @src/store offers src/store.ts from the Finder provider](docs/screenshots/at-mention.png)

## What it looks like

- A **Finder** page in the sidebar (`app.slots.navPanel`), routed at
  `/plugins/finder/files/<scopeKind>/<scopeId>/<path>` so a workspace and
  the file open in it are both linkable and survive back/forward.
- A **Finder** tab beside any thread (`app.slots.threadPanelAction`),
  pinned to that thread's own workspace — the files the agent is editing — plus
  a folder button in the thread header's action row
  (`app.slots.experimental_threadHeaderAction`) that toggles that panel: first
  click opens it, second click closes the panel. The close uses the host's own
  hide control, so the whole panel goes away — including any other tabs open in
  it — and reopening later brings all of them back. Any other state — no tab
  yet, the panel hidden with Ctrl+J, or another panel tab in front — opens: the
  host focuses the tab that is already there instead of duplicating it. The left
  sidebar is never touched.
- An `@`-mention provider, so any composer can reference a workspace file by
  path — or a line range from it — and have its contents resolved fresh at send
  time.

## Features


| Feature                                                               | Where                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List every file of a chosen project, environment, or thread workspace | Tree pane; the workspace picker in the page header                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Filter the tree by path                                               | Tree header — narrows the tree to matching paths. Matching folders open by default and still fold individually, and expand/collapse all work while a filter is active; changing the query opens the matches again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Auto-save on edit                                                     | Toolbar toggle (persisted); writes 1.2 s after typing stops. A conflict or a failed write stops the timer and waits for the user's Reload / Save again / Retry                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Line wrap on/off                                                      | Toolbar toggle (persisted)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Find in file                                                          | Toolbar button or Mod-F — CodeMirror's panel, with match case, regex, whole word, and replace                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Go to line                                                            | Toolbar button                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Markdown preview, live-editable                                       | Default view for`.md`/`.markdown`: the rendered document itself takes the caret (Vditor IR mode) — click a paragraph, heading, list item, table cell or `mermaid` fence and edit it in place; the block expands to its markers while you type. The toolbar toggle switches to the CodeMirror source editor and back; uneditable/oversized files keep BB's read-only renderer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Rich markdown editing (WYSIWYG)                                       | In the editor,`.md`/`.markdown` files draw their formatting — headings, bold/italic/strikethrough, inline code, links, quotes, code blocks, rules — instead of the `#`/`**`/backticks around it. The document reads as WYSIWYG prose: heading levels labelled `H1`–`H6` in the gutter instead of line numbers, the Vditor type scale (H1 1.75em, H2 1.55em) with a rule under H1/H2, no active-line band. A formatting toolbar (paragraph style, bold, italic, strikethrough, inline code, bullet/numbered/task list, quote, code block, link, divider) edits that Markdown for you. Only the element the caret is inside shows its source, so the rest of the document stays rendered while you fix a marker; a `mermaid` fence draws as its diagram — clicking it (or moving the caret into the block) reveals the source to edit; the toolbar toggle (persisted) returns the whole file to plain source |
| HTML preview                                                          | Default view for`.html`/`.htm`: the file renders in a sandboxed iframe, so its scripts, forms and dialogs work while the page stays away from the editor, the workspace, and BB. The toolbar toggle switches to the source and back                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Office documents                                                      | `.xlsx`/`.xlsm`/`.xls`/`.csv`/`.ods` open as an editable spreadsheet grid — cell editing, formulas with a formula bar, sheet tabs, undo/redo, copy and paste of ranges, merged cells; `.docx`/`.dotx` open as a WYSIWYG Word editor; `.pptx`/`.pptm`, `.pdf`, and `.epub` render slide-by-slide, page-by-page, and paginated. Modelled on VS Code's Office Viewer. Excel and Word save back through the same compare-and-swap write a text edit uses; every viewer is a lazy chunk, so nothing weighs on files that do not need it                                                                                                                                                                                                                                                                                                                                                                            |
| Copy file contents                                                    | Toolbar button                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Copy file path                                                        | Toolbar button and tree context menu                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Open a code reference from chat in Finder's editor                    | Any file reference BB opens (a chat link such as`SingleWAValidationEngine.java:61`, the environment diff panel) renders in this plugin's editor instead of BB's read-only preview — with line targeting, find, edit, and save. Settings → Files controls it per extension: *Automatic* picks this opener, *Built-in preview* switches back. Markdown stays with BB's preview                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| New file / new folder                                                 | Tree footer and context menu                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Upload files                                                          | Tree footer and context menu                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Search inside files                                                   | Tree header — reads file contents under the whole workspace or one folder (chosen from a scope menu), with match case, regexp, and whole word; results group under a sticky file header, the list scrolls, and a hit opens the file at its line. Each file folds away individually, with collapse-all and expand-all in the summary row; folds are keyed by path, so refining the query keeps the same files folded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Refresh folder                                                        | Tree footer and page header                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Collapse / expand all                                                 | Tree footer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Outline (symbol tree) of the file in front                            | Panel under the tree, toggled in the tree footer. Derived from the same grammar the editor highlights with, so it lists classes, interfaces, enums, types, namespaces, functions, methods, properties, variables, constants, markdown headings, JSON/YAML keys, TOML sections, HTML/XML elements, CSS rules, and SQL tables/views/functions; a click puts the caret on the declaration. Nesting follows the symbols, a file with no grammar shows no list, and the parse is capped (512 KB, 400 symbols) so it never blocks typing. The panel is resizable: drag its top edge, or focus that edge and press Up/Down; the height is remembered, and the tree always keeps at least 30% of the sidebar                                                                                                                                                                                                           |
| Uncommitted changes                                                   | Tree badges plus a change list. Every changed file shows a status letter (`M`/`A`/`D`/`R`/`C`/`T`, `?` for untracked) and every folder that holds one shows a count. The tree footer's `N changes` button opens the whole change set in one scroll; a click there, or "View changes" in a file's context menu, opens that file's diff — unified or side by side, remembered between sessions. Reads git through BB's environment diff API, so it needs a thread or environment workspace; a project checkout has no environment to diff                                                                                                                                                                                                                                                                                                                                                                       |
| Toggle the file editor                                                | Page header                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Toggle the file tree                                                  | Page header                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Select a file as prompt context                                       | Toolbar button, right-click in the pane, or`@` in any composer. Select lines in the editor and the same button attaches only that range; Mod-Alt-A does it from the keyboard. In a markdown preview, selecting the rendered text does the same — the selection maps back to the source lines it came from. The mention is resolved at send time, so the agent reads the file — or those lines — as they are then                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Markdown opens editable                                               | Any`.md`/`.markdown` file, the first time it is opened: the live preview is the default view, so it is readable and editable at once                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

## Reopening the panel

The host unmounts a panel tab whenever it stops being the front tab, so the
Finder remembers what it was showing, per workspace, in `localStorage`:

- the folders left expanded, the file in front, every open tab, and the
  directory that New file, New folder, and Upload target;
- text typed but not yet saved. A draft outlives a panel close, a tab switch,
  and a page reload, and is discarded by Save, Reload from disk, or closing the
  tab. Saving the file writes the text and retires the draft in one step.

Contents are deliberately *not* remembered — only paths. A file may well have
changed while the panel was shut, so restored tabs re-read from disk. A path
that no longer exists shows its error on the tab rather than silently vanishing.

State is keyed by workspace identity (`thread:<id>`, `environment:<id>`,
`project:<id>`), so a thread's worktree and the project checkout it came from
keep separate histories.

## Layout

- `server.ts` — the backend: scope resolution (thread → environment → project),
  the workspace listing, file read/write with compare-and-swap, create, rename,
  delete, upload, git status and per-file diffs, the mention provider, and a
  `bb finder` CLI.
- `app.tsx` — the frontend entry: the nav panel, the thread tab
  (`experimental_tab`), the header toggle, and the `fileOpener` registration
  that routes BB's file opens to `FileOpenerTab`.
- `components/` — `Workspace` (the shell and layout), `Explorer` (the tree and
  its context menu), `OutlinePanel` (the symbol tree of the file in front),
  `ChangesList` (the uncommitted change set), `DiffView` (one file's diff, in
  unified or split layout), `CodeEditor` (CodeMirror), `FileView` (toolbar and
  panes), `FileOpenerTab` (the same editor as a BB file tab, for file references
  opened from chat and elsewhere), `FilePaneChrome` (the toolbar/notice/empty-pane
  pieces both panes share), `WorkspacePicker`, and the state hooks.
- `components/office/` — the office viewers, one lazy chunk each: `OfficeViewer`
  (the dispatcher and the handle contract the pane flushes on save),
  `SheetViewer` (a virtualized spreadsheet grid over SheetJS), `WordViewer` (the
  DOCX WYSIWYG editor), `SlideViewer` (pptx on a canvas), `PdfViewer` (pdf.js),
  and `EpubViewer` (epub.js).
- `lib/` — path arithmetic, tree building/filtering/fuzzy ranking, content-search
  matching, the outline extractor (`lib/outline.ts`, which reads CodeMirror's
  syntax tree per language), the rich-markdown decoration layer
  (`lib/markdown-rich.ts`, which reads that same tree), the unified-patch
  splitter (`lib/diff-parse.ts`),
  the git change presentation (`lib/git-status.ts`), language detection, the
  BB-code-theme → CodeMirror theme bridge, route parsing, the editor preferences
  (`lib/prefs.ts`) shared between the panel and BB's file tab, and the
  per-workspace memory of what the panel was showing.
- `skills/finder/SKILL.md` — how an agent should use `bb finder`.

## How it reads and writes

The plugin resolves a workspace to a directory and a host, then goes through
`bb.sdk.files`, which is the SDK's host-aware, root-confined, compare-and-swap
file API. Consequences worth knowing:

- A workspace on another machine works; the plugin never touches the local disk
  for a remote root. A **local** root is walked with `node:fs` instead, because
  BB's own recursive listing filters out dependency directories and the plugin
  wants its own configurable exclusion list.
- Every write carries the `sha256` the edit was based on. If an agent changed
  the file underneath you, the save stops with a conflict notice and offers
  Reload or Save again, rather than clobbering the agent's work.
- Office files round-trip as base64 (`.csv` as text): the viewer owns the
  document model, a save flushes its serialization through the same
  compare-and-swap write a text edit uses, and an external change reloads a
  clean tab the same way.
- Paths are confined to the workspace root: a `..` segment or an absolute path
  is refused before it reaches the host.
- The tree refreshes over the plugin's own realtime signal, so a write from
  another tab, another client, or the CLI updates every open tree. A signal
  names the workspace it came from, so a change in one workspace never re-lists
  another.
- The `@`-mention menu reuses one workspace listing for a short window rather
  than re-walking the tree on every keystroke; a write drops that cache.

## Settings


| Setting               | Default                                             | Effect                                                                                                                    |
| --------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `excludedDirectories` | `node_modules`, `.git`, `vendor`, `target`, `.venv` | Directory names (one per line) the listing skips at any depth. A name with a`/` is ignored — only basenames are matched. |

Set it with `bb plugin config finder set excludedDirectories $'node_modules\n.git'`.

## CLI


| Command                                | Effect                                                |
| -------------------------------------- | ----------------------------------------------------- |
| `bb finder root`                       | Print the resolved workspace root and its machine.    |
| `bb finder tree [--all] [--limit <n>]` | List the workspace tree.`--all` includes dotfiles.    |
| `bb finder read <path>`                | Print a workspace-relative file, truncated at 512 KB. |

## Known limits

- A remote workspace's listing cannot include dotfiles: BB's `files.listPaths`
  drops them on the daemon side, so the `.files` toggle only has an effect for a
  workspace on the machine running BB.
- The listing is capped at 40,000 entries locally and 10,000 remotely; the page
  says so when it truncates.
- Text over 4 MB opens read-only, and inline image previews stop at 2 MB.
- Office files open up to 16 MB; past that the pane says so. In the spreadsheet
  grid a formula shows itself until Excel recalculates it (the pane has no
  calculation engine), and basic formatting survives a round trip while charts,
  images, and pivot tables do not — the trade VS Code's Office Viewer makes
  too. PowerPoint, PDF, and eBook are read-only renders, and pdf.js parses on
  the main thread, so a very large PDF can pause the pane while it loads.
- Markdown preview is refused past 1,000,000 characters, because the host
  renderer parses the whole document synchronously. Such a file opens in the
  source view instead, and the toolbar's mode button takes it to the editor.
- HTML preview runs the page in an opaque origin. Scripts, forms, and dialogs
  work, but the page cannot use `localStorage`, `sessionStorage`, or cookies
  (each throws `SecurityError`), cannot read BB's state or call its API or this
  plugin's RPC, and cannot load CSS, images, or scripts sitting next to the file:
  a relative `src` resolves against BB's own origin instead of the workspace.
  A page that persists state on load renders broken. HTML preview is refused past
  8 MB, where one render already costs about 1.5 s.
- Content search reads at most 2,000 files, returns at most 500 matches, and
  skips files over 2 MB. It says "partial, refine the search" when it stops
  early. Binary extensions are never decoded; `.docx`/`.xlsx`/`.pptx` are
  skipped too, because decoding one as text would report matches inside a file
  Finder cannot actually read.
- `bb finder read` prints at most 512 KB and says so; BB rejects a plugin
  command whose output passes 1 MiB.

## Development

```sh
npm install
npm run typecheck
npm run build
bb plugin install .
bb plugin dev        # rebuild + reload on save
```
