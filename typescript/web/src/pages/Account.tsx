import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { refreshSession, signOut, useSession } from '../lib/session.ts';
import { href } from '../lib/router.ts';
import { Icon } from '../components/Icon.tsx';
import { Meter, PlanCard } from '../components/Workspaces.tsx';
import { MyNodes } from '../components/MyNodes.tsx';
import { stamp } from '../lib/time';

type L = Record<string, string>;
interface Level { id: string; name: L; min: number; bonus: Record<string, number> }
export interface AccountView {
  user: { id: string; name: string; role: string; createdAt: string; plan: string };
  profile: { displayName?: string; org?: string; kind?: string; email?: string; site?: string; about?: string };
  kinds: string[];
  membership: { plan: string; source: 'admin' | 'points' | 'provider' | 'role' | 'default'; until?: string; why?: string; name: L; limits: Record<string, number>; base: Record<string, number> };
  points: { balance: number; earned: number; level: Level; next: Level | null };
  security: { recovery: boolean; lastLoginAt: string | null };
}
interface Entry { id: string; at: string; delta: number; kind: string; ref?: string; note?: string; byName?: string; n?: number }
export interface Rules {
  earn: { signup: number; checkin: number; streak: number; first_run: number; card_approved: Record<string, number>; card_used: number; node_admitted: number; node_uptime: number; node_served: number; review: number };
  caps: { usePerUser: number; usePerOwner: number; servedPerNode: number };
  spend: { extraRun: number; redeem: { id: string; plan: string; days: number; points: number; name: L }[] };
  levels: Level[];
}
interface PointsView { balance: number; earned: number; level: Level; next: Level | null; checkin: { today: boolean; streak: number }; ledger: Entry[]; spendOnRuns: boolean; rules: Rules }
interface SessionRow { id: string; createdAt?: string; seenAt?: string; expiresAt: string; agent?: string; ip?: string; current: boolean }

const TABS = ['profile', 'security', 'membership', 'contributions'] as const;
type Tab = (typeof TABS)[number];
const TAB_ICON: Record<Tab, string> = { profile: 'user', security: 'key', membership: 'award', contributions: 'gift' };
const when = (iso?: string | null) => stamp(iso);
/** A browser and system from a user-agent string, short enough for a table. */
function agentLabel(a?: string): string {
  if (!a) return '—';
  const b = /Edg\//.test(a) ? 'Edge' : /Chrome\//.test(a) ? 'Chrome' : /Firefox\//.test(a) ? 'Firefox' : /Safari\//.test(a) ? 'Safari' : /curl|python|node/i.test(a) ? a.split(/[ /]/)[0] : a.slice(0, 24);
  const os = /Windows/.test(a) ? 'Windows' : /Android/.test(a) ? 'Android' : /iPhone|iPad/.test(a) ? 'iOS' : /Mac OS X/.test(a) ? 'macOS' : /Linux/.test(a) ? 'Linux' : '';
  return os ? `${b} · ${os}` : b;
}

/** A secret shown once (a recovery code, a node token): copy it now, it is not kept in the clear. */
export function ShownOnce({ title, value, hint, onClose }: { title: string; value: string; hint: string; onClose?: () => void }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div className="notice warn stack-s once" role="status">
      <b>{title}</b>
      <code className="cmd">{value}</code>
      <div className="row" style={{ gap: 6 }}>
        <button type="button" className="btn sm" onClick={() => { void navigator.clipboard?.writeText(value); setCopied(true); }}><Icon name="copy" size={13} />{copied ? t('ws.copied') : t('ws.copy')}</button>
        {onClose && <button type="button" className="btn sm ghost" onClick={onClose}>{t('acct.savedIt')}</button>}
      </div>
      <span className="xs">{hint}</span>
    </div>
  );
}

export function Account({ tab }: { tab?: string }) {
  const { t, lang } = useI18n();
  const s = useSession();
  const cur: Tab = (TABS as readonly string[]).includes(tab ?? '') ? (tab as Tab) : 'profile';
  const [a, setA] = useState<AccountView | null>(null);
  const [err, setErr] = useState('');
  const [ok, setOk] = useState('');
  const load = () => api<AccountView>('/me').then(setA).catch((e) => setErr((e as Error).message));
  useEffect(() => { void load(); }, []);
  useEffect(() => { setErr(''); setOk(''); }, [cur]);
  const say = (m: string) => { setOk(m); setErr(''); };
  const fail = (m: string) => { setErr(m); setOk(''); };
  if (!a || !s.user) return null;
  const Lx = (o: L) => o[lang] ?? o.en;

  return (
    <>
      <div className="hub">
        <div className="hub-top">
          <div className="stack-s" style={{ gap: 4, minWidth: 0 }}>
            <span className="eyebrow"><Icon name="user" size={13} />{t('acct.title')}</span>
            <div className="row" style={{ gap: 8 }}>
              <h1>{a.profile.displayName || a.user.name}</h1>
              <span className="tag">{t(`role.${a.user.role}`)}</span>
              <span className="tag ok">{Lx(a.membership.name)}</span>
              <span className="tag info">{Lx(a.points.level.name)}</span>
            </div>
            <p>{t('acct.subtitle')}</p>
          </div>
          <div className="hub-side">
            <div className="stat"><b>{a.points.balance.toLocaleString()}</b><span>{t('pt.balance')}</span></div>
          </div>
        </div>
        <nav className="hub-tabs" role="tablist" aria-label={t('acct.title')}>
          {TABS.map((k) => <a key={k} role="tab" href={href('account', k)} aria-selected={cur === k}><Icon name={TAB_ICON[k]} size={14} />{t(`acct.tab.${k}`)}</a>)}
        </nav>
      </div>
      {err && <div className="notice bad" role="alert">{err}</div>}
      {ok && <div className="notice ok" role="status">{ok}</div>}
      {cur === 'profile' && <ProfileTab a={a} onSaved={(n) => { setA(n); say(t('acct.saved')); void refreshSession(); }} onError={fail} />}
      {cur === 'security' && <SecurityTab a={a} onChanged={load} onOk={say} onError={fail} />}
      {cur === 'membership' && <MembershipTab a={a} onChanged={() => { void load(); void refreshSession(); }} onOk={say} onError={fail} />}
      {cur === 'contributions' && <ContributionsTab a={a} onError={fail} />}
    </>
  );
}

function ProfileTab({ a, onSaved, onError }: { a: AccountView; onSaved: (a: AccountView) => void; onError: (m: string) => void }) {
  const { t } = useI18n();
  const [f, setF] = useState({ displayName: a.profile.displayName ?? '', org: a.profile.org ?? '', kind: a.profile.kind ?? '', email: a.profile.email ?? '', site: a.profile.site ?? '', about: a.profile.about ?? '' });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const submit = (e: FormEvent) => { e.preventDefault(); api<AccountView>('/me', f, 'PUT').then(onSaved).catch((x) => onError((x as Error).message)); };
  return (
    <form className="card pad-l stack" onSubmit={submit} aria-label={t('acct.tab.profile')}>
      <div><h2>{t('acct.tab.profile')}</h2><p className="small muted">{t('acct.profileHint')}</p></div>
      <dl className="kvs">
        <div><dt>{t('auth.name')}</dt><dd className="mono">{a.user.name}</dd></div>
        <div><dt>{t('pj.siteRole')}</dt><dd>{t(`role.${a.user.role}`)}</dd></div>
        <div><dt>{t('pj.joined')}</dt><dd>{a.user.createdAt.slice(0, 10)}</dd></div>
      </dl>
      <div className="grid2">
        <label className="fld"><span className="l">{t('acct.displayName')}</span><input value={f.displayName} onChange={set('displayName')} maxLength={60} placeholder={a.user.name} /></label>
        <label className="fld"><span className="l">{t('acct.org')}</span><input value={f.org} onChange={set('org')} maxLength={100} /></label>
        <label className="fld"><span className="l">{t('acct.kind')}</span>
          <select value={f.kind} onChange={set('kind')}><option value="">{t('acct.kind.none')}</option>{a.kinds.map((k) => <option key={k} value={k}>{t(`acct.kind.${k}`)}</option>)}</select>
        </label>
        <label className="fld"><span className="l">{t('acct.site')}</span><input value={f.site} onChange={set('site')} maxLength={200} placeholder="https://" inputMode="url" /></label>
        <label className="fld"><span className="l">{t('acct.email')}</span><input type="email" value={f.email} onChange={set('email')} maxLength={200} autoComplete="email" /><span className="xs muted">{t('acct.emailHint')}</span></label>
      </div>
      <label className="fld"><span className="l">{t('acct.about')}</span><textarea rows={3} value={f.about} onChange={set('about')} maxLength={500} /></label>
      <div><button className="btn pri">{t('common.save')}</button></div>
    </form>
  );
}

function SecurityTab({ a, onChanged, onOk, onError }: { a: AccountView; onChanged: () => void; onOk: (m: string) => void; onError: (m: string) => void }) {
  const { t } = useI18n();
  const [pw, setPw] = useState({ current: '', next: '', again: '' });
  const [code, setCode] = useState<string | null>(null);
  const [codePw, setCodePw] = useState('');
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [closing, setClosing] = useState(false);
  const [closePw, setClosePw] = useState('');
  const [closeName, setCloseName] = useState('');
  const loadSessions = () => api<{ sessions: SessionRow[] }>('/me/sessions').then((r) => setSessions(r.sessions)).catch((e) => onError((e as Error).message));
  useEffect(() => { void loadSessions(); }, []);
  const change = (e: FormEvent) => {
    e.preventDefault();
    if (pw.next !== pw.again) return onError(t('acct.pwMismatch'));
    api('/me/password', { current: pw.current, next: pw.next }).then(() => { setPw({ current: '', next: '', again: '' }); onOk(t('acct.pwChanged')); void loadSessions(); }).catch((x) => onError((x as Error).message));
  };
  const newCode = (e: FormEvent) => {
    e.preventDefault();
    api<{ recoveryCode: string }>('/me/recovery', { password: codePw }).then((r) => { setCode(r.recoveryCode); setCodePw(''); onChanged(); }).catch((x) => onError((x as Error).message));
  };
  const close = (e: FormEvent) => {
    e.preventDefault();
    api('/me', { password: closePw }, 'DELETE').then(() => signOut().catch(() => location.reload())).catch((x) => onError((x as Error).message));
  };
  return (
    <>
      <form className="card pad-l stack" onSubmit={change} aria-label={t('acct.password')}>
        <div><h2>{t('acct.password')}</h2><p className="small muted">{t('acct.passwordHint')}</p></div>
        <div className="grid3">
          <label className="fld"><span className="l">{t('acct.pwCurrent')}</span><input type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} required /></label>
          <label className="fld"><span className="l">{t('acct.pwNew')}</span><input type="password" autoComplete="new-password" minLength={8} value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} required /></label>
          <label className="fld"><span className="l">{t('acct.pwAgain')}</span><input type="password" autoComplete="new-password" minLength={8} value={pw.again} onChange={(e) => setPw({ ...pw, again: e.target.value })} required /></label>
        </div>
        <div><button className="btn pri" disabled={!pw.current || pw.next.length < 8 || !pw.again}>{t('acct.pwChange')}</button></div>
      </form>

      <section className="card pad-l stack" aria-label={t('acct.recovery')}>
        <div className="row between">
          <div><h2>{t('acct.recovery')}</h2><p className="small muted">{t('acct.recoveryHint')}</p></div>
          <span className={`tag ${a.security.recovery ? 'ok' : 'warn'}`}>{t(a.security.recovery ? 'acct.recoverySet' : 'acct.recoveryNone')}</span>
        </div>
        {code ? <ShownOnce title={t('acct.recoveryNew')} value={code} hint={t('acct.recoveryOnce')} onClose={() => setCode(null)} /> : (
          <form className="row" style={{ alignItems: 'flex-end' }} onSubmit={newCode}>
            <label className="fld" style={{ flex: '0 1 280px' }}><span className="l">{t('auth.password')}</span><input type="password" autoComplete="current-password" value={codePw} onChange={(e) => setCodePw(e.target.value)} required /></label>
            <button className="btn" disabled={!codePw}><Icon name="key" size={14} />{t(a.security.recovery ? 'acct.recoveryReplace' : 'acct.recoveryCreate')}</button>
          </form>
        )}
      </section>

      <section className="card pad-l stack" aria-label={t('acct.sessions')}>
        <div className="row between">
          <div><h2>{t('acct.sessions')} <span className="count">{sessions.length}</span></h2><p className="small muted">{t('acct.sessionsHint')}</p></div>
          {sessions.length > 1 && <button className="btn sm" onClick={() => api<{ ended: number; sessions: SessionRow[] }>('/me/sessions/end-others', {}).then((r) => { setSessions(r.sessions); onOk(t('acct.sessionsEnded', { n: r.ended })); }).catch((x) => onError((x as Error).message))}>{t('acct.endOthers')}</button>}
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className="tbl" style={{ minWidth: 620 }}>
            <thead><tr><th>{t('acct.s.browser')}</th><th>{t('acct.s.address')}</th><th>{t('acct.s.signedIn')}</th><th>{t('acct.s.lastUsed')}</th><th /></tr></thead>
            <tbody>{sessions.map((x) => (
              <tr key={x.id}>
                <td title={x.agent}>{agentLabel(x.agent)}{x.current && <span className="tag ok" style={{ marginLeft: 6 }}>{t('acct.s.current')}</span>}</td>
                <td className="mono xs">{x.ip || '—'}</td><td className="xs">{when(x.createdAt)}</td><td className="xs">{when(x.seenAt)}</td>
                <td className="num">{!x.current && <button className="btn sm danger" onClick={() => api<{ sessions: SessionRow[] }>(`/me/sessions/${x.id}`, undefined, 'DELETE').then((r) => setSessions(r.sessions)).catch((e) => onError((e as Error).message))}>{t('acct.s.end')}</button>}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      </section>

      <section className="card pad-l stack danger-zone" aria-label={t('acct.close')}>
        <h2>{t('acct.close')}</h2>
        <p className="small muted">{t('acct.closeHint')}</p>
        {!closing ? <div><button className="btn sm danger" onClick={() => setClosing(true)}><Icon name="trash" size={13} />{t('acct.close')}</button></div> : (
          <form className="row" style={{ alignItems: 'flex-end' }} onSubmit={close}>
            <label className="fld"><span className="l">{t('acct.closeType', { name: a.user.name })}</span><input value={closeName} onChange={(e) => setCloseName(e.target.value)} autoComplete="off" /></label>
            <label className="fld"><span className="l">{t('auth.password')}</span><input type="password" autoComplete="current-password" value={closePw} onChange={(e) => setClosePw(e.target.value)} required /></label>
            <button className="btn danger solid" disabled={closeName !== a.user.name || !closePw}>{t('acct.closeConfirm')}</button>
            <button type="button" className="btn ghost" onClick={() => setClosing(false)}>{t('common.cancel')}</button>
          </form>
        )}
      </section>
    </>
  );
}

/** What a ledger line is for, in words. */
function EntryText({ e }: { e: Entry }) {
  const { t } = useI18n();
  const what = t(`pt.kind.${e.kind}`);
  const about = e.kind === 'card_used' || e.kind === 'card_approved' ? e.ref : e.kind === 'node_served' || e.kind === 'node_admitted' ? e.ref : e.kind === 'node_uptime' ? e.ref?.split('@')[0] : undefined;
  return (
    <span>
      {what}{e.n && e.n > 1 ? ` × ${e.n}` : ''}
      {about && <> · {about.startsWith('gc:') ? <a className="mono xs" href={href('card', ...about.split('/'))}>{about}</a> : <span className="mono xs">{about}</span>}</>}
      {(e.kind === 'grant' || e.kind === 'redeem' || e.kind === 'extra_run') && e.note ? <span className="muted"> · {e.note}{e.byName ? ` (${e.byName})` : ''}</span> : null}
    </span>
  );
}

function MembershipTab({ a, onChanged, onOk, onError }: { a: AccountView; onChanged: () => void; onOk: (m: string) => void; onError: (m: string) => void }) {
  const { t, lang } = useI18n();
  const [p, setP] = useState<PointsView | null>(null);
  const load = () => api<PointsView>('/me/points').then(setP).catch((e) => onError((e as Error).message));
  useEffect(() => { void load(); }, []);
  if (!p) return null;
  const Lx = (o: L) => o[lang] ?? o.en;
  const m = a.membership;
  const source = m.source === 'points' ? t('mb.src.points', { until: m.until?.slice(0, 10) ?? '' })
    : m.source === 'provider' ? t('mb.src.provider', { why: m.why ?? '' })
    : m.source === 'admin' ? (m.until ? t('mb.src.adminUntil', { until: m.until.slice(0, 10) }) : t('mb.src.admin'))
    : m.source === 'role' ? t('mb.src.role') : t('mb.src.default');
  const checkin = () => api<{ points: number; streak: number; bonus: number; already: boolean }>('/me/checkin', {})
    .then((r) => { onOk(r.already ? t('pt.checkedIn') : t(r.bonus ? 'pt.checkinBonus' : 'pt.checkinOk', { n: r.points, bonus: r.bonus, days: r.streak })); void load(); onChanged(); }).catch((e) => onError((e as Error).message));
  const redeem = (id: string, name: string, points: number, days: number, replace = false) => {
    if (!replace && !confirm(t('mb.redeemConfirm', { name, days, points }))) return;
    api('/me/redeem', { item: id, replace }).then(() => { onOk(t('mb.redeemed', { name, days })); void load(); onChanged(); })
      .catch((e) => { const msg = (e as Error).message; if (/confirm to go on/.test(msg) && confirm(`${msg}`)) redeem(id, name, points, days, true); else onError(msg); });
  };
  const toggleSpend = (v: boolean) => api('/me', { spendOnRuns: v }, 'PUT').then(() => void load()).catch((e) => onError((e as Error).message));
  const span = p.next ? p.next.min - p.level.min : 1, into = p.next ? p.earned - p.level.min : 1;
  const bonus = Object.entries(p.level.bonus);
  const E = p.rules.earn;
  const earnRows: [string, string, string?][] = [
    [t('pt.r.card'), Object.entries(E.card_approved).map(([k, v]) => `${t(`type.${k}`)} ${v}`).join(' · ')],
    [t('pt.r.used'), `+${E.card_used}`, t('pt.r.usedCap', { user: p.rules.caps.usePerUser, owner: p.rules.caps.usePerOwner })],
    [t('pt.r.nodeAdmitted'), `+${E.node_admitted}`],
    [t('pt.r.nodeUptime'), `+${E.node_uptime}`],
    [t('pt.r.nodeServed'), `+${E.node_served}`, t('pt.r.servedCap', { n: p.rules.caps.servedPerNode })],
    [t('pt.r.review'), `+${E.review}`],
    [t('pt.r.signup'), `+${E.signup}`], [t('pt.r.firstRun'), `+${E.first_run}`],
    [t('pt.r.checkin'), `+${E.checkin}`, t('pt.r.streak', { n: E.streak })],
  ];
  return (
    <>
      <section className="card pad-l stack" aria-label={t('mb.title')}>
        <div className="row between">
          <div className="row"><h2>{t('mb.title')}</h2><span className="tag ok">{Lx(m.name)}</span><span className="small muted">{source}</span></div>
          <span className="small muted">{t('mb.noPayments')}</span>
        </div>
        <div className="redeem">
          {p.rules.spend.redeem.map((r) => (
            <div key={r.id} className="card redeem-item">
              <b>{Lx(r.name)} · {t('plan.days', { n: r.days })}</b>
              <span className="small muted">{t('pt.cost', { n: r.points.toLocaleString() })}</span>
              <button className="btn sm pri" disabled={p.balance < r.points} title={p.balance < r.points ? t('pt.short', { n: (r.points - p.balance).toLocaleString() }) : undefined} onClick={() => redeem(r.id, Lx(r.name), r.points, r.days)}>{t('mb.redeem')}</button>
            </div>
          ))}
        </div>
        <label className="toggle"><span><strong>{t('mb.spendOnRuns')}</strong><br /><span className="muted">{t('mb.spendOnRunsHint', { n: p.rules.spend.extraRun })}</span></span><input type="checkbox" checked={p.spendOnRuns} onChange={(e) => toggleSpend(e.target.checked)} /></label>
      </section>

      <PlanCard />

      <section className="card pad-l stack" aria-label={t('pt.title')}>
        <div className="row between">
          <div><h2>{t('pt.title')}</h2><p className="small muted">{t('pt.hint')}</p></div>
          <button className="btn" disabled={p.checkin.today} onClick={checkin}><Icon name="check" size={14} />{p.checkin.today ? t('pt.checkedIn') : t('pt.checkin', { n: E.checkin })}{p.checkin.streak > 0 && <span className="count">{t('pt.streakDays', { n: p.checkin.streak })}</span>}</button>
        </div>
        <div className="stats">
          <div className="stat"><b>{p.balance.toLocaleString()}</b><span>{t('pt.balance')}</span></div>
          <div className="stat"><b>{p.earned.toLocaleString()}</b><span>{t('pt.earned')}</span></div>
          <div className="stat wide">
            <div className="row between"><b className="lvl">{Lx(p.level.name)}</b>{p.next && <span className="xs muted">{t('pt.toNext', { n: (p.next.min - p.earned).toLocaleString(), name: Lx(p.next.name) })}</span>}</div>
            <Meter label={t('pt.level')} used={Math.max(0, into)} max={span} />
            <span className="xs muted">{bonus.length ? t('pt.levelAdds', { what: bonus.map(([k, v]) => `${t(`plan.l.${k}`)} +${k === 'storageMB' ? `${v / 1024} GB` : v}`).join(', ') }) : t('pt.levelNone')}</span>
          </div>
        </div>
        <details className="psettings" open={p.ledger.length < 3}>
          <summary className="small"><b>{t('pt.howEarn')}</b></summary>
          <table className="tbl" style={{ marginTop: 8 }}>
            <tbody>{earnRows.map(([what, pts, note]) => <tr key={what}><td>{what}{note && <div className="xs muted">{note}</div>}</td><td className="num mono">{pts}</td></tr>)}</tbody>
          </table>
          <table className="tbl" style={{ marginTop: 8 }}>
            <thead><tr><th>{t('pt.level')}</th><th className="num">{t('pt.from')}</th><th>{t('pt.adds')}</th></tr></thead>
            <tbody>{p.rules.levels.map((l) => <tr key={l.id} className={l.id === p.level.id ? 'cur-row' : ''}><td>{Lx(l.name)}</td><td className="num">{l.min.toLocaleString()}</td><td className="small">{Object.entries(l.bonus).map(([k, v]) => `${t(`plan.l.${k}`)} +${k === 'storageMB' ? `${v / 1024} GB` : v}`).join(', ') || '—'}</td></tr>)}</tbody>
          </table>
        </details>
        <h3>{t('pt.ledger')}</h3>
        {p.ledger.length === 0 ? <p className="small muted">{t('pt.ledgerEmpty')}</p> : (
          <div style={{ overflowX: 'auto' }}>
            <table className="tbl" style={{ minWidth: 520 }}>
              <thead><tr><th>{t('pt.when')}</th><th>{t('pt.what')}</th><th className="num">{t('pt.points')}</th></tr></thead>
              <tbody>{p.ledger.map((e) => <tr key={e.id}><td className="xs muted" style={{ whiteSpace: 'nowrap' }}>{when(e.at)}</td><td><EntryText e={e} /></td><td className={`num mono ${e.delta < 0 ? 'bad-t' : 'ok-t'}`}>{e.delta > 0 ? '+' : ''}{e.delta}</td></tr>)}</tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

interface MyCard { id: string; name: L; type: string; status: string; version: string; level: number; runs: number; points: number }
interface Contributor { rank: number; id: string; name: string; org?: string; kind?: string; level: string; points: number; cards: number; used: number; served: number }

function Benefit({ icon, title, children }: { icon: string; title: string; children: ReactNode }) {
  return <div className="benefit"><span className="bi" aria-hidden="true"><Icon name={icon} size={16} /></span><div><b>{title}</b><div className="small muted">{children}</div></div></div>;
}

function ContributionsTab({ a, onError }: { a: AccountView; onError: (m: string) => void }) {
  const { t, lang } = useI18n();
  const [c, setC] = useState<{ cards: MyCard[]; rules: Rules } | null>(null);
  const [top, setTop] = useState<Contributor[]>([]);
  useEffect(() => {
    api<{ cards: MyCard[]; rules: Rules }>('/me/contributions').then(setC).catch((e) => onError((e as Error).message));
    api<{ contributors: Contributor[] }>('/contributors').then((r) => setTop(r.contributors)).catch(() => {});
  }, []);
  if (!c) return null;
  const Lx = (o: L) => o[lang] ?? o.en;
  const E = c.rules.earn;
  const best = Math.max(...Object.values(E.card_approved)), least = Math.min(...Object.values(E.card_approved));
  return (
    <>
      <section className="card pad-l stack" aria-label={t('ct.why')}>
        <div><h2>{t('ct.why')}</h2><p className="small muted">{t('ct.whyHint')}</p></div>
        <div className="benefits">
          <div className="stack-s">
            <h3><Icon name="register" size={14} /> {t('ct.cardTitle')}</h3>
            <Benefit icon="award" title={t('ct.card.points')}>{t('ct.card.pointsText', { least, best, used: E.card_used, cap: c.rules.caps.usePerOwner })}</Benefit>
            <Benefit icon="user" title={t('ct.card.credit')}>{t('ct.card.creditText')}</Benefit>
            <Benefit icon="runs" title={t('ct.card.stats')}>{t('ct.card.statsText')}</Benefit>
            <Benefit icon="reviews" title={t('ct.card.trust')}>{t('ct.card.trustText')}</Benefit>
          </div>
          <div className="stack-s">
            <h3><Icon name="node" size={14} /> {t('ct.nodeTitle')}</h3>
            <Benefit icon="award" title={t('ct.node.points')}>{t('ct.node.pointsText', { admitted: E.node_admitted, day: E.node_uptime, step: E.node_served, cap: c.rules.caps.servedPerNode })}</Benefit>
            <Benefit icon="star" title={t('ct.node.plan')}>{t('ct.node.planText')}</Benefit>
            <Benefit icon="play" title={t('ct.node.free')}>{t('ct.node.freeText')}</Benefit>
            <Benefit icon="shield" title={t('ct.node.control')}>{t('ct.node.controlText')}</Benefit>
          </div>
        </div>
      </section>

      <MyNodes onError={onError} membership={a.membership.plan} />

      <section className="card pad-l stack" aria-label={t('ct.cards')}>
        <div className="row between">
          <h2>{t('ct.cards')} <span className="count">{c.cards.length}</span></h2>
          <a className="btn sm" href={href('register')}><Icon name="plus" size={13} />{t('ct.newCard')}</a>
        </div>
        {c.cards.length === 0 ? <p className="small muted">{t('ct.cardsEmpty')}</p> : (
          <div style={{ overflowX: 'auto' }}>
            <table className="tbl" style={{ minWidth: 640 }}>
              <thead><tr><th>{t('ct.c.card')}</th><th>{t('ct.c.type')}</th><th>{t('ct.c.status')}</th><th className="num">{t('ct.c.level')}</th><th className="num">{t('ct.c.runs')}</th><th className="num">{t('pt.points')}</th></tr></thead>
              <tbody>{c.cards.map((x) => (
                <tr key={x.id}>
                  <td><a href={href('card', ...x.id.split('/'))}>{Lx(x.name)}</a><div className="mono xs muted">{x.id} · {x.version}</div></td>
                  <td><span className={`tag ty ty-${x.type}`}>{t(`type.${x.type}`)}</span></td>
                  <td><span className={`tag ${x.status === 'public' ? 'ok' : x.status === 'review' ? 'warn' : ''}`}>{t(`cardstatus.${x.status}`)}</span></td>
                  <td className="num">{x.level}</td><td className="num">{x.runs.toLocaleString()}</td><td className="num mono">{x.points ? `+${x.points}` : '—'}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card pad-l stack" aria-label={t('ct.top')}>
        <div><h2>{t('ct.top')}</h2><p className="small muted">{t('ct.topHint')}</p></div>
        {top.length === 0 ? <p className="small muted">{t('ct.topEmpty')}</p> : (
          <table className="tbl">
            <thead><tr><th className="num">#</th><th>{t('ct.t.who')}</th><th>{t('pt.level')}</th><th className="num">{t('ct.t.cards')}</th><th className="num">{t('ct.t.used')}</th><th className="num">{t('ct.t.served')}</th><th className="num">{t('pt.points')}</th></tr></thead>
            <tbody>{top.map((x) => (
              <tr key={x.id} className={x.id === a.user.id ? 'cur-row' : ''}>
                <td className="num">{x.rank}</td>
                <td>{x.name}{x.org && <span className="muted"> · {x.org}</span>}{x.kind && <span className="tag outline" style={{ marginLeft: 6 }}>{t(`acct.kind.${x.kind}`)}</span>}</td>
                <td>{Lx(c.rules.levels.find((l) => l.id === x.level)?.name ?? { en: x.level })}</td>
                <td className="num">{x.cards}</td><td className="num">{x.used.toLocaleString()}</td><td className="num">{x.served.toLocaleString()}</td><td className="num mono">{x.points.toLocaleString()}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
    </>
  );
}
