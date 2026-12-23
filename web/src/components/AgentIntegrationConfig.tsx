import { useEffect, useState } from 'react';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { Spinner } from './bits.tsx';

type Slot = 'sdg' | 'satellite';
type Source = 'settings' | 'environment' | null;

interface AgentConfigHealth {
  ok: boolean | null;
  latencyMs?: number;
  checkedAt?: string;
  error?: string | null;
}

interface AgentConfigView {
  slot: Slot;
  configured: boolean;
  source: Source;
  id: string;
  name: string;
  kind: string;
  url: string;
  agentId?: string | null;
  apiKeyConfigured: boolean;
  bearerTokenConfigured: boolean;
  health?: AgentConfigHealth | null;
}

/**
 * Settings-page configuration for the two external agent integrations.
 * Credentials are write-only: the server stores them in a 0600 file and never
 * returns their values, only whether they are configured.
 */
export function AgentIntegrationConfig({ slot, admin }: { slot: Slot; admin: boolean }) {
  const { t } = useI18n();
  const [st, setSt] = useState<AgentConfigView | null>(null);
  const [url, setUrl] = useState('');
  const [agentId, setAgentId] = useState('satellite');
  const [apiKey, setApiKey] = useState('');
  const [bearerToken, setBearerToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const apply = (view: AgentConfigView) => {
    setSt(view);
    setUrl(view.url ?? '');
    setAgentId(view.agentId || 'satellite');
  };

  const load = async () => {
    setErr('');
    try {
      apply(await api<AgentConfigView>(`/agent/config/${slot}`));
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  useEffect(() => { void load(); }, [slot]);

  const save = async () => {
    setBusy(true);
    setErr('');
    try {
      const body: Record<string, unknown> = { url: url.trim() };
      if (slot === 'satellite') body.agentId = agentId.trim() || 'satellite';
      if (apiKey.trim()) body.apiKey = apiKey.trim();
      if (slot === 'satellite' && bearerToken.trim()) body.bearerToken = bearerToken.trim();
      apply(await api<AgentConfigView>(`/agent/config/${slot}`, body, 'PUT'));
      setApiKey('');
      setBearerToken('');
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!confirm(t('agentcfg.removeConfirm'))) return;
    setBusy(true);
    setErr('');
    try {
      apply(await api<AgentConfigView>(`/agent/config/${slot}`, undefined, 'DELETE'));
      setApiKey('');
      setBearerToken('');
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const hint = slot === 'sdg' ? 'agentcfg.sdg.hint' : 'agentcfg.sat.hint';
  const keyLabel = slot === 'sdg' ? 'agentcfg.sdg.keyLabel' : 'agentcfg.sat.appKeyLabel';
  const keySet = slot === 'sdg' ? 'agentcfg.sdg.keySet' : 'agentcfg.sat.appKeySet';
  const keyMissing = slot === 'sdg' ? 'agentcfg.sdg.keyMissing' : 'agentcfg.sat.appKeyMissing';
  const placeholder = slot === 'sdg'
    ? 'http://192.168.100.239:8099'
    : 'http://192.168.100.240:5173';
  const canSave = Boolean(st) && url.trim() !== ''
    && (st!.apiKeyConfigured || apiKey.trim() !== '')
    && (slot !== 'satellite' || st!.bearerTokenConfigured || bearerToken.trim() !== '');

  return (
    <div className="stack-s">
      <p className="small muted">{t(hint)}</p>
      {!st ? <span className="small muted"><Spinner /> …</span> : (
        <div className="stack-s">
          <span className="small">
            {st.configured ? (
              st.health?.ok === true
                ? <span className="ok-t">● {t('agentcfg.reachable')}</span>
                : st.health?.ok === false
                  ? <span className="bad-t" title={st.health.error ?? ''}>● {t('agentcfg.unreachable')}</span>
                  : <span className="warn-t">● {t('agentcfg.healthUnknown')}</span>
            ) : <span className="warn-t">● {t('agentcfg.notConfigured')}</span>}
            {st.url && <span className="mono xs muted" style={{ marginLeft: 6 }}>{st.url}</span>}
            <button type="button" className="linkbtn xs" style={{ marginLeft: 8 }} onClick={() => void load()}>{t('agentcfg.refresh')}</button>
          </span>
          <span className="small">
            {st.apiKeyConfigured
              ? <span className="ok-t">✓ {t(keySet)}</span>
              : <span className="warn-t">{t(keyMissing)}</span>}
            {slot === 'satellite' && (
              <span style={{ marginLeft: 10 }}>
                {st.bearerTokenConfigured
                  ? <span className="ok-t">✓ {t('agentcfg.sat.bearerSet')}</span>
                  : <span className="warn-t">{t('agentcfg.sat.bearerMissing')}</span>}
              </span>
            )}
          </span>
          {st.source && <span className="xs muted">{t(`agentcfg.source.${st.source}`)}</span>}
        </div>
      )}
      {admin && st && (
        <div className="stack-s">
          <div className="grid2">
            <label className="fld">
              <span className="l">{t('agentcfg.endpoint')}</span>
              <input className="mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={placeholder} />
            </label>
            {slot === 'satellite' && (
              <label className="fld">
                <span className="l">{t('agentcfg.agentId')}</span>
                <input value={agentId} onChange={(e) => setAgentId(e.target.value)} placeholder="satellite" />
              </label>
            )}
            <label className="fld">
              <span className="l">{t(keyLabel)}</span>
              <input
                type="password"
                autoComplete="new-password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={st.apiKeyConfigured ? t('agentcfg.keepSecret') : ''}
              />
            </label>
            {slot === 'satellite' && (
              <label className="fld">
                <span className="l">{t('agentcfg.sat.bearerLabel')}</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={bearerToken}
                  onChange={(e) => setBearerToken(e.target.value)}
                  placeholder={st.bearerTokenConfigured ? t('agentcfg.keepSecret') : ''}
                />
              </label>
            )}
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className="btn sm pri" disabled={busy || !canSave} onClick={() => void save()}>
              {busy ? <Spinner /> : null}{t('agentcfg.save')}
            </button>
            {st.source === 'settings' && (
              <button type="button" className="btn sm ghost" disabled={busy} onClick={() => void remove()}>
                {t('agentcfg.remove')}
              </button>
            )}
          </div>
        </div>
      )}
      {err && <span className="small bad-t">{err}</span>}
    </div>
  );
}
