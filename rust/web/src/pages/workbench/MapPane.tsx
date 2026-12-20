/** The map over the canvas: the task area, plan inputs, run results. */
import { useEffect, type ReactNode } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { MapView, type MapLayer } from '../../components/MapView.tsx';
import { Icon } from '../../components/Icon.tsx';

/** The map viewer, above the canvas: task area, plan inputs, run results. Resizable from its lower edge, collapsible to its header. */
export function MapPane({ layers, bbox, title, h, shut, onResize, onToggle, onMove, onUseView, drawing, onDraw, onBox, selected, hovered, onHover, onPick, describe, extra, children }: { extra?: ReactNode; layers: MapLayer[]; bbox?: number[]; title: string; h: number; shut: boolean; onResize: (dy: number) => void; onToggle: () => void; onMove: (b: [number, number, number, number]) => void; onUseView?: () => void; drawing: boolean; onDraw: () => void; onBox: (b: [number, number, number, number]) => void; selected: string[]; hovered: string | null; onHover: (id: string | null) => void; onPick?: (id: string | null) => void; describe: (p: Record<string, unknown>, l: MapLayer) => { title: string; value: string; sub?: string } | null; children?: ReactNode }) {
  const { t } = useI18n();
  useEffect(() => {
    if (!drawing) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onDraw(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [drawing]);
  // Hidden: one slim bar to bring it back. Shown: the map's own controls float over it (no header row).
  if (shut) return (
    <div className="ws-map shut">
      <div className="ws-map-h">
        <Icon name="map" size={14} /><b className="small">{t('wb.mapLayers')}</b>
        {title && <span className="small muted ellip">· {title}</span>}
        <span className="grow" />
        <button className="iconbtn sm" onClick={onToggle} aria-label={t('wb.mapShow')} title={t('wb.mapShow')}><Icon name="down" size={14} /></button>
      </div>
    </div>
  );
  return (
    <div className="ws-map" style={{ height: h }}>
      <div className="ws-map-body">
        <MapView layers={layers} bbox={bbox} onMove={onMove} height="100%" drawBox={drawing} onBox={onBox} selected={selected} hovered={hovered} onHover={onHover} onPick={onPick} describe={describe}>{children}</MapView>
        <div className="map-ctl" role="toolbar" aria-label={t('wb.mapLayers')}>
          {title && <span className="map-title ellip" title={title}><Icon name="map" size={13} />{title}</span>}
          {extra}
          <button className={`btn sm ${drawing ? 'pri' : ''}`} onClick={onDraw} aria-pressed={drawing} title={t('wb.drawBoxHint')}><Icon name="layers" size={13} />{drawing ? t('wb.drawCancel') : t('wb.drawBox')}</button>
          {onUseView && <button className="btn sm" onClick={onUseView} title={t('wb.useMapAreaHint')}>{t('wb.useMapArea')}</button>}
          <button className="iconbtn sm" onClick={onToggle} aria-label={t('wb.mapHide')} title={t('wb.mapHide')}><Icon name="collapse" size={14} /></button>
        </div>
        {drawing && <div className="draw-hint" role="status">{t('wb.drawHint')}</div>}
      </div>
      <div className="hgrip" role="separator" aria-orientation="horizontal" title={t('wb.gripHint')}
        onPointerDown={(e) => {
          e.preventDefault();
          let y = e.clientY;
          const el = e.currentTarget; el.setPointerCapture(e.pointerId); el.classList.add('on');
          const move = (ev: PointerEvent) => { onResize(ev.clientY - y); y = ev.clientY; };
          const up = () => { el.classList.remove('on'); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); };
          el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
        }} />
    </div>
  );
}
