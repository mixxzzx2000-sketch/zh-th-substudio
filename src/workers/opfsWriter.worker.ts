export type OpfsWriteStage = 'open' | 'read-slice' | 'write' | 'flush';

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
      stage: OpfsWriteStage;
      writtenBytes: number;
      totalBytes: number;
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

interface StagedFailure {
  name: string;
  message: string;
  stage: OpfsWriteStage;
  writtenBytes: number;
  totalBytes: number;
}

const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB slices for WebKit iPadOS stability
const FLUSH_INTERVAL_BYTES = 64 * 1024 * 1024; // Flush every 64 MB (16 x 4 MB chunks)
const PROGRESS_STEP_BYTES = 32 * 1024 * 1024; // Report progress every 32 MB

const workerScope = self as unknown as WorkerGlobalScopeLike;

function formatMB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.0';
  return (bytes / (1024 * 1024)).toFixed(1);
}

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

function buildStagedFailure(
  stage: OpfsWriteStage,
  writtenBytes: number,
  totalBytes: number,
  error: unknown,
): StagedFailure {
  const info = extractWorkerError(error);
  return {
    name: info.name,
    message: `Failed at ${formatMB(writtenBytes)} / ${formatMB(totalBytes)} MB (${stage}: ${info.name} - ${info.message})`,
    stage,
    writtenBytes,
    totalBytes,
  };
}

function isStagedFailure(value: unknown): value is StagedFailure {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    'stage' in (value as Record<string, unknown>) &&
    'writtenBytes' in (value as Record<string, unknown>)
  );
}

workerScope.onmessage = async (event: MessageEvent<OpfsWriteRequest>) => {
  const { dirName, fileName, file } = event.data;
  const chunkSize =
    typeof event.data.chunkSize === 'number' && event.data.chunkSize > 0
      ? event.data.chunkSize
      : DEFAULT_CHUNK_SIZE;
  const totalBytes = file.size;

  let dir: FileSystemDirectoryHandle | null = null;
  let accessHandle: SyncAccessHandle | null = null;
  let entryCreated = false;
  let writeSucceeded = false;
  let offset = 0;
  let failure: StagedFailure | null = null;

  try {
    // Stage 1: Open OPFS directory, file handle, SyncAccessHandle, and truncate(0).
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
    } catch (openError) {
      throw buildStagedFailure('open', 0, totalBytes, openError);
    }

    let lastReportedBytes = 0;
    let bytesSinceFlush = 0;

    workerScope.postMessage({
      type: 'progress',
      writtenBytes: 0,
      totalBytes,
      percent: 0,
    });

    while (offset < totalBytes) {
      const end = Math.min(totalBytes, offset + chunkSize);

      // Stage 2: Read 4 MB slice from source File.
      let buf: ArrayBuffer;
      try {
        buf = await file.slice(offset, end).arrayBuffer();
      } catch (readError) {
        throw buildStagedFailure('read-slice', offset, totalBytes, readError);
      }

      // Stage 3: Write Uint8Array chunk into OPFS at exact offset and verify written byte count.
      const view = new Uint8Array(buf);
      try {
        const written = await accessHandle.write(view, { at: offset });
        if (!Number.isFinite(written) || written !== view.byteLength) {
          throw new DOMException(
            `เขียนข้อมูลไม่ครบชิ้น (${written}/${view.byteLength} bytes)`,
            'InvalidStateError',
          );
        }
      } catch (writeError) {
        throw buildStagedFailure('write', offset, totalBytes, writeError);
      }

      offset = end;
      bytesSinceFlush += view.byteLength;

      // Stage 4: Periodic flush every 64 MB (16 chunks) so WebKit write buffer never bloats.
      if (bytesSinceFlush >= FLUSH_INTERVAL_BYTES && offset < totalBytes) {
        try {
          await accessHandle.flush();
          bytesSinceFlush = 0;
        } catch (flushError) {
          throw buildStagedFailure('flush', offset, totalBytes, flushError);
        }
      }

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

    // Final flush before close.
    try {
      await accessHandle.flush();
    } catch (flushError) {
      throw buildStagedFailure('flush', offset, totalBytes, flushError);
    }

    writeSucceeded = true;
  } catch (error) {
    failure = isStagedFailure(error)
      ? error
      : buildStagedFailure('write', offset, totalBytes, error);
  } finally {
    if (accessHandle) {
      try {
        await accessHandle.close();
      } catch {
        // Ignore close errors during cleanup.
      }
      accessHandle = null;
    }
  }

  if (!writeSucceeded) {
    // Handle is already closed above; remove ONLY this incomplete file so it does not waste quota.
    if (dir && entryCreated) {
      await dir.removeEntry(fileName).catch(() => undefined);
    }

    const finalFailure =
      failure ??
      buildStagedFailure('write', offset, totalBytes, new Error('OPFS write failed'));

    workerScope.postMessage({
      type: 'error',
      errorName: finalFailure.name,
      errorMessage: finalFailure.message,
      stage: finalFailure.stage,
      writtenBytes: finalFailure.writtenBytes,
      totalBytes: finalFailure.totalBytes,
    });
    return;
  }

  workerScope.postMessage({
    type: 'progress',
    writtenBytes: totalBytes,
    totalBytes,
    percent: 100,
  });
  workerScope.postMessage({
    type: 'done',
    writtenBytes: totalBytes,
  });
};
