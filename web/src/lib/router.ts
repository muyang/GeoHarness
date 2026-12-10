import { useSyncExternalStore } from 'react';

/** Hash router: #/workbench, #/card/<id>, … */
export function useRoute(): string[] {
  const hash = useSyncExternalStore((f) => (window.addEventListener('hashchange', f), () => window.removeEventListener('hashchange', f)), () => location.hash);
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  return parts.length ? parts : ['workbench'];
}
export const go = (...parts: string[]) => { location.hash = '/' + parts.map(encodeURIComponent).join('/'); };
export const href = (...parts: string[]) => '#/' + parts.map(encodeURIComponent).join('/');
