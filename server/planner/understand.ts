/**
 * Understanding a task beyond its fields: what kind of question it is, where it stands in its session, how large it
 * is, and whether the task as built still says what the message said. Pure rules over the TaskSpec (and the plan,
 * when there is one), applied after either reader (the rules or the language model), so both are held to the same
 * checks.
 */
import type { Plan, TaskSpec } from '../../shared/schema/index.ts';
import { blockingGaps } from '../../shared/schema/taskspec.ts';
import { expertiseFor } from '../expert/prompt.ts';

type Intent = NonNullable<TaskSpec['intent']>;
type Scope = NonNullable<TaskSpec['scope']>;
type Relation = NonNullable<TaskSpec['relation']>;
const t = (en: string, zh: string) => ({ en, 'zh-CN': zh });

const RANK = /\b(top|bottom|rank|ranking|highest|lowest|most|least|best|worst)\b|前\s*\d|后\s*\d|排名|排序|最高|最低|最多|最少/i;
const CHANGE = /\b(change[ds]?|trend|grow(?:th|n|ing)?|grew|declin\w*|increas\w*|decreas\w*|since \d{4}|between \d{4} and \d{4}|from \d{4} to \d{4})\b|变化|趋势|增长|下降|减少|增加/i;
const COMPARE = /\b(compare[ds]?|comparison|versus|vs\.?|against|differ\w*)\b|对比|比较|相比|差异/i;
const FIND = /\b(where|which (?:areas?|places?|parts?|regions?|districts?|countries|cities|counties|provinces|zones?))\b|哪里|哪些|哪个|何处/i;
/** A rate asked for in the message: one quantity per unit of another. */
export const RATE = /\bper\s+(?:\d[\d,.]*\s*(?:k|thousand|million)?\s*)?(?:capita|person|people|inhabitants?|residents?|population|household|km2|km²|square|sq\.?|hectare|ha)\b|每\s*(?:十万|百万|万|千|百)?\s*(?:人|户|平方公里|公顷)|人均|地均/i;
const YEAR = /\b(19[89]\d|20\d{2})\b|(19[89]\d|20\d{2})\s*年/g;

/** What kind of question the task is. */
export function intentOf(task: TaskSpec): Intent {
  const u = task.utterance.split('→').pop() ?? task.utterance;
  const all = `${task.utterance} ${task.interpretation?.canonical ?? ''}`;
  const comp = task.composite?.value;
  const first = task.outputs.value?.[0];
  const ask: Intent['ask'] =
    comp?.method === 'change' || comp?.criteria.some((c) => c.change) || (CHANGE.test(u) && !comp) ? 'change'
    : comp?.select || task.select || RANK.test(u) ? 'rank'
    : comp?.method === 'weighted_sum' ? 'relate'
    : COMPARE.test(u) ? 'compare'
    : first && (first.form === 'vector' || first.form === 'raster') ? 'show'
    : FIND.test(all) && !task.outputs.value?.some((o) => o.groupBy) ? 'find'
    : 'measure';
  const open = !task.goal.value || task.goal.status === 'missing' || blockingGaps(task).length > 0 || task.area.status === 'missing';
  return { ask, phase: open ? 'explore' : 'defined' };
}

const years = (task: TaskSpec): number[] => {
  const v = task.time.value as { start?: string; end?: string } | null | undefined;
  const a = Number(v?.start?.slice(0, 4)), b = Number(v?.end?.slice(0, 4));
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? Array.from({ length: Math.min(b - a + 1, 60) }, (_, i) => a + i) : [];
};

/**
 * How large the task is, with the reasons and the natural way to cut it. Three points make it "work": it is then
 * several pieces that different people can take, not one answer.
 */
export function scopeOf(task: TaskSpec, opts: { plan?: Plan | null; parts?: number; runs?: number } = {}): Scope {
  const reasons: Scope['reasons'] = [];
  let score = 0;
  let split: Scope['split'];
  const add = (n: number, en: string, zh: string) => { score += n; reasons.push(t(en, zh)); };
  const countries = task.area.value?.countries ?? [];
  const perCountry = task.outputs.value?.some((o) => o.groupBy === 'admin.boundary.l0');
  // Many countries compared country by country is one table; many countries each mapped by district is many maps.
  if (countries.length >= 3 && !perCountry) {
    add(countries.length >= 4 ? 3 : 2, `${countries.length} countries, each analysed below country level`, `${countries.length} 个国家，各自在国家以下层级分析`);
    split = { by: 'place', values: countries.slice(0, 40) };
  }
  const ys = years(task);
  const overTime = task.composite?.value?.method === 'change' || task.composite?.value?.criteria.some((c) => c.change?.mode === 'trend') || CHANGE.test(task.utterance);
  if (ys.length >= 3 && overTime) {
    add(ys.length >= 8 ? 2 : 1, `${ys.length} years (${ys[0]}–${ys.at(-1)}), one result per year`, `${ys.length} 个年份（${ys[0]}–${ys.at(-1)}），每年一个结果`);
    split ??= { by: 'year', values: [`${ys[0]}-${ys.at(-1)}`] };
  }
  const crit = task.composite?.value?.criteria.length ?? 0;
  if (crit >= 3) add(crit >= 4 ? 2 : 1, `${crit} indicators combined`, `综合 ${crit} 个指标`);
  const b = task.area.value?.bbox;
  if (b && (b[2] - b[0]) * (b[3] - b[1]) > 400 && !perCountry && task.outputs.value?.some((o) => o.groupBy && /l[2-5]$/.test(o.groupBy))) add(1, 'a large area analysed by district', '大范围按区县分析');
  if ((opts.parts ?? 0) >= 2) { add(opts.parts! >= 3 ? 2 : 1, `${opts.parts} separate questions in one message`, `一条消息里有 ${opts.parts} 个独立问题`); split ??= { by: 'manual', values: [] }; }
  const steps = opts.plan?.steps.length ?? 0;
  if (steps >= 8) add(steps >= 12 ? 2 : 1, `a plan of ${steps} steps`, `方案有 ${steps} 个步骤`);
  if ((opts.runs ?? 0) >= 4) add(1, `${opts.runs} runs in this session already`, `本会话已运行 ${opts.runs} 次`);
  return { level: score >= 3 ? 'work' : 'chat', score, reasons, ...(split ? { split } : {}) };
}

/** Does the task as built still say what the message said? Each finding is one sentence for the task card. */
export function consistency(task: TaskSpec): string[] {
  const zh = task.lang.startsWith('zh');
  const u = task.utterance.split('→').pop() ?? task.utterance;
  const out: string[] = [];
  const goal = task.goal.value ?? '';
  const rate = task.composite?.value?.method === 'ratio' || /per_capita|density|per_|rate|share|coverage|ratio/.test(goal) || task.outputs.value?.some((o) => /density|per_capita|rate|share|ratio/.test(o.semantic));
  if (RATE.test(u) && goal && !rate) out.push(zh ? `问题要的是比率（“${u.match(RATE)![0]}”），而任务只计算 ${goal}；请核对目标` : `the message asks for a rate ("${u.match(RATE)![0].trim()}"), but the task measures ${goal} alone; check the goal`);
  const tv = task.time.value as { start?: string; end?: string } | null | undefined;
  const said = [...u.matchAll(YEAR)].map((m) => m[1] ?? m[2]);
  const span = `${tv?.start ?? ''}/${tv?.end ?? ''}`;
  const inSpan = (y: string) => span.includes(y) || (!!tv?.start && !!tv?.end && y >= tv.start.slice(0, 4) && y <= tv.end.slice(0, 4));
  const missed = said.filter((y) => !inSpan(y) && !JSON.stringify(task.composite?.value?.criteria.map((c) => c.change) ?? []).includes(y));
  if (missed.length && tv) out.push(zh ? `问题提到 ${missed.join('、')} 年，任务时间为 ${tv.start ?? '…'}–${tv.end ?? '…'}；请核对` : `the message mentions ${missed.join(', ')}; the task period is ${tv.start ?? '…'}–${tv.end ?? '…'}; check it`);
  if (RANK.test(u) && /\d/.test(u.match(/\b(?:top|bottom)\s*\d+|[前后]\s*\d+/i)?.[0] ?? '') && !task.select && !task.composite?.value?.select) out.push(zh ? '问题要求只保留前/后若干个，任务没有记录这一筛选' : 'the message asks to keep only the top or bottom few; the task records no such selection');
  return out;
}

const ISO = /^(?:ne0:|ne1:|adm:)([A-Z]{3})\b/;

/**
 * Complete a task with its intent, its relation to the session, its scope and the consistency findings. Idempotent:
 * findings already listed are not repeated.
 */
export function understand(task: TaskSpec, opts: { relation?: Relation; plan?: Plan | null; parts?: number; runs?: number; iso3?: string | null } = {}): TaskSpec {
  const found = consistency(task);
  const had = task.interpretation?.checks ?? [];
  const checks = [...had, ...found.filter((c) => !had.includes(c))];
  const iso = task.area.value && !task.area.value.iso3 ? task.area.value.place?.match(ISO)?.[1] ?? (task.area.source === 'map' ? opts.iso3 ?? undefined : undefined) : undefined;
  const expertise = expertiseFor(task);
  return {
    ...task,
    ...(expertise.length ? { expertise } : {}),
    ...(iso ? { area: { ...task.area, value: { ...task.area.value!, iso3: iso } } } : {}),
    intent: intentOf(task),
    relation: opts.relation ?? task.relation ?? { kind: 'new' },
    scope: scopeOf(task, opts),
    ...(checks.length || task.interpretation ? { interpretation: { by: task.interpretation?.by ?? 'rules', canonical: task.interpretation?.canonical, assumptions: task.interpretation?.assumptions ?? [], checks } } : {}),
  };
}
