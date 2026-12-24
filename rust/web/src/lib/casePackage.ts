/** Types and small pure helpers for `solution-case/3` packages read by the case story. */

export type Json = Record<string, any>;

export interface CasePackageData {
  id: string;
  packageId?: string;
  schemaVersion?: string;
  profile?: string;
  manifest: Json;
  story: Json;
  recipe: Json;
  baseline: Json;
  lock?: Json | null;
  geocard?: Json | null;
  assetBase: string;
}

export interface StoryDataset {
  kind: 'table' | 'geometry' | 'grid' | 'text' | 'image' | 'tiles' | string;
  from?: Json | string;
  encoding?: { dtype?: string; byte_order?: string; scale?: number; offset?: number; nodata?: number | null; frames?: number };
  x?: { name?: string; start?: number; step?: number; n?: number };
  y?: { name?: string; start?: number; step?: number; n?: number };
  key?: string;
  label_field?: string;
  crs?: string;
  columns?: Json[];
  [key: string]: any;
}

export interface StoryMetric {
  label?: string;
  short?: string;
  unit?: string;
  unit_text?: string;
  digits?: number;
  scale?: number;
  signed?: boolean;
  hidden?: boolean;
  grid?: {
    dataset?: string;
    ramp?: { stops?: string[]; colors?: string[]; lo?: number; hi?: number; unit?: string };
    min?: number;
    max?: number;
    label?: string;
    classes?: { breaks?: (number | string)[]; colours?: string[]; colors?: string[]; labels?: string[] };
  };
  palette?: string[];
  classes?: any;
  [key: string]: any;
}

export interface StorySelector {
  id: string;
  label?: string;
  options?: { range?: { min: number; max: number; step?: number }; values?: (string | number)[]; dataset?: string; field?: string; [key: string]: any } | (string | number)[];
  default?: string | number | 'first' | 'last' | 'frames-default';
  ui?: string;
  [key: string]: any;
}

export interface StoryChapter {
  id: string;
  number?: string;
  short?: string;
  eyebrow?: string;
  title?: string;
  description?: string;
  insight?: string;
  caveat?: string;
  defaults?: { metric?: string; selected?: string; focus?: string; tab?: string; selectors?: Record<string, string | number> };
  stage?: StoryStage;
  [key: string]: any;
}

export interface StoryStage {
  map?: Json | null;
  side?: Json[];
  below?: Json[];
  side_folded?: boolean;
  [key: string]: any;
}

/** A localized string may be plain text, a `{en, zh-CN}` pair or an `{en, ...}` pair from a manifest. */
export function asText(value: unknown, lang: string, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value && typeof value === 'object') {
    const obj = value as Json;
    const zhFirst = lang.startsWith('zh');
    const keys = zhFirst ? ['zh-CN', 'zh', 'en'] : ['en', 'zh-CN', 'zh'];
    for (const key of keys) {
      const found = obj[key];
      if (typeof found === 'string' && found.trim()) return found;
    }
  }
  return fallback;
}

export function manifestText(manifest: Json, key: string, lang: string, fallback = ''): string {
  const direct = asText(manifest?.[key], lang, '');
  if (lang.startsWith('zh')) return direct || asText(manifest?.en?.[key], lang, fallback);
  const en = manifest?.en as Json | undefined;
  const english = typeof en?.[key] === 'string'
    ? en[key]
    : key === 'question' && typeof en?.purpose === 'string' ? en.purpose : '';
  return english || direct || fallback;
}

export function pickOption(selector: StorySelector): (string | number)[] {
  const options = selector?.options;
  if (Array.isArray(options)) return options;
  if (options && Array.isArray(options.values)) return options.values;
  const range = options && !Array.isArray(options) ? options.range : undefined;
  if (range && typeof range.min === 'number' && typeof range.max === 'number') {
    const step = typeof range.step === 'number' && range.step > 0 ? range.step : 1;
    const out: number[] = [];
    const n = Math.min(1000, Math.max(0, Math.round((range.max - range.min) / step)));
    for (let i = 0; i <= n; i += 1) out.push(Number((range.min + i * step).toFixed(10)));
    return out;
  }
  return [];
}

export function defaultSelectorValue(selector: StorySelector): string | number | undefined {
  const options = pickOption(selector);
  const wanted = selector?.default;
  if (wanted === 'first') return options[0];
  if (wanted === 'last') return options[options.length - 1];
  if (wanted === undefined || wanted === null || wanted === 'frames-default') return options[0];
  return wanted;
}

export function formatNumber(value: unknown, digits?: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value === null || value === undefined ? '—' : String(value);
  return value.toLocaleString(undefined, { maximumFractionDigits: digits ?? (Math.abs(value) >= 100 ? 0 : 3) });
}

export function storyDatasets(story: Json): Record<string, StoryDataset> {
  return (story?.datasets && typeof story.datasets === 'object' ? story.datasets : {}) as Record<string, StoryDataset>;
}

export function storyMetrics(story: Json): Record<string, StoryMetric> {
  return (story?.metrics && typeof story.metrics === 'object' ? story.metrics : {}) as Record<string, StoryMetric>;
}

export function storySelectors(story: Json): StorySelector[] {
  return Array.isArray(story?.selectors) ? (story.selectors as StorySelector[]) : [];
}

export function storyChapters(story: Json): StoryChapter[] {
  return Array.isArray(story?.chapters) ? (story.chapters as StoryChapter[]) : [];
}

export function defaultChapter(payload: CasePackageData): string {
  const land = payload.story?.page?.landing;
  if (typeof land === 'string' && land) return land;
  return storyChapters(payload.story)[0]?.id ?? 'overview';
}

export function heroValue(story: Json, baseline: Json, ref: Json | undefined, parameters: Json, selectors?: Record<string, string | number>): unknown {
  if (!ref) return undefined;
  if ('summary' in ref) {
    const key = ref.summary;
    const value = baseline?.summary?.[key];
    return value;
  }
  if ('parameter' in ref) return parameters?.[ref.parameter];
  if ('value' in ref) return ref.value;
  if ('run' in ref) return undefined;
  if ('dataset' in ref && 'field' in ref) {
    // A single-cell table reference (e.g. a baseline table exported to JSON). The
    // story blocks know how to load the full table; the hero uses the first row.
    return undefined;
  }
  if ('compare' in ref) return undefined;
  if ('rerun' in ref) return undefined;
  return undefined;
}

/** Suffix used by the package validator to reject internal network addresses in public packages. */
export function looksInternalUrl(value: string): boolean {
  return /(?:https?:\/\/)?(?:10\.\d{1,3}|127\.0\.0\.1|192\.168\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.)/.test(value);
}
