Browse, edit, and save the files of a project, environment, or thread workspace
without leaving BB.

## What you get

- A **Finder** page in the sidebar and a **Finder tab** beside every thread.
- A file tree with search, dotfile toggle, expand/collapse, new file/folder, upload, rename, and delete.
- An **outline** under the tree — the symbol tree of the file in front.
- **Uncommitted changes** from git: a status letter on each file, counts on folders, and one list of the whole change set with diff.
- A **CodeMirror editor** with syntax highlighting, find, go-to-line, line wrap, and auto-save.
- **Rich markdown editing**: headings, bold, italic, strikethrough, inline code, links, quotes, code blocks, and rules render in place — a `mermaid` fence draws its diagram. A formatting toolbar wraps markers for you.
- **Live markdown preview**: `.md` opens as rendered text you can edit in place; the block under the caret expands to its markers.
- An **HTML preview** in a sandboxed iframe, and **office viewers** for Excel (editable grid with styles, formulas, merges, freeze panes), Word (WYSIWYG), PowerPoint, PDF, and eBook — plus Parquet, PSD, XMind, fonts, `.icns`, HEIC, TIFF, SVG, and archives (`.zip`/`.jar`/`.vsix`/`.tar`) with extract.
- Copy file contents or path, and **add a file or selected lines to the prompt** as an `@` mention.
- File references from chat open in this editor with line targeting.

## How it works

The plugin resolves a workspace to a directory and host, then reads and writes through BB's host-aware file API. Every save carries the hash it was based on — a concurrent change stops the save with a conflict notice instead of overwriting.

## For agents

Use `bb finder root` to resolve the workspace, `bb finder tree` to list it, and `bb finder read <path>` to read a file. The workspace is not always on the machine the agent runs on.
