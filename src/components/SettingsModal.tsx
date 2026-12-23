import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Download, Eye, EyeOff, RotateCcw, Settings2, Upload, X } from 'lucide-react';
import {
  DEFAULT_SETTINGS,
  DEFAULT_SYSTEM_PROMPT,
  OPENROUTER_MODEL_PRESETS,
  type AppSettings,
  type OpenRouterProviderConfig,
  type TonePreset,
} from '../types';
import { downloadFile, normalizeSettings } from '../utils/srt';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  settings: AppSettings;
  onSave: (next: AppSettings) => void;
}

const tabs = ['API & Models', 'Translation & Prompt', 'Filter & Backup'] as const;

export function SettingsModal(props: SettingsModalProps) {
  return props.isOpen ? <SettingsDialog {...props} /> : null;
}

function SettingsDialog({ onClose, settings, onSave }: SettingsModalProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState(() => normalizeSettings(settings));
  const [tab, setTab] = useState(0);
  const [showGroq, setShowGroq] = useState(false);
  const [showRouter, setShowRouter] = useState(false);
  const [ignore, setIgnore] = useState(() => draft.providerConfig.ignoreProviders.join(', '));
  const [blacklist, setBlacklist] = useState(() => draft.hallucinationBlacklist.join('\n'));
  const [batch, setBatch] = useState(String(draft.batchSize));
  const [speech, setSpeech] = useState(String(draft.noSpeechThreshold));
  const [logprob, setLogprob] = useState(String(draft.avgLogprobThreshold));
  const [message, setMessage] = useState('');
  const [includeKeys, setIncludeKeys] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [tab]);

  function update(patch: Partial<AppSettings>) {
    setDraft(previous => ({ ...previous, ...patch }));
  }

  function provider(patch: Partial<OpenRouterProviderConfig>) {
    setDraft(previous => ({
      ...previous,
      providerConfig: { ...previous.providerConfig, ...patch },
    }));
  }

  function collect(): AppSettings | null {
    const size = Number(batch);
    const probability = Number(speech);
    const score = Number(logprob);
    if (!Number.isInteger(size) || size < 10 || size > 40) {
      setMessage('Batch size ต้องเป็นจำนวนเต็ม 10–40');
      return null;
    }
    if (!speech.trim() || !Number.isFinite(probability) || probability < 0 || probability > 1) {
      setMessage('No-speech threshold ต้องอยู่ระหว่าง 0 ถึง 1');
      return null;
    }
    if (!logprob.trim() || !Number.isFinite(score) || score > 0) {
      setMessage('Average log probability ต้องไม่เกิน 0');
      return null;
    }
    if (!draft.openrouterModel.trim()) {
      setMessage('กรุณาระบุ OpenRouter Model ID');
      return null;
    }
    return normalizeSettings({
      ...draft,
      batchSize: size,
      noSpeechThreshold: probability,
      avgLogprobThreshold: score,
      hallucinationBlacklist: blacklist.split(/\r?\n/),
      providerConfig: { ...draft.providerConfig, ignoreProviders: ignore.split(',') },
    });
  }

  function save() {
    const next = collect();
    if (!next) return;
    try {
      onSave(next);
      onClose();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'บันทึกการตั้งค่าไม่สำเร็จ');
    }
  }

  function exportSettings() {
    const next = collect();
    if (!next) return;
    const { groqApiKey, openrouterApiKey, ...publicSettings } = next;
    const data = includeKeys ? next : publicSettings;
    downloadFile(JSON.stringify(data, null, 2), 'substudio-settings.json', 'application/json;charset=utf-8');
    setMessage(includeKeys ? 'ส่งออกไฟล์พร้อม API Keys แล้ว' : 'ส่งออกการตั้งค่าโดยไม่รวม API Keys แล้ว');
  }

  async function importSettings(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const data: unknown = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
      if (!data || typeof data !== 'object' || Array.isArray(data) ||
        !Object.keys(data).some(key => Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key))) {
        throw new Error();
      }
      const next = normalizeSettings({
        groqApiKey: draft.groqApiKey,
        openrouterApiKey: draft.openrouterApiKey,
        ...data,
      });
      setDraft(next);
      setIgnore(next.providerConfig.ignoreProviders.join(', '));
      setBlacklist(next.hallucinationBlacklist.join('\n'));
      setBatch(String(next.batchSize));
      setSpeech(String(next.noSpeechThreshold));
      setLogprob(String(next.avgLogprobThreshold));
      setShowGroq(false);
      setShowRouter(false);
      setIncludeKeys(false);
      setMessage('นำเข้าการตั้งค่าแล้ว กดบันทึกเพื่อยืนยัน');
    } catch {
      setMessage('ไฟล์ JSON ไม่ถูกต้องหรือไม่ใช่ไฟล์ตั้งค่าของ SubStudio');
    }
  }

  const preset = OPENROUTER_MODEL_PRESETS.find(model => model.id === draft.openrouterModel);

  return (
    <dialog ref={dialog} className="glass-panel glass-modal" aria-labelledby="settings-title"
      onCancel={event => { event.preventDefault(); onClose(); }}>
      <header className="flex shrink-0 items-center justify-between px-5 pb-3 pt-5 sm:px-7">
        <h2 id="settings-title" className="flex items-center gap-3 text-xl font-semibold">
          <Settings2 size={23} className="text-studio-accent" />ตั้งค่า
        </h2>
        <button type="button" className="glass-btn px-3" aria-label="ปิดการตั้งค่า" onClick={onClose}>
          <X size={21} />
        </button>
      </header>
      <nav className="grid shrink-0 grid-cols-3 gap-2 px-4 pb-4 sm:px-7" aria-label="หมวดการตั้งค่า">
        {tabs.map((name, index) => (
          <button key={name} type="button" aria-pressed={tab === index}
            className="glass-btn min-w-0 px-1 text-center text-xs sm:px-3 sm:text-sm"
            onClick={() => { setTab(index); setMessage(''); }}>
            {name}
          </button>
        ))}
      </nav>
      <div ref={scroll} className="glass-scroll space-y-4 px-4 pb-5 sm:px-7">
        {tab === 0 && <>
          <section className="glass-card space-y-4">
            <h3 className="font-semibold text-studio-accent">Groq · Speech Recognition</h3>
            <div className="glass-label">
              <label htmlFor="groq-key">Groq API Key</label>
              <div className="flex gap-2">
                <input id="groq-key" className="glass-input" type={showGroq ? 'text' : 'password'}
                  autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="gsk_..."
                  value={draft.groqApiKey} onChange={e => update({ groqApiKey: e.target.value })} />
                <button type="button" className="glass-btn px-3" aria-label={showGroq ? 'ซ่อนคีย์ Groq' : 'แสดงคีย์ Groq'}
                  aria-pressed={showGroq} onClick={() => setShowGroq(!showGroq)}>
                  {showGroq ? <EyeOff size={20} /> : <Eye size={20} />}
                </button>
              </div>
            </div>
            <label className="glass-label">Whisper Model
              <select className="glass-input" value={draft.groqModel}
                onChange={e => update({ groqModel: e.target.value as AppSettings['groqModel'] })}>
                <option value="whisper-large-v3">Whisper Large V3</option>
                <option value="whisper-large-v3-turbo">Whisper Large V3 Turbo</option>
              </select>
            </label>
            <label className="glass-label">Groq Prompt
              <textarea className="glass-input" rows={3} value={draft.groqPrompt}
                onChange={e => update({ groqPrompt: e.target.value })} />
            </label>
          </section>
          <section className="glass-card space-y-4">
            <h3 className="font-semibold text-studio-accent">OpenRouter · Translation</h3>
            <div className="glass-label">
              <label htmlFor="router-key">OpenRouter API Key</label>
              <div className="flex gap-2">
                <input id="router-key" className="glass-input" type={showRouter ? 'text' : 'password'}
                  autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="sk-or-..."
                  value={draft.openrouterApiKey} onChange={e => update({ openrouterApiKey: e.target.value })} />
                <button type="button" className="glass-btn px-3" aria-label={showRouter ? 'ซ่อนคีย์ OpenRouter' : 'แสดงคีย์ OpenRouter'}
                  aria-pressed={showRouter} onClick={() => setShowRouter(!showRouter)}>
                  {showRouter ? <EyeOff size={20} /> : <Eye size={20} />}
                </button>
              </div>
            </div>
            <label className="glass-label">Model Preset
              <select className="glass-input" value={preset?.id ?? ''}
                onChange={e => update({ openrouterModel: e.target.value })}>
                <option value="">Custom Model ID</option>
                {OPENROUTER_MODEL_PRESETS.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
              </select>
            </label>
            <label className="glass-label">Model ID
              <input className="glass-input" autoCapitalize="none" spellCheck={false} value={draft.openrouterModel}
                onChange={e => update({ openrouterModel: e.target.value })} placeholder="provider/model-name" />
            </label>
            <label className="glass-toggle">Zero Data Retention (ZDR)
              <input type="checkbox" role="switch" checked={draft.providerConfig.zeroDataRetention}
                onChange={e => provider({ zeroDataRetention: e.target.checked })} />
            </label>
            <label className="glass-toggle">Allow Provider Fallbacks
              <input type="checkbox" role="switch" checked={draft.providerConfig.allowFallbacks}
                onChange={e => provider({ allowFallbacks: e.target.checked })} />
            </label>
            <label className="glass-label">Ignore Providers · คั่นด้วยจุลภาค
              <input className="glass-input" value={ignore} onChange={e => setIgnore(e.target.value)} />
            </label>
            <p className="text-xs leading-6 text-studio-muted">API Keys จัดเก็บในเบราว์เซอร์โดยไม่มีการเข้ารหัส โปรดใช้บนอุปกรณ์ส่วนตัว</p>
          </section>
        </>}
        {tab === 1 && <section className="glass-card space-y-5">
          <label className="glass-label">Tone Preset
            <select className="glass-input" value={draft.tonePreset}
              onChange={e => update({ tonePreset: e.target.value as TonePreset })}>
              <option value="verbatim">Verbatim · ตรงตามต้นฉบับ</option>
              <option value="casual">Casual · ภาษาพูดทั่วไป</option>
              <option value="intimate">Intimate · ภาษาคนสนิท</option>
              <option value="custom">Custom · กำหนดเอง</option>
            </select>
          </label>
          <label className="glass-label">Pronoun Guide · แนวทางการใช้สรรพนาม
            <input className="glass-input" value={draft.pronounGuide} onChange={e => update({ pronounGuide: e.target.value })} />
          </label>
          <label className="glass-label">Batch Size · 10–40 บรรทัด
            <input className="glass-input" type="number" inputMode="numeric" min={10} max={40} step={1}
              value={batch} onChange={e => setBatch(e.target.value)} />
          </label>
          <div className="flex items-center justify-between gap-3">
            <label htmlFor="system-prompt" className="text-sm font-medium">System Prompt</label>
            <button type="button" className="glass-btn" onClick={() => update({ customSystemPrompt: DEFAULT_SYSTEM_PROMPT })}>
              <RotateCcw size={16} />Reset
            </button>
          </div>
          <textarea id="system-prompt" className="glass-input min-h-64 font-mono leading-7" rows={12}
            spellCheck={false} value={draft.customSystemPrompt} onChange={e => update({ customSystemPrompt: e.target.value })} />
        </section>}
        {tab === 2 && <>
          <section className="glass-card space-y-4">
            <label className="glass-toggle">Hallucination Filter
              <input type="checkbox" role="switch" checked={draft.enableHallucinationFilter}
                onChange={e => update({ enableHallucinationFilter: e.target.checked })} />
            </label>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="glass-label">No-speech Threshold
                <input className="glass-input" type="number" inputMode="decimal" min={0} max={1} step={0.01}
                  value={speech} onChange={e => setSpeech(e.target.value)} />
              </label>
              <label className="glass-label">Average Logprob Threshold
                <input className="glass-input" type="number" max={0} step={0.1} value={logprob} onChange={e => setLogprob(e.target.value)} />
              </label>
            </div>
            <label className="glass-label">Blacklist · หนึ่งรายการต่อบรรทัด
              <textarea className="glass-input" rows={9} spellCheck={false} value={blacklist} onChange={e => setBlacklist(e.target.value)} />
            </label>
          </section>
          <section className="glass-card space-y-4">
            <h3 className="font-semibold text-studio-accent">Settings Backup</h3>
            <label className="glass-toggle">รวม API Keys ในไฟล์ JSON ที่ไม่ได้เข้ารหัส
              <input type="checkbox" role="switch" checked={includeKeys} onChange={e => setIncludeKeys(e.target.checked)} />
            </label>
            <div className="flex flex-wrap gap-3">
              <button type="button" className="glass-btn flex-1" onClick={exportSettings}><Download size={18} />Export JSON</button>
              <button type="button" className="glass-btn flex-1" onClick={() => fileInput.current?.click()}><Upload size={18} />Import JSON</button>
              <input ref={fileInput} type="file" hidden accept=".json,application/json" onChange={importSettings} />
            </div>
          </section>
        </>}
      </div>
      <footer className="shrink-0 border-t border-white/10 px-5 py-4 sm:px-7">
        {message && <p role="status" className="mb-3 text-sm text-studio-accent">{message}</p>}
        <div className="flex justify-end gap-3">
          <button type="button" className="glass-btn" onClick={onClose}>ยกเลิก</button>
          <button type="button" className="glass-btn-primary min-w-28" onClick={save}>บันทึก</button>
        </div>
      </footer>
    </dialog>
  );
}

export default SettingsModal;
