import { useSyncExternalStore } from 'react';
import { api } from './api.ts';

/** What the sidebar and the project's tabs say about the team's tasks: how many are open, and how many wait on me. */
export interface TeamSummary { active: number; mine: number }
interface Item { status: string; assignee?: string; parts?: Item[] }

const DONE = new Set(['done', 'cancelled']);
let sum: TeamSummary = { active: 0, mine: 0 };
const subs = new Set<() => void>();

/** Recount from a /board answer (the board page passes on every answer it gets). */
export function noteBoard(d: { tasks: Item[]; me: string }) {
  const live = d.tasks.filter((x) => !DONE.has(x.status));
  // A task split into parts is worked on part by part: count the parts, not the task.
  const mine = d.tasks.flatMap((x) => (x.parts?.length ? x.parts : [x])).filter((x) => x.assignee === d.me && !DONE.has(x.status)).length;
  if (live.length === sum.active && mine === sum.mine) return;
  sum = { active: live.length, mine };
  subs.forEach((f) => f());
}
export const refreshTeam = () => api<{ tasks: Item[]; me: string }>('/board').then(noteBoard).catch(() => {});
export function useTeam(): TeamSummary {
  return useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => sum);
}

/**
 * A connect command, shown once: creating a local project switches to it, and the switch remounts the page,
 * so the command is kept here until its box is closed.
 */
let pending: { projectId: string; command: string } | null = null;
export const keepCommand = (projectId: string, command: string | null) => { pending = command ? { projectId, command } : null; };
/** The command for this project, if one is waiting to be read. */
export const pendingConnect = (projectId: string) => (pending?.projectId === projectId ? pending.command : null);
