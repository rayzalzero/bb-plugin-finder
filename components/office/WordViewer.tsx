import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { experimental_useCodeTheme } from "@get-bb/plugin-sdk/app";
import { DocxEditor, type DocxEditorRef } from "@eigenpal/docx-editor-react";
import "@eigenpal/docx-editor-react/styles.css";
import { base64ToBytes, bytesToBase64 } from "@/lib/text";
import type { OfficeViewerProps } from "./OfficeViewer";

/**
 * The Word viewer: the same DOCX editor VS Code's Office Viewer uses — a
 * WYSIWYG over the real document, `.docx` in, `.docx` out.
 *
 * The editor loads its buffer at mount, so an external change to the file
 * remounts it (a new `generation`); the editor's own serialized bytes are
 * never re-parsed, which keeps the caret and the undo history alive across
 * emits and saves.
 */
export default function WordViewer({
  value,
  encoding,
  handle,
  onChange,
  onRequestSave,
}: OfficeViewerProps) {
  const editorRef = useRef<DocxEditorRef | null>(null);
  const lastEmitted = useRef<string | null>(null);
  const emitTimer = useRef<number | null>(null);
  const [generation, setGeneration] = useState(0);
  const codeTheme = experimental_useCodeTheme();

  const bytes = useMemo(
    () =>
      encoding === "base64"
        ? base64ToBytes(value)
        : new TextEncoder().encode(value),
    [value, encoding],
  );

  // A value equal to the last emit is the viewer's own work landing; anything
  // else is a new document on disk, and the editor must load it afresh.
  useEffect(() => {
    if (value === lastEmitted.current) return;
    setGeneration((count) => count + 1);
  }, [value]);

  const serialize = useCallback(async (): Promise<string | null> => {
    const editor = editorRef.current;
    if (editor === null) return null;
    const buffer = await editor.save();
    return buffer === null ? null : bytesToBase64(new Uint8Array(buffer));
  }, []);

  const emit = useCallback(
    (serialized: string) => {
      lastEmitted.current = serialized;
      onChange(serialized);
    },
    [onChange],
  );

  // Word serialization is heavier than a spreadsheet's, so the draft emit waits
  // longer; Save flushes it, so the wait never loses an edit.
  const scheduleEmit = useCallback(() => {
    if (emitTimer.current !== null) window.clearTimeout(emitTimer.current);
    emitTimer.current = window.setTimeout(() => {
      emitTimer.current = null;
      void serialize().then((serialized) => {
        if (serialized !== null) emit(serialized);
      });
    }, 500);
  }, [emit, serialize]);

  const flush = useCallback(async (): Promise<string | null> => {
    if (emitTimer.current !== null) {
      window.clearTimeout(emitTimer.current);
      emitTimer.current = null;
    }
    const serialized = await serialize();
    if (serialized !== null) emit(serialized);
    return serialized;
  }, [emit, serialize]);

  useEffect(() => {
    handle.flush = flush;
    return () => {
      handle.flush = null;
      if (emitTimer.current !== null) window.clearTimeout(emitTimer.current);
    };
  }, [flush, handle]);

  return (
    <div className="h-full w-full overflow-auto bg-background">
      <DocxEditor
        key={generation}
        documentBuffer={bytes}
        mode="editing"
        colorMode={codeTheme.mode === "dark" ? "dark" : "light"}
        // The file comes from the workspace, not a picker: File > Open would
        // load a second, unrelated document into the pane.
        showFileOpen={false}
        onChange={scheduleEmit}
        onSave={(buffer) => {
          // The editor's own save hands over the bytes; the pane still writes
          // them, guard and conflict handling included.
          emit(bytesToBase64(new Uint8Array(buffer)));
          onRequestSave();
        }}
        ref={editorRef}
      />
    </div>
  );
}