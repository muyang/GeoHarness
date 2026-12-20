/** Follow-ups about the result on screen ("only show these 10 on the map", "前20"), read by rules. */
import type { TaskSpec } from '../../shared/schema/index.ts';
import { blockingGaps } from '../../shared/schema/taskspec.ts';
import type { Place } from '../peers.ts';
import { newId } from '../store.ts';
import { parseTaskRules, type MapContext } from './taskparse.ts';

/** A question about something (not more detail for the open task). */
const ASKS_ABOUT = /^\s*(what|which|who|why|how|define|explain|tell me|describe|is there|are there|do you)\b|是什么|什么是|有哪些|为什么|如何|怎么|有没有/i;
const missing = (t: TaskSpec) => blockingGaps(t).length + (t.goal.value ? 0 : 1);
/**
 * The previous task lacked something (a goal, a place, a period) and this message supplies it: read both together, so
 * the conversation keeps building one task ("population density" … "in Nairobi" … "by county"). Not when the message
 * is a complete question of its own, or asks about something else ("what is NDVI?").
 */
export async function supplementTask(prev: TaskSpec, utterance: string, map: MapContext, lang: string | undefined, places: (text: string) => Promise<Place[]>): Promise<TaskSpec | null> {
  const before = missing(prev);
  if (!before || ASKS_ABOUT.test(utterance)) return null;
  const own = parseTaskRules(utterance, map, lang, { places: await places(utterance) });
  if (own.goal.value && !blockingGaps(own).length && own.area.status === 'explicit') return null;
  const text = `${prev.utterance}, ${utterance}`;
  const both = parseTaskRules(text, map, lang ?? prev.lang, { places: await places(text) });
  if (missing(both) >= before) return null;
  return { ...both, utterance: `${prev.utterance} → ${utterance}` };
}

// Words that point back at the result just shown ("these 10 countries", "这些国家", "them").
export const BACK = /\b(these|those|them|they|the same|the (?:\d{1,3}|ten|five|twenty) \w+|this (?:result|map|list))\b|这些|那些|[这那]\s*\d{0,3}\s*个|它们|他们|上面|刚才|上述|以上|结果/i;
// Asking to change what the map shows, not the analysis ("only show these on the map", "只在地图上显示这10个国家").
const VIEW_ONLY = /\b(only|just)\b[^.?!]*\b(show|display|map|draw|see|keep)\b|\b(show|display|map|draw)\b[^.?!]*\bonly\b|\bzoom (?:in )?(?:to|on)\b|\bfocus on (?:these|those|them)\b|只在地图|地图上只|只(?:显示|展示|画|标出|保留)|仅(?:显示|展示|保留)|聚焦|放大到/i;
// A new count for the selection ("top 20", "前20", "改成前5个").
const TOP_N = /\btop\s*(\d{1,3})\b|\b(\d{1,3})\s*(?:best|top|highest|lowest)\b|前\s*(\d{1,3})\s*(?:个|名|位)?/i;
export type FollowUp = { task: TaskSpec; view?: 'selection'; unclear?: boolean };
/**
 * A follow-up that talks about the result just shown. Read by rules, before anything else, so that "only show these
 * 10 countries on the map" never becomes a new question (an LLM reading it alone guesses a new task, e.g. GDP per
 * capita worldwide). A change of view keeps the task and the run; a new count re-plans the same task; anything else
 * that points back and changes nothing keeps the task and asks.
 */
export function aboutResult(prev: TaskSpec, utterance: string, own: TaskSpec): FollowUp | null {
  if (own.goal.value && own.goal.value !== prev.goal.value) return null;
  const top = utterance.match(TOP_N);
  const n = top ? Number(top[1] ?? top[2] ?? top[3]) : NaN;
  const sel = prev.composite?.value?.select;
  if (Number.isFinite(n) && n > 0 && prev.composite?.value && !(sel && sel.rule === 'top_n' && sel.value === n)) {
    const value = { ...prev.composite.value, select: { rule: 'top_n' as const, value: n } };
    return { task: { ...prev, id: newId('task'), utterance: `${prev.utterance} → ${utterance}`, composite: { ...prev.composite, value } } };
  }
  // A single-indicator answer: the same task keeping n zones, from the same end unless the message names one.
  if (Number.isFinite(n) && n > 0 && !prev.composite?.value && prev.goal.value && prev.select?.value !== n) {
    const rule = /\b(bottom|lowest|least)\b|最(?:低|少|小)|倒数/i.test(utterance) ? 'bottom_n' as const : /\b(top|highest|most)\b|最(?:高|多|大)/i.test(utterance) ? 'top_n' as const : prev.select?.rule ?? 'top_n';
    return { task: { ...prev, id: newId('task'), utterance: `${prev.utterance} → ${utterance}`, select: { rule, value: n } } };
  }
  if (VIEW_ONLY.test(utterance)) return { task: prev, view: 'selection' };
  if (BACK.test(utterance) && !own.goal.value) return { task: prev, unclear: true };
  return null;
}
