/** Missing data: sources from the resource directory, getting them, and uploads. */
import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { api } from '../../lib/api.ts';
import { useApp, type PlanResult } from '../../lib/store.ts';
import { href } from '../../lib/router.ts';
import { Spinner } from '../../components/bits.tsx';
import { Icon } from '../../components/Icon.tsx';

/** What the catalogue knows about a need nothing could meet: honest, with the next step. */
export function GapList({ gaps, onUploaded, onAcquired, onBox }: { gaps: NonNullable<PlanResult['gaps']>; onUploaded?: (cardId: string, name: string) => void; onAcquired?: (a: Acquired) => void; onBox?: (grid: boolean) => void }) {
  const { t, pick } = useI18n();
  if (!gaps.length) return null;
  return (
    <div className="gaps stack-s">
      {gaps.map((g) => (
        <div key={g.semantic} className="gap small stack-s">
          <b>{t('gap.notFound', { what: g.label ? pick(g.label).text : g.semantic })}</b>
          {g.elsewhere.length > 0 && <div className="xs">{t('gap.elsewhere')} {g.elsewhere.map((c, i) => <span key={c.id}>{i > 0 && ', '}<a href={href('card', c.id)}>{c.name}</a>{c.maxAreaDeg2 ? ` (${t('gap.maxArea', { n: c.maxAreaDeg2 })})` : c.coverage ? ` (${c.coverage})` : ''}</span>)}</div>}
          {g.catalogOnly.length > 0 && <div className="xs">{t('gap.catalogOnly')} {g.catalogOnly.map((c, i) => <span key={c.id}>{i > 0 && ', '}<a href={href('card', c.id)}>{c.name}</a></span>)}</div>}
          {g.related.length > 0 && <div className="xs">{t('gap.related')} {g.related.map((c, i) => <span key={c.id}>{i > 0 && ', '}<a href={href('card', c.id)}>{c.name}</a></span>)}</div>}
          {onBox && (/^(admin\.boundary|zone\.)/.test(g.semantic) || g.elsewhere.some((c) => c.maxAreaDeg2 || c.coverage)) && (
            <div className="row xs" style={{ gap: 6 }}>
              <button type="button" className="btn sm" onClick={() => onBox(/^(admin\.boundary|zone\.)/.test(g.semantic))}><Icon name="layers" size={12} />{t(/^(admin\.boundary|zone\.)/.test(g.semantic) ? 'gap.boxGrid' : 'gap.boxSmaller')}</button>
              <span className="muted">{t(/^(admin\.boundary|zone\.)/.test(g.semantic) ? 'gap.boxGridHint' : 'gap.boxSmallerHint')}</span>
            </div>
          )}
          <GapSources g={g} onAcquired={onAcquired} />
          <GapUpload g={g} onUploaded={onUploaded} />
        </div>
      ))}
    </div>
  );
}

export type GapT = NonNullable<PlanResult['gaps']>[number];

export type Suggestion = { name: string; provider: string; url: string; why: string; formats: string; license: string; access: string; reachable: boolean | null; direct?: boolean };

export type DirEntry = NonNullable<GapT['directory']>[number];

export type AcqItem = { kind: 'node'; node: string; entry: string; label: string } | { kind: 'url'; url: string; name: string; semantic: string };

export type AcqJob = { id: string; done: boolean; items: { key: string; label: string; kind: string; state: string; pct?: number | null; card?: string; semantic?: string; error?: string }[] };

export type Acquired = { semantic: string; cards: { id: string; name: string; semantic?: string }[]; errors: string[] };

/** Where a data-list entry stands on its node. */
export function NodeState({ n }: { n: NonNullable<DirEntry['node']> }) {
  const { t } = useI18n();
  const s = n.state;
  return <span className={s === 'failed' ? 'bad-t' : 'muted'}> · {t(`gap.node.${s}`, { node: n.id, pct: n.pct != null ? `${n.pct}%` : '', pos: n.position ? ` #${n.position}` : '' })}{s === 'failed' && n.error ? ` (${n.error.slice(0, 80)})` : ''}</span>;
}

/**
 * Where the missing data can be found: the resource directory first (data a node can fetch, then links), then the
 * model's suggestions (links tested). Data the agent can get — a node's data-list entry or a direct GeoJSON/CSV link —
 * has a box: the ticked ones are fetched, added to the session's assets, and the task continues with them.
 */
export function GapSources({ g, onAcquired }: { g: GapT; onAcquired?: (a: Acquired) => void }) {
  const { t, lang } = useI18n();
  const { task } = useApp();
  const [sug, setSug] = useState<{ list: Suggestion[]; llm: boolean; err?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const dir = g.directory ?? [];
  const nodeRows = dir.filter((r) => r.node);
  // The best data a node can fetch is ticked to start with: one click gets it.
  const [tick, setTick] = useState<Set<string>>(() => new Set(nodeRows.filter((r) => r.match === 'exact' || r.match === 'narrower').slice(0, 1).map((r) => r.id)));
  const [job, setJob] = useState<AcqJob | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const ask = async () => {
    setBusy(true);
    try {
      const r = await api<{ suggestions: Suggestion[]; llm: boolean; llmError?: { message: string } }>('/gaps/suggest', { semantic: g.semantic, task, lang });
      setSug({ list: r.suggestions, llm: r.llm, err: r.llmError?.message });
    } catch (e) { setSug({ list: [], llm: true, err: (e as Error).message }); } finally { setBusy(false); }
  };
  // Nothing the node can fetch and nothing in the directory: ask the model straight away.
  useEffect(() => { if (!dir.length && !sug) void ask(); }, [g.semantic]);
  const toggle = (k: string) => setTick((x) => { const n = new Set(x); n.has(k) ? n.delete(k) : n.add(k); return n; });
  const items: AcqItem[] = [
    ...nodeRows.filter((r) => tick.has(r.id)).map((r) => ({ kind: 'node' as const, node: r.node!.id, entry: r.node!.entry, label: r.name })),
    ...(sug?.list ?? []).filter((x) => x.direct && tick.has(x.url)).map((x) => ({ kind: 'url' as const, url: x.url, name: x.name, semantic: g.semantic })),
  ];
  async function get() {
    setErr(null);
    try {
      const r = await api<{ job: AcqJob }>('/gaps/acquire', { semantic: g.semantic, items });
      setJob(r.job);
      let j = r.job;
      while (!j.done) {
        await new Promise((res) => setTimeout(res, 3000));
        j = (await api<{ job: AcqJob }>(`/gaps/acquire/${r.job.id}`)).job;
        setJob(j);
      }
      onAcquired?.({ semantic: g.semantic, cards: j.items.filter((x) => x.card).map((x) => ({ id: x.card!, name: x.label, semantic: x.semantic })), errors: j.items.filter((x) => x.error).map((x) => `${x.label}: ${x.error}`) });
    } catch (e) { setErr((e as Error).message); }
  }
  const running = !!job && !job.done;
  const box = (k: string) => <input type="checkbox" checked={tick.has(k)} disabled={running} onChange={() => toggle(k)} aria-label={t('gap.tickOne')} />;
  return (
    <div className="stack-s">
      {dir.length > 0 && (
        <div className="xs stack-s" style={{ gap: 2 }}>
          <span className="muted">{nodeRows.length ? t('gap.directoryTick') : t('gap.directory')}</span>
          {dir.map((r) => (
            <label key={r.id} className={r.node ? 'gap-row tickable' : 'gap-row'}>
              {r.node ? box(r.id) : <span className="gap-row-pad" />}
              <span><a href={r.url} target="_blank" rel="noopener noreferrer">{r.node?.name_zh && lang.startsWith('zh') ? r.node.name_zh : r.name}</a> <Icon name="external" size={10} />
                <span className="muted"> · {r.coverage} · {r.formats} · {r.license}{r.access !== 'open' && r.access !== 'node' ? ` · ${t(`gap.access.${r.access}`)}` : ''}{r.match !== 'exact' ? ` · ${t(`gap.match.${r.match}`)}` : ''}</span>
                {r.node && <NodeState n={r.node} />}
                {r.note && <span className="muted"> — {r.note}</span>}</span>
            </label>
          ))}
        </div>
      )}
      {!sug && <button className="linkbtn xs" style={{ alignSelf: 'flex-start' }} onClick={ask} disabled={busy}>{busy ? <Spinner /> : <Icon name="search" size={11} />} {t('gap.askModel')}</button>}
      {busy && sug === null && !dir.length && <span className="xs muted row" style={{ gap: 6 }}><Spinner />{t('gap.asking')}</span>}
      {sug && (
        <div className="xs stack-s" style={{ gap: 2 }}>
          <span className="muted">{t('gap.modelSays')}</span>
          {!sug.llm && <span className="muted">{t('gap.noModel')}</span>}
          {sug.err && <span className="bad-t">{sug.err.slice(0, 160)}</span>}
          {sug.llm && !sug.err && !sug.list.length && <span className="muted">{t('gap.modelNone')}</span>}
          {sug.list.map((x, i) => (
            <label key={i} className={x.direct ? 'gap-row tickable' : 'gap-row'}>
              {x.direct ? box(x.url) : <span className="gap-row-pad" />}
              <span>
                {x.reachable === false ? <span title={t('gap.linkDead')}>{x.name} <s className="muted">{x.url}</s></span> : <><a href={x.url} target="_blank" rel="noopener noreferrer">{x.name}</a> <Icon name="external" size={10} /></>}
                <span className="muted"> · {x.provider} · {x.formats} · {x.license}{x.access !== 'open' ? ` · ${t(`gap.access.${x.access}`)}` : ''}</span>
                {x.direct && <span className="muted"> · {t('gap.direct')}</span>}
                {x.reachable === null && <span className="muted"> · {t('gap.linkUnchecked')}</span>}
                <span className="muted"> — {x.why}</span>
              </span>
            </label>
          ))}
        </div>
      )}
      {(nodeRows.length > 0 || sug?.list.some((x) => x.direct)) && (
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button className="btn sm pri" disabled={!items.length || running} onClick={get}>{running ? <Spinner /> : <Icon name="download" size={13} />}{running ? t('gap.getting') : t('gap.get', { n: items.length })}</button>
          {!running && !job && <span className="xs muted">{t('gap.getHint')}</span>}
        </div>
      )}
      {job && (
        <div className="xs stack-s" style={{ gap: 2 }}>
          {job.items.map((x) => (
            <span key={x.key} className={x.state === 'failed' ? 'bad-t' : x.state === 'ready' ? 'ok-t' : 'muted'}>
              {x.state === 'ready' ? '✓' : x.state === 'failed' ? '✗' : '…'} {x.label}: {t(`acq.${x.state}`)}{x.pct != null && x.state === 'downloading' ? ` ${x.pct}%` : ''}{x.error ? ` — ${x.error}` : ''}
            </span>
          ))}
        </div>
      )}
      {err && <span className="xs bad-t">{err}</span>}
    </div>
  );
}

/** What the user could upload instead, and the upload itself (GeoJSON, a CSV of points with lon/lat, or a GeoTIFF with a CRS). */
async function base64Of(file: File): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('the file could not be read'));
    reader.readAsDataURL(file);
  });
  const comma = dataUrl.indexOf(',');
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

export function GapUpload({ g, onUploaded }: { g: GapT; onUploaded?: (cardId: string, name: string) => void }) {
  const { t, pick } = useI18n();
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const req = g.requirement;
  const what = g.label ? pick(g.label).text : g.semantic;
  async function send() {
    if (!file) return;
    setBusy(true); setMsg(null);
    try {
      const raster = /\.(tiff?|geotiff)$/i.test(file.name);
      // Rasters travel as base64 bytes; vector files stay UTF-8 text.
      const content = raster ? await base64Of(file) : await file.text();
      const r = await api<{ card: { id: string }; checks: string[] }>('/uploads', { name: name.trim() || file.name, semantic: g.semantic, filename: file.name, content, ...(raster ? { encoding: 'base64' } : {}) });
      setMsg({ ok: true, text: r.checks.join('; ') });
      onUploaded?.(r.card.id, name.trim() || file.name);
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  }
  return (
    <div className="xs stack-s">
      {req && <span className="muted">{t('up.need', { what, sem: g.semantic, form: `${req.kind}${req.geometry ? ` · ${req.geometry}` : ''}`, area: req.area ?? '—', bbox: req.bbox ? req.bbox.map((v) => v.toFixed(2)).join(', ') : '—' })}{req.period ? ` ${t('up.period', { p: req.period })}` : ''}</span>}
      {!open ? <button className="btn sm ghost" style={{ alignSelf: 'flex-start' }} onClick={() => setOpen(true)}><Icon name="upload" size={13} />{t('up.button')}</button> : (
        <div className="card pad stack-s" style={{ background: 'var(--surface-2, var(--surface))' }}>
          <span className="muted">{t('up.formats')}</span>
          <input type="file" accept=".geojson,.json,.csv,.txt,.tif,.tiff,.geotiff" onChange={(e) => { const f = e.target.files?.[0] ?? null; setFile(f); if (f && !name) setName(f.name.replace(/\.[a-z]+$/i, '')); }} />
          <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('up.name')} aria-label={t('up.name')} />
          <div className="row" style={{ gap: 6 }}>
            <button className="btn pri sm" disabled={!file || busy} onClick={send}>{busy ? <Spinner /> : <Icon name="upload" size={13} />}{t('up.send', { what })}</button>
            <button className="btn sm ghost" onClick={() => setOpen(false)}>{t('common.cancel')}</button>
          </div>
          {msg && <span className={msg.ok ? 'muted' : 'bad-t'}>{msg.text}</span>}
        </div>
      )}
    </div>
  );
}
