import { Fragment, useEffect, useState, type FormEvent } from 'react';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { useSession } from '../lib/session.ts';
import { href } from '../lib/router.ts';
import { Icon } from '../components/Icon.tsx';
import { ShownOnce } from './Account.tsx';
import { NodeAdmission } from '../components/MyNodes.tsx';
import { SystemPanel } from '../components/SystemPanel.tsx';
import { stamp } from '../lib/time';

interface AdminUser {
  id: string; name: string; role: string; createdAt: string; plan: string; planSet: string | null; planUntil: string | null;
  profile: { displayName?: string; org?: string; kind?: string; email?: string };
  membership: { plan: string; source: string; until?: string };
  disabled: { at: string; reason?: string } | null; closedAt: string | null; lastLoginAt: string | null;
  sessions: number; points: number; level: string; projects: number; cards: number; resetPending: boolean;
}
interface Invite { code: string; byName?: string; at: string; note?: string; max: number; used: { userId: string; at: string; name?: string }[]; expiresAt?: string; open: boolean }
interface Audit { at: string; byName: string; action: string; target?: string; detail?: string }

const TABS = ['users', 'registration', 'nodes', 'audit', 'system'] as const;
type Tab = (typeof TABS)[number];
const TAB_ICON: Record<Tab, string> = { users: 'team', registration: 'key', nodes: 'node', audit: 'history', system: 'settings' };
const when = (iso?: string | null) => stamp(iso);

/** Administration: accounts, who may register, GeoNodes waiting for admission, what was done, and the deployment itself. */
export function Admin({ tab }: { tab?: string }) {
  const { t } = useI18n();
  const s = useSession();
  const cur: Tab = (TABS as readonly string[]).includes(tab ?? '') ? (tab as Tab) : 'users';
  const [err, setErr] = useState('');
  const [ok, setOk] = useState('');
  useEffect(() => { setErr(''); setOk(''); }, [cur]);
  const say = (m: string) => { setOk(m); setErr(''); };
  const fail = (m: string) => { setErr(m); setOk(''); };
  if (s.user?.role !== 'admin') return <div className="notice warn">{t('adm.only')}</div>;
  return (
    <>
      <div className="hub">
        <div className="hub-top">
          <div className="stack-s" style={{ gap: 4, minWidth: 0 }}>
            <span className="eyebrow"><Icon name="shield" size={13} />{t('nav.admin')}</span>
            <h1>{t('adm.title')}</h1>
            <p>{t('adm.subtitle')}</p>
          </div>
        </div>
        <nav className="hub-tabs" role="tablist" aria-label={t('nav.admin')}>
          {TABS.map((k) => <a key={k} role="tab" href={href('admin', k)} aria-selected={cur === k}><Icon name={TAB_ICON[k]} size={14} />{t(`adm.tab.${k}`)}</a>)}
        </nav>
      </div>
      {err && <div className="notice bad" role="alert">{err}</div>}
      {ok && <div className="notice ok" role="status">{ok}</div>}
      {cur === 'users' && <UsersTab onOk={say} onError={fail} me={s.user.id} />}
      {cur === 'registration' && <RegistrationTab onError={fail} />}
      {cur === 'nodes' && <NodeAdmission onOk={say} onError={fail} />}
      {cur === 'audit' && <AuditTab onError={fail} />}
      {cur === 'system' && <SystemPanel onOk={say} onError={fail} />}
    </>
  );
}

function UsersTab({ onOk, onError, me }: { onOk: (m: string) => void; onError: (m: string) => void; me: string }) {
  const { t } = useI18n();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState('');
  const [role, setRole] = useState('');
  const [state, setState] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [code, setCode] = useState<{ name: string; code: string } | null>(null);
  const load = () => {
    const p = new URLSearchParams({ ...(q ? { q } : {}), ...(role ? { role } : {}), ...(state ? { state } : {}) });
    return api<{ users: AdminUser[]; total: number }>(`/users?${p}`).then((r) => { setUsers(r.users); setTotal(r.total); }).catch((e) => onError((e as Error).message));
  };
  useEffect(() => { const i = setTimeout(load, q ? 250 : 0); return () => clearTimeout(i); }, [q, role, state]);
  const act = (f: () => Promise<unknown>, done?: string) => f().then(() => { if (done) onOk(done); return load(); }).catch((e) => onError((e as Error).message));
  return (
    <section className="card pad-l stack" aria-label={t('adm.tab.users')}>
      <div className="row between">
        <h2>{t('adm.tab.users')} <span className="count">{users.length === total ? total : `${users.length} / ${total}`}</span></h2>
        <div className="row" style={{ gap: 6 }}>
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('adm.search')} aria-label={t('adm.search')} style={{ width: 220 }} />
          <select value={role} onChange={(e) => setRole(e.target.value)} aria-label={t('pj.siteRole')}><option value="">{t('adm.anyRole')}</option>{['admin', 'reviewer', 'member'].map((r) => <option key={r} value={r}>{t(`role.${r}`)}</option>)}</select>
          <select value={state} onChange={(e) => setState(e.target.value)} aria-label={t('adm.state')}><option value="">{t('adm.anyState')}</option><option value="active">{t('adm.active')}</option><option value="disabled">{t('adm.disabled')}</option><option value="closed">{t('adm.closed')}</option></select>
        </div>
      </div>
      <p className="small muted">{t('pj.usersHint')}</p>
      {code && <ShownOnce title={t('adm.resetTitle', { name: code.name })} value={code.code} hint={t('adm.resetHint')} onClose={() => setCode(null)} />}
      <div style={{ overflowX: 'auto' }}>
        <table className="tbl" style={{ minWidth: 860 }}>
          <thead><tr><th>{t('pj.member')}</th><th>{t('pj.siteRole')}</th><th>{t('pj.plan')}</th><th className="num">{t('pt.points')}</th><th>{t('adm.lastSignIn')}</th><th>{t('adm.state')}</th><th /></tr></thead>
          <tbody>{users.map((u) => (
            <Fragment key={u.id}>
              <tr className={u.disabled ? 'muted' : ''}>
                <td><b>{u.name}</b>{u.id === me && <span className="muted"> ({t('pj.you')})</span>}
                  {(u.profile.displayName || u.profile.org) && <div className="xs muted">{[u.profile.displayName, u.profile.org].filter(Boolean).join(' · ')}</div>}</td>
                <td><select aria-label={t('pj.siteRole')} value={u.role} disabled={!!u.closedAt} onChange={(e) => act(() => api(`/users/${u.id}`, { role: e.target.value }, 'PUT'))}>
                  {['admin', 'reviewer', 'member'].map((r) => <option key={r} value={r}>{t(`role.${r}`)}</option>)}
                </select></td>
                <td><span className="tag ok">{t(`plan.tier.${u.plan}`)}</span><div className="xs muted">{t(`mb.by.${u.membership.source}`)}{u.membership.until ? ` · ${u.membership.until.slice(0, 10)}` : ''}</div></td>
                <td className="num mono">{u.points.toLocaleString()}<div className="xs muted">{t(`lvl.${u.level}`)}</div></td>
                <td className="xs">{when(u.lastLoginAt)}<div className="muted">{t('adm.nSessions', { n: u.sessions })}</div></td>
                <td>{u.closedAt ? <span className="tag off">{t('adm.closed')}</span> : u.disabled ? <span className="tag bad" title={u.disabled.reason}>{t('adm.disabled')}</span> : <span className="tag ok">{t('adm.active')}</span>}</td>
                <td className="num"><button className="btn sm ghost" aria-expanded={open === u.id} onClick={() => setOpen(open === u.id ? null : u.id)}>{t('adm.manage')}<Icon name={open === u.id ? 'down' : 'right'} size={12} /></button></td>
              </tr>
              {open === u.id && <tr className="sub-row"><td colSpan={7}><Manage u={u} self={u.id === me} act={act} onCode={(c) => setCode({ name: u.name, code: c })} /></td></tr>}
            </Fragment>
          ))}</tbody>
        </table>
      </div>
    </section>
  );
}

function Manage({ u, self, act, onCode }: { u: AdminUser; self: boolean; act: (f: () => Promise<unknown>, done?: string) => Promise<unknown>; onCode: (c: string) => void }) {
  const { t } = useI18n();
  const [plan, setPlan] = useState(u.planSet ?? '');
  const [days, setDays] = useState('');
  const [delta, setDelta] = useState('');
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const setThePlan = (e: FormEvent) => { e.preventDefault(); void act(() => api(`/users/${u.id}/plan`, { plan: plan || null, ...(plan && days ? { days: Number(days) } : {}) }, 'PUT'), t('adm.planSet', { name: u.name })); };
  const give = (e: FormEvent) => { e.preventDefault(); void act(() => api(`/users/${u.id}/points`, { delta: Number(delta), note }), t('adm.pointsGiven', { name: u.name, n: delta })).then(() => { setDelta(''); setNote(''); }); };
  return (
    <div className="manage">
      <dl className="kvs">
        <div><dt>ID</dt><dd className="mono xs">{u.id}</dd></div>
        <div><dt>{t('pj.joined')}</dt><dd>{u.createdAt.slice(0, 10)}</dd></div>
        <div><dt>{t('acct.email')}</dt><dd>{u.profile.email ?? '—'}</dd></div>
        <div><dt>{t('adm.owns')}</dt><dd>{t('adm.ownsN', { projects: u.projects, cards: u.cards })}</dd></div>
      </dl>
      {!u.closedAt && <>
        <form className="row" style={{ alignItems: 'flex-end' }} onSubmit={setThePlan}>
          <label className="fld"><span className="l">{t('pj.plan')}</span>
            <select value={plan} onChange={(e) => setPlan(e.target.value)}><option value="">{t('adm.planDefault')}</option>{['free', 'pro', 'team'].map((p) => <option key={p} value={p}>{t(`plan.tier.${p}`)}</option>)}</select></label>
          <label className="fld"><span className="l">{t('adm.planDays')}</span><input type="number" min={1} max={3660} value={days} onChange={(e) => setDays(e.target.value)} placeholder={t('adm.noEnd')} disabled={!plan} style={{ width: 130 }} /></label>
          <button className="btn sm">{t('adm.setPlan')}</button>
        </form>
        <form className="row" style={{ alignItems: 'flex-end' }} onSubmit={give}>
          <label className="fld"><span className="l">{t('adm.points')}</span><input type="number" value={delta} onChange={(e) => setDelta(e.target.value)} placeholder="+100 / -50" style={{ width: 130 }} required /></label>
          <label className="fld" style={{ flex: '1 1 220px' }}><span className="l">{t('adm.pointsNote')}</span><input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} required /></label>
          <button className="btn sm" disabled={!Number(delta) || !note.trim()}>{t('adm.givePoints')}</button>
        </form>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <button className="btn sm" onClick={() => act(async () => { const r = await api<{ code: string }>(`/users/${u.id}/reset`, {}); onCode(r.code); })}><Icon name="key" size={13} />{t('adm.reset')}</button>
          <button className="btn sm" disabled={!u.sessions} onClick={() => act(() => api(`/users/${u.id}/sessions`, undefined, 'DELETE'), t('adm.sessionsEnded', { name: u.name }))}>{t('adm.endSessions')}</button>
          {u.disabled
            ? <button className="btn sm" onClick={() => act(() => api(`/users/${u.id}/enable`, {}), t('adm.enabled', { name: u.name }))}><Icon name="power" size={13} />{t('adm.enable')}</button>
            : !self && <>
              <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t('adm.reason')} aria-label={t('adm.reason')} maxLength={200} style={{ flex: '0 1 240px' }} />
              <button className="btn sm danger" onClick={() => { if (confirm(t('adm.disableConfirm', { name: u.name }))) void act(() => api(`/users/${u.id}/disable`, { reason }), t('adm.disabledOk', { name: u.name })); }}><Icon name="power" size={13} />{t('adm.disable')}</button>
            </>}
        </div>
      </>}
    </div>
  );
}

function RegistrationTab({ onError }: { onError: (m: string) => void }) {
  const { t } = useI18n();
  const [st, setSt] = useState<{ registration: string; invites: Invite[] } | null>(null);
  const [max, setMax] = useState('1');
  const [days, setDays] = useState('30');
  const [note, setNote] = useState('');
  const [copied, setCopied] = useState('');
  const apply = (p: Promise<{ registration: string; invites: Invite[] }>) => p.then(setSt).catch((e) => onError((e as Error).message));
  useEffect(() => { void apply(api('/admin/accounts')); }, []);
  if (!st) return null;
  return (
    <>
      <section className="card pad-l stack" aria-label={t('adm.reg')}>
        <div><h2>{t('adm.reg')}</h2><p className="small muted">{t('adm.regHint')}</p></div>
        <div className="choices" role="radiogroup" aria-label={t('adm.reg')}>
          {(['open', 'invite', 'closed'] as const).map((m) => (
            <label key={m} className={`choice ${st.registration === m ? 'on' : ''}`}>
              <input type="radio" name="reg" checked={st.registration === m} onChange={() => apply(api('/admin/accounts', { registration: m }, 'PUT'))} />
              <span><b>{t(`adm.reg.${m}`)}</b><br /><span className="small muted">{t(`adm.reg.${m}Hint`)}</span></span>
            </label>
          ))}
        </div>
      </section>
      <section className="card pad-l stack" aria-label={t('adm.invites')}>
        <div><h2>{t('adm.invites')} <span className="count">{st.invites.filter((i) => i.open).length}</span></h2><p className="small muted">{t('adm.invitesHint')}</p></div>
        <form className="row" style={{ alignItems: 'flex-end' }} onSubmit={(e) => { e.preventDefault(); void apply(api('/admin/invites', { max: Number(max), days: Number(days), note })).then(() => setNote('')); }}>
          <label className="fld"><span className="l">{t('adm.inv.uses')}</span><input type="number" min={1} max={1000} value={max} onChange={(e) => setMax(e.target.value)} style={{ width: 90 }} /></label>
          <label className="fld"><span className="l">{t('adm.inv.days')}</span><input type="number" min={0} max={365} value={days} onChange={(e) => setDays(e.target.value)} style={{ width: 90 }} /></label>
          <label className="fld" style={{ flex: '1 1 220px' }}><span className="l">{t('adm.inv.note')}</span><input value={note} onChange={(e) => setNote(e.target.value)} maxLength={120} placeholder={t('adm.inv.notePh')} /></label>
          <button className="btn pri"><Icon name="plus" size={14} />{t('adm.inv.create')}</button>
        </form>
        {st.invites.length > 0 && (
          <div style={{ overflowX: 'auto' }}>
            <table className="tbl" style={{ minWidth: 640 }}>
              <thead><tr><th>{t('adm.inv.code')}</th><th>{t('adm.inv.note')}</th><th className="num">{t('adm.inv.used')}</th><th>{t('adm.inv.expires')}</th><th /></tr></thead>
              <tbody>{st.invites.map((i) => (
                <tr key={i.code} className={i.open ? '' : 'muted'}>
                  <td><code>{i.code}</code> <button className="linkbtn xs" onClick={() => { void navigator.clipboard?.writeText(i.code); setCopied(i.code); }}>{copied === i.code ? t('ws.copied') : t('ws.copy')}</button>
                    <div className="xs muted">{i.byName} · {i.at.slice(0, 10)}</div></td>
                  <td className="small">{i.note ?? '—'}</td>
                  <td className="num" title={i.used.map((x) => x.name).join(', ')}>{i.used.length} / {i.max}</td>
                  <td className="xs">{i.expiresAt ? i.expiresAt.slice(0, 10) : t('adm.noEnd')}</td>
                  <td className="num"><button className="btn sm ghost danger" aria-label={t('common.remove')} onClick={() => apply(api(`/admin/invites/${encodeURIComponent(i.code)}`, undefined, 'DELETE'))}><Icon name="trash" size={13} /></button></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function AuditTab({ onError }: { onError: (m: string) => void }) {
  const { t } = useI18n();
  const [rows, setRows] = useState<Audit[]>([]);
  useEffect(() => { api<{ entries: Audit[] }>('/admin/audit?limit=300').then((r) => setRows(r.entries)).catch((e) => onError((e as Error).message)); }, []);
  return (
    <section className="card pad-l stack" aria-label={t('adm.tab.audit')}>
      <div><h2>{t('adm.tab.audit')}</h2><p className="small muted">{t('adm.auditHint')}</p></div>
      {rows.length === 0 ? <p className="small muted">{t('adm.auditEmpty')}</p> : (
        <div style={{ overflowX: 'auto' }}>
          <table className="tbl" style={{ minWidth: 640 }}>
            <thead><tr><th>{t('pt.when')}</th><th>{t('adm.a.who')}</th><th>{t('adm.a.action')}</th><th>{t('adm.a.detail')}</th></tr></thead>
            <tbody>{rows.map((r, i) => <tr key={i}><td className="xs muted" style={{ whiteSpace: 'nowrap' }}>{when(r.at)}</td><td>{r.byName}</td><td><code>{r.action}</code></td><td className="small">{r.detail ?? r.target ?? ''}</td></tr>)}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}
