export interface OpfsWriteRequest {
  dirName: string;
  fileName: string;
  file: File;
  chunkSize?: number;
}

export type OpfsWorkerMessage =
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
    };

interface SyncAccessHandle {
  write: (
    buffer: ArrayBufferView | ArrayBuffer,
    options?: { at?: number },
  ) => number | Promise<number>;
  truncate: (newSize: number) => void | Promise<void>;
  flush: () => void | Promise<void>;
  close: () => void | Promise<void>;
}

interface SyncAccessFileHandle extends FileSystemFileHandle {
  createSyncAccessHandle?: () => Promise<SyncAccessHandle>;
}

interface WorkerGlobalScopeLike {
  onmessage: ((event: MessageEvent<OpfsWriteRequest>) => void) | null;
  postMessage: (message: OpfsWorkerMessage) => void;
}

const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB per slice to keep iPadOS Safari RAM minimal
const PROGRESS_STEP_BYTES = 32 * 1024 * 1024; // Report progress roughly every 32 MB

const workerScope = self as unknown as WorkerGlobalScopeLike;

function extractWorkerError(error: unknown): { name: string; message: string } {
  if (error instanceof DOMException) {
    return {
      name: error.name || 'DOMException',
      message: error.message || error.name || 'OPFS write failed',
    };
  }
  if (error instanceof Error) {
    return {
      name: error.name || 'Error',
      message: error.message || error.name || 'OPFS write failed',
    };
  }
  if (error && typeof error === 'object') {
    const rawName = 'name' in error ? String((error as { name?: unknown }).name || '') : '';
    const rawMsg =
      'message' in error ? String((error as { message?: unknown }).message || '') : '';
    if (rawName || rawMsg) {
      return {
        name: rawName || 'Error',
        message: rawMsg || rawName,
      };
    }
  }
  return {
    name: 'Error',
    message: typeof error === 'string' && error.trim() ? error.trim() : 'OPFS write failed',
  };
}

workerScope.onmessage = async (event: MessageEvent<OpfsWriteRequest>) => {
  const { dirName, fileName, file } = event.data;
  const chunkSize =
    typeof event.data.chunkSize === 'number' && event.data.chunkSize > 0
      ? event.data.chunkSize
      : DEFAULT_CHUNK_SIZE;

  let dir: FileSystemDirectoryHandle | null = null;
  let accessHandle: SyncAccessHandle | null = null;
  let entryCreated = false;
  let writeSucceeded = false;
  let caughtError: { name: string; message: string } | null = null;

  try {
    if (
      typeof navigator === 'undefined' ||
      typeof navigator.storage?.getDirectory !== 'function'
    ) {
      throw new DOMException(
        'เบราว์เซอร์ไม่รองรับ OPFS (navigator.storage.getDirectory)',
        'NotSupportedError',
      );
    }

    const root = await navigator.storage.getDirectory();
    dir = await root.getDirectoryHandle(dirName, { create: true });

    const fileHandle = (await dir.getFileHandle(fileName, {
      create: true,
    })) as SyncAccessFileHandle;
    entryCreated = true;

    if (typeof fileHandle.createSyncAccessHandle !== 'function') {
      throw new DOMException(
        'เบราว์เซอร์ไม่รองรับ OPFS createSyncAccessHandle()',
        'NotSupportedError',
      );
    }

    accessHandle = await fileHandle.createSyncAccessHandle();
    await accessHandle.truncate(0);

    const totalBytes = file.size;
    let offset = 0;
    let lastReportedBytes = 0;

    workerScope.postMessage({
      type: 'progress',
      writtenBytes: 0,
      totalBytes,
      percent: 0,
    });

    while (offset < totalBytes) {
      const end = Math.min(totalBytes, offset + chunkSize);
      const buffer = await file.slice(offset, end).arrayBuffer();
      const view = new Uint8Array(buffer);

      let chunkPos = 0;
      while (chunkPos < view.byteLength) {
        const sub = chunkPos === 0 ? view : view.subarray(chunkPos);
        const written = await accessHandle.write(sub, { at: offset + chunkPos });
        if (!Number.isFinite(written) || written <= 0) {
          throw new DOMException(
            'เขียนข้อมูลลง OPFS ไม่สำเร็จ (0 bytes written)',
            'QuotaExceededError',
          );
        }
        chunkPos += written;
      }

      offset = end;

      if (
        offset >= totalBytes ||
        offset - lastReportedBytes >= PROGRESS_STEP_BYTES
      ) {
        lastReportedBytes = offset;
        const percent =
          totalBytes > 0
            ? Math.min(99, Math.round((offset / totalBytes) * 100))
            : 100;
        workerScope.postMessage({
          type: 'progress',
          writtenBytes: offset,
          totalBytes,
          percent,
        });
      }
    }

    await accessHandle.flush();
    writeSucceeded = true;
  } catch (error) {
    caughtError = extractWorkerError(error);
  } finally {
    if (accessHandle) {
      if (writeSucceeded) {
        try {
          await accessHandle.flush();
        } catch (flushError) {
          writeSucceeded = false;
          caughtError = extractWorkerError(flushError);
        }
      }
      try {
        await accessHandle.close();
      } catch {
        // Ignore close errors after flush/failure.
      }
      accessHandle = null;
    }
  }

  if (!writeSucceeded) {
    // Release handle first (above), then delete ONLY this incomplete file so junk does not consume quota.
    if (dir && entryCreated) {
      await dir.removeEntry(fileName).catch(() => undefined);
    }

    workerScope.postMessage({
      type: 'error',
      errorName: caughtError?.name || 'Error',
      errorMessage: caughtError?.message || 'OPFS write failed',
    });
    return;
  }

  workerScope.postMessage({
    type: 'progress',
    writtenBytes: file.size,
    totalBytes: file.size,
    percent: 100,
  });
  workerScope.postMessage({
    type: 'done',
    writtenBytes: file.size,
  });
};
