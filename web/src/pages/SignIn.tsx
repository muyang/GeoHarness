import { useEffect, useState, type FormEvent } from 'react';
import { useI18n, LANGS } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { applySession } from '../lib/session.ts';
import { Icon } from '../components/Icon.tsx';
import { ShownOnce } from './Account.tsx';

type Mode = 'login' | 'register' | 'recover';
type Registration = 'open' | 'invite' | 'closed';

export function SignIn({ firstRun }: { firstRun: boolean }) {
  const { t, lang, setLang } = useI18n();
  const [mode, setMode] = useState<Mode>(firstRun ? 'register' : 'login');
  const [reg, setReg] = useState<Registration>('open');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [invite, setInvite] = useState('');
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  // After creating an account or recovering one: the recovery code is shown once before the app opens.
  const [once, setOnce] = useState<{ code: string; session?: Parameters<typeof applySession>[0] } | null>(null);
  useEffect(() => { api<{ registration: Registration }>('/auth/config').then((r) => setReg(r.registration)).catch(() => {}); }, []);
  const go = (m: Mode) => { setMode(m); setErr(''); setNote(''); };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(''); setNote('');
    setBusy(true);
    try {
      if (mode === 'recover') {
        const r = await api<{ recoveryCode: string }>('/auth/recover', { name, code, password });
        setOnce({ code: r.recoveryCode });
        setCode('');
      } else {
        const r = await api<Parameters<typeof applySession>[0] & { recoveryCode?: string }>(`/auth/${mode}`, mode === 'register' ? { name, password, invite: invite.trim() || undefined } : { name, password });
        if (r.recoveryCode) setOnce({ code: r.recoveryCode, session: r });
        else applySession(r);
      }
    } catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };
  const done = () => {
    const s = once?.session;
    setOnce(null);
    if (s) applySession(s);
    else { setMode('login'); setPassword(''); setNote(t('auth.recovered')); }
  };
  const title = mode === 'login' ? 'auth.signIn' : mode === 'register' ? 'auth.create' : 'auth.recover';

  return (
    <div className="signin">
      <aside className="si-hero">
        <div className="si-brand"><span className="logo"><Icon name="logo" size={19} strokeWidth={2} /></span><b>{t('app.name')}</b></div>
        <div className="si-copy">
          <h2>{t('app.tagline')}</h2>
          <ul>
            <li><span><Icon name="spark" size={16} /></span>{t('auth.f1')}</li>
            <li><span><Icon name="network" size={16} /></span>{t('auth.f2')}</li>
            <li><span><Icon name="board" size={16} /></span>{t('auth.f3')}</li>
            <li><span><Icon name="gift" size={16} /></span>{t('auth.f4')}</li>
          </ul>
        </div>
        <span className="si-foot">GeoNexus SDK 1.2.0</span>
      </aside>
      <div className="si-main">
      {once ? (
        <div className="card pad-l stack" role="dialog" aria-labelledby="si-once">
          <div className="brand-dark"><b>{t('app.name')}</b><span className="muted small">{t('app.tagline')}</span></div>
          <h1 id="si-once">{t('auth.keepCode')}</h1>
          <ShownOnce title={t('acct.recoveryNew')} value={once.code} hint={t('acct.recoveryOnce')} />
          <button className="btn pri" onClick={done}>{t(once.session ? 'auth.savedContinue' : 'auth.savedSignIn')}</button>
        </div>
      ) : (
      <form className="card pad-l stack" onSubmit={submit} aria-labelledby="si-title">
        <div className="brand-dark"><b>{t('app.name')}</b><span className="muted small">{t('app.tagline')}</span></div>
        <h1 id="si-title">{t(title)}</h1>
        {firstRun && <div className="notice info">{t('auth.firstRun')}</div>}
        {mode === 'recover' && <p className="small muted">{t('auth.recoverHint')}</p>}
        {note && <div className="notice ok" role="status">{note}</div>}
        <label className="fld"><span className="l">{t('auth.name')}</span><input autoComplete="username" value={name} onChange={(e) => setName(e.target.value)} required /></label>
        {mode === 'recover' && <label className="fld"><span className="l">{t('auth.code')}</span><input className="mono" autoComplete="off" value={code} onChange={(e) => setCode(e.target.value)} placeholder="XXXX-XXXX-XXXX-XXXX" required /></label>}
        <label className="fld"><span className="l">{t(mode === 'recover' ? 'acct.pwNew' : 'auth.password')}</span><input type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} value={password} onChange={(e) => setPassword(e.target.value)} required minLength={mode === 'login' ? undefined : 8} />
          {mode !== 'login' && <span className="xs muted">{t('auth.pwHint')}</span>}</label>
        {mode === 'register' && reg === 'invite' && !firstRun && <label className="fld"><span className="l">{t('auth.invite')}</span><input className="mono" autoComplete="off" value={invite} onChange={(e) => setInvite(e.target.value)} required /><span className="xs muted">{t('auth.inviteHint')}</span></label>}
        {err && <div className="notice bad" role="alert">{err}</div>}
        <button className="btn pri" disabled={busy || !name || !password || (mode === 'recover' && !code)}>{t(title)}</button>
        {mode === 'login' && (reg !== 'closed' || firstRun) && <button type="button" className="btn" onClick={() => go('register')}>{t('auth.toRegister')}</button>}
        {mode === 'login' && reg === 'closed' && !firstRun && <span className="xs muted">{t('auth.closed')}</span>}
        {mode !== 'login' && <button type="button" className="btn" onClick={() => go('login')}>{t('auth.toLogin')}</button>}
        {mode === 'login' && <button type="button" className="linkbtn small" style={{ alignSelf: 'center' }} onClick={() => go('recover')}>{t('auth.forgot')}</button>}
        <div className="row" role="group" aria-label={t('lang.label')}>
          {LANGS.map((l) => <button type="button" key={l.id} lang={l.id} className="btn sm" aria-pressed={lang === l.id} onClick={() => setLang(l.id)}>{l.label}</button>)}
        </div>
      </form>
      )}
      </div>
    </div>
  );
}
