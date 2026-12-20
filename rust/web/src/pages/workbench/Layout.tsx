/** The workbench's layout (resizable panes) and the bar over the message box (Assets, Task). */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { useApp } from '../../lib/store.ts';
import { setAsset } from '../../lib/favorites.ts';
import { AssetsPanel } from '../../components/Assets.tsx';
import { useCards } from '../../lib/data.ts';
import { Icon } from '../../components/Icon.tsx';

/** Panes: the map (height, hidden), the chat (width, hidden, or maximised over the rest), and canvas beside results (split, results width). */
export type Ws = { chatW: number; mapH: number; mapShut: boolean; chatShut: boolean; chatMax: boolean; split: boolean; splitW: number };

/** Chat width and map height, kept per browser. */
export function useWorkspace() {
  const [st, setSt] = useState<Ws>(() => {
    const d = { chatW: 400, mapH: 300, mapShut: false, chatShut: false, chatMax: false, split: false, splitW: 460 };
    try { return { ...d, ...JSON.parse(localStorage.getItem('gh.ws') ?? '{}') }; } catch { return d; }
  });
  useEffect(() => { localStorage.setItem('gh.ws', JSON.stringify(st)); window.dispatchEvent(new Event('resize')); }, [st]);
  return {
    ...st,
    set: (p: Partial<Ws>) => setSt((s) => {
      const n = { ...s, ...p };
      return { ...n, splitW: Math.max(300, Math.min(window.innerWidth - 700, Math.round(n.splitW))), chatW: Math.max(320, Math.min(720, Math.round(n.chatW))), mapH: Math.max(140, Math.min(window.innerHeight - 260, Math.round(n.mapH))) };
    }),
  };
}

/** Drag handle on a pane edge. Double-click restores the default width. */
export function Grip({ side, onDrag, onReset }: { side: 'left' | 'right'; onDrag: (dx: number) => void; onReset: () => void }) {
  const { t } = useI18n();
  // A drag outlives the render it started in: always call the newest handler, or every move is applied to the size
  // the pane had when the drag began and only the last few pixels count.
  const drag = useRef(onDrag);
  drag.current = onDrag;
  return (
    <div className={`grip ${side}`} role="separator" aria-orientation="vertical" title={t('wb.gripHint')} onDoubleClick={onReset}
      onPointerDown={(e) => {
        e.preventDefault();
        let x = e.clientX;
        const el = e.currentTarget; el.setPointerCapture(e.pointerId); el.classList.add('on');
        const move = (ev: PointerEvent) => { drag.current(ev.clientX - x); x = ev.clientX; };
        const up = () => { el.classList.remove('on'); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); };
        el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
      }} />
  );
}

/**
 * The bar over the message box: the task's chips (what, where, when, result; click one to correct it), then Assets
 * (the products ticked for this task).
 */
export function ChatBar({ open, setOpen, taskChips }: { open: boolean; setOpen: (o: boolean) => void; taskChips: ReactNode }) {
  const { t, pick } = useI18n();
  const { assets = [] } = useApp();
  const cards = useCards();
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const off = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('pointerdown', off);
    return () => window.removeEventListener('pointerdown', off);
  }, [open]);
  const name = (id: string) => pick(cards.get(id)?.discoverable.name).text || id;
  return (
    <div className="assetbar" ref={wrap}>
      {taskChips}
      <button type="button" className={`tchip ${open ? 'on' : ''}`} onClick={() => setOpen(!open)} aria-expanded={open} title={t('as.hint')}>
        <Icon name="star" size={13} /><span className="tchip-k">{t('as.title')}</span>{assets.length > 0 && <span className="count">{assets.length}</span>}
      </button>
      {assets.map((id) => (
        <span key={id} className="tag info assetchip" title={id}><TypeTagMini type={cards.get(id)?.type} />{name(id)}<button type="button" className="linkbtn xs" onClick={() => setAsset(id, false)} aria-label={t('as.remove', { name: name(id) })}><Icon name="x" size={11} /></button></span>
      ))}
      {open && <div className="asset-pop card"><AssetsPanel /></div>}
    </div>
  );
}

export const TypeTagMini = ({ type }: { type?: string }) => (type ? <span className={`tt tt-${type}`}>{type === 'data' ? 'D' : type === 'operator' ? 'O' : type === 'model' ? 'M' : type === 'workflow' ? 'W' : type === 'skill' ? 'S' : type[0].toUpperCase()}</span> : null);
