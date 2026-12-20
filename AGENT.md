# AGENT.md — bb-plugin-finder

Instructions for an agent working in this repository. Read this before changing
code, and follow it over generic habits.

## What this project is

A BB plugin (`bb-plugin-finder`, marketplace id **finder**) that browses, edits,
and previews the files of a workspace behind a project, an environment, or a
thread — code, markdown, HTML, images, and office documents (spreadsheets,
Word, slides, PDF, eBook, Parquet, PSD, XMind, fonts, ICNS, HEIC, TIFF, SVG,
archives) in viewers modelled on VS Code's Office Viewer. It registers four
frontend surfaces and one CLI command, and reads and
writes files through BB's host-aware file API so a workspace on another machine
behaves like a local one.

## Layout

| Path | Holds |
| --- | --- |
| `server.ts` | The backend: scope resolution (thread → environment → project), the RPC contract, listing, read/write with compare-and-swap, create/rename/remove/upload, content search, the `@`-mention provider, the `bb finder` CLI, and the `excludedDirectories` setting. |
| `app.tsx` | The frontend entry: `navPanel` (the Finder page), `threadPanelAction` (the Finder tab beside a thread), `experimental_threadHeaderAction` (the folder toggle), and `fileOpener` (routes BB file references into `FileOpenerTab`). |
| `components/` | `Workspace` is the shell and layout. `Explorer` is the tree and its context menu. `OutlinePanel` is the symbol tree under it. `ChangesList` is the uncommitted change set and `DiffView` one file's diff (unified or split). `FilePane`/`FileView`/`FileOpenerTab` render a file; `CodeEditor` is CodeMirror; `MarkdownToolbar` is the markdown formatting row; `FilePaneChrome` holds the shared toolbar/notice/empty-pane pieces. The `use-*` files are the state hooks. |
| `components/office/` | The office viewers, one lazy chunk each: `OfficeViewer` is the dispatcher and defines the handle contract the pane flushes on save; `SheetViewer` is a virtualized spreadsheet grid with an ExcelJS write-back model; `WordViewer` wraps the DOCX WYSIWYG editor; `SlideViewer`, `PdfViewer`, and `EpubViewer` are read-only renders (pptx on a canvas, pdf.js, epub.js); `ParquetViewer`, `PsdViewer`, `XmindViewer`, `FontViewer`, `IcnsViewer`, `HeicViewer`, `TiffViewer`, `SvgViewer`, and `ArchiveViewer` cover the remaining kinds. |
| `lib/` | Pure helpers: path arithmetic (`relpath`, `paths`), tree building and filtering (`tree`), content-search matching (`search`), language detection (`file-kind`), the language→CodeMirror extension map (`editor-language`), the theme bridge (`editor-theme`), the outline extractor (`outline`), the rich-markdown decoration layer (`markdown-rich`), markdown formatting commands and their toolbar state (`markdown-format`), spreadsheet parsing/writing (`sheet-format`, `sheet-metrics`, `xlsx-io`, `xlsx-sort-state`, `csv-encoding`), binary parsers (`icns`, `tar`), markdown HTML/DOCX export (`markdown-export`), downloads (`download`), the unified-patch splitter (`diff-parse`), the git change presentation (`git-status`), route parsing (`route`), editor preferences (`prefs`), and per-workspace memory (`workspace-state`). |
| `skills/finder/SKILL.md` | The bundled agent skill: how an agent should call `bb finder` before touching workspace paths. |
| `PLUGIN_OVERVIEW.md` | The marketplace long-form description. The store shows it verbatim, so treat it as a product surface, not as notes. |

## Invariants

Break one of these and the plugin is wrong, however well the code reads.

1. **Every path is workspace-relative and root-confined.** A `..` segment or an
   absolute path is refused before it reaches the host. Only `resolveWithinRoot`
   and the `lib/relpath` helpers do this arithmetic.
2. **Every write carries the `sha256` it was based on.** A save without the
   guard overwrites whatever an agent wrote in the meantime. `expectedSha256:
   null` is not accepted by the contract — BB reads it as create-only.
3. **One workspace identity, never a path, keys remembered state.** State is
   stored under `<kind>:<id>` in `localStorage`, so a thread worktree and its
   project checkout keep separate histories.
4. **The editor's language comes from one table.** `lib/file-kind.ts` maps
   extensions to languages; `lib/editor-language.ts` maps those to CodeMirror
   extensions; `openableExtensions()` derives from that table plus the office
   extension sets. A file neither the editor nor an office viewer can open must
   never be claimed by the `fileOpener` slot.
5. **The outline and the highlighting read the same syntax tree.** Never
   re-parse with a second parser or a regex — `lib/outline.ts` walks the tree the
   editor already builds.
6. **Realtime signals are scoped.** `CHANGED_CHANNEL` carries the workspace it
   came from, so a write in one workspace never re-lists another.
7. **A host may unmount the panel at any time.** Anything a user would notice
   losing — expanded folders, the file in front, drafts, the outline's height,
   the diff layout — belongs in `lib/prefs.ts` or `lib/workspace-state.ts`, not
   in React state alone.
8. **Git is read through BB's environment diff API, never by shelling out.**
   `bb.sdk.environments.diffFiles`/`diffPatch` are keyed by `environmentId`, so
   a scope that resolved to a project checkout (`environmentId: null`) has no
   diff. That is the SDK's boundary, not a missing feature: return `not_git`
   rather than walking `.git` by hand.
9. **A change set can be large, so a patch is fetched per file.** `diffFiles`
   only preloads patches while the change set is small — 388 changed files
   arrive with an empty `patches` array. Anything that renders a diff must go
   through `gitFileDiff` for the one path it shows.
10. **An office tab saves like a text tab.** The viewer owns the document model
    and serializes it on demand; the tab's draft is that serialization (base64
    for a binary office file, text for `.csv`), and a save flushes the viewer
    before writing so the bytes are the edit on screen. The compare-and-swap
    hash, the conflict notice, and the auto-reload of a clean tab all come from
    the text pipeline — do not fork them for office files.
11. **Every `dist/chunks/*.js` name must match `[A-Za-z0-9_-]+\.js`.** BB's plugin
   bundle validator rejects a chunk whose name contains a dot, and then loads
   the plugin with **no frontend at all** (no nav panel, no file opener) while
   the server keeps running — a silent failure that looks like a broken
   install. A dynamic import of a package whose entry file is dotted
   (`jszip`'s `dist/jszip.min.js` → `jszip.min-XXXX.js`) hits this; `scripts/prepare-jszip.mjs`
   (wired as `prebuild` and `postinstall`) remaps the bare `jszip` specifier to
   the dotless build instead. Verify with
   `curl -s localhost:3000/api/v1/plugins | jq '.plugins[] | select(.id=="finder") | .app'`
   — `bundle` must not be null.
12. **Live preview is Vditor IR; CodeMirror rich markdown is decoration only.**
    Markdown opens in preview, and an editable preview mounts
    `components/LiveMarkdownEditor.tsx` (Vditor, `mode: "ir"`): the rendered
    document takes the caret and the block under it expands to its markers,
    while `input` serializes back to the same tab draft/save path as text.
    Vditor's parser/icons/i18n/KaTeX/highlight/Mermaid assets are vendored
    under `vendor/` and served only through the closed map in `server.ts`
    (`/api/v1/plugins/finder/http/vditor/...`); refresh them with
    `scripts/copy-vendor-assets.mjs` (also wired into `prebuild`). Never point
    Vditor at a public CDN from a local checkout. The CodeMirror rich layer in
    `lib/markdown-rich.ts` remains the source-editor view and follows the next
    rule. Two asset facts worth remembering: Mermaid must be copied from
    `vditor/dist/js/mermaid` (v11.6.0 — the build `mermaidRender` pins with
    `?v=11.6.0` and drives through the `mermaid` global), not the standalone
    `mermaid` package (v12), whose global/config differ; and the live editor
    keeps Vditor's own IR toolbar plus `:emoji:` hints, so `vendor/vditor-emoji`
    is on the closed map too (`/vditor/images/emoji/...` and the
    `dist/images/emoji/...` alias). The toolbar omits entries whose panels
    leave the closed map (`code-theme`, `content-theme`, `export`, `devtools`,
    `info`, `help`) and `edit-mode`/`both` (the pane owns the source toggle).
13. **Rich markdown is decoration only.** The layer in `lib/markdown-rich.ts`
    never dispatches a transaction and never rewrites text, so the draft, the
    save guard, undo history, and the outline stay the ones the editor already
    had. A rendered marker is a `Decoration.replace` over text that is still
    there; anything that would change the document belongs in an edit command,
    not in a renderer. A block-level decoration cannot be supplied by a view
    plugin, so fence and setext lines are hidden inline and collapsed by CSS
    instead of removed. The formatting toolbar follows the same rule: its buttons
    dispatch ordinary text edits (`lib/markdown-format.ts`), not a rich-text
    model, so no round-trip serializer can reformat a file on save. The mermaid
    fence is the one widget that replaces text: the diagram takes the fence
    line's range while the caret is away — a view-plugin replacement may not
    span line breaks — and the block's other lines collapse; the diagram's click
    dispatches the caret into the source, so the reveal rule holds. mermaid
    loads with the first mermaid fence (a lazy chunk), and its palette follows
    the editor's painted background. The heading gutter (`markdownHeadingGutter`,
    in `lib/markdown-rich.ts`) replaces line numbers while rich markdown is on:
    a `lineNumbers({ formatNumber })` that returns `H1`–`H6` on heading lines
    and nothing elsewhere — and must return "" for the out-of-range line the
    gutter measures its width with, since `doc.line` throws there and takes the
    whole gutter down. A heading keeps its `cm-md-h*` class while edited; only
    its `#` markers are revealed.

14. **Markdown export is client-side; archive extraction goes through one RPC.**
    "Export as HTML/DOCX" builds the file in the browser from the current draft
    (`lib/markdown-export.ts`: `marked` + KaTeX inline + Mermaid rendered to SVG
    for HTML, a small OOXML package with JSZip for DOCX) and hands it to a blob
    download — no server round-trip, no Chromium. Archive extraction never writes
    from the viewer: `ArchiveViewer` sends selected entries' base64 through the
    `extractArchive` RPC, which normalizes every relative path, refuses `..` and
    absolute segments, writes with `createParents`, and publishes one structure
    change for the workspace.
15. **Live-editor callouts are attribute-only decoration.** Vditor's bundled
    Lute has no callout node, so `> [!NOTE]` stays an ordinary blockquote whose
    text is unchanged. `LiveMarkdownEditor` adds a `data-callout` attribute via a
    coalesced `MutationObserver`; the visible label is a CSS pseudo-element, so
    the DOM that `VditorIRDOM2Md` serializes back never carries synthetic text.

## Budgets and caps

These exist because the surface would otherwise hang; do not raise one without
measuring the cost.

| Constant | Where | Why |
| --- | --- | --- |
| `LOCAL_ENTRY_LIMIT` / `REMOTE_ENTRY_LIMIT` | `server.ts` | BB's own recursive listing stops at 10k; a local walk gets 40k. The page says when it truncated. |
| `MAX_EDITABLE_BYTES` | `server.ts` | Text past 4 MB opens read-only. |
| `MAX_INLINE_IMAGE_BYTES` | `server.ts` | Inline images round-trip as base64 over RPC. |
| `MAX_OFFICE_BYTES` | `server.ts` | Office binaries round-trip as base64 over RPC like images, but a deck or an image-heavy document is legitimately far larger; past 16 MB the pane says so instead of transferring what the parser would barely survive. Every `OfficeKind` (spreadsheets, Parquet, PSD, XMind, fonts, ICNS, HEIC, TIFF, SVG, archives) is read through this same cap. |
| `MAX_ROWS` / `MAX_COLS` | `lib/sheet-metrics.ts` | The sheet viewer's virtual grid caps at 200k rows and 10k columns; larger ranges are not indexed. |
| `MAX_LISTED_ENTRIES` / `EXTRACT_BATCH_BYTES` | `components/office/ArchiveViewer.tsx` | Archive listing stops at 5,000 entries (and says so); extraction sends at most 4 MB of base64 per `extractArchive` call. |
| `PAGE_SIZE` | `components/office/ParquetViewer.tsx` | A Parquet table renders 100 rows at a time; the whole column set is read eagerly by hyparquet. |
| `MAX_GLYPHS` | `components/office/FontViewer.tsx` | The glyph grid draws at most the first 1,200 glyphs in canvas cells so a CJK font does not allocate tens of thousands of canvases. |
| `SEARCH_MAX_FILES` / `SEARCH_MAX_MATCHES` / `SEARCH_MAX_FILE_BYTES` | `server.ts` | A content search is bounded three ways and reports when it stopped early. |
| `CLI_READ_MAX_BYTES` | `server.ts` | BB rejects a plugin command whose output passes 1 MiB. |
| `MARKDOWN_PREVIEW_MAX_CHARS` | `lib/file-kind.ts` | The host markdown renderer parses synchronously with no virtualization. |
| `HTML_PREVIEW_MAX_CHARS` | `lib/file-kind.ts` | One 8 MB document already renders in ~1.5 s (measured 2026-11-23); past it the pane shows the source view instead. |
| `MAX_OUTLINE_CHARS` / `MAX_SYMBOLS` / `PARSE_BUDGET_MS` | `lib/outline.ts` | An outline must never make typing wait. |
| `paths: [one]` per `gitFileDiff` call | `server.ts` | `diffFiles` preloads nothing for a large change set, so a diff is requested one path at a time. Asking for the whole set again would re-transfer hundreds of patches. |

## Commands

```sh
npm install
npm run typecheck      # tsc --noEmit; must be clean before any commit
npm run build          # bb plugin build → dist/ (prebuild remaps jszip's browser
                      # entry to the dotless build; see scripts/prepare-jszip.mjs)
bb plugin install . --yes
bb plugin reload finder
bb plugin dev          # rebuild + reload on save
```

There is no test suite. Verify by running the thing: build, install, then drive
the real surface. `bb finder root|tree|read` exercises the backend without a
browser.

## Verify before yielding

- `npm run typecheck` and `npm run build` both clean.
- The changed surface observed in a real BB window, not just typechecked. For UI
  work that means opening the Finder page (or the thread panel) and exercising
  the exact interaction that changed.
- For anything touching save, read, or listing, also confirm the CLI path still
  answers: `bb finder root`, `bb finder tree`, `bb finder read <path>`.
- A change to a cap, a limit, or a parser budget needs a measurement, not an
  estimate.

## Code style

- TypeScript, strict, no `any` in new code.
- Prefer editing the existing file over adding a new one; the file layout above
  is the convention.
- Comments explain *why* a non-obvious choice is right, never *what* the line
  does. Delete a comment that restates its code.
- No new dependency without a reason the current stack cannot satisfy. The
  CodeMirror packages already cover editing, highlighting, and parsing.
- `Icon` names resolve against BB's icon catalog (about 180 names); anything
  else renders as a lightning bolt. The catalog has no bold, italic,
  strikethrough, quote, or markdown glyph — `PaneToolbarButton` takes a text
  `glyph` for those instead of an icon.
- Delete dead code in the same change that makes it dead. No shims, aliases, or
  re-exports for a caller that no longer exists.

## Release and marketplace

The marketplace entry lives in
[get-bb/marketplace](https://github.com/get-bb/marketplace) at
`entries/finder.json`, and points at this repository through a Git semantic
version range. Users who installed from the marketplace receive an update when
a **new immutable tag** inside that range is pushed; the entry itself does not
need to change for a compatible release.

Full procedure, including the exact commands and the entry fields:
[docs/marketplace-release.md](docs/marketplace-release.md).

The short version:

1. Bump `version` in `package.json` (minor for a feature, patch for a fix).
2. `npm run typecheck && npm run build`.
3. Commit, then create the annotated tag **with a full changelog in the tag body**
   so `git tag -n99 vX.Y.Z` and the GitHub tag page show what changed; do not leave
   it as `Release vX.Y.Z` alone. Use a file so the body is not truncated:
   ```sh
   cat > /tmp/tag-vX.Y.Z.txt <<'MSG'
   Release vX.Y.Z — one-line summary

   ## Highlights
   - Spreadsheet: …
   - N new viewers: …
   - Markdown: …
   - Infra: …

   ## Install / update
   bb plugin install git:https://github.com/rayzalzero/bb-plugin-finder.git@semver:^X.Y.Z --yes
   MSG
   git tag -a vX.Y.Z -F /tmp/tag-vX.Y.Z.txt <commit>
   git show vX.Y.Z --no-patch  # verify body, not just the subject
   ```
   then push the branch and the tag. Never move or reuse a tag.
4. Only when the entry's own fields change — a new range, a new screenshot, new
   copy, a new icon — open a pull request against the marketplace repository.
   Its `gate:v1` job fails on any changed field until a maintainer adds the
   `v1-change` label; that is expected, not a bug to work around.
5. Update `PLUGIN_OVERVIEW.md` in the same change that changes what the store
   says, and copy it into the marketplace `overview/finder.md`.

## Known limits worth remembering

- A remote workspace listing cannot include dotfiles: BB drops them daemon-side,
  so `.files` only has an effect on the machine running BB.
- `.mdx` is deliberately not claimed by the file opener: it is JSX wearing
  markdown's extension, and a CommonMark renderer either prints the components
  as text or drops them.
- Content search never decodes binary extensions, and skips
  `.docx`/`.xlsx`/`.pptx` (plus Parquet, PSD, XMind, ICNS, HEIC and tar/vsix),
  because decoding one as UTF-8 reports matches inside a file the plugin cannot
  actually read.
- **Wiki-links** (`[[note]]`) are not implemented: Lute's vendored build has no
  wiki-link node, so a vault-style link is exported as its raw Markdown text.
  Supporting them properly needs a resolver RPC and a note graph, which is
  outside the viewer's boundary.
- Inserting an image into a Markdown file uses the existing `upload` RPC and
  lands the file beside the document; the reference it writes is the file name
  relative to the document. Drag-and-drop and clipboard paste of an image both
  go through that path.
