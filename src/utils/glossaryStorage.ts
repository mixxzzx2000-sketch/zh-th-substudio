export interface GlossaryEntry {
  id: string;
  zh: string;
  th: string;
  note: string;
}

export interface GlossaryPreset {
  id: string;
  name: string;
  entries: GlossaryEntry[];
  updatedAt: number;
}

export interface GlossaryStore {
  enabled: boolean;
  activePresetId: string;
  presets: GlossaryPreset[];
}

const GLOSSARY_STORAGE_KEY = 'zh_th_substudio_glossary_v1';

export function createGlossaryId(prefix = 'gl'): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function createDefaultPreset(): GlossaryPreset {
  return {
    id: 'preset_default',
    name: 'ชุดเริ่มต้น',
    entries: [],
    updatedAt: Date.now(),
  };
}

export function createDefaultGlossaryStore(): GlossaryStore {
  const preset = createDefaultPreset();
  return {
    enabled: false,
    activePresetId: preset.id,
    presets: [preset],
  };
}

export function loadGlossaryStore(): GlossaryStore {
  try {
    const raw = localStorage.getItem(GLOSSARY_STORAGE_KEY);
    if (!raw) return createDefaultGlossaryStore();
    const parsed = JSON.parse(raw) as Partial<GlossaryStore>;
    if (!parsed || !Array.isArray(parsed.presets) || parsed.presets.length === 0) {
      return createDefaultGlossaryStore();
    }

    const presets: GlossaryPreset[] = parsed.presets
      .filter(p => p && typeof p.id === 'string' && typeof p.name === 'string')
      .map(p => ({
        id: p.id,
        name: p.name.trim() || 'ชุดไม่มีชื่อ',
        updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : Date.now(),
        entries: Array.isArray(p.entries)
          ? p.entries
              .filter(e => e && typeof e.zh === 'string' && typeof e.th === 'string')
              .map(e => ({
                id: typeof e.id === 'string' && e.id ? e.id : createGlossaryId('row'),
                zh: e.zh,
                th: e.th,
                note: typeof e.note === 'string' ? e.note : '',
              }))
          : [],
      }));

    if (presets.length === 0) return createDefaultGlossaryStore();

    const activePresetId =
      typeof parsed.activePresetId === 'string' &&
      presets.some(p => p.id === parsed.activePresetId)
        ? parsed.activePresetId
        : presets[0].id;

    return {
      enabled: Boolean(parsed.enabled),
      activePresetId,
      presets,
    };
  } catch {
    return createDefaultGlossaryStore();
  }
}

export function saveGlossaryStore(store: GlossaryStore): void {
  try {
    localStorage.setItem(GLOSSARY_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore quota/private-mode storage errors.
  }
}

export function getActiveGlossaryPreset(store: GlossaryStore): GlossaryPreset {
  return (
    store.presets.find(p => p.id === store.activePresetId) ??
    store.presets[0] ??
    createDefaultPreset()
  );
}

export function getValidGlossaryEntries(preset: GlossaryPreset): GlossaryEntry[] {
  return preset.entries.filter(entry => entry.zh.trim() && entry.th.trim());
}

/**
 * Parses multi-line bulk glossary text.
 * Supported formats per line:
 *   小郁=เสี่ยวอวี้
 *   小郁=เสี่ยวอวี้|พระเอก แทนตัวเองว่าฉัน
 * Also accepts ->, →, or : as fallback separator when = is absent.
 */
export function parseBulkGlossaryText(
  raw: string,
): Array<{ zh: string; th: string; note: string }> {
  const results: Array<{ zh: string; th: string; note: string }> = [];
  const lines = raw.replace(/\r\n/g, '\n').split('\n');

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;

    let left = '';
    let right = '';

    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      left = trimmed.slice(0, eqIdx);
      right = trimmed.slice(eqIdx + 1);
    } else {
      const arrowMatch = trimmed.match(/^(.+?)(?:->|→|：|:)(.+)$/);
      if (!arrowMatch) continue;
      left = arrowMatch[1];
      right = arrowMatch[2];
    }

    const zh = left.trim();
    if (!zh) continue;

    let th = right;
    let note = '';
    const pipeIdx = right.indexOf('|');
    if (pipeIdx >= 0) {
      th = right.slice(0, pipeIdx);
      note = right.slice(pipeIdx + 1).trim();
    }
    th = th.trim();
    if (!th) continue;

    results.push({ zh, th, note });
  }

  return results;
}

export function formatGlossaryForPrompt(store: GlossaryStore): string {
  if (!store.enabled) return '';
  const preset = getActiveGlossaryPreset(store);
  const valid = getValidGlossaryEntries(preset);
  if (valid.length === 0) return '';

  const rows = valid.map(entry => {
    const zh = entry.zh.trim();
    const th = entry.th.trim();
    const note = entry.note.trim();
    return note ? `- ${zh} => ${th} (หมายเหตุ/สรรพนาม: ${note})` : `- ${zh} => ${th}`;
  });

  return [
    `CHARACTER & TERM GLOSSARY (Preset: ${preset.name})`,
    'MANDATORY 100% COMPLIANCE: Always spell every listed character name/term and apply its pronoun/speaking-style note EXACTLY as specified below. Never alter, transliterate differently, or ignore these entries:',
    ...rows,
  ].join('\n');
}
