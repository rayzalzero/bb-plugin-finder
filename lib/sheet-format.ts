import type * as ExcelJS from "exceljs";
import * as XLSX from "xlsx";

/**
 * Presentation helpers for the spreadsheet viewer: turn an ExcelJS style into
 * inline CSS, format a cell's value with its number format, and parse what a
 * user typed into a cell value.
 *
 * ExcelJS stores arbitrary workbook styles; the grid draws them itself, so the
 * mapping lives here as pure functions the viewer can call per visible cell.
 */

export interface SheetCellCss {
  color?: string;
  backgroundColor?: string;
  backgroundImage?: string;
  fontWeight?: number;
  fontStyle?: "italic" | "normal";
  textDecoration?: string;
  fontFamily?: string;
  fontSize?: string;
  borderTop?: string;
  borderRight?: string;
  borderBottom?: string;
  borderLeft?: string;
  paddingLeft?: string;
  whiteSpace?: "pre-wrap" | "nowrap";
  textAlign?: "left" | "center" | "right";
  verticalAlign?: "top" | "middle" | "bottom";
}

export type SheetCellAlign = "left" | "center" | "right" | undefined;

export interface ThemePalette {
  /** Theme colour slots in OOXML index order. */
  colors: string[];
}

const DEFAULT_THEME_COLORS = [
  "#ffffff", // 0 lt1 / background 1
  "#000000", // 1 dk1 / text 1
  "#eeece1", // 2 lt2
  "#1f497d", // 3 dk2
  "#4f81bd", // 4 accent1
  "#c0504d", // 5 accent2
  "#9bbb59", // 6 accent3
  "#8064a2", // 7 accent4
  "#4bacc6", // 8 accent5
  "#f79646", // 9 accent6
  "#0000ff", // 10 hlink
  "#800080", // 11 folHlink
];

type ThemeCarrier = { _themes?: Record<string, string> };

const THEME_SLOT_ORDER = [
  "lt1",
  "dk1",
  "lt2",
  "dk2",
  "accent1",
  "accent2",
  "accent3",
  "accent4",
  "accent5",
  "accent6",
  "hlink",
  "folHlink",
] as const;

/**
 * Read the workbook's theme colours once, so cells styled with `{ theme: n }`
 * (Excel's default text colour is theme 1, many fills are theme accents) paint
 * the colour the workbook actually defines rather than a guess.
 */
export function themePalette(workbook: ExcelJS.Workbook): ThemePalette {
  const theme = (workbook as unknown as ThemeCarrier)._themes?.theme1;
  if (typeof theme !== "string") return { colors: [...DEFAULT_THEME_COLORS] };
  const colors = [...DEFAULT_THEME_COLORS];
  for (const slot of THEME_SLOT_ORDER) {
    const index = THEME_SLOT_ORDER.indexOf(slot);
    const block = new RegExp(
      `<a:${slot}\\b[^>]*>([\\s\\S]*?)<\\/a:${slot}>`,
      "i",
    ).exec(theme);
    if (block === null) continue;
    const srgb = /<a:srgbClr\s+val="([0-9A-Fa-f]{6})"/.exec(block[1]);
    const sys = /<a:sysClr\b[^>]*lastClr="([0-9A-Fa-f]{6})"/.exec(block[1]);
    const hex = srgb?.[1] ?? sys?.[1];
    if (hex !== undefined) colors[index] = `#${hex.toLowerCase()}`;
  }
  // Excel numbers `dk1` as 1 and `lt1` as 0 on the color scheme itself, but a
  // cell's `{ theme: 0 }` is the light background and `{ theme: 1 }` the dark
  // text — matching the slot order above.
  return { colors };
}

const INDEXED_COLORS: Record<number, string> = {
  0: "#000000", 1: "#ffffff", 2: "#ff0000", 3: "#00ff00", 4: "#0000ff",
  5: "#ffff00", 6: "#ff00ff", 7: "#00ffff", 8: "#000000", 9: "#ffffff",
  10: "#ff0000", 11: "#00ff00", 12: "#0000ff", 13: "#ffff00", 14: "#ff00ff",
  15: "#00ffff", 16: "#800000", 17: "#008000", 18: "#000080", 19: "#808000",
  20: "#800080", 21: "#008080", 22: "#c0c0c0", 23: "#808080", 24: "#9999ff",
  25: "#993366", 26: "#ffffcc", 27: "#ccffff", 28: "#660066", 29: "#ff8080",
  30: "#0066cc", 31: "#ccccff", 32: "#000080", 33: "#ff00ff", 34: "#ffff00",
  35: "#00ffff", 36: "#800080", 37: "#800000", 38: "#008080", 39: "#0000ff",
  40: "#00ccff", 41: "#ccffff", 42: "#ccffcc", 43: "#ffff99", 44: "#99ccff",
  45: "#ff99cc", 46: "#cc99ff", 47: "#ffcc99", 48: "#3366ff", 49: "#33cccc",
  50: "#99cc00", 51: "#ffcc00", 52: "#ff9900", 53: "#ff6600", 54: "#666699",
  55: "#969696", 56: "#003366", 57: "#339966", 58: "#003300", 59: "#333300",
  60: "#993300", 61: "#993366", 62: "#333399", 63: "#333333", 64: "#000000",
  65: "#ffffff",
};

function parseHex(hex: string): { r: number; g: number; b: number } | null {
  const value = hex.replace(/^#/, "");
  if (!/^[0-9A-Fa-f]{6}$/.test(value)) return null;
  return {
    r: Number.parseInt(value.slice(0, 2), 16),
    g: Number.parseInt(value.slice(2, 4), 16),
    b: Number.parseInt(value.slice(4, 6), 16),
  };
}

function toHex(r: number, g: number, b: number): string {
  const part = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${part(r)}${part(g)}${part(b)}`;
}

/** Approximate Excel's tint: lighten toward white, darken toward black. */
function applyTint(hex: string, tint: number): string {
  const rgb = parseHex(hex);
  if (rgb === null || !Number.isFinite(tint) || tint === 0) return hex;
  const target = tint > 0 ? 255 : 0;
  const amount = Math.min(1, Math.abs(tint));
  return toHex(
    rgb.r + (target - rgb.r) * amount,
    rgb.g + (target - rgb.g) * amount,
    rgb.b + (target - rgb.b) * amount,
  );
}

export function colorToCss(
  color: Partial<ExcelJS.Color> | undefined,
  palette: ThemePalette,
): string | undefined {
  if (color === undefined || color === null) return undefined;
  // ExcelJS' Color type omits `tint`/`indexed` even though the reader fills
  // them in for theme and palette colours, so read them off a loose view.
  const raw = color as Partial<ExcelJS.Color> & { tint?: number; indexed?: number };
  if (typeof raw.argb === "string" && /^[0-9A-Fa-f]{6,8}$/.test(raw.argb)) {
    const hex = `#${raw.argb.slice(-6).toLowerCase()}`;
    return typeof raw.tint === "number" ? applyTint(hex, raw.tint) : hex;
  }
  if (typeof raw.theme === "number") {
    const base = palette.colors[raw.theme] ?? "#000000";
    return typeof raw.tint === "number" ? applyTint(base, raw.tint) : base;
  }
  if (typeof raw.indexed === "number") {
    const base = INDEXED_COLORS[raw.indexed];
    if (base === undefined) return undefined;
    return typeof raw.tint === "number" ? applyTint(base, raw.tint) : base;
  }
  return undefined;
}

const BORDER_CSS: Record<string, string> = {
  thin: "1px solid",
  hair: "1px dotted",
  dotted: "1px dotted",
  dashed: "1px dashed",
  medium: "2px solid",
  mediumDashed: "2px dashed",
  mediumDashDot: "2px dashed",
  mediumDashDotDot: "2px dashed",
  dashDot: "1px dashed",
  dashDotDot: "1px dashed",
  slantDashDot: "1px dashed",
  thick: "3px solid",
  double: "3px double",
};

function borderSideCss(
  side: Partial<ExcelJS.Border> | undefined,
  palette: ThemePalette,
): string | undefined {
  if (side === undefined || side === null || side.style === undefined) return undefined;
  const line = BORDER_CSS[side.style] ?? "1px solid";
  const color = colorToCss(side.color, palette) ?? "#000000";
  return `${line} ${color}`;
}

/**
 * Map an ExcelJS cell style onto the handful of inline styles the grid draws.
 * Everything unmapped is simply not drawn — never a reason to fail the render.
 */
export function styleToCss(
  style: Partial<ExcelJS.Style> | undefined,
  palette: ThemePalette,
): SheetCellCss {
  if (style === undefined || style === null) return {};
  const css: SheetCellCss = {};
  const font = style.font;
  if (font !== undefined && font !== null) {
    if (font.bold === true) css.fontWeight = 700;
    if (font.italic === true) css.fontStyle = "italic";
    if (font.strike === true) css.textDecoration = "line-through";
    if (font.underline !== undefined && font.underline !== false && font.underline !== "none") {
      css.textDecoration = css.textDecoration === undefined ? "underline" : "underline line-through";
    }
    if (typeof font.size === "number") css.fontSize = `${Math.round(font.size * 4 / 3 * 10) / 10}px`;
    if (typeof font.name === "string" && font.name !== "") css.fontFamily = font.name;
    const color = colorToCss(font.color, palette);
    if (color !== undefined) css.color = color;
  }
  const fill = style.fill;
  if (fill !== undefined && fill !== null) {
    if (fill.type === "pattern" && fill.pattern === "solid") {
      const bg = colorToCss(fill.fgColor, palette) ?? colorToCss(fill.bgColor, palette);
      if (bg !== undefined) css.backgroundColor = bg;
    } else if (fill.type === "gradient" && Array.isArray(fill.stops) && fill.stops.length > 0) {
      const stops = fill.stops
        .map((stop) => `${colorToCss(stop.color, palette) ?? "transparent"} ${Math.round(stop.position * 100)}%`)
        .join(", ");
      const angle = "degree" in fill && typeof fill.degree === "number" ? fill.degree : 90;
      css.backgroundImage = `linear-gradient(${Math.round(angle)}deg, ${stops})`;
    }
  }
  const borders = style.border;
  if (borders !== undefined && borders !== null) {
    const top = borderSideCss(borders.top, palette);
    const right = borderSideCss(borders.right, palette);
    const bottom = borderSideCss(borders.bottom, palette);
    const left = borderSideCss(borders.left, palette);
    if (top !== undefined) css.borderTop = top;
    if (right !== undefined) css.borderRight = right;
    if (bottom !== undefined) css.borderBottom = bottom;
    if (left !== undefined) css.borderLeft = left;
  }
  const alignment = style.alignment;
  if (alignment !== undefined && alignment !== null) {
    switch (alignment.horizontal) {
      case "left":
      case "center":
      case "right":
        css.textAlign = alignment.horizontal;
        break;
      case "centerContinuous":
        css.textAlign = "center";
        break;
      case "justify":
      case "distributed":
        css.textAlign = "left";
        break;
      default:
        break;
    }
    switch (alignment.vertical) {
      case "top":
      case "middle":
      case "bottom":
        css.verticalAlign = alignment.vertical;
        break;
      default:
        break;
    }
    if (alignment.wrapText === true) css.whiteSpace = "pre-wrap";
    if (typeof alignment.indent === "number" && alignment.indent > 0) {
      css.paddingLeft = `${Math.round(6 + alignment.indent * 8)}px`;
    }
  }
  return css;
}

/** The alignment a value gets when the cell style does not name one. */
export function defaultAlignFor(value: unknown): "left" | "right" | "center" {
  if (value === null || value === undefined) return "left";
  if (typeof value === "number") return "right";
  if (typeof value === "boolean") return "center";
  if (value instanceof Date) return "right";
  if (typeof value === "object") {
    if ("error" in (value as object)) return "center";
    if ("formula" in (value as object) || "sharedFormula" in (value as object)) {
      const result = (value as { result?: unknown }).result;
      if (typeof result === "number" || result instanceof Date) return "right";
      if (typeof result === "boolean") return "center";
    }
  }
  return "left";
}

const EXCEL_EPOCH_OFFSET_DAYS = 25569;

/** Excel's serial day number for a Date, using the workbook's date system. */
export function dateToExcelSerial(date: Date, date1904: boolean): number {
  return date.getTime() / 86_400_000 + EXCEL_EPOCH_OFFSET_DAYS - (date1904 ? 1462 : 0);
}

function formatNumberWithFormat(value: number, numFmt: string): string {
  if (numFmt === "" || numFmt.toLowerCase() === "general") return String(value);
  try {
    return String(XLSX.SSF.format(numFmt, value));
  } catch {
    return String(value);
  }
}

/** A Date as plain text when no number format says otherwise. */
function formatDateFallback(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const y = date.getUTCFullYear();
  const m = pad(date.getUTCMonth() + 1);
  const d = pad(date.getUTCDate());
  const hh = date.getUTCHours();
  const mm = date.getUTCMinutes();
  const ss = date.getUTCSeconds();
  if (hh === 0 && mm === 0 && ss === 0) return `${y}-${m}-${d}`;
  return `${y}-${m}-${d} ${pad(hh)}:${pad(mm)}`;
}

/** The text a cell shows, following its number format the way Excel does. */
export function formatValueText(
  value: ExcelJS.CellValue,
  numFmt: string | undefined,
  date1904: boolean,
): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    return numFmt === undefined ? String(value) : formatNumberWithFormat(value, numFmt);
  }
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "string") return value;
  if (value instanceof Date) {
    if (numFmt !== undefined && numFmt !== "" && numFmt.toLowerCase() !== "general") {
      return formatNumberWithFormat(dateToExcelSerial(value, date1904), numFmt);
    }
    return formatDateFallback(value);
  }
  if (typeof value === "object") {
    if ("richText" in value) {
      return (value.richText ?? []).map((run) => run.text ?? "").join("");
    }
    if ("error" in value) return String(value.error);
    if ("formula" in value || "sharedFormula" in value) {
      const result = (value as { result?: unknown }).result;
      const formula = (value as { formula?: string }).formula;
      if (result !== undefined && result !== null) {
        return formatValueText(result as ExcelJS.CellValue, numFmt, date1904);
      }
      return formula !== undefined ? `=${formula}` : "";
    }
    if ("hyperlink" in value) {
      const text = (value as { text?: string }).text;
      return text ?? (value as { hyperlink?: string }).hyperlink ?? "";
    }
  }
  return String(value);
}

/** The unformatted content for the formula bar and the clipboard. */
export function formulaBarValueText(
  value: ExcelJS.CellValue,
  resolvedFormula: string | undefined,
): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "string") return value;
  if (value instanceof Date) return formatDateFallback(value);
  if (typeof value === "object") {
    if ("richText" in value) {
      return (value.richText ?? []).map((run) => run.text ?? "").join("");
    }
    if ("error" in value) return String(value.error);
    if ("formula" in value || "sharedFormula" in value) {
      const formula = resolvedFormula ?? (value as { formula?: string }).formula;
      return formula === undefined ? "" : `=${formula}`;
    }
    if ("hyperlink" in value) {
      return (value as { text?: string }).text ?? (value as { hyperlink?: string }).hyperlink ?? "";
    }
  }
  return String(value);
}

export function hyperlinkOf(value: ExcelJS.CellValue): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  if ("hyperlink" in value) {
    const link = (value as { hyperlink?: unknown }).hyperlink;
    return typeof link === "string" && link !== "" ? link : undefined;
  }
  return undefined;
}

export type ParsedDraft =
  | { kind: "empty" }
  | { kind: "formula"; formula: string }
  | { kind: "number"; value: number }
  | { kind: "boolean"; value: boolean }
  | { kind: "string"; value: string };

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * What a typed cell becomes: `=…` is a formula, a plain decimal is a number,
 * TRUE/FALSE are booleans, everything else stays the text the user typed.
 */
export function parseDraft(draft: string): ParsedDraft {
  if (draft.trim() === "") return { kind: "empty" };
  if (draft.startsWith("=") && draft.length > 1) {
    return { kind: "formula", formula: draft.slice(1) };
  }
  const trimmed = draft.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "true") return { kind: "boolean", value: true };
  if (lower === "false") return { kind: "boolean", value: false };
  if (NUMBER_RE.test(trimmed)) {
    const value = Number(trimmed);
    if (Number.isFinite(value)) return { kind: "number", value };
  }
  return { kind: "string", value: draft };
}

/** ExcelJS' value for a parsed draft, keeping a hyperlink when the text of one is edited. */
export function draftToExcelValue(
  draft: ParsedDraft,
  previous: ExcelJS.CellValue,
): ExcelJS.CellValue {
  switch (draft.kind) {
    case "empty":
      return null;
    case "formula":
      return { formula: draft.formula };
    case "number":
      return draft.value;
    case "boolean":
      return draft.value;
    case "string": {
      const link = hyperlinkOf(previous);
      if (link !== undefined) return { text: draft.value, hyperlink: link };
      return draft.value;
    }
  }
}
