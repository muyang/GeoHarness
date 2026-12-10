import { z } from 'zod';
import Anthropic from '@anthropic-ai/sdk';
import { state } from '../store.ts';
import { savedKey } from './secrets.ts';
import { ctxProject } from '../context.ts';

/**
 * LLM providers for the planner. Claude uses the Anthropic SDK (structured outputs); the others are
 * called through their OpenAI-compatible chat-completions endpoints in JSON mode, and their answers
 * are validated with the same zod schemas. A key saved under GeoNodes & settings (kept outside the
 * repo, see secrets.ts) wins over the environment; neither is ever sent to the browser. Model and
 * base URL are set per provider; default model ids are only starting points.
 */
export type ProviderId = 'anthropic' | 'openai' | 'xai' | 'deepseek' | 'qwen' | 'kimi' | 'gemini' | 'muse';

export interface ProviderDef {
  id: ProviderId;
  label: string;
  vendor: string;
  /** Environment variables checked for the key, in order. */
  keyEnv: string[];
  baseUrl?: string;
  baseUrlEnv?: string;
  defaultModel: string;
  models: string[];
  docs: string;
}

export const PROVIDERS: ProviderDef[] = [
  { id: 'anthropic', label: 'Claude', vendor: 'Anthropic', keyEnv: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_PROFILE'], baseUrlEnv: 'ANTHROPIC_BASE_URL', defaultModel: 'claude-opus-5-5', models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], docs: 'https://platform.claude.com' },
  { id: 'openai', label: 'ChatGPT', vendor: 'OpenAI', keyEnv: ['OPENAI_API_KEY'], baseUrl: 'https://api.openai.com/v1', baseUrlEnv: 'OPENAI_BASE_URL', defaultModel: 'gpt-5', models: ['gpt-5', 'gpt-5-mini', 'gpt-4.1'], docs: 'https://platform.openai.com' },
  { id: 'xai', label: 'Grok', vendor: 'xAI', keyEnv: ['XAI_API_KEY'], baseUrl: 'https://api.x.ai/v1', baseUrlEnv: 'XAI_BASE_URL', defaultModel: 'grok-4', models: ['grok-4', 'grok-3', 'grok-3-mini'], docs: 'https://docs.x.ai' },
  { id: 'deepseek', label: 'DeepSeek', vendor: 'DeepSeek', keyEnv: ['DEEPSEEK_API_KEY'], baseUrl: 'https://api.deepseek.com/v1', baseUrlEnv: 'DEEPSEEK_BASE_URL', defaultModel: 'deepseek-chat', models: ['deepseek-chat', 'deepseek-reasoner'], docs: 'https://api-docs.deepseek.com' },
  { id: 'qwen', label: 'Qwen', vendor: 'Alibaba Cloud (DashScope)', keyEnv: ['DASHSCOPE_API_KEY', 'QWEN_API_KEY'], baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', baseUrlEnv: 'QWEN_BASE_URL', defaultModel: 'qwen-plus', models: ['qwen-max', 'qwen-plus', 'qwen-turbo'], docs: 'https://help.aliyun.com/zh/model-studio' },
  { id: 'kimi', label: 'Kimi', vendor: 'Moonshot AI', keyEnv: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'], baseUrl: 'https://api.moonshot.cn/v1', baseUrlEnv: 'KIMI_BASE_URL', defaultModel: 'kimi-k2-turbo-preview', models: ['kimi-k2-turbo-preview', 'moonshot-v1-32k'], docs: 'https://platform.moonshot.cn' },
  { id: 'gemini', label: 'Gemini', vendor: 'Google', keyEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', baseUrlEnv: 'GEMINI_BASE_URL', defaultModel: 'gemini-2.5-pro', models: ['gemini-2.5-pro', 'gemini-2.5-flash'], docs: 'https://ai.google.dev' },
  { id: 'muse', label: 'Muse', vendor: 'OpenAI-compatible endpoint', keyEnv: ['MUSE_API_KEY'], baseUrlEnv: 'MUSE_BASE_URL', defaultModel: 'muse', models: [], docs: 'Set MUSE_BASE_URL (OpenAI-compatible /chat/completions) and MUSE_API_KEY' },
];

export const provider = (id?: string) => PROVIDERS.find((p) => p.id === id) ?? PROVIDERS[0];
const envKey = (p: ProviderDef) => p.keyEnv.find((k) => process.env[k]);
export const providerKey = (p: ProviderDef) => savedKey(p.id) ?? (envKey(p) ? process.env[envKey(p)!] : undefined);
/** Where the key comes from: saved in settings, an environment variable, or nowhere. */
export const keySource = (p: ProviderDef): { source: 'saved' | 'env' | null; variable?: string; hint?: string } => {
  const saved = savedKey(p.id);
  const hint = (k: string) => (k.length >= 12 ? `…${k.slice(-4)}` : '••••');
  if (saved) return { source: 'saved', hint: hint(saved) };
  const v = envKey(p);
  if (!v) return { source: null };
  return { source: 'env', variable: v, hint: v === 'ANTHROPIC_PROFILE' ? undefined : hint(process.env[v]!) };
};
/** Base URL without override: environment variable, then the provider's public endpoint. */
export const providerDefaultBaseUrl = (p: ProviderDef) => ((p.baseUrlEnv && process.env[p.baseUrlEnv]) || p.baseUrl || '').replace(/\/$/, '');
export const providerBaseUrl = (p: ProviderDef) => (state.settings.llm.baseUrls?.[p.id] || providerDefaultBaseUrl(p)).replace(/\/$/, '');
const projectLlm = () => { const id = ctxProject(); return id ? state.projects.find((x) => x.id === id)?.llm : undefined; };
export const providerModel = (p: ProviderDef) => (projectLlm()?.provider === p.id && projectLlm()?.model) || state.settings.llm.models?.[p.id] || (state.settings.llm.provider === p.id && state.settings.llm.model) || p.defaultModel;
/** The provider for this request: the project's choice when it has one, else the server's. */
export const activeProviderId = () => projectLlm()?.provider || state.settings.llm.provider;
export const providerConfigured = (p: ProviderDef) => !!providerKey(p) && (p.id === 'anthropic' || !!providerBaseUrl(p));

/** What the settings page may see: never the key itself (only its source and, for admins, last four characters). */
export function providerStatus(withHints = false) {
  return PROVIDERS.map((p) => {
    const k = keySource(p);
    return {
      id: p.id, label: p.label, vendor: p.vendor, keyEnv: p.keyEnv, docs: p.docs,
      baseUrl: providerBaseUrl(p), baseUrlDefault: providerDefaultBaseUrl(p), baseUrlOverride: state.settings.llm.baseUrls?.[p.id] ?? '', baseUrlEnv: p.baseUrlEnv,
      defaultModel: p.defaultModel, model: providerModel(p), models: p.models,
      configured: providerConfigured(p),
      key: { source: k.source, variable: k.variable, hint: withHints ? k.hint : undefined },
    };
  });
}

/** Anthropic client for the current key and base URL (rebuilt when either changes). */
let anthropic: { sig: string; client: Anthropic } | undefined;
export function anthropicClient(): Anthropic {
  const p = provider('anthropic');
  const key = savedKey('anthropic');
  const base = providerBaseUrl(p);
  const sig = `${key ?? ''}|${base}`;
  if (anthropic?.sig !== sig) anthropic = { sig, client: new Anthropic({ ...(key ? { apiKey: key } : {}), ...(base ? { baseURL: base } : {}) }) };
  return anthropic.client;
}

/** The models an endpoint offers (GET /models; Anthropic: models.list), cached for 10 minutes per provider, key and base URL. */
const modelCache = new Map<string, { at: number; models: string[] }>();
export async function listModels(p: ProviderDef): Promise<string[] | undefined> {
  const key = providerKey(p);
  if (!key) return undefined;
  const base = providerBaseUrl(p);
  const sig = `${p.id}|${base}|${key.slice(-6)}`;
  const hit = modelCache.get(sig);
  if (hit && Date.now() - hit.at < 600_000) return hit.models;
  let models: string[] | undefined;
  try {
    if (p.id === 'anthropic') {
      models = [];
      for await (const m of anthropicClient().models.list({ limit: 100 })) models.push(m.id);
    } else if (base) {
      const r = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
      if (r.ok) models = (((await r.json()) as { data?: { id: string }[] }).data ?? []).map((m) => m.id.replace(/^models\//, '')).sort();
    }
  } catch { models = undefined; }
  if (models?.length) modelCache.set(sig, { at: Date.now(), models });
  return models;
}

/** Chat models first: image, audio, video and embedding models are not useful for planning. */
export const chatModels = (ms: string[]) => ms.filter((m) => !/image|audio|tts|asr|wan\d|video|embed|rerank|realtime/i.test(m));

export interface TestResult { ok: boolean; ms: number; model: string; reply?: string; models?: string[]; error?: string; status?: number }

/** Checks a provider: lists its models (when the API offers that) and makes one tiny call with the selected model. */
export async function testProvider(p: ProviderDef, model = providerModel(p)): Promise<TestResult> {
  const t0 = Date.now();
  const done = (r: Omit<TestResult, 'ms' | 'model'>): TestResult => ({ ...r, ms: Date.now() - t0, model });
  if (!providerKey(p)) return done({ ok: false, error: 'no API key' });
  let models: string[] | undefined;
  try {
    if (p.id === 'anthropic') {
      const c = anthropicClient();
      try {
        models = [];
        for await (const m of c.models.list({ limit: 100 })) models.push(m.id);
      } catch { models = undefined; }
      const r = await c.messages.create({ model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with the word OK.' }] });
      const text = r.content.map((b) => (b.type === 'text' ? b.text : '')).join('').trim();
      return done({ ok: true, reply: text.slice(0, 80), models });
    }
    const base = providerBaseUrl(p);
    if (!base) return done({ ok: false, error: `no base URL (${p.baseUrlEnv})` });
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${providerKey(p)}` };
    models = await listModels(p);
    const res = await fetch(`${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with the word OK.' }] }), signal: AbortSignal.timeout(60_000) });
    const body = (await res.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[]; error?: { message?: string } | string };
    if (!res.ok) return done({ ok: false, status: res.status, error: (typeof body.error === 'string' ? body.error : body.error?.message) ?? res.statusText, models });
    return done({ ok: true, reply: (body.choices?.[0]?.message?.content ?? '').trim().slice(0, 80), models });
  } catch (e) {
    const err = e as { status?: number; message?: string };
    return done({ ok: false, status: err.status, error: (err.message ?? String(e)).slice(0, 300), models });
  }
}

export class LlmHttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/**
 * One chat-completions call in JSON mode; the reply is parsed and validated against `schema`.
 * Returns the parsed value, or `null` with the validation error so the caller can ask for a correction.
 */
export async function chatJson<T>(p: ProviderDef, model: string, messages: { role: 'system' | 'user' | 'assistant'; content: string }[], schema: z.ZodType<T>): Promise<{ value: T | null; text: string; error?: string; model: string }> {
  const base = providerBaseUrl(p);
  if (!base) throw new LlmHttpError(0, `${p.label}: no base URL configured (${p.baseUrlEnv})`);
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${providerKey(p)}` },
    body: JSON.stringify({ model, messages, response_format: { type: 'json_object' } }),
    signal: AbortSignal.timeout(180_000),
  });
  const body = (await res.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[]; model?: string; error?: { message?: string } };
  if (!res.ok) {
    let msg = `${p.label} ${res.status}: ${body.error?.message ?? 'request failed'}`;
    // A wrong model name is the commonest mistake with token plans and gateways: say which names would work.
    if (res.status === 404 || /model.*(not|exist|found)/i.test(body.error?.message ?? '')) {
      const ms = await listModels(p);
      if (ms?.length && !ms.includes(model)) msg += ` — "${model}" is not offered by ${base}; available: ${chatModels(ms).slice(0, 10).join(', ')}`;
    }
    throw new LlmHttpError(res.status, msg);
  }
  const text = body.choices?.[0]?.message?.content ?? '';
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  try {
    const parsed = schema.safeParse(JSON.parse(json ?? text));
    if (parsed.success) return { value: parsed.data, text, model: body.model ?? model };
    return { value: null, text, error: parsed.error.issues.slice(0, 6).map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), model: body.model ?? model };
  } catch (e) {
    return { value: null, text, error: `not JSON: ${(e as Error).message}`, model: body.model ?? model };
  }
}

/** The JSON Schema of a zod type, for providers without native structured output. */
export const schemaText = (schema: z.ZodType) => JSON.stringify(z.toJSONSchema(schema));
