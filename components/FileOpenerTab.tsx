import { useCallback, useEffect, useRef, useState } from "react";
import {
  useRealtime,
  useRpc,
  type PluginFileOpenerProps,
  type PluginFileOpenerSource,
} from "@get-bb/plugin-sdk/app";
import { FilePane, copyToClipboard, type SaveState } from "@/components/FilePane";
import { useAddToChat } from "@/components/use-add-to-chat";
import type { OfficeHandle } from "@/components/office/OfficeViewer";
import {
  AUTOSAVE_DELAY_MS,
  AUTOSAVE_KEY,
  LINE_WRAP_KEY,
  MARKDOWN_RICH_DEFAULT,
  MARKDOWN_RICH_KEY,
  readPrefFlag,
  writePref,
} from "@/lib/prefs";
import { CHANGED_CHANNEL } from "@/lib/channels";
import type { rpcContract, ReadResult } from "../server.js";
import { defaultFileViewMode, type FileViewMode } from "@/lib/file-kind";
import type { ScopeRef } from "@/lib/route";

/**
 * A file BB opened through this plugin's `fileOpener`.
 *
 * BB hands a file reference — a chat link, the environment diff panel, any
 * surface that opens a file — to whichever opener is registered for the
 * extension, and this component is what the user gets. It renders the same
 * `FilePane` as the Finder panel, so the file looks and behaves identically
 * whichever surface opened it: markdown as a preview with the source one click
 * away, code in the editor, line references landing on their line.
 *
 * The source names where the file lives, and only a workspace maps onto a scope
 * the backend can resolve; thread-storage and host paths are BB's own business,
 * so those delegate to `Original` rather than failing in a pane of their own.
 */
export function FileOpenerTab({
  path,
  source,
  experimental_lineRange,
  Original,
}: PluginFileOpenerProps) {
  const scope = source.kind === "workspace" ? scopeOfSource(source) : null;

  if (scope === null) return <Original />;
  return (
    <WorkspaceFileTab
      // A new path is a new document: keying here drops the previous file's
      // read, draft, and undo history rather than carrying them across.
      key={path}
      path={path}
      scope={scope}
      lineRange={experimental_lineRange ?? null}
    />
  );
}

function scopeOfSource(source: PluginFileOpenerSource): ScopeRef | null {
  if (source.environmentId !== null) return { kind: "environment", id: source.environmentId };
  if (source.threadId !== null) return { kind: "thread", id: source.threadId };
  if (source.projectId !== null) return { kind: "project", id: source.projectId };
  return null;
}

interface WorkspaceFileTabProps {
  path: string;
  scope: ScopeRef;
  /** Lines BB asked to reveal, or null when the reference named no line. */
  lineRange: { startLineNumber: number; endLineNumber: number } | null;
}

function WorkspaceFileTab({ path, scope, lineRange }: WorkspaceFileTabProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [file, setFile] = useState<ReadResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [sha256, setSha256] = useState<string | null>(null);
  const [save, setSave] = useState<SaveState>({ kind: "clean" });
  // Same starting mode as the Finder panel: markdown opens editable with its
  // formatting drawn, HTML opens as a rendered preview.
  const [mode, setMode] = useState<FileViewMode>("edit");
  const [autosave, setAutosave] = useState(() => readPrefFlag(AUTOSAVE_KEY, false));
  const [lineWrap, setLineWrap] = useState(() => readPrefFlag(LINE_WRAP_KEY, true));
  const [richMarkdown, setRichMarkdown] = useState(() =>
    readPrefFlag(MARKDOWN_RICH_KEY, MARKDOWN_RICH_DEFAULT),
  );
  const addToChat = useAddToChat(scope);
  // The office pane registers its serializer here; the Save button flushes it
  // before writing, exactly as the Finder panel does.
  const officeHandle = useRef<OfficeHandle>({ flush: null }).current;

  const text =
    draft !== null && file !== null && file.kind === "text"
      ? draft
      : file !== null && file.kind === "text"
        ? file.content
        : null;
  const officeDocument =
    draft !== null && file !== null && file.kind === "office" ? draft : file !== null && file.kind === "office" ? file.content : null;
  const editable =
    file !== null && ((file.kind === "text" && file.editable) || file.kind === "office");
  const dirty =
    draft !== null &&
    file !== null &&
    (file.kind === "text" || file.kind === "office") &&
    draft !== file.content;

  const read = useCallback(() => {
    void rpc
      .call("read", { scope, path })
      .then((next) => {
        setFile(next);
        setError(null);
        setDraft(null);
        // The read's hash is what the first write is based on; dropping it would
        // make every save an unconditional overwrite of whatever an agent wrote
        // in the meantime, which is exactly what the guard exists to prevent.
        setSha256(next.kind === "text" || next.kind === "office" ? next.sha256 : null);
        setMode(defaultFileViewMode(path));
        setSave({ kind: "clean" });
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : String(cause));
      });
  }, [path, rpc, scope]);

  useEffect(read, [read]);

  const inFlightCheck = useRef(false);
  const checkFreshness = useCallback(() => {
    if (inFlightCheck.current) return;
    if (save.kind === "saving") return;
    if (file === null) return;

    inFlightCheck.current = true;
    void rpc
      .call("read", { scope, path })
      .then((next) => {
        inFlightCheck.current = false;
        const changed =
          next.kind === "text" || next.kind === "office"
            ? sha256 !== next.sha256
            : file.kind !== next.kind ||
              file.sizeBytes !== next.sizeBytes ||
              (next.kind === "image" && file.kind === "image" && file.dataUrl !== next.dataUrl);

        if (!changed) return;

        if (dirty) {
          if (save.kind !== "conflict") {
            setSave({ kind: "conflict" });
          }
          return;
        }

        setFile(next);
        setDraft(null);
        setSha256(next.kind === "text" || next.kind === "office" ? next.sha256 : null);
        setSave({ kind: "clean" });
      })
      .catch((cause: unknown) => {
        inFlightCheck.current = false;
        if (!dirty) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      });
  }, [dirty, file, path, rpc, save.kind, scope, sha256]);

  useRealtime(CHANGED_CHANNEL, (payload) => {
    const changed = payload as { scope?: { kind?: unknown; id?: unknown }; path?: unknown } | null;
    const ref = changed?.scope;
    if (ref === undefined || typeof ref.kind !== "string" || typeof ref.id !== "string") return;
    if (`${scope.kind}:${scope.id}` !== `${ref.kind}:${ref.id}`) return;
    if (changed?.path === path) {
      checkFreshness();
    }
  });

  useEffect(() => {
    const onFocus = () => checkFreshness();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") checkFreshness();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") checkFreshness();
    }, 2500);

    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.clearInterval(interval);
    };
  }, [checkFreshness]);

  const write = useCallback(
    (content: string, options?: { force: boolean }) => {
      setSave({ kind: "saving" });
      // Answering a conflict with "keep my text" means the hash the draft was
      // based on is the stale one; sending it again conflicts on every retry.
      const guard = options?.force === true ? null : sha256;
      void rpc
        .call("write", {
          scope,
          path,
          content,
          ...(file !== null && file.kind === "office" ? { contentEncoding: file.encoding } : {}),
          ...(guard === null ? {} : { expectedSha256: guard }),
        })
        .then((result) => {
          if (result.outcome === "conflict") {
            setSave({ kind: "conflict" });
            return;
          }
          setFile((current) => {
            if (current === null) return current;
            if (current.kind === "text") {
              return { ...current, content, sha256: result.sha256, sizeBytes: result.sizeBytes };
            }
            if (current.kind === "office") {
              return {
                ...current,
                content,
                sha256: result.sha256,
                sizeBytes: result.sizeBytes,
              };
            }
            return current;
          });
          setDraft((current) => (current === content ? null : current));
          setSha256(result.sha256);
          setSave({ kind: "clean" });
        })
        .catch((cause: unknown) => {
          setSave({
            kind: "error",
            message: cause instanceof Error ? cause.message : String(cause),
          });
        });
    },
    [file, path, rpc, scope, sha256],
  );

  // Auto-save, off by default and shared with the Finder panel: the setting
  // means the same thing in both places, so it lives in one key.
  const writeRef = useRef(write);
  writeRef.current = write;
  useEffect(() => {
    // Only a clean tab is auto-written: a conflict waits for the user's Reload
    // or Save again, and a failed write waits for Retry, so the timer cannot
    // loop against a file the user is being asked about.
    if (!autosave || !dirty || !editable || save.kind !== "clean") return;
    const timer = window.setTimeout(() => writeRef.current(draft ?? ""), AUTOSAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [autosave, dirty, draft, editable, save.kind]);

  return (
    <FilePane
      path={path}
      file={file}
      error={error}
      text={text}
      dirty={dirty}
      mode={mode}
      save={save}
      autosave={autosave}
      lineWrap={lineWrap}
      richMarkdown={richMarkdown}
      revealLine={lineRange === null ? null : lineRange.startLineNumber}
      onToggleLineWrap={() => {
        const next = !lineWrap;
        setLineWrap(next);
        writePref(LINE_WRAP_KEY, String(next));
      }}
      onToggleAutosave={() => {
        const next = !autosave;
        setAutosave(next);
        writePref(AUTOSAVE_KEY, String(next));
      }}
      onToggleRichMarkdown={() => {
        // One key for both surfaces: a preference about how markdown looks is
        // not a property of the tab that happens to be open.
        const next = !richMarkdown;
        setRichMarkdown(next);
        writePref(MARKDOWN_RICH_KEY, String(next));
      }}
      onChangeDraft={(_path, next) => setDraft(next)}
      onSave={(_path, options) => write(options?.content ?? draft ?? "", options)}
      officeDocument={officeDocument}
      officeHandle={officeHandle}
      scope={scope}
      onReload={read}
      onSetMode={(_path, next) => setMode(next)}
      onCopyContent={(_path, contents) => copyToClipboard(contents, "Contents")}
      onCopyPath={(target) => copyToClipboard(target, "Path")}
      onAddToChat={addToChat}
    />
  );
}
