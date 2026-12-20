import { useState } from 'react';
import type { Plan, Run, TaskSpec } from '../../../shared/schema/index.ts';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { go } from '../lib/router.ts';
import { Icon } from './Icon.tsx';

const LICENCES = ['CC-BY-4.0', 'CC-BY-SA-4.0', 'CC0-1.0', 'ODbL-1.0', 'CC-BY-NC-4.0', 'proprietary'];

/** What a result can become: a report (contributions and references), a data card for others, a task for the team. */
export function ResultActions({ run, task, plan, boardTask }: { run: Run; task: TaskSpec | null; plan: Plan | null; boardTask?: { id: string; title: string; version: number } | null }) {
  const { t, lang } = useI18n();
  const [open, setOpen] = useState<null | 'publish' | 'share'>(null);
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [lic, setLic] = useState('CC-BY-4.0');
  const [title, setTitle] = useState('');
  const [note, setNote] = useState<{ ok: boolean; text: string; to?: string[] } | null>(null);
  const done = run.status === 'succeeded' || run.status === 'accepted';
  const publish = async () => {
    try {
      const r = await api<{ card: { id: string }; registry: string; warnings: string[] }>(`/runs/${run.id}/publish-result`, { name, description: desc, license: lic });
      setNote({ ok: true, text: [t('rp.pub.done', { id: r.card.id }), ...r.warnings].join(' '), to: ['card', r.card.id] });
      setOpen(null);
    } catch (e) { setNote({ ok: false, text: (e as Error).message }); }
  };
  const share = async () => {
    try {
      const r = await api<{ id: string; title: string }>('/board', { title: title || task?.utterance || String(task?.goal.value ?? ''), task, plan });
      setNote({ ok: true, text: t('rp.shared', { title: r.title }), to: ['project', 'tasks', 'team', r.id] });
      setOpen(null);
    } catch (e) { setNote({ ok: false, text: (e as Error).message }); }
  };
  const saveVersion = async () => {
    if (!boardTask || !plan) return;
    try {
      const r = await api<{ version: { v: number }; conflicts: string[] }>(`/board/${boardTask.id}/plan`, { plan, base: boardTask.version, note: 'from the workbench' });
      setNote({ ok: !r.conflicts.length, text: [t('rp.versionSaved', { v: r.version.v }), ...(r.conflicts.length ? [t('rp.versionConflicts', { n: r.conflicts.length })] : [])].join(' '), to: ['project', 'tasks', boardTask.id] });
    } catch (e) { setNote({ ok: false, text: (e as Error).message }); }
  };
  return (
    <>
      <button className="btn sm ghost" onClick={() => window.open(`/api/runs/${run.id}/report?format=html&lang=${lang}`, '_blank')}><Icon name="book" size={13} />{t('rp.report')}</button>
      {done && <button className="btn sm ghost" aria-expanded={open === 'publish'} onClick={() => { setOpen(open === 'publish' ? null : 'publish'); setName(name || String(task?.goal.value ?? '').replace(/^indicator\./, '')); }}><Icon name="upload" size={13} />{t('rp.publish')}</button>}
      {boardTask ? <button className="btn sm ghost" onClick={saveVersion} title={boardTask.title}><Icon name="save" size={13} />{t('rp.saveVersion')}</button>
        : plan && task && <button className="btn sm ghost" aria-expanded={open === 'share'} onClick={() => setOpen(open === 'share' ? null : 'share')}><Icon name="team" size={13} />{t('rp.share')}</button>}
      {open && (
        <div className="rb-pop card stack-s" role="dialog" aria-label={t(open === 'publish' ? 'rp.pub.title' : 'rp.share')}>
          {open === 'publish' ? <>
            <b className="small">{t('rp.pub.title')}</b>
            <label className="fld"><span className="l">{t('rp.pub.name')}</span><input autoFocus value={name} onChange={(e) => setName(e.target.value)} /></label>
            <label className="fld"><span className="l">{t('rp.pub.desc')}</span><textarea rows={2} value={desc} onChange={(e) => setDesc(e.target.value)} /></label>
            <label className="fld"><span className="l">{t('rp.pub.licence')}</span><select value={lic} onChange={(e) => setLic(e.target.value)}>{LICENCES.map((l) => <option key={l}>{l}</option>)}</select></label>
            <span className="xs muted">{t('rp.pub.hint')}</span>
            <div className="row" style={{ gap: 6 }}><button className="btn sm pri" disabled={!name.trim()} onClick={publish}>{t('rp.pub.go')}</button><button className="btn sm ghost" onClick={() => setOpen(null)}>{t('common.cancel')}</button></div>
          </> : <>
            <b className="small">{t('rp.share')}</b>
            <label className="fld"><span className="l">{t('rp.shareTitle')}</span><input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder={task?.utterance || String(task?.goal.value ?? '')} /></label>
            <span className="xs muted">{t('rp.shareHint')}</span>
            <div className="row" style={{ gap: 6 }}><button className="btn sm pri" onClick={share}>{t('rp.shareGo')}</button><button className="btn sm ghost" onClick={() => setOpen(null)}>{t('common.cancel')}</button></div>
          </>}
        </div>
      )}
      {note && (
        <div className={`rb-pop card small ${note.ok ? '' : 'bad'}`} role="status">
          {note.text}
          <div className="row" style={{ gap: 6, marginTop: 6 }}>
            {note.to && <button className="btn xs" onClick={() => go(...note.to!)}>{t('rp.open')}</button>}
            <button className="btn xs ghost" onClick={() => setNote(null)}>{t('common.close')}</button>
          </div>
        </div>
      )}
    </>
  );
}
