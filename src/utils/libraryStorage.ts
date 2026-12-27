import type { SubtitleCue } from '../types';

export type StorageBackend = 'opfs' | 'idb';

export interface LibraryCloudLink {
  ownerId: string;
  revision: number;
  syncedUpdatedAt: number;
}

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
  /** Optional last playback position in seconds for per-video resume. */
  lastPlaybackTime?: number;
  /** Optional timestamp (ms) when the user last opened/watched this clip. */
  lastWatchedAt?: number;
  createdAt: number;
  updatedAt: number;
  storageBackend: StorageBackend;
  cloudLink?: LibraryCloudLink;
  playbackUpdatedAt?: number;
  /** Optional relative OPFS path segments from root when recovered outside default path. */
  opfsPath?: string[];
}

export interface LibraryWatchStatePatch {
  lastPlaybackTime?: number;
  lastWatchedAt?: number;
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
  cloudLink?: LibraryCloudLink;
  playbackUpdatedAt?: number;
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

export interface LibraryStorageInspection {
  opfsSupported: boolean;
  usageBytes: number | null;
  quotaBytes: number | null;
  persisted: boolean | null;
  libraryItemCount: number;
  libraryTotalBytes: number;
  opfsTotalFiles: number;
  opfsTotalBytes: number;
  opfsTrackedFiles: number;
  opfsTrackedBytes: number;
  opfsOrphanFiles: number;
  opfsOrphanBytes: number;
  opfsRecoverableFiles: number;
  opfsRecoverableBytes: number;
  opfsIncompleteFiles: number;
  opfsIncompleteBytes: number;
  idbTotalBlobs: number;
  idbTotalBytes: number;
  idbTrackedBlobs: number;
  idbTrackedBytes: number;
  idbOrphanBlobs: number;
  idbOrphanBytes: number;
  idbRecoverableBlobs: number;
  idbRecoverableBytes: number;
  idbIncompleteBlobs: number;
  idbIncompleteBytes: number;
  totalOrphanCount: number;
  totalOrphanBytes: number;
  totalRecoverableCount: number;
  totalRecoverableBytes: number;
  totalIncompleteCount: number;
  totalIncompleteBytes: number;
  unaccountedUsageBytes: number;
  databases: DiscoveredDatabaseInfo[];
  warnings: string[];
}

export interface ScanRecoverOrphansResult {
  opfsSupported: boolean;
  opfsFilesFound: number;
  idbBlobsFound: number;
  recoveredCount: number;
  recoveredBytes: number;
  recoveredOpfsCount: number;
  recoveredIdbCount: number;
  recoveredItems: LibraryItem[];
  incompleteCount: number;
  incompleteBytes: number;
  alreadyInLibraryCount: number;
  databases: DiscoveredDatabaseInfo[];
  usageBytes: number | null;
  quotaBytes: number | null;
  warnings: string[];
}

export interface PurgeOrphanStorageResult {
  opfsSupported: boolean;
  removedOpfsFiles: number;
  removedOpfsBytes: number;
  removedIdbBlobs: number;
  removedIdbBytes: number;
  totalRemovedCount: number;
  totalFreedBytes: number;
  usageBytesBefore: number | null;
  usageBytesAfter: number | null;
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
const MIN_RECOVERABLE_VIDEO_BYTES = 1024 * 1024; // 1 MB threshold for recoverable video vs incomplete/broken file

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

    // Return native disk-backed OPFS File directly when it already carries a video/* MIME type.
    if (storedFile.type && storedFile.type.startsWith('video/')) {
      return storedFile;
    }

    // For .bin OPFS files without MIME type, tag MIME via zero-copy slice instead of composite array wrapping.
    const targetMime = mimeType || 'video/mp4';
    const typedBlob = storedFile.slice(0, storedFile.size, targetMime);
    try {
      Object.defineProperties(typedBlob, {
        name: { value: fileName || storedFile.name, enumerable: true },
        lastModified: {
          value: lastModified || storedFile.lastModified || Date.now(),
          enumerable: true,
        },
      });
      return typedBlob as File;
    } catch {
      return new File([storedFile], fileName, {
        type: targetMime,
        lastModified,
      });
    }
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
    const raw = await runIdbRequest<VideoBlobRecord | Blob | undefined>(
      tx.objectStore(VIDEO_BLOBS_STORE).get(id),
    );

    if (!raw) return null;
    if (raw instanceof Blob) {
      return new File([raw], fallbackFileName || `video_${id.slice(0, 8)}.mp4`, {
        type: fallbackMimeType || raw.type || 'video/mp4',
        lastModified: fallbackModified,
      });
    }
    if (!raw.blob) return null;

    return new File([raw.blob], fallbackFileName || raw.fileName, {
      type: fallbackMimeType || raw.mimeType || raw.blob.type || 'video/mp4',
      lastModified: raw.updatedAt || fallbackModified,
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

export function sortLibraryItems(items: LibraryItem[]): LibraryItem[] {
  return [...items].sort((a, b) => {
    const timeB = b.lastWatchedAt ?? b.updatedAt ?? b.createdAt ?? 0;
    const timeA = a.lastWatchedAt ?? a.updatedAt ?? a.createdAt ?? 0;
    return timeB - timeA;
  });
}

export async function listLibraryItems(): Promise<LibraryItem[]> {
  return withLibraryDb(async db => {
    const tx = db.transaction(ITEMS_STORE, 'readonly');
    const items = await runIdbRequest<LibraryItem[]>(
      tx.objectStore(ITEMS_STORE).getAll(),
    );

    return sortLibraryItems(items);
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
    const existingSavedPos =
      typeof existing.lastPlaybackTime === 'number' &&
      Number.isFinite(existing.lastPlaybackTime)
        ? existing.lastPlaybackTime
        : existing.lastPosition;
    const nextPosition =
      typeof input.lastPosition === 'number'
        ? clampPosition(input.lastPosition, nextDuration)
        : existingSavedPos;

    const updated: LibraryItem = {
      ...existing,
      title: nextTitle,
      duration: nextDuration,
      cues: nextCues,
      cueCount: stats.cueCount,
      translatedCount: stats.translatedCount,
      thumbnailDataUrl: nextThumbnail,
      lastPosition: nextPosition,
      lastPlaybackTime: nextPosition,
      updatedAt: Math.max(now, existing.updatedAt + 1),
      playbackUpdatedAt: typeof input.lastPosition === 'number' && nextPosition !== existingSavedPos
        ? now : existing.playbackUpdatedAt,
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

  const initialPosition = clampPosition(
    input.lastPosition ?? existing?.lastPlaybackTime ?? existing?.lastPosition ?? 0,
    duration,
  );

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
    lastPosition: initialPosition,
    lastPlaybackTime: initialPosition,
    ...(existing?.lastWatchedAt !== undefined
      ? { lastWatchedAt: existing.lastWatchedAt }
      : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    storageBackend,
    playbackUpdatedAt: input.playbackUpdatedAt ?? now,
    ...(input.cloudLink ? { cloudLink: { ...input.cloudLink, syncedUpdatedAt: now } } : {}),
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

export async function updateLibraryCloudMetadata(
  id: string,
  update: (current: LibraryItem) => LibraryItem,
): Promise<LibraryItem | undefined> {
  return withLibraryDb(db => new Promise((resolve, reject) => {
    const tx = db.transaction(ITEMS_STORE, 'readwrite');
    const store = tx.objectStore(ITEMS_STORE);
    const request = store.get(id);
    let result: LibraryItem | undefined;
    request.onsuccess = () => {
      const current = request.result as LibraryItem | undefined;
      if (!current) return;
      try {
        result = update(current);
        if (result !== current) store.put(result);
      } catch (error) { reject(error); tx.abort(); }
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('ยกเลิกการซิงก์คลัง'));
  }));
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

/**
 * Lightweight metadata-only update for per-video resume position and last-watched timestamp.
 * Strictly touches only the IndexedDB items store (never reads or rewrites OPFS/video blobs).
 */
export async function updateLibraryWatchState(
  id: string,
  patch: LibraryWatchStatePatch,
): Promise<void> {
  if (!id) return;

  const hasPlaybackTime =
    typeof patch.lastPlaybackTime === 'number' &&
    Number.isFinite(patch.lastPlaybackTime);
  const hasWatchedAt =
    typeof patch.lastWatchedAt === 'number' &&
    Number.isFinite(patch.lastWatchedAt) &&
    patch.lastWatchedAt > 0;

  if (!hasPlaybackTime && !hasWatchedAt) return;

  await withLibraryDb(
    db =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(ITEMS_STORE, 'readwrite');
        const store = tx.objectStore(ITEMS_STORE);
        const getReq = store.get(id);

        getReq.onsuccess = () => {
          const existing = getReq.result as LibraryItem | undefined;
          if (!existing) return;

          const currentTime =
            typeof existing.lastPlaybackTime === 'number' &&
            Number.isFinite(existing.lastPlaybackTime)
              ? existing.lastPlaybackTime
              : existing.lastPosition;

          const nextTime = hasPlaybackTime
            ? clampPosition(patch.lastPlaybackTime!, existing.duration)
            : currentTime;

          const nextWatchedAt = hasWatchedAt
            ? patch.lastWatchedAt!
            : existing.lastWatchedAt;

          const playbackUnchanged =
            !hasPlaybackTime ||
            (existing.lastPlaybackTime !== undefined &&
              Math.abs(currentTime - nextTime) < 0.1);
          const watchedAtUnchanged =
            !hasWatchedAt || existing.lastWatchedAt === nextWatchedAt;

          if (playbackUnchanged && watchedAtUnchanged) return;

          store.put({
            ...existing,
            lastPosition: nextTime,
            lastPlaybackTime: nextTime,
            playbackUpdatedAt: playbackUnchanged ? existing.playbackUpdatedAt : Date.now(),
            ...(nextWatchedAt !== undefined
              ? { lastWatchedAt: nextWatchedAt }
              : {}),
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

export async function updateLastPosition(
  id: string,
  lastPosition: number,
): Promise<void> {
  if (!id || !Number.isFinite(lastPosition)) return;
  await updateLibraryWatchState(id, { lastPlaybackTime: lastPosition });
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

interface ScannedOpfsEntry {
  parentDir: FileSystemDirectoryHandle;
  handle: FileSystemFileHandle;
  name: string;
  pathSegments: string[];
  pathKey: string;
  size: number;
  lastModified: number;
  unreadable: boolean;
}

interface ScannedIdbBlobEntry {
  rawKey: IDBValidKey;
  id: string;
  hasBlob: boolean;
  size: number;
  fileName: string;
  mimeType: string;
  updatedAt: number;
  unreadable: boolean;
}

function isTempSwapFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith('.crswap') ||
    lower.endsWith('.tmp') ||
    lower.endsWith('.part')
  );
}

function buildProtectedLibraryIndex(items: LibraryItem[]): {
  existingIds: Set<string>;
  existingOpfsPaths: Set<string>;
} {
  const existingIds = new Set<string>();
  const existingOpfsPaths = new Set<string>();

  for (const item of items) {
    existingIds.add(item.id);
    existingOpfsPaths.add(`${OPFS_DIR_NAME}/${opfsFileName(item.id)}`);
    if (item.opfsPath && item.opfsPath.length > 0) {
      existingOpfsPaths.add(item.opfsPath.join('/'));
    }
  }

  return { existingIds, existingOpfsPaths };
}

function analyzeOpfsEntryPath(pathSegments: string[], name: string): {
  isInManagedDir: boolean;
  isManagedBin: boolean;
  candidateId: string;
} {
  const isInManagedDir =
    pathSegments.length >= 2 && pathSegments[0] === OPFS_DIR_NAME;
  const isManagedBin =
    pathSegments.length === 2 &&
    pathSegments[0] === OPFS_DIR_NAME &&
    name.endsWith('.bin');
  const candidateId = isManagedBin ? name.slice(0, -4) : '';
  return { isInManagedDir, isManagedBin, candidateId };
}

function isProtectedOpfsEntry(
  pathSegments: string[],
  pathKey: string,
  name: string,
  existingIds: Set<string>,
  existingOpfsPaths: Set<string>,
): boolean {
  if (existingOpfsPaths.has(pathKey)) return true;
  const { candidateId } = analyzeOpfsEntryPath(pathSegments, name);
  return Boolean(candidateId && existingIds.has(candidateId));
}

async function listDiscoveredDatabases(): Promise<DiscoveredDatabaseInfo[]> {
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
  return databases;
}

async function collectOpfsFileEntries(): Promise<{
  opfsSupported: boolean;
  entries: ScannedOpfsEntry[];
  warnings: string[];
}> {
  const entries: ScannedOpfsEntry[] = [];
  const warnings: string[] = [];

  if (
    typeof navigator === 'undefined' ||
    typeof navigator.storage?.getDirectory !== 'function'
  ) {
    return { opfsSupported: false, entries, warnings };
  }

  const visitedDirs = new Set<string>();
  const seenFilePaths = new Set<string>();

  try {
    const root = await navigator.storage.getDirectory();

    const walkDir = async (
      dir: FileSystemDirectoryHandle,
      prefix: string[],
      depth: number,
    ): Promise<void> => {
      if (depth > 8) return;
      const dirKey = prefix.join('/');
      if (visitedDirs.has(dirKey)) return;
      visitedDirs.add(dirKey);

      let dirEntries: Array<{ name: string; handle: FileSystemHandle }>;
      try {
        dirEntries = await listDirectoryHandles(dir);
      } catch {
        warnings.push(`ไม่สามารถอ่านโฟลเดอร์ OPFS: ${dirKey || '/'}`);
        return;
      }

      for (const { name, handle } of dirEntries) {
        const pathSegments = [...prefix, name];
        if (handle.kind === 'directory') {
          await walkDir(
            handle as FileSystemDirectoryHandle,
            pathSegments,
            depth + 1,
          );
          continue;
        }

        if (handle.kind !== 'file') continue;

        const pathKey = pathSegments.join('/');
        if (seenFilePaths.has(pathKey)) continue;
        seenFilePaths.add(pathKey);

        const fileHandle = handle as FileSystemFileHandle;
        try {
          let file: File | null = await fileHandle.getFile();
          const size =
            file && Number.isFinite(file.size) && file.size > 0 ? file.size : 0;
          const lastModified = file?.lastModified || 0;
          // Release File reference immediately so Safari GC can reclaim it before scanning the next file.
          file = null;
          entries.push({
            parentDir: dir,
            handle: fileHandle,
            name,
            pathSegments,
            pathKey,
            size,
            lastModified,
            unreadable: false,
          });
        } catch {
          entries.push({
            parentDir: dir,
            handle: fileHandle,
            name,
            pathSegments,
            pathKey,
            size: 0,
            lastModified: 0,
            unreadable: true,
          });
          warnings.push(`พบไฟล์ OPFS ที่อ่านข้อมูลไม่ได้: ${pathKey}`);
        }
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
    };

    await walkDir(root, [], 0);

    // Defensive check in case a WebKit quirk omitted the managed subdirectory from root iteration.
    if (!visitedDirs.has(OPFS_DIR_NAME)) {
      const managedDir = await root
        .getDirectoryHandle(OPFS_DIR_NAME, { create: false })
        .catch(() => null);
      if (managedDir) {
        await walkDir(managedDir, [OPFS_DIR_NAME], 1);
      }
    }
  } catch (error) {
    warnings.push(
      error instanceof Error
        ? `ไม่สามารถสแกน OPFS ได้: ${error.message}`
        : 'ไม่สามารถสแกนพื้นที่ OPFS ได้',
    );
  }

  return { opfsSupported: true, entries, warnings };
}

function extractIdbRecordMeta(raw: unknown): {
  hasBlob: boolean;
  size: number;
  fileName: string;
  mimeType: string;
  updatedAt: number;
} {
  if (!raw) {
    return { hasBlob: false, size: 0, fileName: '', mimeType: '', updatedAt: 0 };
  }

  if (raw instanceof Blob) {
    const size = Number.isFinite(raw.size) && raw.size > 0 ? raw.size : 0;
    return {
      hasBlob: true,
      size,
      fileName: '',
      mimeType: raw.type || '',
      updatedAt: 0,
    };
  }

  if (typeof raw === 'object') {
    const rec = raw as Partial<VideoBlobRecord>;
    const blob = rec.blob instanceof Blob ? rec.blob : null;
    const declaredSize =
      typeof rec.size === 'number' && Number.isFinite(rec.size) && rec.size > 0
        ? rec.size
        : 0;
    const blobSize =
      blob && Number.isFinite(blob.size) && blob.size > 0 ? blob.size : 0;

    return {
      hasBlob: Boolean(blob),
      size: declaredSize || blobSize,
      fileName: typeof rec.fileName === 'string' ? rec.fileName : '',
      mimeType:
        typeof rec.mimeType === 'string' && rec.mimeType
          ? rec.mimeType
          : blob?.type || '',
      updatedAt:
        typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)
          ? rec.updatedAt
          : 0,
    };
  }

  return { hasBlob: false, size: 0, fileName: '', mimeType: '', updatedAt: 0 };
}

async function collectIdbVideoBlobEntries(): Promise<{
  entries: ScannedIdbBlobEntry[];
  warnings: string[];
}> {
  const entries: ScannedIdbBlobEntry[] = [];
  const warnings: string[] = [];

  try {
    const blobKeys = await withLibraryDb(async db => {
      if (!db.objectStoreNames.contains(VIDEO_BLOBS_STORE)) return [];
      const tx = db.transaction(VIDEO_BLOBS_STORE, 'readonly');
      return runIdbRequest<IDBValidKey[]>(
        tx.objectStore(VIDEO_BLOBS_STORE).getAllKeys(),
      );
    });

    // Inspect one record at a time with a macrotask yield so multi-GB Blobs never freeze Safari or spike memory.
    for (let i = 0; i < blobKeys.length; i++) {
      if (i > 0) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
      const rawKey = blobKeys[i];
      const id = typeof rawKey === 'string' ? rawKey : '';
      try {
        const meta = await withLibraryDb(async db => {
          const tx = db.transaction(VIDEO_BLOBS_STORE, 'readonly');
          let raw: unknown = await runIdbRequest<unknown>(
            tx.objectStore(VIDEO_BLOBS_STORE).get(rawKey),
          );
          const extracted = extractIdbRecordMeta(raw);
          raw = null;
          return extracted;
        });

        entries.push({
          rawKey,
          id,
          hasBlob: meta.hasBlob,
          size: meta.size,
          fileName: meta.fileName,
          mimeType: meta.mimeType,
          updatedAt: meta.updatedAt,
          unreadable: false,
        });
      } catch {
        entries.push({
          rawKey,
          id,
          hasBlob: false,
          size: 0,
          fileName: '',
          mimeType: '',
          updatedAt: 0,
          unreadable: true,
        });
        warnings.push(
          `พบรายการ videoBlobs ใน IndexedDB ที่อ่านไม่ได้ (${String(rawKey)})`,
        );
      }
    }
  } catch (error) {
    warnings.push(
      error instanceof Error
        ? `ไม่สามารถตรวจ videoBlobs ใน IndexedDB ได้: ${error.message}`
        : 'ไม่สามารถตรวจข้อมูลวิดีโอใน IndexedDB ได้',
    );
  }

  return { entries, warnings };
}

async function isOpfsOrphanRecoverableVideo(
  entry: ScannedOpfsEntry,
): Promise<{ recoverable: boolean; ext: string; mime: string }> {
  if (
    entry.unreadable ||
    entry.size <= MIN_RECOVERABLE_VIDEO_BYTES ||
    isTempSwapFileName(entry.name)
  ) {
    return { recoverable: false, ext: 'mp4', mime: 'video/mp4' };
  }

  const { isInManagedDir } = analyzeOpfsEntryPath(
    entry.pathSegments,
    entry.name,
  );

  let tempFile: File | null = null;
  try {
    tempFile = await entry.handle.getFile();
    const detected = await detectVideoContainerMeta(tempFile);
    const mime = detected.mime || tempFile.type || 'video/mp4';

    if (isInManagedDir || entry.name.endsWith('.bin') || detected.isVideoLike) {
      return {
        recoverable: true,
        ext: detected.ext,
        mime,
      };
    }

    return { recoverable: false, ext: detected.ext, mime: detected.mime };
  } catch {
    return { recoverable: false, ext: 'mp4', mime: 'video/mp4' };
  } finally {
    tempFile = null;
  }
}

/**
 * Read-only inspection of StorageManager usage/quota, recursive OPFS files,
 * and IndexedDB videoBlobs store, separating tracked library videos from orphans.
 * Strictly read-only: NEVER creates, modifies, or deletes any data.
 */
export async function inspectLibraryStorage(
  preloadedItems?: LibraryItem[],
): Promise<LibraryStorageInspection> {
  const existingItems = preloadedItems ?? (await listLibraryItems());
  const { existingIds, existingOpfsPaths } =
    buildProtectedLibraryIndex(existingItems);

  let libraryTotalBytes = 0;
  for (const item of existingItems) {
    if (Number.isFinite(item.size) && item.size > 0) {
      libraryTotalBytes += item.size;
    }
  }

  const [device, opfsScan, idbScan, databases] = await Promise.all([
    estimateDeviceStorage(),
    collectOpfsFileEntries(),
    collectIdbVideoBlobEntries(),
    listDiscoveredDatabases(),
  ]);

  const warnings = [...opfsScan.warnings, ...idbScan.warnings];

  let opfsTotalFiles = 0;
  let opfsTotalBytes = 0;
  let opfsTrackedFiles = 0;
  let opfsTrackedBytes = 0;
  let opfsOrphanFiles = 0;
  let opfsOrphanBytes = 0;
  let opfsRecoverableFiles = 0;
  let opfsRecoverableBytes = 0;
  let opfsIncompleteFiles = 0;
  let opfsIncompleteBytes = 0;

  for (const entry of opfsScan.entries) {
    opfsTotalFiles += 1;
    opfsTotalBytes += entry.size;

    if (
      isProtectedOpfsEntry(
        entry.pathSegments,
        entry.pathKey,
        entry.name,
        existingIds,
        existingOpfsPaths,
      )
    ) {
      opfsTrackedFiles += 1;
      opfsTrackedBytes += entry.size;
      continue;
    }

    opfsOrphanFiles += 1;
    opfsOrphanBytes += entry.size;

    const check = await isOpfsOrphanRecoverableVideo(entry);
    if (check.recoverable) {
      opfsRecoverableFiles += 1;
      opfsRecoverableBytes += entry.size;
    } else {
      opfsIncompleteFiles += 1;
      opfsIncompleteBytes += entry.size;
    }
  }

  let idbTotalBlobs = 0;
  let idbTotalBytes = 0;
  let idbTrackedBlobs = 0;
  let idbTrackedBytes = 0;
  let idbOrphanBlobs = 0;
  let idbOrphanBytes = 0;
  let idbRecoverableBlobs = 0;
  let idbRecoverableBytes = 0;
  let idbIncompleteBlobs = 0;
  let idbIncompleteBytes = 0;

  for (const entry of idbScan.entries) {
    idbTotalBlobs += 1;
    idbTotalBytes += entry.size;

    if (entry.id && existingIds.has(entry.id)) {
      idbTrackedBlobs += 1;
      idbTrackedBytes += entry.size;
      continue;
    }

    idbOrphanBlobs += 1;
    idbOrphanBytes += entry.size;

    if (
      !entry.unreadable &&
      entry.id &&
      entry.hasBlob &&
      entry.size > MIN_RECOVERABLE_VIDEO_BYTES
    ) {
      idbRecoverableBlobs += 1;
      idbRecoverableBytes += entry.size;
    } else {
      idbIncompleteBlobs += 1;
      idbIncompleteBytes += entry.size;
    }
  }

  const totalOrphanCount = opfsOrphanFiles + idbOrphanBlobs;
  const totalOrphanBytes = opfsOrphanBytes + idbOrphanBytes;
  const totalRecoverableCount = opfsRecoverableFiles + idbRecoverableBlobs;
  const totalRecoverableBytes = opfsRecoverableBytes + idbRecoverableBytes;
  const totalIncompleteCount = opfsIncompleteFiles + idbIncompleteBlobs;
  const totalIncompleteBytes = opfsIncompleteBytes + idbIncompleteBytes;
  const accountedBytes = opfsTotalBytes + idbTotalBytes;
  const unaccountedUsageBytes =
    device.usageBytes !== null
      ? Math.max(0, device.usageBytes - accountedBytes)
      : 0;

  return {
    opfsSupported: opfsScan.opfsSupported,
    usageBytes: device.usageBytes,
    quotaBytes: device.quotaBytes,
    persisted: device.persisted,
    libraryItemCount: existingItems.length,
    libraryTotalBytes,
    opfsTotalFiles,
    opfsTotalBytes,
    opfsTrackedFiles,
    opfsTrackedBytes,
    opfsOrphanFiles,
    opfsOrphanBytes,
    opfsRecoverableFiles,
    opfsRecoverableBytes,
    opfsIncompleteFiles,
    opfsIncompleteBytes,
    idbTotalBlobs,
    idbTotalBytes,
    idbTrackedBlobs,
    idbTrackedBytes,
    idbOrphanBlobs,
    idbOrphanBytes,
    idbRecoverableBlobs,
    idbRecoverableBytes,
    idbIncompleteBlobs,
    idbIncompleteBytes,
    totalOrphanCount,
    totalOrphanBytes,
    totalRecoverableCount,
    totalRecoverableBytes,
    totalIncompleteCount,
    totalIncompleteBytes,
    unaccountedUsageBytes,
    databases,
    warnings,
  };
}

/**
 * Safely scans OPFS (root + managed folder + subdirectories) and IndexedDB videoBlobs
 * for orphaned videos (> 1 MB) missing from the library index, restoring them as playable items
 * while counting remaining broken/incomplete (< 1 MB) files.
 * Strictly non-destructive: NEVER deletes or clears any file or database store.
 */
export async function scanAndRecoverOrphanVideos(): Promise<ScanRecoverOrphansResult> {
  const existingItems = await listLibraryItems();
  const { existingIds, existingOpfsPaths } =
    buildProtectedLibraryIndex(existingItems);

  const [opfsScan, idbScan, databases] = await Promise.all([
    collectOpfsFileEntries(),
    collectIdbVideoBlobEntries(),
    listDiscoveredDatabases(),
  ]);

  const warnings = [...opfsScan.warnings, ...idbScan.warnings];
  const recoveredItems: LibraryItem[] = [];
  let recoveredBytes = 0;
  let recoveredOpfsCount = 0;
  let recoveredIdbCount = 0;
  let incompleteCount = 0;
  let incompleteBytes = 0;
  let alreadyInLibraryCount = 0;

  // 1. Recover orphaned OPFS videos (> 1 MB) without modifying or deleting any file.
  for (const entry of opfsScan.entries) {
    if (
      isProtectedOpfsEntry(
        entry.pathSegments,
        entry.pathKey,
        entry.name,
        existingIds,
        existingOpfsPaths,
      )
    ) {
      alreadyInLibraryCount += 1;
      continue;
    }

    const check = await isOpfsOrphanRecoverableVideo(entry);
    if (!check.recoverable) {
      incompleteCount += 1;
      incompleteBytes += entry.size;
      continue;
    }

    const { isManagedBin, candidateId } = analyzeOpfsEntryPath(
      entry.pathSegments,
      entry.name,
    );
    const now = Date.now();
    const itemId =
      candidateId && !existingIds.has(candidateId)
        ? candidateId
        : generateItemId();
    const shortTag = itemId.slice(0, 8);
    const sizeLabel = formatLibrarySize(entry.size);
    const recoveredFileName = isManagedBin
      ? `Recovered_Video_${shortTag}.${check.ext}`
      : entry.name;
    const recoveredTitle = isManagedBin
      ? `Recovered Video (${sizeLabel})`
      : `Recovered: ${stripExtension(entry.name)} (${sizeLabel})`;

    const recovered: LibraryItem = {
      id: itemId,
      title: recoveredTitle,
      fileName: recoveredFileName,
      mimeType: check.mime,
      size: entry.size,
      duration: 0,
      cueCount: 0,
      translatedCount: 0,
      cues: [],
      thumbnailDataUrl: '',
      lastPosition: 0,
      createdAt: entry.lastModified || now,
      updatedAt: now,
      storageBackend: 'opfs',
      opfsPath: entry.pathSegments,
    };

    try {
      await putItem(recovered);
      existingIds.add(itemId);
      existingOpfsPaths.add(entry.pathKey);
      recoveredItems.push(recovered);
      recoveredOpfsCount += 1;
      recoveredBytes += entry.size;
    } catch (error) {
      warnings.push(
        error instanceof Error
          ? `ไม่สามารถสร้างรายการกู้คืน OPFS (${entry.pathKey}): ${error.message}`
          : `ไม่สามารถสร้างรายการกู้คืน OPFS (${entry.pathKey})`,
      );
    }
  }

  // 2. Recover orphaned IndexedDB videoBlobs (> 1 MB) missing from items store.
  for (const entry of idbScan.entries) {
    if (entry.id && existingIds.has(entry.id)) {
      alreadyInLibraryCount += 1;
      continue;
    }

    if (
      entry.unreadable ||
      !entry.id ||
      !entry.hasBlob ||
      entry.size <= MIN_RECOVERABLE_VIDEO_BYTES
    ) {
      incompleteCount += 1;
      incompleteBytes += entry.size;
      continue;
    }

    const now = Date.now();
    const sizeLabel = formatLibrarySize(entry.size);
    const hasOrigName = Boolean(
      entry.fileName && !entry.fileName.toLowerCase().endsWith('.bin'),
    );
    const rawName = entry.fileName || `Recovered_Video_${entry.id.slice(0, 8)}.mp4`;
    const recoveredTitle = hasOrigName
      ? `Recovered: ${stripExtension(entry.fileName)} (${sizeLabel})`
      : `Recovered Video (${sizeLabel})`;

    const recovered: LibraryItem = {
      id: entry.id,
      title: recoveredTitle,
      fileName: rawName,
      mimeType: entry.mimeType || 'video/mp4',
      size: entry.size,
      duration: 0,
      cueCount: 0,
      translatedCount: 0,
      cues: [],
      thumbnailDataUrl: '',
      lastPosition: 0,
      createdAt: entry.updatedAt || now,
      updatedAt: now,
      storageBackend: 'idb',
    };

    try {
      await putItem(recovered);
      existingIds.add(entry.id);
      recoveredItems.push(recovered);
      recoveredIdbCount += 1;
      recoveredBytes += entry.size;
    } catch (error) {
      warnings.push(
        error instanceof Error
          ? `ไม่สามารถสร้างรายการกู้คืน IDB (${entry.id}): ${error.message}`
          : `ไม่สามารถสร้างรายการกู้คืน IDB (${entry.id})`,
      );
    }
  }

  const device = await estimateDeviceStorage();

  return {
    opfsSupported: opfsScan.opfsSupported,
    opfsFilesFound: opfsScan.entries.length,
    idbBlobsFound: idbScan.entries.length,
    recoveredCount: recoveredItems.length,
    recoveredBytes,
    recoveredOpfsCount,
    recoveredIdbCount,
    recoveredItems,
    incompleteCount,
    incompleteBytes,
    alreadyInLibraryCount,
    databases,
    usageBytes: device.usageBytes,
    quotaBytes: device.quotaBytes,
    warnings,
  };
}

/**
 * Deletes ONLY orphaned OPFS files and IndexedDB videoBlobs not referenced by any
 * active library item (including incomplete/broken files).
 * NEVER touches active library items. Must ONLY be invoked after explicit user confirmation.
 */
export async function purgeOrphanStorage(): Promise<PurgeOrphanStorageResult> {
  const before = await estimateDeviceStorage();

  // Fail closed: if loading library items fails, abort immediately without deleting anything.
  const existingItems = await listLibraryItems();
  const { existingIds, existingOpfsPaths } =
    buildProtectedLibraryIndex(existingItems);

  const [opfsScan, idbScan] = await Promise.all([
    collectOpfsFileEntries(),
    collectIdbVideoBlobEntries(),
  ]);

  const warnings = [...opfsScan.warnings, ...idbScan.warnings];
  let removedOpfsFiles = 0;
  let removedOpfsBytes = 0;
  let removedIdbBlobs = 0;
  let removedIdbBytes = 0;

  // 1. Delete ONLY unreferenced OPFS entries.
  for (const entry of opfsScan.entries) {
    if (
      isProtectedOpfsEntry(
        entry.pathSegments,
        entry.pathKey,
        entry.name,
        existingIds,
        existingOpfsPaths,
      )
    ) {
      continue;
    }

    try {
      await entry.parentDir.removeEntry(entry.name);
      removedOpfsFiles += 1;
      removedOpfsBytes += entry.size;
    } catch (error) {
      warnings.push(
        error instanceof Error
          ? `ลบไฟล์ตกค้าง OPFS ไม่สำเร็จ (${entry.pathKey}): ${error.message}`
          : `ลบไฟล์ตกค้าง OPFS ไม่สำเร็จ (${entry.pathKey})`,
      );
    }
  }

  // 2. Delete ONLY unreferenced IndexedDB videoBlobs entries.
  for (const entry of idbScan.entries) {
    if (entry.id && existingIds.has(entry.id)) {
      continue;
    }

    try {
      await withLibraryDb(async db => {
        if (!db.objectStoreNames.contains(VIDEO_BLOBS_STORE)) return;
        const tx = db.transaction(VIDEO_BLOBS_STORE, 'readwrite');
        tx.objectStore(VIDEO_BLOBS_STORE).delete(entry.rawKey);
        await waitTransaction(tx);
      });
      removedIdbBlobs += 1;
      removedIdbBytes += entry.size;
    } catch (error) {
      warnings.push(
        error instanceof Error
          ? `ลบ Blob ตกค้างใน IDB ไม่สำเร็จ (${String(entry.rawKey)}): ${error.message}`
          : `ลบ Blob ตกค้างใน IDB ไม่สำเร็จ (${String(entry.rawKey)})`,
      );
    }
  }

  const after = await estimateDeviceStorage();

  return {
    opfsSupported: opfsScan.opfsSupported,
    removedOpfsFiles,
    removedOpfsBytes,
    removedIdbBlobs,
    removedIdbBytes,
    totalRemovedCount: removedOpfsFiles + removedIdbBlobs,
    totalFreedBytes: removedOpfsBytes + removedIdbBytes,
    usageBytesBefore: before.usageBytes,
    usageBytesAfter: after.usageBytes,
    warnings,
  };
}

/**
 * Backward-compatible alias for scanAndRecoverOrphanVideos().
 */
export async function recoverOrphanedLibraryVideos(): Promise<OrphanRecoveryResult> {
  const result = await scanAndRecoverOrphanVideos();
  return {
    opfsSupported: result.opfsSupported,
    opfsFilesFound: result.opfsFilesFound,
    idbOrphansFound: result.recoveredIdbCount,
    recoveredCount: result.recoveredCount,
    alreadyInLibraryCount: result.alreadyInLibraryCount,
    recoveredItems: result.recoveredItems,
    databases: result.databases,
    usageBytes: result.usageBytes,
    quotaBytes: result.quotaBytes,
    warnings: result.warnings,
  };
}
