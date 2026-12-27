import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { SubtitleCue, SubtitleDisplayMode, TrimRange } from '../types';

export interface CloudMediaIdentity {
  name: string;
  size: number;
}

export interface CloudProjectData {
  version: 1;
  media: CloudMediaIdentity | null;
  duration: number;
  range: TrimRange;
  transcriptRange: TrimRange | null;
  cues: SubtitleCue[];
  displayMode: SubtitleDisplayMode;
  exportMode: Exclude<SubtitleDisplayMode, 'off'>;
  relativeTime: boolean;
}

export interface CloudProjectSummary {
  id: string;
  owner_id: string;
  title: string;
  revision: number;
  updated_at: string;
}

export interface CloudProjectRef extends CloudProjectSummary {
  media: CloudMediaIdentity | null;
}

export interface CloudProject extends CloudProjectSummary {
  project_data: CloudProjectData;
}

const TABLE = 'substudio_projects';
const SUMMARY = 'id,owner_id,title,revision,updated_at';
export const CLOUD_PAGE_SIZE = 30;

const url = String(import.meta.env.VITE_SUPABASE_URL ?? '').trim();
const publishableKey = String(import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? '').trim();
let client: SupabaseClient | null = null;

export function getCloudClient(): SupabaseClient | null {
  if (!url.startsWith('https://') || !publishableKey.startsWith('sb_publishable_')) return null;
  client ??= createClient(url, publishableKey, {
    auth: {
      storageKey: 'zh-th-substudio-auth-v1',
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    },
  });
  return client;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function seconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function parseRange(value: unknown): TrimRange {
  if (!record(value) || !seconds(value.start) || !seconds(value.end) || value.end < value.start) {
    throw new Error('ช่วงเวลาของโปรเจกต์ไม่ถูกต้อง');
  }
  return { start: value.start, end: value.end };
}

function parseCue(value: unknown): SubtitleCue {
  if (!record(value) || !seconds(value.id) || !Number.isSafeInteger(value.id) ||
    !seconds(value.start) || !seconds(value.end) || value.end < value.start ||
    typeof value.zh !== 'string' || typeof value.th !== 'string') {
    throw new Error('พบข้อมูลคำบรรยายที่ไม่ถูกต้อง');
  }
  const cue: SubtitleCue = { id: value.id, start: value.start, end: value.end, zh: value.zh, th: value.th };
  if (seconds(value.batchIndex) && Number.isSafeInteger(value.batchIndex)) cue.batchIndex = value.batchIndex;
  if (typeof value.filteredOut === 'boolean') cue.filteredOut = value.filteredOut;
  if (typeof value.filterReason === 'string') cue.filterReason = value.filterReason;
  if (typeof value.noSpeechProb === 'number' && Number.isFinite(value.noSpeechProb)) cue.noSpeechProb = value.noSpeechProb;
  if (typeof value.avgLogprob === 'number' && Number.isFinite(value.avgLogprob)) cue.avgLogprob = value.avgLogprob;
  return cue;
}

// Whitelist fields in both directions: settings, keys, blobs, and local-path data never enter the payload.
export function parseCloudProjectData(value: unknown): CloudProjectData {
  if (!record(value) || value.version !== 1 || !seconds(value.duration) || !Array.isArray(value.cues)) {
    throw new Error('รูปแบบโปรเจกต์บนคลาวด์ไม่รองรับ');
  }
  let media: CloudMediaIdentity | null = null;
  if (value.media !== null) {
    if (!record(value.media) || typeof value.media.name !== 'string' || !value.media.name ||
      !seconds(value.media.size) || !Number.isSafeInteger(value.media.size)) {
      throw new Error('ข้อมูลวิดีโอของโปรเจกต์ไม่ถูกต้อง');
    }
    media = { name: value.media.name, size: value.media.size };
  }
  const cues = value.cues.map(parseCue);
  if (new Set(cues.map(cue => cue.id)).size !== cues.length) throw new Error('พบ ID คำบรรยายซ้ำ');
  cues.sort((a, b) => a.start - b.start || a.id - b.id);
  const displayMode = value.displayMode;
  const exportMode = value.exportMode;
  if (displayMode !== 'th' && displayMode !== 'both' && displayMode !== 'zh' && displayMode !== 'off') {
    throw new Error('รูปแบบการแสดงคำบรรยายไม่ถูกต้อง');
  }
  if (exportMode !== 'th' && exportMode !== 'both' && exportMode !== 'zh') {
    throw new Error('รูปแบบการส่งออกไม่ถูกต้อง');
  }
  if (typeof value.relativeTime !== 'boolean') throw new Error('การตั้งค่าเวลาคำบรรยายไม่ถูกต้อง');
  return {
    version: 1, media, duration: value.duration, range: parseRange(value.range),
    transcriptRange: value.transcriptRange === null ? null : parseRange(value.transcriptRange),
    cues, displayMode, exportMode, relativeTime: value.relativeTime,
  };
}

function parseSummary(value: unknown): CloudProjectSummary {
  if (!record(value) || typeof value.id !== 'string' || typeof value.owner_id !== 'string' ||
    typeof value.title !== 'string' || !seconds(value.revision) || !Number.isSafeInteger(value.revision) ||
    value.revision < 1 || typeof value.updated_at !== 'string' || !Number.isFinite(Date.parse(value.updated_at))) {
    throw new Error('ข้อมูลโปรเจกต์บนคลาวด์ไม่ถูกต้อง');
  }
  return { id: value.id, owner_id: value.owner_id, title: value.title, revision: value.revision, updated_at: value.updated_at };
}

export async function listCloudProjects(db: SupabaseClient, ownerId: string, page: number, signal: AbortSignal) {
  const offset = page * CLOUD_PAGE_SIZE;
  const { data, error } = await db.from(TABLE).select(SUMMARY).eq('owner_id', ownerId)
    .order('updated_at', { ascending: false }).order('id', { ascending: true })
    .range(offset, offset + CLOUD_PAGE_SIZE).abortSignal(signal);
  if (error) throw new Error(error.message);
  const rows = (data ?? []).map(parseSummary);
  return { rows: rows.slice(0, CLOUD_PAGE_SIZE), hasNext: rows.length > CLOUD_PAGE_SIZE };
}

export async function openCloudProject(db: SupabaseClient, ownerId: string, id: string): Promise<CloudProject> {
  const { data, error } = await db.from(TABLE).select(`${SUMMARY},project_data`)
    .eq('id', id).eq('owner_id', ownerId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error('ไม่พบโปรเจกต์หรือไม่มีสิทธิ์เข้าถึง');
  const row = parseSummary(data);
  return { ...row, project_data: parseCloudProjectData(data.project_data) };
}

export async function saveCloudProject(
  db: SupabaseClient, ownerId: string, title: string, snapshot: CloudProjectData,
  active: CloudProjectSummary | null,
): Promise<CloudProjectRef> {
  const name = title.trim();
  if (!name || name.length > 200) throw new Error('ชื่อโปรเจกต์ต้องมี 1–200 ตัวอักษร');
  const projectData = parseCloudProjectData(snapshot);
  if (active && active.owner_id !== ownerId) throw new Error('โปรเจกต์นี้อยู่ในบัญชีอื่น');
  if (active) {
    const { data, error } = await db.from(TABLE).update({
      title: name, project_data: projectData, revision: active.revision + 1, updated_at: new Date().toISOString(),
    }).eq('id', active.id).eq('owner_id', ownerId).eq('revision', active.revision).select(SUMMARY).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) throw new Error('โปรเจกต์ถูกอัปเดตบนอุปกรณ์อื่นแล้ว กรุณาบันทึกเป็นสำเนา หรือเปิดเวอร์ชันล่าสุด');
    return { ...parseSummary(data), media: projectData.media };
  }
  const { data, error } = await db.from(TABLE).insert({ owner_id: ownerId, title: name, project_data: projectData })
    .select(SUMMARY).single();
  if (error) throw new Error(error.message);
  return { ...parseSummary(data), media: projectData.media };
}
