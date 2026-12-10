import { useI18n } from '../i18n/index.ts';

export interface ChartData {
  x: (number | null)[];
  xLabel?: string;
  yLabel?: string;
  series: { name: string; y: (number | null)[] }[];
}

const COLORS = ['#0f766e', '#c2410c', '#1e4fa0', '#6d28d9'];
const DASH = ['', '5 4', '2 3', ''];

/** Line chart for re-run vs recorded series. Lines that coincide stay distinguishable by dash and markers. */
export function LineChart({ data, height = 190, names }: { data: ChartData; height?: number; names?: Record<string, string> }) {
  const W = 420, H = height, L = 40, R = 10, T = 12, B = 30;
  const pts = data.x.map((x, i) => ({ x, ys: data.series.map((s) => s.y[i]) })).filter((p) => p.x !== null) as { x: number; ys: (number | null)[] }[];
  const ys = pts.flatMap((p) => p.ys).filter((v): v is number => v !== null && Number.isFinite(v));
  if (!pts.length || !ys.length) return null;
  const x0 = Math.min(...pts.map((p) => p.x)), x1 = Math.max(...pts.map((p) => p.x));
  let y0 = Math.min(...ys, 0), y1 = Math.max(...ys);
  if (y1 - y0 < 1e-9) y1 = y0 + 1;
  const pad = (y1 - y0) * 0.06;
  y0 -= pad; y1 += pad;
  const sx = (v: number) => L + ((v - x0) / (x1 - x0 || 1)) * (W - L - R);
  const sy = (v: number) => T + (1 - (v - y0) / (y1 - y0)) * (H - T - B);
  const ticks = (a: number, b: number, n = 4) => Array.from({ length: n + 1 }, (_, i) => a + ((b - a) * i) / n);
  const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(1) : v.toFixed(2));
  return (
    <figure style={{ margin: 0 }}>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${data.yLabel ?? ''} vs ${data.xLabel ?? ''}`}>
        {ticks(y0 + pad, y1 - pad).map((v, i) => (
          <g key={i}>
            <line className="grid" x1={L} x2={W - R} y1={sy(v)} y2={sy(v)} />
            <text x={L - 6} y={sy(v) + 3} textAnchor="end">{fmt(v)}</text>
          </g>
        ))}
        {y0 < 0 && y1 > 0 && <line className="axis" x1={L} x2={W - R} y1={sy(0)} y2={sy(0)} />}
        {ticks(x0, x1).map((v, i) => <text key={i} x={sx(v)} y={H - B + 14} textAnchor="middle">{fmt(v)}</text>)}
        {data.xLabel && <text x={(L + W - R) / 2} y={H - 3} textAnchor="middle">{data.xLabel}</text>}
        {data.series.map((s, k) => {
          const d = pts.map((p, i) => (p.ys[k] === null ? null : `${sx(p.x)},${sy(p.ys[k]!)}`)).reduce<string[]>((acc, cur, i, arr) => {
            if (cur === null) return acc;
            acc.push(`${i === 0 || arr[i - 1] === null ? 'M' : 'L'}${cur}`);
            return acc;
          }, []).join(' ');
          return <path key={s.name} d={d} fill="none" stroke={COLORS[k % COLORS.length]} strokeWidth={k === 0 ? 2.4 : 1.6} strokeDasharray={DASH[k % DASH.length]} />;
        })}
      </svg>
      <figcaption className="row xs muted" style={{ gap: 14 }}>
        {data.series.map((s, k) => (
          <span key={s.name} className="row" style={{ gap: 6 }}>
            <svg width="22" height="8" aria-hidden="true"><line x1="1" x2="21" y1="4" y2="4" stroke={COLORS[k % COLORS.length]} strokeWidth="2.2" strokeDasharray={DASH[k % DASH.length]} /></svg>
            {names?.[s.name] ?? s.name}
          </span>
        ))}
        {data.yLabel && <span>y: {data.yLabel}</span>}
      </figcaption>
    </figure>
  );
}

/** Compact table for node outputs and data samples. */
export function DataTable({ columns, rows, total, maxHeight = 240 }: { columns: string[]; rows: unknown[][]; total?: number; maxHeight?: number }) {
  const { t, num } = useI18n();
  const cell = (v: unknown) => {
    if (v === null || v === undefined || v === '') return <span className="muted">—</span>;
    if (typeof v === 'number') return Number.isInteger(v) ? num(v) : num(v, { maximumSignificantDigits: 5 });
    if (typeof v === 'boolean') return v ? '✓' : '✗';
    if (typeof v === 'object') return <span className="mono">{JSON.stringify(v).slice(0, 60)}</span>;
    return String(v);
  };
  return (
    <div className="stack-s">
      <div className="tblwrap" style={{ maxHeight }}>
        <table className="tbl">
          <thead><tr>{columns.map((c) => <th key={c} className={typeof rows[0]?.[columns.indexOf(c)] === 'number' ? 'num' : undefined}>{c}</th>)}</tr></thead>
          <tbody>{rows.map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j} className={typeof v === 'number' ? 'num' : undefined} title={typeof v === 'string' ? v : undefined}>{cell(v)}</td>)}</tr>)}</tbody>
        </table>
      </div>
      {total !== undefined && total > rows.length && <span className="xs muted">{t('dv.showing', { n: rows.length, total: num(total) })}</span>}
    </div>
  );
}
