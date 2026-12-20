/**
 * Excel stores a column's sort direction inside the worksheet's `<autoFilter>`
 * element, not in a property ExcelJS exposes — its reader keeps the filter
 * range (`autoFilter`) but drops the `<sortState>` child. These functions read
 * that state out of the package and patch it back after an ExcelJS write, so
 * an autofiltered+sorted sheet survives a round-trip.
 */

export interface SheetSortState {
  /** Column index (0-based) the sort is on. */
  column: number;
  descending: boolean;
}

const AUTO_FILTER_RE = /<autoFilter\b[^>]*ref="([^"]+)"[^>]*(?:\/>|>([\s\S]*?)<\/autoFilter>)/i;
const SORT_STATE_RE = /<sortState\b[\s\S]*?<\/sortState>/i;
const SORT_CONDITION_RE = /<sortCondition\b[^>]*ref="([A-Z]+)\d+(?::[A-Z]+\d+)?"[^>]*>/i;
const DESCENDING_RE = /\bdescending="(1|true)"/i;

function columnNameToIndex(name: string): number {
  let index = 0;
  const upper = name.toUpperCase();
  for (const char of upper) {
    index = 26 * index + char.charCodeAt(0) - 64;
  }
  return index - 1;
}

function indexToColumnName(index: number): string {
  let n = index;
  let label = "";
  while (n >= 0) {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  }
  return label;
}

function buildSortRange(ref: string, column: number): string {
  const col = indexToColumnName(column);
  const match = /^[A-Z]+\d+:([A-Z]+)(\d+)$/i.exec(ref);
  if (match === null) return `${col}1:${col}1`;
  // The sortCondition points at the data rows, under the header row.
  const startRow = 2;
  const endRow = Number(match[2]);
  return `${col}${startRow}:${col}${Math.max(startRow, endRow)}`;
}

export function readWorksheetSortStateXml(xml: string): SheetSortState | undefined {
  const filter = AUTO_FILTER_RE.exec(xml);
  if (filter === null) return undefined;
  const inner = filter[2] ?? "";
  const sortState = SORT_STATE_RE.exec(inner);
  if (sortState === null) return undefined;
  const condition = SORT_CONDITION_RE.exec(sortState[0]);
  if (condition === null) return undefined;
  return {
    column: columnNameToIndex(condition[1]),
    descending: DESCENDING_RE.test(sortState[0]),
  };
}

export function patchWorksheetSortStateXml(xml: string, sort: SheetSortState | undefined): string {
  if (sort === undefined) return xml;
  const filter = AUTO_FILTER_RE.exec(xml);
  if (filter === null) return xml;
  const ref = filter[1];
  const inner = (filter[2] ?? "").replace(SORT_STATE_RE, "");
  const sortRef = buildSortRange(ref, sort.column);
  const descending = sort.descending ? ' descending="1"' : "";
  const sortStateXml = `<sortState ref="${ref}"><sortCondition ref="${sortRef}"${descending}/></sortState>`;
  const replacement =
    inner === ""
      ? `<autoFilter ref="${ref}">${sortStateXml}</autoFilter>`
      : `<autoFilter ref="${ref}">${inner}${sortStateXml}</autoFilter>`;
  return xml.replace(filter[0], replacement);
}
