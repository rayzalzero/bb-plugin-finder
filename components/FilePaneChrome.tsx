import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/** A toolbar action shared by Finder's editor and BB's file tab. */
export function PaneToolbarButton({
  label,
  icon,
  glyph,
  glyphClassName,
  onClick,
  active,
  disabled,
}: {
  label: string;
  /** A BB icon-catalog name; unknown names fall back to a lightning bolt. */
  icon?: string;
  /**
   * A text glyph for what the icon catalog has no icon for — bold, italic,
   * list bullets and the like. Word and Docs toolbars use letters for the
   * same reason: the glyphs are the format they toggle.
   */
  glyph?: string;
  glyphClassName?: string;
  onClick(): void;
  active?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "rounded p-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-40",
        active === true && "bg-accent text-accent-foreground",
      )}
    >
      {icon !== undefined ? (
        <Icon name={icon} aria-hidden className="size-3.5" />
      ) : (
        <span aria-hidden className={cn("select-none text-xs leading-none", glyphClassName)}>
          {glyph}
        </span>
      )}
    </button>
  );
}

/** A strip above the editor for a save conflict or a failed read/write. */
export function PaneNotice({
  children,
  tone,
}: {
  children: React.ReactNode;
  tone: "warning" | "error";
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs",
        tone === "warning" ? "bg-amber-500/10 text-amber-200" : "bg-destructive/10 text-destructive",
      )}
    >
      {children}
    </div>
  );
}

/** The whole pane when there is no file to show: loading, empty, or failed. */
export function PaneCentered({
  children,
  tone,
}: {
  children: React.ReactNode;
  tone?: "error";
}) {
  return (
    <div
      className={cn(
        "flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs",
        tone === "error" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {children}
    </div>
  );
}
