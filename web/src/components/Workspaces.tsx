import { useEffect, useState } from 'react';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { Icon } from './Icon.tsx';

export interface Usage {
  plan: 'free' | 'pro' | 'team'; name: Record<string, string>; price: Record<string, string>;
  limits: Record<string, number>; used: { runsToday: number; jobs: number; storageMB: number; cloudWorkspaces: number; localWorkspaces: number };
  plans: Record<string, { name: Record<string, string>; price: Record<string, string>; limits: Record<string, number> }>;
}
export type MovePolicy = 'open' | 'ask' | 'stay';
interface WsResource { id: string; name: string; path?: string; kind: 'vector' | 'table'; cardId?: string; concept?: string; suggest?: string[]; features?: number; rows?: number; geometry?: string; problem?: string; license?: string; policy?: MovePolicy }
export interface WorkspaceView {
  id: string; projectId: string; kind: 'cloud' | 'local'; name: string; owner?: string; mine: boolean; main: boolean; createdAt: string;
  storageMB?: number; node?: { id: string; online: boolean; lastSeenS: number | null; revision?: number; connectedAt?: string } | null;
  folder?: string; host?: string; tokenHint?: string; resources?: WsResource[]; pending?: number; synced?: number;
  /** The connector on this computer runs the platform's operators: files that stay are computed there. */
  computes?: boolean;
  /** The owner lets this computer take part in the project's tasks until then. */
  lend?: { until: string } | null;
  /** Another member's computer that takes part: what it offers (cards), not its folder. */
  shared?: { id: string; cardId?: string; concept?: string; policy: MovePolicy }[];
}
const HOURS = [1, 8, 24, 168] as const;
const until = (iso: string) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** A meter: used of max, as a thin bar with the numbers beside it. */
export function Meter({ label, used, max, unit = '' }: { label: string; used: number; max: number; unit?: string }) {
  const f = max > 0 ? Math.min(1, used / max) : 0;
  return (
    <div className="meter">
      <div className="row between xs"><span>{label}</span><span className="mono">{used.toLocaleString()}{unit} / {max.toLocaleString()}{unit}</span></div>
      <div className="meter-bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={used}><span style={{ width: `${f * 100}%` }} className={f > 0.9 ? 'hot' : ''} /></div>
    </div>
  );
}

/** The account's plan and what it has used: runs today, storage, jobs at once, workspaces. */
export function PlanCard() {
  const { t, lang } = useI18n();
  const [u, setU] = useState<Usage | null>(null);
  useEffect(() => { api<Usage>('/me/usage').then(setU).catch(() => {}); }, []);
  if (!u) return null;
  const L = (o: Record<string, string>) => o[lang] ?? o.en;
  const rows: [string, (v: number) => string][] = [
    ['storageMB', (v) => (v >= 1024 ? `${v / 1024} GB` : `${v} MB`)], ['runsPerDay', String], ['concurrentJobs', String], ['parallelItems', String],
    ['retentionDays', (v) => (v ? t('plan.days', { n: v }) : t('plan.forever'))], ['cloudWorkspaces', String], ['localWorkspaces', String], ['uploadMB', (v) => `${v} MB`], ['projectMembers', String], ['communityNodes', String],
  ];
  return (
    <section className="card pad-l stack" aria-label={t('plan.title')}>
      <div className="row between">
        <div className="row"><h2>{t('plan.title')}</h2><span className="tag ok">{L(u.name)}</span><span className="small muted">{L(u.price)}</span></div>
      </div>
      <div className="meters">
        <Meter label={t('plan.runs')} used={u.used.runsToday} max={u.limits.runsPerDay} />
        <Meter label={t('plan.storage')} used={u.used.storageMB} max={u.limits.storageMB} unit=" MB" />
        <Meter label={t('plan.jobs')} used={u.used.jobs} max={u.limits.concurrentJobs} />
        <Meter label={t('plan.cloud')} used={u.used.cloudWorkspaces} max={u.limits.cloudWorkspaces} />
        <Meter label={t('plan.local')} used={u.used.localWorkspaces} max={u.limits.localWorkspaces} />
      </div>
      <details className="psettings">
        <summary className="small"><b>{t('plan.compare')}</b> <span className="muted">· {t('plan.note')}</span></summary>
        <table className="tbl" style={{ marginTop: 8 }}>
          <thead><tr><th />{Object.entries(u.plans).map(([k, p]) => <th key={k} className={k === u.plan ? 'cur' : ''}>{L(p.name)}<div className="xs muted">{L(p.price)}</div></th>)}</tr></thead>
          <tbody>{rows.map(([k, f]) => <tr key={k}><td>{t(`plan.l.${k}`)}</td>{Object.entries(u.plans).map(([pk, p]) => <td key={pk} className={`num ${pk === u.plan ? 'cur' : ''}`}>{f(p.limits[k])}</td>)}</tr>)}</tbody>
        </table>
      </details>
    </section>
  );
}

/** The command to start the connector, shown once with its token. */
export function ConnectCommand({ command, onClose }: { command: string; onClose: () => void }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div className="notice stack-s" role="status">
      <b>{t('ws.cmdTitle')}</b>
      <code className="cmd">{command}</code>
      <div className="row" style={{ gap: 6 }}>
        <button className="btn sm" onClick={() => { void navigator.clipboard?.writeText(command); setCopied(true); }}>{copied ? t('ws.copied') : t('ws.copy')}</button>
        <button className="btn sm ghost" onClick={onClose}>{t('common.close')}</button>
      </div>
      <span className="xs muted">{t('ws.cmdHint')}</span>
    </div>
  );
}

/** The project's workspaces: its main one and the signed-in user's own computers. */
export function WorkspacesPanel({ projectId, owner, editor, onError }: { projectId: string; owner: boolean; editor: boolean; onError: (m: string) => void }) {
  const { t } = useI18n();
  const [list, setList] = useState<WorkspaceView[]>([]);
  const [cmd, setCmd] = useState<string | null>(null);
  const load = () => api<{ workspaces: WorkspaceView[] }>(`/projects/${projectId}/workspaces`).then((r) => setList(r.workspaces)).catch((e) => onError(e.message));
  useEffect(() => { void load(); const i = setInterval(load, 20_000); return () => clearInterval(i); }, [projectId]);
  const act = (f: () => Promise<unknown>) => f().then(load).catch((e) => onError((e as Error).message));
  const add = (kind: 'cloud' | 'local') => act(async () => { const r = await api<{ command?: string }>(`/projects/${projectId}/workspaces`, { kind }); if (r.command) setCmd(r.command); });
  return (
    <div className="stack-s ws-panel">
      <div className="row between">
        <b className="small">{t('ws.title')}</b>
        <div className="row" style={{ gap: 6 }}>
          {owner && !list.some((w) => w.kind === 'cloud') && <button className="btn sm ghost" onClick={() => add('cloud')}><Icon name="plus" size={12} />{t('ws.addCloud')}</button>}
          {editor && !list.some((w) => w.kind === 'local' && w.mine) && <button className="btn sm ghost" onClick={() => add('local')}><Icon name="plus" size={12} />{t('ws.addLocal')}</button>}
        </div>
      </div>
      {cmd && <ConnectCommand command={cmd} onClose={() => setCmd(null)} />}
      {!list.length && <p className="xs muted">{t('ws.none')}</p>}
      {list.map((w) => <WorkspaceRow key={w.id} w={w} owner={owner} onCmd={setCmd} act={act} />)}
      <Guests projectId={projectId} editor={editor} onError={onError} />
      <Approvals onError={onError} />
    </div>
  );
}

function WorkspaceRow({ w, owner, onCmd, act }: { w: WorkspaceView; owner: boolean; onCmd: (c: string) => void; act: (f: () => Promise<unknown>) => void }) {
  const { t } = useI18n();
  const [other, setOther] = useState<Record<string, string>>({});
  const state = w.kind === 'cloud' ? 'ok' : w.node?.online ? 'ok' : w.node?.lastSeenS == null ? 'idle' : 'off';
  const ago = (s: number) => (s < 90 ? t('ws.secs', { n: s }) : s < 5400 ? t('ws.mins', { n: Math.round(s / 60) }) : t('ws.hours', { n: Math.round(s / 3600) }));
  return (
    <div className="ws-row">
      <div className="row between">
        <div className="row" style={{ gap: 8 }}>
          <span className={`dot ${state}`} aria-hidden="true" />
          <Icon name={w.kind === 'cloud' ? 'globe' : 'folder'} size={14} />
          <b>{w.kind === 'cloud' ? t('ws.cloud') : w.mine ? t('ws.local') : t('ws.localOf', { who: w.owner ?? '?' })}</b>
          <span className="small muted">{w.name}</span>
          {w.main && <span className="tag">{t('ws.main')}</span>}
          <span className="xs muted">
            {w.kind === 'cloud' ? t('ws.storage', { mb: w.storageMB ?? 0 })
              : w.node?.online ? `${t('ws.online')} · ${ago(w.node.lastSeenS ?? 0)}${w.host ? ` · ${w.host}` : ''}`
              : w.node?.lastSeenS == null ? t('ws.never') : `${t('ws.offline')} · ${ago(w.node.lastSeenS)}`}
          </span>
        </div>
        <div className="row" style={{ gap: 4 }}>
          {w.mine && w.kind === 'local' && <button className="btn xs ghost" onClick={() => act(async () => { const r = await api<{ command: string }>(`/workspaces/${w.id}/token`, {}); onCmd(r.command); })}>{t('ws.token')}</button>}
          {owner && !w.main && (w.kind === 'cloud' || w.mine) && <button className="btn xs ghost" onClick={() => act(() => api(`/workspaces/${w.id}/main`, {}))}>{t('ws.makeMain')}</button>}
          {w.mine && <button className="btn xs danger" onClick={() => { if (confirm(t('ws.confirmRemove', { name: w.name }))) act(() => api(`/workspaces/${w.id}`, undefined, 'DELETE')); }}>{t('ws.remove')}</button>}
        </div>
      </div>
      {w.mine && w.kind === 'local' && (
        <div className="stack-s ws-detail">
          {w.folder && <span className="xs muted mono">{w.folder} · {t('ws.synced', { n: w.synced ?? 0, p: w.pending ?? 0 })}</span>}
          <span className="xs muted">{t('ws.private')}</span>
          {w.node?.online && <span className={`xs ${w.computes ? 'muted' : 'bad'}`}>{t(w.computes ? 'ws.computes' : 'ws.noCompute')}</span>}
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <label className="xs" htmlFor={`lend-${w.id}`}><b>{t('ws.lend')}</b></label>
            <select id={`lend-${w.id}`} className="xs" style={{ width: 'auto' }} value="" onChange={(e) => { if (e.target.value !== '') act(() => api(`/workspaces/${w.id}/lend`, { hours: Number(e.target.value) }, 'PUT')); }}>
              <option value="">{w.lend ? t('ws.lendUntil', { when: until(w.lend.until) }) : t('ws.lendOff')}</option>
              {HOURS.map((h) => <option key={h} value={h}>{t(`gst.h.${h}`)}</option>)}
              {w.lend && <option value={0}>{t('ws.lendEnd')}</option>}
            </select>
            <span className="xs muted">{t(w.lend ? 'ws.lendOnNote' : 'ws.lendNote')}</span>
          </div>
          {!!w.resources?.length && (
            <table className="tbl xs">
              <thead><tr><th>{t('ws.file')}</th><th>{t('ws.size')}</th><th>{t('ws.what')}</th><th>{t('ws.move')}</th><th /></tr></thead>
              <tbody>{w.resources.map((r) => (
                <tr key={r.id}>
                  <td className="mono">{r.path ?? r.name}</td>
                  <td>{r.problem ? <span className="bad">{r.problem}</span> : r.kind === 'table' ? t('ws.rows', { n: r.rows ?? 0 }) : t('ws.features', { n: r.features ?? 0, g: r.geometry ?? '' })}</td>
                  <td>{!r.problem && (
                    <div className="row" style={{ gap: 4 }}>
                      <select aria-label={t('ws.what')} value={r.concept ?? ''} onChange={(e) => { if (e.target.value === '__other') return setOther({ ...other, [r.id]: '' }); act(() => api(`/workspaces/${w.id}/concepts`, { resource: r.id, concept: e.target.value || null }, 'PUT')); }}>
                        <option value="">{t('ws.choose')}</option>
                        {[...new Set([...(r.concept ? [r.concept] : []), ...(r.suggest ?? [])])].map((c) => <option key={c} value={c}>{c}</option>)}
                        <option value="__other">{t('ws.otherConcept')}</option>
                      </select>
                      {other[r.id] !== undefined && <form onSubmit={(e) => { e.preventDefault(); act(() => api(`/workspaces/${w.id}/concepts`, { resource: r.id, concept: other[r.id] }, 'PUT')); }}><input className="xs" style={{ width: 150 }} placeholder="facility.school" value={other[r.id]} onChange={(e) => setOther({ ...other, [r.id]: e.target.value })} /></form>}
                    </div>
                  )}</td>
                  <td>{!r.problem && (
                    <select aria-label={`${t('ws.move')}: ${r.path ?? r.name}`} value={r.policy ?? 'stay'} onChange={(e) => act(() => api(`/workspaces/${w.id}/movement`, { resource: r.id, policy: e.target.value }, 'PUT'))}>
                      {(['stay', 'ask', 'open'] as const).map((p) => <option key={p} value={p}>{t(`ws.move.${p}`)}</option>)}
                    </select>
                  )}</td>
                  <td>{r.cardId ? <span className="tag ok">{t('ws.usable')}</span> : !r.problem && <span className="tag">{t('ws.notUsable')}</span>}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </div>
      )}
      {!w.mine && w.kind === 'local' && w.lend && (
        <div className="stack-s ws-detail">
          <span className="xs muted">{t('ws.lentBy', { who: w.owner ?? '?', when: until(w.lend.until) })} {t(w.computes ? 'ws.lentComputes' : 'ws.lentNoCompute')}</span>
          {!!w.shared?.length && (
            <table className="tbl xs">
              <thead><tr><th>{t('ws.card')}</th><th>{t('ws.what')}</th><th>{t('ws.move')}</th></tr></thead>
              <tbody>{w.shared.map((r) => <tr key={r.id}><td className="mono">{r.cardId}</td><td>{r.concept}</td><td>{t(`ws.move.${r.policy}`)}</td></tr>)}</tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}

interface GuestCheck { name: string; ok: boolean; required: boolean; detail: string }
interface GuestView { id: string; endpoint: string; by: string; at: string; until: string; cards: number; data: number; operators: number; rejected: number; checks: GuestCheck[]; online: boolean; keyed: boolean; mayRemove: boolean }
interface Checked { node: string | null; ok: boolean; checks: GuestCheck[]; cards: number; data: number; operators: number; rejected: string[] }
/** Guest GeoNodes: any node that speaks GeoMCP takes part in this project for a limited time, after a protocol check. */
export function Guests({ projectId, editor, onError }: { projectId: string; editor: boolean; onError: (m: string) => void }) {
  const { t } = useI18n();
  const [list, setList] = useState<GuestView[]>([]);
  const [open, setOpen] = useState(false);
  const [endpoint, setEndpoint] = useState('');
  const [key, setKey] = useState('');
  const [hours, setHours] = useState<number>(8);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [busy, setBusy] = useState<'check' | 'join' | null>(null);
  const load = () => api<{ guests: GuestView[] }>('/guests').then((r) => setList(r.guests)).catch(() => {});
  useEffect(() => { void load(); const i = setInterval(load, 60_000); return () => clearInterval(i); }, [projectId]);
  const body = () => ({ endpoint: endpoint.trim(), ...(key.trim() ? { key: key.trim() } : {}) });
  const check = async () => {
    setBusy('check'); setChecked(null);
    try { setChecked(await api<Checked>('/guests/check', body())); } catch (e) { onError((e as Error).message); } finally { setBusy(null); }
  };
  const join = async () => {
    setBusy('join');
    try { await api('/guests', { ...body(), hours }); setOpen(false); setEndpoint(''); setKey(''); setChecked(null); await load(); } catch (e) { onError((e as Error).message); } finally { setBusy(null); }
  };
  if (!editor && !list.length) return null;
  return (
    <div className="stack-s">
      <div className="row between">
        <span className="small"><b>{t('gst.title')}</b> <span className="muted">· {t('gst.note')}</span></span>
        {editor && !open && <button className="btn sm ghost" onClick={() => setOpen(true)}><Icon name="plus" size={12} />{t('gst.add')}</button>}
      </div>
      {open && (
        <form className="ws-row" onSubmit={(e) => { e.preventDefault(); void check(); }}>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <input className="xs" style={{ width: 230 }} aria-label={t('gst.endpoint')} placeholder="http://100.64.0.2:8881" value={endpoint} onChange={(e) => { setEndpoint(e.target.value); setChecked(null); }} required />
            <input className="xs" style={{ width: 190 }} type="password" autoComplete="off" aria-label={t('gst.key')} placeholder={t('gst.key')} value={key} onChange={(e) => { setKey(e.target.value); setChecked(null); }} />
            <button className="btn sm" type="submit" disabled={!!busy || !endpoint.trim()}>{busy === 'check' ? t('gst.checking') : t('gst.check')}</button>
            <button className="btn sm ghost" type="button" onClick={() => { setOpen(false); setChecked(null); }}>{t('common.close')}</button>
          </div>
          <span className="xs muted">{t('gst.hint')}</span>
          {checked && (
            <div className="stack-s">
              <ul className="gst-checks xs">
                {checked.checks.map((c) => <li key={c.name} className={c.ok ? 'ok' : c.required ? 'bad' : 'muted'}><span aria-hidden="true">{c.ok ? '✓' : c.required ? '✗' : '–'}</span> <b>{t(`gst.c.${c.name}`)}</b> · {c.detail}</li>)}
              </ul>
              {checked.ok ? (
                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  <span className="xs">{t('gst.offers', { node: checked.node ?? '', data: checked.data, ops: checked.operators })}</span>
                  <select className="xs" style={{ width: 'auto' }} aria-label={t('gst.stay')} value={hours} onChange={(e) => setHours(Number(e.target.value))}>{HOURS.map((h) => <option key={h} value={h}>{t(`gst.h.${h}`)}</option>)}</select>
                  <button className="btn sm pri" type="button" disabled={!!busy} onClick={() => void join()}>{t('gst.join')}</button>
                </div>
              ) : <span className="xs bad">{t('gst.notOk')}</span>}
            </div>
          )}
        </form>
      )}
      {list.map((g) => (
        <div className="ws-row" key={g.id}>
          <div className="row between">
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <span className={`dot ${g.online ? 'ok' : 'off'}`} aria-hidden="true" />
              <Icon name="globe" size={14} />
              <b>{g.id}</b>
              <span className="small muted mono">{g.endpoint}</span>
              <span className="xs muted">{t('gst.row', { data: g.data, ops: g.operators, who: g.by, when: until(g.until) })}{g.online ? '' : ` · ${t('ws.offline')}`}</span>
            </div>
            {g.mayRemove && (
              <div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
                <select className="xs" style={{ width: 'auto' }} aria-label={t('gst.extend')} value="" onChange={(e) => { if (e.target.value) void api(`/guests/${encodeURIComponent(g.id)}`, { hours: Number(e.target.value) }, 'PUT').then(load).catch((er) => onError((er as Error).message)); }}>
                  <option value="">{t('gst.extend')}</option>
                  {HOURS.map((h) => <option key={h} value={h}>{t(`gst.h.${h}`)}</option>)}
                </select>
                <button className="btn xs danger" onClick={() => { if (confirm(t('gst.confirmRemove', { name: g.id }))) void api(`/guests/${encodeURIComponent(g.id)}`, undefined, 'DELETE').then(load).catch((er) => onError((er as Error).message)); }}>{t('ws.remove')}</button>
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

interface GrantView { id: string; cardId: string; card: Record<string, string>; to: string; toName: string; scope: 'once' | 'project' | 'always'; project?: string; byName: string; at: string; uses: { runId: string; at: string }[]; active: boolean; revokedAt?: string }
/** The moves you approved for data that asks first: which data may go to which node, for how long; revoke any. */
export function Approvals({ onError }: { onError: (m: string) => void }) {
  const { t, pick } = useI18n();
  const [list, setList] = useState<GrantView[]>([]);
  const load = () => api<{ grants: GrantView[] }>('/movement/grants').then((r) => setList(r.grants)).catch(() => {});
  useEffect(() => { void load(); }, []);
  if (!list.length) return null;
  return (
    <details className="psettings" open={list.some((g) => g.active)}>
      <summary className="small"><b>{t('mv.approvals')}</b> <span className="muted">· {t('mv.approvalsNote')}</span></summary>
      <table className="tbl xs" style={{ marginTop: 6 }}>
        <thead><tr><th>{t('mv.data')}</th><th>{t('mv.to')}</th><th>{t('mv.scope')}</th><th>{t('mv.used')}</th><th /></tr></thead>
        <tbody>{list.map((g) => (
          <tr key={g.id} className={g.active ? '' : 'muted'}>
            <td>{pick(g.card as never).text || g.cardId}</td>
            <td className="mono">{g.toName}</td>
            <td>{t(`mv.scope.${g.scope}`)}{g.project ? ` · ${g.project}` : ''} · {g.byName}, {g.at.slice(0, 10)}</td>
            <td>{g.uses.length}</td>
            <td>{g.active
              ? <button className="btn xs danger" onClick={() => api(`/movement/grants/${g.id}`, undefined, 'DELETE').then(load).catch((e) => onError((e as Error).message))}>{t('mv.revoke')}</button>
              : <span className="tag">{g.revokedAt ? t('mv.revoked') : t('mv.spent')}</span>}</td>
          </tr>
        ))}</tbody>
      </table>
    </details>
  );
}
