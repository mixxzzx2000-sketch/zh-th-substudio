import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Session } from '@supabase/supabase-js';
import { Cloud, Download, Loader2, LogOut, RefreshCw, Save, X } from 'lucide-react';
import {
  CLOUD_PAGE_SIZE, getCloudClient, listCloudProjects, openCloudProject, saveCloudProject,
  type CloudProject, type CloudProjectData, type CloudProjectRef, type CloudProjectSummary,
} from '../services/cloudProjects';

interface Props {
  snapshot: CloudProjectData | null;
  active: CloudProjectRef | null;
  onSaved: (project: CloudProjectRef) => void;
  onRestore: (project: CloudProject) => boolean;
  onClose: () => void;
}

const describeError = (error: unknown) => error instanceof Error ? error.message : String(error);

export default function CloudProjectsModal({ snapshot, active, onSaved, onRestore, onClose }: Props) {
  const [db] = useState(getCloudClient);
  const [authReady, setAuthReady] = useState(!db);
  const [session, setSession] = useState<Session | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [title, setTitle] = useState((active?.title || snapshot?.media?.name.replace(/\.[^.]+$/, '') || 'โปรเจกต์คำบรรยาย').slice(0, 200));
  const [busy, setBusy] = useState<'login' | 'logout' | 'save' | 'open' | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [rows, setRows] = useState<CloudProjectSummary[]>([]);
  const [listError, setListError] = useState('');
  const [listLoading, setListLoading] = useState(false);
  const [page, setPage] = useState(0);
  const [hasNext, setHasNext] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [visible, setVisible] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const exitTimer = useRef<number | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    const frame = requestAnimationFrame(() => setVisible(true));
    return () => {
      cancelAnimationFrame(frame);
      if (exitTimer.current !== null) window.clearTimeout(exitTimer.current);
      if (dialog.open) dialog.close();
    };
  }, []);

  function closeSheet() {
    if (exitTimer.current !== null) return;
    setVisible(false);
    exitTimer.current = window.setTimeout(onClose, 380);
  }

  useEffect(() => {
    if (!db) return;
    let alive = true;
    const { data: { subscription } } = db.auth.onAuthStateChange((_event, nextSession) => {
      if (!alive) return;
      setSession(nextSession);
      setAuthReady(true);
    });
    // Show a useful error if the initial stored session cannot be restored.
    void db.auth.getSession().then(({ error: sessionError }) => {
      if (alive && sessionError) {
        setError(sessionError.message);
        setAuthReady(true);
      }
    }).catch(reason => {
      if (alive) { setError(describeError(reason)); setAuthReady(true); }
    });
    return () => { alive = false; subscription.unsubscribe(); };
  }, [db]);

  const ownerId = session?.user.id;
  const ownedActive = active && active.owner_id === ownerId ? active : null;

  useEffect(() => {
    setPage(0);
    setRows([]);
    setHasNext(false);
  }, [ownerId]);

  useEffect(() => {
    if (!db || !ownerId) { setListLoading(false); setListError(''); return; }
    const controller = new AbortController();
    setListLoading(true);
    setListError('');
    void listCloudProjects(db, ownerId, page, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setRows(result.rows);
      setHasNext(result.hasNext);
    }).catch(reason => {
      if (!controller.signal.aborted) setListError(describeError(reason));
    }).finally(() => {
      if (!controller.signal.aborted) setListLoading(false);
    });
    return () => controller.abort();
  }, [db, ownerId, page, refresh]);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !db) return;
    setBusy('login'); setError(''); setMessage('');
    try {
      const { data, error: authError } = await db.auth.signInWithPassword({ email: email.trim(), password });
      if (authError) throw authError;
      setSession(data.session);
      setPassword('');
    } catch (reason) { setError(describeError(reason)); }
    finally { setBusy(null); }
  }

  async function signOut() {
    if (busy || !db) return;
    setBusy('logout'); setError(''); setMessage('');
    try {
      const { error: authError } = await db.auth.signOut({ scope: 'local' });
      if (authError) throw authError;
      setSession(null);
      setRows([]);
      setEmail('');
      setPassword('');
    } catch (reason) { setError(describeError(reason)); }
    finally { setBusy(null); }
  }

  async function save(copy: boolean) {
    if (busy || !db || !ownerId || !snapshot || !title.trim()) return;
    setBusy('save'); setError(''); setMessage('');
    try {
      const saved = await saveCloudProject(db, ownerId, title, snapshot, copy ? null : ownedActive);
      onSaved(saved);
      setTitle(saved.title);
      setMessage('บันทึกบนคลาวด์แล้ว สามารถเปิดจากอุปกรณ์อื่นได้');
      setPage(0);
      setRefresh(value => value + 1);
    } catch (reason) { setError(describeError(reason)); }
    finally { setBusy(null); }
  }

  async function open(id: string) {
    if (busy || !db || !ownerId) return;
    setBusy('open'); setError(''); setMessage('');
    try {
      const project = await openCloudProject(db, ownerId, id);
      if (onRestore(project)) closeSheet();
    } catch (reason) { setError(describeError(reason)); }
    finally { setBusy(null); }
  }

  return (
    <dialog ref={dialogRef} className="settings-sheet cloud-sheet primary-glass" data-visible={visible}
      aria-labelledby="cloud-title" onCancel={event => { event.preventDefault(); if (!busy) closeSheet(); }}>
      <header className="sheet-header">
        <div className="sheet-title">
          <h2 id="cloud-title"><Cloud size={22} />โปรเจกต์บนคลาวด์</h2>
          <button type="button" className="glass-btn circle" aria-label="ปิดคลาวด์" disabled={!!busy} onClick={closeSheet}><X size={20} /></button>
        </div>
        <p className="subtext">ซิงก์เฉพาะโปรเจกต์และคำบรรยาย ไฟล์วิดีโอและ API Key อยู่บนอุปกรณ์</p>
      </header>
      <div className="sheet-scroll cloud-scroll">
        {error && <p className="cloud-feedback error-text" role="alert">{error}</p>}
        {message && <p className="cloud-feedback cloud-success" role="status">{message}</p>}
        {!db ? <p className="cloud-feedback">ยังไม่ได้ตั้งค่าการเชื่อมต่อคลาวด์สำหรับเว็บนี้ ฟังก์ชันออฟไลน์ยังใช้งานได้ตามปกติ</p>
          : !authReady ? <p className="cloud-feedback" role="status">กำลังตรวจสอบการเข้าสู่ระบบ…</p>
          : !session ? (
            <form className="setting-group cloud-group" onSubmit={signIn}>
              <h3>เข้าสู่ระบบ Supabase</h3>
              <p className="subtext">ใช้บัญชีอีเมลและรหัสผ่านเดิมของโปรเจกต์ Dev link</p>
              <label className="glass-label">อีเมล<input className="glass-input" type="email" autoComplete="username" required
                value={email} onChange={event => setEmail(event.target.value)} disabled={!!busy} /></label>
              <label className="glass-label">รหัสผ่าน<input className="glass-input" type="password" autoComplete="current-password" required
                value={password} onChange={event => setPassword(event.target.value)} disabled={!!busy} /></label>
              <button className="glass-btn-primary" type="submit" disabled={!!busy || !email.trim() || !password}>
                {busy === 'login' ? <Loader2 size={18} className="spin" /> : <Cloud size={18} />}เข้าสู่ระบบ
              </button>
            </form>
          ) : (
            <div className="sheet-groups">
              <section className="setting-group cloud-group">
                <div className="cloud-account"><div><strong>เข้าสู่ระบบแล้ว</strong><small>{session.user.email ?? 'บัญชี Supabase'}</small></div>
                  <button type="button" className="glass-btn" disabled={!!busy} onClick={() => void signOut()}><LogOut size={17} />ออกจากระบบ</button>
                </div>
              </section>
              <section className="setting-group cloud-group">
                <h3><Save size={18} />บันทึกงานปัจจุบัน</h3>
                {snapshot ? <>
                  <p className="subtext">{snapshot.cues.length.toLocaleString('th-TH')} คำบรรยาย{ownedActive ? ` · เวอร์ชัน ${ownedActive.revision}` : ''}</p>
                  <label className="glass-label">ชื่อโปรเจกต์<input className="glass-input" maxLength={200} value={title}
                    onChange={event => setTitle(event.target.value)} disabled={!!busy} /></label>
                  <div className="cloud-actions">
                    <button type="button" className="glass-btn-primary" disabled={!!busy || !title.trim()} onClick={() => void save(false)}>
                      {busy === 'save' ? <Loader2 size={18} className="spin" /> : <Save size={18} />}
                      {ownedActive ? 'ซิงก์การแก้ไข' : 'บันทึกโปรเจกต์ใหม่'}
                    </button>
                    {ownedActive && <button type="button" className="glass-btn" disabled={!!busy || !title.trim()} onClick={() => void save(true)}>บันทึกเป็นสำเนา</button>}
                  </div>
                </> : <p className="subtext">เปิดวิดีโอ นำเข้า SRT หรือสร้างคำบรรยายก่อนบันทึก</p>}
              </section>
              <section className="setting-group cloud-group cloud-list" aria-label="รายการโปรเจกต์">
                <div className="cloud-account"><h3><Cloud size={18} />โปรเจกต์ของฉัน</h3>
                  <button type="button" className="glass-btn circle" title="รีเฟรช" aria-label="รีเฟรชรายการโปรเจกต์"
                    disabled={!!busy || listLoading} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={18} /></button>
                </div>
                {listError && <p role="alert" className="error-text">{listError}</p>}
                {listLoading ? <p className="cloud-feedback" role="status">กำลังโหลดโปรเจกต์…</p>
                  : rows.length === 0 ? <p className="subtext">ยังไม่มีโปรเจกต์ในหน้านี้</p>
                  : rows.map(row => <div className="cloud-row" key={row.id}>
                    <div><strong>{row.title}</strong><small>เวอร์ชัน {row.revision} · {new Date(row.updated_at).toLocaleString('th-TH')}</small></div>
                    <button type="button" className="glass-btn" disabled={!!busy} onClick={() => void open(row.id)}>
                      <Download size={17} />เปิด
                    </button>
                  </div>)}
                {(page > 0 || hasNext) && <div className="cloud-actions cloud-pages">
                  <button className="glass-btn" disabled={page === 0 || listLoading || !!busy} onClick={() => setPage(value => value - 1)}>ก่อนหน้า</button>
                  <span>{page * CLOUD_PAGE_SIZE + 1}–{page * CLOUD_PAGE_SIZE + rows.length}</span>
                  <button className="glass-btn" disabled={!hasNext || listLoading || !!busy} onClick={() => setPage(value => value + 1)}>ถัดไป</button>
                </div>}
              </section>
            </div>
          )}
      </div>
    </dialog>
  );
}
