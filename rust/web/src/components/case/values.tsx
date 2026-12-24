import type { CasePackageData, Json, StoryDataset } from '../../lib/casePackage.ts';
import { formatNumber } from '../../lib/casePackage.ts';
import { useReaderData } from './CaseData.tsx';

export interface ValueRef {
  summary?: string;
  parameter?: string;
  dataset?: string;
  field?: string;
  value?: unknown;
  run?: string;
  rerun?: Json;
  compare?: string;
  stat?: string;
  [key: string]: any;
}

export function valueFromDataset(value: unknown, field: string): unknown {
  if (Array.isArray(value)) {
    const first = value.find((item) => item && typeof item === 'object');
    return first && typeof first === 'object' ? (first as Json)[field] : undefined;
  }
  if (value && typeof value === 'object') {
    const obj = value as Json;
    if (obj[field] !== undefined) return obj[field];
    if (Array.isArray(obj.rows)) return valueFromDataset(obj.rows, field);
    if (Array.isArray(obj.values)) return valueFromDataset(obj.values, field);
  }
  return undefined;
}

export function resolveValueRef(ref: ValueRef | undefined, payload: CasePackageData, loaded?: unknown): unknown {
  if (!ref) return undefined;
  if ('summary' in ref && ref.summary) return payload.baseline?.summary?.[ref.summary];
  if ('parameter' in ref && ref.parameter) return payload.baseline?.parameters?.[ref.parameter];
  if ('value' in ref) return ref.value;
  if ('dataset' in ref && 'field' in ref) return valueFromDataset(loaded, String(ref.field ?? ''));
  return undefined;
}

export function formatMetric(value: unknown, item: { unit?: string; unit_text?: string; digits?: number; signed?: boolean; scale?: number } = {}, fallbackUnit = ''): string {
  if (value === undefined || value === null) return '—';
  const numeric = typeof value === 'number' ? value : Number(value);
  const unit = item.unit ?? fallbackUnit;
  if ((unit === 'text' || unit === 'date') || !Number.isFinite(numeric)) return String(value);
  const scaled = numeric * (typeof item.scale === 'number' ? item.scale : 1);
  const digits = item.digits ?? (Math.abs(scaled) >= 100 ? 0 : Math.abs(scaled) >= 1 ? 1 : 2);
  const sign = item.signed && scaled > 0 ? '+' : '';
  if (unit === 'fraction') return `${sign}${(scaled * 100).toFixed(digits)}%`;
  if (unit === 'percent') return `${sign}${scaled.toFixed(digits)}%`;
  const base = `${sign}${formatNumber(scaled, digits)}`;
  return item.unit_text ? `${base}${item.unit_text}` : base;
}

/** One number reference, rendered with its display style. */
export function ValueText({ valueRef, item, loaded, className }: { valueRef?: ValueRef; item?: { unit?: string; unit_text?: string; digits?: number; signed?: boolean; scale?: number }; loaded?: unknown; className?: string }) {
  const data = useReaderData();
  let value = loaded;
  if (value === undefined && valueRef?.dataset) {
    const state = data.load(String(valueRef.dataset));
    value = state && state.status === 'ready' ? valueFromDataset(state.value, String(valueRef.field ?? '')) : undefined;
  }
  return <span className={className}>{formatMetric(resolveValueRef(valueRef, data.payload, value), item)}</span>;
}

export function tableRecords(value: unknown): Json[] {
  if (Array.isArray(value)) {
    return value.filter((row): row is Json => !!row && typeof row === 'object').map((row) => (Array.isArray(row) ? [] : row));
  }
  if (value && typeof value === 'object') {
    const obj = value as Json;
    for (const key of ['rows', 'data', 'results', 'values']) {
      if (Array.isArray(obj[key])) return tableRecords(obj[key]);
    }
    if (Array.isArray(obj.columns)) return tableRecords(obj.columns);
  }
  return [];
}

export function recordColumns(records: Json[], dataset?: StoryDataset): { key: string; label: string }[] {
  const declared = dataset?.columns ?? dataset?.fields;
  if (dataset && Array.isArray(declared) && declared.length) {
    return declared
      .filter((col) => col && typeof col === 'object')
      .map((col) => ({ key: String(col.key ?? col.name ?? col.field ?? ''), label: String(col.label ?? col.title ?? col.key ?? col.name ?? col.field ?? '') }))
      .filter((col) => col.key);
  }
  const keys: string[] = [];
  for (const row of records) {
    for (const key of Object.keys(row)) if (!keys.includes(key)) keys.push(key);
  }
  return keys.map((key) => ({ key, label: key }));
}

/** A generic small table used by table/ranking/record blocks. */
export function StoryTable({ rows, columns, limit = 40 }: { rows: Json[]; columns: { key: string; label: string }[]; limit?: number }) {
  if (!columns.length) return null;
  const shown = rows.slice(0, limit);
  return (
    <div className="tblwrap case-table" style={{ maxHeight: 360 }}>
      <table className="tbl">
        <thead><tr>{columns.map((column) => <th key={column.key}>{column.label}</th>)}</tr></thead>
        <tbody>
          {shown.map((row, index) => (
            <tr key={index}>{columns.map((column) => {
              const value = row[column.key];
              return <td key={column.key} className={typeof value === 'number' ? 'num' : undefined}>{value === null || value === undefined || value === '' ? <span className="muted">—</span> : typeof value === 'number' ? formatNumber(value) : String(value)}</td>;
            })}</tr>
          ))}
        </tbody>
      </table>
      {rows.length > shown.length && <span className="xs muted">Showing {shown.length} of {rows.length} rows</span>}
    </div>
  );
}
