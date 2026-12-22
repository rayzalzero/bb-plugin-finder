import path from "node:path";
import { readFile, readdir, stat } from "node:fs/promises";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { resolveWithinRoot } from "./lib/paths.js";
import { CHANGED_CHANNEL } from "./lib/channels.js";
import { utf8Head } from "./lib/text.js";
import { ancestorsOf, dirnameOf, normalizeRelative } from "./lib/relpath.js";
import { formatLineRange, mentionId, parseMentionId, sliceLineRange } from "./lib/mention.js";
import type { FlatEntry } from "./lib/tree.js";
import { extensionOf, formatBytes, officeKindFor, OFFICE_KINDS } from "./lib/file-kind.js";
import {
  compileSearch,
  findLineMatches,
  type SearchMatch,
  type SearchOptions,
} from "./lib/search.js";

/** BB's own recursive listing is capped at 10k; a local walk gets more room. */
const LOCAL_ENTRY_LIMIT = 40_000;
const REMOTE_ENTRY_LIMIT = 10_000;

/**
 * How many directories `walkLocal` reads at once. Measured against a 1.3k-dir
 * workspace on WSL2 `/mnt/c` (9p): serial took ~6.8 s, 16 concurrent took
 * ~1.2 s, and 32 regressed to ~1.6 s due to bridge contention.
 */
const WALK_CONCURRENCY = 16;

/** How long a cached workspace listing or git status stays fresh before revalidating. */
const TREE_CACHE_TTL_MS = 30_000;
const GIT_CHANGES_CACHE_TTL_MS = 30_000;
/** Bound memory on long-running servers that browse many workspaces. */
const MAX_CACHED_WORKSPACES = 24;

/** Text past this is shown read-only — an editor stops being usable long before. */
const MAX_EDITABLE_BYTES = 4 * 1024 * 1024;

/**
 * Office files round-trip as base64 over RPC like inline images, but a deck or
 * an image-heavy document is legitimately far larger than a 2 MB picture, and
 * the viewers parse the whole file in memory anyway. Past this the pane says
 * so instead of stalling the surface on a transfer the parser would barely
 * survive.
 */
const MAX_OFFICE_BYTES = 16 * 1024 * 1024;

/** Inline images round-trip as base64 through RPC, so keep them modest. */
const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;

/** How many files a mention search returns to the composer. */
const MENTION_SEARCH_LIMIT = 20;

/**
 * The most `bb finder read` prints. BB rejects a plugin command's output past
 * 1 MiB outright, so the command stays well under that and truncates instead of
 * failing.
 */
const CLI_READ_MAX_BYTES = 512 * 1024;

/**
 * Content search budget. A workspace can hold tens of thousands of files, so
 * the scan is bounded three ways — files inspected, matches returned, and the
 * size of any single file — and reports when it stopped early. Reading whole
 * files past this size would cost more than the result is worth.
 */
const SEARCH_MAX_FILES = 2_000;
const SEARCH_MAX_MATCHES = 500;
const SEARCH_MAX_FILE_BYTES = 2 * 1024 * 1024;
/**
 * How many files are read at once. A local workspace reads through node:fs, so
 * a scan is bound by disk latency rather than CPU; a remote one goes over the
 * host bridge, where an unbounded fan-out would queue requests the host is also
 * serving for the tree and the editor.
 */
const SEARCH_READ_CONCURRENCY = 8;

/** Extensions that are never text, so a binary file is never decoded. */
const SEARCH_SKIPPED_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "avif", "tiff",
  "pdf", "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "jar", "war",
  "exe", "dll", "so", "dylib", "bin", "class", "o", "a", "wasm",
  "woff", "woff2", "ttf", "otf", "eot",
  "mp3", "mp4", "mov", "avi", "mkv", "wav", "ogg", "webm",
  "sqlite", "db", "pyc",
  // A `.docx` is a ZIP of XML parts. Decoding one as UTF-8 yields readable
  // fragments of `word/document.xml`, so a search would report matches inside a
  // Word file it cannot actually read. The same goes for every other office
  // container: the viewers parse them, a line scan cannot.
  "docx", "xlsx", "pptx", "odt", "ods", "odp",
  "xls", "xlsm", "dotx", "pptm", "epub",
  "parquet", "psd", "psb", "xmind", "icns", "heic", "heif", "tar", "vsix",
]);

/**
 * Vditor's parser and icon/i18n assets are vendored below `vendor/` so a
 * local checkout has no runtime dependency on a CDN. They are served only
 * under this plugin's HTTP namespace; the map is intentionally closed —
 * no directory traversal and no arbitrary files from the workspace.
 */
function vditorAssetContentType(relative: string): string | undefined {
  if (relative.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (relative.endsWith(".css")) return "text/css; charset=utf-8";
  if (relative.endsWith(".png")) return "image/png";
  if (relative.endsWith(".gif")) return "image/gif";
  if (relative.endsWith(".woff2")) return "font/woff2";
  if (relative.endsWith(".woff")) return "font/woff";
  if (relative.endsWith(".ttf")) return "font/ttf";
  return undefined;
}

const VDITOR_ASSET_ROUTES: Readonly<Record<string, string>> = {
  "/vditor/i18n/en_US.js": "vendor/vditor-i18n/en_US.js",
  "/vditor/icons/ant.js": "vendor/vditor-icons/ant.js",
  "/vditor/lute/lute.min.js": "vendor/vditor-lute/lute.min.js",
  "/vditor/mermaid/mermaid.min.js": "vendor/mermaid.min.js",
  "/vditor/content-theme/light.css": "vendor/vditor-content-theme/light.css",
  "/vditor/content-theme/dark.css": "vendor/vditor-content-theme/dark.css",
  "/vditor/hljs/light.css": "vendor/vditor-hljs/github.min.css",
  "/vditor/hljs/dark.css": "vendor/vditor-hljs/github-dark.min.css",
  "/vditor/hljs/highlight.min.js": "vendor/vditor-hljs-js/highlight.min.js",
  "/vditor/hljs/third-languages.js": "vendor/vditor-hljs-js/third-languages.js",
  "/vditor/katex/katex.min.js": "vendor/vditor-katex/katex.min.js",
  "/vditor/katex/mhchem.min.js": "vendor/vditor-katex/mhchem.min.js",
  "/vditor/katex/katex.min.css": "vendor/vditor-katex/katex.min.css",
  // Vditor also builds some URLs from its `cdn` option as
  // `{cdn}/dist/js/...` (i18n, icons, Lute, highlight, KaTeX, Mermaid).
  // Our cdn base already ends at `/vditor`, so alias that whole shape to the
  // same closed vendor map instead of letting those requests 404 and leave
  // the editor uninitialised (blank pane).
  "/vditor/dist/js/i18n/en_US.js": "vendor/vditor-i18n/en_US.js",
  "/vditor/dist/js/icons/ant.js": "vendor/vditor-icons/ant.js",
  "/vditor/dist/js/lute/lute.min.js": "vendor/vditor-lute/lute.min.js",
  "/vditor/dist/js/mermaid/mermaid.min.js": "vendor/mermaid.min.js",
  "/vditor/dist/js/highlight.js/styles/github.min.css": "vendor/vditor-hljs/github.min.css",
  "/vditor/dist/js/highlight.js/styles/github-dark.min.css": "vendor/vditor-hljs/github-dark.min.css",
  "/vditor/dist/js/highlight.js/highlight.min.js": "vendor/vditor-hljs-js/highlight.min.js",
  "/vditor/dist/js/highlight.js/third-languages.js": "vendor/vditor-hljs-js/third-languages.js",
  "/vditor/dist/js/katex/katex.min.js": "vendor/vditor-katex/katex.min.js",
  "/vditor/dist/js/katex/mhchem.min.js": "vendor/vditor-katex/mhchem.min.js",
  "/vditor/dist/js/katex/katex.min.css": "vendor/vditor-katex/katex.min.css",
};

for (const emojiFile of [
  "b3log.png", "chainbook.png", "doge.png", "hacpai.png", "huaji.gif",
  "latke.png", "liandi.png", "lute.png", "octocat.png", "pipe.png",
  "siyuan.png", "solo.png", "sym.png", "trollface.png", "vditor.png",
  "wide.png", "wulian.png",
]) {
  // Vditor's `hint.emojiPath` defaults to `{cdn}/dist/images/emoji`, and the
  // emoji toolbar panel / `:name:` autocomplete render `<img src>` from it.
  for (const route of [
    `/vditor/images/emoji/${emojiFile}`,
    `/vditor/dist/images/emoji/${emojiFile}`,
  ]) {
    (VDITOR_ASSET_ROUTES as Record<string, string>)[route] = `vendor/vditor-emoji/${emojiFile}`;
  }
}

for (const fontFile of [
  "KaTeX_AMS-Regular.woff2", "KaTeX_AMS-Regular.woff", "KaTeX_AMS-Regular.ttf",
  "KaTeX_Caligraphic-Bold.woff2", "KaTeX_Caligraphic-Bold.woff", "KaTeX_Caligraphic-Bold.ttf",
  "KaTeX_Caligraphic-Regular.woff2", "KaTeX_Caligraphic-Regular.woff", "KaTeX_Caligraphic-Regular.ttf",
  "KaTeX_Fraktur-Bold.woff2", "KaTeX_Fraktur-Bold.woff", "KaTeX_Fraktur-Bold.ttf",
  "KaTeX_Fraktur-Regular.woff2", "KaTeX_Fraktur-Regular.woff", "KaTeX_Fraktur-Regular.ttf",
  "KaTeX_Main-Bold.woff2", "KaTeX_Main-Bold.woff", "KaTeX_Main-Bold.ttf",
  "KaTeX_Main-BoldItalic.woff2", "KaTeX_Main-BoldItalic.woff", "KaTeX_Main-BoldItalic.ttf",
  "KaTeX_Main-Italic.woff2", "KaTeX_Main-Italic.woff", "KaTeX_Main-Italic.ttf",
  "KaTeX_Main-Regular.woff2", "KaTeX_Main-Regular.woff", "KaTeX_Main-Regular.ttf",
  "KaTeX_Math-BoldItalic.woff2", "KaTeX_Math-BoldItalic.woff", "KaTeX_Math-BoldItalic.ttf",
  "KaTeX_Math-Italic.woff2", "KaTeX_Math-Italic.woff", "KaTeX_Math-Italic.ttf",
  "KaTeX_Math-Regular.woff2", "KaTeX_Math-Regular.woff", "KaTeX_Math-Regular.ttf",
  "KaTeX_SansSerif-Bold.woff2", "KaTeX_SansSerif-Bold.woff", "KaTeX_SansSerif-Bold.ttf",
  "KaTeX_SansSerif-Italic.woff2", "KaTeX_SansSerif-Italic.woff", "KaTeX_SansSerif-Italic.ttf",
  "KaTeX_SansSerif-Regular.woff2", "KaTeX_SansSerif-Regular.woff", "KaTeX_SansSerif-Regular.ttf",
  "KaTeX_Script-Regular.woff2", "KaTeX_Script-Regular.woff", "KaTeX_Script-Regular.ttf",
  "KaTeX_Size1-Regular.woff2", "KaTeX_Size1-Regular.woff", "KaTeX_Size1-Regular.ttf",
  "KaTeX_Size2-Regular.woff2", "KaTeX_Size2-Regular.woff", "KaTeX_Size2-Regular.ttf",
  "KaTeX_Size3-Regular.woff2", "KaTeX_Size3-Regular.woff", "KaTeX_Size3-Regular.ttf",
  "KaTeX_Size4-Regular.woff2", "KaTeX_Size4-Regular.woff", "KaTeX_Size4-Regular.ttf",
  "KaTeX_Typewriter-Regular.woff2", "KaTeX_Typewriter-Regular.woff", "KaTeX_Typewriter-Regular.ttf",
]) {
  (VDITOR_ASSET_ROUTES as Record<string, string>)[`/vditor/katex/fonts/${fontFile}`] =
    `vendor/vditor-katex/fonts/${fontFile}`;
  (VDITOR_ASSET_ROUTES as Record<string, string>)[`/vditor/dist/js/katex/fonts/${fontFile}`] =
    `vendor/vditor-katex/fonts/${fontFile}`;
}

async function vditorAssetResponse(pathname: string): Promise<Response | null> {
  // BB mounts plugin routes below /api/v1/plugins/finder/http, while the
  // registered path seen by this handler is the suffix. Accept either full
  // request pathname or suffix so local/proxied mounts remain stable.
  const mountPrefix = "/api/v1/plugins/finder/http";
  const suffix = pathname.startsWith(mountPrefix) ? pathname.slice(mountPrefix.length) : pathname;
  const relative = VDITOR_ASSET_ROUTES[suffix] ?? VDITOR_ASSET_ROUTES[pathname];
  if (relative === undefined) return null;
  const contentType = vditorAssetContentType(relative);
  if (contentType === undefined) return null;
  // `import.meta.dirname` is `dist/` when the plugin runs from its built
  // bundle, but `vendor/` lives beside `dist/` at the plugin root.
  // Try the built location first, then the project root, so both `bb plugin
  // dev` (tsx from source) and an installed build resolve the asset.
  const candidates = [
    path.join(import.meta.dirname, relative),
    path.join(import.meta.dirname, "..", relative),
    path.resolve(relative),
  ];
  let bytes: Buffer | null = null;
  let lastError: unknown = null;
  for (const candidate of candidates) {
    try {
      bytes = await readFile(candidate);
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (bytes === null) {
    console.warn(
      `vditor asset not found for ${pathname} (mapped to ${relative}): ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
    return new Response("Not found", { status: 404 });
  }
  return new Response(bytes as unknown as BodyInit, {
    headers: {
      "content-type": contentType,
      "cache-control": "no-cache",
    },
  });
}

const scopeSchema = z
  .object({
    kind: z.enum(["thread", "environment", "project"]),
    id: z.string().min(1),
  })
  .strict();

type Scope = z.infer<typeof scopeSchema>;

const workspaceSchema = z.object({
  ref: scopeSchema,
  label: z.string(),
  sublabel: z.string(),
  projectId: z.string(),
  kind: z.enum(["project", "environment"]),
});

const entrySchema = z.object({
  path: z.string(),
  kind: z.enum(["file", "directory"]),
});

const resolvedScopeSchema = z.object({
  root: z.string(),
  hostId: z.string(),
  hostName: z.string(),
  isLocal: z.boolean(),
  label: z.string(),
  sublabel: z.string(),
  projectId: z.string(),
  environmentId: z.string().nullable(),
  ref: scopeSchema,
});

const readResultSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("text"),
    content: z.string(),
    sha256: z.string(),
    sizeBytes: z.number(),
    absolutePath: z.string(),
    editable: z.boolean(),
  }),
  z.object({
    kind: z.literal("image"),
    dataUrl: z.string(),
    sizeBytes: z.number(),
    absolutePath: z.string(),
  }),
  z.object({
    kind: z.literal("office"),
    office: z.enum(OFFICE_KINDS),
    /**
     * The file as the viewer parses it: base64 for every binary container,
     * UTF-8 text for the one office extension the host hands back as text
     * (`.csv`).
     */
    content: z.string(),
    encoding: z.enum(["utf8", "base64"]),
    sha256: z.string(),
    sizeBytes: z.number(),
    absolutePath: z.string(),
  }),
  z.object({
    kind: z.literal("binary"),
    sizeBytes: z.number(),
    absolutePath: z.string(),
    reason: z.string(),
  }),
]);

const gitChangesOutputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("available"),
    shortstat: z.string(),
    mergeBaseRef: z.string().nullable(),
    truncated: z.boolean(),
    stale: z.boolean().optional(),
    files: z.array(
      z.object({
        path: z.string(),
        changeKind: z.enum([
          "added",
          "copied",
          "deleted",
          "modified",
          "renamed",
          "type_changed",
        ]),
        origin: z.enum(["tracked", "untracked"]),
        additions: z.number(),
        deletions: z.number(),
        binary: z.boolean(),
        previousPath: z.string().nullable(),
      }),
    ),
    patches: z.array(z.object({ path: z.string(), patch: z.string() })),
  }),
  z.object({ kind: z.literal("not_git") }),
  z.object({ kind: z.literal("unavailable"), message: z.string() }),
]);

export type GitChangesResult = z.infer<typeof gitChangesOutputSchema>;

/** What `read` returns: the file as text, as an inline image, or as neither. */
export type ReadResult = z.infer<typeof readResultSchema>;

export type ResolvedScope = z.infer<typeof resolvedScopeSchema>;
export type WorkspaceOption = z.infer<typeof workspaceSchema>;

export const rpcContract = defineRpcContract({
  workspaces: {
    input: z.null(),
    output: z.object({
      workspaces: z.array(workspaceSchema),
      defaultRef: scopeSchema.nullable(),
    }),
  },
  tree: {
    input: z
      .object({
        scope: scopeSchema,
        includeHidden: z.boolean(),
        /** Directories already expanded in the UI; read eagerly on a cold local miss. */
        expanded: z.array(z.string()).optional(),
      })
      .strict(),
    output: z.object({
      scope: resolvedScopeSchema,
      entries: z.array(entrySchema),
      truncated: z.boolean(),
      listing: z.enum(["local", "remote"]),
      /** False when only the root + expanded folders were read and a full walk is running. */
      complete: z.boolean(),
      /** True when served from an expired cache entry that should be revalidated in the background. */
      stale: z.boolean(),
    }),
  },
  treeFull: {
    input: z
      .object({
        scope: scopeSchema,
        includeHidden: z.boolean(),
        force: z.boolean().optional(),
      })
      .strict(),
    output: z.object({
      scope: resolvedScopeSchema,
      entries: z.array(entrySchema),
      truncated: z.boolean(),
      listing: z.enum(["local", "remote"]),
    }),
  },
  listDir: {
    input: z
      .object({
        scope: scopeSchema,
        directory: z.string(),
        includeHidden: z.boolean(),
      })
      .strict(),
    output: z.object({
      entries: z.array(entrySchema),
    }),
  },
  read: {
    input: z.object({ scope: scopeSchema, path: z.string().min(1) }).strict(),
    output: readResultSchema,
  },
  write: {
    input: z
      .object({
        scope: scopeSchema,
        path: z.string().min(1),
        content: z.string(),
        /**
         * Office saves carry the viewer's serialization as base64; everything
         * else is UTF-8 text. The compare-and-swap guard below hashes bytes,
         * so it works unchanged for both.
         */
        contentEncoding: z.enum(["utf8", "base64"]).optional(),
        /**
         * The hash the edit was based on, guarding against an agent having
         * written the file in the meantime. Omit to overwrite regardless.
         * (`null` is deliberately not accepted: BB reads it as create-only,
         * which would conflict on every existing file.)
         */
        expectedSha256: z.string().optional(),
      })
      .strict(),
    output: z.discriminatedUnion("outcome", [
      z.object({
        outcome: z.literal("written"),
        sha256: z.string(),
        sizeBytes: z.number(),
      }),
      z.object({
        outcome: z.literal("conflict"),
        currentSha256: z.string().nullable(),
      }),
    ]),
  },
  create: {
    input: z
      .object({
        scope: scopeSchema,
        /** Directory the new entry goes in; "" is the workspace root. */
        directory: z.string(),
        name: z.string().min(1).max(255),
        kind: z.enum(["file", "directory"]),
      })
      .strict(),
    output: z.object({ path: z.string() }),
  },
  rename: {
    input: z
      .object({
        scope: scopeSchema,
        path: z.string().min(1),
        name: z.string().min(1).max(255),
      })
      .strict(),
    output: z.object({ path: z.string() }),
  },
  remove: {
    input: z
      .object({
        scope: scopeSchema,
        path: z.string().min(1),
        recursive: z.boolean(),
      })
      .strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  search: {
    input: z
      .object({
        scope: scopeSchema,
        query: z.string().min(1).max(500),
        includeHidden: z.boolean(),
        caseSensitive: z.boolean(),
        regexp: z.boolean(),
        wholeWord: z.boolean(),
        /** Directory to search under; "" is the workspace root. */
        directory: z.string(),
      })
      .strict(),
    output: z.object({
      matches: z.array(
        z.object({
          path: z.string(),
          line: z.number(),
          column: z.number(),
          text: z.string(),
          matchStart: z.number(),
          matchEnd: z.number(),
        }),
      ),
      /** True when the scan stopped at its budget; the results are partial. */
      truncated: z.boolean(),
      filesScanned: z.number(),
      invalidPattern: z.string().nullable(),
    }),
  },
  upload: {
    input: z
      .object({
        scope: scopeSchema,
        directory: z.string(),
        files: z.array(
          z.object({
            name: z.string().min(1).max(255),
            contentBase64: z.string(),
          }),
        ),
      })
      .strict(),
    output: z.object({ written: z.array(z.string()) }),
  },
  /**
   * Extract selected archive entries into the workspace. Every target path is
   * archive-relative and normalized through `resolveWithinRoot`, so a `..`
   * segment in a crafted zip cannot write outside the workspace root.
   */
  extractArchive: {
    input: z
      .object({
        scope: scopeSchema,
        /** Directory the archive sits in; entries extract beneath it. */
        directory: z.string(),
        files: z.array(
          z.object({
            relativePath: z.string().min(1),
            contentBase64: z.string(),
          }),
        ),
      })
      .strict(),
    output: z.object({ written: z.array(z.string()), skipped: z.array(z.string()) }),
  },
  gitChanges: {
    input: z
      .object({
        scope: scopeSchema,
        force: z.boolean().optional(),
      })
      .strict(),
    output: gitChangesOutputSchema,
  },
  /**
   * One file's patch, fetched when `gitChanges` returned the status without it.
   * `diffFiles` only preloads patches while the change set is small, so a repo
   * with hundreds of changed files arrives with an empty `patches` array and the
   * diff has to be asked for by path.
   */
  gitFileDiff: {
    input: z.object({ scope: scopeSchema, path: z.string().min(1) }).strict(),
    output: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("available"), patch: z.string(), truncated: z.boolean() }),
      z.object({ kind: z.literal("not_git") }),
      z.object({ kind: z.literal("unavailable"), message: z.string() }),
    ]),
  },
});

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    excludedDirectories: {
      type: "string",
      label: "Excluded directory names (one per line)",
      experimental_multiline: true,
      default: "node_modules\n.git\nvendor\ntarget\n.venv",
    },
  });

  async function excludedConfig(): Promise<{ names: Set<string>; key: string }> {
    const { excludedDirectories } = await settings.get();
    const list = excludedDirectories
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.includes("/"));
    const unique = [...new Set(list)].sort();
    return { names: new Set(unique), key: unique.join("\n") };
  }

  let cachedLocalHostId: string | null = null;

  interface ListingResult {
    entries: FlatEntry[];
    truncated: boolean;
    listing: "local" | "remote";
  }

  interface ListingCacheEntry extends ListingResult {
    at: number;
    rootKey: string;
    includeHidden: boolean;
  }

  interface InFlightListing {
    startedAt: number;
    promise: Promise<ListingResult>;
  }

  /**
   * Unified workspace listing cache shared across the file tree, content
   * search, `@`-mentions, and CLI. Keyed by `(hostId, root, includeHidden,
   * excludedKey)` so a thread and its environment share one walk, and changing
   * the exclusion setting never serves stale entries.
   */
  const listingCache = new Map<string, ListingCacheEntry>();
  const inFlightListings = new Map<string, InFlightListing>();
  const lastStructureMutationAt = new Map<string, number>();

  interface GitChangesCacheEntry {
    at: number;
    result: GitChangesResult;
  }

  const gitChangesCache = new Map<string, GitChangesCacheEntry>();
  const inFlightGitChanges = new Map<
    string,
    { startedAt: number; promise: Promise<GitChangesResult> }
  >();
  const lastGitMutationAt = new Map<string, number>();

  function rootKeyOf(scope: Pick<ResolvedScope, "hostId" | "root">): string {
    return `${scope.hostId}\u0000${scope.root}`;
  }

  function listingCacheKey(
    scope: Pick<ResolvedScope, "hostId" | "root">,
    includeHidden: boolean,
    excludedKey: string,
  ): string {
    return `${rootKeyOf(scope)}\u0000${includeHidden ? "1" : "0"}\u0000${excludedKey}`;
  }

  function putBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > MAX_CACHED_WORKSPACES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  function isPathHidden(relativePath: string): boolean {
    return relativePath.split("/").some((segment) => segment.startsWith("."));
  }

  /**
   * Apply a structural mutation optimistically to cached listings for this
   * workspace and mark them stale (`at = 0`), so an immediate reopen reflects
   * the edit right away while still revalidating against disk in the background.
   */
  function markStructureChanged(
    resolved: ResolvedScope,
    patch?:
      | { op: "add"; entries: FlatEntry[] }
      | { op: "remove"; path: string }
      | { op: "rename"; from: string; to: string },
  ): void {
    const rk = rootKeyOf(resolved);
    lastStructureMutationAt.set(rk, Date.now());
    for (const entry of listingCache.values()) {
      if (entry.rootKey !== rk) continue;
      entry.at = 0;
      if (patch === undefined) continue;
      if (patch.op === "add") {
        const existing = new Set(entry.entries.map((item) => item.path));
        for (const added of patch.entries) {
          if (!entry.includeHidden && isPathHidden(added.path)) continue;
          if (!existing.has(added.path)) {
            entry.entries = [...entry.entries, added];
            existing.add(added.path);
          }
        }
      } else if (patch.op === "remove") {
        const prefix = `${patch.path}/`;
        entry.entries = entry.entries.filter(
          (item) => item.path !== patch.path && !item.path.startsWith(prefix),
        );
      } else if (patch.op === "rename") {
        const prefix = `${patch.from}/`;
        entry.entries = entry.entries.map((item) => {
          if (item.path === patch.from) return { ...item, path: patch.to };
          if (item.path.startsWith(prefix)) {
            return { ...item, path: `${patch.to}/${item.path.slice(prefix.length)}` };
          }
          return item;
        });
      }
    }
  }

  function invalidateGitCache(environmentId: string | null): void {
    if (environmentId === null) return;
    lastGitMutationAt.set(environmentId, Date.now());
    gitChangesCache.delete(environmentId);
  }

  /**
   * Announce a workspace change over realtime. Content-only saves (`kind:
   * "content"`) refresh open tabs and git badges without forcing every open
   * tree to re-walk the workspace.
   */
  function publishChanged(
    scope: Scope,
    resolved: ResolvedScope,
    changedPath: string,
    kind: "content" | "structure",
    extra?: { from?: string; sha256?: string },
  ): void {
    invalidateGitCache(resolved.environmentId);
    bb.realtime.publish(CHANGED_CHANNEL, { scope, path: changedPath, kind, ...extra });
  }

  /**
   * The daemon running on THIS machine, read from the id file BB's own
   * primary-host resolution trusts first.
   *
   * `system.config().primaryHostId` is deliberately not used as a locality
   * test: when the data directory has no id file BB falls back to "the only
   * connected host", which on a headless server is somebody else's laptop.
   * Walking that host's paths with node:fs would read the server's disk and
   * quietly serve the wrong machine's files.
   */
  async function localHostId(): Promise<string | null> {
    if (cachedLocalHostId !== null) return cachedLocalHostId;
    const { dataDir } = await bb.sdk.system.config();
    try {
      const value = (await readFile(path.join(dataDir, "host-id"), "utf8")).trim();
      if (value !== "") cachedLocalHostId = value;
      return cachedLocalHostId;
    } catch {
      return null;
    }
  }

  async function hostName(hostId: string): Promise<string> {
    try {
      return (await bb.sdk.hosts.get({ hostId })).name;
    } catch {
      return "this machine";
    }
  }

  /**
   * `projects.get` serves standard projects only — asking it for the singleton
   * personal project is a 404 — so fall back to the list that can include it.
   */
  async function projectById(projectId: string) {
    try {
      return await bb.sdk.projects.get({ projectId });
    } catch {
      const projects = await bb.sdk.projects.list({ includePersonal: true });
      return projects.find((entry) => entry.id === projectId) ?? null;
    }
  }

  /** Turn whatever the caller pointed at into one browsable directory. */
  async function resolveScope(
    scope: Scope,
  ): Promise<{ ok: true; scope: ResolvedScope } | { ok: false; reason: string }> {
    let environmentId: string | null = null;
    let projectId: string | null = null;

    if (scope.kind === "thread") {
      const thread = await bb.sdk.threads.get({ threadId: scope.id });
      environmentId = thread.environmentId;
      projectId = thread.projectId;
    } else if (scope.kind === "environment") {
      environmentId = scope.id;
    } else {
      projectId = scope.id;
    }

    const local = await localHostId();

    if (environmentId !== null) {
      const environment = await bb.sdk.environments.get({ environmentId });
      if (environment.path !== null) {
        const owner = await projectById(environment.projectId);
        return {
          ok: true,
          scope: {
            root: environment.path,
            hostId: environment.hostId,
            hostName: await hostName(environment.hostId),
            isLocal: environment.hostId === local,
            label: owner?.name ?? "Workspace",
            sublabel:
              environment.branchName ??
              environment.name ??
              (environment.isWorktree ? "worktree" : "workspace"),
            projectId: environment.projectId,
            environmentId,
            ref: scope,
          },
        };
      }
      // A provisioning or torn-down environment has no directory yet. Fall
      // through to the project checkout so the panel still shows something.
      if (projectId === null) projectId = environment.projectId;
    }

    if (projectId === null) {
      return { ok: false, reason: "This thread has no workspace yet." };
    }

    const found = await projectById(projectId);
    if (found === null) return { ok: false, reason: "That project no longer exists." };

    const source =
      found.sources.find((entry) => entry.isDefault) ?? found.sources[0];
    if (source === undefined) {
      return { ok: false, reason: `${found.name} has no checkout on any machine yet.` };
    }

    return {
      ok: true,
      scope: {
        root: source.path,
        hostId: source.hostId,
        hostName: await hostName(source.hostId),
        isLocal: source.hostId === local,
        label: found.name,
        sublabel: "project checkout",
        projectId,
        environmentId: null,
        ref: scope,
      },
    };
  }

  /**
   * A parallel breadth-first listing of a directory on this machine. Reading up
   * to `WALK_CONCURRENCY` directories at once cuts cross-filesystem latency
   * (such as WSL2 `/mnt/c`) dramatically while keeping shallow directories first
   * if the workspace hits `LOCAL_ENTRY_LIMIT`.
   */
  async function walkLocal(
    root: string,
    includeHidden: boolean,
    excluded: ReadonlySet<string>,
  ): Promise<{ entries: FlatEntry[]; truncated: boolean }> {
    const entries: FlatEntry[] = [];
    let truncated = false;
    const queue: Array<{ absolute: string; prefix: string }> = [
      { absolute: root, prefix: "" },
    ];
    // A cursor rather than `shift()`: the queue holds one entry per directory,
    // and shifting a 20k-entry array is quadratic.
    let head = 0;
    let active = 0;
    let rootError: unknown = null;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (rootError !== null) reject(rootError);
        else resolve();
      };

      const pump = () => {
        if (settled) return;
        while (
          active < WALK_CONCURRENCY &&
          head < queue.length &&
          !truncated &&
          rootError === null
        ) {
          const current = queue[head];
          head += 1;
          if (current === undefined) break;
          active += 1;

          readdir(current.absolute, { withFileTypes: true })
            .then((dirents) => {
              if (truncated || rootError !== null) return;
              for (const dirent of dirents) {
                const name = dirent.name;
                if (excluded.has(name)) continue;
                if (!includeHidden && name.startsWith(".")) continue;
                if (dirent.isSymbolicLink()) continue;
                const relative = current.prefix === "" ? name : `${current.prefix}/${name}`;
                if (dirent.isDirectory()) {
                  if (entries.length >= LOCAL_ENTRY_LIMIT) {
                    truncated = true;
                    return;
                  }
                  entries.push({ path: relative, kind: "directory" });
                  queue.push({ absolute: path.join(current.absolute, name), prefix: relative });
                } else if (dirent.isFile()) {
                  if (entries.length >= LOCAL_ENTRY_LIMIT) {
                    truncated = true;
                    return;
                  }
                  entries.push({ path: relative, kind: "file" });
                }
              }
            })
            .catch((error: unknown) => {
              // The root failing is fatal — a workspace deleted underneath BB must
              // not be reported as an empty one. A subdirectory failing is not:
              // the rest of the tree is still worth returning.
              if (current.prefix === "") {
                rootError = error;
                return;
              }
              bb.log.warn(
                `skipped ${current.absolute}: ${error instanceof Error ? error.message : String(error)}`,
              );
            })
            .finally(() => {
              active -= 1;
              if (rootError !== null && active === 0) {
                finish();
              } else if (active === 0 && (head >= queue.length || truncated)) {
                finish();
              } else {
                pump();
              }
            });
        }

        if (active === 0 && (head >= queue.length || truncated || rootError !== null)) {
          finish();
        }
      };

      pump();
    });

    return { entries, truncated };
  }

  /**
   * Read only a specific set of local directories (one level each) in parallel.
   * Used to show the root + previously expanded folders in milliseconds while
   * the full recursive walk runs in the background, and to open a clicked folder
   * on demand before that walk finishes.
   */
  async function readDirectoriesLocal(
    root: string,
    directories: readonly string[],
    includeHidden: boolean,
    excluded: ReadonlySet<string>,
    includeRootAndAncestors: boolean,
  ): Promise<FlatEntry[]> {
    const targetSet = new Set<string>();
    if (includeRootAndAncestors) targetSet.add("");

    const allowed = (rel: string): boolean => {
      if (rel === "") return true;
      const segments = rel.split("/");
      for (const segment of segments) {
        if (excluded.has(segment)) return false;
        if (!includeHidden && segment.startsWith(".")) return false;
      }
      return true;
    };

    for (const raw of directories) {
      let rel: string;
      try {
        rel = normalizeRelative(raw);
        // Confine every caller-supplied directory within the workspace root.
        resolveWithinRoot(root, rel);
      } catch {
        continue;
      }
      if (!allowed(rel)) continue;
      if (includeRootAndAncestors && rel !== "") {
        for (const ancestor of ancestorsOf(rel)) {
          if (allowed(ancestor)) targetSet.add(ancestor);
        }
      }
      targetSet.add(rel);
    }

    const targets = [...targetSet];
    const seen = new Set<string>();
    const entries: FlatEntry[] = [];
    let cursor = 0;

    const worker = async (): Promise<void> => {
      for (;;) {
        const rel = targets[cursor];
        cursor += 1;
        if (rel === undefined) return;
        const absolute = resolveWithinRoot(root, rel);
        let dirents;
        try {
          dirents = await readdir(absolute, { withFileTypes: true });
        } catch (error) {
          if (rel === "" && includeRootAndAncestors) throw error;
          continue;
        }
        for (const dirent of dirents) {
          const name = dirent.name;
          if (excluded.has(name)) continue;
          if (!includeHidden && name.startsWith(".")) continue;
          if (dirent.isSymbolicLink()) continue;
          const childRel = rel === "" ? name : `${rel}/${name}`;
          if (seen.has(childRel)) continue;
          if (dirent.isDirectory()) {
            seen.add(childRel);
            entries.push({ path: childRel, kind: "directory" });
          } else if (dirent.isFile()) {
            seen.add(childRel);
            entries.push({ path: childRel, kind: "file" });
          }
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(WALK_CONCURRENCY, targets.length) }, worker),
    );
    return entries;
  }

  async function listEntriesUncached(
    scope: ResolvedScope,
    includeHidden: boolean,
    excluded: ReadonlySet<string>,
  ): Promise<ListingResult> {
    if (scope.isLocal) {
      try {
        const walked = await walkLocal(scope.root, includeHidden, excluded);
        return { ...walked, listing: "local" };
      } catch (error) {
        bb.log.warn(
          `local walk of ${scope.root} failed (${error instanceof Error ? error.message : String(error)}); falling back to BB's listing`,
        );
      }
    }

    const result = await bb.sdk.files.listPaths({
      hostId: scope.hostId,
      path: scope.root,
      includeFiles: true,
      includeDirectories: true,
      includeHidden,
      limit: REMOTE_ENTRY_LIMIT,
    });
    return {
      entries: result.paths
        .map((entry) => ({ path: entry.path, kind: entry.kind }))
        .filter((entry) =>
          normalizeRelative(entry.path)
            .split("/")
            .every((segment) => !excluded.has(segment)),
        ),
      truncated: result.truncated,
      listing: "remote",
    };
  }

  /**
   * Fetch a full workspace listing through the shared cache and in-flight
   * coalescing table so concurrent callers share one walk.
   */
  async function listEntries(
    scope: ResolvedScope,
    includeHidden: boolean,
    options?: { force?: boolean },
  ): Promise<ListingResult> {
    const force = options?.force === true;
    const { names: excluded, key: excludedKey } = await excludedConfig();
    const key = listingCacheKey(scope, includeHidden, excludedKey);
    const rk = rootKeyOf(scope);
    const now = Date.now();

    if (!force) {
      const cached = listingCache.get(key);
      if (cached !== undefined && now - cached.at < TREE_CACHE_TTL_MS) {
        return {
          entries: cached.entries,
          truncated: cached.truncated,
          listing: cached.listing,
        };
      }
      const existing = inFlightListings.get(key);
      if (existing !== undefined) return await existing.promise;
    } else {
      const existing = inFlightListings.get(key);
      const lastMutation = lastStructureMutationAt.get(rk) ?? 0;
      if (
        existing !== undefined &&
        existing.startedAt >= lastMutation &&
        now - existing.startedAt < 500
      ) {
        return await existing.promise;
      }
    }

    const startedAt = Date.now();
    const promise = listEntriesUncached(scope, includeHidden, excluded).then((result) => {
      const mutatedDuringWalk = (lastStructureMutationAt.get(rk) ?? 0) > startedAt;
      putBounded(listingCache, key, {
        ...result,
        at: mutatedDuringWalk ? 0 : Date.now(),
        rootKey: rk,
        includeHidden,
      });
      return result;
    });

    const entry: InFlightListing = { startedAt, promise };
    inFlightListings.set(key, entry);
    void promise.finally(() => {
      if (inFlightListings.get(key) === entry) {
        inFlightListings.delete(key);
      }
    });
    return await promise;
  }

  async function requireScope(scope: Scope): Promise<ResolvedScope> {
    const resolved = await resolveScope(scope);
    if (!resolved.ok) throw new Error(resolved.reason);
    return resolved.scope;
  }

  for (const routePath of Object.keys(VDITOR_ASSET_ROUTES)) {
    bb.http.route("GET", routePath, async (context) => {
      const response = await vditorAssetResponse(new URL(context.req.url).pathname);
      return response ?? new Response("Not found", { status: 404 });
    });
  }

  bb.rpc.register(rpcContract, {
    async workspaces() {
      const projects = await bb.sdk.projects.list({
        include: "threads",
        includePersonal: true,
      });
      const workspaces: WorkspaceOption[] = [];
      for (const project of projects) {
        if (project.sources.length > 0) {
          workspaces.push({
            ref: { kind: "project", id: project.id },
            label: project.name,
            sublabel: project.kind === "personal" ? "personal files" : "project checkout",
            projectId: project.id,
            kind: "project",
          });
        }
        const threads = "threads" in project ? project.threads : [];
        const seen = new Set<string>();
        for (const thread of threads) {
          const environmentId = thread.environmentId;
          if (environmentId === null || seen.has(environmentId)) continue;
          if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
          if (thread.environmentWorkspaceDisplayKind === "other") continue;
          seen.add(environmentId);
          workspaces.push({
            ref: { kind: "environment", id: environmentId },
            label: project.name,
            sublabel: thread.environmentBranchName ?? thread.environmentName ?? "worktree",
            projectId: project.id,
            kind: "environment",
          });
        }
      }
      return { workspaces, defaultRef: workspaces[0]?.ref ?? null };
    },

    async tree({ scope, includeHidden, expanded }) {
      const resolved = await requireScope(scope);
      const { names: excluded, key: excludedKey } = await excludedConfig();
      const key = listingCacheKey(resolved, includeHidden, excludedKey);
      const cached = listingCache.get(key);

      if (cached !== undefined) {
        const stale = Date.now() - cached.at >= TREE_CACHE_TTL_MS;
        return {
          scope: resolved,
          entries: cached.entries,
          truncated: cached.truncated,
          listing: cached.listing,
          complete: true,
          stale,
        };
      }

      // Cold cache on a local workspace: read only the root + already-expanded
      // folders so the tree paints in milliseconds, and kick off the full
      // parallel walk right away so the client's `treeFull` joins it in flight.
      if (resolved.isLocal) {
        try {
          const shallow = await readDirectoriesLocal(
            resolved.root,
            expanded ?? [],
            includeHidden,
            excluded,
            true,
          );
          void listEntries(resolved, includeHidden).catch((error: unknown) => {
            bb.log.warn(
              `background walk of ${resolved.root} failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
          return {
            scope: resolved,
            entries: shallow,
            truncated: false,
            listing: "local" as const,
            complete: false,
            stale: false,
          };
        } catch (error) {
          bb.log.warn(
            `shallow local read of ${resolved.root} failed (${error instanceof Error ? error.message : String(error)}); falling back to full listing`,
          );
        }
      }

      const listed = await listEntries(resolved, includeHidden);
      return {
        scope: resolved,
        entries: listed.entries,
        truncated: listed.truncated,
        listing: listed.listing,
        complete: true,
        stale: false,
      };
    },

    async treeFull({ scope, includeHidden, force }) {
      const resolved = await requireScope(scope);
      const listed = await listEntries(resolved, includeHidden, { force: force === true });
      return {
        scope: resolved,
        entries: listed.entries,
        truncated: listed.truncated,
        listing: listed.listing,
      };
    },

    async listDir({ scope, directory, includeHidden }) {
      const resolved = await requireScope(scope);
      if (!resolved.isLocal) return { entries: [] };
      const { names: excluded } = await excludedConfig();
      const entries = await readDirectoriesLocal(
        resolved.root,
        [directory],
        includeHidden,
        excluded,
        false,
      );
      return { entries };
    },

    async read({ scope, path: relativePath }) {
      const resolved = await requireScope(scope);
      const absolutePath = resolveWithinRoot(resolved.root, relativePath);
      const file = await bb.sdk.files.read({
        hostId: resolved.hostId,
        path: absolutePath,
        rootPath: resolved.root,
      });

      // An office file is read by its viewer, not by the text editor. Every
      // office extension takes this path; the host hands `.csv` back as UTF-8
      // text and the rest as base64, and the result says which.
      const office = officeKindFor(relativePath);
      if (office !== null) {
        if (file.sizeBytes > MAX_OFFICE_BYTES) {
          return {
            kind: "binary" as const,
            sizeBytes: file.sizeBytes,
            absolutePath,
            reason: `This ${office} file is too large to open here (${formatBytes(file.sizeBytes)}).`,
          };
        }
        return {
          kind: "office" as const,
          office,
          content: file.content,
          encoding: file.contentEncoding === "utf8" ? ("utf8" as const) : ("base64" as const),
          sha256: file.sha256,
          sizeBytes: file.sizeBytes,
          absolutePath,
        };
      }

      if (file.contentEncoding === "utf8") {
        return {
          kind: "text" as const,
          content: file.content,
          sha256: file.sha256,
          sizeBytes: file.sizeBytes,
          absolutePath,
          editable: file.sizeBytes <= MAX_EDITABLE_BYTES,
        };
      }

      const mimeType = file.mimeType;
      if (mimeType !== undefined && mimeType.startsWith("image/")) {
        if (file.sizeBytes > MAX_INLINE_IMAGE_BYTES) {
          return {
            kind: "binary" as const,
            sizeBytes: file.sizeBytes,
            absolutePath,
            reason: "This image is too large to preview here.",
          };
        }
        return {
          kind: "image" as const,
          dataUrl: `data:${mimeType};base64,${file.content}`,
          sizeBytes: file.sizeBytes,
          absolutePath,
        };
      }

      return {
        kind: "binary" as const,
        sizeBytes: file.sizeBytes,
        absolutePath,
        reason: "This file is not text.",
      };
    },

    async write({ scope, path: relativePath, content, contentEncoding, expectedSha256 }) {
      const resolved = await requireScope(scope);
      const absolutePath = resolveWithinRoot(resolved.root, relativePath);
      const result = await bb.sdk.files.write({
        hostId: resolved.hostId,
        path: absolutePath,
        rootPath: resolved.root,
        content,
        contentEncoding: contentEncoding ?? "utf8",
        ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
      });

      if (result.outcome !== "written") {
        return { outcome: "conflict" as const, currentSha256: result.currentSha256 };
      }
      const normalized = normalizeRelative(relativePath);
      // Saving edits to an existing file does not alter the directory tree;
      // only treat it as a structural change if the path wasn't in cache yet.
      let changeKind: "content" | "structure" = "content";
      const rk = rootKeyOf(resolved);
      for (const cached of listingCache.values()) {
        if (cached.rootKey !== rk) continue;
        if (
          (!cached.includeHidden && isPathHidden(normalized)) ||
          cached.entries.some((entry) => entry.path === normalized)
        ) {
          continue;
        }
        changeKind = "structure";
        break;
      }
      if (changeKind === "structure") {
        markStructureChanged(resolved, {
          op: "add",
          entries: [{ path: normalized, kind: "file" }],
        });
      }
      publishChanged(scope, resolved, normalized, changeKind, { sha256: result.sha256 });
      return {
        outcome: "written" as const,
        sha256: result.sha256,
        sizeBytes: result.sizeBytes,
      };
    },

    async create({ scope, directory, name, kind }) {
      const resolved = await requireScope(scope);
      if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
        throw new Error("A name cannot contain a path separator.");
      }
      const relativePath = normalizeRelative(
        directory === "" ? name : `${directory}/${name}`,
      );
      const absolutePath = resolveWithinRoot(resolved.root, relativePath);

      if (kind === "directory") {
        // Non-recursive: the directory being created in already exists, so a
        // name that is taken fails instead of silently reporting success the
        // way a recursive mkdir does.
        await bb.sdk.files.mkdir({
          hostId: resolved.hostId,
          path: absolutePath,
          rootPath: resolved.root,
          recursive: false,
        });
      } else {
        const result = await bb.sdk.files.write({
          hostId: resolved.hostId,
          path: absolutePath,
          rootPath: resolved.root,
          content: "",
          contentEncoding: "utf8",
          // Create-only: never clobber a file that appeared since the listing.
          expectedSha256: null,
          createParents: true,
        });
        if (result.outcome !== "written") {
          throw new Error(`${relativePath} already exists.`);
        }
      }
      markStructureChanged(resolved, {
        op: "add",
        entries: [{ path: relativePath, kind }],
      });
      publishChanged(scope, resolved, relativePath, "structure");
      return { path: relativePath };
    },

    async rename({ scope, path: relativePath, name }) {
      const resolved = await requireScope(scope);
      if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
        throw new Error("A name cannot contain a path separator.");
      }
      const sourcePath = resolveWithinRoot(resolved.root, relativePath);
      const parent = dirnameOf(relativePath);
      const destination = parent === "" ? name : `${parent}/${name}`;
      const destinationPath = resolveWithinRoot(resolved.root, destination);
      if (sourcePath === destinationPath) return { path: destination };

      await bb.sdk.files.move({
        hostId: resolved.hostId,
        sourcePath,
        destinationPath,
        rootPath: resolved.root,
      });
      const from = normalizeRelative(relativePath);
      markStructureChanged(resolved, { op: "rename", from, to: destination });
      publishChanged(scope, resolved, destination, "structure", { from });
      return { path: destination };
    },

    async remove({ scope, path: relativePath, recursive }) {
      const resolved = await requireScope(scope);
      if (normalizeRelative(relativePath) === "") {
        throw new Error("Refusing to remove the workspace root.");
      }
      const absolutePath = resolveWithinRoot(resolved.root, relativePath);
      await bb.sdk.files.remove({
        hostId: resolved.hostId,
        path: absolutePath,
        rootPath: resolved.root,
        recursive,
      });
      const normalized = normalizeRelative(relativePath);
      markStructureChanged(resolved, { op: "remove", path: normalized });
      publishChanged(scope, resolved, normalized, "structure");
      return { ok: true as const };
    },

    /**
     * Search file contents across a workspace or one directory inside it.
     *
     * The listing comes from the same walk the tree uses, so the search honours
     * the workspace's exclusion list and its dotfile setting rather than
     * inventing a second idea of what belongs to a workspace.
     */
    async search({
      scope,
      query,
      includeHidden,
      caseSensitive,
      regexp,
      wholeWord,
      directory,
    }) {
      const resolved = await requireScope(scope);
      const options: SearchOptions = { caseSensitive, regexp, wholeWord };
      const compiled = compileSearch(query, options);
      if (!compiled.ok) {
        return {
          matches: [],
          truncated: false,
          filesScanned: 0,
          invalidPattern: compiled.reason,
        };
      }

      const listed = await listEntries(resolved, includeHidden);
      const prefix = normalizeRelative(directory);
      const candidates = listed.entries
        .filter((entry) => entry.kind === "file")
        .filter((entry) => prefix === "" || entry.path.startsWith(`${prefix}/`))
        .filter((entry) => !SEARCH_SKIPPED_EXTENSIONS.has(extensionOf(entry.path)));

      const budgeted = candidates.slice(0, SEARCH_MAX_FILES);
      // The listing itself may already have been cut short, and so may the file
      // budget; either way the caller is told the results are partial.
      let truncated = listed.truncated || budgeted.length < candidates.length;

      const matches: Array<SearchMatch & { path: string }> = [];
      let filesScanned = 0;
      let cursor = 0;

      /** One file's text, or null when it is binary, oversized, or unreadable. */
      const textOf = async (relativePath: string): Promise<string | null> => {
        try {
          const absolutePath = resolveWithinRoot(resolved.root, relativePath);
          if (resolved.isLocal) {
            // Stat before reading. Reading a multi-gigabyte file whole only to
            // discover it is over the limit would cost the scan more than the
            // file is worth, and the limit exists to bound exactly that.
            const stats = await stat(absolutePath);
            if (stats.size > SEARCH_MAX_FILE_BYTES) return null;
            return (await readFile(absolutePath)).toString("utf8");
          }
          const file = await bb.sdk.files.read({
            hostId: resolved.hostId,
            path: absolutePath,
            rootPath: resolved.root,
          });
          return file.contentEncoding === "utf8" && file.sizeBytes <= SEARCH_MAX_FILE_BYTES
            ? file.content
            : null;
        } catch {
          // A file that vanished between the listing and the read, or one the
          // host refuses, is not an error worth failing the whole search for.
          return null;
        }
      };

      // Workers pull from one shared cursor so the caps stay exact no matter how
      // the reads interleave, and results are collected per file rather than
      // pushed as they land — the order stays the scan order.
      const perFile = new Map<string, SearchMatch[]>();
      const worker = async (): Promise<void> => {
        for (;;) {
          const entry = budgeted[cursor];
          cursor += 1;
          if (entry === undefined) return;
          if (matches.length >= SEARCH_MAX_MATCHES) return;
          const text = await textOf(entry.path);
          if (text === null) continue;
          filesScanned += 1;
          // Re-checked after the read: several workers are in flight at once, so
          // the budget left when this file was picked up may be gone by the time
          // its text arrives. Everything from here to the push is synchronous,
          // so the cap cannot be exceeded.
          const remaining = SEARCH_MAX_MATCHES - matches.length;
          if (remaining <= 0) return;
          const found = findLineMatches(text, compiled.pattern, remaining);
          if (found.length === 0) continue;
          perFile.set(entry.path, found);
          for (const match of found) matches.push({ path: entry.path, ...match });
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(SEARCH_READ_CONCURRENCY, budgeted.length) }, worker),
      );
      // The workers stop at the match cap, so reaching it means the scan did not
      // finish — there may be more matches further down the list.
      if (matches.length >= SEARCH_MAX_MATCHES) truncated = true;

      return {
        // Reading is concurrent, so matches arrive out of scan order; the order
        // is restored here by walking the budgeted list once more.
        matches: budgeted.flatMap((entry) =>
          (perFile.get(entry.path) ?? []).map((match) => ({ path: entry.path, ...match })),
        ),
        truncated,
        filesScanned,
        invalidPattern: null,
      };
    },

    async upload({ scope, directory, files }) {
      const resolved = await requireScope(scope);
      const written: string[] = [];
      for (const file of files) {
        // The same rule `create` applies: a name is a name, not a path. Without
        // it a crafted request could nest directories the caller never chose.
        if (file.name.includes("/") || file.name.includes("\\")) {
          throw new Error(`${file.name} is not a valid file name.`);
        }
        const relativePath = normalizeRelative(
          directory === "" ? file.name : `${directory}/${file.name}`,
        );
        const absolutePath = resolveWithinRoot(resolved.root, relativePath);
        const result = await bb.sdk.files.write({
          hostId: resolved.hostId,
          path: absolutePath,
          rootPath: resolved.root,
          content: file.contentBase64,
          contentEncoding: "base64",
          createParents: true,
        });
        if (result.outcome === "written") written.push(relativePath);
      }
      if (written.length > 0) {
        markStructureChanged(resolved, {
          op: "add",
          entries: written.map((filePath) => ({ path: filePath, kind: "file" as const })),
        });
      }
      publishChanged(scope, resolved, directory, "structure");
      return { written };
    },

    async extractArchive({ scope, directory, files }) {
      const resolved = await requireScope(scope);
      const written: string[] = [];
      const skipped: string[] = [];
      for (const file of files) {
        const segments = file.relativePath.replace(/^\/+/, "").split("/");
        if (
          file.relativePath.startsWith("/") ||
          file.relativePath.includes("\\") ||
          segments.length === 0 ||
          segments.some((segment) => segment === "" || segment === "." || segment === "..")
        ) {
          skipped.push(file.relativePath);
          continue;
        }
        const target = normalizeRelative(
          directory === "" ? file.relativePath : `${directory}/${file.relativePath}`,
        );
        let absolutePath: string;
        try {
          absolutePath = resolveWithinRoot(resolved.root, target);
        } catch {
          skipped.push(file.relativePath);
          continue;
        }
        const result = await bb.sdk.files.write({
          hostId: resolved.hostId,
          path: absolutePath,
          rootPath: resolved.root,
          content: file.contentBase64,
          contentEncoding: "base64",
          createParents: true,
        });
        if (result.outcome === "written") written.push(target);
        else skipped.push(file.relativePath);
      }
      if (written.length > 0) {
        markStructureChanged(resolved, {
          op: "add",
          entries: written.map((filePath) => ({ path: filePath, kind: "file" as const })),
        });
        publishChanged(scope, resolved, directory, "structure");
      }
      return { written, skipped };
    },

    async gitChanges({ scope, force }) {
      const resolved = await requireScope(scope);
      // A project checkout has no environment, so there is nothing to diff.
      if (resolved.environmentId === null) return { kind: "not_git" as const };
      const envId = resolved.environmentId;
      const now = Date.now();

      if (force !== true) {
        const cached = gitChangesCache.get(envId);
        if (cached !== undefined) {
          const stale = now - cached.at >= GIT_CHANGES_CACHE_TTL_MS;
          if (cached.result.kind === "available") {
            return { ...cached.result, stale };
          }
          if (!stale) return cached.result;
        }
        const existing = inFlightGitChanges.get(envId);
        if (existing !== undefined) return await existing.promise;
      } else {
        const existing = inFlightGitChanges.get(envId);
        const lastMutation = lastGitMutationAt.get(envId) ?? 0;
        if (
          existing !== undefined &&
          existing.startedAt >= lastMutation &&
          now - existing.startedAt < 500
        ) {
          return await existing.promise;
        }
      }

      const startedAt = Date.now();
      const promise: Promise<GitChangesResult> = bb.sdk.environments
        .diffFiles({
          environmentId: envId,
          // Not "against a merge base": this is what the agent changed, which the
          // SDK reports without a base argument.
          target: "uncommitted",
        })
        .then((result): GitChangesResult => {
          if (result.outcome === "available") {
            const output: GitChangesResult = {
              kind: "available",
              shortstat: result.shortstat,
              mergeBaseRef: result.mergeBaseRef,
              truncated: result.truncated,
              stale: false,
              files: result.files.map((file) => ({
                path: file.path,
                changeKind: file.changeKind,
                origin: file.origin,
                additions: file.additions,
                deletions: file.deletions,
                binary: file.binary,
                previousPath: file.previousPath,
              })),
              patches: result.initialPatches.map((patch) => ({
                path: patch.path,
                patch: patch.patch,
              })),
            };
            const mutatedDuringDiff = (lastGitMutationAt.get(envId) ?? 0) > startedAt;
            if (!mutatedDuringDiff) {
              putBounded(gitChangesCache, envId, { at: Date.now(), result: output });
            }
            return output;
          }
          if (result.outcome === "not_applicable") {
            const output: GitChangesResult = { kind: "not_git" };
            putBounded(gitChangesCache, envId, { at: Date.now(), result: output });
            return output;
          }
          return { kind: "unavailable", message: result.failure.message };
        });

      const entry = { startedAt, promise };
      inFlightGitChanges.set(envId, entry);
      void promise.finally(() => {
        if (inFlightGitChanges.get(envId) === entry) {
          inFlightGitChanges.delete(envId);
        }
      });
      return await promise;
    },

    async gitFileDiff({ scope, path: relativePath }) {
      const resolved = await requireScope(scope);
      if (resolved.environmentId === null) return { kind: "not_git" as const };
      const result = await bb.sdk.environments.diffPatch({
        environmentId: resolved.environmentId,
        target: { type: "uncommitted" },
        // One path: the caller is opening a single file, and asking for the
        // whole change set again would re-transfer hundreds of patches.
        paths: [normalizeRelative(relativePath)],
      });
      if (result.outcome === "available") {
        const entry = result.patches[0];
        // A path the daemon dropped (renamed away, or unchanged) has no patch.
        if (entry === undefined) {
          return { kind: "available" as const, patch: "", truncated: false };
        }
        return {
          kind: "available" as const,
          patch: entry.patch,
          truncated: entry.truncated,
        };
      }
      if (result.outcome === "not_applicable") return { kind: "not_git" as const };
      return { kind: "unavailable" as const, message: result.failure.message };
    },
  });

  /**
   * `@`-mentions of workspace files in a thread composer. Shares the unified
   * workspace listing cache with Finder so opening a workspace warms mentions
   * and typing `@` never triggers a duplicate walk.
   */
  async function mentionEntries(_scope: Scope, resolved: ResolvedScope): Promise<FlatEntry[]> {
    const listed = await listEntries(resolved, false);
    return listed.entries;
  }

  bb.ui.registerMentionProvider({
    id: "file",
    label: "Finder",
    triggers: ["@"],
    async search({ query, projectId, threadId }) {
      const scope: Scope | null =
        threadId !== null
          ? { kind: "thread", id: threadId }
          : projectId !== null
            ? { kind: "project", id: projectId }
            : null;
      if (scope === null) return [];
      const resolved = await resolveScope(scope);
      if (!resolved.ok) return [];

      const needle = query.trim().toLowerCase();
      const entries = await mentionEntries(scope, resolved.scope);
      return entries
        .filter((entry) => entry.kind === "file")
        .filter((entry) => needle === "" || entry.path.toLowerCase().includes(needle))
        .slice(0, MENTION_SEARCH_LIMIT)
        .map((entry) => ({
          id: mentionId(scope, entry.path),
          title: entry.path,
          subtitle: resolved.scope.label,
          icon: "FileText",
        }));
    },
    async resolve(itemId) {
      const parsed = parseMentionId(itemId);
      if (parsed === null) return { context: `File: ${itemId} (unrecognized reference)` };
      const resolved = await resolveScope(parsed.scope);
      if (!resolved.ok) {
        return { context: `File: ${parsed.path} (${resolved.reason})` };
      }
      try {
        const file = await bb.sdk.files.read({
          hostId: resolved.scope.hostId,
          path: resolveWithinRoot(resolved.scope.root, parsed.path),
          rootPath: resolved.scope.root,
        });
        if (file.contentEncoding !== "utf8") {
          return {
            context: `File: ${parsed.path} (${resolved.scope.root}) — binary, ${file.sizeBytes} bytes, not attached`,
          };
        }
        if (parsed.range !== null) {
          // Sliced at send time, like the whole file: the lines may have moved
          // since the pill was inserted, and the agent should read what is
          // there now rather than a copy taken when the user clicked.
          const lines = file.content.split("\n").length;
          const slice = sliceLineRange(file.content, parsed.range);
          if (slice === null) {
            return {
              context: `File: ${parsed.path} (lines ${formatLineRange(parsed.range)} — the file has ${lines} lines, so the range is gone)`,
            };
          }
          const truncated = slice.length > MAX_EDITABLE_BYTES;
          const content = truncated ? slice.slice(0, MAX_EDITABLE_BYTES) : slice;
          return {
            context: [
              `File: ${parsed.path} (lines ${formatLineRange(parsed.range)})`,
              `Workspace root: ${resolved.scope.root}`,
              ...(truncated ? ["(truncated to the first 4 MB)"] : []),
              "",
              "```",
              content,
              "```",
            ].join("\n"),
          };
        }
        const truncated = file.sizeBytes > MAX_EDITABLE_BYTES;
        const content = truncated ? file.content.slice(0, MAX_EDITABLE_BYTES) : file.content;
        return {
          context: [
            `File: ${parsed.path}`,
            `Workspace root: ${resolved.scope.root}`,
            ...(truncated ? ["(truncated to the first 4 MB)"] : []),
            "",
            "```",
            content,
            "```",
          ].join("\n"),
        };
      } catch (error) {
        return {
          context: `File: ${parsed.path} (could not be read: ${error instanceof Error ? error.message : String(error)})`,
        };
      }
    },
  });

  bb.cli.register({
    name: "finder",
    summary: "Browse the files of a thread's workspace",
    commands: [
      { name: "tree", summary: "List the workspace's files", usage: "bb finder tree [--all] [--limit <n>]" },
      { name: "read", summary: "Print a file relative to the workspace root", usage: "bb finder read <path>" },
      { name: "root", summary: "Print the resolved workspace root and machine", usage: "bb finder root" },
    ],
    async run(argv, ctx) {
      const scope: Scope | null =
        ctx.threadId !== undefined
          ? { kind: "thread", id: ctx.threadId }
          : ctx.projectId !== undefined
            ? { kind: "project", id: ctx.projectId }
            : null;
      if (scope === null) {
        return { exitCode: 1, stderr: "No thread or project in context; run this inside a thread.\n" };
      }
      const resolved = await resolveScope(scope);
      if (!resolved.ok) return { exitCode: 1, stderr: `${resolved.reason}\n` };

      const [command, ...rest] = argv;
      switch (command) {
        case "root":
          return {
            exitCode: 0,
            stdout: `${resolved.scope.root}\nmachine: ${resolved.scope.hostName}\n`,
          };
        case "tree": {
          const limitFlag = rest.findIndex((arg) => arg === "--limit");
          const parsed = limitFlag === -1 ? Number.NaN : Number.parseInt(rest[limitFlag + 1] ?? "", 10);
          const limit = Number.isFinite(parsed) && parsed > 0 ? parsed : 500;
          const listed = await listEntries(resolved.scope, rest.includes("--all"));
          const shown = listed.entries.slice(0, limit);
          const lines = shown.map((entry) =>
            entry.kind === "directory" ? `${entry.path}/` : entry.path,
          );
          if (shown.length < listed.entries.length) {
            lines.push(`(showing ${shown.length} of ${listed.entries.length} entries)`);
          }
          return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
        }
        case "read": {
          const relativePath = rest.find((arg) => !arg.startsWith("--"));
          if (relativePath === undefined) break;
          const file = await bb.sdk.files.read({
            hostId: resolved.scope.hostId,
            path: resolveWithinRoot(resolved.scope.root, relativePath),
            rootPath: resolved.scope.root,
          });
          if (file.contentEncoding !== "utf8") {
            const office = officeKindFor(relativePath);
            return {
              exitCode: 1,
              stderr:
                office !== null
                  ? `${relativePath} is a ${office} file (${file.sizeBytes} bytes); the Finder pane renders it, the CLI prints text only.\n`
                  : `${relativePath} is not text.\n`,
            };
          }
          // CLI output is a bounded surface — BB refuses a plugin command whose
          // output exceeds 1 MiB — so a large file prints a head and says so
          // rather than failing the whole command on the host's limit. The head
          // is cut on a UTF-8 boundary: a byte budget is what the host counts,
          // and half a code point would be invalid output.
          const head = utf8Head(file.content, CLI_READ_MAX_BYTES);
          if (head.truncated) {
            return {
              exitCode: 0,
              stdout: `${head.text}\n\n(truncated: showing the first ${head.bytes} bytes of ${file.sizeBytes})\n`,
            };
          }
          return { exitCode: 0, stdout: file.content };
        }
        default:
          break;
      }
      return {
        exitCode: 1,
        stderr: "Usage: bb finder tree [--all] [--limit <n>] | bb finder read <path> | bb finder root\n",
      };
    },
  });

}
