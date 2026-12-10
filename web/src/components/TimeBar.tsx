import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/index.ts';

const SPEEDS = [0.5, 1, 2] as const;

/**
 * The map's time player: the result (a trend, a change) or one period at a time. Play walks through the periods,
 * the arrows step, the slider jumps; ← → step and Space plays while the bar has focus. `frame` null shows the result.
 */
export function TimeBar({ labels, frame, playing, result, what, onFrame, onPlay }: {
  labels: string[]; frame: number | null; playing: boolean;
  /** The result's own name ("Trend 2000–2020"), shown when no period is. */
  result: string;
  /** What the periods show ("population · sum"). */
  what: string;
  onFrame: (i: number | null) => void; onPlay: (on: boolean) => void;
}) {
  const { t } = useI18n();
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const [loop, setLoop] = useState(false);
  const n = labels.length;
  const live = useRef({ frame, loop, n });
  live.current = { frame, loop, n };
  // Advance while playing; stop at the last period unless looping.
  useEffect(() => {
    if (!playing) return;
    const h = setInterval(() => {
      const { frame: f, loop: l, n: k } = live.current;
      const next = f === null ? 0 : f + 1;
      if (next >= k) { if (l) onFrame(0); else onPlay(false); return; }
      onFrame(next);
    }, 1100 / speed);
    return () => clearInterval(h);
  }, [playing, speed]);
  const step = (d: number) => { onPlay(false); onFrame(Math.max(0, Math.min(n - 1, (frame ?? (d > 0 ? -1 : n)) + d))); };
  const play = () => {
    if (playing) { onPlay(false); return; }
    if (frame === null || frame >= n - 1) onFrame(0);
    onPlay(true);
  };
  // Labels under the slider: first, last and a few between, never crowded.
  const every = Math.max(1, Math.ceil(n / 8));
  return (
    <div className="timebar" role="toolbar" aria-label={t('tb.title')}
      onKeyDown={(e) => {
        if ((e.target as HTMLElement).tagName === 'INPUT') return;
        if (e.key === ' ') { e.preventDefault(); play(); }
        else if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
      }}>
      <button className={`tb-result ${frame === null ? 'on' : ''}`} onClick={() => { onPlay(false); onFrame(null); }} aria-pressed={frame === null} title={t('tb.resultHint')}>
        <span className="tb-k">{t('tb.result')}</span><span className="tb-v">{result}</span>
      </button>
      <div className="tb-ctl">
        <button className="iconbtn sm" onClick={() => step(-1)} disabled={frame === 0} aria-label={t('tb.prev')} title={t('tb.prev')}>
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 2v10M12 2L5 7l7 5z" fill="currentColor" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" /></svg>
        </button>
        <button className="tb-play" onClick={play} aria-label={playing ? t('tb.pause') : t('tb.play')} title={`${playing ? t('tb.pause') : t('tb.play')} (Space)`}>
          {playing
            ? <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><rect x="3" y="2" width="3" height="10" rx="1" fill="currentColor" /><rect x="8" y="2" width="3" height="10" rx="1" fill="currentColor" /></svg>
            : <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M4 2l8 5-8 5z" fill="currentColor" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" /></svg>}
        </button>
        <button className="iconbtn sm" onClick={() => step(1)} disabled={frame === n - 1} aria-label={t('tb.next')} title={t('tb.next')}>
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M11 2v10M2 2l7 5-7 5z" fill="currentColor" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" /></svg>
        </button>
      </div>
      <div className={`tb-track ${frame === null ? 'idle' : ''}`}>
        <input type="range" min={0} max={n - 1} step={1} value={frame ?? 0} aria-label={t('tb.period')} aria-valuetext={frame === null ? result : labels[frame]}
          onChange={(e) => { onPlay(false); onFrame(Number(e.target.value)); }} />
        <div className="tb-ticks" aria-hidden="true">
          {labels.map((l, i) => (
            <span key={i} style={{ left: `${n > 1 ? (i / (n - 1)) * 100 : 0}%` }} className={i === frame ? 'on' : ''}>
              <i />{(i % every === 0 || i === n - 1) && (i === n - 1 || n - 1 - i >= every / 2) ? <em>{l}</em> : null}
            </span>
          ))}
        </div>
      </div>
      <div className="tb-now" aria-live="polite">
        <b>{frame === null ? '—' : labels[frame]}</b>
        <span className="ellip" title={what}>{frame === null ? t('tb.pick') : what}</span>
      </div>
      <button className="btn sm ghost tb-opt" onClick={() => setSpeed(SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length])} title={t('tb.speed')} aria-label={`${t('tb.speed')}: ${speed}×`}>{speed}×</button>
      <button className={`btn sm ghost tb-opt ${loop ? 'on' : ''}`} onClick={() => setLoop(!loop)} aria-pressed={loop} title={t('tb.loop')} aria-label={t('tb.loop')}>
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M2 7a4 4 0 0 1 4-4h5M9 1l2 2-2 2M12 7a4 4 0 0 1-4 4H3M5 13l-2-2 2-2" /></svg>
      </button>
    </div>
  );
}
