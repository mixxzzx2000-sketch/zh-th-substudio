import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile, toBlobURL } from '@ffmpeg/util';
import type { ProcessingProgress, TrimRange } from '../types';
import {
  extractMp4AudioChunksStreaming,
  isMp4ContainerFile,
} from '../utils/mp4AudioExtractor';

export interface AudioChunk {
  blob: Blob;
  filename: string;
  offsetSeconds: number;
  durationSeconds: number;
  index: number;
  total: number;
}

const MAX_CHUNK_BYTES = 24 * 1024 * 1024;
const CHUNK_SECONDS = 600;
const FFMPEG_FALLBACK_MAX_BYTES = 250 * 1024 * 1024;

function formatReadableSize(bytes: number): string {
  if (bytes < 1024 ** 3) {
    return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  }
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

const CORE_SOURCES = [
  'https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm',
  'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm',
];

type ProgressCallback = (p: ProcessingProgress) => void;

let instance: FFmpeg | null = null;
let loadingPromise: Promise<FFmpeg> | null = null;
let loadingInstance: FFmpeg | null = null;
let operationQueue: Promise<void> = Promise.resolve();
let generation = 0;
let fileCounter = 0;

const coreBlobURLs = new Set<string>();

function report(
  callback: ProgressCallback | undefined,
  stage: ProcessingProgress['stage'],
  percent: number,
  message: string,
): void {
  callback?.({
    stage,
    percent: Math.min(100, Math.max(0, Math.round(percent))),
    message,
  });
}

function createTempName(prefix: string, extension: string): string {
  fileCounter += 1;

  return `${prefix}_${Date.now()}_${fileCounter}.${extension}`;
}

function getExtension(file: File): string {
  const match = file.name.match(/\.([a-zA-Z0-9]{1,10})$/);

  return match?.[1].toLowerCase() || 'mp4';
}

function validateRange(range: TrimRange): number {
  if (
    !Number.isFinite(range.start) ||
    !Number.isFinite(range.end) ||
    range.start < 0 ||
    range.end <= range.start
  ) {
    throw new Error('ช่วงเวลาที่เลือกไม่ถูกต้อง');
  }

  return Math.max(0.1, range.end - range.start);
}

function assertGeneration(expected: number): void {
  if (generation !== expected) {
    throw new DOMException('FFmpeg ถูกยกเลิกแล้ว', 'AbortError');
  }
}

function releaseBlobURL(url: string): void {
  URL.revokeObjectURL(url);
  coreBlobURLs.delete(url);
}

async function deleteTempFile(
  ffmpeg: FFmpeg,
  filename: string,
): Promise<void> {
  try {
    await ffmpeg.deleteFile(filename);
  } catch {
    // The file may already be deleted or the worker terminated.
  }
}

function runExclusive<T>(operation: () => Promise<T>): Promise<T> {
  const expectedGeneration = generation;

  const result = operationQueue.then(() => {
    assertGeneration(expectedGeneration);
    return operation();
  });

  operationQueue = result.then(
    () => undefined,
    () => undefined,
  );

  return result;
}

async function execute(
  ffmpeg: FFmpeg,
  args: string[],
  stage: 'trimming' | 'extracting-audio',
  message: string,
  onProgress?: ProgressCallback,
  startPercent = 0,
  endPercent = 100,
): Promise<void> {
  let lastPercent = startPercent;

  const handleProgress = ({ progress }: { progress: number }): void => {
    if (!Number.isFinite(progress)) return;

    const normalized = Math.max(0, Math.min(1, progress));
    const percent = Math.min(
      endPercent - 1,
      Math.round(startPercent + normalized * (endPercent - startPercent)),
    );

    if (percent > lastPercent) {
      lastPercent = percent;
      report(onProgress, stage, percent, message);
    }
  };

  ffmpeg.on('progress', handleProgress);

  try {
    const exitCode = await ffmpeg.exec(args);

    if (exitCode !== 0) {
      throw new Error(
        stage === 'trimming'
          ? `ตัดวิดีโอไม่สำเร็จ (FFmpeg exit code ${exitCode})`
          : `ประมวลผลเสียงไม่สำเร็จ (FFmpeg exit code ${exitCode})`,
      );
    }
  } finally {
    ffmpeg.off('progress', handleProgress);
  }
}

async function loadCore(
  expectedGeneration: number,
  onProgress?: ProgressCallback,
): Promise<FFmpeg> {
  let lastError: unknown;

  for (let index = 0; index < CORE_SOURCES.length; index++) {
    assertGeneration(expectedGeneration);

    const source = CORE_SOURCES[index];
    const candidate = new FFmpeg();
    const urls: string[] = [];

    loadingInstance = candidate;

    let timeout: ReturnType<typeof setTimeout> | undefined;
    let expired = false;

    try {
      report(
        onProgress,
        'loading-ffmpeg',
        index === 0 ? 5 : 10,
        index === 0
          ? 'กำลังโหลด FFmpeg'
          : 'กำลังโหลด FFmpeg จากเซิร์ฟเวอร์สำรอง',
      );

      const load = async (): Promise<FFmpeg> => {
        const coreURL = await toBlobURL(
          `${source}/ffmpeg-core.js`,
          'text/javascript',
        );

        if (expired || generation !== expectedGeneration) {
          URL.revokeObjectURL(coreURL);
          throw new DOMException('FFmpeg loading cancelled', 'AbortError');
        }

        urls.push(coreURL);
        coreBlobURLs.add(coreURL);

        report(
          onProgress,
          'loading-ffmpeg',
          25,
          'กำลังโหลด WebAssembly',
        );

        const wasmURL = await toBlobURL(
          `${source}/ffmpeg-core.wasm`,
          'application/wasm',
        );

        if (expired || generation !== expectedGeneration) {
          URL.revokeObjectURL(wasmURL);
          throw new DOMException('FFmpeg loading cancelled', 'AbortError');
        }

        urls.push(wasmURL);
        coreBlobURLs.add(wasmURL);

        report(
          onProgress,
          'loading-ffmpeg',
          75,
          'กำลังเริ่มต้น FFmpeg',
        );

        await candidate.load({ coreURL, wasmURL });

        assertGeneration(expectedGeneration);

        if (expired || !candidate.loaded) {
          throw new Error('FFmpeg initialization failed');
        }

        return candidate;
      };

      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          expired = true;
          reject(new Error('FFmpeg CDN loading timed out'));
        }, 120_000);
      });

      const loaded = await Promise.race([load(), deadline]);

      assertGeneration(expectedGeneration);

      instance = loaded;

      report(
        onProgress,
        'loading-ffmpeg',
        100,
        'FFmpeg พร้อมใช้งาน',
      );

      return loaded;
    } catch (error) {
      expired = true;
      lastError = error;

      try {
        candidate.terminate();
      } catch {
        // The worker may not have initialized.
      }

      for (const url of urls) {
        releaseBlobURL(url);
      }

      assertGeneration(expectedGeneration);
    } finally {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }

      if (loadingInstance === candidate) {
        loadingInstance = null;
      }
    }
  }

  const detail =
    lastError instanceof Error ? lastError.message : String(lastError);

  throw new Error(`โหลด FFmpeg จากทั้งสอง CDN ไม่สำเร็จ: ${detail}`);
}

export async function ensureFFmpegLoaded(
  onProgress?: (p: ProcessingProgress) => void,
): Promise<FFmpeg> {
  if (instance?.loaded) {
    report(
      onProgress,
      'loading-ffmpeg',
      100,
      'FFmpeg พร้อมใช้งาน',
    );

    return instance;
  }

  if (loadingPromise) {
    return loadingPromise;
  }

  const currentLoad = loadCore(generation, onProgress);

  loadingPromise = currentLoad;

  try {
    return await currentLoad;
  } finally {
    if (loadingPromise === currentLoad) {
      loadingPromise = null;
    }
  }
}

export async function trimVideoLossless(
  file: File,
  range: TrimRange,
  onProgress?: (p: ProcessingProgress) => void,
): Promise<Blob> {
  const duration = validateRange(range);

  if (file.size === 0) {
    throw new Error('ไฟล์วิดีโอว่างเปล่า');
  }

  return runExclusive(async () => {
    const ffmpeg = await ensureFFmpegLoaded(onProgress);
    const inputName = createTempName('video_input', getExtension(file));
    const outputName = createTempName('video_trimmed', 'mp4');

    try {
      report(onProgress, 'trimming', 0, 'กำลังอ่านไฟล์วิดีโอ');

      await ffmpeg.writeFile(inputName, await fetchFile(file));

      report(onProgress, 'trimming', 10, 'กำลังตัดวิดีโอแบบไม่เข้ารหัสใหม่');

      await execute(
        ffmpeg,
        [
          '-ss',
          String(range.start),
          '-i',
          inputName,
          '-t',
          String(duration),
          '-c',
          'copy',
          '-avoid_negative_ts',
          'make_zero',
          '-movflags',
          '+faststart',
          outputName,
        ],
        'trimming',
        'กำลังตัดวิดีโอแบบไม่เข้ารหัสใหม่',
        onProgress,
        10,
        95,
      );

      report(onProgress, 'trimming', 96, 'กำลังจัดเตรียมไฟล์ MP4');

      const rawData = await ffmpeg.readFile(outputName);

      if (typeof rawData === 'string' || rawData.byteLength === 0) {
        throw new Error('ไม่พบข้อมูลวิดีโอหลังการตัด');
      }

      const bytes = new Uint8Array(rawData as Uint8Array);
      const blob = new Blob([bytes], { type: 'video/mp4' });

      report(onProgress, 'trimming', 100, 'ตัดวิดีโอเรียบร้อยแล้ว');

      return blob;
    } finally {
      await deleteTempFile(ffmpeg, inputName);
      await deleteTempFile(ffmpeg, outputName);
    }
  });
}

export async function extractAudioChunks(
  file: File,
  range: TrimRange,
  onProgress?: (p: ProcessingProgress) => void,
  signal?: AbortSignal,
): Promise<AudioChunk[]> {
  const duration = validateRange(range);

  if (file.size === 0) {
    throw new Error('ไฟล์วิดีโอว่างเปล่า');
  }

  if (signal?.aborted) {
    throw new DOMException('ยกเลิกการแยกเสียงแล้ว', 'AbortError');
  }

  // Prefer streaming range demuxing for MP4/M4V/MOV (supports 5 GB+ 64-bit co64 files with low RAM).
  report(onProgress, 'extracting-audio', 1, 'กำลังอ่านหัวไฟล์ MP4...');
  const isMp4 = await isMp4ContainerFile(file, signal);
  if (isMp4) {
    try {
      return await extractMp4AudioChunksStreaming(file, range, onProgress, signal);
    } catch (error) {
      if (
        signal?.aborted ||
        (error instanceof DOMException && error.name === 'AbortError')
      ) {
        throw error;
      }

      // Never load > 250 MB files wholly into JS RAM / FFmpeg MEMFS on iPadOS.
      if (file.size > FFMPEG_FALLBACK_MAX_BYTES) {
        const reason =
          error instanceof Error && error.message
            ? error.message
            : 'โครงสร้างไฟล์ยังไม่รองรับการดึงเสียงแบบสตรีม';
        throw new Error(
          `ไม่สามารถดึงเสียงแบบสตรีมจากไฟล์ขนาด ${formatReadableSize(file.size)} ได้ (${reason}) และระบบขอหยุดก่อนโหลดทั้งไฟล์เพื่อป้องกันแท็บเบราว์เซอร์เด้ง กรุณาใช้ไฟล์ MP4/MOV เสียง AAC หรือ MP3 มาตรฐาน`,
        );
      }
      // Small MP4/MOV (<= 250 MB) with unusual codec/fragmented structure falls back to FFmpeg below.
    }
  } else if (file.size > FFMPEG_FALLBACK_MAX_BYTES) {
    throw new Error(
      `ไฟล์ขนาด ${formatReadableSize(file.size)} ไม่ใช่รูปแบบ MP4/M4V/MOV จึงไม่สามารถดึงเสียงแบบสตรีมได้ และใหญ่เกินขีดจำกัดที่ปลอดภัยของหน่วยความจำเบราว์เซอร์ (250 MB สำหรับไฟล์รูปแบบอื่น) เพื่อป้องกันแท็บเด้ง กรุณาแปลงคอนเทนเนอร์เป็น MP4/MOV (AAC)`,
    );
  }

  return runExclusive(async () => {
    const ffmpeg = await ensureFFmpegLoaded(onProgress);
    const inputName = createTempName('audio_input', getExtension(file));
    const fullAudioName = createTempName('audio_full', 'mp3');

    let inputDeleted = false;

    try {
      report(
        onProgress,
        'extracting-audio',
        0,
        'กำลังอ่านไฟล์วิดีโอ',
      );

      await ffmpeg.writeFile(inputName, await fetchFile(file));

      report(
        onProgress,
        'extracting-audio',
        8,
        'กำลังแยกเสียง MP3',
      );

      await execute(
        ffmpeg,
        [
          '-ss',
          String(range.start),
          '-i',
          inputName,
          '-t',
          String(duration),
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-b:a',
          '32k',
          '-f',
          'mp3',
          fullAudioName,
        ],
        'extracting-audio',
        'กำลังแยกเสียง MP3 · 16 kHz Mono',
        onProgress,
        8,
        72,
      );

      try {
        await ffmpeg.deleteFile(inputName);
        inputDeleted = true;
      } catch {
        // Retry input cleanup in the outer finally block.
      }

      report(
        onProgress,
        'extracting-audio',
        73,
        'กำลังตรวจสอบขนาดไฟล์เสียง',
      );

      {
        const rawData = await ffmpeg.readFile(fullAudioName);

        if (typeof rawData === 'string' || rawData.byteLength === 0) {
          throw new Error('ไม่พบข้อมูลเสียงในช่วงเวลาที่เลือก');
        }

        if (rawData.byteLength <= MAX_CHUNK_BYTES) {
          const bytes = new Uint8Array(rawData as Uint8Array);

          const chunk: AudioChunk = {
            blob: new Blob([bytes], { type: 'audio/mpeg' }),
            filename: 'audio_001.mp3',
            offsetSeconds: range.start,
            durationSeconds: duration,
            index: 0,
            total: 1,
          };

          report(
            onProgress,
            'extracting-audio',
            100,
            'แยกเสียงเรียบร้อยแล้ว',
          );

          return [chunk];
        }
      }

      const total = Math.ceil(duration / CHUNK_SECONDS);
      const chunks: AudioChunk[] = [];

      for (let index = 0; index < total; index++) {
        const localOffset = index * CHUNK_SECONDS;
        const segDur = Math.min(
          CHUNK_SECONDS,
          duration - localOffset,
        );

        const chunkName = createTempName(`audio_chunk_${index}`, 'mp3');

        const startPercent = 75 + (index / total) * 24;
        const endPercent = 75 + ((index + 1) / total) * 24;

        const message = `กำลังแบ่งไฟล์เสียง ${index + 1}/${total}`;

        report(
          onProgress,
          'extracting-audio',
          startPercent,
          message,
        );

        try {
          await execute(
            ffmpeg,
            [
              '-ss',
              String(localOffset),
              '-t',
              String(segDur),
              '-i',
              fullAudioName,
              '-c',
              'copy',
              chunkName,
            ],
            'extracting-audio',
            message,
            onProgress,
            startPercent,
            endPercent,
          );

          const rawData = await ffmpeg.readFile(chunkName);

          if (typeof rawData === 'string' || rawData.byteLength === 0) {
            throw new Error(`ไม่พบข้อมูลเสียงส่วนที่ ${index + 1}`);
          }

          if (rawData.byteLength > MAX_CHUNK_BYTES) {
            throw new Error(
              `ไฟล์เสียงส่วนที่ ${index + 1} มีขนาดเกิน 24 MB`,
            );
          }

          const bytes = new Uint8Array(rawData as Uint8Array);

          chunks.push({
            blob: new Blob([bytes], { type: 'audio/mpeg' }),
            filename: `audio_${String(index + 1).padStart(3, '0')}.mp3`,
            offsetSeconds: range.start + localOffset,
            durationSeconds: segDur,
            index,
            total,
          });
        } finally {
          await deleteTempFile(ffmpeg, chunkName);
        }

        report(
          onProgress,
          'extracting-audio',
          endPercent,
          message,
        );
      }

      report(
        onProgress,
        'extracting-audio',
        100,
        `แยกเสียงเรียบร้อยแล้ว ${chunks.length} ส่วน`,
      );

      return chunks;
    } finally {
      if (!inputDeleted) {
        await deleteTempFile(ffmpeg, inputName);
      }

      await deleteTempFile(ffmpeg, fullAudioName);
    }
  });
}

export function terminateFFmpeg(): void {
  generation += 1;

  const activeInstances = new Set(
    [instance, loadingInstance].filter(
      (value): value is FFmpeg => value !== null,
    ),
  );

  for (const ffmpeg of activeInstances) {
    try {
      ffmpeg.terminate();
    } catch {
      // A worker that has already stopped requires no further cleanup.
    }
  }

  for (const url of coreBlobURLs) {
    URL.revokeObjectURL(url);
  }

  coreBlobURLs.clear();

  instance = null;
  loadingInstance = null;
  loadingPromise = null;
  operationQueue = Promise.resolve();
}
