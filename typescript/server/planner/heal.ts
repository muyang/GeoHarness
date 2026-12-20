/**
 * A task stored before the catalogue changed can name a goal that no longer exists (a goal that was withdrawn, a
 * peer that left). Planning it as written would plan something else under its name; so it is rebuilt from what the
 * session already settled, or the user is asked.
 */
import type { TaskSpec } from '../../shared/schema/index.ts';
import { state } from '../store.ts';
import { compositeFromCriteria, goalById } from './taskparse.ts';

const known = (id?: string | null) => !!id && (id.startsWith('composite.') || !!goalById(id));
const BOX = /(-?\d{1,3}\.\d+),\s*(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+),\s*(-?\d{1,2}\.\d+)/;

export function staleGoals(task: TaskSpec): string[] {
  const ids = [task.goal.value ? String(task.goal.value) : '', ...(task.composite?.value?.criteria ?? []).map((c) => c.goal ?? '')];
  return [...new Set(ids.filter((g) => g.startsWith('kg:') && !goalById(g)))];
}

/** The task with its withdrawn goals replaced; `task: null` when nothing in the session says what it measures. */
export function healTask(task: TaskSpec, sessionId?: string, without: string[] = []): { task: TaskSpec | null; dropped: string[] } {
  const dropped = [...staleGoals(task), ...without];
  if (!dropped.length) return { task, dropped };
  const lang = task.lang ?? 'en';
  const text = task.interpretation?.canonical || task.utterance;
  const box = text.match(BOX)?.slice(1, 5).map(Number) as [number, number, number, number] | undefined;
  const bbox = box && box[0] < box[2] && box[1] < box[3] ? box : (task.area.value?.bbox as [number, number, number, number] | undefined);
  const map = bbox ? { bbox, selection: bbox.join(', ') } : {};
  // What this task, or the latest earlier task of its session, combined: its criteria that still exist. (A run
  // can carry the plan of a task other than its own, so tasks are found through the session's plans as well.)
  const runs = sessionId ? state.runs.filter((r) => r.sessionId === sessionId).reverse() : [];
  const ids = [...new Set(runs.flatMap((r) => [state.plans.find((p) => p.id === r.planId)?.taskId, r.taskId]))];
  const earlier = ids.map((id) => state.tasks.find((t) => t.id === id)).filter((t): t is TaskSpec => !!t && t.id !== task.id);
  for (const src of [task, ...earlier]) {
    const crit = (src.composite?.value?.criteria ?? []).flatMap((c) => (c.goal && known(c.goal) && !without.includes(c.goal) ? [{ goal: c.goal, direction: c.direction }] : []));
    const built = crit.length >= 2 ? compositeFromCriteria(text, map, lang, [], crit) : null;
    if (!built?.goal.value) continue;
    const checks = [...(task.interpretation?.checks ?? []), lang === 'zh-CN' ? `${dropped.join(', ')} 不是可按分区计算的目标，已略去；沿用本会话已确定的其余指标重新生成任务` : `${dropped.join(', ')} cannot be computed per zone as a goal and was left out; the task was rebuilt from the other indicators this session had settled`];
    return {
      dropped,
      task: { ...built, id: task.id, utterance: task.utterance, lang: task.lang, time: task.time.value ? task.time : built.time, relation: task.relation, ...(task.assets ? { assets: task.assets } : {}), ...(task.interpretation ? { interpretation: { ...task.interpretation, checks } } : {}) },
    };
  }
  return { task: null, dropped };
}
