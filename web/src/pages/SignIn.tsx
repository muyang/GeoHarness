import { useState, type FormEvent } from 'react';
import { useI18n, LANGS } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { applySession } from '../lib/session.ts';
import { Icon } from '../components/Icon.tsx';

export function SignIn({ firstRun }: { firstRun: boolean }) {
  const { t, lang, setLang } = useI18n();
  const [mode, setMode] = useState<'login' | 'register'>(firstRun ? 'register' : 'login');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try { applySession(await api(`/auth/${mode}`, { name, password })); }
    catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };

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
          </ul>
        </div>
        <span className="si-foot">GeoNexus SDK 1.1.4</span>
      </aside>
      <div className="si-main">
      <form className="card pad-l stack" onSubmit={submit} aria-labelledby="si-title">
        <div className="brand-dark"><b>{t('app.name')}</b><span className="muted small">{t('app.tagline')}</span></div>
        <h1 id="si-title">{t(mode === 'login' ? 'auth.signIn' : 'auth.create')}</h1>
        {firstRun && <div className="notice info">{t('auth.firstRun')}</div>}
        <label className="fld"><span className="l">{t('auth.name')}</span><input autoComplete="username" value={name} onChange={(e) => setName(e.target.value)} required /></label>
        <label className="fld"><span className="l">{t('auth.password')}</span><input type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} value={password} onChange={(e) => setPassword(e.target.value)} required minLength={mode === 'register' ? 8 : undefined} />
          {mode === 'register' && <span className="xs muted">{t('auth.pwHint')}</span>}</label>
        {err && <div className="notice bad" role="alert">{err}</div>}
        <button className="btn pri" disabled={busy || !name || !password}>{t(mode === 'login' ? 'auth.signIn' : 'auth.create')}</button>
        <button type="button" className="btn" onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setErr(''); }}>{t(mode === 'login' ? 'auth.toRegister' : 'auth.toLogin')}</button>
        <div className="row" role="group" aria-label={t('lang.label')}>
          {LANGS.map((l) => <button type="button" key={l.id} lang={l.id} className="btn sm" aria-pressed={lang === l.id} onClick={() => setLang(l.id)}>{l.label}</button>)}
        </div>
      </form>
      </div>
    </div>
  );
}
