import type { SubtitleCue } from '../types';

export type StorageBackend = 'opfs' | 'idb';

export interface LibraryItem {
  id: string;
  title: string;
  fileName: string;
  mimeType: string;
  size: number;
  duration: number;
  cueCount: number;
  translatedCount: number;
  cues: SubtitleCue[];
  thumbnailDataUrl: string;
  lastPosition: number;
  createdAt: number;
  updatedAt: number;
  storageBackend: StorageBackend;
}

export interface SaveLibraryItemInput {
  id?: string;
  title?: string;
  file?: File;
  duration?: number;
  cues?: SubtitleCue[];
  thumbnailDataUrl?: string;
  lastPosition?: number;
  replaceVideo?: boolean;
}

export interface StorageSummary {
  itemCount: number;
  totalBytes: number;
  opfsCount: number;
  idbCount: number;
  quotaBytes: number | null;
  usageBytes: number | null;
  persisted: boolean | null;
}

interface VideoBlobRecord {
  id: string;
  blob: Blob;
  fileName: string;
  mimeType: string;
  size: number;
  updatedAt: number;
}

const DB_NAME = 'zh-th-substudio-library';
const DB_VERSION = 1;
const ITEMS_STORE = 'items';
const VIDEO_BLOBS_STORE = 'videoBlobs';
const OPFS_DIR_NAME = 'zh-th-substudio-videos';
const OPFS_WRITE_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB slices to keep iPadOS RAM low

let dbPromise: Promise<IDBDatabase> | null = null;
let persistRequested = false;

function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error ? String((error as { name?: unknown }).name) : '';
  const message =
    'message' in error ? String((error as { message?: unknown }).message) : '';
  return (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    /quota/i.test(message)
  );
}

function toFriendlyStorageError(error: unknown, fallback: string): Error {
  if (isQuotaError(error)) {
    return new Error(
      'พื้นที่จัดเก็บในอุปกรณ์หรือ Safari ไม่เพียงพอสำหรับบันทึกวิดีโอนี้ กรุณาลบเรื่องเก่าในคลังแล้วลองใหม่',
    );
  }

  if (error instanceof Error && error.message.trim()) {
    return error;
  }

  return new Error(fallback);
}

function generateItemId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `lib_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function stripExtension(name: string): string {
  const cleaned = name.replace(/\.[^.]+$/, '').trim();
  return cleaned || name.trim() || 'วิดีโอไม่มีชื่อ';
}

function sanitizeCues(cues: SubtitleCue[]): SubtitleCue[] {
  return cues.map(cue => ({
    id: cue.id,
    start: Number.isFinite(cue.start) ? Math.max(0, cue.start) : 0,
    end: Number.isFinite(cue.end) ? Math.max(0, cue.end) : 0,
    zh: typeof cue.zh === 'string' ? cue.zh : '',
    th: typeof cue.th === 'string' ? cue.th : '',
    ...(cue.batchIndex !== undefined ? { batchIndex: cue.batchIndex } : {}),
    ...(cue.filteredOut !== undefined ? { filteredOut: cue.filteredOut } : {}),
    ...(cue.filterReason !== undefined ? { filterReason: cue.filterReason } : {}),
    ...(cue.noSpeechProb !== undefined ? { noSpeechProb: cue.noSpeechProb } : {}),
    ...(cue.avgLogprob !== undefined ? { avgLogprob: cue.avgLogprob } : {}),
  }));
}

function countCueStats(cues: SubtitleCue[]): {
  cueCount: number;
  translatedCount: number;
} {
  let cueCount = 0;
  let translatedCount = 0;

  for (const cue of cues) {
    if (cue.filteredOut) continue;
    cueCount += 1;
    if (cue.th.trim()) translatedCount += 1;
  }

  return { cueCount, translatedCount };
}

function clampPosition(position: number, duration: number): number {
  if (!Number.isFinite(position) || position <= 0) return 0;
  if (Number.isFinite(duration) && duration > 0) {
    return Math.min(position, duration);
  }
  return position;
}

export async function requestPersistentStorage(): Promise<boolean> {
  if (persistRequested) return false;
  persistRequested = true;

  try {
    if (typeof navigator === 'undefined') return false;
    const persist = navigator.storage?.persist;
    if (typeof persist !== 'function') return false;
    return await persist.call(navigator.storage);
  } catch {
    return false;
  }
}

function openLibraryDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(
      new Error('เบราว์เซอร์นี้ไม่รองรับ IndexedDB สำหรับคลังวิดีโอออฟไลน์'),
    );
  }

  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains(ITEMS_STORE)) {
        const itemsStore = db.createObjectStore(ITEMS_STORE, { keyPath: 'id' });
        itemsStore.createIndex('updatedAt', 'updatedAt', { unique: false });
      }

      if (!db.objectStoreNames.contains(VIDEO_BLOBS_STORE)) {
        db.createObjectStore(VIDEO_BLOBS_STORE, { keyPath: 'id' });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };

    request.onerror = () => {
      dbPromise = null;
      reject(
        toFriendlyStorageError(
          request.error,
          'ไม่สามารถเปิดฐานข้อมูลคลังวิดีโอได้',
        ),
      );
    };

    request.onblocked = () => {
      dbPromise = null;
      reject(
        new Error('ฐานข้อมูลคลังวิดีโอกำลังถูกใช้งานจากแท็บอื่น กรุณาลองอีกครั้ง'),
      );
    };
  });

  return dbPromise;
}

function runIdbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(
        toFriendlyStorageError(
          request.error,
          'เกิดข้อผิดพลาดในการเข้าถึงพื้นที่จัดเก็บ IndexedDB',
        ),
      );
  });
}

function waitTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(
        toFriendlyStorageError(
          tx.error,
          'บันทึกข้อมูลลงคลังวิดีโอไม่สำเร็จ',
        ),
      );
    tx.onabort = () =>
      reject(
        toFriendlyStorageError(
          tx.error,
          'การบันทึกข้อมูลลงคลังวิดีโอถูกยกเลิก',
        ),
      );
  });
}

interface OpfsWritableStream {
  write: (data: Blob | ArrayBuffer | Uint8Array) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
}

type MaybeWritableFileHandle = Omit<FileSystemFileHandle, 'createWritable'> & {
  createWritable?: () => Promise<OpfsWritableStream>;
};

async function getOpfsVideoDirectory(
  create: boolean,
): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (
      typeof navigator === 'undefined' ||
      typeof navigator.storage?.getDirectory !== 'function'
    ) {
      return null;
    }

    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_DIR_NAME, { create });
  } catch {
    return null;
  }
}

function opfsFileName(id: string): string {
  return `${id}.bin`;
}

async function tryWriteVideoToOpfs(id: string, file: File): Promise<boolean> {
  const dir = await getOpfsVideoDirectory(true);
  if (!dir) return false;

  const entryName = opfsFileName(id);
  let writable: OpfsWritableStream | null = null;

  try {
    const handle = (await dir.getFileHandle(entryName, {
      create: true,
    })) as MaybeWritableFileHandle;

    if (typeof handle.createWritable !== 'function') {
      // WebKit on iPadOS main thread may not expose createWritable(); clean up and fall back to IDB.
      await dir.removeEntry(entryName).catch(() => undefined);
      return false;
    }

    writable = await handle.createWritable();

    if (file.size === 0) {
      await writable.write(new Uint8Array(0));
    } else {
      for (let offset = 0; offset < file.size; offset += OPFS_WRITE_CHUNK_BYTES) {
        const end = Math.min(file.size, offset + OPFS_WRITE_CHUNK_BYTES);
        await writable.write(file.slice(offset, end));
      }
    }

    await writable.close();
    writable = null;
    return true;
  } catch (error) {
    if (writable?.abort) {
      await writable.abort().catch(() => undefined);
    }
    await dir.removeEntry(entryName).catch(() => undefined);

    if (isQuotaError(error)) {
      throw toFriendlyStorageError(error, 'พื้นที่จัดเก็บในอุปกรณ์เต็ม');
    }

    // Any other OPFS error (e.g., NotSupportedError / SecurityError in WebKit) falls back cleanly to IDB.
    return false;
  }
}

async function readVideoFromOpfs(
  id: string,
  fileName: string,
  mimeType: string,
  lastModified: number,
): Promise<File | null> {
  const dir = await getOpfsVideoDirectory(false);
  if (!dir) return null;

  try {
    const handle = await dir.getFileHandle(opfsFileName(id), { create: false });
    const storedFile = await handle.getFile();

    return new File([storedFile], fileName, {
      type: mimeType || storedFile.type || 'video/mp4',
      lastModified,
    });
  } catch {
    return null;
  }
}

async function removeVideoFromOpfs(id: string): Promise<void> {
  const dir = await getOpfsVideoDirectory(false);
  if (!dir) return;

  try {
    await dir.removeEntry(opfsFileName(id));
  } catch {
    // Entry may already be absent or stored in IDB fallback.
  }
}

async function writeVideoToIdb(id: string, file: File, updatedAt: number): Promise<void> {
  const db = await openLibraryDb();
  const tx = db.transaction(VIDEO_BLOBS_STORE, 'readwrite');
  const store = tx.objectStore(VIDEO_BLOBS_STORE);

  const record: VideoBlobRecord = {
    id,
    blob: file,
    fileName: file.name,
    mimeType: file.type || 'video/mp4',
    size: file.size,
    updatedAt,
  };

  store.put(record);
  await waitTransaction(tx);
}

async function readVideoFromIdb(
  id: string,
  fallbackFileName: string,
  fallbackMimeType: string,
  fallbackModified: number,
): Promise<File | null> {
  const db = await openLibraryDb();
  const tx = db.transaction(VIDEO_BLOBS_STORE, 'readonly');
  const record = await runIdbRequest<VideoBlobRecord | undefined>(
    tx.objectStore(VIDEO_BLOBS_STORE).get(id),
  );

  if (!record?.blob) return null;

  return new File([record.blob], fallbackFileName || record.fileName, {
    type: fallbackMimeType || record.mimeType || record.blob.type || 'video/mp4',
    lastModified: record.updatedAt || fallbackModified,
  });
}

async function removeVideoFromIdb(id: string): Promise<void> {
  const db = await openLibraryDb();
  const tx = db.transaction(VIDEO_BLOBS_STORE, 'readwrite');
  tx.objectStore(VIDEO_BLOBS_STORE).delete(id);
  await waitTransaction(tx);
}

async function getItemById(id: string): Promise<LibraryItem | undefined> {
  const db = await openLibraryDb();
  const tx = db.transaction(ITEMS_STORE, 'readonly');
  return runIdbRequest<LibraryItem | undefined>(
    tx.objectStore(ITEMS_STORE).get(id),
  );
}

async function putItem(item: LibraryItem): Promise<void> {
  const db = await openLibraryDb();
  const tx = db.transaction(ITEMS_STORE, 'readwrite');
  tx.objectStore(ITEMS_STORE).put(item);
  await waitTransaction(tx);
}

export function captureVideoThumbnail(
  video: HTMLVideoElement | null,
  existingThumbnail = '',
): string {
  if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    return existingThumbnail;
  }

  const maxWidth = 480;
  const scale = Math.min(1, maxWidth / video.videoWidth);
  const width = Math.max(1, Math.round(video.videoWidth * scale));
  const height = Math.max(1, Math.round(video.videoHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;

  try {
    const context = canvas.getContext('2d');
    if (!context) return existingThumbnail;

    context.drawImage(video, 0, 0, width, height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
    return dataUrl && dataUrl.startsWith('data:image/') ? dataUrl : existingThumbnail;
  } catch {
    return existingThumbnail;
  } finally {
    // Release WebKit canvas backing buffer immediately on iPadOS.
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function formatLibrarySize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export async function listLibraryItems(): Promise<LibraryItem[]> {
  const db = await openLibraryDb();
  const tx = db.transaction(ITEMS_STORE, 'readonly');
  const items = await runIdbRequest<LibraryItem[]>(
    tx.objectStore(ITEMS_STORE).getAll(),
  );

  return [...items].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function saveLibraryItem(
  input: SaveLibraryItemInput,
): Promise<LibraryItem> {
  void requestPersistentStorage();

  const now = Date.now();
  const existing = input.id ? await getItemById(input.id) : undefined;

  if (existing && !input.replaceVideo) {
    const nextCues =
      input.cues !== undefined ? sanitizeCues(input.cues) : existing.cues;
    const stats = countCueStats(nextCues);
    const nextDuration =
      typeof input.duration === 'number' &&
      Number.isFinite(input.duration) &&
      input.duration > 0
        ? input.duration
        : existing.duration;
    const nextTitle =
      input.title !== undefined && input.title.trim()
        ? input.title.trim()
        : existing.title;
    const nextThumbnail =
      input.thumbnailDataUrl && input.thumbnailDataUrl.startsWith('data:image/')
        ? input.thumbnailDataUrl
        : existing.thumbnailDataUrl;
    const nextPosition =
      typeof input.lastPosition === 'number'
        ? clampPosition(input.lastPosition, nextDuration)
        : existing.lastPosition;

    const updated: LibraryItem = {
      ...existing,
      title: nextTitle,
      duration: nextDuration,
      cues: nextCues,
      cueCount: stats.cueCount,
      translatedCount: stats.translatedCount,
      thumbnailDataUrl: nextThumbnail,
      lastPosition: nextPosition,
      updatedAt: now,
    };

    await putItem(updated);
    return updated;
  }

  const file = input.file;
  if (!file) {
    throw new Error('ไม่พบไฟล์วิดีโอสำหรับบันทึกลงคลัง');
  }

  const id = existing?.id ?? input.id ?? generateItemId();
  const sanitizedCues = sanitizeCues(input.cues ?? existing?.cues ?? []);
  const stats = countCueStats(sanitizedCues);
  const duration =
    typeof input.duration === 'number' &&
    Number.isFinite(input.duration) &&
    input.duration > 0
      ? input.duration
      : existing?.duration ?? 0;

  let storageBackend: StorageBackend = 'opfs';
  const storedInOpfs = await tryWriteVideoToOpfs(id, file);

  if (storedInOpfs) {
    storageBackend = 'opfs';
    if (existing?.storageBackend === 'idb') {
      await removeVideoFromIdb(id).catch(() => undefined);
    }
  } else {
    storageBackend = 'idb';
    await writeVideoToIdb(id, file, now);
    if (existing?.storageBackend === 'opfs') {
      await removeVideoFromOpfs(id).catch(() => undefined);
    }
  }

  const item: LibraryItem = {
    id,
    title: input.title?.trim() || existing?.title || stripExtension(file.name),
    fileName: file.name,
    mimeType: file.type || 'video/mp4',
    size: file.size,
    duration,
    cueCount: stats.cueCount,
    translatedCount: stats.translatedCount,
    cues: sanitizedCues,
    thumbnailDataUrl:
      input.thumbnailDataUrl || existing?.thumbnailDataUrl || '',
    lastPosition: clampPosition(
      input.lastPosition ?? existing?.lastPosition ?? 0,
      duration,
    ),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    storageBackend,
  };

  try {
    await putItem(item);
  } catch (error) {
    if (!existing) {
      await removeVideoFromOpfs(id).catch(() => undefined);
      await removeVideoFromIdb(id).catch(() => undefined);
    }
    throw toFriendlyStorageError(error, 'ไม่สามารถบันทึกข้อมูลเรื่องนี้ลงคลังได้');
  }

  return item;
}

export async function loadLibraryVideoFile(id: string): Promise<File> {
  const item = await getItemById(id);
  if (!item) {
    throw new Error('ไม่พบรายการวิดีโอนี้ในคลังแล้ว');
  }

  if (item.storageBackend === 'opfs') {
    const opfsFile = await readVideoFromOpfs(
      id,
      item.fileName,
      item.mimeType,
      item.updatedAt,
    );
    if (opfsFile) return opfsFile;

    // Fallback check in case the blob exists in IndexedDB.
    const fallbackFile = await readVideoFromIdb(
      id,
      item.fileName,
      item.mimeType,
      item.updatedAt,
    );
    if (fallbackFile) return fallbackFile;
  } else {
    const idbFile = await readVideoFromIdb(
      id,
      item.fileName,
      item.mimeType,
      item.updatedAt,
    );
    if (idbFile) return idbFile;

    const fallbackOpfs = await readVideoFromOpfs(
      id,
      item.fileName,
      item.mimeType,
      item.updatedAt,
    );
    if (fallbackOpfs) return fallbackOpfs;
  }

  throw new Error(
    'ไม่พบไฟล์วิดีโอในพื้นที่จัดเก็บออฟไลน์ อาจถูกล้างโดยระบบ Safari กรุณาเลือกไฟล์และบันทึกใหม่อีกครั้ง',
  );
}

export async function updateLastPosition(
  id: string,
  lastPosition: number,
): Promise<void> {
  if (!id || !Number.isFinite(lastPosition)) return;

  const db = await openLibraryDb();

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(ITEMS_STORE, 'readwrite');
    const store = tx.objectStore(ITEMS_STORE);
    const getReq = store.get(id);

    getReq.onsuccess = () => {
      const existing = getReq.result as LibraryItem | undefined;
      if (!existing) return;

      const clamped = clampPosition(lastPosition, existing.duration);
      if (Math.abs(existing.lastPosition - clamped) < 0.2) return;

      store.put({
        ...existing,
        lastPosition: clamped,
      });
    };

    getReq.onerror = () =>
      reject(
        toFriendlyStorageError(
          getReq.error,
          'ไม่สามารถอ่านข้อมูลเรื่องนี้เพื่อบันทึกตำแหน่งเวลาได้',
        ),
      );

    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(
        toFriendlyStorageError(
          tx.error,
          'บันทึกตำแหน่งการเล่นไม่สำเร็จ',
        ),
      );
    tx.onabort = () =>
      reject(
        toFriendlyStorageError(
          tx.error,
          'การบันทึกตำแหน่งการเล่นถูกยกเลิก',
        ),
      );
  });
}

export async function deleteLibraryItem(id: string): Promise<void> {
  const db = await openLibraryDb();
  const tx = db.transaction([ITEMS_STORE, VIDEO_BLOBS_STORE], 'readwrite');
  tx.objectStore(ITEMS_STORE).delete(id);
  tx.objectStore(VIDEO_BLOBS_STORE).delete(id);

  await Promise.all([
    waitTransaction(tx),
    removeVideoFromOpfs(id),
  ]);
}

export async function getStorageSummary(): Promise<StorageSummary> {
  const items = await listLibraryItems();

  let totalBytes = 0;
  let opfsCount = 0;
  let idbCount = 0;

  for (const item of items) {
    if (Number.isFinite(item.size) && item.size > 0) {
      totalBytes += item.size;
    }
    if (item.storageBackend === 'opfs') {
      opfsCount += 1;
    } else {
      idbCount += 1;
    }
  }

  let quotaBytes: number | null = null;
  let usageBytes: number | null = null;
  let persisted: boolean | null = null;

  try {
    if (typeof navigator !== 'undefined' && navigator.storage) {
      if (typeof navigator.storage.estimate === 'function') {
        const estimate = await navigator.storage.estimate();
        if (typeof estimate.quota === 'number' && Number.isFinite(estimate.quota)) {
          quotaBytes = estimate.quota;
        }
        if (typeof estimate.usage === 'number' && Number.isFinite(estimate.usage)) {
          usageBytes = estimate.usage;
        }
      }
      if (typeof navigator.storage.persisted === 'function') {
        persisted = await navigator.storage.persisted();
      }
    }
  } catch {
    // StorageManager estimate/persisted may be unavailable in private browsing or older WebKit.
  }

  return {
    itemCount: items.length,
    totalBytes,
    opfsCount,
    idbCount,
    quotaBytes,
    usageBytes,
    persisted,
  };
}
