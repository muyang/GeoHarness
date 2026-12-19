import { useEffect, useSyncExternalStore } from 'react';
import { api, currentProjectId, setProjectId } from './api.ts';

export type Role = 'admin' | 'reviewer' | 'member';
export type ProjectRole = 'owner' | 'editor' | 'viewer';
export interface Member { userId: string; name: string; role: ProjectRole }
export interface Project { id: string; name: string; description?: string; myRole: ProjectRole; members: Member[]; createdAt: string }
export interface SessionUser { id: string; name: string; role: Role; plan?: string; displayName?: string; org?: string; points?: number; level?: string }
export interface Session { loaded: boolean; user: SessionUser | null; projects: Project[]; firstRun: boolean; projectId: string }

let s: Session = { loaded: false, user: null, projects: [], firstRun: false, projectId: currentProjectId() };
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

export function applySession(r: { user: Session['user']; projects: Project[]; firstRun: boolean }) {
  let pid = currentProjectId();
  if (!r.projects.some((p) => p.id === pid)) pid = r.projects[0]?.id ?? '';
  setProjectId(pid);
  s = { loaded: true, user: r.user, projects: r.projects, firstRun: r.firstRun, projectId: pid };
  emit();
}
export const refreshSession = () => api('/auth/me').then(applySession);
export function selectProject(id: string) {
  setProjectId(id);
  s = { ...s, projectId: id };
  emit();
}
export async function signOut() {
  await api('/auth/logout', {});
  sessionStorage.removeItem('gh.app');
  await refreshSession();
}

export function useSession(): Session {
  useEffect(() => {
    if (!s.loaded) void refreshSession();
    const off = () => void refreshSession();
    window.addEventListener('gh:signed-out', off);
    return () => window.removeEventListener('gh:signed-out', off);
  }, []);
  return useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => s);
}
export const currentProject = (x: Session) => x.projects.find((p) => p.id === x.projectId);
export const canEdit = (x: Session) => { const r = currentProject(x)?.myRole; return r === 'owner' || r === 'editor'; };
