import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/**
 * Charts of the results dashboard, linked to the map: pointing at a zone highlights it everywhere (`onHover`), a click
 * selects it (`onPick`). Marks follow one scheme: the data in the map's orange, the selection in blue, context in grey,
 * text in the text colours; thin marks, hairline grid, values at bar ends, a tooltip where values are not labelled.
 */
export const C = { mark: '#C9531A', soft: '#F7B98C', wash: 'rgba(236, 138, 79, 0.16)', sel: '#1d4ed8', hover: '#16201B', ctx: '#b8bfbc', grid: '#e7e9e8', axis: '#c2c7c5', ink: '#111827', ink2: '#6b7280', median: '#374151' };

/** Width of an element, followed as it resizes (charts draw at their real size, so text stays 11px). */
export function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** Cut a label to about `px` wide (SVG text cannot ellipsize). */
const clip = (s: string, px: number) => (s.length * 6.4 > px ? `${s.slice(0, Math.max(1, Math.floor(px / 6.4) - 1))}…` : s);

function niceTicks(lo: number, hi: number, n = 4) {
  const span = hi - lo || Math.abs(hi) || 1;
  const step0 = span / n, mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) ?? step0;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return out;
}

export interface Linked { selected: string[]; hovered: string | null; onHover: (id: string | null) => void; onPick: (id: string) => void }

function Tip({ x, y, w, children }: { x: number; y: number; w: number; children: ReactNode }) {
  const right = x > w - 170;
  return <div className="ctip" style={{ top: y, ...(right ? { right: w - x + 12 } : { left: x + 12 }) }} role="tooltip">{children}</div>;
}

/** Zones ranked by value: one bar each, the value at its end. Selected zones outside the top are added below it. */
export function RankedBars({ rows, fmt, max = 12, link }: { rows: { id: string; name: string; value: number | null }[]; fmt: (v: number) => string; max?: number; link: Linked }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const ranked = rows.filter((r) => r.value !== null).sort((a, b) => b.value! - a.value!);
  const top = ranked.slice(0, max);
  const extra = ranked.filter((r, i) => i >= max && link.selected.includes(r.id));
  const shown = [...top, ...extra];
  const band = 22, bar = 12, padT = 4;
  const H = shown.length * band + (extra.length ? 10 : 0) + padT + 4;
  const lo = Math.min(0, ...shown.map((r) => r.value!)), hi = Math.max(0, ...shown.map((r) => r.value!));
  const nameW = Math.min(170, Math.max(90, w * 0.34)), valW = 64;
  const x = (v: number) => nameW + ((v - lo) / (hi - lo || 1)) * Math.max(10, w - nameW - valW);
  return (
    <div ref={ref} className="chartbox">
      {w > 0 && shown.length > 0 && (
        <svg width={w} height={H} role="img" aria-label="Ranked zones">
          <line x1={x(0)} x2={x(0)} y1={padT - 2} y2={H - 2} stroke={C.axis} />
          {shown.map((r, i) => {
            const y = padT + i * band + (i >= top.length ? 10 : 0);
            const v = r.value!, sel = link.selected.includes(r.id), hov = link.hovered === r.id;
            const x0 = Math.min(x(0), x(v)), bw = Math.max(1, Math.abs(x(v) - x(0)));
            const neg = v < 0, rr = Math.min(4, bw / 2);
            // 4px round at the data end, square at the baseline.
            const d = neg
              ? `M${x0 + bw},${y + (band - bar) / 2} H${x0 + rr} Q${x0},${y + (band - bar) / 2} ${x0},${y + (band - bar) / 2 + rr} V${y + (band + bar) / 2 - rr} Q${x0},${y + (band + bar) / 2} ${x0 + rr},${y + (band + bar) / 2} H${x0 + bw} Z`
              : `M${x0},${y + (band - bar) / 2} H${x0 + bw - rr} Q${x0 + bw},${y + (band - bar) / 2} ${x0 + bw},${y + (band - bar) / 2 + rr} V${y + (band + bar) / 2 - rr} Q${x0 + bw},${y + (band + bar) / 2} ${x0 + bw - rr},${y + (band + bar) / 2} H${x0} Z`;
            return (
              <g key={r.id} className="hit" onMouseEnter={() => link.onHover(r.id)} onMouseLeave={() => link.onHover(null)} onClick={() => link.onPick(r.id)}>
                <rect x={0} y={y} width={w} height={band} fill={hov ? 'rgba(17,24,39,0.04)' : 'transparent'} />
                <text x={nameW - 8} y={y + band / 2 + 4} textAnchor="end" className={sel ? 'sel' : ''} fill={C.ink}>{clip(r.name, nameW - 12)}</text>
                <path d={d} fill={sel ? C.sel : hov ? C.hover : C.mark} />
                <text x={neg ? x0 - 5 : x0 + bw + 5} y={y + band / 2 + 4} textAnchor={neg ? 'end' : 'start'} className="tnum" fill={C.ink2}>{fmt(v)}</text>
              </g>
            );
          })}
          {extra.length > 0 && <text x={nameW - 8} y={padT + top.length * band + 7} textAnchor="end" fill={C.ink2}>⋯</text>}
        </svg>
      )}
    </div>
  );
}

/** Over time: the median of the zones and the middle half (25–75 %) as a band, the selected zones as lines; the period on the map is marked. */
export function TrendBand({ labels, median, q1, q3, lines, frame, onFrame, fmt, fmtAxis, names }: {
  labels: string[]; median: (number | null)[]; q1: (number | null)[]; q3: (number | null)[];
  lines: { id: string; name: string; values: (number | null)[]; hovered?: boolean }[];
  frame: number | null; onFrame: (i: number) => void; fmt: (v: number) => string; fmtAxis: (v: number) => string;
  names: { median: string; band: string };
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [at, setAt] = useState<number | null>(null);
  const H = 200, L = 52, R = 14, T = 12, B = 24;
  const numeric = labels.every((l) => /^-?\d+(\.\d+)?$/.test(l));
  const xs = labels.map((l, i) => (numeric ? Number(l) : i));
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const all = [...q1, ...q3, ...median, ...lines.flatMap((l) => l.values)].filter((v): v is number => v !== null);
  if (!all.length) return null;
  let y0 = Math.min(...all), y1 = Math.max(...all);
  if (y0 > 0 && y0 < y1 * 0.5) y0 = 0;
  if (y1 - y0 < 1e-9) y1 = y0 + 1;
  const sx = (i: number) => L + ((xs[i] - x0) / (x1 - x0 || 1)) * Math.max(10, w - L - R);
  const sy = (v: number) => T + (1 - (v - y0) / (y1 - y0)) * (H - T - B);
  const path = (vs: (number | null)[]) => vs.map((v, i) => (v === null ? null : `${sx(i)},${sy(v)}`)).reduce<string>((acc, p, i, arr) => (p === null ? acc : `${acc}${i === 0 || arr[i - 1] === null ? 'M' : 'L'}${p}`), '');
  const band = labels.map((_, i) => (q1[i] !== null && q3[i] !== null ? i : -1)).filter((i) => i >= 0);
  const area = band.length > 1 ? `M${band.map((i) => `${sx(i)},${sy(q3[i]!)}`).join('L')}L${[...band].reverse().map((i) => `${sx(i)},${sy(q1[i]!)}`).join('L')}Z` : '';
  const ticks = niceTicks(y0, y1);
  const xLab = Math.max(1, Math.ceil(labels.length / Math.max(2, Math.floor((w - L - R) / 48))));
  const nearest = (px: number) => labels.reduce((b, _, i) => (Math.abs(sx(i) - px) < Math.abs(sx(b) - px) ? i : b), 0);
  const cur = at ?? frame;
  return (
    <div ref={ref} className="chartbox" style={{ position: 'relative' }}>
      {w > 0 && (
        <svg width={w} height={H} role="img" aria-label={`${names.median}, ${labels[0]}–${labels[labels.length - 1]}`}
          onPointerMove={(e) => { const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect(); setAt(nearest(e.clientX - r.left)); }}
          onPointerLeave={() => setAt(null)}
          onClick={(e) => { const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect(); onFrame(nearest(e.clientX - r.left)); }} style={{ cursor: 'pointer' }}>
          {ticks.map((v) => <g key={v}><line x1={L} x2={w - R} y1={sy(v)} y2={sy(v)} stroke={C.grid} /><text x={L - 6} y={sy(v) + 4} textAnchor="end" className="tnum" fill={C.ink2}>{fmtAxis(v)}</text></g>)}
          {labels.map((l, i) => (i % xLab === 0 || i === labels.length - 1) && <text key={i} x={sx(i)} y={H - 6} textAnchor="middle" className="tnum" fill={C.ink2}>{l}</text>)}
          {area && <path d={area} fill={C.wash} />}
          <path d={path(median)} fill="none" stroke={C.median} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {lines.map((l) => <path key={l.id} d={path(l.values)} fill="none" stroke={l.hovered ? C.hover : C.sel} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />)}
          {frame !== null && <line x1={sx(frame)} x2={sx(frame)} y1={T - 4} y2={H - B} stroke={C.mark} strokeWidth={1.5} />}
          {at !== null && at !== frame && <line x1={sx(at)} x2={sx(at)} y1={T} y2={H - B} stroke={C.axis} />}
          {cur !== null && [median[cur], ...lines.map((l) => l.values[cur])].map((v, k) => v === null || v === undefined ? null : <circle key={k} cx={sx(cur)} cy={sy(v)} r={4} fill={k === 0 ? C.median : lines[k - 1].hovered ? C.hover : C.sel} stroke="#fff" strokeWidth={2} />)}
        </svg>
      )}
      {at !== null && w > 0 && (
        <Tip x={sx(at)} y={8} w={w}>
          <span className="ctip-h">{labels[at]}</span>
          {median[at] !== null && <span className="ctip-r"><i style={{ background: C.median }} /><b>{fmt(median[at]!)}</b> {names.median}</span>}
          {q1[at] !== null && q3[at] !== null && <span className="ctip-r"><i className="band" /><b>{fmt(q1[at]!)}–{fmt(q3[at]!)}</b> {names.band}</span>}
          {lines.map((l) => l.values[at] !== null && <span key={l.id} className="ctip-r"><i style={{ background: l.hovered ? C.hover : C.sel }} /><b>{fmt(l.values[at]!)}</b> {l.name}</span>)}
        </Tip>
      )}
      <div className="clegend">
        <span><i className="line" style={{ background: C.median }} />{names.median}</span>
        <span><i className="band" />{names.band}</span>
        {lines.slice(0, 4).map((l) => <span key={l.id}><i className="line" style={{ background: l.hovered ? C.hover : C.sel }} />{l.name}</span>)}
      </div>
    </div>
  );
}

/** Before → after for each zone: two dots joined, zones with the largest change first. */
export function Dumbbell({ rows, from, to, fmt, link }: { rows: { id: string; name: string; before: number; after: number }[]; from: string; to: string; fmt: (v: number) => string; link: Linked }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const band = 22, T = 6;
  const H = rows.length * band + T + 22;
  const vals = rows.flatMap((r) => [r.before, r.after]);
  if (!vals.length) return null;
  let lo = Math.min(...vals); const hi = Math.max(...vals);
  if (lo > 0 && lo < hi * 0.5) lo = 0;
  const nameW = Math.min(170, Math.max(90, w * 0.34)), R = 16;
  const x = (v: number) => nameW + ((v - lo) / (hi - lo || 1)) * Math.max(10, w - nameW - R);
  const ticks = niceTicks(lo, hi, 3);
  return (
    <div ref={ref} className="chartbox">
      {w > 0 && (
        <svg width={w} height={H} role="img" aria-label={`${from} → ${to}`}>
          {ticks.map((v) => <g key={v}><line x1={x(v)} x2={x(v)} y1={T} y2={H - 20} stroke={C.grid} /><text x={x(v)} y={H - 6} textAnchor="middle" className="tnum" fill={C.ink2}>{fmt(v)}</text></g>)}
          {rows.map((r, i) => {
            const y = T + i * band + band / 2, sel = link.selected.includes(r.id), hov = link.hovered === r.id;
            const dark = sel ? C.sel : hov ? C.hover : C.mark;
            return (
              <g key={r.id} className="hit" onMouseEnter={() => link.onHover(r.id)} onMouseLeave={() => link.onHover(null)} onClick={() => link.onPick(r.id)}>
                <rect x={0} y={y - band / 2} width={w} height={band} fill={hov ? 'rgba(17,24,39,0.04)' : 'transparent'} />
                <title>{`${r.name}: ${fmt(r.before)} → ${fmt(r.after)}`}</title>
                <text x={nameW - 8} y={y + 4} textAnchor="end" className={sel ? 'sel' : ''} fill={C.ink}>{clip(r.name, nameW - 12)}</text>
                <line x1={x(r.before)} x2={x(r.after)} y1={y} y2={y} stroke={C.ctx} strokeWidth={2} />
                <circle cx={x(r.before)} cy={y} r={4.5} fill={sel ? '#93b4f5' : C.soft} stroke="#fff" strokeWidth={2} />
                <circle cx={x(r.after)} cy={y} r={4.5} fill={dark} stroke="#fff" strokeWidth={2} />
              </g>
            );
          })}
        </svg>
      )}
      <div className="clegend"><span><i className="dot" style={{ background: C.soft }} />{from}</span><span><i className="dot" style={{ background: C.mark }} />{to}</span></div>
    </div>
  );
}

/** Two criteria of a score against each other: the zones the analysis chose stand out, the rest are context. */
export function Scatter({ points, xLabel, yLabel, fmt, names, link }: { points: { id: string; name: string; x: number; y: number; chosen: boolean }[]; xLabel: string; yLabel: string; fmt: (v: number) => string; names: { chosen: string; other: string }; link: Linked }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [at, setAt] = useState<string | null>(null);
  const H = 230, L = 52, R = 14, T = 24, B = 34;
  const pts = points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  if (pts.length < 2) return null;
  const xl = Math.min(...pts.map((p) => p.x)), xh = Math.max(...pts.map((p) => p.x));
  const yl = Math.min(...pts.map((p) => p.y)), yh = Math.max(...pts.map((p) => p.y));
  const px = (xh - xl || 1) * 0.06, py = (yh - yl || 1) * 0.08;
  const sx = (v: number) => L + ((v - (xl - px)) / ((xh + px) - (xl - px))) * Math.max(10, w - L - R);
  const sy = (v: number) => T + (1 - (v - (yl - py)) / ((yh + py) - (yl - py))) * (H - T - B);
  const near = (mx: number, my: number) => {
    let best: string | null = null, d = 24 * 24;
    for (const p of pts) { const dd = (sx(p.x) - mx) ** 2 + (sy(p.y) - my) ** 2; if (dd < d) { d = dd; best = p.id; } }
    return best;
  };
  const hp = pts.find((p) => p.id === at);
  const order = [...pts].sort((a, b) => Number(a.chosen) - Number(b.chosen) + (link.selected.includes(a.id) ? 1 : 0) - (link.selected.includes(b.id) ? 1 : 0));
  return (
    <div ref={ref} className="chartbox" style={{ position: 'relative' }}>
      {w > 0 && (
        <svg width={w} height={H} role="img" aria-label={`${yLabel} vs ${xLabel}`}
          onPointerMove={(e) => { const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect(); const id = near(e.clientX - r.left, e.clientY - r.top); setAt(id); link.onHover(id); }}
          onPointerLeave={() => { setAt(null); link.onHover(null); }}
          onClick={() => at && link.onPick(at)} style={{ cursor: at ? 'pointer' : 'default' }}>
          {niceTicks(yl, yh).map((v) => <g key={v}><line x1={L} x2={w - R} y1={sy(v)} y2={sy(v)} stroke={C.grid} /><text x={L - 6} y={sy(v) + 4} textAnchor="end" className="tnum" fill={C.ink2}>{fmt(v)}</text></g>)}
          {niceTicks(xl, xh).map((v) => <text key={v} x={sx(v)} y={H - B + 14} textAnchor="middle" className="tnum" fill={C.ink2}>{fmt(v)}</text>)}
          <text x={(L + w - R) / 2} y={H - 4} textAnchor="middle" fill={C.ink2}>{xLabel} →</text>
          <text x={L} y={12} fill={C.ink2}>↑ {yLabel}</text>
          {order.map((p) => {
            const sel = link.selected.includes(p.id), hov = link.hovered === p.id;
            return <circle key={p.id} cx={sx(p.x)} cy={sy(p.y)} r={sel || hov ? 5.5 : 4.5} fill={sel ? C.sel : hov ? C.hover : p.chosen ? C.mark : C.ctx} stroke="#fff" strokeWidth={2} />;
          })}
        </svg>
      )}
      {hp && w > 0 && <Tip x={sx(hp.x)} y={Math.max(0, sy(hp.y) - 30)} w={w}><span className="ctip-h">{hp.name}</span><span className="ctip-r"><b>{fmt(hp.x)}</b> {xLabel}</span><span className="ctip-r"><b>{fmt(hp.y)}</b> {yLabel}</span></Tip>}
      <div className="clegend"><span><i className="dot" style={{ background: C.mark }} />{names.chosen}</span><span><i className="dot" style={{ background: C.ctx }} />{names.other}</span></div>
    </div>
  );
}

/** A zone's values over the periods, in a table cell; the period on the map is a dot. */
export function Sparkline({ values, frame, domain }: { values: (number | null)[]; frame: number | null; domain: [number, number] }) {
  const W = 76, H = 20, n = values.length;
  const sx = (i: number) => 2 + (i / Math.max(1, n - 1)) * (W - 4);
  const sy = (v: number) => 2 + (1 - (v - domain[0]) / (domain[1] - domain[0] || 1)) * (H - 4);
  const d = values.reduce<string>((acc, v, i, arr) => (v === null ? acc : `${acc}${i === 0 || arr[i - 1] === null ? 'M' : 'L'}${sx(i)},${sy(v)}`), '');
  const f = frame !== null ? values[frame] : null;
  return (
    <svg width={W} height={H} aria-hidden="true" style={{ display: 'block' }}>
      <path d={d} fill="none" stroke={C.mark} strokeWidth={1.5} strokeLinejoin="round" />
      {frame !== null && f !== null && f !== undefined && <circle cx={sx(frame)} cy={sy(f)} r={2.6} fill={C.mark} stroke="#fff" strokeWidth={1} />}
    </svg>
  );
}
