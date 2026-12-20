import { z } from 'zod';

/** BCP-47 language tag → text. `en` is the fallback language; other languages are optional. */
export const LocalizedText = z
  .record(z.string(), z.string())
  .refine((t) => Object.keys(t).length > 0, 'at least one language is required')
  .meta({ id: 'LocalizedText', description: 'Text keyed by BCP-47 language tag, e.g. {"en": "...", "zh-CN": "..."}' });
export type LocalizedText = z.infer<typeof LocalizedText>;

export const Bbox = z
  .tuple([z.number(), z.number(), z.number(), z.number()])
  .meta({ id: 'Bbox', description: '[west, south, east, north] in EPSG:4326 degrees' });
export type Bbox = z.infer<typeof Bbox>;

export const TimeRange = z
  .object({ start: z.string().optional(), end: z.string().optional() })
  .meta({ id: 'TimeRange', description: 'ISO 8601 dates; an open end means "until now"' });
export type TimeRange = z.infer<typeof TimeRange>;

export const SemVer = z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, 'semantic version, e.g. 1.3.0');

/** Pick text for a language, falling back to English, then to any language. */
export function pickText(t: LocalizedText | undefined, lang: string): { text: string; lang: string; fallback: boolean } {
  if (!t) return { text: '', lang, fallback: false };
  const base = lang.split('-')[0];
  const hit = t[lang] ?? Object.entries(t).find(([k]) => k.split('-')[0] === base)?.[1];
  if (hit !== undefined) return { text: hit, lang, fallback: false };
  if (t.en !== undefined) return { text: t.en, lang: 'en', fallback: true };
  const [k, v] = Object.entries(t)[0] ?? ['', ''];
  return { text: v, lang: k, fallback: true };
}
