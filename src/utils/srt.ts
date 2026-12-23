import {
  DEFAULT_SETTINGS,
  STORAGE_KEY,
  type AppSettings,
  type SubtitleCue,
  type TonePreset,
} from '../types';

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0');
}

function safeSeconds(seconds: number): number {
  return Number.isFinite(seconds)
    ? Math.min(Math.max(0, seconds), Number.MAX_SAFE_INTEGER / 1000)
    : 0;
}

export function formatSrtTimestamp(seconds: number): string {
  const total = Math.round(safeSeconds(seconds) * 1000);

  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor(total / 60_000) % 60;
  const secs = Math.floor(total / 1000) % 60;
  const milliseconds = total % 1000;

  return `${pad(hours)}:${pad(minutes)}:${pad(secs)},${pad(milliseconds, 3)}`;
}

export function formatDisplayTime(seconds: number): string {
  const totalTenths = Math.round(safeSeconds(seconds) * 10);

  if (totalTenths >= 36_000) {
    const totalSeconds = Math.floor(totalTenths / 10);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor(totalSeconds / 60) % 60;
    const secs = totalSeconds % 60;

    return `${pad(hours)}:${pad(minutes)}:${pad(secs)}`;
  }

  const minutes = Math.floor(totalTenths / 600);
  const secs = Math.floor(totalTenths / 10) % 60;
  const tenths = totalTenths % 10;

  return `${pad(minutes)}:${pad(secs)}.${tenths}`;
}

export function parseDisplayTime(input: string): number | null {
  const value = input.trim().replace(',', '.');

  if (!value) return null;

  const parts = value.split(':');

  if (parts.length > 3) return null;

  const secondsPart = parts[parts.length - 1];

  if (!/^\d+(?:\.\d+)?$/.test(secondsPart)) {
    return null;
  }

  const seconds = Number(secondsPart);

  if (!Number.isFinite(seconds)) return null;

  if (parts.length === 1) {
    return seconds <= Number.MAX_SAFE_INTEGER / 1000
      ? seconds
      : null;
  }

  if (seconds >= 60 || !/^\d{1,2}(?:\.\d+)?$/.test(secondsPart)) {
    return null;
  }

  const minutesPart = parts[parts.length - 2];

  if (!/^\d+$/.test(minutesPart)) return null;

  const minutes = Number(minutesPart);

  if (parts.length === 3 && (minutes >= 60 || minutesPart.length > 2)) {
    return null;
  }

  let hours = 0;

  if (parts.length === 3) {
    if (!/^\d+$/.test(parts[0])) return null;
    hours = Number(parts[0]);
  }

  const total = hours * 3600 + minutes * 60 + seconds;

  return Number.isFinite(total) && total <= Number.MAX_SAFE_INTEGER / 1000
    ? total
    : null;
}

export function generateSrt(
  cues: SubtitleCue[],
  mode: 'th' | 'both' | 'zh',
): string {
  const blocks: string[] = [];

  for (const cue of cues) {
    if (cue.filteredOut === true) continue;

    const zh = cue.zh.trim();
    const th = cue.th.trim();

    const text =
      mode === 'both'
        ? [zh, th].filter(Boolean).join('\n')
        : mode === 'zh'
          ? zh
          : th;

    if (!text) continue;

    const start = safeSeconds(cue.start);
    const end = Math.max(start, safeSeconds(cue.end));

    const normalizedText = text
      .replace(/\r\n?/g, '\n')
      .replace(/\n[ \t]*\n+/g, '\n')
      .split('\n')
      .join('\r\n');

    blocks.push(
      [
        String(blocks.length + 1),
        `${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}`,
        normalizedText,
      ].join('\r\n'),
    );
  }

  return blocks.length ? `${blocks.join('\r\n\r\n')}\r\n\r\n` : '';
}

export function downloadFile(
  content: string | Blob,
  filename: string,
  mimeType = 'text/plain;charset=utf-8',
): void {
  const blob =
    typeof content === 'string'
      ? new Blob([content], { type: mimeType })
      : content;

  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');

  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';

  try {
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    anchor.remove();

    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 10_000);
  }
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof document === 'undefined') return false;

  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Safari may deny Clipboard API access outside a permitted gesture.
  }

  const previousFocus =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

  const selection = window.getSelection();
  const ranges: Range[] = [];

  if (selection) {
    for (let i = 0; i < selection.rangeCount; i++) {
      ranges.push(selection.getRangeAt(i).cloneRange());
    }
  }

  const textarea = document.createElement('textarea');

  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute('aria-hidden', 'true');

  Object.assign(textarea.style, {
    position: 'fixed',
    top: '0',
    left: '0',
    width: '1px',
    height: '1px',
    opacity: '0',
    fontSize: '16px',
    pointerEvents: 'none',
  });

  try {
    const container = document.querySelector('dialog[open]') ?? document.body;

    container.appendChild(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);

    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    previousFocus?.focus({ preventScroll: true });

    if (selection) {
      selection.removeAllRanges();

      for (const range of ranges) {
        selection.addRange(range);
      }
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function numberValue(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function stringList(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    return [...fallback];
  }

  return [...new Set(value.map(item => item.trim()).filter(Boolean))];
}

export function normalizeSettings(value: unknown): AppSettings {
  const defaults = DEFAULT_SETTINGS;
  const data = isRecord(value) ? value : {};

  const provider = isRecord(data.providerConfig)
    ? data.providerConfig
    : {};

  const providerDefaults = defaults.providerConfig;

  const tones: TonePreset[] = [
    'verbatim',
    'casual',
    'intimate',
    'custom',
  ];

  const tonePreset = tones.includes(data.tonePreset as TonePreset)
    ? (data.tonePreset as TonePreset)
    : defaults.tonePreset;

  const groqModel =
    data.groqModel === 'whisper-large-v3' ||
    data.groqModel === 'whisper-large-v3-turbo'
      ? data.groqModel
      : defaults.groqModel;

  return {
    groqApiKey: stringValue(data.groqApiKey, defaults.groqApiKey).trim(),

    groqModel,

    groqPrompt: stringValue(data.groqPrompt, defaults.groqPrompt),

    enableHallucinationFilter: booleanValue(
      data.enableHallucinationFilter,
      defaults.enableHallucinationFilter,
    ),

    noSpeechThreshold: numberValue(
      data.noSpeechThreshold,
      defaults.noSpeechThreshold,
      0,
      1,
    ),

    avgLogprobThreshold: numberValue(
      data.avgLogprobThreshold,
      defaults.avgLogprobThreshold,
      -Number.MAX_VALUE,
      0,
    ),

    hallucinationBlacklist: stringList(
      data.hallucinationBlacklist,
      defaults.hallucinationBlacklist,
    ),

    openrouterApiKey: stringValue(
      data.openrouterApiKey,
      defaults.openrouterApiKey,
    ).trim(),

    openrouterModel:
      stringValue(data.openrouterModel, defaults.openrouterModel).trim() ||
      defaults.openrouterModel,

    providerConfig: {
      allowFallbacks: booleanValue(
        provider.allowFallbacks,
        providerDefaults.allowFallbacks,
      ),

      zeroDataRetention: booleanValue(
        provider.zeroDataRetention,
        providerDefaults.zeroDataRetention,
      ),

      ignoreProviders: stringList(
        provider.ignoreProviders,
        providerDefaults.ignoreProviders,
      ),
    },

    tonePreset,

    pronounGuide: stringValue(
      data.pronounGuide,
      defaults.pronounGuide,
    ),

    customSystemPrompt: stringValue(
      data.customSystemPrompt,
      defaults.customSystemPrompt,
    ),

    batchSize: Math.round(
      numberValue(data.batchSize, defaults.batchSize, 10, 40),
    ),
  };
}

export function loadSettings(): AppSettings {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);

    return normalizeSettings(stored ? JSON.parse(stored) : {});
  } catch {
    return normalizeSettings({});
  }
}

export function saveSettings(settings: AppSettings): void {
  const normalized = normalizeSettings(settings);

  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    throw new Error('ไม่สามารถบันทึกการตั้งค่าลงในพื้นที่จัดเก็บของ Safari ได้');
  }
}
