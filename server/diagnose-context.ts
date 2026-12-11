/** What the model is told about a failed run or plan, so its corrections fit the task: the task, the plan with each step's state, and cards that could stand in. */
import type { Plan, Run, TaskSpec } from '../shared/schema/index.ts';
import { cardIdOf } from '../shared/ref.ts';
import { getCard, visibleCards } from './store.ts';
import { diagnosisSkills } from './expert/prompt.ts';

const short = (id: string) => id.replace(/^gc:/, '');
export function diagnoseContext(task: TaskSpec | null, plan: Plan | null, run: Run | null, failedStep?: string): string {
  const lines: string[] = [];
  if (task) {
    lines.push(`Task: ${task.interpretation?.canonical || task.utterance.split(' → ').slice(-2).join(' → ')}`);
    lines.push(`Goal: ${task.goal.value ?? 'none'}${task.composite?.value ? `; criteria: ${task.composite.value.criteria.map((c) => `${c.goal ?? c.semantic} (${c.direction})`).join(', ')}` : ''}`);
    const t = task.time.value as { start?: string; end?: string } | null;
    if (t?.start) lines.push(`Period: ${t.start} → ${t.end ?? ''}`);
    const field = diagnosisSkills(task);
    if (field) lines.push(field);
  }
  if (plan?.steps.length) {
    const ev = new Map((run?.evidence ?? []).map((e) => [e.stepId, e]));
    lines.push('Plan steps (state):');
    for (const s of plan.steps.slice(0, 24)) {
      const e = ev.get(s.id);
      const bad = e?.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${(c.detail ?? '').slice(0, 160)}`).join(' | ');
      lines.push(`- ${s.id} ${short(s.cardId)} ${JSON.stringify(s.inputs)} → ${e ? (e.status === 'ok' ? `ok${e.cachedFrom ? ' (reused)' : ''}` : e.status) : 'not run'}${bad ? ` [${bad}]` : ''}`);
    }
  }
  // Other cards that produce what the failed step reads: what the user could switch to.
  const step = plan?.steps.find((s) => s.id === failedStep);
  if (step) {
    const cards = visibleCards();
    for (const ref of Object.values(step.inputs).filter((r) => r.startsWith('card:'))) {
      const id = cardIdOf(ref);
      const sem = id ? getCard(id)?.invocable?.outputs[0]?.semantic : undefined;
      if (!id || !sem) continue;
      const alt = cards.filter((c) => c.id !== id && c.type === 'data' && c.invocable?.binding.protocol !== 'catalog' && c.invocable?.outputs[0]?.semantic === sem).slice(0, 5);
      lines.push(`Input ${short(id)} holds "${sem}"; other cards with the same meaning: ${alt.length ? alt.map((c) => `${short(c.id)} (${c.discoverable.name.en})`).join('; ') : 'none'}`);
    }
  }
  return lines.join('\n').slice(0, 6500);
}
