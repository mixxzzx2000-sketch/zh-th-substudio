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
  /** Optional relative OPFS path segments from root when recovered outside default path. */
  opfsPath?: string[];
}

export interface SaveLibraryProgress {
  writtenBytes: number;
  totalBytes: number;
  percent: number;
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
  onProgress?: (progress: SaveLibraryProgress) => void;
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

export interface DeviceStorageEstimate {
  quotaBytes: number | null;
  usageBytes: number | null;
  persisted: boolean | null;
}

export interface DiscoveredDatabaseInfo {
  name: string;
  version: number;
}

export interface OrphanRecoveryResult {
  opfsSupported: boolean;
  opfsFilesFound: number;
  idbOrphansFound: number;
  recoveredCount: number;
  alreadyInLibraryCount: number;
  recoveredItems: LibraryItem[];
  databases: DiscoveredDatabaseInfo[];
  usageBytes: number | null;
  quotaBytes: number | null;
  warnings: string[];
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
const OPFS_WRITE_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB slices for WebKit iPadOS stability
const IDB_FALLBACK_MAX_BYTES = 150 * 1024 * 1024; // Never stuff >150 MB blobs into IndexedDB on Safari
const QUOTA_HEADROOM_BYTES = 50 * 1024 * 1024; // Reserve 50 MB safety margin
const HIGH_WRITE_QUOTA_HINT_BYTES = 200 * 1024 * 1024; // If write fails after >= 200 MB, likely Safari origin storage cap

type OpfsStageTag = 'open' | 'read-slice' | 'write' | 'flush';

interface StorageErrorMeta {
  stage?: OpfsStageTag;
  writtenBytes?: number;
  totalBytes?: number;
  usageBytes?: number | null;
  quotaBytes?: number | null;
}

type EnrichedStorageError = Error & { storageMeta?: StorageErrorMeta };

let dbPromise: Promise<IDBDatabase> | null = null;
let persistRequested = false;

function extractErrorInfo(error: unknown): {
  name: string;
  message: string;
  meta?: StorageErrorMeta;
} {
  const meta =
    error && typeof error === 'object' && 'storageMeta' in error
      ? ((error as EnrichedStorageError).storageMeta ?? undefined)
      : undefined;

  if (error instanceof DOMException) {
    return {
      name: error.name || 'DOMException',
      message: error.message.trim(),
      meta,
    };
  }
  if (error instanceof Error) {
    return {
      name: error.name || 'Error',
      message: error.message.trim(),
      meta,
    };
  }
  if (error && typeof error === 'object') {
    const name =
      'name' in error ? String((error as { name?: unknown }).name ?? '').trim() : '';
    const message =
      'message' in error
        ? String((error as { message?: unknown }).message ?? '').trim()
        : '';
    return { name: name || 'Error', message, meta };
  }
  if (typeof error === 'string') {
    return { name: 'Error', message: error.trim(), meta };
  }
  return { name: 'Error', message: '', meta };
}

function isQuotaError(error: unknown): boolean {
  const { name, message } = extractErrorInfo(error);
  return (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    /quota|disk full|no space/i.test(message)
  );
}

function createNamedError(
  name: string,
  message: string,
  meta?: StorageErrorMeta,
): EnrichedStorageError {
  const err = new Error(message) as EnrichedStorageError;
  err.name = name || 'Error';
  if (meta) {
    err.storageMeta = { ...meta };
  }
  return err;
}

async function attachEstimateToError(error: Error): Promise<EnrichedStorageError> {
  const enriched = error as EnrichedStorageError;
  const currentMeta = enriched.storageMeta ?? {};
  if (currentMeta.usageBytes !== undefined || currentMeta.quotaBytes !== undefined) {
    return enriched;
  }
  const estimate = await estimateDeviceStorage();
  enriched.storageMeta = {
    ...currentMeta,
    usageBytes: estimate.usageBytes,
    quotaBytes: estimate.quotaBytes,
  };
  return enriched;
}

function formatStorageEstimateSuffix(meta?: StorageErrorMeta): string {
  if (!meta) return '';
  const hasUsage = typeof meta.usageBytes === 'number' && Number.isFinite(meta.usageBytes);
  const hasQuota = typeof meta.quotaBytes === 'number' && Number.isFinite(meta.quotaBytes);
  if (!hasUsage && !hasQuota) return '';
  if (hasUsage && hasQuota) {
    return ` [พื้นที่ Safari: ใช้แล้ว ${formatLibrarySize(meta.usageBytes!)} / โควต้า ${formatLibrarySize(meta.quotaBytes!)}]`;
  }
  if (hasUsage) {
    return ` [พื้นที่ Safari ใช้แล้ว ${formatLibrarySize(meta.usageBytes!)}]`;
  }
  return ` [โควต้า Safari ${formatLibrarySize(meta.quotaBytes!)}]`;
}

function toFriendlyStorageError(
  error: unknown,
  fallback: string,
  fileSize?: number,
): EnrichedStorageError {
  const info = extractErrorInfo(error);

  if (isQuotaError(error)) {
    if (info.message && (/QuotaExceededError/.test(info.message) || /Failed at /.test(info.message))) {
      return createNamedError('QuotaExceededError', info.message, info.meta);
    }
    const sizeText =
      typeof fileSize === 'number' && fileSize > 0
        ? `ขนาด ${formatLibrarySize(fileSize)}`
        : 'นี้';
    return createNamedError(
      'QuotaExceededError',
      `พื้นที่เก็บข้อมูลของ Safari ไม่พอสำหรับไฟล์${sizeText} (QuotaExceededError)`,
      info.meta,
    );
  }

  if (info.message) {
    return createNamedError(info.name, info.message, info.meta);
  }

  if (info.name && info.name !== 'Error') {
    return createNamedError(info.name, `${fallback} (${info.name})`, info.meta);
  }

  return createNamedError('Error', fallback, info.meta);
}

export function formatLibrarySaveError(error: unknown, fileSize?: number): string {
  const info = extractErrorInfo(error);
  const meta = info.meta;
  const estimateSuffix =
    info.message.includes('จากโควต้า') || info.message.includes('[พื้นที่ Safari')
      ? ''
      : formatStorageEstimateSuffix(meta);

  const wroteHundredsOfMbAtWrite =
    (meta?.stage === 'write' || meta?.stage === 'flush') &&
    typeof meta?.writtenBytes === 'number' &&
    meta.writtenBytes >= HIGH_WRITE_QUOTA_HINT_BYTES;

  const capHint = wroteHundredsOfMbAtWrite
    ? ' · เป็นไปได้ว่าติดเพดานพื้นที่เก็บข้อมูลของ Safari iPadOS สำหรับเว็บไซต์นี้'
    : '';

  if (isQuotaError(error)) {
    if (info.message && /Failed at /.test(info.message)) {
      return `พื้นที่เก็บข้อมูลของ Safari ไม่พอ (${info.message})${capHint}${estimateSuffix}`;
    }
    if (info.message && /QuotaExceededError/.test(info.message)) {
      return `${info.message}${capHint}${estimateSuffix}`;
    }
    const sizeText =
      typeof fileSize === 'number' && fileSize > 0
        ? `ขนาด ${formatLibrarySize(fileSize)}`
        : 'นี้';
    return `พื้นที่เก็บข้อมูลของ Safari ไม่พอสำหรับไฟล์${sizeText} (QuotaExceededError)${capHint}${estimateSuffix}`;
  }

  if (info.name === 'InvalidStateError') {
    const detail = info.message || 'Failed to write to file';
    return `บันทึกไม่สำเร็จ: InvalidStateError — ${detail}${capHint}${estimateSuffix}`;
  }

  if (info.message.startsWith('บันทึกไม่สำเร็จ:')) {
    return `${info.message}${capHint}${estimateSuffix}`;
  }

  const label = info.name || 'Error';
  const detail = info.message || 'ไม่สามารถบันทึกไฟล์ลงพื้นที่จัดเก็บได้';
  return `บันทึกไม่สำเร็จ: ${label} — ${detail}${capHint}${estimateSuffix}`;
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

export async function estimateDeviceStorage(): Promise<DeviceStorageEstimate> {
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

  return { quotaBytes, usageBytes, persisted };
}

function ensureLibraryStores(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(ITEMS_STORE)) {
    const itemsStore = db.createObjectStore(ITEMS_STORE, { keyPath: 'id' });
    itemsStore.createIndex('updatedAt', 'updatedAt', { unique: false });
  }

  if (!db.objectStoreNames.contains(VIDEO_BLOBS_STORE)) {
    db.createObjectStore(VIDEO_BLOBS_STORE, { keyPath: 'id' });
  }
}

function attachDbLifecycleHandlers(db: IDBDatabase): IDBDatabase {
  db.onversionchange = () => {
    db.close();
    dbPromise = null;
  };
  db.onclose = () => {
    dbPromise = null;
  };
  db.onabort = () => {
    dbPromise = null;
  };
  return db;
}

function openLibraryDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(
      new Error('เบราว์เซอร์นี้ไม่รองรับ IndexedDB สำหรับคลังวิดีโอออฟไลน์'),
    );
  }

  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const openExistingWithoutVersion = () => {
      const fallbackReq = indexedDB.open(DB_NAME);

      fallbackReq.onsuccess = () => {
        const db = fallbackReq.result;
        if (
          db.objectStoreNames.contains(ITEMS_STORE) &&
          db.objectStoreNames.contains(VIDEO_BLOBS_STORE)
        ) {
          resolve(attachDbLifecycleHandlers(db));
          return;
        }

        // Never downgrade or delete stores: bump strictly above existing version only if a store is missing.
        const nextVersion = db.version + 1;
        db.close();
        const upgradeReq = indexedDB.open(DB_NAME, nextVersion);
        upgradeReq.onupgradeneeded = () => {
          ensureLibraryStores(upgradeReq.result);
        };
        upgradeReq.onsuccess = () => {
          resolve(attachDbLifecycleHandlers(upgradeReq.result));
        };
        upgradeReq.onerror = () => {
          dbPromise = null;
          reject(
            toFriendlyStorageError(
              upgradeReq.error,
              'ไม่สามารถอัปเกรดฐานข้อมูลคลังวิดีโอได้อย่างปลอดภัย',
            ),
          );
        };
        upgradeReq.onblocked = () => {
          dbPromise = null;
          reject(
            new Error('ฐานข้อมูลคลังวิดีโอกำลังถูกใช้งานจากแท็บอื่น กรุณาลองอีกครั้ง'),
          );
        };
      };

      fallbackReq.onerror = () => {
        dbPromise = null;
        reject(
          toFriendlyStorageError(
            fallbackReq.error,
            'ไม่สามารถเปิดฐานข้อมูลคลังวิดีโอเดิมได้',
          ),
        );
      };

      fallbackReq.onblocked = () => {
        dbPromise = null;
        reject(
          new Error('ฐานข้อมูลคลังวิดีโอกำลังถูกใช้งานจากแท็บอื่น กรุณาลองอีกครั้ง'),
        );
      };
    };

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      ensureLibraryStores(request.result);
    };

    request.onsuccess = () => {
      resolve(attachDbLifecycleHandlers(request.result));
    };

    request.onerror = () => {
      if (request.error?.name === 'VersionError') {
        openExistingWithoutVersion();
        return;
      }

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

/**
 * Runs an IndexedDB operation and retries once with a fresh connection if
 * Safari iPadOS closed the cached IDBDatabase handle in the background.
 */
async function withLibraryDb<T>(action: (db: IDBDatabase) => Promise<T>): Promise<T> {
  const db = await openLibraryDb();
  try {
    return await action(db);
  } catch (error) {
    const errName =
      error && typeof error === 'object' && 'name' in error
        ? String((error as { name?: unknown }).name)
        : '';
    if (errName === 'InvalidStateError') {
      dbPromise = null;
      const reopened = await openLibraryDb();
      return action(reopened);
    }
    throw error;
  }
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

async function assertStorageQuotaForFile(file: File): Promise<void> {
  if (file.size <= 0) return;

  const { quotaBytes, usageBytes } = await estimateDeviceStorage();
  if (quotaBytes === null || usageBytes === null) return;

  const availableBytes = Math.max(0, quotaBytes - usageBytes);
  const requiredBytes = file.size + QUOTA_HEADROOM_BYTES;

  if (availableBytes < requiredBytes) {
    throw createNamedError(
      'QuotaExceededError',
      `พื้นที่เก็บข้อมูลของ Safari ไม่พอสำหรับไฟล์ขนาด ${formatLibrarySize(file.size)} (เหลือพื้นที่ว่างประมาณ ${formatLibrarySize(availableBytes)} จากโควต้า ${formatLibrarySize(quotaBytes)} · ต้องเผื่ออย่างน้อย 50 MB) (QuotaExceededError)`,
    );
  }
}

type OpfsWorkerResponse =
  | {
      type: 'progress';
      writtenBytes: number;
      totalBytes: number;
      percent: number;
    }
  | {
      type: 'done';
      writtenBytes: number;
    }
  | {
      type: 'error';
      errorName: string;
      errorMessage: string;
      stage?: OpfsStageTag;
      writtenBytes?: number;
      totalBytes?: number;
    };

function writeVideoToOpfsViaWorker(
  id: string,
  file: File,
  onProgress?: (progress: SaveLibraryProgress) => void,
): Promise<void> {
  if (typeof Worker === 'undefined') {
    return Promise.reject(
      createNamedError('NotSupportedError', 'เบราว์เซอร์ไม่รองรับ Web Worker'),
    );
  }

  return new Promise<void>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(
        new URL('../workers/opfsWriter.worker.ts', import.meta.url),
        { type: 'module' },
      );
    } catch (error) {
      reject(toFriendlyStorageError(error, 'ไม่สามารถเริ่มต้น OPFS Writer Worker ได้', file.size));
      return;
    }

    let settled = false;
    const cleanup = () => {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
    };

    worker.onmessage = (event: MessageEvent<OpfsWorkerResponse>) => {
      const msg = event.data;
      if (!msg) return;

      if (msg.type === 'progress') {
        onProgress?.({
          writtenBytes: msg.writtenBytes,
          totalBytes: msg.totalBytes,
          percent: msg.percent,
        });
        return;
      }

      if (msg.type === 'done') {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
        return;
      }

      if (msg.type === 'error') {
        if (settled) return;
        settled = true;
        cleanup();
        const err = createNamedError(
          msg.errorName || 'OpfsWriteError',
          msg.errorMessage || 'เขียนไฟล์ลง OPFS ไม่สำเร็จ',
          {
            stage: msg.stage,
            writtenBytes: msg.writtenBytes,
            totalBytes: msg.totalBytes ?? file.size,
          },
        );
        reject(toFriendlyStorageError(err, 'เขียนไฟล์ลง OPFS ไม่สำเร็จ', file.size));
      }
    };

    worker.onerror = event => {
      if (settled) return;
      settled = true;
      cleanup();
      const message = event.message?.trim() || 'เกิดข้อผิดพลาดใน OPFS Writer Worker';
      reject(createNamedError('WorkerError', message));
    };

    worker.onmessageerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        createNamedError('DataCloneError', 'ส่งข้อมูลไฟล์เข้า OPFS Writer Worker ไม่สำเร็จ'),
      );
    };

    try {
      worker.postMessage({
        dirName: OPFS_DIR_NAME,
        fileName: opfsFileName(id),
        file,
        chunkSize: OPFS_WRITE_CHUNK_BYTES,
      });
    } catch (error) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(toFriendlyStorageError(error, 'ส่งไฟล์ไปยัง OPFS Writer Worker ไม่สำเร็จ', file.size));
      }
    }
  });
}

async function tryWriteVideoToOpfsMainThread(
  id: string,
  file: File,
  onProgress?: (progress: SaveLibraryProgress) => void,
): Promise<{ ok: boolean; error?: EnrichedStorageError }> {
  const dir = await getOpfsVideoDirectory(true);
  if (!dir) {
    return {
      ok: false,
      error: createNamedError('NotSupportedError', 'เบราว์เซอร์ไม่รองรับ OPFS'),
    };
  }

  const entryName = opfsFileName(id);
  let writable: OpfsWritableStream | null = null;

  try {
    const handle = (await dir.getFileHandle(entryName, {
      create: true,
    })) as MaybeWritableFileHandle;

    if (typeof handle.createWritable !== 'function') {
      await dir.removeEntry(entryName).catch(() => undefined);
      return {
        ok: false,
        error: createNamedError(
          'NotSupportedError',
          'Safari ไม่รองรับ FileSystemFileHandle.createWritable() บน main thread',
        ),
      };
    }

    writable = await handle.createWritable();

    if (file.size === 0) {
      await writable.write(new Uint8Array(0));
    } else {
      let lastReported = 0;
      onProgress?.({ writtenBytes: 0, totalBytes: file.size, percent: 0 });
      for (let offset = 0; offset < file.size; offset += OPFS_WRITE_CHUNK_BYTES) {
        const end = Math.min(file.size, offset + OPFS_WRITE_CHUNK_BYTES);
        await writable.write(file.slice(offset, end));
        if (end >= file.size || end - lastReported >= 32 * 1024 * 1024) {
          lastReported = end;
          onProgress?.({
            writtenBytes: end,
            totalBytes: file.size,
            percent: Math.min(99, Math.round((end / file.size) * 100)),
          });
        }
      }
    }

    await writable.close();
    writable = null;
    onProgress?.({ writtenBytes: file.size, totalBytes: file.size, percent: 100 });
    return { ok: true };
  } catch (error) {
    if (writable?.abort) {
      await writable.abort().catch(() => undefined);
    }
    await dir.removeEntry(entryName).catch(() => undefined);

    const friendly = await attachEstimateToError(
      toFriendlyStorageError(error, 'เขียนไฟล์ลง OPFS ไม่สำเร็จ', file.size),
    );
    if (isQuotaError(friendly)) {
      throw friendly;
    }

    return { ok: false, error: friendly };
  }
}

async function tryWriteVideoToOpfs(
  id: string,
  file: File,
  onProgress?: (progress: SaveLibraryProgress) => void,
): Promise<{ ok: boolean; error?: EnrichedStorageError }> {
  // Primary path: Dedicated Web Worker + createSyncAccessHandle() (4 MB chunks + 64 MB periodic flush).
  let workerError: EnrichedStorageError | undefined;
  try {
    await writeVideoToOpfsViaWorker(id, file, onProgress);
    return { ok: true };
  } catch (error) {
    const friendly = await attachEstimateToError(
      toFriendlyStorageError(error, 'เขียนไฟล์ลง OPFS ไม่สำเร็จ', file.size),
    );
    const meta = friendly.storageMeta;
    // Fail fast with exact offset + storage estimate on quota errors or mid-stream read/write/flush failures.
    if (
      isQuotaError(friendly) ||
      meta?.stage === 'read-slice' ||
      meta?.stage === 'write' ||
      meta?.stage === 'flush'
    ) {
      throw friendly;
    }
    workerError = friendly;
  }

  // Fallback to main-thread createWritable() only if worker/SyncAccessHandle was unsupported.
  const mainResult = await tryWriteVideoToOpfsMainThread(id, file, onProgress);
  if (mainResult.ok) return { ok: true };

  return {
    ok: false,
    error: workerError ?? mainResult.error,
  };
}

async function getOpfsFileHandleByPath(
  pathSegments: string[],
): Promise<FileSystemFileHandle | null> {
  if (pathSegments.length === 0) return null;
  try {
    if (
      typeof navigator === 'undefined' ||
      typeof navigator.storage?.getDirectory !== 'function'
    ) {
      return null;
    }

    let dir = await navigator.storage.getDirectory();
    for (let i = 0; i < pathSegments.length - 1; i++) {
      dir = await dir.getDirectoryHandle(pathSegments[i], { create: false });
    }
    return await dir.getFileHandle(pathSegments[pathSegments.length - 1], {
      create: false,
    });
  } catch {
    return null;
  }
}

async function readVideoFromOpfs(
  id: string,
  fileName: string,
  mimeType: string,
  lastModified: number,
  opfsPath?: string[],
): Promise<File | null> {
  try {
    let handle: FileSystemFileHandle | null = null;
    if (opfsPath && opfsPath.length > 0) {
      handle = await getOpfsFileHandleByPath(opfsPath);
    }
    if (!handle) {
      const dir = await getOpfsVideoDirectory(false);
      if (dir) {
        handle = await dir
          .getFileHandle(opfsFileName(id), { create: false })
          .catch(() => null);
      }
    }
    if (!handle) return null;

    const storedFile = await handle.getFile();

    return new File([storedFile], fileName, {
      type: mimeType || storedFile.type || 'video/mp4',
      lastModified,
    });
  } catch {
    return null;
  }
}

async function removeVideoFromOpfs(id: string, opfsPath?: string[]): Promise<void> {
  if (opfsPath && opfsPath.length > 0) {
    try {
      if (
        typeof navigator !== 'undefined' &&
        typeof navigator.storage?.getDirectory === 'function'
      ) {
        let dir = await navigator.storage.getDirectory();
        for (let i = 0; i < opfsPath.length - 1; i++) {
          dir = await dir.getDirectoryHandle(opfsPath[i], { create: false });
        }
        await dir.removeEntry(opfsPath[opfsPath.length - 1]);
        return;
      }
    } catch {
      // Fall through to default managed directory check.
    }
  }

  const dir = await getOpfsVideoDirectory(false);
  if (!dir) return;

  try {
    await dir.removeEntry(opfsFileName(id));
  } catch {
    // Entry may already be absent or stored in IDB fallback.
  }
}

async function writeVideoToIdb(id: string, file: File, updatedAt: number): Promise<void> {
  await withLibraryDb(async db => {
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
  });
}

async function readVideoFromIdb(
  id: string,
  fallbackFileName: string,
  fallbackMimeType: string,
  fallbackModified: number,
): Promise<File | null> {
  return withLibraryDb(async db => {
    const tx = db.transaction(VIDEO_BLOBS_STORE, 'readonly');
    const record = await runIdbRequest<VideoBlobRecord | undefined>(
      tx.objectStore(VIDEO_BLOBS_STORE).get(id),
    );

    if (!record?.blob) return null;

    return new File([record.blob], fallbackFileName || record.fileName, {
      type: fallbackMimeType || record.mimeType || record.blob.type || 'video/mp4',
      lastModified: record.updatedAt || fallbackModified,
    });
  });
}

async function removeVideoFromIdb(id: string): Promise<void> {
  await withLibraryDb(async db => {
    const tx = db.transaction(VIDEO_BLOBS_STORE, 'readwrite');
    tx.objectStore(VIDEO_BLOBS_STORE).delete(id);
    await waitTransaction(tx);
  });
}

async function getItemById(id: string): Promise<LibraryItem | undefined> {
  return withLibraryDb(async db => {
    const tx = db.transaction(ITEMS_STORE, 'readonly');
    return runIdbRequest<LibraryItem | undefined>(
      tx.objectStore(ITEMS_STORE).get(id),
    );
  });
}

async function putItem(item: LibraryItem): Promise<void> {
  await withLibraryDb(async db => {
    const tx = db.transaction(ITEMS_STORE, 'readwrite');
    tx.objectStore(ITEMS_STORE).put(item);
    await waitTransaction(tx);
  });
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
  return withLibraryDb(async db => {
    const tx = db.transaction(ITEMS_STORE, 'readonly');
    const items = await runIdbRequest<LibraryItem[]>(
      tx.objectStore(ITEMS_STORE).getAll(),
    );

    return [...items].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  });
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

  // Pre-check available Safari storage quota (file.size + 50 MB headroom) before writing.
  await assertStorageQuotaForFile(file);

  let storageBackend: StorageBackend = 'opfs';
  const opfsWrite = await tryWriteVideoToOpfs(id, file, input.onProgress);

  if (opfsWrite.ok) {
    storageBackend = 'opfs';
    if (existing?.storageBackend === 'idb') {
      await removeVideoFromIdb(id).catch(() => undefined);
    }
  } else {
    // Never fallback to IndexedDB Blob for files > 150 MB (Safari fails/crashes silently on GB blobs).
    if (file.size > IDB_FALLBACK_MAX_BYTES) {
      const cause = extractErrorInfo(opfsWrite.error);
      const causeName = cause.name || 'OpfsWriteError';
      const causeDetail = cause.message || 'ไม่สามารถเขียนไฟล์ลง OPFS ได้';
      throw await attachEstimateToError(
        createNamedError(
          causeName,
          `ไม่สามารถบันทึกไฟล์ขนาด ${formatLibrarySize(file.size)} ลง OPFS ได้ (${causeDetail}) และระบบไม่ใช้ IndexedDB กับไฟล์ใหญ่เกิน 150 MB เพื่อป้องกัน Safari ล้มเหลว`,
          cause.meta,
        ),
      );
    }

    storageBackend = 'idb';
    await writeVideoToIdb(id, file, now);
    if (existing?.storageBackend === 'opfs') {
      await removeVideoFromOpfs(id, existing.opfsPath).catch(() => undefined);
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
      item.opfsPath,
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
      item.opfsPath,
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

  await withLibraryDb(
    db =>
      new Promise<void>((resolve, reject) => {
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
      }),
  );
}

export async function deleteLibraryItem(id: string): Promise<void> {
  const existing = await getItemById(id).catch(() => undefined);

  await withLibraryDb(async db => {
    const tx = db.transaction([ITEMS_STORE, VIDEO_BLOBS_STORE], 'readwrite');
    tx.objectStore(ITEMS_STORE).delete(id);
    tx.objectStore(VIDEO_BLOBS_STORE).delete(id);

    await Promise.all([
      waitTransaction(tx),
      removeVideoFromOpfs(id, existing?.opfsPath),
    ]);
  });
}

export async function getStorageSummary(
  preloadedItems?: LibraryItem[],
): Promise<StorageSummary> {
  const [items, device] = await Promise.all([
    preloadedItems ? Promise.resolve(preloadedItems) : listLibraryItems(),
    estimateDeviceStorage(),
  ]);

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

  return {
    itemCount: items.length,
    totalBytes,
    opfsCount,
    idbCount,
    quotaBytes: device.quotaBytes,
    usageBytes: device.usageBytes,
    persisted: device.persisted,
  };
}

type IterableDirectoryHandle = FileSystemDirectoryHandle & {
  entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
  values?: () => AsyncIterableIterator<FileSystemHandle>;
};

async function detectVideoContainerMeta(
  file: File,
): Promise<{ isVideoLike: boolean; ext: string; mime: string }> {
  if (file.type && file.type.startsWith('video/')) {
    const ext = file.type.includes('webm')
      ? 'webm'
      : file.type.includes('quicktime')
        ? 'mov'
        : file.type.includes('matroska')
          ? 'mkv'
          : 'mp4';
    return { isVideoLike: true, ext, mime: file.type };
  }

  if (file.size >= 12) {
    try {
      const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
      if (head.byteLength >= 8) {
        const fourCC = String.fromCharCode(head[4], head[5], head[6], head[7]);
        if (
          fourCC === 'ftyp' ||
          fourCC === 'moov' ||
          fourCC === 'mdat' ||
          fourCC === 'wide' ||
          fourCC === 'free'
        ) {
          const brand =
            head.byteLength >= 12
              ? String.fromCharCode(head[8], head[9], head[10], head[11])
              : '';
          if (brand === 'qt  ') {
            return { isVideoLike: true, ext: 'mov', mime: 'video/quicktime' };
          }
          return { isVideoLike: true, ext: 'mp4', mime: 'video/mp4' };
        }
        // EBML (WebM / Matroska MKV)
        if (
          head[0] === 0x1a &&
          head[1] === 0x45 &&
          head[2] === 0xdf &&
          head[3] === 0xa3
        ) {
          return { isVideoLike: true, ext: 'mkv', mime: 'video/x-matroska' };
        }
      }
    } catch {
      // Ignore header read failures; fall back to filename heuristics below.
    }
  }

  const extMatch = file.name.match(/\.([a-zA-Z0-9]{2,5})$/);
  const lowerExt = extMatch?.[1].toLowerCase() ?? '';
  if (['mp4', 'm4v', 'mov', 'mkv', 'webm'].includes(lowerExt)) {
    const mime =
      lowerExt === 'mov'
        ? 'video/quicktime'
        : lowerExt === 'webm'
          ? 'video/webm'
          : lowerExt === 'mkv'
            ? 'video/x-matroska'
            : 'video/mp4';
    return { isVideoLike: true, ext: lowerExt, mime };
  }

  return { isVideoLike: false, ext: 'mp4', mime: 'video/mp4' };
}

async function listDirectoryHandles(
  dir: FileSystemDirectoryHandle,
): Promise<Array<{ name: string; handle: FileSystemHandle }>> {
  const iterable = dir as IterableDirectoryHandle;
  const results: Array<{ name: string; handle: FileSystemHandle }> = [];

  if (typeof iterable.entries === 'function') {
    for await (const [name, handle] of iterable.entries()) {
      results.push({ name, handle });
    }
    return results;
  }

  if (typeof iterable.values === 'function') {
    for await (const handle of iterable.values()) {
      results.push({ name: handle.name, handle });
    }
  }

  return results;
}

/**
 * Safely scans OPFS (root + managed folder + subdirectories) and IndexedDB videoBlobs
 * for orphaned videos missing from the library index, restoring them as playable items.
 * Strictly non-destructive: NEVER deletes or clears any file or database store.
 */
export async function recoverOrphanedLibraryVideos(): Promise<OrphanRecoveryResult> {
  const warnings: string[] = [];
  const recoveredItems: LibraryItem[] = [];
  let opfsSupported = false;
  let opfsFilesFound = 0;
  let idbOrphansFound = 0;
  let alreadyInLibraryCount = 0;

  // 1. Read-only inspection of IndexedDB databases (when supported by browser).
  const databases: DiscoveredDatabaseInfo[] = [];
  try {
    const idbFactory = indexedDB as IDBFactory & {
      databases?: () => Promise<Array<{ name?: string; version?: number }>>;
    };
    if (typeof idbFactory.databases === 'function') {
      const list = await idbFactory.databases();
      for (const info of list) {
        if (info?.name) {
          databases.push({
            name: info.name,
            version: typeof info.version === 'number' ? info.version : 0,
          });
        }
      }
    }
  } catch {
    // Some WebKit contexts do not expose indexedDB.databases().
  }

  // 2. Load existing library items safely.
  const existingItems = await listLibraryItems();
  const existingIds = new Set(existingItems.map(item => item.id));
  const existingOpfsPaths = new Set(
    existingItems.map(item =>
      item.opfsPath && item.opfsPath.length > 0
        ? item.opfsPath.join('/')
        : `${OPFS_DIR_NAME}/${opfsFileName(item.id)}`,
    ),
  );

  // 3. Scan OPFS root and subdirectories without modifying or removing any file.
  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function'
  ) {
    opfsSupported = true;
    try {
      const root = await navigator.storage.getDirectory();

      const walkDir = async (
        dir: FileSystemDirectoryHandle,
        prefix: string[],
        depth: number,
      ): Promise<void> => {
        if (depth > 4) return;
        let entries: Array<{ name: string; handle: FileSystemHandle }>;
        try {
          entries = await listDirectoryHandles(dir);
        } catch {
          return;
        }

        for (const { name, handle } of entries) {
          const pathSegments = [...prefix, name];
          if (handle.kind === 'directory') {
            await walkDir(handle as FileSystemDirectoryHandle, pathSegments, depth + 1);
            continue;
          }

          if (handle.kind !== 'file') continue;

          try {
            const file = await (handle as FileSystemFileHandle).getFile();
            if (!file || file.size <= 0) continue;

            opfsFilesFound += 1;

            const pathKey = pathSegments.join('/');
            const isManagedBin =
              pathSegments.length === 2 &&
              pathSegments[0] === OPFS_DIR_NAME &&
              name.endsWith('.bin');
            const candidateId = isManagedBin ? name.slice(0, -4) : '';

            if (
              existingOpfsPaths.has(pathKey) ||
              (candidateId && existingIds.has(candidateId))
            ) {
              alreadyInLibraryCount += 1;
              continue;
            }

            const detected = await detectVideoContainerMeta(file);
            if (!isManagedBin && !detected.isVideoLike) {
              continue;
            }

            const now = Date.now();
            const itemId =
              candidateId && !existingIds.has(candidateId)
                ? candidateId
                : generateItemId();
            const shortTag = itemId.slice(0, 8);
            const recoveredFileName = isManagedBin
              ? `วิดีโอกู้คืน_${shortTag}.${detected.ext}`
              : name;
            const recoveredTitle = isManagedBin
              ? `วิดีโอกู้คืน (${shortTag})`
              : stripExtension(name);

            const recovered: LibraryItem = {
              id: itemId,
              title: recoveredTitle,
              fileName: recoveredFileName,
              mimeType: detected.mime || file.type || 'video/mp4',
              size: file.size,
              duration: 0,
              cueCount: 0,
              translatedCount: 0,
              cues: [],
              thumbnailDataUrl: '',
              lastPosition: 0,
              createdAt: file.lastModified || now,
              updatedAt: now,
              storageBackend: 'opfs',
              opfsPath: pathSegments,
            };

            await putItem(recovered);
            existingIds.add(itemId);
            existingOpfsPaths.add(pathKey);
            recoveredItems.push(recovered);
          } catch {
            warnings.push(`ข้ามไฟล์ OPFS ที่อ่านไม่ได้: ${pathSegments.join('/')}`);
          }
        }
      };

      await walkDir(root, [], 0);
    } catch (error) {
      warnings.push(
        error instanceof Error
          ? `ไม่สามารถสแกน OPFS ได้: ${error.message}`
          : 'ไม่สามารถสแกนพื้นที่ OPFS ได้',
      );
    }
  }

  // 4. Scan IndexedDB videoBlobs keys for any orphaned video blobs missing from items store.
  try {
    const blobKeys = await withLibraryDb(async db => {
      if (!db.objectStoreNames.contains(VIDEO_BLOBS_STORE)) return [];
      const tx = db.transaction(VIDEO_BLOBS_STORE, 'readonly');
      return runIdbRequest<IDBValidKey[]>(
        tx.objectStore(VIDEO_BLOBS_STORE).getAllKeys(),
      );
    });

    for (const key of blobKeys) {
      if (typeof key !== 'string' || !key) continue;
      if (existingIds.has(key)) {
        alreadyInLibraryCount += 1;
        continue;
      }

      const record = await withLibraryDb(async db => {
        const tx = db.transaction(VIDEO_BLOBS_STORE, 'readonly');
        return runIdbRequest<VideoBlobRecord | undefined>(
          tx.objectStore(VIDEO_BLOBS_STORE).get(key),
        );
      });

      if (!record?.blob || (record.size <= 0 && record.blob.size <= 0)) continue;

      idbOrphansFound += 1;
      const now = Date.now();
      const rawName = record.fileName || `วิดีโอกู้คืน_${key.slice(0, 8)}.mp4`;
      const recovered: LibraryItem = {
        id: key,
        title: stripExtension(rawName),
        fileName: rawName,
        mimeType: record.mimeType || record.blob.type || 'video/mp4',
        size: record.size || record.blob.size,
        duration: 0,
        cueCount: 0,
        translatedCount: 0,
        cues: [],
        thumbnailDataUrl: '',
        lastPosition: 0,
        createdAt: record.updatedAt || now,
        updatedAt: now,
        storageBackend: 'idb',
      };

      await putItem(recovered);
      existingIds.add(key);
      recoveredItems.push(recovered);
    }
  } catch (error) {
    warnings.push(
      error instanceof Error
        ? `ไม่สามารถตรวจ videoBlobs ใน IndexedDB ได้: ${error.message}`
        : 'ไม่สามารถตรวจข้อมูลวิดีโอใน IndexedDB ได้',
    );
  }

  const device = await estimateDeviceStorage();

  return {
    opfsSupported,
    opfsFilesFound,
    idbOrphansFound,
    recoveredCount: recoveredItems.length,
    alreadyInLibraryCount,
    recoveredItems,
    databases,
    usageBytes: device.usageBytes,
    quotaBytes: device.quotaBytes,
    warnings,
  };
}
