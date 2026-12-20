import ExcelJS from "exceljs";
import JSZip from "jszip";
import * as XLSX from "xlsx";
import { patchWorksheetSortStateXml, readWorksheetSortStateXml, type SheetSortState } from "./xlsx-sort-state";
import type { CsvEncoding } from "./csv-encoding";
import { encodeCsvText } from "./csv-encoding";

/**
 * Delivery between the grid and the file formats.
 *
 * `.xlsx`/`.xlsm` round-trip through ExcelJS, which keeps styles, merges,
 * images, hyperlinks, validations, freeze panes and protection — the things a
 * spreadsheet is. `.xls`/`.ods`/`.csv`/`.tsv` have no ExcelJS writer, so they
 * load through SheetJS into the same ExcelJS model and serialize back out of
 * it; formats SheetJS cannot express (styles beyond number formats) are
 * dropped on a save in those formats, which is what those formats are.
 */

export type SheetFormat = "xlsx" | "xlsm" | "xls" | "ods" | "csv" | "tsv";

export const SHEET_FORMATS: readonly SheetFormat[] = ["xlsx", "xlsm", "xls", "ods", "csv", "tsv"];

export function sheetFormatOf(extension: string): SheetFormat | null {
  switch (extension) {
    case "xlsx":
    case "xlsm":
    case "xls":
    case "ods":
    case "csv":
    case "tsv":
      return extension;
    default:
      return null;
  }
}

/** Reinterpret any binary-ish ExcelJS/SheetJS result as a plain byte view. */
export function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  return new Uint8Array(0);
}

export interface LoadedWorkbook {
  workbook: ExcelJS.Workbook;
  /** Sort direction per sheet name, read from the package XML (ExcelJS drops it). */
  sortStates: Map<string, SheetSortState>;
  /** Byte offset (milliseconds) of the workbook's date epoch, for date formatting. */
  date1904: boolean;
  /** The VBA project payload carried by an `.xlsm`, kept across saves. */
  vbaProject: Uint8Array | null;
  /** The CSV codec detected for a `.csv`/`.tsv` input, if one was decoded. */
  csvEncoding: CsvEncoding;
}

export interface WriteOptions {
  format: SheetFormat;
  /** Sort state per sheet name; patched into the worksheet XML after a write. */
  sortStates: Map<string, SheetSortState>;
  /** Preserved VBA payload for an `.xlsm` save. */
  vbaProject: Uint8Array | null;
  /** Encoding for a `.csv`/`.tsv` save. */
  csvEncoding: CsvEncoding;
  /** Field separator for a `.csv`/`.tsv` save (defaults to the format's). */
  csvDelimiter?: string;
}

function emptyWorkbook(): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("Sheet1");
  return workbook;
}

/** Build an ExcelJS workbook from a SheetJS worksheet (for xls/ods/csv inputs). */
function fromSheetJsWorkbook(source: XLSX.WorkBook): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook();
  workbook.calcProperties.fullCalcOnLoad = true;
  for (const sheetName of source.SheetNames) {
    const sourceSheet = source.Sheets[sheetName];
    const worksheet = workbook.addWorksheet(sheetName);
    if (sourceSheet === undefined) continue;
    const ref = sourceSheet["!ref"];
    if (ref === undefined) continue;
    const range = XLSX.utils.decode_range(ref);
    for (let r = range.s.r; r <= range.e.r; r += 1) {
      for (let c = range.s.c; c <= range.e.c; c += 1) {
        const address = XLSX.utils.encode_cell({ r, c });
        const cell = sourceSheet[address] as XLSX.CellObject | undefined;
        if (cell === undefined || cell.v === undefined || cell.v === null) continue;
        const target = worksheet.getCell(r + 1, c + 1);
        switch (cell.t) {
          case "n":
            target.value = typeof cell.v === "number" ? cell.v : Number(cell.v);
            break;
          case "b":
            target.value = Boolean(cell.v);
            break;
          case "d":
            target.value = cell.v instanceof Date ? cell.v : new Date(String(cell.v));
            break;
          case "e":
            target.value = { error: String(cell.v) as ExcelJS.CellErrorValue["error"] };
            break;
          default:
            target.value = String(cell.v);
            break;
        }
        if (typeof cell.f === "string" && cell.f !== "") {
          const cached = cell.t === "n" ? (typeof cell.v === "number" ? cell.v : undefined) : String(cell.v);
          target.value = cacheFormula(cell.f, cached);
        }
        if (typeof cell.z === "string" && cell.z !== "" && cell.z !== "General") {
          target.numFmt = cell.z;
        }
      }
    }
    const merges = sourceSheet["!merges"];
    if (Array.isArray(merges)) {
      for (const merge of merges) {
        try {
          worksheet.mergeCells(merge.s.r + 1, merge.s.c + 1, merge.e.r + 1, merge.e.c + 1);
        } catch {
          // Overlapping merges in a hand-edited file are not worth a hard fail.
        }
      }
    }
    const cols = sourceSheet["!cols"];
    if (Array.isArray(cols)) {
      cols.forEach((col, index) => {
        if (col === undefined || col === null) return;
        if (typeof col.wch === "number" && col.wch > 0) {
          worksheet.getColumn(index + 1).width = Math.min(col.wch, 200);
        } else if (typeof col.wpx === "number" && col.wpx > 0) {
          worksheet.getColumn(index + 1).width = Math.min((col.wpx - 5) / 7, 200);
        }
      });
    }
  }
  if (workbook.worksheets.length === 0) workbook.addWorksheet("Sheet1");
  return workbook;
}

function cacheFormula(formula: string, result: unknown): ExcelJS.CellValue {
  if (typeof result === "number") return { formula, result };
  if (typeof result === "string" && result !== "") return { formula, result };
  return { formula };
}

function isXlsxPackage(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
}

/**
 * Load a spreadsheet in any format the sheet viewer claims into the ExcelJS
 * model. `text` is the decoded CSV/TSV content when the caller already has it
 * (a UTF-8 CSV arrives as a string, not bytes).
 */
export async function loadWorkbook(options: {
  bytes?: Uint8Array;
  text?: string;
  format: SheetFormat;
  csvEncoding?: CsvEncoding;
}): Promise<LoadedWorkbook> {
  const { format } = options;
  if (format === "xlsx" || format === "xlsm") {
    const bytes = options.bytes ?? new Uint8Array(0);
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(bytes as unknown as ExcelJS.Buffer);
    } catch {
      // A mislabeled file (an `.xlsx` that is really an old BIFF book) still
      // deserves a chance through SheetJS before we give up on it.
      const fallback = XLSX.read(bytes, { type: "array" });
      return {
        workbook: fromSheetJsWorkbook(fallback),
        sortStates: new Map(),
        date1904: false,
        vbaProject: null,
        csvEncoding: options.csvEncoding ?? "utf-8",
      };
    }
    if (workbook.worksheets.length === 0) workbook.addWorksheet("Sheet1");
    const { sortStates, vbaProject } = await readPackageExtras(bytes);
    return {
      workbook,
      sortStates,
      date1904: workbook.properties.date1904 === true,
      vbaProject: format === "xlsm" ? vbaProject : null,
      csvEncoding: options.csvEncoding ?? "utf-8",
    };
  }

  if (format === "csv" || format === "tsv") {
    const text = options.text ?? "";
    const workbook = fromSheetJsWorkbook(XLSX.read(text, { type: "string" }));
    if (workbook.worksheets[0] !== undefined) {
      workbook.worksheets[0].name = "Sheet1";
    }
    return {
      workbook,
      sortStates: new Map(),
      date1904: false,
      vbaProject: null,
      csvEncoding: options.csvEncoding ?? "utf-8",
    };
  }

  // xls and ods: SheetJS reads both, ExcelJS owns the in-memory model.
  const bytes = options.bytes ?? new Uint8Array(0);
  if (isXlsxPackage(bytes) && format === "xls") {
    // Some `.xls` files are actually xlsx renamed; ExcelJS reads those with
    // their styles intact, so prefer it.
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(bytes as unknown as ExcelJS.Buffer);
      const { sortStates } = await readPackageExtras(bytes);
      return {
        workbook,
        sortStates,
        date1904: workbook.properties.date1904 === true,
        vbaProject: null,
        csvEncoding: options.csvEncoding ?? "utf-8",
      };
    } catch {
      // Fall through to SheetJS.
    }
  }
  const source = XLSX.read(bytes, { type: "array", cellDates: true });
  return {
    workbook: fromSheetJsWorkbook(source),
    sortStates: new Map(),
    date1904: false,
    vbaProject: null,
    csvEncoding: options.csvEncoding ?? "utf-8",
  };
}

interface WorkbookExtras {
  sortStates: Map<string, SheetSortState>;
  vbaProject: Uint8Array | null;
}

async function readPackageExtras(bytes: Uint8Array): Promise<WorkbookExtras> {
  const sortStates = new Map<string, SheetSortState>();
  let vbaProject: Uint8Array | null = null;
  try {
    const zip = await JSZip.loadAsync(bytes);
    const vbaFile = zip.file("xl/vbaProject.bin");
    if (vbaFile !== null) vbaProject = await vbaFile.async("uint8array");
    const workbookXml = await zip.file("xl/workbook.xml")?.async("string");
    const relsXml = await zip.file("xl/_rels/workbook.xml.rels")?.async("string");
    if (workbookXml !== undefined && relsXml !== undefined) {
      const targets = new Map<string, string>();
      for (const match of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
        const id = /\bId="([^"]+)"/.exec(match[0])?.[1];
        const target = /\bTarget="([^"]+)"/.exec(match[0])?.[1];
        if (id !== undefined && target !== undefined) targets.set(id, target);
      }
      for (const match of workbookXml.matchAll(/<sheet\b[^>]*>/g)) {
        const tag = match[0];
        const name = /\bname="([^"]+)"/.exec(tag)?.[1];
        const relId = /\br:id="([^"]+)"/.exec(tag)?.[1];
        if (name === undefined || relId === undefined) continue;
        const target = targets.get(relId);
        if (target === undefined) continue;
        const normalized = target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
        const xml = await zip.file(normalized)?.async("string");
        if (xml === undefined) continue;
        const state = readWorksheetSortStateXml(xml);
        if (state !== undefined) sortStates.set(decodeXmlEntities(name), state);
      }
    }
  } catch {
    // A package whose zip we cannot open has no extras worth reading.
  }
  return { sortStates, vbaProject };
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/** Convert the live ExcelJS workbook into a SheetJS workbook for xls/ods/csv. */
function toSheetJsWorkbook(workbook: ExcelJS.Workbook): XLSX.WorkBook {
  const out = XLSX.utils.book_new();
  for (const worksheet of workbook.worksheets) {
    const sheet: XLSX.WorkSheet = {};
    let maxRow = 0;
    let maxCol = 0;
    worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
        const value = cell.value;
        if (value === null || value === undefined) return;
        const address = XLSX.utils.encode_cell({ r: rowNumber - 1, c: colNumber - 1 });
        const numFmt = cell.numFmt;
        const base: { [key: string]: unknown } = {};
        if (numFmt !== undefined && numFmt !== "" && numFmt !== "General") base.z = numFmt;
        if (typeof value === "number") {
          base.t = "n";
          base.v = value;
        } else if (typeof value === "boolean") {
          base.t = "b";
          base.v = value;
        } else if (typeof value === "string") {
          base.t = "s";
          base.v = value;
        } else if (value instanceof Date) {
          base.t = "d";
          base.v = value;
        } else if ("richText" in value) {
          base.t = "s";
          base.v = (value.richText ?? []).map((run) => run.text ?? "").join("");
        } else if ("error" in value) {
          base.t = "e";
          base.v = value.error;
        } else if ("formula" in value || "sharedFormula" in value) {
          const result = (value as { result?: unknown }).result;
          const formula = cell.formula;
          if (formula !== undefined) base.f = formula;
          if (typeof result === "number") {
            base.t = "n";
            base.v = result;
          } else if (typeof result === "boolean") {
            base.t = "b";
            base.v = result;
          } else if (typeof result === "string") {
            base.t = "s";
            base.v = result;
          } else {
            base.t = "n";
            base.v = 0;
          }
        } else if ("hyperlink" in value) {
          base.t = "s";
          base.v = (value as { text?: string }).text ?? (value as { hyperlink?: string }).hyperlink ?? "";
          const link = (value as { hyperlink?: string }).hyperlink;
          if (link !== undefined) base.l = { Target: link };
        } else {
          base.t = "s";
          base.v = String(value);
        }
        sheet[address] = base as unknown as XLSX.CellObject;
        if (rowNumber > maxRow) maxRow = rowNumber;
        if (colNumber > maxCol) maxCol = colNumber;
      });
    });
    if (maxRow > 0 && maxCol > 0) {
      sheet["!ref"] = XLSX.utils.encode_range({
        s: { r: 0, c: 0 },
        e: { r: maxRow - 1, c: maxCol - 1 },
      });
    }
    const mergeTable = (
      worksheet as unknown as { _merges?: Record<string, { range?: string }> }
    )._merges;
    const decoded: XLSX.Range[] = [];
    for (const merge of Object.values(mergeTable ?? {})) {
      if (typeof merge?.range !== "string") continue;
      try {
        decoded.push(XLSX.utils.decode_range(merge.range));
      } catch {
        // Ignore a merge we cannot decode.
      }
    }
    if (decoded.length > 0) sheet["!merges"] = decoded;
    const cols: Array<{ wch: number }> = [];
    for (let index = 0; index < maxCol; index += 1) {
      const column = worksheet.getColumn(index + 1);
      cols.push({ wch: typeof column.width === "number" && column.width > 0 ? column.width : 10 });
    }
    if (cols.length > 0) sheet["!cols"] = cols;
    XLSX.utils.book_append_sheet(out, sheet, worksheet.name.slice(0, 31));
  }
  if (out.SheetNames.length === 0) {
    XLSX.utils.book_append_sheet(out, {}, "Sheet1");
  }
  return out;
}

function csvTextOf(workbook: ExcelJS.Workbook, delimiter: string): string {
  const sheetJs = toSheetJsWorkbook(workbook);
  const name = sheetJs.SheetNames[0];
  if (name === undefined) return "";
  const sheet = sheetJs.Sheets[name];
  if (sheet === undefined) return "";
  return XLSX.utils.sheet_to_csv(sheet, { FS: delimiter, blankrows: false });
}

const EXCELJS_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
const XLSM_CONTENT_TYPE = "application/vnd.ms-excel.sheet.macroEnabled.main+xml";
const VBA_CONTENT_TYPE = "application/vnd.ms-office.vbaProject";
const VBA_REL_TYPE = "http://schemas.microsoft.com/office/2006/relationships/vbaProject";

/** Re-attach macros and the macro-enabled content type ExcelJS drops on write. */
async function patchMacroPackage(bytes: Uint8Array, vbaProject: Uint8Array | null): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(bytes);
  const contentTypesFile = zip.file("[Content_Types].xml");
  if (contentTypesFile !== null) {
    let xml = await contentTypesFile.async("string");
    xml = xml.replace(EXCELJS_CONTENT_TYPE, XLSM_CONTENT_TYPE);
    if (vbaProject !== null && !xml.includes("/xl/vbaProject.bin")) {
      xml = xml.replace(
        "</Types>",
        `<Override PartName="/xl/vbaProject.bin" ContentType="${VBA_CONTENT_TYPE}"/></Types>`,
      );
    }
    zip.file("[Content_Types].xml", xml);
  }
  if (vbaProject !== null) {
    zip.file("xl/vbaProject.bin", vbaProject);
    const relsFile = zip.file("xl/_rels/workbook.xml.rels");
    if (relsFile !== null) {
      let rels = await relsFile.async("string");
      if (!rels.includes(VBA_REL_TYPE)) {
        const usedIds = new Set(
          [...rels.matchAll(/\bId="([^"]+)"/g)].map((match) => match[1]),
        );
        let n = 1;
        while (usedIds.has(`rIdVba${n}`)) n += 1;
        rels = rels.replace(
          "</Relationships>",
          `<Relationship Id="rIdVba${n}" Type="${VBA_REL_TYPE}" Target="vbaProject.bin"/></Relationships>`,
        );
        zip.file("xl/_rels/workbook.xml.rels", rels);
      }
    }
  }
  return zip.generateAsync({ type: "uint8array" });
}

async function patchSortStates(
  bytes: Uint8Array,
  worksheetNames: string[],
  sortStates: Map<string, SheetSortState>,
): Promise<Uint8Array> {
  if (sortStates.size === 0) return bytes;
  const zip = await JSZip.loadAsync(bytes);
  let changed = false;
  for (let index = 0; index < worksheetNames.length; index += 1) {
    const state = sortStates.get(worksheetNames[index] ?? "");
    if (state === undefined) continue;
    const file = zip.file(`xl/worksheets/sheet${index + 1}.xml`);
    if (file === null) continue;
    const xml = await file.async("string");
    const patched = patchWorksheetSortStateXml(xml, state);
    if (patched !== xml) {
      zip.file(`xl/worksheets/sheet${index + 1}.xml`, patched);
      changed = true;
    }
  }
  return changed ? zip.generateAsync({ type: "uint8array" }) : bytes;
}

export async function writeWorkbook(options: {
  workbook: ExcelJS.Workbook;
  write: WriteOptions;
}): Promise<Uint8Array> {
  const { workbook, write } = options;
  const format = write.format;

  if (format === "csv" || format === "tsv") {
    const delimiter = write.csvDelimiter ?? (format === "tsv" ? "\t" : ",");
    const text = csvTextOf(workbook, delimiter);
    return encodeCsvText(text, write.csvEncoding);
  }

  if (format === "xls" || format === "ods") {
    const sheetJs = toSheetJsWorkbook(workbook);
    const out = XLSX.write(sheetJs, { type: "array", bookType: format }) as ArrayBuffer;
    return new Uint8Array(out);
  }

  // xlsx / xlsm through ExcelJS, then the package-level patches ExcelJS drops.
  workbook.calcProperties.fullCalcOnLoad = true;
  const buffer = await workbook.xlsx.writeBuffer();
  let bytes = toBytes(buffer);
  bytes = await patchSortStates(
    bytes,
    workbook.worksheets.map((worksheet) => worksheet.name),
    write.sortStates,
  );
  if (format === "xlsm") {
    bytes = await patchMacroPackage(bytes, write.vbaProject);
  }
  return bytes;
}

/** Encode bytes as the payload a write RPC carries for this file. */
export function bytesToPayload(bytes: Uint8Array, encoding: "utf8" | "base64"): string {
  if (encoding === "utf8") return new TextDecoder("utf-8").decode(bytes);
  return bytesToBase64(bytes);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}
