import { useSyncExternalStore } from 'react';
import { api } from './api.ts';
import { getApp, update } from './store.ts';

/**
 * The signed-in user's favourite cards (any card of the market). A favourite can be selected as an asset of the
 * current session: it then shows on the canvas as a candidate and goes with every message to the agent and planner.
 */
let ids: string[] = [];
let loaded = false;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

export async function loadFavorites(force = false) {
  if (loaded && !force) return ids;
  loaded = true;
  ids = await api<{ ids: string[] }>('/favorites').then((r) => r.ids).catch(() => ids);
  emit();
  return ids;
}
export function useFavorites(): string[] {
  if (!loaded) void loadFavorites();
  return useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => ids);
}
export async function toggleFavorite(id: string, on = !ids.includes(id)) {
  const before = ids;
  ids = on ? [id, ...ids.filter((x) => x !== id)] : ids.filter((x) => x !== id);
  emit();
  try {
    ids = (await api<{ ids: string[] }>(`/favorites/${encodeURIComponent(id)}`, on ? {} : undefined, on ? 'PUT' : 'DELETE')).ids;
    emit();
  } catch (e) { ids = before; emit(); throw e; }
  // An asset that is no longer a favourite stays selected in sessions that use it until removed there.
}

/** Select (or drop) a favourite as an asset of the current session. */
export function setAsset(id: string, on: boolean) {
  const cur = getApp().assets ?? [];
  if (on === cur.includes(id)) return;
  update({ assets: on ? [...cur, id] : cur.filter((x) => x !== id) });
}
