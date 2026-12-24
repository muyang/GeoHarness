import { useEffect, useMemo, useState } from 'react';
import type { TaskSpec } from '../../../shared/schema/index.ts';
import type { CasePackageData, Json } from '../lib/casePackage.ts';
import { asText, defaultChapter, defaultSelectorValue, manifestText, storyChapters, storySelectors, storyMetrics } from '../lib/casePackage.ts';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { go, href, useRoute } from '../lib/router.ts';
import { update, type PlanResult } from '../lib/store.ts';
import { CaseDataProvider } from '../components/case/CaseData.tsx';
import { StoryStage } from '../components/case/Story.tsx';
import { ValueText } from '../components/case/values.tsx';
import { Spinner } from '../components/bits.tsx';
import './case.css';

function L(lang: string, en: string, zh: string) {
  return lang.startsWith('zh') ? zh : en;
}

export function CaseStory() {
  const { lang } = useI18n();
  const route = useRoute();
  const id = route[1] ?? '';
  const [payload, setPayload] = useState<CasePackageData | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setPayload(null);
    setError('');
    api<CasePackageData>(`/cases/${encodeURIComponent(id)}/story`).then(
      (value) => { if (live) setPayload(value); },
      (reason) => { if (live) setError(reason instanceof Error ? reason.message : String(reason)); },
    );
    return () => { live = false; };
  }, [id]);
  if (error) return <div className="notice bad">{L(lang, `Could not load this case: ${error}`, `无法加载案例：${error}`)}</div>;
  if (!payload) return <div className="case-loading"><Spinner /> <span className="muted">{L(lang, 'Loading case package…', '正在加载案例包…')}</span></div>;
  return <CaseReader key={payload.id} payload={payload} routeChapter={route[2]} />;
}

function CaseReader({ payload, routeChapter }: { payload: CasePackageData; routeChapter?: string }) {
  const { lang } = useI18n();
  const story = payload.story;
  const chapters = storyChapters(story);
  const first = defaultChapter(payload);
  const chapterId = routeChapter || first;
  const chapter = chapters.find((item) => item.id === chapterId) ?? chapters[0];
  const selectors = useMemo(() => {
    const initial: Record<string, string | number> = {};
    for (const selector of storySelectors(story)) {
      const value = defaultSelectorValue(selector);
      if (value !== undefined && value !== 'frames-default') initial[selector.id] = value as string | number;
    }
    if (chapter?.defaults?.selectors) {
      for (const [key, value] of Object.entries(chapter.defaults.selectors)) initial[key] = value;
    }
    return initial;
  }, [story, chapter?.id]);
  const [selectorValues, setSelectorValues] = useState<Record<string, string | number>>(selectors);
  useEffect(() => setSelectorValues(selectors), [selectors]);
  const metrics = storyMetrics(story);
  const currentMetric = typeof chapter?.defaults?.metric === 'string'
    ? chapter.defaults.metric
    : Object.keys(metrics)[0] ?? '';
  const [benchBusy, setBenchBusy] = useState(false);
  const [benchError, setBenchError] = useState('');
  const stage = (chapter?.stage ?? story.stage) as Json | undefined;
  const title = manifestText(payload.manifest, 'title', lang) || chapter?.title || payload.id;
  const subtitle = manifestText(payload.manifest, 'subtitle', lang);
  const question = manifestText(payload.manifest, 'question', lang);
  const hero: Json[] = Array.isArray(story.hero) ? story.hero : [];

  async function runBench(params: Json) {
    setBenchBusy(true);
    setBenchError('');
    try {
      const { task } = await api<{ task: TaskSpec }>(`/cases/${encodeURIComponent(payload.id)}/task`, { params, lang });
      const result = await api<PlanResult>('/plan', { task });
      if (!result.plan) {
        const detail = (result as PlanResult & { caseMessage?: string }).caseMessage;
        setBenchError(detail || L(lang, 'This recipe cannot run in this GeoHarness instance.', '此配方无法在当前 GeoHarness 实例中运行。'));
        return;
      }
      update((state) => ({
        task,
        planResult: result,
        lastRun: null,
        subtasks: [],
        compare: null,
        chat: [...state.chat, { role: 'system', text: L(lang, `Loaded case: ${title}`, `已加载案例：${title}`) }],
      }));
      go('workbench');
    } catch (reason) {
      setBenchError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBenchBusy(false);
    }
  }

  return (
    <CaseDataProvider payload={payload} selectors={selectorValues}>
      <div className="case-story-page">
      <header className="case-story-head">
        <a className="case-back" href={href('cases')}>← {L(lang, 'Cases & solutions', '案例与方案')}</a>
        <div className="case-eyebrow">
          {L(lang, 'Case package', '案例包')} {payload.profile ? `· ${payload.profile}` : ''} {payload.schemaVersion ? `· ${payload.schemaVersion}` : ''}
        </div>
        <h1>{title}</h1>
        {subtitle && <p className="case-subtitle">{subtitle}</p>}
        {hero.length > 0 && (
          <div className="case-hero">
            {hero.map((item, index) => (
              <div key={index} className="case-hero-item">
                <b className="tnum"><ValueText valueRef={item.value} item={item} /></b>
                <span className="xs muted">{asText(item.label, lang)}</span>
              </div>
            ))}
          </div>
        )}
        {question && <p className="case-question">{question}</p>}
        <div className="case-meta">
          {payload.manifest?.region && <span>{asText(payload.manifest.region, lang)}</span>}
          {payload.manifest?.trust?.level && <span className="tag ok">{String(payload.manifest.trust.level)}</span>}
          {typeof payload.manifest?.method === 'string' && <details><summary>{L(lang, 'Method and reading notes', '方法与阅读提示')}</summary><p>{asText(payload.manifest.method, lang)}</p></details>}
        </div>
      </header>

      {chapters.length > 1 && (
        <nav className="case-chapter-nav" aria-label={L(lang, 'Chapters', '章节')}>
          {chapters.map((item) => (
            <a key={item.id} href={href('story', payload.id, item.id)} className={item.id === chapter?.id ? 'on' : undefined}>
              {item.number && <span className="case-chapter-no">{item.number}</span>}
              <span>{asText(item.short ?? item.title ?? item.id, lang)}</span>
            </a>
          ))}
        </nav>
      )}

      {chapter && (chapter.description || chapter.insight || chapter.caveat) && (
        <section className="case-chapter-intro">
          {chapter.eyebrow && <span className="case-eyebrow">{chapter.eyebrow}</span>}
          <h2>{chapter.title ?? chapter.id}</h2>
          {chapter.description && <p>{chapter.description}</p>}
          {chapter.caveat && <p className="case-caveat">{chapter.caveat}</p>}
          {chapter.insight && <p className="case-insight">{chapter.insight}</p>}
        </section>
      )}

        {stage && (
          <StoryStage
            key={chapter?.id ?? 'stage'}
            story={story}
            stage={stage}
            chapter={chapter}
            currentMetric={currentMetric}
            selectors={selectorValues}
            setSelector={(key, value) => setSelectorValues((old) => ({ ...old, [key]: value }))}
            onBenchRun={runBench}
            benchBusy={benchBusy}
            benchError={benchError}
          />
        )}

      {(story.texts?.limitation || story.texts?.footer) && (
        <footer className="case-story-foot">
          {story.texts.limitation && <p><b>{L(lang, 'Limitations', '局限')}</b> {asText(story.texts.limitation, lang)}</p>}
          {story.texts.footer && <p className="xs muted">{asText(story.texts.footer, lang)}</p>}
        </footer>
      )}
      </div>
    </CaseDataProvider>
  );
}
