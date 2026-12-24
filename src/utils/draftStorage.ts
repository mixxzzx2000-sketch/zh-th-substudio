import type {
  BatchState,
  SubtitleCue,
  TranscriptionProgressInfo,
  TrimRange,
} from '../types';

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
  clipStartSec?: number;
  clipEndSec?: number;
  transcribedUpToSec?: number;
  completedChunkCount?: number;
  totalChunkCount?: number;
  transcriptionCompleted?: boolean;
  updatedAt: number;
}

export function buildDraftKey(fileName: string, fileSize: number): string {
  return `${fileName}::${fileSize}`;
}

export function hasIncompleteTranscription(
  draft: Pick<
    DraftCheckpoint,
    'clipStartSec' | 'clipEndSec' | 'transcribedUpToSec' | 'transcriptionCompleted'
  > | null | undefined,
): boolean {
  if (!draft || draft.transcriptionCompleted === true) return false;
  if (
    typeof draft.clipEndSec !== 'number' ||
    typeof draft.transcribedUpToSec !== 'number' ||
    !Number.isFinite(draft.clipEndSec) ||
    !Number.isFinite(draft.transcribedUpToSec)
  ) {
    return false;
  }
  return draft.transcribedUpToSec < draft.clipEndSec - 1;
}

export function extractTranscriptionProgress(
  draft: DraftCheckpoint,
): TranscriptionProgressInfo | null {
  if (
    typeof draft.clipStartSec !== 'number' ||
    typeof draft.clipEndSec !== 'number' ||
    typeof draft.transcribedUpToSec !== 'number' ||
    !Number.isFinite(draft.clipStartSec) ||
    !Number.isFinite(draft.clipEndSec) ||
    !Number.isFinite(draft.transcribedUpToSec)
  ) {
    return null;
  }
  const completed =
    draft.transcriptionCompleted === true ||
    draft.transcribedUpToSec >= draft.clipEndSec - 1;
  return {
    clipStartSec: draft.clipStartSec,
    clipEndSec: draft.clipEndSec,
    transcribedUpToSec: draft.transcribedUpToSec,
    completedChunkCount: draft.completedChunkCount ?? 0,
    totalChunkCount: draft.totalChunkCount ?? 0,
    completed,
  };
}

function isUsableDraft(item: DraftCheckpoint | undefined): item is DraftCheckpoint {
  if (!item || !Array.isArray(item.cues)) return false;
  return item.cues.length > 0 || hasIncompleteTranscription(item);
}

function openDraftDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available'));
      return;
    }

    const openWithoutVersion = () => {
      const fallbackReq = indexedDB.open(DRAFT_DB_NAME);
      fallbackReq.onsuccess = () => {
        const db = fallbackReq.result;
        if (db.objectStoreNames.contains(DRAFT_STORE)) {
          resolve(db);
          return;
        }
        // Existing DB has a higher version without DRAFT_STORE: bump strictly higher without deleting any store.
        const nextVersion = db.version + 1;
        db.close();
        const upgradeReq = indexedDB.open(DRAFT_DB_NAME, nextVersion);
        upgradeReq.onupgradeneeded = () => {
          const upgraded = upgradeReq.result;
          if (!upgraded.objectStoreNames.contains(DRAFT_STORE)) {
            const store = upgraded.createObjectStore(DRAFT_STORE, { keyPath: 'key' });
            store.createIndex('updatedAt', 'updatedAt', { unique: false });
          }
        };
        upgradeReq.onsuccess = () => resolve(upgradeReq.result);
        upgradeReq.onerror = () =>
          reject(upgradeReq.error ?? new Error('Failed to upgrade draft DB'));
      };
      fallbackReq.onerror = () =>
        reject(fallbackReq.error ?? new Error('Failed to open existing draft DB'));
    };

    const request = indexedDB.open(DRAFT_DB_NAME, DRAFT_DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(DRAFT_STORE)) {
        const store = db.createObjectStore(DRAFT_STORE, { keyPath: 'key' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      if (request.error?.name === 'VersionError') {
        openWithoutVersion();
        return;
      }
      reject(request.error ?? new Error('Failed to open draft DB'));
    };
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
    return isUsableDraft(result) ? result : null;
  } catch {
    return null;
  }
}

export async function getLatestDraftCheckpoint(): Promise<DraftCheckpoint | null> {
  try {
    const all = await withStore<DraftCheckpoint[]>('readonly', store => store.getAll());
    if (!Array.isArray(all) || all.length === 0) return null;
    const valid = all.filter(item => isUsableDraft(item));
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
