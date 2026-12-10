const PROJECT_KEY = 'gh.project';
export const currentProjectId = () => localStorage.getItem(PROJECT_KEY) ?? '';
export const setProjectId = (id: string) => localStorage.setItem(PROJECT_KEY, id);
/** Chat session the workbench is in: runs started from it are listed in its history. */
let SESSION = '';
export const setSessionHeader = (id: string) => { SESSION = id; };

/** JSON API call. Sends the session cookie and the selected project; a 401 signals the shell to show sign-in. */
export async function api<T = any>(path: string, body?: unknown, method?: string): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), 'x-gh-project': currentProjectId(), ...(SESSION ? { 'x-gh-session': SESSION } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event('gh:signed-out'));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data as T;
}

/** Wait for a background job (POST /runs with async, sweeps, batches) and return its run when it has one. */
export async function awaitJob(start: Promise<{ job: { id: string } }>, onTick?: (job: unknown) => void): Promise<import('../../../shared/schema/index.ts').Run | null> {
  const { job } = await start;
  for (;;) {
    await new Promise((r) => setTimeout(r, 800));
    const r = await api<{ job: { status: string }; run?: import('../../../shared/schema/index.ts').Run }>(`/jobs/${job.id}`);
    onTick?.(r.job);
    if (r.job.status !== 'running' && r.job.status !== 'queued') return r.run ?? null;
  }
}
