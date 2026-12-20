/**
 * Editor preferences that belong to the user rather than to a workspace: they
 * are read by the Finder panel and by BB's own file tab, so both write the
 * same key and changing one changes the other.
 */

export const LINE_WRAP_KEY = "finder:line-wrap";
export const AUTOSAVE_KEY = "finder:autosave";
/** Whether the symbol outline under the file tree is showing. */
export const OUTLINE_KEY = "finder:outline";
/** How tall the outline is, in pixels, as the user last dragged it. */
export const OUTLINE_HEIGHT_KEY = "finder:outline-height";
/** Whether the diff viewer draws one column or two. */
export const DIFF_LAYOUT_KEY = "finder:diff-layout";
/**
 * Whether a Markdown file is edited with its formatting drawn (rich markdown)
 * or as source. User-level, like line wrap: it is a way of looking at the
 * editor, not a property of the workspace.
 */
export const MARKDOWN_RICH_KEY = "finder:markdown-rich";
/** On by default: rendering the formatting is the point of a markdown editor. */
export const MARKDOWN_RICH_DEFAULT = true;

/** Whether the live markdown toolbar is pinned visible or auto-hides. */
export const LIVE_TOOLBAR_PIN_KEY = "finder:live-toolbar-pinned";

/** How long typing settles before an auto-save writes. */
export const AUTOSAVE_DELAY_MS = 1200;

export function readPref(key: string, fallback: string): string {
  try {
    return window.localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

export function writePref(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // A blocked storage API must not break Finder.
  }
}

export function readPrefFlag(key: string, fallback: boolean): boolean {
  return readPref(key, String(fallback)) === "true";
}
