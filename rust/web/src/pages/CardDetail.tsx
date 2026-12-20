import { useEffect, useState } from 'react';
import type { Port } from '../../../shared/schema/index.ts';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { useKg, type CardMeta } from '../lib/data.ts';
import { go, href } from '../lib/router.ts';
import { update, useApp } from '../lib/store.ts';
import { TypeTag } from '../components/bits.tsx';
import { CardPreview } from '../components/CardPreview.tsx';
import { Icon } from '../components/Icon.tsx';
import { Spinner } from '../components/bits.tsx';
import { manualTask } from '../components/CanvasEditor.tsx';
import { CaseRun, useCaseFor, useSolution } from '../components/CaseRun.tsx';
import { useFavorites } from '../lib/favorites.ts';
import { FavButton } from './Marketplace.tsx';
import type { Plan, ValidationReport } from '../../../shared/schema/index.ts';

export function CardDetail({ id }: { id: string }) {
  const { t, pick, num, lang } = useI18n();
  const kg = useKg();
  const [tab, setTab] = useState<string | null>(null);
  const kase = useCaseFor(id);
  const [solErr, setSolErr] = useState('');

  const [c, setC] = useState<CardMeta | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const favs = useFavorites();
  useEffect(() => { setC(null); setTab(null); api<CardMeta>(`/cards/${encodeURIComponent(id)}`).then(setC, (e) => setErr(e.message)); }, [id]);

  if (err) return <div className="notice bad">{t('common.error', { msg: err })}</div>;
  if (!c) return <p className="muted">{t('common.loading')}</p>;

  const label = (s?: string) => (!s ? '—' : s === '*' ? '*' : pick(kg.get(s)?.label).text || s);
  const inv = c.invocable;
  const comp = c.composable;
  const ver = c.verifiable;
  const d = c.discoverable;
  const isData = c.type === 'data' || (!!inv && inv.inputs.length === 0 && c.type !== 'workflow');
  const takesInput = !!inv && inv.inputs.length > 0 && c.type !== 'workflow';

  function useInCanvas() {
    update((st) => ({ canvasAdd: [...(st.canvasAdd ?? []), c!.id] }));
    go('workbench');
  }

  const Ports = ({ ports }: { ports: Port[] }) => (
    <table className="tbl cd-tbl">
      <thead><tr><th>{t('rg.port.name')}</th><th>{t('rg.port.kind')}</th><th>{t('rg.port.semantic')}</th><th>{t('rg.port.valueKind')}</th><th>{t('rg.port.crs')}</th></tr></thead>
      <tbody>{ports.map((p) => (
        <tr key={p.name}>
          <td className="mono">{p.name}{p.required === false ? '?' : ''}</td>
          <td>{p.kind}{p.geometry ? ` · ${p.geometry}` : ''}{p.resolution ? ` · ${p.resolution.value} ${p.resolution.unit}` : ''}</td>
          <td>{p.semantic ? label(p.semantic) : p.inherit?.semantic ? `← ${p.inherit.semantic}` : '—'}</td>
          <td>{p.valueKind ?? (p.inherit?.valueKind ? `← ${p.inherit.valueKind}` : '—')}{p.unit ? ` (${p.unit})` : ''}</td>
          <td className="mono">{p.crs ?? (p.inherit?.crs ? `← ${p.inherit.crs}` : '—')}</td>
        </tr>
      ))}</tbody>
    </table>
  );
  const Row = ({ k, children }: { k: string; children: React.ReactNode }) => <div className="cd-kv"><span>{k}</span><div>{children}</div></div>;

  // The four description levels double as the tabs of the specification.
  const levels = [1, 2, 3, 4].map((n) => ({ key: `l${n}`, label: t(`level.${n}`), on: c.level >= n }));
  const extra = [
    ...(c.workflow ? [{ key: 'steps', label: t('gc.workflowSteps'), on: true }] : []),
    // `extensions` is optional on imported cards; a missing one is not a crash.
    ...(Object.keys(c.extensions ?? {}).length ? [{ key: 'ext', label: t('gc.extensions'), on: true }] : []),
  ];
  const cur = tab ?? (c.workflow ? 'steps' : c.level >= 2 ? 'l2' : 'l1');
  const live = c.live;
  const ev = c.evaluation;
  // `coverage` is optional on cards published by other nodes.
  const cov = d.coverage ?? {};
  const temporal = cov.temporal;
  const covText = pick(cov.description).text || (cov.bbox ? cov.bbox.map((x) => num(x, { maximumFractionDigits: 1 })).join(', ') : '—');

  return (
    <div className="cd">
      <a href={href('market')} className="small cd-back" onClick={(e) => { if (history.length > 1) { e.preventDefault(); history.back(); } }}>← {t('nav.market')}</a>

      <header className="cd-head">
        <div className="stack-s" style={{ minWidth: 0 }}>
          <div className="row" style={{ gap: 6 }}>
            <TypeTag type={c.type} />
            <span className="tag outline">{t(`source.${c.source}`)}</span>
            {c.status !== 'public' && <span className="tag warn">{t(`cardstatus.${c.status}`)}</span>}
            <span className="mono xs muted">{c.id}@{c.version}</span>
          </div>
          <h1>{pick(d.name).text}</h1>
          {pick(d.summary).text && <p>{pick(d.summary).text}</p>}
          {c.type === 'data' && (c.verifiable?.reports.length ?? 0) > 0 && (
            <p className="small" style={{ marginTop: 4 }}>
              <span className="muted">{t('gc.sourceLinks')}: </span>
              {c.verifiable!.reports.map((r, i) => <span key={r.uri}>{i > 0 && <span className="muted"> · </span>}<a href={r.uri} target="_blank" rel="noreferrer">{r.title.replace(/^Download( \d+)?: /, '')} ↗</a></span>)}
            </p>
          )}
        </div>
        {c.type === 'workflow' && !kase && (c.workflow?.steps.length ?? 0) > 0 && <button className="btn pri" onClick={() => { setSolErr(''); useSolution(c, lang, t, pick(d.name).text).catch((e) => setSolErr(e.message)); }}><Icon name="canvas" size={14} />{t('cs.useSolution')}</button>}
        <FavButton id={c.id} on={favs.includes(c.id)} label />
        {c.type !== 'workflow' && inv && inv.binding.protocol !== 'catalog' && <button className="btn pri" onClick={useInCanvas}><Icon name="canvas" size={14} />{t('gc.useInCanvas')}</button>}
      </header>

      <dl className="cd-facts">
        <div><dt>{t('gc.provider')}</dt><dd title={d.provider.name}>{d.provider.name} <span className="mono muted xs">{d.provider.node ?? 'local'}</span></dd></div>
        <div><dt>{t('gc.license')}</dt><dd>{d.license ?? '—'}</dd></div>
        {c.movement && <div><dt>{t('ws.move')}</dt><dd title={t('gc.moveHint', { node: c.movement.node })}>{c.movement.canSet
          ? <select aria-label={t('ws.move')} value={c.movement.policy} onChange={(e) => { const policy = e.target.value as 'open' | 'ask' | 'stay'; api(`/cards/${encodeURIComponent(c.id)}/movement`, { policy }, 'PUT').then(() => setC({ ...c, movement: { ...c.movement!, policy } }), (x) => setErr((x as Error).message)); }}>
              {(['open', 'ask', 'stay'] as const).map((p) => <option key={p} value={p}>{t(`gc.move.${p}`)}</option>)}
            </select>
          : <span className={`tag ${c.movement.policy === 'open' ? '' : 'warn'}`}>{t(`gc.move.${c.movement.policy}`)}</span>}</dd></div>}
        {(covText !== '—' || temporal) && <div className="wide"><dt>{t('gc.coverage')}</dt><dd title={covText}>{covText}{temporal ? <span className="muted"> · {temporal.start?.slice(0, 4) ?? '…'} → {temporal.end?.slice(0, 4) ?? '…'}</span> : ''}</dd></div>}
        <div><dt>{t('gc.live')}</dt><dd>{live ? <span className="row" style={{ gap: 6 }} title={`${live.nodeId} · ${t(`perm.${live.permission}`)}`}>
          <span className={`dot ${live.availability === 'online' ? 'ok' : live.availability === 'busy' ? 'warn' : 'bad'}`} />{t(`live.${live.availability}`)}
          {live.permission !== 'granted' && <span className="tag warn">{t(`perm.${live.permission}`)}</span>}
          {live.queueDepth > 0 && <span className="muted xs">{t('gc.queue', { n: live.queueDepth })}</span>}
        </span> : '—'}</dd></div>
        <div><dt>{t('gc.eval')}</dt><dd>
          {ev.platformScore ? <>★ {num(ev.platformScore, { maximumFractionDigits: 1 })} <span className="muted xs">({num(ev.ratings)})</span></> : null}
          {ev.successRate !== undefined ? <>{ev.platformScore ? ' · ' : ''}{num(ev.successRate, { style: 'percent' })} <span className="muted xs">{t('mk.runs', { n: num(ev.runs) })}</span></> : !ev.platformScore ? <span className="muted">{t('mk.runs', { n: num(ev.runs) })}</span> : null}
        </dd></div>
      </dl>

      {solErr && <div className="notice bad">{solErr}</div>}
      {kase && <CaseRun c={kase} />}
      {(isData || kase) && (
        <section className="cd-sec" aria-label={t('mk.preview')}>
          <CardPreview card={c} height={400} />
        </section>
      )}
      {takesInput && <TryIt card={c} />}

      <section className="cd-sec cd-spec">
        <div className="cd-tabs" role="tablist">
          {[...levels, ...extra].map((l, i) => (
            <button key={l.key} role="tab" aria-selected={cur === l.key} className={l.on ? '' : 'off'} onClick={() => setTab(l.key)}>
              {i < 4 && <span className={`cd-lv ${l.on ? 'on' : ''}`}>{l.on ? '✓' : i + 1}</span>}{l.label}
            </button>
          ))}
          {live?.quota && <span className="xs muted cd-tabs-aside">{t('gc.quota', { r: live.quota.remaining, l: live.quota.limit, p: live.quota.period })}</span>}
        </div>
        <div className="cd-pane small">
          {cur.startsWith('l') && c.level < Number(cur.slice(1)) && <p className="muted">{t('gc.missingLevel')}</p>}
          {cur === 'l1' && <>
            <Row k={t('gc.concepts')}>{d.concepts.length ? <span className="row" style={{ gap: 4, flexWrap: 'wrap' }}>{d.concepts.map((x) => <span key={x} className="tag" title={x}>{label(x)}</span>)}</span> : '—'}</Row>
            {d.keywords.length ? <Row k={t('gc.keywords')}>{d.keywords.join(', ')}</Row> : null}
            <Row k={t('gc.provider')}>{d.provider.name} <span className="mono muted">{d.provider.id}</span></Row>
            {cov.bbox && <Row k="bbox"><span className="mono">[{cov.bbox.map((x) => num(x, { maximumFractionDigits: 2 })).join(', ')}]</span></Row>}
            {c.usedBy !== undefined && <Row k={t('gc.used')}>{t('gc.usedBy', { n: c.usedBy })}</Row>}
          </>}
          {cur === 'l2' && inv && <>
            <Row k={t('gc.binding')}><span className="mono">{inv.binding.uri}</span> <span className="muted">· {inv.binding.protocol} · {t(`rg.auth.${inv.auth}`)}</span></Row>
            {inv.inputs.length > 0 && <Row k={t('gc.inputs')}><Ports ports={inv.inputs} /></Row>}
            <Row k={t('gc.outputs')}><Ports ports={inv.outputs} /></Row>
            {inv.params.length > 0 && <Row k={t('gc.params')}>
              <table className="tbl cd-tbl"><tbody>{inv.params.map((p) => (
                <tr key={p.name}><td className="mono">{p.name}</td><td>{p.type}{p.enum ? `: ${p.enum.join(' | ')}` : ''}</td><td>{p.unit ?? ''}</td><td className="mono">{String(p.default ?? '')}</td><td>{p.min !== undefined || p.max !== undefined ? `[${p.min ?? ''}, ${p.max ?? ''}]` : ''}</td></tr>
              ))}</tbody></table>
            </Row>}
          </>}
          {cur === 'l3' && comp && <>
            <Row k={t('gc.semantics')}>{label(comp.outputSemantics)} <span className="mono muted">{comp.outputSemantics}</span>{comp.aggregation ? ` · ${comp.aggregation}` : ''} · CRS {comp.crsBehavior}</Row>
            {comp.preconditions.length > 0 && <Row k={t('gc.pre')}><ul className="cd-ul">{comp.preconditions.map((x, i) => <li key={i}>{pick(x.text).text} {x.check && <span className="mono muted xs">{x.check}</span>}</li>)}</ul></Row>}
            {comp.postconditions.length > 0 && <Row k={t('gc.post')}><ul className="cd-ul">{comp.postconditions.map((x, i) => <li key={i}>{pick(x.text).text}</li>)}</ul></Row>}
          </>}
          {cur === 'l4' && ver && <>
            <Row k={t('gc.applicability')}>{pick(ver.applicability).text}</Row>
            {ver.qualityCriteria.length > 0 && <Row k={t('gc.quality')}><ul className="cd-ul">{ver.qualityCriteria.map((x, i) => <li key={i}>{pick(x.text).text}</li>)}</ul></Row>}
            {ver.referenceCases.length > 0 && <Row k={t('gc.refcases')}>{ver.referenceCases.map((r) => pick(r.description).text).join('; ')}</Row>}
            {ver.reports.length > 0 && <Row k={t('gc.reports')}><span className="stack-s">{ver.reports.map((r) => <a key={r.uri} href={r.uri} target="_blank" rel="noreferrer">{r.title} ↗</a>)}</span></Row>}
          </>}
          {cur === 'steps' && c.workflow && <ol className="cd-ul">{c.workflow.steps.map((s) => <li key={s.id}><a className="mono" href={href('card', s.cardId)}>{s.cardId}</a> <span className="muted">← {Object.entries(s.inputs).map(([k, v]) => `${k}: ${v}`).join(', ')}</span></li>)}</ol>}
          {cur === 'ext' && Object.entries(c.extensions).map(([k, v]) => <Row key={k} k={k}><span className="mono xs" style={{ wordBreak: 'break-all' }}>{JSON.stringify(v)}</span></Row>)}
        </div>
      </section>
    </div>
  );
}

interface Brief { id: string; name: { en: string; 'zh-CN'?: string }; provider: string; coverage: { bbox?: number[]; description?: { en: string; 'zh-CN'?: string } }; live: string; license?: string }
interface Demo { inputs: { port: Port; suggestions: Brief[]; elsewhere: Brief[]; total: number }[]; area: { bbox: number[]; name: string } | null; ready: boolean }

/** Operators and models: data to try them with now, and how to bring or refresh your own. */
function TryIt({ card }: { card: CardMeta }) {
  const { t, pick, lang } = useI18n();
  const kg = useKg();
  const [d, setD] = useState<Demo | null>(null);
  const [pick_, setPick] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    setD(null);
    api<Demo>(`/cards/${encodeURIComponent(card.id)}/demo`).then((r) => { setD(r); setPick(Object.fromEntries(r.inputs.filter((i) => i.suggestions[0]).map((i) => [i.port.name, i.suggestions[0].id]))); }).catch((e) => setErr(e.message));
  }, [card.id]);
  const label = (s?: string) => (!s || s === '*' ? t('try.anyMeaning') : pick(kg.get(s)?.label).text || s);
  const need = (p: Port) => [p.kind, p.geometry && p.geometry !== 'any' ? p.geometry : null, label(p.semantic), p.valueKind ? t(`try.vk.${p.valueKind}`) : null, p.crs && p.crs !== 'any' ? p.crs : null].filter(Boolean).join(' · ');
  const all = d ? d.inputs.every((i) => pick_[i.port.name] || i.port.required === false) : false;

  async function open() {
    if (!d) return;
    setBusy(true); setErr('');
    try {
      const inv = card.invocable!;
      const inputs = Object.fromEntries(Object.entries(pick_).map(([k, v]) => [k, `card:${v}`]));
      const params = Object.fromEntries(inv.params.filter((x) => x.default !== undefined).map((x) => [x.name, x.default as string | number]));
      const plan: Plan = { id: `plan_try_${Date.now().toString(36)}`, origin: 'manual', attempt: 1, steps: [{ id: 's1', cardId: card.id, version: card.version, title: pick(card.discoverable.name).text, inputs, params, rationale: `Demo of ${card.id} with suggested data` }], assumptions: [`Demo data chosen on the card page for ${card.id}`] };
      const base = manualTask(lang, null);
      const task = d.area ? { ...base, utterance: `Try ${pick(card.discoverable.name).text}`, area: { value: { name: d.area.name, bbox: d.area.bbox as [number, number, number, number] }, status: 'explicit' as const, source: 'map' as const, blocking: false } } : { ...base, utterance: `Try ${pick(card.discoverable.name).text}` };
      const report = await api<ValidationReport>('/plan/validate', { plan, task }).catch(() => null);
      update((st) => ({ task, planResult: { status: report?.ok ? 'ok' : 'failed', planner: 'manual', plan, report, attempts: [], questions: [] }, lastRun: null, chat: [...st.chat, { role: 'system', text: t('try.loaded', { name: pick(card.discoverable.name).text }) }] }));
      go('workbench');
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <section className="cd-sec stack tryit" aria-label={t('try.title')}>
      <div className="row between"><h2><Icon name="flask" size={15} /> {t('try.title')}</h2>{d?.area && <span className="xs muted">{t('try.area', { name: d.area.name })} · <span className="mono">[{d.area.bbox.map((x) => x.toFixed(2)).join(', ')}]</span></span>}</div>
      <p className="small muted">{t('try.hint')}</p>
      {err && <div className="notice bad">{err}</div>}
      {!d ? <Spinner /> : (
        <>
          <div className="tryports">
            {d.inputs.map(({ port, suggestions, elsewhere, total }) => (
              <div key={port.name} className="tryport stack-s">
                <div className="row between"><b className="mono small">{port.name}{port.required === false ? '?' : ''}</b><span className="xs muted">{t('try.needs')}: {need(port)}</span></div>
                {suggestions.length ? (
                  <div className="stack-s" role="radiogroup" aria-label={port.name}>
                    {suggestions.map((sg) => (
                      <label key={sg.id} className={`trysug ${pick_[port.name] === sg.id ? 'on' : ''}`}>
                        <input type="radio" name={`p-${port.name}`} checked={pick_[port.name] === sg.id} onChange={() => setPick({ ...pick_, [port.name]: sg.id })} />
                        <span className="grow"><a href={href('card', sg.id)}>{pick(sg.name).text}</a> <span className="xs muted">· {sg.provider}{sg.license ? ` · ${sg.license}` : ''}</span></span>
                        <span className={`dot ${sg.live === 'online' ? 'ok' : 'bad'}`} title={t(`live.${sg.live}`)} />
                      </label>
                    ))}
                    {total > suggestions.length + elsewhere.length && <a className="xs" href={href('market')}>{t('try.more', { n: total - suggestions.length })}</a>}
                  </div>
                ) : <div className="notice warn small">{t('try.noneRunnable')}</div>}
                {elsewhere.length > 0 && <span className="xs muted">{t('try.elsewhere')}: {elsewhere.map((e, i) => <span key={e.id}>{i ? ', ' : ''}<a href={href('card', e.id)}>{pick(e.name).text}</a></span>)}</span>}
              </div>
            ))}
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn pri" disabled={!all || busy} onClick={open}>{busy ? <Spinner /> : <Icon name="canvas" size={14} />}{t('try.open')}</button>
            {!d.ready && <span className="xs muted">{t('try.notReady')}</span>}
          </div>
          <details className="ownguide">
            <summary className="small"><b>{t('try.ownTitle')}</b> <span className="muted">· {t('try.ownHint')}</span></summary>
            <ol className="small">
              <li>{t('try.own1')} <span className="mono xs">{d.inputs.map((i) => `${i.port.name}: ${need(i.port)}`).join('  |  ')}</span></li>
              <li>{t('try.own2')}</li>
              <li>{t('try.own3')} <a href={href('register')}>{t('nav.register')} →</a></li>
              <li>{t('try.own4')} <a href={href('network')}>{t('nav.network')} →</a></li>
              <li>{t('try.own5')}</li>
            </ol>
          </details>
        </>
      )}
    </section>
  );
}
