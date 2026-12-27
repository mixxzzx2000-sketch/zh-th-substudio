import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Captions,
  Check,
  Clock3,
  Cloud,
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
  type LibraryStorageInspection,
  type PurgeOrphanStorageResult,
  type ScanRecoverOrphansResult,
  type StorageSummary,
} from '../utils/libraryStorage';

import type { LibraryViewItem } from '../services/cloudLibrary';

export interface LibraryModalProps {
  isOpen: boolean;
  onClose: () => void;
  items: LibraryViewItem[];
  cloudStatus?: { signedIn: boolean; enabled: boolean; busy: boolean; error: string; conflictCount: number };
  onCloudConnect?: () => void;
  onCloudEnable?: () => void;
  onCloudRefresh?: () => void;
  onResolveConflict?: (item: LibraryViewItem, keepLocal: boolean) => Promise<void>;
  onAttachItem?: (item: LibraryViewItem, file: File) => Promise<void>;
  summary: StorageSummary;
  storageInspection?: LibraryStorageInspection | null;
  inspectingStorage?: boolean;
  activeLibraryId: string | null;
  loading?: boolean;
  loadError?: string | null;
  recovering?: boolean;
  purging?: boolean;
  openingId: string | null;
  deletingId: string | null;
  disabled?: boolean;
  onOpenItem: (item: LibraryViewItem) => Promise<void> | void;
  onRenameItem: (id: string, nextTitle: string) => Promise<void>;
  onDeleteItem: (id: string) => Promise<void>;
  onInspectStorage?: () => Promise<LibraryStorageInspection>;
  onRecoverOrphans?: () => Promise<ScanRecoverOrphansResult>;
  onPurgeOrphans?: () => Promise<PurgeOrphanStorageResult>;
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
  cloudStatus, onCloudConnect, onCloudEnable, onCloudRefresh, onAttachItem, onResolveConflict,
  summary,
  storageInspection = null,
  inspectingStorage = false,
  activeLibraryId,
  loading = false,
  loadError = null,
  recovering = false,
  purging = false,
  openingId,
  deletingId,
  disabled = false,
  onOpenItem,
  onRenameItem,
  onDeleteItem,
  onInspectStorage,
  onRecoverOrphans,
  onPurgeOrphans,
}: LibraryModalProps) {
  const renameInputRef = useRef<HTMLInputElement>(null);
  const attachInputRef = useRef<HTMLInputElement>(null);
  const attachItemRef = useRef<LibraryViewItem | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [purgeConfirm, setPurgeConfirm] =
    useState<LibraryStorageInspection | null>(null);
  const [checkingPurge, setCheckingPurge] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [storageBanner, setStorageBanner] = useState<{
    tone: 'info' | 'success';
    text: string;
  } | null>(null);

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
      if (purgeConfirm && !purging) {
        event.preventDefault();
        setPurgeConfirm(null);
        return;
      }
      if (!openingId && !deletingId && !recovering && !purging && !checkingPurge) {
        event.preventDefault();
        onClose();
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    editingId,
    confirmDeleteId,
    purgeConfirm,
    openingId,
    deletingId,
    recovering,
    purging,
    checkingPurge,
    onClose,
  ]);

  const busy = Boolean(
    disabled ||
      openingId ||
      deletingId ||
      renamingId ||
      inspectingStorage ||
      recovering ||
      purging ||
      checkingPurge,
  );

  function startRename(item: LibraryItem) {
    if (busy) return;
    setConfirmDeleteId(null);
    setPurgeConfirm(null);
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

  async function handleRunInspection() {
    if (!onInspectStorage || busy) return;
    setStatusMessage('');
    setStorageBanner(null);
    setPurgeConfirm(null);
    try {
      const snapshot = await onInspectStorage();
      const parts: string[] = [
        `ตรวจสอบแล้ว: OPFS ${snapshot.opfsTotalFiles} ไฟล์ (${formatLibrarySize(snapshot.opfsTotalBytes)}) · IDB ${snapshot.idbTotalBlobs} รายการ (${formatLibrarySize(snapshot.idbTotalBytes)})`,
      ];
      if (snapshot.totalOrphanCount > 0) {
        parts.push(
          `พบไฟล์ตกค้าง ${snapshot.totalOrphanCount} รายการ (${formatLibrarySize(snapshot.totalOrphanBytes)})`,
        );
      } else {
        parts.push('ไม่พบไฟล์ตกค้าง');
      }
      if (snapshot.warnings.length > 0) {
        parts.push(snapshot.warnings[0]);
      }
      setStorageBanner({
        tone: snapshot.totalOrphanCount > 0 ? 'info' : 'success',
        text: parts.join(' · '),
      });
    } catch (error) {
      setStatusMessage(
        error instanceof Error ? error.message : 'ตรวจสอบพื้นที่จัดเก็บไม่สำเร็จ',
      );
    }
  }

  async function handleRunRecovery() {
    if (!onRecoverOrphans || busy) return;
    setStatusMessage('');
    setStorageBanner(null);
    setPurgeConfirm(null);
    try {
      const result = await onRecoverOrphans();
      const parts: string[] = [];

      if (result.recoveredCount > 0) {
        const sourceBits: string[] = [];
        if (result.recoveredOpfsCount > 0) {
          sourceBits.push(`OPFS ${result.recoveredOpfsCount}`);
        }
        if (result.recoveredIdbCount > 0) {
          sourceBits.push(`IDB ${result.recoveredIdbCount}`);
        }
        parts.push(
          `กู้คืนได้ ${result.recoveredCount} ไฟล์ รวม ${formatLibrarySize(result.recoveredBytes)}${sourceBits.length > 0 ? ` (${sourceBits.join(' / ')})` : ''}`,
        );
      } else {
        parts.push('ไม่พบไฟล์วิดีโอตกค้าง (> 1 MB) เพิ่มเติม');
      }

      if (result.incompleteCount > 0) {
        parts.push(
          `พบไฟล์เสีย/ไม่สมบูรณ์ (< 1 MB) เหลือ ${result.incompleteCount} ไฟล์ (${formatLibrarySize(result.incompleteBytes)})`,
        );
      } else {
        parts.push('ไม่มีไฟล์เสีย/ไม่สมบูรณ์ (< 1 MB) ค้างอยู่');
      }

      parts.push(
        `สแกนแล้ว OPFS ${result.opfsFilesFound} ไฟล์ / IDB ${result.idbBlobsFound} รายการ`,
      );

      if (result.usageBytes !== null) {
        parts.push(`พื้นที่เว็บใช้งานจริง ${formatLibrarySize(result.usageBytes)}`);
      }
      if (result.warnings.length > 0) {
        parts.push(result.warnings[0]);
      }

      setStorageBanner({
        tone: result.recoveredCount > 0 ? 'success' : 'info',
        text: parts.join(' · '),
      });
    } catch (error) {
      setStatusMessage(
        error instanceof Error ? error.message : 'สแกนกู้คืนไฟล์ตกค้างไม่สำเร็จ',
      );
    }
  }

  async function handleRequestPurge() {
    if (!onPurgeOrphans || busy) return;
    setStatusMessage('');
    setStorageBanner(null);
    setConfirmDeleteId(null);
    setEditingId(null);

    let snapshot = storageInspection;
    if (onInspectStorage) {
      setCheckingPurge(true);
      try {
        snapshot = await onInspectStorage();
      } catch (error) {
        setStatusMessage(
          error instanceof Error
            ? error.message
            : 'ตรวจสอบไฟล์ตกค้างก่อนล้างไม่สำเร็จ',
        );
        return;
      } finally {
        setCheckingPurge(false);
      }
    }

    if (!snapshot) {
      setStatusMessage('ยังไม่สามารถอ่านข้อมูลพื้นที่จัดเก็บได้ กรุณาลองอีกครั้ง');
      return;
    }

    if (snapshot.totalOrphanCount === 0) {
      const parts = [
        `ไม่พบไฟล์ตกค้างใน OPFS หรือ IndexedDB (OPFS: ${snapshot.opfsTotalFiles} ไฟล์ · IDB: ${snapshot.idbTotalBlobs} รายการ อยู่ในคลังทั้งหมดแล้ว)`,
      ];
      if (snapshot.unaccountedUsageBytes > 50 * 1024 * 1024) {
        parts.push(
          `พื้นที่ ${formatLibrarySize(snapshot.unaccountedUsageBytes)} ที่ Safari ยังรายงานอยู่อาจเป็นพื้นที่รอคืนของระบบ WebKit (ลองปิดแท็บแล้วเปิดใหม่)`,
        );
      }
      setStorageBanner({ tone: 'info', text: parts.join(' · ') });
      return;
    }

    setPurgeConfirm(snapshot);
  }

  async function handleConfirmPurge() {
    if (!onPurgeOrphans || purging) return;
    setStatusMessage('');
    try {
      const result = await onPurgeOrphans();
      setPurgeConfirm(null);

      const parts: string[] = [
        `ล้างไฟล์ตกค้างแล้ว ${result.totalRemovedCount} รายการ เคลียร์พื้นที่ได้ ${formatLibrarySize(result.totalFreedBytes)}`,
        `OPFS ${result.removedOpfsFiles} ไฟล์ (${formatLibrarySize(result.removedOpfsBytes)}) · IDB ${result.removedIdbBlobs} รายการ (${formatLibrarySize(result.removedIdbBytes)})`,
      ];
      if (result.usageBytesAfter !== null) {
        parts.push(
          `พื้นที่เว็บใช้งานจริงล่าสุด ${formatLibrarySize(result.usageBytesAfter)}`,
        );
      }
      if (result.warnings.length > 0) {
        parts.push(result.warnings[0]);
      }

      setStorageBanner({
        tone: result.totalRemovedCount > 0 ? 'success' : 'info',
        text: parts.join(' · '),
      });
    } catch (error) {
      setStatusMessage(
        error instanceof Error ? error.message : 'ล้างไฟล์ขยะค้างระบบไม่สำเร็จ',
      );
    }
  }

  const realUsageBytes =
    storageInspection?.usageBytes ?? summary.usageBytes;
  const effectiveUsedBytes =
    realUsageBytes !== null
      ? Math.max(summary.totalBytes, realUsageBytes)
      : summary.totalBytes;

  const effectiveQuotaBytes =
    storageInspection?.quotaBytes ?? summary.quotaBytes;

  const quotaPercent =
    effectiveQuotaBytes && effectiveQuotaBytes > 0
      ? Math.min(100, Math.max(0, (effectiveUsedBytes / effectiveQuotaBytes) * 100))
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
              disabled={Boolean(
                openingId || deletingId || recovering || purging || checkingPurge,
              )}
              onClick={onClose}
            >
              <ArrowLeft size={18} aria-hidden="true" />
              <span>กลับไปสตูดิโอ</span>
            </button>
            <h2 id="library-title" className="library-page-title">
              <Library size={22} aria-hidden="true" />
              <span>คลังวิดีโอ</span>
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
              </div>
            </div>
            {quotaPercent !== null && effectiveQuotaBytes !== null && (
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
                  {realUsageBytes !== null
                    ? `ใช้งานจริง ${formatLibrarySize(realUsageBytes)} / โควต้าโดยประมาณ ${formatLibrarySize(effectiveQuotaBytes)}`
                    : `โควต้าโดยประมาณ ${formatLibrarySize(effectiveQuotaBytes)}`}
                </small>
              </div>
            )}
          </div>
        </div>

        {cloudStatus && (
          <div className="library-summary" style={{ maxWidth: '100%', flex: 'none', minWidth: 0 }}>
            <div className="library-summary-row">
              <div className="library-summary-stat" role="status" style={{ flexWrap: 'wrap' }}>
                <Cloud size={16} />
                <span>{!cloudStatus.signedIn ? 'เข้าสู่ระบบเพื่อเชื่อมคลัง Safari และแอป'
                  : !cloudStatus.enabled ? 'อนุญาตซิงก์รายชื่อ ภาพปก คำบรรยาย และเวลา (ไม่ส่งไฟล์วิดีโอ)'
                  : cloudStatus.busy ? 'กำลังซิงก์คลัง…' : 'ซิงก์คลังอัตโนมัติ · วิดีโออยู่บนอุปกรณ์'}</span>
              </div>
              {!cloudStatus.signedIn ? <button className="glass-btn" onClick={onCloudConnect}>เข้าสู่ระบบ</button>
                : !cloudStatus.enabled ? <button className="glass-btn-primary" onClick={onCloudEnable}>เชื่อมคลัง</button>
                : <button className="glass-btn" onClick={onCloudRefresh} disabled={cloudStatus.busy}>ซิงก์ตอนนี้</button>}
            </div>
            {cloudStatus.error && <p className="error-text" role="alert">{cloudStatus.error}</p>}
            {cloudStatus.conflictCount > 0 && <p className="error-text" role="alert">มีข้อมูลต่างกัน {cloudStatus.conflictCount} เรื่อง · เก็บทั้งสองเวอร์ชันไว้ ไม่บันทึกทับอัตโนมัติ</p>}
          </div>
        )}
        <input ref={attachInputRef} type="file" hidden accept="video/*,.mp4,.mov,.mkv" onChange={event => {
          const selected = event.target.files?.[0]; event.target.value = '';
          const item = attachItemRef.current; attachItemRef.current = null;
          if (selected && item) void onAttachItem?.(item, selected);
        }} />
        {(onInspectStorage || onRecoverOrphans || onPurgeOrphans) && (
          <div
            className="library-summary"
            style={{ maxWidth: '100%', flex: 'none', minWidth: 0 }}
            aria-label="จัดการพื้นที่และไฟล์ตกค้าง"
          >
            <div className="library-summary-row">
              <div
                className="library-summary-stat"
                style={{ flexWrap: 'wrap', rowGap: 4 }}
              >
                <HardDrive size={15} aria-hidden="true" />
                <span>พื้นที่เว็บใช้งานจริง:</span>
                <strong>
                  {realUsageBytes !== null
                    ? formatLibrarySize(realUsageBytes)
                    : inspectingStorage
                      ? 'กำลังตรวจสอบ...'
                      : 'ไม่ทราบ'}
                </strong>
                <span style={{ opacity: 0.88 }}>
                  {storageInspection
                    ? `(OPFS: ${storageInspection.opfsTotalFiles} ไฟล์ / IDB: ${storageInspection.idbTotalBlobs} รายการ)`
                    : inspectingStorage
                      ? '(กำลังสแกน OPFS / IDB...)'
                      : '(กด “ตรวจสอบพื้นที่” เพื่อสแกน OPFS / IDB)'}
                </span>
                {storageInspection && storageInspection.totalOrphanCount > 0 && (
                  <span
                    className="library-pill"
                    style={{
                      color: '#ffd6dd',
                      background: 'rgba(232, 82, 108, 0.22)',
                      boxShadow:
                        'inset 0 1px 0 rgba(255, 198, 208, 0.28), inset 0 0 0 1px rgba(255, 134, 154, 0.3)',
                    }}
                    title={`OPFS ตกค้าง ${storageInspection.opfsOrphanFiles} ไฟล์ (${formatLibrarySize(storageInspection.opfsOrphanBytes)}) · IDB ตกค้าง ${storageInspection.idbOrphanBlobs} รายการ (${formatLibrarySize(storageInspection.idbOrphanBytes)})`}
                  >
                    ไฟล์ตกค้าง {storageInspection.totalOrphanCount} รายการ (
                    {formatLibrarySize(storageInspection.totalOrphanBytes)})
                  </span>
                )}
                {storageInspection && storageInspection.totalOrphanCount === 0 && (
                  <span className="library-pill library-pill-mint">
                    ไม่พบไฟล์ตกค้าง
                  </span>
                )}
              </div>

              <div className="library-summary-pills" style={{ gap: 8 }}>
                {onInspectStorage && (
                  <button
                    type="button"
                    className="glass-btn library-btn-compact"
                    disabled={busy}
                    onClick={() => void handleRunInspection()}
                  >
                    {inspectingStorage ? (
                      <>
                        <Loader2 size={14} className="spin" aria-hidden="true" />
                        <span>กำลังตรวจสอบ...</span>
                      </>
                    ) : (
                      <>
                        <HardDrive size={14} aria-hidden="true" />
                        <span>ตรวจสอบพื้นที่</span>
                      </>
                    )}
                  </button>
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

                {onPurgeOrphans && (
                  <button
                    type="button"
                    className="glass-btn library-btn-compact"
                    disabled={busy}
                    onClick={() => void handleRequestPurge()}
                  >
                    {purging || checkingPurge ? (
                      <>
                        <Loader2 size={14} className="spin" aria-hidden="true" />
                        <span>
                          {checkingPurge ? 'กำลังตรวจสอบ...' : 'กำลังล้าง...'}
                        </span>
                      </>
                    ) : (
                      <>
                        <Trash2 size={14} aria-hidden="true" />
                        <span>ล้างไฟล์ขยะค้างระบบ</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>

            {purgeConfirm && (
              <div
                className="library-confirm-row"
                role="alertdialog"
                aria-label="ยืนยันการล้างไฟล์ขยะค้างระบบ"
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                  <span className="library-confirm-text">
                    ยืนยันล้างไฟล์ตกค้าง {purgeConfirm.totalOrphanCount} รายการ รวม{' '}
                    {formatLibrarySize(purgeConfirm.totalOrphanBytes)}?
                  </span>
                  <small style={{ fontSize: 12, color: 'rgba(255, 224, 230, 0.88)', lineHeight: 1.45 }}>
                    OPFS ตกค้าง {purgeConfirm.opfsOrphanFiles} ไฟล์ (
                    {formatLibrarySize(purgeConfirm.opfsOrphanBytes)}) · IDB ตกค้าง{' '}
                    {purgeConfirm.idbOrphanBlobs} รายการ (
                    {formatLibrarySize(purgeConfirm.idbOrphanBytes)})
                    {purgeConfirm.totalIncompleteCount > 0
                      ? ` · ไฟล์ไม่สมบูรณ์ (< 1 MB) ${purgeConfirm.totalIncompleteCount} รายการ`
                      : ''}
                    {' · '}คลิปในคลัง ({purgeConfirm.libraryItemCount} เรื่อง) จะไม่ถูกลบ
                  </small>
                  {purgeConfirm.totalRecoverableCount > 0 && (
                    <small style={{ fontSize: 12, color: '#ffe5a8', lineHeight: 1.45 }}>
                      พบไฟล์ขนาด &gt; 1 MB ที่ยังไม่ได้กู้ {purgeConfirm.totalRecoverableCount}{' '}
                      รายการ ({formatLibrarySize(purgeConfirm.totalRecoverableBytes)}) —
                      หากอยากเปิดดูก่อน ให้กดยกเลิกแล้วกด “สแกนกู้ไฟล์ตกค้าง”
                    </small>
                  )}
                </div>
                <div className="library-confirm-btns">
                  <button
                    type="button"
                    className="glass-btn library-btn-compact"
                    disabled={purging}
                    onClick={() => setPurgeConfirm(null)}
                  >
                    ยกเลิก
                  </button>
                  <button
                    type="button"
                    className="glass-btn library-btn-danger library-btn-compact"
                    disabled={purging}
                    onClick={() => void handleConfirmPurge()}
                  >
                    {purging ? (
                      <>
                        <Loader2 size={14} className="spin" aria-hidden="true" />
                        <span>กำลังล้าง...</span>
                      </>
                    ) : (
                      <>
                        <Trash2 size={14} aria-hidden="true" />
                        <span>ยืนยันล้างไฟล์ตกค้าง</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {loadError && (
          <p role="alert" className="error-text library-status-banner">
            <AlertCircle size={15} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 6 }} aria-hidden="true" />
            เกิดปัญหาในการเปิดฐานข้อมูลคลัง: {loadError}
          </p>
        )}

        {storageBanner && (
          <p
            role="status"
            className="library-status-banner"
            style={{
              margin: 0,
              fontSize: '0.88rem',
              color: storageBanner.tone === 'success' ? '#d4fff0' : '#dcebff',
              background:
                storageBanner.tone === 'success'
                  ? 'rgba(38, 178, 128, 0.14)'
                  : 'rgba(56, 152, 255, 0.14)',
              boxShadow:
                storageBanner.tone === 'success'
                  ? 'inset 0 0 0 1px rgba(120, 240, 198, 0.28)'
                  : 'inset 0 0 0 1px rgba(154, 206, 255, 0.26)',
            }}
          >
            {storageBanner.text}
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
            {realUsageBytes !== null && realUsageBytes > 0 && (
              <p style={{ marginTop: 6, opacity: 0.9 }}>
                ตรวจพบพื้นที่เว็บใช้งานจริง{' '}
                <strong>{formatLibrarySize(realUsageBytes)}</strong> —
                สามารถกดสแกนกู้ไฟล์ตกค้างเพื่อเปิดดู หรือล้างไฟล์ขยะค้างระบบได้จากปุ่มด้านล่าง
              </p>
            )}
            {(onRecoverOrphans || onPurgeOrphans) && (
              <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 10, marginTop: 12 }}>
                {onRecoverOrphans && (
                  <button
                    type="button"
                    className="glass-btn"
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
                {onPurgeOrphans && (
                  <button
                    type="button"
                    className="glass-btn"
                    disabled={busy}
                    onClick={() => void handleRequestPurge()}
                  >
                    {purging || checkingPurge ? (
                      <>
                        <Loader2 size={16} className="spin" aria-hidden="true" />
                        <span>{checkingPurge ? 'กำลังตรวจสอบ...' : 'กำลังล้าง...'}</span>
                      </>
                    ) : (
                      <>
                        <Trash2 size={16} aria-hidden="true" />
                        <span>ล้างไฟล์ขยะค้างระบบ</span>
                      </>
                    )}
                  </button>
                )}
              </div>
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
              const savedPlaybackTime =
                typeof item.lastPlaybackTime === 'number' &&
                Number.isFinite(item.lastPlaybackTime)
                  ? Math.max(0, item.lastPlaybackTime)
                  : Math.max(0, item.lastPosition || 0);
              const hasResumeTime =
                savedPlaybackTime > 2 &&
                (item.duration <= 0 || savedPlaybackTime < item.duration - 3);
              const progressRatio =
                item.duration > 0 && savedPlaybackTime > 0
                  ? Math.min(1, Math.max(0, savedPlaybackTime / item.duration))
                  : 0;
              const progressPercent = Math.round(progressRatio * 100);
              const showWatchProgress =
                (hasResumeTime && item.duration > 0) || progressRatio > 0;
              const progressLabel = hasResumeTime
                ? `ดูค้างไว้ ${formatClock(savedPlaybackTime)}`
                : progressPercent >= 98
                  ? 'ดูจบแล้ว'
                  : item.lastWatchedAt
                    ? 'เริ่มดูตั้งแต่ต้น'
                    : 'ยังไม่เริ่มดู';
              const lastWatchedTimestamp =
                item.lastWatchedAt ?? item.updatedAt ?? item.createdAt;
              const lastWatchedLabel = formatUpdatedDate(lastWatchedTimestamp);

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

                    {showWatchProgress && (
                      <div
                        className="library-watch-track"
                        data-resumable={hasResumeTime}
                        role="progressbar"
                        aria-label={`ความคืบหน้าการรับชม ${item.title}`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={progressPercent}
                      >
                        <span style={{ transform: `scaleX(${progressRatio})` }} />
                      </div>
                    )}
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
                          disabled={busy || item.cloudOnly}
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
                      <span>{item.cloudOnly ? 'คลาวด์ · รอไฟล์' : item.storageBackend === 'opfs' ? 'OPFS' : 'IDB'}</span>
                      {item.cloudSynced && !item.cloudOnly && <span>☁ ซิงก์แล้ว</span>}
                      {item.cloudConflict && <span>ข้อมูลขัดแย้ง</span>}
                    </div>

                    <div className="library-progress-meta">
                      {hasResumeTime ? (
                        <span className="library-pill library-pill-accent">
                          {progressLabel}
                        </span>
                      ) : (
                        <span>{progressLabel}</span>
                      )}
                      {lastWatchedLabel && (
                        <small>
                          {item.lastWatchedAt
                            ? `ดูล่าสุด ${lastWatchedLabel}`
                            : lastWatchedLabel}
                        </small>
                      )}
                    </div>

                    {item.cloudConflict && onResolveConflict && (
                      <div className="library-card-actions">
                        <button className="glass-btn" disabled={busy || cloudStatus?.busy} onClick={async () => {
                          if (!window.confirm('ใช้คำบรรยายในเครื่องแทนเวอร์ชันบนคลาวด์หรือไม่?')) return;
                          try { await onResolveConflict(item, true); }
                          catch (e) { setStatusMessage(e instanceof Error ? e.message : String(e)); }
                        }}>ใช้เวอร์ชันในเครื่อง</button>
                        <button className="glass-btn" disabled={busy || cloudStatus?.busy} onClick={async () => {
                          if (!window.confirm('ใช้คำบรรยายจากคลาวด์แทนเวอร์ชันในเครื่องหรือไม่? ไฟล์วิดีโอจะไม่ถูกลบ')) return;
                          try { await onResolveConflict(item, false); }
                          catch (e) { setStatusMessage(e instanceof Error ? e.message : String(e)); }
                        }}>ใช้เวอร์ชันคลาวด์</button>
                      </div>
                    )}
                    <div className="library-card-actions">
                      {isConfirmingDelete ? (
                        <div className="library-confirm-row">
                          <span className="library-confirm-text">{item.cloudSynced ? 'นำออกจากคลังที่ซิงก์? ไฟล์บนอุปกรณ์อื่นจะไม่ถูกลบ' : 'ยืนยันการลบ?'}</span>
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
                            onClick={() => {
                              if (item.cloudOnly) {
                                attachItemRef.current = item;
                                attachInputRef.current?.click();
                              } else void onOpenItem(item);
                            }}
                          >
                            {isOpening ? (
                              <>
                                <Loader2 size={16} className="spin" />
                                กำลังเปิด...
                              </>
                            ) : (
                              <>
                                <Play size={15} fill="currentColor" />
                                {item.cloudOnly ? 'เลือกไฟล์ต้นฉบับ' : 'เปิดดู'}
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
