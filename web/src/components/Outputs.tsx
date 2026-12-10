import type { Evidence } from '../../../shared/schema/index.ts';
import { useI18n } from '../i18n/index.ts';
import { DataTable, LineChart, type ChartData } from './DataViz.tsx';

type Out = Evidence['outputs'][string] & { table?: { columns: string[]; rows: unknown[][] }; chart?: ChartData };

/** A step's outputs: summary, chart (re-run vs recorded), table preview and download. */
export function StepOutputs({ e, tables = true, charts = true }: { e: Evidence; tables?: boolean; charts?: boolean }) {
  const { t } = useI18n();
  return (
    <>
      {Object.entries(e.outputs as Record<string, Out>).map(([p, o]) => (
        <div key={p} className="stack-s" style={{ gap: 8 }}>
          <span className="small" style={{ color: 'var(--text-2)' }}>
            <span className="mono">{p}</span>: {o.summary}
            {o.file && <> · <a href={o.file} download>{t('ac.download')}</a></>}
          </span>
          {charts && o.chart && <LineChart data={o.chart} names={{ rerun: t('dv.rerun'), recorded: t('dv.recorded') }} />}
          {tables && o.table && !o.chart && o.table.rows.length > 0 && <DataTable columns={o.table.columns} rows={o.table.rows.slice(0, 12)} total={o.table.rows.length} maxHeight={200} />}
        </div>
      ))}
    </>
  );
}

/** Check name → readable label (falls back to the raw id). */
export function checkLabel(t: (k: string, v?: Record<string, string | number>) => string, name: string) {
  const k = `check.${name.split(':')[0]}`;
  const s = t(k);
  return s === k ? name : name.includes(':') ? `${s} · ${name.split(':').slice(1).join(':').replace(/^gc:/, '')}` : s;
}
