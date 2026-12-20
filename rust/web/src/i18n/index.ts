import { useSyncExternalStore } from 'react';
import { en, type MessageKey } from './en.ts';
import { zh } from './zh.ts';
import { pickText, type LocalizedText } from '../../../shared/schema/common.ts';

export type Lang = 'en' | 'zh-CN';
export const LANGS: { id: Lang; label: string }[] = [
  { id: 'en', label: 'English' },
  { id: 'zh-CN', label: '中文' },
];
const DICTS: Record<Lang, Record<MessageKey, string>> = { en, 'zh-CN': zh };

// A stored value that is not one of the languages (an older build, a hand edit) must not blank the app.
const stored = localStorage.getItem('gh.lang');
let lang: Lang = stored === 'en' || stored === 'zh-CN' ? stored : navigator.language.startsWith('zh') ? 'zh-CN' : 'en';
const subs = new Set<() => void>();
document.documentElement.lang = lang;

export function setLang(l: Lang) {
  lang = l;
  localStorage.setItem('gh.lang', l);
  document.documentElement.lang = l;
  subs.forEach((f) => f());
}
export const getLang = () => lang;

export function translate(l: Lang, key: MessageKey | string, vars?: Record<string, string | number>): string {
  const s = (DICTS[l] as Record<string, string>)[key] ?? (en as Record<string, string>)[key] ?? key;
  return vars ? s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : `{${k}}`)) : s;
}

/** Hook: current language, translator and a picker for GeoCard metadata (with fallback marker). */
export function useI18n() {
  const l = useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => lang);
  const t = (key: MessageKey | string, vars?: Record<string, string | number>) => translate(l, key, vars);
  const pick = (text?: LocalizedText) => pickText(text, l);
  const num = (n: number, opts?: Intl.NumberFormatOptions) => new Intl.NumberFormat(l, opts).format(n);
  return { lang: l, t, pick, num, setLang };
}
