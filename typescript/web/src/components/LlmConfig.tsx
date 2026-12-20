import { useEffect, useState } from 'react';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { Icon } from './Icon.tsx';

export interface ProviderView {
  id: string; label: string; vendor: string; docs: string; keyEnv: string[];
  baseUrl: string; baseUrlDefault: string; baseUrlOverride: string; baseUrlEnv?: string;
  defaultModel: string; model: string; models: string[];
  configured: boolean;
  key: { source: 'saved' | 'env' | null; variable?: string; hint?: string };
}
export interface LlmSettings { enabled: boolean; provider: string; model: string; effort: string; maxAttempts: number; baseUrls?: Record<string, string>; models?: Record<string, string> }
export interface LlmView { available: boolean; credential: boolean; providers: ProviderView[] }
interface TestResult { ok: boolean; ms: number; model: string; reply?: string; models?: string[]; error?: string; status?: number }
type Reply = { settings: { llm: LlmSettings }; llm: LlmView };

/**
 * Per-provider LLM configuration: API key (write-only), base URL, model, and a connection test.
 * The key never comes back from the server; only its source and last four characters.
 */
export function LlmConfig({ llm, view, admin, onChange }: { llm: LlmSettings; view: LlmView; admin: boolean; onChange: (r: Reply) => void }) {
  const { t, num } = useI18n();
  const [sel, setSel] = useState(llm.provider);
  const p = view.providers.find((x) => x.id === sel) ?? view.providers[0];
  const [key, setKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [model, setModel] = useState(p?.model ?? '');
  const [base, setBase] = useState(p?.baseUrlOverride ?? '');
  const [busy, setBusy] = useState<'' | 'key' | 'test' | 'save'>('');
  const [test, setTest] = useState<TestResult | null>(null);
  const [fetched, setFetched] = useState<Record<string, string[]>>({});
  const [err, setErr] = useState('');

  // Reset the form when another provider is selected (or the server view changes).
  useEffect(() => { setModel(p?.model ?? ''); setBase(p?.baseUrlOverride ?? ''); setKey(''); setShowKey(false); setTest(null); setErr(''); }, [sel, p?.model, p?.baseUrlOverride]);
  // Ask the endpoint which models it really offers (token plans and gateways rarely carry the vendor's full list).
  useEffect(() => {
    if (!p?.key.source || fetched[p.id]) return;
    let live = true;
    api<{ models: string[] | null }>(`/settings/llm/models?provider=${p.id}`).then((r) => { if (live && r.models?.length) setFetched((f) => ({ ...f, [p.id]: r.models! })); }).catch(() => {});
    return () => { live = false; };
  }, [p?.id, p?.key.source, p?.baseUrl]);
  if (!p) return null;

  const call = async (what: typeof busy, f: () => Promise<Reply>) => {
    setBusy(what); setErr('');
    try { onChange(await f()); } catch (e) { setErr((e as Error).message); } finally { setBusy(''); }
  };
  const saveKey = (k: string) => call('key', () => api<Reply>('/settings/llm/key', { provider: p.id, key: k }, 'PUT')).then(() => setKey(''));
  const saveField = (patch: Partial<LlmSettings>) => call('save', () => api<Reply>('/settings', { llm: patch }, 'PUT'));
  const runTest = async () => {
    setBusy('test'); setTest(null); setErr('');
    try {
      const r = await api<TestResult>('/settings/llm/test', { provider: p.id, model: model.trim() || p.defaultModel });
      setTest(r);
      if (r.models?.length) setFetched((f) => ({ ...f, [p.id]: r.models! }));
    } catch (e) { setErr((e as Error).message); } finally { setBusy(''); }
  };

  const modelDirty = model.trim() !== p.model;
  const baseDirty = base.trim().replace(/\/$/, '') !== p.baseUrlOverride;
  const options = [...new Set([...(fetched[p.id] ?? []), ...p.models])];
  const active = llm.provider === p.id;
  const keyLine = p.key.source === 'saved' ? t('llm.key.saved', { hint: p.key.hint ?? '' })
    : p.key.source === 'env' ? t('llm.key.env', { v: p.key.variable ?? '', hint: p.key.hint ?? '' })
    : t('llm.key.none');

  return (
    <div className="llmcfg">
      {/* Said first, not after a form of greyed-out fields: why nothing here can be changed, and what can be done instead. */}
      {!admin && <div className="notice warn" role="note">{t('llm.adminOnly')} <a href="#/project/settings">{t('llm.projectInstead')}</a></div>}
      <div className="provider" role="tablist" aria-label={t('nw.provider')}>
        {view.providers.map((x) => (
          <button key={x.id} role="tab" aria-selected={sel === x.id} aria-pressed={sel === x.id} onClick={() => setSel(x.id)}>
            <span className="row between" style={{ flexWrap: 'nowrap' }}>
              <b>{x.label}</b>
              <span className={`dot ${x.configured ? 'ok' : ''}`} title={x.configured ? t('nw.keySet') : t('nw.keyMissing')} />
            </span>
            <small>{llm.provider === x.id ? <span className="inuse">{t('llm.inUse')}</span> : x.vendor}</small>
          </button>
        ))}
      </div>

      <div className="llmpanel" role="tabpanel">
        <div className="row between">
          <div>
            <b>{p.label}</b> <span className="muted small">{p.vendor}</span>
            <div className="xs muted">{p.docs.startsWith('http') ? <a href={p.docs} target="_blank" rel="noreferrer">{p.docs.replace(/^https:\/\//, '')} ↗</a> : p.docs}</div>
          </div>
          {active
            ? <span className={`tag ${view.credential ? 'ok' : 'warn'}`}>{view.credential ? t('llm.activeReady') : t('llm.activeNoKey')}</span>
            : <button className="btn sm" disabled={!admin || busy !== ''} onClick={() => saveField({ provider: p.id })}>{t('llm.useThis')}</button>}
        </div>

        {/* API key */}
        <div className="fld">
          <span className="l">{t('llm.apiKey')}</span>
          <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
            <div className="pwd">
              <input type={showKey ? 'text' : 'password'} className="mono" autoComplete="off" spellCheck={false} disabled={!admin}
                placeholder={p.key.source ? t('llm.key.replace') : (p.keyEnv[0] === 'MUSE_API_KEY' ? 'sk-…' : `${p.keyEnv[0]} …`)}
                value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && key.trim()) void saveKey(key.trim()); }} />
              <button type="button" className="iconbtn" onClick={() => setShowKey(!showKey)} aria-label={t(showKey ? 'llm.hide' : 'llm.show')} title={t(showKey ? 'llm.hide' : 'llm.show')}><Icon name={showKey ? 'eyeoff' : 'eye'} size={15} /></button>
            </div>
            <button className="btn primary" disabled={!admin || !key.trim() || busy !== ''} onClick={() => saveKey(key.trim())}>{busy === 'key' ? t('llm.saving') : t('llm.saveKey')}</button>
            {p.key.source === 'saved' && <button className="btn" disabled={!admin || busy !== ''} onClick={() => saveKey('')}>{t('llm.removeKey')}</button>}
          </div>
          <span className={`xs ${p.key.source ? '' : 'warn-t'}`}>
            <span className={`dot ${p.key.source ? 'ok' : ''}`} /> {keyLine}
            {p.key.source === 'saved' && p.keyEnv.some(Boolean) && <span className="muted"> · {t('llm.key.overrides', { v: p.keyEnv[0] })}</span>}
          </span>
        </div>

        {/* Base URL */}
        <div className="fld">
          <span className="l">{t('llm.baseUrl')} <span className="muted">{p.id === 'anthropic' ? t('llm.baseUrl.ant') : t('llm.baseUrl.compat')}</span></span>
          <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
            <input className="mono grow" disabled={!admin} placeholder={p.baseUrlDefault || (p.id === 'anthropic' ? 'https://api.anthropic.com' : 'https://…/v1')}
              value={base} onChange={(e) => setBase(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && baseDirty) void saveField({ baseUrls: { [p.id]: base.trim() } }); }} />
            {baseDirty && <button className="btn" disabled={!admin || busy !== ''} onClick={() => saveField({ baseUrls: { [p.id]: base.trim() } })}>{t('llm.save')}</button>}
            {p.baseUrlOverride && !baseDirty && <button className="btn" disabled={!admin || busy !== ''} onClick={() => saveField({ baseUrls: { [p.id]: '' } })}>{t('llm.reset')}</button>}
          </div>
          <span className="xs muted">
            {p.baseUrlOverride ? t('llm.baseUrl.custom') : p.baseUrlDefault ? t('llm.baseUrl.default', { url: p.baseUrlDefault }) : p.id === 'anthropic' ? t('llm.baseUrl.antDefault') : t('llm.baseUrl.required', { v: p.baseUrlEnv ?? '' })}
          </span>
        </div>

        {/* Model */}
        <div className="grid2">
          <label className="fld"><span className="l">{t('nw.model')}</span>
            <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
              <input className="mono grow" list={`models-${p.id}`} disabled={!admin} placeholder={p.defaultModel} value={model}
                onChange={(e) => setModel(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && modelDirty) void saveField({ models: { [p.id]: model.trim() || p.defaultModel } }); }} />
              {modelDirty && <button className="btn" disabled={!admin || busy !== ''} onClick={() => saveField({ models: { [p.id]: model.trim() || p.defaultModel } })}>{t('llm.save')}</button>}
            </div>
            <datalist id={`models-${p.id}`}>{options.map((m) => <option key={m} value={m} />)}</datalist>
            {fetched[p.id] && model.trim() && !fetched[p.id].includes(model.trim())
              ? (
                <span className="xs warn-t">
                  {t('llm.modelMissing', { model: model.trim() })}{' '}
                  {fetched[p.id].slice(0, 8).map((m) => (
                    <button key={m} type="button" className="chip-btn mono" disabled={!admin} onClick={() => { setModel(m); void saveField({ models: { [p.id]: m } }); }}>{m}</button>
                  ))}
                </span>
              )
              : <span className="xs muted">{fetched[p.id] ? t('llm.modelsFetched', { n: fetched[p.id].length }) : t('llm.modelsHint')}</span>}
          </label>
          {p.id === 'anthropic'
            ? <label className="fld"><span className="l">{t('nw.effort')}</span><select disabled={!admin} value={llm.effort} onChange={(e) => saveField({ effort: e.target.value })}>{['low', 'medium', 'high', 'xhigh', 'max'].map((m) => <option key={m}>{m}</option>)}</select></label>
            : <label className="fld"><span className="l">{t('nw.attempts')}</span><input type="number" min={1} max={6} disabled={!admin} value={llm.maxAttempts} onChange={(e) => saveField({ maxAttempts: Number(e.target.value) })} /></label>}
        </div>

        {/* Test */}
        <div className="row" style={{ gap: 10, alignItems: 'center' }}>
          <button className="btn" disabled={!admin || busy !== '' || !p.key.source} onClick={runTest}>
            <Icon name="play" size={14} /> {busy === 'test' ? t('llm.testing') : t('llm.test')}
          </button>
          {test && (test.ok
            ? <span className="small ok-t">✓ {t('llm.testOk', { model: test.model, ms: num(test.ms) })}{test.reply ? <> · <span className="mono">“{test.reply}”</span></> : null}{test.models ? ` · ${t('llm.modelsFetched', { n: test.models.length })}` : ''}</span>
            : <span className="small bad-t">✗ {test.status ? `${test.status} · ` : ''}{test.error}</span>)}
          {!p.key.source && <span className="xs muted">{t('llm.testNeedsKey')}</span>}
        </div>
        {err && <div className="notice bad">{err}</div>}
        <span className="xs muted">{t('llm.storage')}</span>
      </div>
    </div>
  );
}
