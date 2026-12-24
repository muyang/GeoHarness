import { createContext, useContext, useReducer, useRef, type ReactNode } from 'react';
import type { CasePackageData, Json, StoryDataset } from '../../lib/casePackage.ts';

type State =
  | { status: 'loading' }
  | { status: 'ready'; value: unknown; text?: string }
  | { status: 'error'; error: string };

interface ReaderData {
  payload: CasePackageData;
  datavars: Record<string, string | number>;
  load(datasetId: string): State | undefined;
  loadDef(def: StoryDataset | undefined): State | undefined;
  asset(path: string): string;
}

const Ctx = createContext<ReaderData | null>(null);

export function useReaderData(): ReaderData {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('case reader data used outside its provider');
  return ctx;
}

/** Resolve a story path (with `{$var}` interpolations) against the package file endpoint. */
export function readerAsset(payload: CasePackageData, path: string, vars: Record<string, string | number> = {}): string {
  const interpolated = path.replace(/\{\$([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const value = vars[name];
    return value === undefined || value === null ? '' : encodeURIComponent(String(value));
  });
  const clean = interpolated.replace(/^\/+/, '');
  const encoded = clean.split('/').map((part) => encodeURIComponent(part)).join('/');
  return payload.assetBase + encoded;
}

function fileName(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const obj = value as Json;
    if (typeof obj.file === 'string') return obj.file;
    if (typeof obj.package_template === 'string') return obj.package_template;
  }
  return undefined;
}

/** Read the dataset's `from` declaration in its documented forms. */
function fromKind(def: StoryDataset | undefined): { kind: 'file' | 'baseline' | 'output' | 'artifact' | 'unknown'; value: string } {
  const from = def?.from;
  if (typeof from === 'string') {
    if (from.startsWith('file:')) return { kind: 'file', value: from.slice(5) };
    if (from.startsWith('baseline:')) return { kind: 'baseline', value: from.slice(9) };
    if (from.startsWith('output:')) return { kind: 'output', value: from.slice(7) };
    return { kind: 'file', value: from };
  }
  if (from && typeof from === 'object') {
    const obj = from as Json;
    if (typeof obj.file === 'string') return { kind: 'file', value: obj.file };
    if (typeof obj.baseline === 'string') return { kind: 'baseline', value: obj.baseline };
    if (typeof obj.output === 'string') return { kind: 'output', value: obj.output };
    if (obj.artifact) return { kind: 'artifact', value: '' };
    if (typeof obj.package_template === 'string') return { kind: 'file', value: obj.package_template };
  }
  return { kind: 'unknown', value: '' };
}

export function CaseDataProvider({ payload, selectors, children }: { payload: CasePackageData; selectors: Record<string, string | number>; children: ReactNode }) {
  const cache = useRef<Map<string, State>>(new Map());
  const inflight = useRef<Set<string>>(new Set());
  const [, force] = useReducer((n: number) => n + 1, 0);

  function start(datasetId: string, def: StoryDataset | undefined): State | undefined {
    if (!def) return undefined;
    const from = fromKind(def);
    if (from.kind === 'baseline') {
      const value = (payload.baseline as Json | undefined)?.[from.value];
      const ready: State = { status: 'ready', value };
      cache.current.set(datasetId, ready);
      return ready;
    }
    if (from.kind === 'output') {
      const value = payload.baseline?.outputs?.[from.value] ?? payload.baseline?.summary?.[from.value];
      const ready: State = { status: 'ready', value };
      cache.current.set(datasetId, ready);
      return ready;
    }
    if (from.kind === 'artifact') {
      const ready: State = { status: 'error', error: 'This dataset is produced by a re-run; it is not recorded in the package.' };
      cache.current.set(datasetId, ready);
      return ready;
    }
    if (from.kind !== 'file' || !from.value) {
      const ready: State = { status: 'error', error: 'This dataset has no readable package file.' };
      cache.current.set(datasetId, ready);
      return ready;
    }
    const url = readerAsset(payload, from.value, selectors);
    // The file path can interpolate selector values (e.g. one image per
    // month). Include the resolved URL in the cache key so changing a selector
    // fetches the newly selected file instead of reusing the first one.
    const key = `${datasetId}|${url}`;
    const cached = cache.current.get(key);
    if (cached) return cached;
    const loading: State = { status: 'loading' };
    cache.current.set(key, loading);
    if (!inflight.current.has(key)) {
      inflight.current.add(key);
      const kind = def.kind;
      const request = kind === 'text'
        ? fetch(url).then(async (res) => {
          if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
          return { value: await res.text(), text: await Promise.resolve('') };
        })
        : kind === 'image'
          ? Promise.resolve({ value: { url } })
          : kind === 'grid'
            ? fetch(url).then(async (res) => {
              if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
              return { value: await res.arrayBuffer() };
            })
            : fetch(url).then(async (res) => {
              if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
              const text = await res.text();
              try { return { value: JSON.parse(text), text }; } catch { return { value: text, text }; }
            });
      request.then(
        (result) => {
          cache.current.set(key, { status: 'ready', ...result });
          force();
        },
        (error: unknown) => {
          cache.current.set(key, { status: 'error', error: error instanceof Error ? error.message : String(error) });
          force();
        },
      );
    }
    return loading;
  }

  // A fresh context object on every provider render is deliberate: dataset
  // loads finish asynchronously and force() re-renders this provider. Consumers
  // only rerender when the context value changes, so memoising it here would
  // leave every dataset stuck on "loading…" after its request returned.
  const api: ReaderData = {
    payload,
    datavars: selectors,
    asset: (path: string) => readerAsset(payload, path, selectors),
    load(datasetId: string) {
      const def = payload.story?.datasets?.[datasetId] as StoryDataset | undefined;
      return start(datasetId, def);
    },
    loadDef(def: StoryDataset | undefined) {
      if (!def) return undefined;
      // A dataset object has no stable id; use its JSON as cache key so inline
      // datasets (the grammar supports them) still load once.
      const id = `inline:${JSON.stringify(def)}`;
      return start(id, def);
    },
  };

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

/** Load a dataset by id. The provider starts the request on first use. */
export function useDataset(datasetId: string | undefined): State | undefined {
  const data = useReaderData();
  if (!datasetId) return undefined;
  return data.load(datasetId);
}

export function useInlineDataset(def: StoryDataset | undefined): State | undefined {
  const data = useReaderData();
  return data.loadDef(def);
}
