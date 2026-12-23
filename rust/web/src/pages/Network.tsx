import { useEffect, useState } from 'react';
import type { GeoNode, Metrics } from '../../../shared/schema/index.ts';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { useCards } from '../lib/data.ts';
import { useSession } from '../lib/session.ts';
import { LlmConfig, type LlmSettings, type LlmView } from '../components/LlmConfig.tsx';
import { OgeConfig } from '../components/OgeConfig.tsx';
import { AutogisConfig } from '../components/AutogisConfig.tsx';
import { AgentIntegrationConfig } from '../components/AgentIntegrationConfig.tsx';
import { Icon } from '../components/Icon.tsx';
import { Spinner } from '../components/bits.tsx';
import { invalidateCards } from '../lib/data.ts';

interface Settings {
  llm: LlmSettings;
  planning: { knownCardsOnly: boolean; useKg: boolean; validateBeforeRun: boolean; askBeforeAssume: boolean; fallbacks?: boolean; replan?: boolean };
  map: { service: string; geomcp: string; basemap: string; displayCrs: string };
  locale: { replyInInputLanguage: boolean; crossLingualSearch: boolean; metadataFallback: boolean };
}

export function Network() {
  const { t, num } = useI18n();
  const cards = useCards();
  const [nodes, setNodes] = useState<GeoNode[] | null>(null);
  const [adapter, setAdapter] = useState('');
  const [registry, setRegistry] = useState<{ url: string; reachable: boolean } | null>(null);
  const [s, setS] = useState<Settings | null>(null);
  const [llmView, setLlmView] = useState<LlmView | null>(null);
  const session = useSession();
  const admin = session.user?.role === 'admin';
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [endpoint, setEndpoint] = useState('');
  const [org, setOrg] = useState('');
  const [bcast, setBcast] = useState('gc:operator/zonal-stats');
  const [msg, setMsg] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);

  const [removed, setRemoved] = useState<{ id: string; at: string }[]>([]);
  const [checks, setChecks] = useState<Record<string, { ok: boolean; latencyMs: number; skills?: number; cards?: number; error?: string } | 'busy'>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [orgDraft, setOrgDraft] = useState('');
  const loadNodes = () => api<{ nodes: GeoNode[]; removed: { id: string; at: string }[]; adapter: string; registry: { url: string; reachable: boolean } }>('/nodes').then((r) => { setNodes(r.nodes); setRemoved(r.removed ?? []); setAdapter(r.adapter); setRegistry(r.registry); });
  const nodeAct = async (fn: () => Promise<unknown>, ok?: string) => {
    try { await fn(); if (ok) setMsg({ kind: 'ok', text: ok }); invalidateCards(); await loadNodes(); }
    catch (e) { setMsg({ kind: 'bad', text: (e as Error).message }); }
  };
  const check = async (id: string) => {
    setChecks((c) => ({ ...c, [id]: 'busy' }));
    const r = await api<{ ok: boolean; latencyMs: number; skills?: number; cards?: number; error?: string }>(`/nodes/${encodeURIComponent(id)}/check`, {}).catch((e) => ({ ok: false, latencyMs: 0, error: (e as Error).message }));
    setChecks((c) => ({ ...c, [id]: r }));
  };
  const remove = (n: GeoNode) => { if (confirm(t('nw.removeConfirm', { id: n.id, n: n.hosted.length }))) void nodeAct(() => api(`/nodes/${encodeURIComponent(n.id)}`, undefined, 'DELETE'), t('nw.removed', { id: n.id })); };
  useEffect(() => {
    loadNodes();
    api<{ settings: Settings; llm: LlmView }>('/settings').then((r) => { setS(r.settings); setLlmView(r.llm); });
    api<Metrics>('/metrics').then(setMetrics);
  }, []);

  async function save(patch: Partial<Settings>) {
    if (!s) return;
    const next = { ...s, ...Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, { ...(s as any)[k], ...v }])) } as Settings;
    setS(next);
    try {
      const r = await api<{ settings: Settings; llm: LlmView }>('/settings', patch, 'PUT');
      setS(r.settings);
      setLlmView(r.llm);
    } catch (e) { setMsg({ kind: 'bad', text: (e as Error).message }); }
  }
  async function onboard(e: React.FormEvent) {
    e.preventDefault();
    try { const r = await api<GeoNode>('/nodes', { endpoint, org }); setEndpoint(''); setOrg(''); setMsg({ kind: 'ok', text: r.catalog ? t('nw.onboardedCatalog', { id: r.id, n: r.catalog.cards }) : t('nw.onboarded', { id: r.id }) }); invalidateCards(); await loadNodes(); }
    catch (err) { setMsg({ kind: 'bad', text: (err as Error).message }); }
  }
  async function broadcast() {
    try { const r = await api<{ reached: string[] }>('/nodes/broadcast', { cardId: bcast }); setMsg({ kind: 'ok', text: t('nw.broadcastOk', { id: bcast, n: r.reached.length }) }); }
    catch (err) { setMsg({ kind: 'bad', text: (err as Error).message }); }
  }

  const Toggle = ({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) => (
    <label className="toggle"><span><strong>{label}</strong>{hint && <><br /><span className="muted">{hint}</span></>}</span><input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /></label>
  );
  const rate = (x: { ok: number; total: number }) => (x.total ? x.ok / x.total : 0);

  return (
    <>
      <div className="head"><div><h1>{t('nw.title')}</h1><p>{t('nw.subtitle')}</p></div></div>
      {msg && <div className={`notice ${msg.kind}`} role="status">{msg.text}</div>}

      {metrics && (
        <section className="card pad-l stack">
          <div><h2>{t('nw.metrics')}</h2><p className="small muted">{t('nw.metricsHint')}</p></div>
          <div className="cards" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))' }}>
            {(['discovery', 'composability', 'execution', 'acceptance'] as const).map((k) => (
              <div key={k} className="card metric">
                <span className="small muted">{t(`nw.m.${k}`)}</span>
                <b>{metrics[k].total ? num(rate(metrics[k]), { style: 'percent' }) : '—'}</b>
                <div className="bar"><i style={{ width: `${rate(metrics[k]) * 100}%` }} /></div>
                <span className="xs muted">{metrics[k].ok} / {metrics[k].total}</span>
              </div>
            ))}
          </div>
          <div className="row small"><span className="muted">{t('nw.failures')}:</span>{Object.entries(metrics.failures).map(([k, v]) => <span key={k} className={`tag ${v ? 'bad' : ''}`}>{t(`fail.${k}`)} · {v}</span>)}</div>
        </section>
      )}

      <section className="card pad-l stack">
        <div className="row between">
          <div><h2>{t('nw.nodes')}</h2><span className="xs muted">{t('nw.adapter', { kind: t(`nw.adapter.${adapter}`, { url: registry?.url ?? '' }) })}</span></div>
          <button className="btn" onClick={loadNodes}>{t('nw.query')}</button>
        </div>
        {registry && !registry.reachable && <div className="notice warn">{t('nw.registryDown', { url: registry.url })}</div>}
        <div style={{ overflowX: 'auto' }}>
          <table className="tbl" style={{ minWidth: 720 }}>
            <thead><tr><th>{t('nw.col.node')}</th><th>{t('nw.col.role')}</th><th>{t('nw.col.status')}</th><th className="num">{t('nw.col.hosted')}</th><th>{t('nw.col.health')}</th>{admin && <th>{t('nw.col.actions')}</th>}</tr></thead>
            <tbody>{nodes?.map((n) => {
              const ck = checks[n.id];
              return (
              <tr key={n.id} className={n.disabled ? 'muted' : ''}>
                <td><strong>{n.id}</strong> <span className="mono xs muted">{n.endpoint}</span>{n.keyed && <span className="tag xs" title={t('nw.keyedHint')} style={{ marginLeft: 6 }}>{t('nw.keyed')}</span>}</td>
                <td>
                  {editing === n.id ? (
                    <form className="row" style={{ gap: 4, flexWrap: 'nowrap' }} onSubmit={(e) => { e.preventDefault(); setEditing(null); void nodeAct(() => api(`/nodes/${encodeURIComponent(n.id)}`, { org: orgDraft }, 'PATCH')); }}>
                      <input autoFocus value={orgDraft} onChange={(e) => setOrgDraft(e.target.value)} style={{ width: 120, height: 28 }} placeholder={t('nw.org')} />
                      <button className="btn sm">{t('common.save')}</button>
                    </form>
                  ) : <>{t(`nw.role.${n.role}`)}{n.org ? ` · ${n.org}` : ''}{admin && <button className="linkbtn xs" style={{ marginLeft: 6 }} onClick={() => { setEditing(n.id); setOrgDraft(n.org ?? ''); }} aria-label={t('nw.editOrg')}><Icon name="edit" size={12} /></button>}</>}
                </td>
                <td>{n.disabled ? <span className="tag off">{t('nw.disabled')}</span> : <span className={`tag ${n.status === 'online' ? 'ok' : n.status === 'busy' ? 'warn' : ''}`}>{t(`nw.status.${n.status}`)}</span>}</td>
                <td className="num" title={n.hosted.join('\n')}>{n.hosted.length}{n.catalog && <span className="xs muted" title={t('nw.catalogHint')}> · {t('nw.catalogN', { n: n.catalog.cards })}{n.catalog.rejected ? ` (−${n.catalog.rejected})` : ''}</span>}</td>
                <td className="small">
                  {ck === 'busy' ? <Spinner /> : ck ? (ck.ok ? <span className="ok-t">✓ {ck.latencyMs} ms{ck.skills != null ? ` · ${t('nw.skills', { n: ck.skills })}` : ''}</span> : <span className="bad-t" title={ck.error}>✗ {ck.error?.slice(0, 40)}</span>) : null}
                  <button className="linkbtn xs" style={{ marginLeft: 6 }} onClick={() => check(n.id)}>{t('nw.check')}</button>
                </td>
                {admin && (
                  <td>
                    <div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
                      <button className="btn sm ghost" title={n.disabled ? t('nw.enableHint') : t('nw.disableHint')} onClick={() => nodeAct(() => api(`/nodes/${encodeURIComponent(n.id)}`, { disabled: !n.disabled }, 'PATCH'))}><Icon name="power" size={13} />{n.disabled ? t('nw.enable') : t('nw.disable')}</button>
                      {n.catalog && <button className="btn sm ghost" title={t('nw.reloadHint')} onClick={() => nodeAct(async () => { const r = await api<{ cards: number }>(`/nodes/${encodeURIComponent(n.id)}/reload`, {}); setMsg({ kind: 'ok', text: t('nw.reloaded', { id: n.id, n: r.cards }) }); })}><Icon name="refresh" size={13} /></button>}
                      {n.role === 'peer' && <button className="btn sm ghost danger" title={t('nw.removeHint')} onClick={() => remove(n)}><Icon name="trash" size={13} /></button>}
                    </div>
                  </td>
                )}
              </tr>
              );
            })}</tbody>
          </table>
        </div>
        {admin && removed.length > 0 && (
          <div className="row small" style={{ gap: 6 }}>
            <span className="muted">{t('nw.removedList')}:</span>
            {removed.map((r) => <span key={r.id} className="tag off">{r.id} <button className="linkbtn xs" onClick={() => nodeAct(() => api(`/nodes/${encodeURIComponent(r.id)}/restore`, {}), t('nw.restored', { id: r.id }))}>{t('nw.restore')}</button></span>)}
          </div>
        )}
        <div className="cols">
          <form className="row" style={{ flex: '1 1 420px', alignItems: 'flex-end' }} onSubmit={onboard}>
            <label className="fld" style={{ flex: 2 }}><span className="l">{t('nw.endpoint')}</span><input className="mono" placeholder="http://host:8791" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} /></label>
            <label className="fld" style={{ flex: 1 }}><span className="l">{t('nw.org')}</span><input value={org} onChange={(e) => setOrg(e.target.value)} /></label>
            <button className="btn pri" disabled={!endpoint.trim()}>{t('nw.onboard')}</button>
          </form>
          <div className="row" style={{ flex: '1 1 320px', alignItems: 'flex-end' }}>
            <label className="fld" style={{ flex: 1 }}><span className="l">{t('nw.broadcast')}</span>
              <select value={bcast} onChange={(e) => setBcast(e.target.value)}>{[...cards.values()].map((c) => <option key={c.id} value={c.id}>{c.id} ({c.status})</option>)}</select>
            </label>
            <button className="btn" onClick={broadcast}>{t('nw.broadcast')}</button>
          </div>
        </div>
      </section>

      <section className="card pad-l stack">
        <h2>{t('oge.title')}</h2>
        <OgeConfig admin={admin} />
      </section>

      <section className="card pad-l stack">
        <h2>{t('autogis.title')}</h2>
        <AutogisConfig admin={admin} />
      </section>

      <section className="card pad-l stack">
        <h2>{t('agentcfg.sdg.title')}</h2>
        <AgentIntegrationConfig slot="sdg" admin={admin} />
      </section>

      <section className="card pad-l stack">
        <h2>{t('agentcfg.sat.title')}</h2>
        <AgentIntegrationConfig slot="satellite" admin={admin} />
      </section>

      {s && (
        <div className="cols">
          <section className="card pad-l stack" style={{ flex: '1 1 380px' }}>
            <h2>{t('nw.llm')}</h2>
            {llmView && <LlmConfig llm={s.llm} view={llmView} admin={admin} onChange={(r) => { setS({ ...s, llm: r.settings.llm }); setLlmView(r.llm); }} />}
            <div>
              {Toggle({ label: t('nw.llmOn'), checked: s.llm.enabled, onChange: (v) => save({ llm: { enabled: v } as any }) })}
              {Toggle({ label: t('nw.knownOnly'), checked: s.planning.knownCardsOnly, onChange: (v) => save({ planning: { knownCardsOnly: v } as any }) })}
              {Toggle({ label: t('nw.useKg'), checked: s.planning.useKg, onChange: (v) => save({ planning: { useKg: v } as any }) })}
              {Toggle({ label: t('nw.validate'), checked: s.planning.validateBeforeRun, onChange: (v) => save({ planning: { validateBeforeRun: v } as any }) })}
              {Toggle({ label: t('nw.ask'), hint: t('nw.askHint'), checked: s.planning.askBeforeAssume, onChange: (v) => save({ planning: { askBeforeAssume: v } as any }) })}
              {Toggle({ label: t('nw.fallbacks'), hint: t('nw.fallbacksHint'), checked: s.planning.fallbacks !== false, onChange: (v) => save({ planning: { fallbacks: v } as any }) })}
              {Toggle({ label: t('nw.replan'), hint: t('nw.replanHint'), checked: s.planning.replan !== false, onChange: (v) => save({ planning: { replan: v } as any }) })}
            </div>
          </section>
          <section className="card pad-l stack" style={{ flex: '1 1 380px' }}>
            <h2>{t('nw.map')}</h2>
            <label className="fld"><span className="l">{t('nw.mapService')}</span><select value={s.map.service} onChange={(e) => save({ map: { service: e.target.value } as any })}><option value="geolibre">GeoLibre</option><option value="custom">GeoMCP (custom)</option></select></label>
            <label className="fld"><span className="l">{t('nw.geomcp')}</span><input className="mono" value={s.map.geomcp} onChange={(e) => save({ map: { geomcp: e.target.value } as any })} /></label>
            <div className="grid2">
              <label className="fld"><span className="l">{t('nw.basemap')}</span><select value={s.map.basemap} onChange={(e) => save({ map: { basemap: e.target.value } as any })}><option value="osm">OSM</option></select></label>
              <label className="fld"><span className="l">CRS</span><select value={s.map.displayCrs} onChange={(e) => save({ map: { displayCrs: e.target.value } as any })}><option>EPSG:3857</option><option>EPSG:4326</option></select></label>
            </div>
            <h2 style={{ marginTop: 10 }}>{t('nw.locale')}</h2>
            <div>
              {Toggle({ label: t('nw.reply'), checked: s.locale.replyInInputLanguage, onChange: (v) => save({ locale: { replyInInputLanguage: v } as any }) })}
              {Toggle({ label: t('nw.crossLingual'), checked: s.locale.crossLingualSearch, onChange: (v) => save({ locale: { crossLingualSearch: v } as any }) })}
              {Toggle({ label: t('nw.fallback'), checked: s.locale.metadataFallback, onChange: (v) => save({ locale: { metadataFallback: v } as any }) })}
            </div>
          </section>
        </div>
      )}
    </>
  );
}
