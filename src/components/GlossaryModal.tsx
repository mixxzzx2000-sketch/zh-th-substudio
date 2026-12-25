import { useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  BookOpen,
  Check,
  ClipboardPaste,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import {
  createGlossaryId,
  getActiveGlossaryPreset,
  getValidGlossaryEntries,
  parseBulkGlossaryText,
  type GlossaryEntry,
  type GlossaryPreset,
  type GlossaryStore,
} from '../utils/glossaryStorage';

export interface GlossaryModalProps {
  isOpen: boolean;
  store: GlossaryStore;
  onClose: () => void;
  onSave: (next: GlossaryStore) => void;
}

export function GlossaryModal(props: GlossaryModalProps) {
  const [rendered, setRendered] = useState(props.isOpen);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (props.isOpen) {
      setRendered(true);
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => setVisible(true));
      });
      return () => cancelAnimationFrame(frame);
    }

    setVisible(false);
    if (!rendered) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const timer = window.setTimeout(() => setRendered(false), reduced ? 0 : 340);
    return () => window.clearTimeout(timer);
  }, [props.isOpen, rendered]);

  return rendered ? <GlossaryDialog {...props} visible={visible} /> : null;
}

function cloneStore(store: GlossaryStore): GlossaryStore {
  return {
    enabled: store.enabled,
    activePresetId: store.activePresetId,
    presets: store.presets.map(preset => ({
      ...preset,
      entries: preset.entries.map(entry => ({ ...entry })),
    })),
  };
}

function GlossaryDialog({
  visible,
  store,
  onClose,
  onSave,
}: GlossaryModalProps & { visible: boolean }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<GlossaryStore>(() => cloneStore(store));
  const [bulkText, setBulkText] = useState('');
  const [bulkOpen, setBulkOpen] = useState(false);
  const [renamingPreset, setRenamingPreset] = useState(false);
  const [presetNameInput, setPresetNameInput] = useState('');
  const [statusMessage, setStatusMessage] = useState('');

  useEffect(() => {
    const el = dialogRef.current;
    el?.showModal();
    return () => el?.close();
  }, []);

  const activePreset = getActiveGlossaryPreset(draft);
  const validCount = getValidGlossaryEntries(activePreset).length;

  function updateActivePreset(updater: (preset: GlossaryPreset) => GlossaryPreset) {
    setDraft(previous => ({
      ...previous,
      presets: previous.presets.map(preset =>
        preset.id === previous.activePresetId
          ? { ...updater(preset), updatedAt: Date.now() }
          : preset,
      ),
    }));
  }

  function handleAddRow() {
    setStatusMessage('');
    updateActivePreset(preset => ({
      ...preset,
      entries: [
        ...preset.entries,
        { id: createGlossaryId('row'), zh: '', th: '', note: '' },
      ],
    }));
  }

  function handleEditRow(
    rowId: string,
    field: keyof Omit<GlossaryEntry, 'id'>,
    value: string,
  ) {
    updateActivePreset(preset => ({
      ...preset,
      entries: preset.entries.map(entry =>
        entry.id === rowId ? { ...entry, [field]: value } : entry,
      ),
    }));
  }

  function handleDeleteRow(rowId: string) {
    updateActivePreset(preset => ({
      ...preset,
      entries: preset.entries.filter(entry => entry.id !== rowId),
    }));
  }

  function handleBulkImport() {
    const parsed = parseBulkGlossaryText(bulkText);
    if (parsed.length === 0) {
      setStatusMessage(
        'ไม่พบรูปแบบที่ถูกต้อง กรุณาใช้รูปแบบ คำจีน=คำแปลไทย หรือ คำจีน=คำแปลไทย|หมายเหตุ',
      );
      return;
    }

    let added = 0;
    let updated = 0;

    setDraft(previous => {
      const nextPresets = previous.presets.map(preset => {
        if (preset.id !== previous.activePresetId) return preset;
        const nextEntries = preset.entries.map(entry => ({ ...entry }));
        for (const item of parsed) {
          const existingIdx = nextEntries.findIndex(
            entry => entry.zh.trim() === item.zh,
          );
          if (existingIdx >= 0) {
            nextEntries[existingIdx] = {
              ...nextEntries[existingIdx],
              th: item.th,
              note: item.note || nextEntries[existingIdx].note,
            };
            updated += 1;
          } else {
            nextEntries.push({
              id: createGlossaryId('row'),
              zh: item.zh,
              th: item.th,
              note: item.note,
            });
            added += 1;
          }
        }
        return { ...preset, entries: nextEntries, updatedAt: Date.now() };
      });

      return {
        ...previous,
        enabled: true,
        presets: nextPresets,
      };
    });

    setBulkText('');
    setBulkOpen(false);
    setStatusMessage(
      `นำเข้าแล้ว ${added + updated} รายการ (เพิ่มใหม่ ${added} · อัปเดต ${updated})`,
    );
  }

  function handleCreatePreset() {
    const name = window.prompt('ตั้งชื่อชุดพจนานุกรมใหม่ (เช่น ชื่อซีรีส์/เรื่อง):')?.trim();
    if (!name) return;

    const newPreset: GlossaryPreset = {
      id: createGlossaryId('preset'),
      name,
      entries: [],
      updatedAt: Date.now(),
    };

    setDraft(previous => ({
      ...previous,
      activePresetId: newPreset.id,
      presets: [...previous.presets, newPreset],
    }));
    setRenamingPreset(false);
    setStatusMessage(`สร้างชุด "${name}" แล้ว`);
  }

  function startRenamePreset() {
    setPresetNameInput(activePreset.name);
    setRenamingPreset(true);
  }

  function commitRenamePreset() {
    const trimmed = presetNameInput.trim();
    if (!trimmed) {
      setRenamingPreset(false);
      return;
    }
    updateActivePreset(preset => ({ ...preset, name: trimmed }));
    setRenamingPreset(false);
    setStatusMessage(`เปลี่ยนชื่อชุดเป็น "${trimmed}" แล้ว`);
  }

  function handleDeletePreset() {
    if (draft.presets.length <= 1) {
      if (!window.confirm(`ล้างคำศัพท์ทั้งหมดในชุด "${activePreset.name}" หรือไม่?`)) {
        return;
      }
      updateActivePreset(preset => ({ ...preset, entries: [] }));
      setStatusMessage('ล้างรายการในชุดนี้แล้ว');
      return;
    }

    if (!window.confirm(`ลบชุดพจนานุกรม "${activePreset.name}" หรือไม่?`)) {
      return;
    }

    setDraft(previous => {
      const remaining = previous.presets.filter(p => p.id !== previous.activePresetId);
      return {
        ...previous,
        activePresetId: remaining[0].id,
        presets: remaining,
      };
    });
    setRenamingPreset(false);
    setStatusMessage('ลบชุดพจนานุกรมแล้ว');
  }

  function handleSaveAndClose() {
    // Strip completely blank rows on save
    const cleaned: GlossaryStore = {
      ...draft,
      presets: draft.presets.map(preset => ({
        ...preset,
        entries: preset.entries.filter(
          entry => entry.zh.trim() || entry.th.trim() || entry.note.trim(),
        ),
      })),
    };
    onSave(cleaned);
    onClose();
  }

  return (
    <dialog
      ref={dialogRef}
      className="settings-sheet glossary-sheet primary-glass"
      data-visible={visible}
      aria-labelledby="glossary-title"
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const { left, right, top, bottom } =
          event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < left ||
          event.clientX > right ||
          event.clientY < top ||
          event.clientY > bottom
        ) {
          onClose();
        }
      }}
    >
      <header className="sheet-header glossary-header">
        <div className="sheet-title">
          <h2 id="glossary-title">
            <BookOpen size={22} />
            พจนานุกรมชื่อตัวละครและสรรพนาม
          </h2>
          <button
            type="button"
            className="glass-btn circle"
            aria-label="ปิดพจนานุกรม"
            onClick={onClose}
          >
            <X size={20} />
          </button>
        </div>

        <div className="glossary-toolbar">
          <label className="glass-toggle glossary-enable-toggle">
            <span>เปิดใช้พจนานุกรมทุกชุดแปล</span>
            <input
              type="checkbox"
              role="switch"
              checked={draft.enabled}
              onChange={event =>
                setDraft(previous => ({ ...previous, enabled: event.target.checked }))
              }
            />
          </label>

          <div className="glossary-preset-row">
            {renamingPreset ? (
              <div className="glossary-preset-rename">
                <input
                  type="text"
                  className="glass-input"
                  aria-label="ชื่อชุดพจนานุกรม"
                  value={presetNameInput}
                  onChange={event => setPresetNameInput(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      commitRenamePreset();
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      setRenamingPreset(false);
                    }
                  }}
                />
                <button
                  type="button"
                  className="glass-btn circle"
                  aria-label="ยืนยันชื่อชุด"
                  onClick={commitRenamePreset}
                >
                  <Check size={17} />
                </button>
                <button
                  type="button"
                  className="glass-btn circle"
                  aria-label="ยกเลิกเปลี่ยนชื่อ"
                  onClick={() => setRenamingPreset(false)}
                >
                  <X size={17} />
                </button>
              </div>
            ) : (
              <>
                <select
                  className="glass-input glossary-preset-select"
                  aria-label="เลือกชุดเรื่องพจนานุกรม"
                  value={draft.activePresetId}
                  onChange={event => {
                    setDraft(previous => ({
                      ...previous,
                      activePresetId: event.target.value,
                    }));
                    setStatusMessage('');
                  }}
                >
                  {draft.presets.map(preset => (
                    <option key={preset.id} value={preset.id}>
                      {preset.name} ({getValidGlossaryEntries(preset).length} คำ)
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="glass-btn glossary-preset-btn"
                  title="สร้างชุดเรื่องใหม่"
                  onClick={handleCreatePreset}
                >
                  <Plus size={16} />
                  <span>ชุดใหม่</span>
                </button>
                <button
                  type="button"
                  className="glass-btn circle"
                  aria-label="เปลี่ยนชื่อชุดนี้"
                  title="เปลี่ยนชื่อชุดนี้"
                  onClick={startRenamePreset}
                >
                  <Pencil size={16} />
                </button>
                <button
                  type="button"
                  className="glass-btn circle glossary-danger-icon"
                  aria-label={draft.presets.length > 1 ? 'ลบชุดนี้' : 'ล้างคำศัพท์ในชุดนี้'}
                  title={draft.presets.length > 1 ? 'ลบชุดนี้' : 'ล้างคำศัพท์ในชุดนี้'}
                  onClick={handleDeletePreset}
                >
                  <Trash2 size={16} />
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      <div className="scroll-area sheet-scroll glossary-scroll">
        <div className="glossary-actions-bar">
          <button
            type="button"
            className="glass-btn"
            onClick={handleAddRow}
          >
            <Plus size={16} />
            เพิ่มคำศัพท์
          </button>
          <button
            type="button"
            className={`glass-btn${bulkOpen ? ' glossary-btn-active' : ''}`}
            onClick={() => setBulkOpen(previous => !previous)}
          >
            <ClipboardPaste size={16} />
            วางหลายบรรทัดพร้อมกัน
          </button>
        </div>

        {bulkOpen && (
          <section className="setting-group glossary-bulk-box" aria-label="นำเข้าหลายบรรทัด">
            <label className="glass-label">
              <span>
                วางรายการ (1 บรรทัดต่อ 1 คำ รูปแบบ <code>คำจีน=คำแปลไทย</code> หรือ{' '}
                <code>คำจีน=คำแปลไทย|หมายเหตุ/สรรพนาม</code>)
              </span>
              <textarea
                rows={4}
                className="glass-input glossary-bulk-textarea"
                placeholder={'小郁=เสี่ยวอวี้|พระเอก แทนตัวเองว่าฉัน\n阿明=อาหมิง|เพื่อนสนิท เรียกกันว่าแก/ฉัน'}
                value={bulkText}
                onChange={event => setBulkText(event.target.value)}
              />
            </label>
            <div className="glossary-bulk-actions">
              <button
                type="button"
                className="glass-btn"
                onClick={() => {
                  setBulkText('');
                  setBulkOpen(false);
                }}
              >
                ปิดช่องวาง
              </button>
              <button
                type="button"
                className="glass-btn-primary glossary-bulk-submit"
                disabled={!bulkText.trim()}
                onClick={handleBulkImport}
              >
                <Check size={16} />
                นำเข้ารายการ
              </button>
            </div>
          </section>
        )}

        {activePreset.entries.length === 0 ? (
          <div className="glossary-empty">
            <p>ยังไม่มีคำศัพท์ในชุด “{activePreset.name}”</p>
            <small>
              กด “เพิ่มคำศัพท์” หรือ “วางหลายบรรทัดพร้อมกัน” เพื่อล็อกชื่อตัวละครและสรรพนามให้ตรงกันทุกตอน
            </small>
          </div>
        ) : (
          <div className="glossary-rows">
            {activePreset.entries.map((entry, idx) => (
              <div
                key={entry.id}
                className="glossary-row"
                style={{ '--stagger-i': Math.min(idx, 7) } as CSSProperties}
              >
                <input
                  type="text"
                  className="glass-input"
                  lang="zh"
                  aria-label={`คำจีน แถวที่ ${idx + 1}`}
                  placeholder="คำจีน เช่น 小郁"
                  value={entry.zh}
                  onChange={event => handleEditRow(entry.id, 'zh', event.target.value)}
                />
                <input
                  type="text"
                  className="glass-input"
                  lang="th"
                  aria-label={`คำแปลไทย แถวที่ ${idx + 1}`}
                  placeholder="คำแปลไทย เช่น เสี่ยวอวี้"
                  value={entry.th}
                  onChange={event => handleEditRow(entry.id, 'th', event.target.value)}
                />
                <input
                  type="text"
                  className="glass-input glossary-note-input"
                  lang="th"
                  aria-label={`หมายเหตุหรือสรรพนาม แถวที่ ${idx + 1}`}
                  placeholder="หมายเหตุ/สรรพนาม (ไม่บังคับ)"
                  value={entry.note}
                  onChange={event => handleEditRow(entry.id, 'note', event.target.value)}
                />
                <button
                  type="button"
                  className="glass-btn circle glossary-danger-icon"
                  aria-label={`ลบแถวที่ ${idx + 1}`}
                  onClick={() => handleDeleteRow(entry.id)}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <footer className="sheet-footer primary-glass glossary-footer">
        <p role="status" className={statusMessage ? '' : 'subtext'}>
          {statusMessage ||
            (draft.enabled
              ? `เปิดใช้งานชุด “${activePreset.name}” (${validCount} รายการพร้อมส่งเข้า Prompt)`
              : `พจนานุกรมปิดอยู่ · ชุด “${activePreset.name}” (${validCount} รายการ)`)}
        </p>
        <div>
          <button type="button" className="glass-btn" onClick={onClose}>
            ยกเลิก
          </button>
          <button
            type="button"
            className="glass-btn-primary"
            onClick={handleSaveAndClose}
          >
            บันทึกพจนานุกรม
          </button>
        </div>
      </footer>
    </dialog>
  );
}

export default GlossaryModal;
