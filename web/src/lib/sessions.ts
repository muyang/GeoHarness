import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { Run } from '../../../shared/schema/index.ts';
import { api, setSessionHeader } from './api.ts';
import { getApp, update, useApp, type ChatMsg, type PlanResult, type SubTask } from './store.ts';

/** A saved chat session (conversation) of the current project. */
export interface SessionBrief {
  id: string; title: string; pinned: boolean; createdAt: string; updatedAt: string; userId: string; by?: string;
  messages: number; runs: number; lastStatus?: Run['status']; goal: string | null; area: string | null;
}
interface SessionFull extends SessionBrief {
  chat: ChatMsg[]; task: unknown; planResult: PlanResult | null; lastRun: Run | null; subtasks: SubTask[]; assets?: string[];
  history: { id: string; status: Run['status']; createdAt: string; label?: string; taskId: string }[];
}

const lastKey = (pid: string) => `gh.sess.${pid}`;
const EMPTY = { chat: [], task: null, planResult: null, lastRun: null, subtasks: [], compare: null, jobId: null, assets: [] as string[] };

// ── List of sessions, shared by the rail and the projects page ──
let list: SessionBrief[] = [];
let listPid = '';
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
export async function refreshSessions(pid: string, q = '') {
  const r = await api<{ sessions: SessionBrief[] }>(`/conversations${q ? `?q=${encodeURIComponent(q)}` : ''}`).catch(() => ({ sessions: [] }));
  list = r.sessions; listPid = pid; emit();
  return list;
}
export const useSessions = () => useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => list);
export const sessionsProject = () => listPid;

/** What is saved: the conversation and the state it reached (runs by id, not their evidence). */
function snapshot() {
  const a = getApp();
  return {
    chat: a.chat,
    task: a.task,
    planResult: a.planResult,
    lastRunId: a.lastRun?.id ?? null,
    assets: a.assets ?? [],
    subtasks: (a.subtasks ?? []).map((x) => ({ label: x.label, task: x.task, planResult: x.planResult, run: null, runId: x.run?.id ?? x.runId })),
  };
}

export async function newSession(pid: string) {
  await flush();
  const b = await api<SessionBrief>('/conversations', {});
  setSessionHeader(b.id);
  localStorage.setItem(lastKey(pid), b.id);
  update({ ...EMPTY, session: { id: b.id, projectId: pid } });
  saved = JSON.stringify(snapshot());
  void refreshSessions(pid);
  return b;
}

export async function openSession(id: string, pid: string) {
  await flush();
  const r = await api<SessionFull>(`/conversations/${id}`);
  const subtasks = await Promise.all((r.subtasks ?? []).map(async (x) => ({ ...x, run: x.runId ? await api<{ run: Run }>(`/runs/${x.runId}`).then((y) => y.run).catch(() => null) : null })));
  setSessionHeader(r.id);
  localStorage.setItem(lastKey(pid), r.id);
  update({ ...EMPTY, session: { id: r.id, projectId: pid }, chat: r.chat ?? [], task: (r.task as never) ?? null, planResult: r.planResult ?? null, lastRun: r.lastRun ?? null, subtasks, assets: r.assets ?? [] });
  saved = JSON.stringify(snapshot());
}

/** Leave the workbench empty, not attached to a session (the next question starts one). */
export function detach(pid: string) {
  setSessionHeader('');
  localStorage.removeItem(lastKey(pid));
  update({ ...EMPTY, session: null });
  saved = JSON.stringify(snapshot());
}

export async function renameSession(id: string, title: string) { await api(`/conversations/${id}`, { title }, 'PUT'); void refreshSessions(listPid); }
export async function pinSession(id: string, pinned: boolean) { await api(`/conversations/${id}`, { pinned }, 'PUT'); void refreshSessions(listPid); }
export async function deleteSession(id: string, pid: string) {
  await api(`/conversations/${id}`, undefined, 'DELETE');
  if (getApp().session?.id === id) detach(pid);
  void refreshSessions(pid);
}

let saved = '';
let pending: ReturnType<typeof setTimeout> | undefined;
let inflight: Promise<unknown> = Promise.resolve();
async function save() {
  const a = getApp();
  const snap = snapshot();
  const sig = JSON.stringify(snap);
  if (sig === saved || (!a.chat.length && !a.assets?.length)) return;
  const sid = a.session?.id;
  const pid = a.session?.projectId;
  if (!sid || !pid) return;
  saved = sig;
  inflight = api(`/conversations/${sid}`, snap, 'PUT').then(() => refreshSessions(pid)).catch(() => { saved = ''; });
  await inflight;
}
async function flush() { clearTimeout(pending); await save(); await inflight; }

/**
 * Keeps the workbench attached to a saved session of the current project:
 * resumes the project's last session, starts one with the first question, saves changes (debounced),
 * and switches sessions when the project changes.
 */
export function useSessionSync(pid: string) {
  const a = useApp();
  const started = useRef(false);
  // Project changed (or first load): resume that project's last session.
  useEffect(() => {
    if (!pid) return;
    void refreshSessions(pid);
    const cur = getApp().session;
    if (cur?.projectId === pid) { setSessionHeader(cur.id); saved = JSON.stringify(snapshot()); return; }
    // A conversation already in this tab but not saved yet stays (it is saved as a new session).
    if (!cur && getApp().chat.length) return;
    const last = localStorage.getItem(lastKey(pid));
    if (last) void openSession(last, pid).catch(() => detach(pid));
    else if (cur) detach(pid);
  }, [pid]);
  // First message of an unsaved conversation: create its session.
  useEffect(() => {
    if (!pid || a.session || !a.chat.length || started.current) return;
    started.current = true;
    api<SessionBrief>('/conversations', {}).then((b) => {
      setSessionHeader(b.id);
      localStorage.setItem(lastKey(pid), b.id);
      update({ session: { id: b.id, projectId: pid } });
    }).finally(() => { started.current = false; });
  }, [pid, a.session, a.chat.length]);
  // Save after changes settle.
  useEffect(() => {
    clearTimeout(pending);
    pending = setTimeout(() => void save(), 700);
  }, [a.chat, a.task, a.planResult, a.lastRun?.id, a.subtasks, a.assets, a.session?.id]);
  useEffect(() => {
    const f = () => { void save(); };
    window.addEventListener('beforeunload', f);
    return () => window.removeEventListener('beforeunload', f);
  }, []);
}
