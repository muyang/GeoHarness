import { useEffect, useState } from 'react';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { Spinner } from './bits.tsx';
import { Icon } from './Icon.tsx';

interface OgeStatus { reachable: boolean; url?: string; account?: boolean; signed_in?: boolean; user?: string; error?: string; cards: number }

/** OGE (mgEarth) connection: catalogue state and the account used to run scripts. The password is write-only. */
export function OgeConfig({ admin }: { admin: boolean }) {
  const { t } = useI18n();
  const [st, setSt] = useState<OgeStatus | null>(null);
  const [user, setUser] = useState('');
  const [pwd, setPwd] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => { api<OgeStatus>('/oge/status').then(setSt, (e) => setErr((e as Error).message)); }, []);
  const save = async (clear = false) => {
    setBusy(true); setErr('');
    try { setSt(await api<OgeStatus>('/oge/account', clear ? {} : { username: user.trim(), password: pwd }, 'PUT')); setPwd(''); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="stack-s">
      <p className="small muted">{t('oge.hint')}</p>
      {!st ? <span className="small muted"><Spinner /> …</span> : (
        <div className="stack-s">
          <span className="small">{st.reachable ? <span className="ok-t">● {t('oge.bridgeUp', { n: st.cards })}</span> : <span className="bad-t">● {t('oge.bridgeDown')}</span>} <span className="mono xs muted">{st.url}</span></span>
          <span className="small">{st.signed_in ? <span className="ok-t">✓ {t('oge.signedIn', { user: st.user ?? '' })}</span> : st.account ? <span className="bad-t">✗ {st.error ?? t('oge.signInFailed')}</span> : <span className="warn-t">{t('oge.noAccount')}</span>}</span>
        </div>
      )}
      {admin && (
        <div className="grid2">
          <label className="fld"><span className="l">{t('oge.user')}</span><input autoComplete="off" value={user} onChange={(e) => setUser(e.target.value)} /></label>
          <label className="fld"><span className="l">{t('oge.password')}</span>
            <div className="pwd">
              <input type={show ? 'text' : 'password'} autoComplete="new-password" value={pwd} onChange={(e) => setPwd(e.target.value)} />
              <button type="button" className="iconbtn" onClick={() => setShow(!show)} aria-label={t(show ? 'llm.hideKey' : 'llm.showKey')}><Icon name={show ? 'eyeoff' : 'eye'} size={15} /></button>
            </div>
          </label>
        </div>
      )}
      {admin && (
        <div className="row" style={{ gap: 6 }}>
          <button className="btn sm pri" disabled={busy || !user.trim() || !pwd} onClick={() => save()}>{busy ? <Spinner /> : null}{t('oge.save')}</button>
          {st?.account && <button className="btn sm ghost" disabled={busy} onClick={() => save(true)}>{t('oge.remove')}</button>}
        </div>
      )}
      {err && <span className="small bad-t">{err}</span>}
    </div>
  );
}
