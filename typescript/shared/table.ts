/**
 * A table a node attached to an output, as columns and rows of cells, whichever of the usual shapes it came in:
 * { columns, rows: [[…]] }, { columns, rows: [{…}] } or a plain list of records. Anything else is no table.
 * Nodes are written by many hands; a page must not fail on the shape one of them chose.
 */
export interface CellTable { columns: string[]; rows: unknown[][] }

export function asTable(x: unknown, maxRows = 200, maxColumns = 24): CellTable | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const record = (r: unknown): r is Record<string, unknown> => !!r && typeof r === 'object' && !Array.isArray(r);
  if (Array.isArray(x)) {
    const recs = x.filter(record);
    if (!recs.length) return undefined;
    const columns = [...new Set(recs.slice(0, 50).flatMap((r) => Object.keys(r)))].slice(0, maxColumns);
    return { columns, rows: recs.slice(0, maxRows).map((r) => columns.map((c) => r[c] ?? null)) };
  }
  const o = x as { columns?: unknown; rows?: unknown };
  if (!Array.isArray(o.columns) || !Array.isArray(o.rows)) return undefined;
  const columns = o.columns.map(String).slice(0, maxColumns);
  const rows = o.rows.slice(0, maxRows).flatMap((r) => (Array.isArray(r) ? [r.slice(0, maxColumns)] : record(r) ? [columns.map((c) => r[c] ?? null)] : []));
  return { columns, rows };
}
