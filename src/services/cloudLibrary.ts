import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  listLibraryItems, updateLibraryCloudMetadata, sortLibraryItems,
  type LibraryItem,
} from '../utils/libraryStorage';

let cloudApi: typeof import('./cloudProjects') | undefined;
const TABLE = 'substudio_library';
const HEAD = 'id,owner_id,revision,playback_position,playback_updated_at,archived,updated_at';
const FULL = 'id,owner_id,revision,playback_position,playback_updated_at,archived,updated_at,metadata';
type Metadata = Pick<LibraryItem, 'title' | 'fileName' | 'mimeType' | 'size' | 'duration' | 'cues' | 'thumbnailDataUrl' | 'createdAt' | 'updatedAt'>;
interface CloudHead {
  id: string; owner_id: string; revision: number; playback_position: number;
  playback_updated_at: string; archived: boolean; updated_at: string;
}
interface CloudRow extends CloudHead { metadata: Metadata }
export type LibraryViewItem = LibraryItem & { cloudOnly?: boolean; cloudSynced?: boolean; cloudConflict?: boolean };

function metadata(item: LibraryItem): Metadata {
  return {
    title: item.title, fileName: item.fileName, mimeType: item.mimeType, size: item.size,
    duration: item.duration, cues: cloudApi!.parseCloudProjectData({
      version: 1, media: { name: item.fileName, size: item.size }, duration: item.duration,
      range: { start: 0, end: item.duration }, transcriptRange: null, cues: item.cues,
      displayMode: 'both', exportMode: 'both', relativeTime: false,
    }).cues,
    thumbnailDataUrl: /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(item.thumbnailDataUrl) &&
      item.thumbnailDataUrl.length <= 350000 ? item.thumbnailDataUrl : '',
    createdAt: item.createdAt, updatedAt: item.updatedAt,
  };
}

function asItem(row: CloudRow): LibraryViewItem {
  const m = row.metadata;
  if (!m || typeof m.title !== 'string' || typeof m.fileName !== 'string' ||
      !Number.isSafeInteger(m.size) || m.size <= 0 || !Number.isFinite(m.duration) || m.duration < 0 ||
      !Number.isFinite(m.createdAt) || !Number.isFinite(m.updatedAt)) throw new Error('ข้อมูลคลังบนคลาวด์ไม่ถูกต้อง');
  const clean = metadata({ ...m, thumbnailDataUrl: typeof m.thumbnailDataUrl === 'string' ? m.thumbnailDataUrl : '',
    mimeType: typeof m.mimeType === 'string' ? m.mimeType : 'video/mp4' } as LibraryItem);
  const pos = Math.max(0, Math.min(Number(row.playback_position) || 0, m.duration || Infinity));
  const playbackUpdatedAt = Date.parse(row.playback_updated_at) || 0;
  return {
    ...clean, id: row.id, storageBackend: 'idb', cloudOnly: true, cloudSynced: true,
    cloudLink: { ownerId: row.owner_id, revision: row.revision, syncedUpdatedAt: m.updatedAt },
    cueCount: clean.cues.filter(c => !c.filteredOut).length,
    translatedCount: clean.cues.filter(c => !c.filteredOut && c.th.trim()).length,
    lastPosition: pos, lastPlaybackTime: pos, lastWatchedAt: playbackUpdatedAt,
    playbackUpdatedAt,
  };
}

async function readHeads(db: SupabaseClient, owner: string, signal: AbortSignal): Promise<CloudHead[]> {
  const all: CloudHead[] = [];
  for (let offset = 0; ; offset += 200) {
    const { data, error } = await db.from(TABLE).select(HEAD).eq('owner_id', owner)
      .order('id').range(offset, offset + 199).abortSignal(signal);
    if (error) throw error;
    all.push(...(data as CloudHead[]));
    if (data.length < 200) return all;
  }
}

async function sync(
  db: SupabaseClient, owner: string, cache: Map<string, CloudRow>, signal: AbortSignal,
): Promise<{ rows: Map<string, CloudRow>; conflicts: Set<string>; local: LibraryItem[] }> {
  const heads = await readHeads(db, owner, signal);
  const rows = new Map<string, CloudRow>();
  const missing: string[] = [];
  for (const head of heads) {
    const previous = cache.get(head.id);
    if (previous && previous.revision === head.revision) rows.set(head.id, { ...previous, ...head });
    else missing.push(head.id);
  }
  for (let i = 0; i < missing.length; i += 20) {
    const { data, error } = await db.from(TABLE).select(FULL).eq('owner_id', owner)
      .in('id', missing.slice(i, i + 20)).abortSignal(signal);
    if (error) throw error;
    for (const row of data as CloudRow[]) rows.set(row.id, row);
  }
  const conflicts = new Set<string>();
  for (let item of await listLibraryItems()) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (item.cloudLink && item.cloudLink.ownerId !== owner) continue;
    if (!item.cloudLink) {
      // Bind to the first signed-in owner before sending any metadata.
      const bound = await updateLibraryCloudMetadata(item.id, current => current.cloudLink ? current : {
        ...current, cloudLink: { ownerId: owner, revision: 0, syncedUpdatedAt: 0 },
      });
      if (!bound || bound.cloudLink?.ownerId !== owner) continue;
      item = bound;
    }
    const link = item.cloudLink!;
    let row = rows.get(item.id);
    if (!row) {
      if (link.revision > 0) { conflicts.add(item.id); continue; }
      let payload: Metadata;
      try { payload = metadata(item); } catch { conflicts.add(item.id); continue; }
      const { data, error } = await db.from(TABLE).insert({
        owner_id: owner, id: item.id, metadata: payload,
        playback_position: item.lastPlaybackTime ?? item.lastPosition,
        playback_updated_at: new Date(item.playbackUpdatedAt ?? item.lastWatchedAt ?? item.updatedAt).toISOString(),
        updated_at: new Date().toISOString(),
      }).select(FULL).abortSignal(signal).single();
      if (error) {
        if (error.code === '23505') { conflicts.add(item.id); continue; }
        throw error;
      }
      row = data as CloudRow;
      rows.set(item.id, row);
      await updateLibraryCloudMetadata(item.id, current => current.cloudLink?.ownerId === owner ? {
        ...current, cloudLink: { ownerId: owner, revision: row!.revision, syncedUpdatedAt: item.updatedAt },
      } : current);
      continue;
    }
    if (row.archived) { if (item.updatedAt !== link.syncedUpdatedAt) conflicts.add(item.id); continue; }
    let remote: LibraryViewItem;
    try { remote = asItem(row); } catch { conflicts.add(item.id); continue; }
    if (remote.fileName !== item.fileName || remote.size !== item.size) {
      conflicts.add(item.id); continue;
    }
    const dirty = item.updatedAt !== link.syncedUpdatedAt;
    if (dirty && row.revision !== link.revision) {
      // Preserve both versions rather than silently overwriting subtitles.
      conflicts.add(item.id); continue;
    }
    if (dirty) {
      let payload: Metadata;
      try { payload = metadata(item); } catch { conflicts.add(item.id); continue; }
      const { data, error } = await db.from(TABLE).update({
        metadata: payload, revision: row.revision + 1, updated_at: new Date().toISOString(),
      }).eq('owner_id', owner).eq('id', item.id).eq('revision', row.revision).eq('archived', false)
        .select(FULL).abortSignal(signal).maybeSingle();
      if (error) throw error;
      if (!data) { conflicts.add(item.id); continue; }
      row = data as CloudRow;
      rows.set(item.id, row);
    }
    const time = item.playbackUpdatedAt ?? item.lastWatchedAt ?? item.updatedAt;
    if (time > Date.parse(row.playback_updated_at)) {
      const { data, error } = await db.from(TABLE).update({
        playback_position: item.lastPlaybackTime ?? item.lastPosition,
        playback_updated_at: new Date(time).toISOString(),
      }).eq('owner_id', owner).eq('id', item.id).eq('playback_updated_at', row.playback_updated_at)
        .eq('archived', false).select(HEAD).abortSignal(signal).maybeSingle();
      if (error) throw error;
      if (data) { row = { ...row, ...data }; rows.set(item.id, row); }
    }
    const fresh = asItem(row);
    await updateLibraryCloudMetadata(item.id, current => {
      if (current.cloudLink?.ownerId !== owner) return current;
      // A save that happened while the network was busy stays dirty for the next cycle.
      const sameLocal = current.updatedAt === item.updatedAt;
      const samePlayback = (current.playbackUpdatedAt ?? current.lastWatchedAt ?? current.updatedAt) < fresh.playbackUpdatedAt!;
      const applyRemote = !dirty && sameLocal && row!.revision !== link.revision;
      if (!dirty && !sameLocal && row!.revision !== link.revision) return current;
      const nextLink = { ownerId: owner, revision: row!.revision,
        syncedUpdatedAt: dirty ? item.updatedAt : applyRemote ? fresh.updatedAt : link.syncedUpdatedAt };
      if (!applyRemote && !samePlayback && current.cloudLink.revision === nextLink.revision &&
          current.cloudLink.syncedUpdatedAt === nextLink.syncedUpdatedAt) return current;
      return {
        ...current,
        ...(applyRemote ? {
          ...metadata(fresh), cueCount: fresh.cueCount, translatedCount: fresh.translatedCount,
        } : {}),
        ...(samePlayback ? { lastPosition: fresh.lastPosition, lastPlaybackTime: fresh.lastPlaybackTime,
          playbackUpdatedAt: fresh.playbackUpdatedAt, lastWatchedAt: Math.max(current.lastWatchedAt ?? 0, fresh.playbackUpdatedAt ?? 0) } : {}),
        cloudLink: nextLink,
      };
    });
  }
  return { rows, conflicts, local: await listLibraryItems() };
}

export function useCloudLibrary(localItems: LibraryItem[], setLocalItems: (items: LibraryItem[]) => void) {
  const [owner, setOwner] = useState<string | null>(null);
  const [rows, setRows] = useState<Map<string, CloudRow>>(new Map());
  const [conflicts, setConflicts] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [enabledOwner, setEnabledOwner] = useState<string | null>(null);
  const enabled = !!owner && enabledOwner === owner;
  const [db, setDb] = useState<SupabaseClient | null>(null);
  const runRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!String(import.meta.env.VITE_SUPABASE_URL ?? '').startsWith('https://')) return;
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    void import('./cloudProjects').then(api => {
      if (cancelled) return;
      cloudApi = api;
      const client = api.getCloudClient();
      if (!client) return;
      setDb(client);
      const { data: { subscription } } = client.auth.onAuthStateChange((_event, session) => {
        if (!cancelled) setOwner(session?.user.id ?? null);
      });
      unsubscribe = () => subscription.unsubscribe();
    }).catch(() => { if (!cancelled) setError('ไม่สามารถโหลดระบบคลาวด์'); });
    return () => { cancelled = true; unsubscribe?.(); };
  }, []);
  useEffect(() => {
    setRows(new Map()); setConflicts(new Set()); setError(''); setBusy(false);
    if (!db || !owner) { setEnabledOwner(null); return; }
    // Existing library files are private; do not silently send another account's data.
    let active = false;
    try { active = localStorage.getItem('substudio-library-sync:' + owner) === '1'; } catch {}
    setEnabledOwner(active ? owner : null);
  }, [db, owner]);
  useEffect(() => {
    if (!db || !owner || !enabled) { runRef.current = () => {}; return; }
    let stopped = false, running = false, queued = false;
    let cache = new Map<string, CloudRow>();
    const controller = new AbortController();
    async function run() {
      if (stopped || !navigator.onLine) return;
      if (running) { queued = true; return; }
      running = true; setBusy(true);
      try {
        const result = await sync(db!, owner!, cache, controller.signal);
        if (stopped) return;
        cache = result.rows; setRows(result.rows); setConflicts(result.conflicts); setLocalItems(result.local); setError('');
      } catch (e) {
        if (!stopped) setError(typeof (e as { message?: unknown })?.message === 'string' ?
          (e as { message: string }).message : 'ซิงก์คลังไม่สำเร็จ');
      } finally {
        running = false;
        if (!stopped) { setBusy(false); if (queued) { queued = false; void run(); } }
      }
    }
    const visible = () => { if (document.visibilityState === 'visible') void run(); };
    runRef.current = () => { void run(); };
    const timer = window.setInterval(visible, 20000);
    window.addEventListener('online', visible);
    window.addEventListener('focus', visible);
    document.addEventListener('visibilitychange', visible);
    void run();
    return () => {
      stopped = true; controller.abort(); window.clearInterval(timer);
      window.removeEventListener('online', visible); window.removeEventListener('focus', visible);
      document.removeEventListener('visibilitychange', visible); runRef.current = () => {};
    };
  }, [db, owner, enabled, setLocalItems]);
  const refresh = useCallback(() => runRef.current(), []);
  function enable() {
    if (!owner) return;
    try { localStorage.setItem('substudio-library-sync:' + owner, '1'); setEnabledOwner(owner); }
    catch { setError('ไม่สามารถบันทึกการอนุญาตซิงก์บนอุปกรณ์นี้'); }
  }
  const items = useMemo(() => {
    const items: LibraryViewItem[] = localItems
    .filter(item => !(owner && enabled && item.cloudLink?.ownerId === owner && rows.get(item.id)?.archived && !conflicts.has(item.id)))
    .map(item => ({ ...item, cloudSynced: !!owner && enabled && item.cloudLink?.ownerId === owner && !!rows.get(item.id),
      cloudConflict: conflicts.has(item.id) }));
  if (owner && enabled) {
    const localIds = new Set(localItems.map(item => item.id));
    for (const row of rows.values()) if (row.owner_id === owner && !row.archived && !localIds.has(row.id)) {
      try { items.push(asItem(row)); } catch { /* malformed cloud row must not break local library */ }
    }
  }
    return sortLibraryItems(items) as LibraryViewItem[];
  }, [localItems, owner, enabled, rows, conflicts]);
  async function archive(item: LibraryViewItem) {
    if (!db || !owner || !enabled || !item.cloudSynced && item.cloudLink?.ownerId !== owner) return;
    if (busy) throw new Error('กำลังซิงก์คลัง กรุณารอสักครู่แล้วลองใหม่');
    const row = rows.get(item.id);
    if (!row) {
      if ((item.cloudLink?.revision ?? 0) > 0) throw new Error('กรุณาเชื่อมต่อคลาวด์ก่อนนำรายการออก');
      return;
    }
    const { data, error: failure } = await db.from(TABLE).update({
      archived: true, revision: row.revision + 1, updated_at: new Date().toISOString(),
    }).eq('owner_id', owner).eq('id', item.id).eq('revision', row.revision).select(HEAD).maybeSingle();
    if (failure) throw failure;
    if (!data) throw new Error('ข้อมูลบนคลาวด์เปลี่ยนแล้ว กรุณาซิงก์ใหม่ก่อนนำรายการออก');
    setRows(previous => new Map(previous).set(item.id, { ...row, ...data }));
  }
  async function resolveConflict(item: LibraryViewItem, keepLocal: boolean) {
    if (!db || !owner || !enabled || busy || item.cloudLink?.ownerId !== owner) {
      throw new Error('กรุณารอให้ซิงก์เสร็จก่อน');
    }
    const { data, error: failure } = await db.from(TABLE).select(FULL)
      .eq('owner_id', owner).eq('id', item.id).maybeSingle();
    if (failure) throw failure;
    if (!data) throw new Error('ไม่พบข้อมูลบนคลาวด์ กรุณาเก็บไฟล์ในเครื่องไว้');
    const row = data as CloudRow;
    const remote = asItem(row);
    if (item.fileName !== remote.fileName || item.size !== remote.size)
      throw new Error('ไฟล์ทั้งสองเวอร์ชันไม่ตรงกัน ไม่สามารถบันทึกทับได้');
    if (keepLocal) {
      const { data: changed, error: updateError } = await db.from(TABLE).update({
        metadata: metadata(item), revision: row.revision + 1, archived: false,
        updated_at: new Date().toISOString(),
      }).eq('owner_id', owner).eq('id', item.id).eq('revision', row.revision).select(HEAD).maybeSingle();
      if (updateError) throw updateError;
      if (!changed) throw new Error('ข้อมูลเปลี่ยนแล้ว กรุณาลองใหม่');
      await updateLibraryCloudMetadata(item.id, current => current.cloudLink?.ownerId === owner ? {
        ...current, cloudLink: { ownerId: owner, revision: changed.revision, syncedUpdatedAt: item.updatedAt },
      } : current);
    } else {
      await updateLibraryCloudMetadata(item.id, current => {
        if (current.cloudLink?.ownerId !== owner || current.updatedAt !== item.updatedAt)
          throw new Error('ข้อมูลในเครื่องเปลี่ยนแล้ว กรุณาลองใหม่');
        return {
          ...current, ...metadata(remote), cueCount: remote.cueCount, translatedCount: remote.translatedCount,
          cloudLink: { ownerId: owner, revision: row.revision, syncedUpdatedAt: remote.updatedAt },
        };
      });
    }
    refresh();
  }
  return { items, owner, enabled, configured: !!db,
    busy, error, conflicts, enable, refresh, archive, resolveConflict };
}
