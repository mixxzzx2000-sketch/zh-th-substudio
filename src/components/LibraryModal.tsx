import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Captions,
  Check,
  Clock3,
  Film,
  HardDrive,
  Library,
  Loader2,
  Pencil,
  Play,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  formatLibrarySize,
  type LibraryItem,
  type OrphanRecoveryResult,
  type StorageSummary,
} from '../utils/libraryStorage';

export interface LibraryModalProps {
  isOpen: boolean;
  onClose: () => void;
  items: LibraryItem[];
  summary: StorageSummary;
  activeLibraryId: string | null;
  loading?: boolean;
  loadError?: string | null;
  recovering?: boolean;
  openingId: string | null;
  deletingId: string | null;
  disabled?: boolean;
  onOpenItem: (item: LibraryItem) => Promise<void> | void;
  onRenameItem: (id: string, nextTitle: string) => Promise<void>;
  onDeleteItem: (id: string) => Promise<void>;
  onRecoverOrphans?: () => Promise<OrphanRecoveryResult>;
}

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '00:00';
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hours > 0
    ? `${pad(hours)}:${pad(minutes)}:${pad(secs)}`
    : `${pad(minutes)}:${pad(secs)}`;
}

function formatUpdatedDate(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  try {
    return new Intl.DateTimeFormat('th-TH', {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(timestamp));
  } catch {
    return '';
  }
}

export function LibraryModal(props: LibraryModalProps) {
  if (!props.isOpen) return null;
  return <LibraryPage {...props} />;
}

function LibraryPage({
  onClose,
  items,
  summary,
  activeLibraryId,
  loading = false,
  loadError = null,
  recovering = false,
  openingId,
  deletingId,
  disabled = false,
  onOpenItem,
  onRenameItem,
  onDeleteItem,
  onRecoverOrphans,
}: LibraryModalProps) {
  const renameInputRef = useRef<HTMLInputElement>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState('');
  const [recoverySummary, setRecoverySummary] = useState('');

  useEffect(() => {
    if (editingId) {
      const frame = requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [editingId]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('dialog[open]')) return;

      if (editingId) {
        event.preventDefault();
        setEditingId(null);
        setDraftTitle('');
        return;
      }
      if (confirmDeleteId) {
        event.preventDefault();
        setConfirmDeleteId(null);
        return;
      }
      if (!openingId && !deletingId && !recovering) {
        event.preventDefault();
        onClose();
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [editingId, confirmDeleteId, openingId, deletingId, recovering, onClose]);

  const busy = Boolean(disabled || openingId || deletingId || renamingId || recovering);

  function startRename(item: LibraryItem) {
    if (busy) return;
    setConfirmDeleteId(null);
    setStatusMessage('');
    setEditingId(item.id);
    setDraftTitle(item.title);
  }

  function cancelRename() {
    setEditingId(null);
    setDraftTitle('');
  }

  async function submitRename(item: LibraryItem) {
    const trimmed = draftTitle.trim();
    if (!trimmed) {
      setStatusMessage('กรุณาระบุชื่อเรื่องก่อนบันทึก');
      return;
    }

    if (trimmed === item.title) {
      cancelRename();
      return;
    }

    setRenamingId(item.id);
    setStatusMessage('');
    try {
      await onRenameItem(item.id, trimmed);
      setEditingId(null);
      setDraftTitle('');
    } catch (error) {
      setStatusMessage(
        error instanceof Error ? error.message : 'เปลี่ยนชื่อเรื่องไม่สำเร็จ',
      );
    } finally {
      setRenamingId(null);
    }
  }

  async function confirmDelete(id: string) {
    setStatusMessage('');
    try {
      await onDeleteItem(id);
      setConfirmDeleteId(null);
      if (editingId === id) {
        setEditingId(null);
      }
    } catch (error) {
      setStatusMessage(
        error instanceof Error ? error.message : 'ลบวิดีโอออกจากคลังไม่สำเร็จ',
      );
    }
  }

  async function handleRunRecovery() {
    if (!onRecoverOrphans || busy) return;
    setStatusMessage('');
    setRecoverySummary('');
    try {
      const result = await onRecoverOrphans();
      const parts: string[] = [];
      parts.push(
        result.opfsSupported
          ? `พบไฟล์ใน OPFS ${result.opfsFilesFound} ไฟล์`
          : 'เบราว์เซอร์ไม่รองรับ OPFS',
      );
      if (result.idbOrphansFound > 0) {
        parts.push(`พบไฟล์ตกค้างใน IDB ${result.idbOrphansFound} ไฟล์`);
      }
      parts.push(`กู้คืนได้ ${result.recoveredCount} เรื่อง`);
      if (result.alreadyInLibraryCount > 0) {
        parts.push(`มีในคลังแล้ว ${result.alreadyInLibraryCount} เรื่อง`);
      }
      if (result.usageBytes !== null) {
        parts.push(`พื้นที่ใช้งานจริง ${formatLibrarySize(result.usageBytes)}`);
      }
      if (result.databases.length > 0) {
        const dbList = result.databases
          .map(db => `${db.name} (v${db.version})`)
          .join(', ');
        parts.push(`DB: ${dbList}`);
      }
      if (result.warnings.length > 0) {
        parts.push(result.warnings[0]);
      }
      setRecoverySummary(parts.join(' · '));
    } catch (error) {
      setStatusMessage(
        error instanceof Error ? error.message : 'สแกนกู้คืนไฟล์ตกค้างไม่สำเร็จ',
      );
    }
  }

  const effectiveUsedBytes =
    summary.usageBytes !== null
      ? Math.max(summary.totalBytes, summary.usageBytes)
      : summary.totalBytes;

  const quotaPercent =
    summary.quotaBytes && summary.quotaBytes > 0
      ? Math.min(100, Math.max(0, (effectiveUsedBytes / summary.quotaBytes) * 100))
      : null;

  return (
    <section
      className="library-page enter"
      aria-labelledby="library-title"
    >
      <header className="library-page-header glass-panel">
        <div className="library-page-bar">
          <div className="library-page-nav">
            <button
              type="button"
              className="glass-btn library-back-btn"
              disabled={Boolean(openingId || deletingId || recovering)}
              onClick={onClose}
            >
              <ArrowLeft size={18} aria-hidden="true" />
              <span>กลับไปสตูดิโอ</span>
            </button>
            <h2 id="library-title" className="library-page-title">
              <Library size={22} aria-hidden="true" />
              <span>คลังวิดีโอออฟไลน์</span>
            </h2>
          </div>

          <div className="library-summary" aria-label="สรุปพื้นที่ใช้งานของคลัง">
            <div className="library-summary-row">
              <div className="library-summary-stat">
                <HardDrive size={16} aria-hidden="true" />
                <span>พื้นที่คลัง</span>
                <strong>{formatLibrarySize(summary.totalBytes)}</strong>
              </div>
              <div className="library-summary-pills">
                <span className="library-pill">{summary.itemCount} เรื่อง</span>
                {summary.usageBytes !== null && (
                  <span
                    className="library-pill library-pill-accent"
                    title="ขนาดพื้นที่จริงที่เว็บไซต์นี้ใช้บนอุปกรณ์จาก StorageManager"
                  >
                    พื้นที่ใช้งานจริงในเครื่อง: {formatLibrarySize(summary.usageBytes)}
                  </span>
                )}
                {summary.opfsCount > 0 && (
                  <span className="library-pill library-pill-accent">
                    OPFS {summary.opfsCount}
                  </span>
                )}
                {summary.idbCount > 0 && (
                  <span className="library-pill">IDB {summary.idbCount}</span>
                )}
                {summary.persisted === true && (
                  <span className="library-pill library-pill-mint">จัดเก็บถาวร</span>
                )}
                {onRecoverOrphans && (
                  <button
                    type="button"
                    className="glass-btn library-btn-compact"
                    disabled={busy}
                    onClick={() => void handleRunRecovery()}
                  >
                    {recovering ? (
                      <>
                        <Loader2 size={14} className="spin" aria-hidden="true" />
                        <span>กำลังสแกน...</span>
                      </>
                    ) : (
                      <>
                        <Search size={14} aria-hidden="true" />
                        <span>สแกนกู้ไฟล์ตกค้าง</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>
            {quotaPercent !== null && summary.quotaBytes !== null && (
              <div className="library-quota-bar">
                <div
                  className="library-quota-track"
                  role="progressbar"
                  aria-label="สัดส่วนพื้นที่คลังเทียบกับโควต้าเบราว์เซอร์"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(quotaPercent)}
                >
                  <span
                    style={{
                      transform: `scaleX(${Math.max(effectiveUsedBytes > 0 ? 0.015 : 0, quotaPercent / 100)})`,
                    }}
                  />
                </div>
                <small>
                  {summary.usageBytes !== null
                    ? `ใช้งานจริง ${formatLibrarySize(summary.usageBytes)} / โควต้าโดยประมาณ ${formatLibrarySize(summary.quotaBytes)}`
                    : `โควต้าโดยประมาณ ${formatLibrarySize(summary.quotaBytes)}`}
                </small>
              </div>
            )}
          </div>
        </div>

        {loadError && (
          <p role="alert" className="error-text library-status-banner">
            <AlertCircle size={15} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 6 }} aria-hidden="true" />
            เกิดปัญหาในการเปิดฐานข้อมูลคลัง: {loadError}
          </p>
        )}

        {recoverySummary && (
          <p role="status" className="library-status-banner" style={{ margin: '8px 0 0', fontSize: '0.88rem', opacity: 0.92 }}>
            {recoverySummary}
          </p>
        )}

        {statusMessage && (
          <p role="status" className="error-text library-status-banner">
            {statusMessage}
          </p>
        )}
      </header>

      <div className="library-page-body">
        {loading && items.length === 0 ? (
          <div className="empty-state library-empty glass-panel">
            <Loader2 size={28} className="spin" />
            <h2>กำลังโหลดคลังวิดีโอ...</h2>
            <p>กำลังอ่านรายการวิดีโอและคำบรรยายจากอุปกรณ์ของคุณ</p>
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state library-empty glass-panel">
            <div className="language-art" aria-hidden="true">
              <i>
                <Film />
              </i>
              <i>
                <Captions />
              </i>
            </div>
            <h2>คลังวิดีโอยังว่างอยู่</h2>
            <p>
              เลือกวิดีโอและแปลซับไตเติล จากนั้นกดปุ่ม “บันทึกลงคลัง”
              เพื่อเก็บไว้เปิดดูซ้ำได้ทันทีโดยไม่ต้องเลือกไฟล์ใหม่ทุกครั้ง
            </p>
            {summary.usageBytes !== null && summary.usageBytes > 0 && (
              <p style={{ marginTop: 6, opacity: 0.9 }}>
                ตรวจพบพื้นที่ใช้งานจริงในเครื่อง{' '}
                <strong>{formatLibrarySize(summary.usageBytes)}</strong> — หากเคยบันทึกวิดีโอไว้ ลองกดปุ่มด้านล่างเพื่อสแกนกู้คืน
              </p>
            )}
            {onRecoverOrphans && (
              <button
                type="button"
                className="glass-btn"
                style={{ marginTop: 12 }}
                disabled={busy}
                onClick={() => void handleRunRecovery()}
              >
                {recovering ? (
                  <>
                    <Loader2 size={16} className="spin" aria-hidden="true" />
                    <span>กำลังสแกนไฟล์ตกค้าง...</span>
                  </>
                ) : (
                  <>
                    <Search size={16} aria-hidden="true" />
                    <span>สแกนกู้ไฟล์ตกค้าง</span>
                  </>
                )}
              </button>
            )}
          </div>
        ) : (
          <div className="library-grid">
            {items.map(item => {
              const isActive = item.id === activeLibraryId;
              const isOpening = openingId === item.id;
              const isDeleting = deletingId === item.id;
              const isEditing = editingId === item.id;
              const isConfirmingDelete = confirmDeleteId === item.id;
              const progressRatio =
                item.duration > 0 && item.lastPosition > 0
                  ? Math.min(1, Math.max(0, item.lastPosition / item.duration))
                  : 0;
              const progressPercent = Math.round(progressRatio * 100);
              const progressLabel =
                progressPercent >= 98
                  ? 'ดูจบแล้ว'
                  : item.lastPosition >= 1
                    ? `ดูค้างไว้ ${formatClock(item.lastPosition)}`
                    : 'ยังไม่เริ่มดู';
              const updatedLabel = formatUpdatedDate(item.updatedAt);

              return (
                <article
                  key={item.id}
                  className="library-card"
                  data-active={isActive}
                >
                  <div className="library-thumb-wrap">
                    {item.thumbnailDataUrl ? (
                      <img
                        src={item.thumbnailDataUrl}
                        alt={`ภาพปก ${item.title}`}
                        className="library-thumb"
                        loading="lazy"
                      />
                    ) : (
                      <div className="library-thumb library-thumb-fallback" aria-hidden="true">
                        <Film size={32} />
                      </div>
                    )}

                    <div className="library-thumb-badges">
                      {isActive ? (
                        <span className="library-active-badge">กำลังเปิดอยู่</span>
                      ) : (
                        <span />
                      )}
                      <span className="library-duration-badge">
                        <Clock3 size={12} aria-hidden="true" />
                        {formatClock(item.duration)}
                      </span>
                    </div>

                    <div
                      className="library-watch-track"
                      role="progressbar"
                      aria-label={`ความคืบหน้าการรับชม ${item.title}`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={progressPercent}
                    >
                      <span style={{ transform: `scaleX(${progressRatio})` }} />
                    </div>
                  </div>

                  <div className="library-card-body">
                    {isEditing ? (
                      <div className="library-rename-row">
                        <input
                          ref={renameInputRef}
                          type="text"
                          className="glass-input library-rename-input"
                          aria-label="แก้ไขชื่อเรื่อง"
                          value={draftTitle}
                          disabled={renamingId === item.id}
                          onChange={event => setDraftTitle(event.target.value)}
                          onKeyDown={event => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              void submitRename(item);
                            } else if (event.key === 'Escape') {
                              event.preventDefault();
                              cancelRename();
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="glass-btn circle library-icon-btn"
                          aria-label="บันทึกชื่อเรื่อง"
                          disabled={renamingId === item.id}
                          onClick={() => void submitRename(item)}
                        >
                          {renamingId === item.id ? (
                            <Loader2 size={16} className="spin" />
                          ) : (
                            <Check size={17} />
                          )}
                        </button>
                        <button
                          type="button"
                          className="glass-btn circle library-icon-btn"
                          aria-label="ยกเลิกการแก้ชื่อ"
                          disabled={renamingId === item.id}
                          onClick={cancelRename}
                        >
                          <X size={17} />
                        </button>
                      </div>
                    ) : (
                      <div className="library-title-row">
                        <h3 title={item.title}>{item.title}</h3>
                        <button
                          type="button"
                          className="library-edit-btn"
                          aria-label={`แก้ไขชื่อเรื่อง ${item.title}`}
                          title="แก้ไขชื่อเรื่อง"
                          disabled={busy}
                          onClick={() => startRename(item)}
                        >
                          <Pencil size={15} />
                        </button>
                      </div>
                    )}

                    <div className="library-meta">
                      <span>{formatLibrarySize(item.size)}</span>
                      <i aria-hidden="true" />
                      <span>
                        ซับ {item.cueCount} / แปลแล้ว {item.translatedCount}
                      </span>
                      <i aria-hidden="true" />
                      <span>{item.storageBackend === 'opfs' ? 'OPFS' : 'IDB'}</span>
                    </div>

                    <div className="library-progress-meta">
                      <span>{progressLabel}</span>
                      {updatedLabel && <small>{updatedLabel}</small>}
                    </div>

                    <div className="library-card-actions">
                      {isConfirmingDelete ? (
                        <div className="library-confirm-row">
                          <span className="library-confirm-text">ยืนยันการลบ?</span>
                          <div className="library-confirm-btns">
                            <button
                              type="button"
                              className="glass-btn library-btn-compact"
                              disabled={isDeleting}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              ยกเลิก
                            </button>
                            <button
                              type="button"
                              className="glass-btn library-btn-danger library-btn-compact"
                              disabled={isDeleting}
                              onClick={() => void confirmDelete(item.id)}
                            >
                              {isDeleting ? (
                                <>
                                  <Loader2 size={15} className="spin" />
                                  กำลังลบ...
                                </>
                              ) : (
                                <>
                                  <Trash2 size={15} />
                                  ยืนยันลบ
                                </>
                              )}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="glass-btn-primary library-open-btn"
                            disabled={busy}
                            onClick={() => void onOpenItem(item)}
                          >
                            {isOpening ? (
                              <>
                                <Loader2 size={16} className="spin" />
                                กำลังเปิด...
                              </>
                            ) : (
                              <>
                                <Play size={15} fill="currentColor" />
                                เปิดดู
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            className="glass-btn library-delete-btn"
                            aria-label={`ลบ ${item.title} ออกจากคลัง`}
                            disabled={busy}
                            onClick={() => {
                              setEditingId(null);
                              setStatusMessage('');
                              setConfirmDeleteId(item.id);
                            }}
                          >
                            <Trash2 size={16} />
                            ลบ
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}

export default LibraryModal;
