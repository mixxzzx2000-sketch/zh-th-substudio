import type { BatchState, SubtitleCue, TrimRange } from '../types';

const DRAFT_DB_NAME = 'zh_th_substudio_drafts_v1';
const DRAFT_DB_VERSION = 1;
const DRAFT_STORE = 'drafts';

export interface DraftCheckpoint {
  key: string;
  fileName: string;
  fileSize: number;
  duration: number;
  range: TrimRange;
  transcriptRange: TrimRange | null;
  cues: SubtitleCue[];
  batchStates: Record<number, BatchState>;
  glossaryPresetId: string | null;
  glossaryPresetName: string;
  libraryId: string | null;
  translatedCount: number;
  activeCount: number;
  updatedAt: number;
}

export function buildDraftKey(fileName: string, fileSize: number): string {
  return `${fileName}::${fileSize}`;
}

function openDraftDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available'));
      return;
    }

    const request = indexedDB.open(DRAFT_DB_NAME, DRAFT_DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(DRAFT_STORE)) {
        const store = db.createObjectStore(DRAFT_STORE, { keyPath: 'key' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open draft DB'));
  });
}

function withStore<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDraftDb().then(
    db =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(DRAFT_STORE, mode);
        const store = tx.objectStore(DRAFT_STORE);
        const request = action(store);

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('Draft DB request failed'));
        tx.oncomplete = () => db.close();
        tx.onabort = () => {
          db.close();
          reject(tx.error ?? new Error('Draft DB transaction aborted'));
        };
      }),
  );
}

export async function saveDraftCheckpoint(draft: DraftCheckpoint): Promise<void> {
  try {
    await withStore('readwrite', store => store.put(draft));
  } catch {
    // Ignore storage failures in strict private browsing.
  }
}

export async function loadDraftCheckpoint(
  fileName: string,
  fileSize: number,
): Promise<DraftCheckpoint | null> {
  try {
    const key = buildDraftKey(fileName, fileSize);
    const result = await withStore<DraftCheckpoint | undefined>('readonly', store =>
      store.get(key),
    );
    return result && Array.isArray(result.cues) && result.cues.length > 0
      ? result
      : null;
  } catch {
    return null;
  }
}

export async function getLatestDraftCheckpoint(): Promise<DraftCheckpoint | null> {
  try {
    const all = await withStore<DraftCheckpoint[]>('readonly', store => store.getAll());
    if (!Array.isArray(all) || all.length === 0) return null;
    const valid = all.filter(item => Array.isArray(item.cues) && item.cues.length > 0);
    if (valid.length === 0) return null;
    valid.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return valid[0];
  } catch {
    return null;
  }
}

export async function deleteDraftCheckpoint(
  fileName: string,
  fileSize: number,
): Promise<void> {
  try {
    const key = buildDraftKey(fileName, fileSize);
    await withStore('readwrite', store => store.delete(key));
  } catch {
    // Ignore cleanup errors.
  }
}

export async function deleteDraftCheckpointByKey(key: string): Promise<void> {
  try {
    await withStore('readwrite', store => store.delete(key));
  } catch {
    // Ignore cleanup errors.
  }
}
