/**
 * A moment as the reader's own clock shows it: 2026-12-19 10:44. The server keeps moments in UTC (ISO 8601); cutting
 * that text shows a time that is hours off for most readers.
 */
export function stamp(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16).replace('T', ' ');
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
