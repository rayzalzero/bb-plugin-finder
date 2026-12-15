import { PaneToolbarButton } from "./FilePaneChrome";
import type { MarkdownCommand, MarkdownFormatState } from "@/lib/markdown-format";

const HEADING_LEVELS = [0, 1, 2, 3, 4, 5, 6] as const;

interface MarkdownToolbarProps {
  /** What the selection currently is; null until the editor has reported. */
  state: MarkdownFormatState | null;
  disabled: boolean;
  onCommand(command: MarkdownCommand): void;
}

/**
 * Formatting controls for a Markdown file. Every button is a text edit — a
 * marker wrapped around the selection, a prefix on the selected lines — so the
 * file keeps being Markdown and the saved bytes stay the ones the user typed.
 */
export function MarkdownToolbar({ state, disabled, onCommand }: MarkdownToolbarProps) {
  const active = (value: boolean | undefined): boolean => value === true;

  return (
    <div
      className="flex flex-wrap items-center gap-0.5 border-b border-border/60 bg-muted/20 px-2 py-1"
      role="toolbar"
      aria-label="Markdown formatting"
    >
      <select
        aria-label="Paragraph style"
        title="Paragraph style"
        value={state?.heading ?? 0}
        disabled={disabled}
        onChange={(event) =>
          onCommand({ kind: "heading", level: Number(event.target.value) as 0 | 1 | 2 | 3 | 4 | 5 | 6 })
        }
        className="h-6 rounded border border-border bg-background px-1 text-[11px] text-foreground disabled:opacity-40"
      >
        {HEADING_LEVELS.map((level) => (
          <option key={level} value={level}>
            {level === 0 ? "Paragraph" : `Heading ${level}`}
          </option>
        ))}
      </select>

      <Divider />

      <PaneToolbarButton
        label="Bold (Ctrl/Cmd+B)"
        glyph="B"
        glyphClassName="font-bold"
        active={active(state?.bold)}
        disabled={disabled}
        onClick={() => onCommand({ kind: "inline", marker: "**" })}
      />
      <PaneToolbarButton
        label="Italic (Ctrl/Cmd+I)"
        glyph="I"
        glyphClassName="italic"
        active={active(state?.italic)}
        disabled={disabled}
        onClick={() => onCommand({ kind: "inline", marker: "*" })}
      />
      <PaneToolbarButton
        label="Strikethrough"
        glyph="S"
        glyphClassName="line-through"
        active={active(state?.strike)}
        disabled={disabled}
        onClick={() => onCommand({ kind: "inline", marker: "~~" })}
      />
      <PaneToolbarButton
        label="Inline code"
        icon="Code"
        active={active(state?.code)}
        disabled={disabled}
        onClick={() => onCommand({ kind: "inline", marker: "`" })}
      />

      <Divider />

      <PaneToolbarButton
        label="Bulleted list"
        glyph={"\u2022"}
        active={active(state?.bullet)}
        disabled={disabled}
        onClick={() => onCommand({ kind: "prefix", prefix: "bullet" })}
      />
      <PaneToolbarButton
        label="Numbered list"
        glyph="1."
        active={active(state?.ordered)}
        disabled={disabled}
        onClick={() => onCommand({ kind: "prefix", prefix: "ordered" })}
      />
      <PaneToolbarButton
        label="Task list"
        icon="ListTodo"
        active={active(state?.task)}
        disabled={disabled}
        onClick={() => onCommand({ kind: "prefix", prefix: "task" })}
      />

      <Divider />

      <PaneToolbarButton
        label="Quote"
        glyph={"\u275D"}
        glyphClassName="font-serif"
        active={active(state?.quote)}
        disabled={disabled}
        onClick={() => onCommand({ kind: "prefix", prefix: "quote" })}
      />
      <PaneToolbarButton
        label="Code block"
        glyph="</>"
        glyphClassName="font-mono text-[10px]"
        disabled={disabled}
        onClick={() => onCommand({ kind: "fence" })}
      />
      <PaneToolbarButton
        label="Link (Ctrl/Cmd+K)"
        icon="Link"
        disabled={disabled}
        onClick={() => onCommand({ kind: "link" })}
      />
      <PaneToolbarButton
        label="Divider"
        icon="Minus"
        disabled={disabled}
        onClick={() => onCommand({ kind: "rule" })}
      />
    </div>
  );
}

function Divider() {
  return <span aria-hidden className="mx-1 h-4 w-px bg-border" />;
}
