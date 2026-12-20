import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { href } from '../lib/router.ts';
import { invalidateCards } from '../lib/data.ts';
import { Icon } from './Icon.tsx';
import { ConnectCommand } from './Workspaces.tsx';
import { stamp } from '../lib/time';

type L = Record<string, string>;
interface Check { name: string; ok: boolean; required?: boolean; detail: string }
/** What everyone may know about an admitted node. */
export interface PublicNode {
  id: string; name: string; about?: string; status: 'new' | 'connected' | 'review' | 'admitted' | 'suspended'; online: boolean;
  provider: { name: string; org?: string; kind?: string; site?: string };
  cards: { total: number; data: number; operators: number }; carries: number;
  capacity: { cpu?: number; memGB?: number; gpu?: string; platform?: string; concurrency?: number };
  relay: boolean; uptime7: number | null; uptime30: number | null; served: number; admittedAt?: string; createdAt: string;
}
/** What its owner and whoever decides about admission see. */
interface OwnerNode extends PublicNode {
  ownerId: string; owner: string; endpoint?: string; tokenHint: string; keyed: boolean;
  checks: Check[]; checkedAt?: string; problem?: string; rejected: string[];
  carried: string[]; libraryOk: boolean; library?: string; preferOwn: boolean;
  lastSeen?: string; version?: string; host?: string; revision?: number; servedAll: number;
  changed?: { at: string; added: string[] };
  admission?: { requestedAt?: string; note?: string; decidedAt?: string; byName?: string; decision?: string; reason?: string; admittedAt?: string };
  health: { day: string; ok: number; total: number }[];
  plan: L;
}
interface Mine {
  mine: OwnerNode[]; limit: number; used: number; pending: number; library: string; relayMaxMB: number;
  rules: { admitted: number; uptime: number; served: number; servedCap: number; healthy: { minChecks: number; ratio: number; graceDays: number } };
}

const when = (iso?: string) => stamp(iso);
const TONE: Record<PublicNode['status'], string> = { new: '', connected: 'outline', review: 'warn', admitted: 'ok', suspended: 'bad' };

function StatusTags({ n }: { n: PublicNode }) {
  const { t } = useI18n();
  return (
    <span className="row" style={{ gap: 6 }}>
      <span className={`tag ${TONE[n.status]}`}>{t(`nd.status.${n.status}`)}</span>
      {n.status !== 'new' && <span className="row xs" style={{ gap: 5 }}><span className={`dot ${n.online ? 'ok' : 'off'}`} aria-hidden="true" />{n.online ? t('nd.online') : t('nd.offline')}</span>}
      {n.relay && <span className="tag outline" title={t('nd.relayHint')}>{t('nd.relay')}</span>}
    </span>
  );
}
function capacityText(c: PublicNode['capacity'], t: (k: string, v?: Record<string, string | number>) => string) {
  const parts = [c.cpu ? t('nd.cpu', { n: c.cpu }) : '', c.memGB ? `${c.memGB} GB` : '', c.gpu ?? '', c.concurrency ? t('nd.atOnce', { n: c.concurrency }) : ''].filter(Boolean);
  return parts.length ? parts.join(' · ') : '—';
}
function offersText(n: PublicNode, t: (k: string, v?: Record<string, string | number>) => string) {
  const parts = [n.cards.data ? t('nd.nData', { n: n.cards.data }) : '', n.cards.operators ? t('nd.nOps', { n: n.cards.operators }) : '', n.carries ? t('nd.nCarried', { n: n.carries }) : ''].filter(Boolean);
  return parts.length ? parts.join(' · ') : t('nd.nothingYet');
}
const pct = (v: number | null) => (v === null ? '—' : `${v.toLocaleString(undefined, { maximumFractionDigits: 1 })} %`);

/**
 * A node's health over the last 30 days as the server observed it: one bar per day, as tall as the share of checks
 * that passed. A day that counts as healthy wears the accent; the figures beside it say the same in words.
 */
function Health({ n, healthy }: { n: OwnerNode; healthy: Mine['rules']['healthy'] }) {
  const { t } = useI18n();
  if (!n.health.length) return <span className="xs muted">{t('nd.noHealth')}</span>;
  return (
    <div className="row" style={{ gap: 12, alignItems: 'flex-end' }}>
      <div className="health" role="img" aria-label={t('nd.healthAria', { d7: pct(n.uptime7), d30: pct(n.uptime30) })}>
        {n.health.map((h) => {
          const r = h.total ? h.ok / h.total : 0;
          const good = h.total >= healthy.minChecks && r >= healthy.ratio;
          return <i key={h.day} className={good ? 'good' : ''} style={{ height: `${Math.max(8, Math.round(r * 100))}%` }} title={`${h.day}: ${h.ok}/${h.total} (${Math.round(r * 100)} %)${good ? ` · ${t('nd.healthyDay')}` : ''}`} />;
        })}
      </div>
      <span className="xs muted">{t('nd.uptime', { d7: pct(n.uptime7), d30: pct(n.uptime30) })}</span>
    </div>
  );
}

function Checks({ n }: { n: OwnerNode }) {
  const { t } = useI18n();
  if (!n.checks.length && !n.rejected.length) return null;
  return (
    <details className="psettings">
      <summary className="small"><b>{t('nd.checks')}</b> <span className="xs muted">{when(n.checkedAt)}</span></summary>
      <ul className="checks-list" style={{ marginTop: 8 }}>
        {n.checks.map((c) => <li key={c.name}><span className={c.ok ? 'ok-t' : c.required === false ? 'muted' : 'bad-t'} aria-hidden="true">{c.ok ? '✓' : c.required === false ? '–' : '✗'}</span><span className="mono">{c.name}</span><span>{c.detail}</span></li>)}
      </ul>
      {n.rejected.length > 0 && <><p className="small" style={{ marginTop: 8 }}><b>{t('nd.rejected', { n: n.rejected.length })}</b></p><ul className="small muted" style={{ margin: 0, paddingLeft: 18 }}>{n.rejected.map((r) => <li key={r}>{r}</li>)}</ul></>}
    </details>
  );
}

function Facts({ n, staff }: { n: OwnerNode; staff?: boolean }) {
  const { t } = useI18n();
  const rows: [string, ReactNode][] = [
    [t('nd.offers'), <>{offersText(n, t)}{n.cards.total > 0 && <> · <a href={href('market', 'all', n.id)}>{t('nd.seeCards')}</a></>}</>],
    [t('nd.capacity'), capacityText(n.capacity, t)],
    [t('nd.address'), n.relay ? t('nd.viaRelay') : n.endpoint ? <span className="mono">{n.endpoint}</span> : '—'],
    [t('nd.lastSeen'), when(n.lastSeen)],
    [t('nd.served'), t('nd.servedN', { others: n.served.toLocaleString(), all: n.servedAll.toLocaleString() })],
  ];
  if (staff) rows.unshift([t('nd.provider'), <>{n.owner}{n.provider.org ? ` · ${n.provider.org}` : ''}{n.provider.kind && <span className="tag outline" style={{ marginLeft: 6 }}>{t(`acct.kind.${n.provider.kind}`)}</span>}</>]);
  return <dl className="kvs">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
}

/** The signed-in person's own GeoNodes: register one, connect it, ask for admission, withdraw it. */
export function MyNodes({ onError, membership }: { onError: (m: string) => void; membership: string }) {
  const { t, lang } = useI18n();
  const [d, setD] = useState<Mine | null>(null);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ id: '', name: '', about: '' });
  const [cmd, setCmd] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const load = () => api<Mine>('/community/nodes').then(setD).catch((e) => onError((e as Error).message));
  useEffect(() => { void load(); }, [membership]);
  // A node that was just started connects within seconds: look again while one is waiting.
  useEffect(() => {
    if (!d?.mine.some((n) => n.status === 'new' || !n.online)) return;
    const h = setInterval(() => { void load(); }, 5000);
    return () => clearInterval(h);
  }, [d]);
  if (!d) return null;
  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    try { await fn(); invalidateCards(); await load(); } catch (e) { onError((e as Error).message); } finally { setBusy(''); }
  };
  const idOk = /^[a-z][a-z0-9-]{2,23}$/.test(form.id) && !form.id.endsWith('-') && !form.id.includes('--');
  const create = (e: FormEvent) => {
    e.preventDefault();
    void act('new', async () => {
      const r = await api<{ token: string; command: string }>('/community/nodes', form);
      setCmd(r.command); setAdding(false); setForm({ id: '', name: '', about: '' });
    });
  };
  const full = d.used >= d.limit;
  return (
    <section className="card pad-l stack" aria-label={t('nd.mine')}>
      <div className="row between">
        <div><h2>{t('nd.mine')} <span className="count">{d.used} / {d.limit}</span></h2><p className="small muted">{t('nd.mineHint')}</p></div>
        {!adding && <button className="btn sm" disabled={full} title={full ? t('nd.limit', { n: d.limit }) : undefined} onClick={() => setAdding(true)}><Icon name="plus" size={13} />{t('nd.new')}</button>}
      </div>
      {d.mine.length === 0 && !adding && (
        <div className="steps3">
          <div><b>{t('nd.s1')}</b><br /><span className="muted">{t('nd.s1t')}</span><code className="cmd" style={{ display: 'block', marginTop: 6 }}>python geonode/kit.py init ./my-node</code></div>
          <div><b>{t('nd.s2')}</b><br /><span className="muted">{t('nd.s2t')}</span></div>
          <div><b>{t('nd.s3')}</b><br /><span className="muted">{t('nd.s3t', { pts: d.rules.admitted })}</span></div>
        </div>
      )}
      {full && !adding && d.mine.length > 0 && <p className="xs muted">{t('nd.limit', { n: d.limit })} <a href={href('account', 'membership')}>{t('hub.planLink')}</a></p>}
      {adding && (
        <form className="stack-s" onSubmit={create}>
          <div className="grid2">
            <label className="fld"><span className="l">{t('nd.id')}</span><input className="mono" autoFocus required value={form.id} maxLength={24} placeholder="my-lab" aria-invalid={form.id !== '' && !idOk} onChange={(e) => setForm({ ...form, id: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') })} /><span className="xs muted">{t('nd.idHint', { id: form.id || 'my-lab' })}</span></label>
            <label className="fld"><span className="l">{t('nd.name')}</span><input value={form.name} maxLength={80} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder={t('nd.namePh')} /></label>
          </div>
          <label className="fld"><span className="l">{t('nd.about')}</span><input value={form.about} maxLength={400} onChange={(e) => setForm({ ...form, about: e.target.value })} placeholder={t('nd.aboutPh')} /></label>
          <div className="row" style={{ gap: 6 }}>
            <button className="btn pri sm" disabled={!idOk || busy === 'new'}>{t('nd.create')}</button>
            <button type="button" className="btn sm ghost" onClick={() => setAdding(false)}>{t('common.cancel')}</button>
          </div>
        </form>
      )}
      {cmd && <ConnectCommand command={cmd} onClose={() => setCmd(null)} />}
      {d.mine.map((n) => (
        <article key={n.id} className="nodecard stack-s" aria-label={n.name}>
          <div className="row between">
            <div><b>{n.name}</b> <span className="mono xs muted">{n.id}</span>{n.about && <div className="small muted">{n.about}</div>}</div>
            <StatusTags n={n} />
          </div>
          {n.status === 'new' && <div className="notice">{t('nd.notConnected', { hint: n.tokenHint })}</div>}
          {n.problem && <div className="notice warn" role="status"><span><b>{t('nd.problem')}</b> {n.problem}</span></div>}
          {n.status === 'review' && <div className="notice">{t('nd.inReview', { at: when(n.admission?.requestedAt) })}</div>}
          {n.status === 'suspended' && <div className="notice bad"><span><b>{t('nd.suspended')}</b> {n.admission?.reason}</span></div>}
          {n.status === 'connected' && n.admission?.decision === 'decline' && <div className="notice warn"><span><b>{t('nd.declined')}</b> {n.admission.reason}</span></div>}
          {n.status === 'admitted' && <p className="small"><Icon name="star" size={13} /> {n.online ? t('nd.givesPlan', { plan: n.plan[lang] ?? n.plan.en }) : t('nd.givesPlanGrace', { plan: n.plan[lang] ?? n.plan.en, days: d.rules.healthy.graceDays })}</p>}
          {n.carried.length > 0 && !n.libraryOk && <div className="notice warn"><span>{t('nd.libraryOld', { mine: n.library ?? '?', theirs: d.library })}</span></div>}
          {n.status !== 'new' && <Facts n={n} />}
          {n.status !== 'new' && <Health n={n} healthy={d.rules.healthy} />}
          <Checks n={n} />
          {asking === n.id && (
            <form className="stack-s" onSubmit={(e) => { e.preventDefault(); void act(`ask:${n.id}`, async () => { await api(`/community/nodes/${n.id}/submit`, { note }); setAsking(null); setNote(''); }); }}>
              <label className="fld"><span className="l">{t('nd.askNote')}</span><textarea rows={2} value={note} maxLength={400} onChange={(e) => setNote(e.target.value)} placeholder={t('nd.askNotePh')} /></label>
              <div className="row" style={{ gap: 6 }}><button className="btn pri sm" disabled={busy === `ask:${n.id}`}>{t('nd.ask')}</button><button type="button" className="btn sm ghost" onClick={() => setAsking(null)}>{t('common.cancel')}</button></div>
            </form>
          )}
          <div className="row" style={{ gap: 6 }}>
            {n.status === 'connected' && asking !== n.id && <button className="btn pri sm" disabled={!n.online} title={n.online ? undefined : t('nd.askOffline')} onClick={() => setAsking(n.id)}><Icon name="reviews" size={13} />{t('nd.ask')}</button>}
            {n.status !== 'new' && <button className="btn sm" disabled={busy === `chk:${n.id}`} onClick={() => act(`chk:${n.id}`, () => api(`/community/nodes/${n.id}/check`, {}))}>{t('nd.check')}</button>}
            <button className="btn sm ghost" onClick={() => { if (n.status === 'new' || confirm(t('nd.tokenConfirm'))) void act(`tok:${n.id}`, async () => { const r = await api<{ command: string }>(`/community/nodes/${n.id}/token`, {}); setCmd(r.command); }); }}><Icon name="key" size={13} />{t('nd.token')}</button>
            {n.carried.length > 0 && (
              <label className="row xs" style={{ gap: 6, marginLeft: 4 }} title={t('nd.preferHint')}>
                <input type="checkbox" checked={n.preferOwn} onChange={(e) => act(`own:${n.id}`, () => api(`/community/nodes/${n.id}`, { preferOwn: e.target.checked }, 'PATCH'))} />{t('nd.prefer')}
              </label>
            )}
            <span className="grow" />
            <button className="btn sm ghost danger" onClick={() => { if (confirm(t('nd.withdrawConfirm', { id: n.id, n: n.cards.total }))) void act(`del:${n.id}`, () => api(`/community/nodes/${n.id}`, undefined, 'DELETE')); }}>{t('nd.withdraw')}</button>
          </div>
        </article>
      ))}
    </section>
  );
}

/** For reviewers and administrators: nodes waiting for admission first, then every other community node. */
export function NodeAdmission({ onOk, onError }: { onOk: (m: string) => void; onError: (m: string) => void }) {
  const { t } = useI18n();
  const [d, setD] = useState<{ nodes: OwnerNode[]; rules: Mine['rules'] } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState('');
  const load = () => api<{ nodes: OwnerNode[]; rules: Mine['rules'] }>('/community/review').then((r) => { setD(r); setOpen((o) => o ?? r.nodes.find((n) => n.status === 'review')?.id ?? null); }).catch((e) => onError((e as Error).message));
  useEffect(() => { void load(); }, []);
  if (!d) return null;
  const decide = async (n: OwnerNode, decision: 'admit' | 'decline' | 'suspend' | 'resume') => {
    if ((decision === 'decline' || decision === 'suspend') && !reason.trim()) return onError(t('nd.reasonNeeded'));
    setBusy(n.id);
    try {
      await api(`/community/nodes/${n.id}/decision`, { decision, reason });
      setReason(''); invalidateCards(); onOk(t(`nd.did.${decision}`, { id: n.id })); await load();
    } catch (e) { onError((e as Error).message); } finally { setBusy(''); }
  };
  const act = async (n: OwnerNode, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(n.id);
    try { await fn(); if (ok) onOk(ok); invalidateCards(); await load(); } catch (e) { onError((e as Error).message); } finally { setBusy(''); }
  };
  const waiting = d.nodes.filter((n) => n.status === 'review').length;
  return (
    <section className="card pad-l stack" aria-label={t('nd.admission')}>
      <div><h2>{t('nd.admission')} <span className="count">{waiting}</span></h2><p className="small muted">{t('nd.admissionHint')}</p></div>
      {d.nodes.length === 0 ? <p className="small muted">{t('nd.none')}</p> : (
        <div style={{ overflowX: 'auto' }}>
          <table className="tbl" style={{ minWidth: 760 }}>
            <thead><tr><th>{t('nd.c.node')}</th><th>{t('nd.provider')}</th><th>{t('nd.c.state')}</th><th>{t('nd.offers')}</th><th className="num">{t('nd.c.uptime')}</th><th className="num">{t('nd.c.served')}</th><th /></tr></thead>
            <tbody>{d.nodes.map((n) => (
              <NodeRows key={n.id} n={n} open={open === n.id} onToggle={() => { setOpen(open === n.id ? null : n.id); setReason(''); }}>
                <div className="manage">
                  {n.about && <p className="small">{n.about}</p>}
                  {n.admission?.note && <p className="small"><b>{t('nd.theirNote')}</b> {n.admission.note}</p>}
                  {n.admission?.decision && <p className="xs muted">{t('nd.lastDecision', { what: t(`nd.decision.${n.admission.decision}`), by: n.admission.byName ?? '—', at: when(n.admission.decidedAt) })}{n.admission.reason ? ` — ${n.admission.reason}` : ''}</p>}
                  {n.changed && (
                    <div className="notice warn"><span><b>{t('nd.changed', { n: n.changed.added.length, at: when(n.changed.at) })}</b> <span className="mono xs">{n.changed.added.slice(0, 6).join(', ')}{n.changed.added.length > 6 ? ' …' : ''}</span></span>
                      <button className="btn sm" disabled={busy === n.id} onClick={() => act(n, () => api(`/community/nodes/${n.id}/ack`, {}))}>{t('nd.looked')}</button></div>
                  )}
                  {n.problem && <div className="notice warn"><span><b>{t('nd.problem')}</b> {n.problem}</span></div>}
                  <Facts n={n} staff />
                  <Health n={n} healthy={d.rules.healthy} />
                  <Checks n={n} />
                  {(n.status === 'review' || n.status === 'admitted') && (
                    <label className="fld"><span className="l">{n.status === 'review' ? t('nd.reasonDecline') : t('nd.reasonSuspend')}</span><input value={reason} maxLength={400} onChange={(e) => setReason(e.target.value)} /></label>
                  )}
                  <div className="row" style={{ gap: 6 }}>
                    {n.status === 'review' && <><button className="btn pri sm" disabled={busy === n.id || !n.online} title={n.online ? undefined : t('nd.admitOffline')} onClick={() => decide(n, 'admit')}>{t('nd.admit')}</button><button className="btn sm" disabled={busy === n.id} onClick={() => decide(n, 'decline')}>{t('nd.decline')}</button></>}
                    {n.status === 'admitted' && <button className="btn sm danger" disabled={busy === n.id} onClick={() => decide(n, 'suspend')}>{t('nd.suspend')}</button>}
                    {n.status === 'suspended' && <button className="btn pri sm" disabled={busy === n.id} onClick={() => decide(n, 'resume')}>{t('nd.resume')}</button>}
                    {n.status !== 'new' && <button className="btn sm" disabled={busy === n.id} onClick={() => act(n, () => api(`/community/nodes/${n.id}/check`, {}))}>{t('nd.check')}</button>}
                    <span className="grow" />
                    <button className="btn sm ghost danger" disabled={busy === n.id} onClick={() => { if (confirm(t('nd.withdrawConfirm', { id: n.id, n: n.cards.total }))) void act(n, () => api(`/community/nodes/${n.id}`, undefined, 'DELETE'), t('nd.withdrawn', { id: n.id })); }}>{t('nd.withdraw')}</button>
                  </div>
                </div>
              </NodeRows>
            ))}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}
function NodeRows({ n, open, onToggle, children }: { n: OwnerNode; open: boolean; onToggle: () => void; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <>
      <tr className={open ? 'cur-row' : ''}>
        <td><b>{n.name}</b><div className="mono xs muted">{n.id}</div></td>
        <td>{n.owner}{n.provider.org && <div className="xs muted">{n.provider.org}</div>}</td>
        <td><StatusTags n={n} />{n.changed && <div className="xs warn-t">{t('nd.changedShort', { n: n.changed.added.length })}</div>}</td>
        <td className="small">{offersText(n, t)}</td>
        <td className="num">{pct(n.uptime30)}</td>
        <td className="num">{n.served.toLocaleString()}</td>
        <td><button className="btn sm ghost" aria-expanded={open} onClick={onToggle}>{open ? t('common.close') : t('nd.open')}</button></td>
      </tr>
      {open && <tr className="sub-row"><td colSpan={7}>{children}</td></tr>}
    </>
  );
}

/** Community GeoNodes admitted to the network, for everyone (the Network page). */
export function CommunityNodes({ nodes }: { nodes: PublicNode[] }) {
  const { t } = useI18n();
  return (
    <section className="card pad-l stack" aria-label={t('nd.community')}>
      <div className="row between">
        <div><h2>{t('nd.community')} <span className="count">{nodes.length}</span></h2><p className="small muted">{t('nd.communityHint')}</p></div>
        <a className="btn sm" href={href('account', 'contributions')}><Icon name="plus" size={13} />{t('nd.provide')}</a>
      </div>
      {nodes.length === 0 ? <p className="small muted">{t('nd.communityNone')}</p> : (
        <div style={{ overflowX: 'auto' }}>
          <table className="tbl" style={{ minWidth: 720 }}>
            <thead><tr><th>{t('nd.c.node')}</th><th>{t('nd.provider')}</th><th>{t('nd.c.state')}</th><th>{t('nd.offers')}</th><th>{t('nd.capacity')}</th><th className="num">{t('nd.c.uptime')}</th><th className="num">{t('nd.c.served')}</th></tr></thead>
            <tbody>{nodes.map((n) => (
              <tr key={n.id}>
                <td><b>{n.name}</b><div className="mono xs muted">{n.id}</div>{n.about && <div className="xs muted">{n.about}</div>}</td>
                <td>{n.provider.org ?? n.provider.name}{n.provider.org && <div className="xs muted">{n.provider.name}</div>}{n.provider.kind && <span className="tag outline">{t(`acct.kind.${n.provider.kind}`)}</span>}</td>
                <td><span className="row xs" style={{ gap: 5 }}><span className={`dot ${n.online ? 'ok' : 'off'}`} aria-hidden="true" />{n.online ? t('nd.online') : t('nd.offline')}</span>{n.relay && <span className="tag outline" title={t('nd.relayHint')}>{t('nd.relay')}</span>}</td>
                <td className="small">{offersText(n, t)}{n.cards.total > 0 && <div><a className="xs" href={href('market', 'all', n.id)}>{t('nd.seeCards')}</a></div>}</td>
                <td className="small">{capacityText(n.capacity, t)}</td>
                <td className="num">{pct(n.uptime30)}</td>
                <td className="num">{n.served.toLocaleString()}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}
