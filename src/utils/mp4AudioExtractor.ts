import type { AudioChunk } from '../services/ffmpegService';
import type { ProcessingProgress, TrimRange } from '../types';

const TARGET_SAMPLE_RATE = 16000;
const WAV_CHUNK_MAX_SECONDS = 600; // 10 min @ 16 kHz mono 16-bit PCM ≈ 19.2 MB (< 24 MB Groq limit)
const DECODE_WINDOW_SECONDS_STEREO = 12; // ~4.6 MB Float32 AudioBuffer @ 48 kHz stereo (< 6 MB)
const DECODE_WINDOW_SECONDS_MULTICHANNEL = 10; // Keep Safari WebKit AudioBuffer small
const MOOV_FULL_READ_LIMIT = 8 * 1024 * 1024; // Read moov in one slice up to 8 MB; stream-walk if larger
const MAX_AUDIO_TRAK_BYTES = 32 * 1024 * 1024; // Safety cap for a single audio trak
const MAX_COALESCE_GAP_BYTES = 4 * 1024; // Strictly coalesce adjacent audio chunks <= 4 KB apart
const MAX_COALESCE_READ_BYTES = 1024 * 1024; // Cap each file.slice() read to 1 MB
const SLICE_YIELD_INTERVAL = 16; // Yield to Safari event loop every 16 slices
const MAX_TOP_LEVEL_BOXES = 4096;
const MAX_MOOF_SCAN_LIMIT = 64;
const TWO_POW_32 = 4294967296;

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000,
  24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

const KNOWN_TOP_LEVEL_BOXES = new Set([
  'ftyp',
  'styp',
  'moov',
  'moof',
  'mdat',
  'free',
  'skip',
  'wide',
  'pnot',
  'uuid',
  'meta',
  'pdin',
  'sidx',
  'mfra',
  'emsg',
]);

export class Mp4ExtractionUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Mp4ExtractionUnsupportedError';
  }
}

type ProgressCallback = (p: ProcessingProgress) => void;

type AudioCodecKind = 'aac' | 'mp3' | 'pcm_s16le' | 'pcm_s16be';

interface AudioCodecConfig {
  kind: AudioCodecKind;
  codecTag: string;
  sampleRate: number;
  channelCount: number;
  // AAC ADTS fields
  adtsProfile: number; // 0..3 (audioObjectType - 1)
  adtsFreqIndex: number; // 0..12
  adtsChannelConfig: number; // 1..7
}

interface ParsedAudioTrack {
  timescale: number;
  totalSamples: number;
  totalChunks: number;
  totalDurationTicks: number;
  /**
   * presentationSec = mediaSec + presentationShiftSec
   * mediaSec = presentationSec - presentationShiftSec
   */
  presentationShiftSec: number;
  codec: AudioCodecConfig;
  sttsCounts: Uint32Array;
  sttsDeltas: Uint32Array;
  stscFirstChunks: Uint32Array;
  stscSamplesPerChunk: Uint32Array;
  fixedSampleSize: number;
  /** Only samples covering the selected [range.start, range.end] are stored. */
  sampleSizeBase: number;
  sampleSizes: Uint32Array | null;
  /** Only 64-bit chunk offsets covering the selected [range.start, range.end] are stored. */
  chunkOffsetBase: number;
  chunkOffsets: Float64Array;
}

interface BoxSlice {
  type: string;
  start: number;
  bodyStart: number;
  end: number;
}

interface WindowChunkPlan {
  count: number;
  fileStarts: Float64Array;
  byteLengths: Uint32Array;
  sampleStarts: Uint32Array;
  sampleEnds: Uint32Array;
  totalOutputBytes: number;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('ยกเลิกการแยกเสียงแล้ว', 'AbortError');
  }
}

/**
 * Yields control back to the browser event loop so Safari iPadOS stays
 * responsive (no watchdog freeze) and GC can reclaim released buffers.
 */
function yieldToMain(signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    setTimeout(() => {
      if (signal?.aborted) {
        reject(new DOMException('ยกเลิกการแยกเสียงแล้ว', 'AbortError'));
      } else {
        resolve();
      }
    }, 0);
  });
}

function reportProgress(
  callback: ProgressCallback | undefined,
  percent: number,
  message: string,
): void {
  callback?.({
    stage: 'extracting-audio',
    percent: Math.min(100, Math.max(0, Math.round(percent))),
    message,
  });
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

/** 64-bit safe unsigned integer read (no bitwise operations on offsets). */
function readUint64(view: DataView, byteOffset: number): number {
  const hi = view.getUint32(byteOffset, false);
  const lo = view.getUint32(byteOffset + 4, false);
  return hi * TWO_POW_32 + lo;
}

/** 64-bit safe signed integer read (no bitwise operations). */
function readInt64(view: DataView, byteOffset: number): number {
  const hi = view.getInt32(byteOffset, false);
  const lo = view.getUint32(byteOffset + 4, false);
  return hi * TWO_POW_32 + lo;
}

async function readFileSlice(
  file: File,
  offset: number,
  length: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  throwIfAborted(signal);
  if (offset < 0 || length <= 0 || offset >= file.size) {
    return new Uint8Array(0);
  }
  const end = Math.min(file.size, offset + length);
  const buffer = await file.slice(offset, end).arrayBuffer();
  throwIfAborted(signal);
  return new Uint8Array(buffer);
}

/**
 * Checks whether a File is an ISO BMFF container (MP4 / M4V / MOV) by
 * inspecting its first 16 bytes via file.slice (never reads the whole file).
 */
export async function isMp4ContainerFile(
  file: File,
  signal?: AbortSignal,
): Promise<boolean> {
  if (file.size < 16) return false;
  const header = await readFileSlice(file, 0, 16, signal);
  if (header.byteLength < 8) return false;
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const size32 = view.getUint32(0, false);
  const type = readFourCC(header, 4);
  if (!KNOWN_TOP_LEVEL_BOXES.has(type)) return false;
  if (size32 === 1) {
    if (header.byteLength < 16) return false;
    const size64 = readUint64(view, 8);
    return size64 >= 16 && size64 <= file.size;
  }
  return size32 === 0 || (size32 >= 8 && size32 <= file.size);
}

/**
 * Walks child box headers inside a file range [start, end) using only
 * 16-byte file.slice() reads (never reads box payloads).
 */
async function listFileChildBoxes(
  file: File,
  start: number,
  end: number,
  maxBoxes: number,
  signal?: AbortSignal,
): Promise<BoxSlice[]> {
  const boxes: BoxSlice[] = [];
  let pos = start;
  let count = 0;

  while (pos + 8 <= end && count < maxBoxes) {
    throwIfAborted(signal);
    count += 1;

    const headerLen = Math.min(16, end - pos);
    const header = await readFileSlice(file, pos, headerLen, signal);
    if (header.byteLength < 8) break;

    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const size32 = view.getUint32(0, false);
    const type = readFourCC(header, 4);

    let boxSize: number;
    let headerSize: number;

    if (size32 === 1) {
      if (header.byteLength < 16) break;
      boxSize = readUint64(view, 8);
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = end - pos;
      headerSize = 8;
    } else {
      boxSize = size32;
      headerSize = 8;
    }

    if (!Number.isFinite(boxSize) || boxSize < headerSize) break;
    const boxEnd = Math.min(end, pos + boxSize);
    boxes.push({
      type,
      start: pos,
      bodyStart: pos + headerSize,
      end: boxEnd,
    });

    const nextPos = pos + boxSize;
    if (nextPos <= pos) break;
    pos = nextPos;

    if (count % 32 === 0) {
      await yieldToMain(signal);
    }
  }

  return boxes;
}

/**
 * Walks top-level boxes using 16-byte header reads, skipping mdat completely,
 * until the moov box is located (works whether moov is at start or end of a 5GB+ file)
 * and safely detects fragmented MP4 (moof/mdat) without loading media payloads.
 */
async function locateMoovBox(
  file: File,
  signal?: AbortSignal,
): Promise<{ bodyStart: number; payloadSize: number; sawMoof: boolean }> {
  let offset = 0;
  let iterations = 0;
  let sawMoof = false;
  let moofCount = 0;

  while (offset + 8 <= file.size && iterations < MAX_TOP_LEVEL_BOXES) {
    throwIfAborted(signal);
    iterations += 1;

    const headerLen = Math.min(16, file.size - offset);
    const header = await readFileSlice(file, offset, headerLen, signal);
    if (header.byteLength < 8) break;

    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const size32 = view.getUint32(0, false);
    const type = readFourCC(header, 4);

    let boxSize: number;
    let boxHeaderSize: number;

    if (size32 === 1) {
      if (header.byteLength < 16) {
        throw new Mp4ExtractionUnsupportedError('หัวกล่อง 64-bit ของไฟล์ MP4 ไม่สมบูรณ์');
      }
      boxSize = readUint64(view, 8);
      boxHeaderSize = 16;
    } else if (size32 === 0) {
      boxSize = file.size - offset;
      boxHeaderSize = 8;
    } else {
      boxSize = size32;
      boxHeaderSize = 8;
    }

    if (!Number.isFinite(boxSize) || boxSize < boxHeaderSize) {
      throw new Mp4ExtractionUnsupportedError('โครงสร้างกล่องของไฟล์ MP4 ไม่ถูกต้อง');
    }

    if (type === 'moov') {
      const payloadSize = boxSize - boxHeaderSize;
      if (payloadSize <= 0) {
        throw new Mp4ExtractionUnsupportedError('กล่อง moov ของไฟล์ว่างเปล่า');
      }
      return {
        bodyStart: offset + boxHeaderSize,
        payloadSize,
        sawMoof,
      };
    }

    if (type === 'moof') {
      sawMoof = true;
      moofCount += 1;
      if (moofCount >= MAX_MOOF_SCAN_LIMIT) {
        throw new Mp4ExtractionUnsupportedError(
          'ไฟล์นี้เป็น Fragmented MP4 (โครงสร้าง moof/mdat แบบแบ่งท่อน) ซึ่งยังไม่รองรับการดึงเสียงแบบสตรีม',
        );
      }
    }

    const nextOffset = offset + boxSize;
    if (nextOffset <= offset) break;
    offset = nextOffset;

    if (iterations % 32 === 0) {
      await yieldToMain(signal);
    }
  }

  if (sawMoof) {
    throw new Mp4ExtractionUnsupportedError(
      'ไฟล์นี้เป็น Fragmented MP4 (โครงสร้าง moof/mdat แบบแบ่งท่อน) ซึ่งยังไม่รองรับการดึงเสียงแบบสตรีม',
    );
  }

  throw new Mp4ExtractionUnsupportedError('ไม่พบกล่อง moov ในไฟล์วิดีโอนี้');
}

function iterateChildBoxes(
  data: Uint8Array,
  start: number,
  end: number,
): BoxSlice[] {
  const boxes: BoxSlice[] = [];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let pos = start;

  while (pos + 8 <= end) {
    const size32 = view.getUint32(pos, false);
    const type = readFourCC(data, pos + 4);

    let boxSize: number;
    let headerSize: number;

    if (size32 === 1) {
      if (pos + 16 > end) break;
      boxSize = readUint64(view, pos + 8);
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = end - pos;
      headerSize = 8;
    } else {
      boxSize = size32;
      headerSize = 8;
    }

    if (!Number.isFinite(boxSize) || boxSize < headerSize) break;
    const boxEnd = Math.min(end, pos + boxSize);
    boxes.push({
      type,
      start: pos,
      bodyStart: pos + headerSize,
      end: boxEnd,
    });

    if (pos + boxSize <= pos) break;
    pos += boxSize;
  }

  return boxes;
}

function findBox(
  data: Uint8Array,
  start: number,
  end: number,
  type: string,
): BoxSlice | null {
  const boxes = iterateChildBoxes(data, start, end);
  for (const box of boxes) {
    if (box.type === type) return box;
  }
  return null;
}

function findAdtsFreqIndex(sampleRate: number): number {
  let bestIdx = 3; // 48000 Hz fallback
  let bestDiff = Infinity;
  for (let i = 0; i < ADTS_SAMPLE_RATES.length; i++) {
    const diff = Math.abs(ADTS_SAMPLE_RATES[i] - sampleRate);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function mapChannelCountToAdtsConfig(channelCount: number): number {
  if (channelCount <= 1) return 1;
  if (channelCount === 2) return 2;
  if (channelCount === 3) return 3;
  if (channelCount === 4) return 4;
  if (channelCount === 5) return 5;
  if (channelCount === 6) return 6;
  return 7;
}

function parseEsdsBox(
  data: Uint8Array,
  bodyStart: number,
  end: number,
): { objectTypeIndication: number; asc: Uint8Array | null } {
  // FullBox: 4 bytes version + flags
  const pos = bodyStart + 4;
  let objectTypeIndication = 0;
  let asc: Uint8Array | null = null;

  function readDescriptor(p: number, limit: number): {
    tag: number;
    dataStart: number;
    dataEnd: number;
  } | null {
    if (p + 2 > limit) return null;
    const tag = data[p++];
    let size = 0;
    for (let i = 0; i < 4 && p < limit; i++) {
      const b = data[p++];
      size = size * 128 + (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    const dataEnd = Math.min(limit, p + size);
    return { tag, dataStart: p, dataEnd };
  }

  function walkDescriptors(startPos: number, limit: number): void {
    let p = startPos;
    while (p + 2 <= limit) {
      const desc = readDescriptor(p, limit);
      if (!desc) break;

      if (desc.tag === 0x03) {
        // ES_DescrTag
        let inner = desc.dataStart;
        if (inner + 3 <= desc.dataEnd) {
          inner += 2; // ES_ID
          const flags = data[inner++];
          if ((flags & 0x80) !== 0) inner += 2; // dependsOn_ES_ID
          if ((flags & 0x40) !== 0 && inner < desc.dataEnd) {
            const urlLen = data[inner++];
            inner += urlLen;
          }
          if ((flags & 0x20) !== 0) inner += 2; // OCR_ES_Id
          walkDescriptors(inner, desc.dataEnd);
        }
      } else if (desc.tag === 0x04) {
        // DecoderConfigDescrTag
        const inner = desc.dataStart;
        if (inner + 13 <= desc.dataEnd) {
          objectTypeIndication = data[inner];
          walkDescriptors(inner + 13, desc.dataEnd);
        }
      } else if (desc.tag === 0x05) {
        // DecSpecificInfoTag (AudioSpecificConfig)
        asc = data.subarray(desc.dataStart, desc.dataEnd);
      }

      if (desc.dataEnd <= p) break;
      p = desc.dataEnd;
    }
  }

  walkDescriptors(pos, end);
  return { objectTypeIndication, asc };
}

function parseAudioSpecificConfig(
  asc: Uint8Array,
  fallbackSampleRate: number,
  fallbackChannelCount: number,
): {
  adtsProfile: number;
  adtsFreqIndex: number;
  adtsChannelConfig: number;
  sampleRate: number;
  channelCount: number;
} {
  let bitPos = 0;

  function readBits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) {
      const byteIdx = Math.floor(bitPos / 8);
      const bitIdx = 7 - (bitPos % 8);
      const bit = byteIdx < asc.length ? (asc[byteIdx] >> bitIdx) & 1 : 0;
      value = value * 2 + bit;
      bitPos += 1;
    }
    return value;
  }

  let audioObjectType = readBits(5);
  if (audioObjectType === 31) {
    audioObjectType = 32 + readBits(6);
  }

  let freqIndex = readBits(4);
  let sampleRate =
    freqIndex < ADTS_SAMPLE_RATES.length
      ? ADTS_SAMPLE_RATES[freqIndex]
      : fallbackSampleRate;

  if (freqIndex === 15) {
    const explicitRate = readBits(24);
    if (explicitRate > 0) sampleRate = explicitRate;
    freqIndex = findAdtsFreqIndex(sampleRate);
  } else if (freqIndex >= ADTS_SAMPLE_RATES.length) {
    freqIndex = findAdtsFreqIndex(sampleRate);
  }

  let channelConfig = readBits(4);

  // HE-AAC (SBR = 5, PS = 29): ADTS wraps the core AAC-LC stream.
  if (audioObjectType === 5 || audioObjectType === 29) {
    const extFreqIdx = readBits(4);
    if (extFreqIdx === 15) {
      readBits(24);
    }
    let coreAot = readBits(5);
    if (coreAot === 31) {
      coreAot = 32 + readBits(6);
    }
    if (coreAot >= 1 && coreAot <= 4) {
      audioObjectType = coreAot;
    } else {
      audioObjectType = 2;
    }
  }

  const adtsProfile =
    audioObjectType >= 1 && audioObjectType <= 4 ? audioObjectType - 1 : 1;

  if (channelConfig === 0 || channelConfig > 7) {
    channelConfig = mapChannelCountToAdtsConfig(fallbackChannelCount);
  }

  const channelCount =
    channelConfig === 7 ? 8 : Math.max(1, channelConfig || fallbackChannelCount);

  return {
    adtsProfile,
    adtsFreqIndex: freqIndex,
    adtsChannelConfig: channelConfig,
    sampleRate: sampleRate || fallbackSampleRate || 48000,
    channelCount,
  };
}

function parseStsdAudioConfig(
  data: Uint8Array,
  stsd: BoxSlice,
): AudioCodecConfig {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (stsd.bodyStart + 8 > stsd.end) {
    throw new Mp4ExtractionUnsupportedError('กล่อง stsd ของแทร็กเสียงไม่สมบูรณ์');
  }

  const entryCount = view.getUint32(stsd.bodyStart + 4, false);
  if (entryCount < 1) {
    throw new Mp4ExtractionUnsupportedError('ไม่พบข้อมูลโคเดกเสียงในกล่อง stsd');
  }

  const entries = iterateChildBoxes(data, stsd.bodyStart + 8, stsd.end);
  const entry = entries[0];
  if (!entry) {
    throw new Mp4ExtractionUnsupportedError('อ่านรายการโคเดกเสียงใน stsd ไม่สำเร็จ');
  }

  const codecTag = entry.type;
  const soundStart = entry.bodyStart + 8;
  if (soundStart + 20 > entry.end) {
    throw new Mp4ExtractionUnsupportedError(`โครงสร้างโคเดกเสียง ${codecTag} ไม่สมบูรณ์`);
  }

  const soundVersion = view.getUint16(soundStart, false);
  let channelCount = view.getUint16(soundStart + 8, false) || 2;
  let sampleRate = Math.floor(view.getUint32(soundStart + 16, false) / 65536) || 48000;
  let childOffset = soundStart + 20;

  if (soundVersion === 1) {
    childOffset = soundStart + 36;
  } else if (soundVersion === 2 && soundStart + 56 <= entry.end) {
    const rate64 = view.getFloat64(soundStart + 24, false);
    const ch32 = view.getUint32(soundStart + 32, false);
    if (Number.isFinite(rate64) && rate64 > 0) sampleRate = Math.round(rate64);
    if (ch32 > 0 && ch32 <= 16) channelCount = ch32;
    childOffset = soundStart + 56;
  }

  if (codecTag === 'mp4a') {
    let esdsBox: BoxSlice | null = null;
    if (childOffset + 8 <= entry.end) {
      const children = iterateChildBoxes(data, childOffset, entry.end);
      for (const child of children) {
        if (child.type === 'esds') {
          esdsBox = child;
          break;
        }
        if (child.type === 'wave') {
          // QuickTime MOV often nests esds inside wave.
          esdsBox = findBox(data, child.bodyStart, child.end, 'esds');
          if (esdsBox) break;
        }
      }
    }

    if (esdsBox) {
      const { objectTypeIndication, asc } = parseEsdsBox(
        data,
        esdsBox.bodyStart,
        esdsBox.end,
      );

      if (objectTypeIndication === 0x69 || objectTypeIndication === 0x6b) {
        return {
          kind: 'mp3',
          codecTag,
          sampleRate,
          channelCount,
          adtsProfile: 1,
          adtsFreqIndex: findAdtsFreqIndex(sampleRate),
          adtsChannelConfig: mapChannelCountToAdtsConfig(channelCount),
        };
      }

      if (
        objectTypeIndication === 0 ||
        objectTypeIndication === 0x40 ||
        objectTypeIndication === 0x66 ||
        objectTypeIndication === 0x67 ||
        objectTypeIndication === 0x68
      ) {
        if (asc && asc.byteLength >= 2) {
          const parsedAsc = parseAudioSpecificConfig(asc, sampleRate, channelCount);
          return {
            kind: 'aac',
            codecTag,
            sampleRate: parsedAsc.sampleRate,
            channelCount: parsedAsc.channelCount,
            adtsProfile: parsedAsc.adtsProfile,
            adtsFreqIndex: parsedAsc.adtsFreqIndex,
            adtsChannelConfig: parsedAsc.adtsChannelConfig,
          };
        }
      } else {
        throw new Mp4ExtractionUnsupportedError(
          `โคเดกเสียงใน mp4a (0x${objectTypeIndication.toString(16)}) ยังไม่รองรับการสตรีม`,
        );
      }
    }

    return {
      kind: 'aac',
      codecTag,
      sampleRate,
      channelCount,
      adtsProfile: 1,
      adtsFreqIndex: findAdtsFreqIndex(sampleRate),
      adtsChannelConfig: mapChannelCountToAdtsConfig(channelCount),
    };
  }

  if (codecTag === '.mp3' || codecTag === 'mp3 ') {
    return {
      kind: 'mp3',
      codecTag,
      sampleRate,
      channelCount,
      adtsProfile: 1,
      adtsFreqIndex: findAdtsFreqIndex(sampleRate),
      adtsChannelConfig: mapChannelCountToAdtsConfig(channelCount),
    };
  }

  if (codecTag === 'sowt') {
    return {
      kind: 'pcm_s16le',
      codecTag,
      sampleRate,
      channelCount,
      adtsProfile: 0,
      adtsFreqIndex: 0,
      adtsChannelConfig: 0,
    };
  }

  if (codecTag === 'twos') {
    return {
      kind: 'pcm_s16be',
      codecTag,
      sampleRate,
      channelCount,
      adtsProfile: 0,
      adtsFreqIndex: 0,
      adtsChannelConfig: 0,
    };
  }

  throw new Mp4ExtractionUnsupportedError(
    `โคเดกเสียง "${codecTag}" ยังไม่รองรับการดึงเสียงแบบสตรีมโดยตรง`,
  );
}

function parseMvhdTimescaleFromPayload(data: Uint8Array, bodyStart: number, end: number): number {
  if (bodyStart + 20 > end) return 1000;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const version = data[bodyStart];
  if (version === 1) {
    if (bodyStart + 24 > end) return 1000;
    return view.getUint32(bodyStart + 20, false) || 1000;
  }
  return view.getUint32(bodyStart + 12, false) || 1000;
}

function parseElstPresentationShift(
  data: Uint8Array,
  trakBodyStart: number,
  trakEnd: number,
  movieTimescale: number,
  mediaTimescale: number,
): number {
  const edts = findBox(data, trakBodyStart, trakEnd, 'edts');
  if (!edts) return 0;
  const elst = findBox(data, edts.bodyStart, edts.end, 'elst');
  if (!elst || elst.bodyStart + 8 > elst.end) return 0;

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const version = data[elst.bodyStart];
  const entryCount = view.getUint32(elst.bodyStart + 4, false);
  const entrySize = version === 1 ? 20 : 12;

  let pos = elst.bodyStart + 8;
  let emptyDelaySec = 0;

  for (let i = 0; i < entryCount && pos + entrySize <= elst.end; i++) {
    const segDuration =
      version === 1
        ? readUint64(view, pos)
        : view.getUint32(pos, false);
    const mediaTime =
      version === 1
        ? readInt64(view, pos + 8)
        : view.getInt32(pos + 4, false);

    if (mediaTime < 0) {
      emptyDelaySec += segDuration / movieTimescale;
    } else {
      const mediaStartSec = mediaTime / mediaTimescale;
      return emptyDelaySec - mediaStartSec;
    }

    pos += entrySize;
  }

  return 0;
}

function findSampleIndexAtMediaTickRaw(
  sttsCounts: Uint32Array,
  sttsDeltas: Uint32Array,
  totalSamples: number,
  targetTick: number,
): number {
  if (targetTick <= 0) return 0;

  let sampleCursor = 0;
  let tickCursor = 0;

  for (let i = 0; i < sttsCounts.length; i++) {
    const count = sttsCounts[i];
    const delta = sttsDeltas[i];
    const runTicks = count * delta;
    if (tickCursor + runTicks > targetTick) {
      if (delta <= 0) return Math.min(sampleCursor, totalSamples);
      const offsetInRun = Math.floor((targetTick - tickCursor) / delta);
      return Math.min(sampleCursor + offsetInRun, totalSamples);
    }
    sampleCursor += count;
    tickCursor += runTicks;
  }

  return totalSamples;
}

function findSampleIndexAtMediaTick(
  track: ParsedAudioTrack,
  targetTick: number,
): number {
  return findSampleIndexAtMediaTickRaw(
    track.sttsCounts,
    track.sttsDeltas,
    track.totalSamples,
    targetTick,
  );
}

function getSampleStartTick(
  track: ParsedAudioTrack,
  sampleIndex: number,
): number {
  if (sampleIndex <= 0) return 0;

  let remaining = Math.min(sampleIndex, track.totalSamples);
  let tickCursor = 0;

  for (let i = 0; i < track.sttsCounts.length; i++) {
    const count = track.sttsCounts[i];
    const delta = track.sttsDeltas[i];
    if (remaining <= count) {
      return tickCursor + remaining * delta;
    }
    remaining -= count;
    tickCursor += count * delta;
  }

  return tickCursor;
}

/**
 * Finds the exact MP4 chunk index span covering samples [fromSample, toSample)
 * so we only allocate TypedArrays for the selected trim range instead of all 40+ min.
 */
function locateChunkSpanForSampleRange(
  stscFirstChunks: Uint32Array,
  stscSamplesPerChunk: Uint32Array,
  totalChunks: number,
  totalSamples: number,
  fromSample: number,
  toSample: number,
): {
  firstChunkIdx: number;
  lastChunkIdxExclusive: number;
  firstChunkFirstSample: number;
} {
  const startIdx = Math.max(0, fromSample);
  const endIdx = Math.min(totalSamples, toSample);
  if (endIdx <= startIdx || totalChunks === 0 || stscFirstChunks.length === 0) {
    return {
      firstChunkIdx: 0,
      lastChunkIdxExclusive: 0,
      firstChunkFirstSample: startIdx,
    };
  }

  let sampleCursor = 0;
  let foundFirst = false;
  let firstChunkIdx = 0;
  let firstChunkFirstSample = startIdx;
  let lastChunkIdxExclusive = 0;

  const stscLen = stscFirstChunks.length;
  for (let entryIdx = 0; entryIdx < stscLen; entryIdx++) {
    const chunkStart = Math.max(0, stscFirstChunks[entryIdx] - 1);
    const nextFirstChunk =
      entryIdx + 1 < stscLen ? stscFirstChunks[entryIdx + 1] - 1 : totalChunks;
    const chunkEnd = Math.min(totalChunks, nextFirstChunk);
    const spc = stscSamplesPerChunk[entryIdx];
    const runChunks = Math.max(0, chunkEnd - chunkStart);
    const runSamples = runChunks * spc;

    if (spc <= 0 || runSamples === 0) continue;

    if (sampleCursor + runSamples <= startIdx) {
      sampleCursor += runSamples;
      continue;
    }

    if (sampleCursor >= endIdx) break;

    if (!foundFirst) {
      const offsetInRun = Math.max(0, startIdx - sampleCursor);
      const chunkOffsetInRun = Math.floor(offsetInRun / spc);
      firstChunkIdx = chunkStart + chunkOffsetInRun;
      firstChunkFirstSample = sampleCursor + chunkOffsetInRun * spc;
      foundFirst = true;
    }

    const lastSampleInRun = Math.min(endIdx, sampleCursor + runSamples);
    const endOffsetInRun = Math.max(0, lastSampleInRun - 1 - sampleCursor);
    const endChunkInRun = Math.min(
      chunkEnd - 1,
      chunkStart + Math.floor(endOffsetInRun / spc),
    );
    lastChunkIdxExclusive = Math.max(lastChunkIdxExclusive, endChunkInRun + 1);

    sampleCursor += runSamples;
  }

  if (!foundFirst) {
    return {
      firstChunkIdx: 0,
      lastChunkIdxExclusive: 0,
      firstChunkFirstSample: startIdx,
    };
  }

  return {
    firstChunkIdx,
    lastChunkIdxExclusive: Math.min(totalChunks, lastChunkIdxExclusive),
    firstChunkFirstSample,
  };
}

/**
 * Parses one audio `trak` box into compact range-sliced TypedArrays (zero per-frame JS objects).
 */
async function parseAudioTrakBox(
  data: Uint8Array,
  trakBodyStart: number,
  trakEnd: number,
  movieTimescale: number,
  range: TrimRange,
  isFragmented: boolean,
  signal?: AbortSignal,
): Promise<{ track: ParsedAudioTrack; enabled: boolean } | { unsupportedReason: string } | null> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

  const mdia = findBox(data, trakBodyStart, trakEnd, 'mdia');
  if (!mdia) return null;

  const hdlr = findBox(data, mdia.bodyStart, mdia.end, 'hdlr');
  if (!hdlr || hdlr.bodyStart + 12 > hdlr.end) return null;
  const handlerType = readFourCC(data, hdlr.bodyStart + 8);
  if (handlerType !== 'soun') return null;

  let enabled = true;
  const tkhd = findBox(data, trakBodyStart, trakEnd, 'tkhd');
  if (tkhd && tkhd.bodyStart + 4 <= tkhd.end) {
    const tkhdFlags =
      (data[tkhd.bodyStart + 1] << 16) |
      (data[tkhd.bodyStart + 2] << 8) |
      data[tkhd.bodyStart + 3];
    enabled = (tkhdFlags & 1) !== 0;
  }

  const mdhd = findBox(data, mdia.bodyStart, mdia.end, 'mdhd');
  if (!mdhd || mdhd.bodyStart + 20 > mdhd.end) return null;
  const mdhdVersion = data[mdhd.bodyStart];
  const timescale =
    mdhdVersion === 1
      ? view.getUint32(mdhd.bodyStart + 20, false)
      : view.getUint32(mdhd.bodyStart + 12, false);
  if (!timescale) return null;

  const minf = findBox(data, mdia.bodyStart, mdia.end, 'minf');
  if (!minf) return null;
  const stbl = findBox(data, minf.bodyStart, minf.end, 'stbl');
  if (!stbl) return null;

  const stsd = findBox(data, stbl.bodyStart, stbl.end, 'stsd');
  const sttsBox = findBox(data, stbl.bodyStart, stbl.end, 'stts');
  const stscBox = findBox(data, stbl.bodyStart, stbl.end, 'stsc');
  const stszBox = findBox(data, stbl.bodyStart, stbl.end, 'stsz');
  const stcoBox = findBox(data, stbl.bodyStart, stbl.end, 'stco');
  const co64Box = findBox(data, stbl.bodyStart, stbl.end, 'co64');

  if (!stsd || !sttsBox || !stscBox || !stszBox || (!stcoBox && !co64Box)) {
    return {
      unsupportedReason: isFragmented
        ? 'ไฟล์นี้เป็น Fragmented MP4 (โครงสร้าง moof/mdat แบบแบ่งท่อน) ซึ่งยังไม่รองรับการดึงเสียงแบบสตรีม'
        : 'ไม่พบตารางเสียง (stsd/stts/stsc/stsz/stco) ในไฟล์',
    };
  }

  let codec: AudioCodecConfig;
  try {
    codec = parseStsdAudioConfig(data, stsd);
  } catch (error) {
    return {
      unsupportedReason:
        error instanceof Error ? error.message : 'ไม่รองรับโคเดกเสียงในแทร็กนี้',
    };
  }

  if (
    sttsBox.bodyStart + 8 > sttsBox.end ||
    stscBox.bodyStart + 8 > stscBox.end ||
    stszBox.bodyStart + 12 > stszBox.end ||
    (co64Box && co64Box.bodyStart + 8 > co64Box.end) ||
    (!co64Box && stcoBox && stcoBox.bodyStart + 8 > stcoBox.end)
  ) {
    return {
      unsupportedReason: 'ตารางข้อมูลเสียงในไฟล์ MP4 ไม่สมบูรณ์',
    };
  }

  // Parse stts into TypedArrays (zero JS objects)
  const rawSttsCount = view.getUint32(sttsBox.bodyStart + 4, false);
  const availStts = Math.floor((sttsBox.end - (sttsBox.bodyStart + 8)) / 8);
  const safeSttsCount = Math.min(rawSttsCount, Math.max(0, availStts));
  const sttsCounts = new Uint32Array(safeSttsCount);
  const sttsDeltas = new Uint32Array(safeSttsCount);
  let sttsLen = 0;
  let totalDurationTicks = 0;
  for (let i = 0; i < safeSttsCount; i++) {
    const entryPos = sttsBox.bodyStart + 8 + i * 8;
    const count = view.getUint32(entryPos, false);
    const delta = view.getUint32(entryPos + 4, false);
    if (count > 0) {
      sttsCounts[sttsLen] = count;
      sttsDeltas[sttsLen] = delta;
      sttsLen += 1;
      totalDurationTicks += count * delta;
    }
    if (i > 0 && (i & 65535) === 0) {
      await yieldToMain(signal);
    }
  }
  const finalSttsCounts =
    sttsLen === safeSttsCount ? sttsCounts : sttsCounts.subarray(0, sttsLen);
  const finalSttsDeltas =
    sttsLen === safeSttsCount ? sttsDeltas : sttsDeltas.subarray(0, sttsLen);

  // Parse stsc into TypedArrays (zero JS objects)
  const rawStscCount = view.getUint32(stscBox.bodyStart + 4, false);
  const availStsc = Math.floor((stscBox.end - (stscBox.bodyStart + 8)) / 12);
  const safeStscCount = Math.min(rawStscCount, Math.max(0, availStsc));
  const stscFirstChunks = new Uint32Array(safeStscCount);
  const stscSamplesPerChunk = new Uint32Array(safeStscCount);
  for (let i = 0; i < safeStscCount; i++) {
    const entryPos = stscBox.bodyStart + 8 + i * 12;
    stscFirstChunks[i] = view.getUint32(entryPos, false);
    stscSamplesPerChunk[i] = view.getUint32(entryPos + 4, false);
    if (i > 0 && (i & 65535) === 0) {
      await yieldToMain(signal);
    }
  }

  // Determine totalSamples and totalChunks without copying unused entries
  const fixedSampleSize = view.getUint32(stszBox.bodyStart + 4, false);
  const rawTotalSamples = view.getUint32(stszBox.bodyStart + 8, false);
  const availStsz =
    fixedSampleSize === 0
      ? Math.max(0, Math.floor((stszBox.end - (stszBox.bodyStart + 12)) / 4))
      : rawTotalSamples;
  const totalSamples =
    fixedSampleSize === 0 ? Math.min(rawTotalSamples, availStsz) : rawTotalSamples;

  let totalChunks = 0;
  if (co64Box) {
    const count = view.getUint32(co64Box.bodyStart + 4, false);
    const available = Math.max(0, Math.floor((co64Box.end - (co64Box.bodyStart + 8)) / 8));
    totalChunks = Math.min(count, available);
  } else if (stcoBox) {
    const count = view.getUint32(stcoBox.bodyStart + 4, false);
    const available = Math.max(0, Math.floor((stcoBox.end - (stcoBox.bodyStart + 8)) / 4));
    totalChunks = Math.min(count, available);
  }

  if (totalSamples === 0 || totalChunks === 0 || stscFirstChunks.length === 0 || sttsLen === 0) {
    return {
      unsupportedReason:
        'ไฟล์นี้เป็น Fragmented MP4 (โครงสร้าง moof/mdat ไม่มีตารางตำแหน่งเสียงแบบมาตรฐาน)',
    };
  }

  const presentationShiftSec = parseElstPresentationShift(
    data,
    trakBodyStart,
    trakEnd,
    movieTimescale,
    timescale,
  );

  // Detect hybrid Fragmented MP4 whose moov only holds a short initial segment.
  const moovEndPresentationSec = totalDurationTicks / timescale + presentationShiftSec;
  if (isFragmented && moovEndPresentationSec < range.end - 1) {
    return {
      unsupportedReason:
        'ไฟล์นี้เป็น Fragmented MP4 (เสียงส่วนใหญ่เก็บอยู่ในกล่อง moof/mdat) ซึ่งยังไม่รองรับการดึงเสียงแบบสตรีม',
    };
  }

  // Slice ONLY the sampleSizes & chunkOffsets required for [range.start, range.end]
  const globalMediaStartSec = range.start - presentationShiftSec;
  const globalMediaEndSec = range.end - presentationShiftSec;

  let chunkOffsetBase = 0;
  let chunkOffsets = new Float64Array(0);
  let sampleSizeBase = 0;
  let sampleSizes: Uint32Array | null = null;

  if (globalMediaEndSec > 0) {
    const globalStartTick = Math.max(0, Math.floor(globalMediaStartSec * timescale));
    const globalEndTick = Math.max(
      globalStartTick + 1,
      Math.ceil(globalMediaEndSec * timescale),
    );
    const globalS0 = findSampleIndexAtMediaTickRaw(
      finalSttsCounts,
      finalSttsDeltas,
      totalSamples,
      globalStartTick,
    );
    const globalS1 = findSampleIndexAtMediaTickRaw(
      finalSttsCounts,
      finalSttsDeltas,
      totalSamples,
      globalEndTick,
    );

    // Extra small margin for AAC preroll (2 samples) & floating-point window boundaries.
    const globalFetchStart = Math.max(0, globalS0 - 4);
    const globalFetchEnd = Math.min(totalSamples, globalS1 + 3);

    if (globalFetchEnd > globalFetchStart) {
      const span = locateChunkSpanForSampleRange(
        stscFirstChunks,
        stscSamplesPerChunk,
        totalChunks,
        totalSamples,
        globalFetchStart,
        globalFetchEnd,
      );

      const neededChunks = Math.max(0, span.lastChunkIdxExclusive - span.firstChunkIdx);
      chunkOffsetBase = span.firstChunkIdx;
      chunkOffsets = new Float64Array(neededChunks);

      if (co64Box) {
        const basePos = co64Box.bodyStart + 8;
        for (let i = 0; i < neededChunks; i++) {
          const chunkIdx = chunkOffsetBase + i;
          chunkOffsets[i] = readUint64(view, basePos + chunkIdx * 8);
          if (i > 0 && (i & 65535) === 0) {
            await yieldToMain(signal);
          }
        }
      } else if (stcoBox) {
        const basePos = stcoBox.bodyStart + 8;
        for (let i = 0; i < neededChunks; i++) {
          const chunkIdx = chunkOffsetBase + i;
          chunkOffsets[i] = view.getUint32(basePos + chunkIdx * 4, false);
          if (i > 0 && (i & 65535) === 0) {
            await yieldToMain(signal);
          }
        }
      }

      if (fixedSampleSize === 0) {
        sampleSizeBase = Math.max(0, Math.min(totalSamples, span.firstChunkFirstSample));
        const neededSamples = Math.max(0, globalFetchEnd - sampleSizeBase);
        sampleSizes = new Uint32Array(neededSamples);
        const basePos = stszBox.bodyStart + 12;
        for (let i = 0; i < neededSamples; i++) {
          const sampleIdx = sampleSizeBase + i;
          sampleSizes[i] = view.getUint32(basePos + sampleIdx * 4, false);
          if (i > 0 && (i & 65535) === 0) {
            await yieldToMain(signal);
          }
        }
      }
    }
  }

  return {
    enabled,
    track: {
      timescale,
      totalSamples,
      totalChunks,
      totalDurationTicks,
      presentationShiftSec,
      codec,
      sttsCounts: finalSttsCounts,
      sttsDeltas: finalSttsDeltas,
      stscFirstChunks,
      stscSamplesPerChunk,
      fixedSampleSize,
      sampleSizeBase,
      sampleSizes,
      chunkOffsetBase,
      chunkOffsets,
    },
  };
}

/**
 * Parses the audio track from moov. For normal moov (<= 8 MB), reads moov in one
 * slice and releases it immediately. For unusually large moov (> 8 MB, mostly video tables),
 * stream-walks moov child headers via 16-byte slices to skip giant video traks and read
 * ONLY the small audio trak.
 */
async function loadAudioTrackFromMoov(
  file: File,
  moov: { bodyStart: number; payloadSize: number; sawMoof: boolean },
  range: TrimRange,
  onProgress?: ProgressCallback,
  signal?: AbortSignal,
): Promise<ParsedAudioTrack> {
  if (moov.payloadSize <= MOOV_FULL_READ_LIMIT) {
    reportProgress(onProgress, 5, 'กำลังวิเคราะห์ตารางเสียง (moov)...');
    let moovData: Uint8Array | null = await readFileSlice(
      file,
      moov.bodyStart,
      moov.payloadSize,
      signal,
    );

    const moovEnd = moovData.byteLength;
    const mvhd = findBox(moovData, 0, moovEnd, 'mvhd');
    const movieTimescale = mvhd
      ? parseMvhdTimescaleFromPayload(moovData, mvhd.bodyStart, mvhd.end)
      : 1000;
    const topChildren = iterateChildBoxes(moovData, 0, moovEnd);
    const hasMvex = topChildren.some(box => box.type === 'mvex');
    const isFragmented = moov.sawMoof || hasMvex;

    let lastUnsupportedReason: string | null = null;
    let bestTrack: { track: ParsedAudioTrack; enabled: boolean } | null = null;

    for (const box of topChildren) {
      if (box.type !== 'trak') continue;
      const parsed = await parseAudioTrakBox(
        moovData,
        box.bodyStart,
        box.end,
        movieTimescale,
        range,
        isFragmented,
        signal,
      );
      if (!parsed) continue;
      if ('unsupportedReason' in parsed) {
        lastUnsupportedReason = parsed.unsupportedReason;
        continue;
      }
      if (!bestTrack || (!bestTrack.enabled && parsed.enabled)) {
        bestTrack = parsed;
      }
      if (parsed.enabled) break;
    }

    // Release moov buffer immediately so Safari GC can reclaim it before audio decoding.
    moovData = null;
    await yieldToMain(signal);

    if (!bestTrack) {
      throw new Mp4ExtractionUnsupportedError(
        lastUnsupportedReason || 'ไม่พบแทร็กเสียงที่รองรับในไฟล์วิดีโอนี้',
      );
    }

    return bestTrack.track;
  }

  // Large moov (> 8 MB): stream-walk moov children via 16-byte header reads
  // so huge video sample tables are never loaded into Safari RAM.
  reportProgress(onProgress, 5, 'กำลังสแกนแทร็กเสียงจากหัวไฟล์ขนาดใหญ่...');

  const moovEnd = moov.bodyStart + moov.payloadSize;
  const moovChildren = await listFileChildBoxes(file, moov.bodyStart, moovEnd, 256, signal);

  let movieTimescale = 1000;
  let hasMvex = false;
  const trakBoxes: BoxSlice[] = [];

  for (const child of moovChildren) {
    if (child.type === 'mvex') {
      hasMvex = true;
    } else if (child.type === 'mvhd') {
      const len = Math.min(256, child.end - child.bodyStart);
      if (len >= 20) {
        const mvhdData = await readFileSlice(file, child.bodyStart, len, signal);
        movieTimescale = parseMvhdTimescaleFromPayload(mvhdData, 0, mvhdData.byteLength);
      }
    } else if (child.type === 'trak') {
      trakBoxes.push(child);
    }
  }

  const isFragmented = moov.sawMoof || hasMvex;
  let lastUnsupportedReason: string | null = null;
  let bestTrack: { track: ParsedAudioTrack; enabled: boolean } | null = null;

  for (const trak of trakBoxes) {
    throwIfAborted(signal);

    // Probe mdia -> hdlr with 16-byte header reads BEFORE reading trak payload.
    const trakChildren = await listFileChildBoxes(file, trak.bodyStart, trak.end, 64, signal);
    const mdia = trakChildren.find(box => box.type === 'mdia');
    if (!mdia) continue;

    const mdiaChildren = await listFileChildBoxes(file, mdia.bodyStart, mdia.end, 32, signal);
    const hdlr = mdiaChildren.find(box => box.type === 'hdlr');
    if (!hdlr || hdlr.end - hdlr.bodyStart < 12) continue;

    const hdlrHeader = await readFileSlice(file, hdlr.bodyStart, 12, signal);
    if (hdlrHeader.byteLength < 12 || readFourCC(hdlrHeader, 8) !== 'soun') {
      continue;
    }

    const trakPayloadSize = trak.end - trak.bodyStart;
    if (trakPayloadSize > MAX_AUDIO_TRAK_BYTES) {
      lastUnsupportedReason = 'ตารางแทร็กเสียงในไฟล์นี้มีขนาดใหญ่เกินขีดจำกัดที่ปลอดภัยของหน่วยความจำ';
      continue;
    }

    let trakData: Uint8Array | null = await readFileSlice(
      file,
      trak.bodyStart,
      trakPayloadSize,
      signal,
    );
    const parsed = await parseAudioTrakBox(
      trakData,
      0,
      trakData.byteLength,
      movieTimescale,
      range,
      isFragmented,
      signal,
    );
    trakData = null;
    await yieldToMain(signal);

    if (!parsed) continue;
    if ('unsupportedReason' in parsed) {
      lastUnsupportedReason = parsed.unsupportedReason;
      continue;
    }
    if (!bestTrack || (!bestTrack.enabled && parsed.enabled)) {
      bestTrack = parsed;
    }
    if (parsed.enabled) break;
  }

  if (!bestTrack) {
    throw new Mp4ExtractionUnsupportedError(
      lastUnsupportedReason || 'ไม่พบแทร็กเสียงที่รองรับในไฟล์วิดีโอนี้',
    );
  }

  return bestTrack.track;
}

function getSampleSize(track: ParsedAudioTrack, sampleIndex: number): number {
  if (track.fixedSampleSize > 0) return track.fixedSampleSize;
  if (!track.sampleSizes) return 0;
  const localIdx = sampleIndex - track.sampleSizeBase;
  if (localIdx < 0 || localIdx >= track.sampleSizes.length) return 0;
  return track.sampleSizes[localIdx];
}

function getChunkOffset(track: ParsedAudioTrack, chunkIdx: number): number {
  const localIdx = chunkIdx - track.chunkOffsetBase;
  if (localIdx < 0 || localIdx >= track.chunkOffsets.length) return -1;
  return track.chunkOffsets[localIdx];
}

/**
 * Builds a compact TypedArray plan of MP4 audio chunks covering [fromSample, toSample).
 * Zero per-sample JS object allocations; all sample bytes inside an MP4 chunk are contiguous.
 */
function buildWindowAudioChunkPlan(
  track: ParsedAudioTrack,
  fromSample: number,
  toSample: number,
): WindowChunkPlan {
  const startIdx = Math.max(0, fromSample);
  const endIdx = Math.min(track.totalSamples, toSample);

  let capacity = 64;
  let fileStarts = new Float64Array(capacity);
  let byteLengths = new Uint32Array(capacity);
  let sampleStarts = new Uint32Array(capacity);
  let sampleEnds = new Uint32Array(capacity);
  let count = 0;
  let totalOutputBytes = 0;

  if (endIdx <= startIdx || track.chunkOffsets.length === 0) {
    return { count: 0, fileStarts, byteLengths, sampleStarts, sampleEnds, totalOutputBytes: 0 };
  }

  const isAac = track.codec.kind === 'aac';
  const isPcm = track.codec.kind === 'pcm_s16le' || track.codec.kind === 'pcm_s16be';
  const pcmFrameBytes = Math.max(1, track.codec.channelCount) * 2;
  const fixedBytes =
    isPcm && track.fixedSampleSize <= 1 ? pcmFrameBytes : track.fixedSampleSize;

  const stscLen = track.stscFirstChunks.length;
  const totalChunks = track.totalChunks;
  let sampleCursor = 0;

  function ensureCapacity(): void {
    if (count < capacity) return;
    capacity *= 2;
    const nextFileStarts = new Float64Array(capacity);
    nextFileStarts.set(fileStarts);
    fileStarts = nextFileStarts;

    const nextByteLengths = new Uint32Array(capacity);
    nextByteLengths.set(byteLengths);
    byteLengths = nextByteLengths;

    const nextSampleStarts = new Uint32Array(capacity);
    nextSampleStarts.set(sampleStarts);
    sampleStarts = nextSampleStarts;

    const nextSampleEnds = new Uint32Array(capacity);
    nextSampleEnds.set(sampleEnds);
    sampleEnds = nextSampleEnds;
  }

  for (let entryIdx = 0; entryIdx < stscLen; entryIdx++) {
    const chunkStart = Math.max(0, track.stscFirstChunks[entryIdx] - 1);
    const nextFirstChunk =
      entryIdx + 1 < stscLen ? track.stscFirstChunks[entryIdx + 1] - 1 : totalChunks;
    const chunkEnd = Math.min(totalChunks, nextFirstChunk);
    const spc = track.stscSamplesPerChunk[entryIdx];
    const runChunks = Math.max(0, chunkEnd - chunkStart);
    const runSamples = runChunks * spc;

    if (spc <= 0 || runSamples === 0) continue;

    if (sampleCursor + runSamples <= startIdx) {
      sampleCursor += runSamples;
      continue;
    }

    if (sampleCursor >= endIdx) break;

    const firstSampleOffsetInRun = Math.max(0, startIdx - sampleCursor);
    const firstChunkOffsetInRun = Math.floor(firstSampleOffsetInRun / spc);
    let chunkIdx = chunkStart + firstChunkOffsetInRun;
    let chunkFirstSample = sampleCursor + firstChunkOffsetInRun * spc;

    while (chunkIdx < chunkEnd && chunkFirstSample < endIdx) {
      const chunkOffset = getChunkOffset(track, chunkIdx);
      const chunkLastSample = Math.min(track.totalSamples, chunkFirstSample + spc);

      if (chunkOffset >= 0) {
        const takeStart = Math.max(startIdx, chunkFirstSample);
        const takeEnd = Math.min(endIdx, chunkLastSample);

        if (takeEnd > takeStart) {
          let skipBytes = 0;
          let takeBytes = 0;

          if (fixedBytes > 0) {
            skipBytes = (takeStart - chunkFirstSample) * fixedBytes;
            takeBytes = (takeEnd - takeStart) * fixedBytes;
            if (isAac) {
              if (fixedBytes + 7 <= 8191) {
                totalOutputBytes += (takeEnd - takeStart) * (7 + fixedBytes);
              }
            } else {
              totalOutputBytes += takeBytes;
            }
          } else {
            for (let s = chunkFirstSample; s < takeStart; s++) {
              skipBytes += getSampleSize(track, s);
            }
            for (let s = takeStart; s < takeEnd; s++) {
              const sz = getSampleSize(track, s);
              takeBytes += sz;
              if (isAac) {
                if (sz > 0 && sz + 7 <= 8191) {
                  totalOutputBytes += 7 + sz;
                }
              } else {
                totalOutputBytes += sz;
              }
            }
          }

          if (takeBytes > 0) {
            ensureCapacity();
            fileStarts[count] = chunkOffset + skipBytes;
            byteLengths[count] = takeBytes;
            sampleStarts[count] = takeStart;
            sampleEnds[count] = takeEnd;
            count += 1;
          }
        }
      }

      chunkIdx += 1;
      chunkFirstSample += spc;
    }

    sampleCursor += runSamples;
  }

  return {
    count,
    fileStarts,
    byteLengths,
    sampleStarts,
    sampleEnds,
    totalOutputBytes,
  };
}

/**
 * Reads audio bytes chunk-by-chunk (coalescing ONLY adjacent audio chunks with
 * gap <= 4 KB, max 1 MB per slice), copies each frame directly into a single
 * compact window buffer (wrapping AAC frames with 7-byte ADTS headers inline),
 * releases every temporary slice immediately, and yields periodically to Safari UI.
 */
async function readWindowAudioStreamBuffer(
  file: File,
  track: ParsedAudioTrack,
  plan: WindowChunkPlan,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (plan.count === 0 || plan.totalOutputBytes === 0) {
    return new Uint8Array(0);
  }

  const out = new Uint8Array(plan.totalOutputBytes);
  const isAac = track.codec.kind === 'aac';
  const profile = track.codec.adtsProfile & 0x03;
  const freqIndex = track.codec.adtsFreqIndex & 0x0f;
  const chanConfig = track.codec.adtsChannelConfig & 0x07;
  const fixedSize = track.fixedSampleSize;

  let outPos = 0;
  let groupStart = 0;
  let sliceCounter = 0;

  while (groupStart < plan.count) {
    throwIfAborted(signal);

    const groupFileStart = plan.fileStarts[groupStart];
    let groupFileEnd = groupFileStart + plan.byteLengths[groupStart];
    let groupEnd = groupStart + 1;

    while (groupEnd < plan.count) {
      const nextStart = plan.fileStarts[groupEnd];
      const nextEnd = nextStart + plan.byteLengths[groupEnd];
      const gap = nextStart - groupFileEnd;
      if (
        nextStart >= groupFileStart &&
        gap >= 0 &&
        gap <= MAX_COALESCE_GAP_BYTES &&
        nextEnd - groupFileStart <= MAX_COALESCE_READ_BYTES
      ) {
        if (nextEnd > groupFileEnd) groupFileEnd = nextEnd;
        groupEnd += 1;
      } else {
        break;
      }
    }

    const totalLen = groupFileEnd - groupFileStart;
    let sliceBytes: Uint8Array | null =
      totalLen > 0
        ? await readFileSlice(file, groupFileStart, totalLen, signal)
        : null;

    if (sliceBytes && sliceBytes.byteLength > 0) {
      const sliceLen = sliceBytes.byteLength;

      for (let c = groupStart; c < groupEnd; c++) {
        let rel = plan.fileStarts[c] - groupFileStart;
        const chunkLen = plan.byteLengths[c];

        if (isAac) {
          const sStart = plan.sampleStarts[c];
          const sEnd = plan.sampleEnds[c];
          for (let s = sStart; s < sEnd; s++) {
            const rawLen = fixedSize > 0 ? fixedSize : getSampleSize(track, s);
            if (
              rawLen > 0 &&
              rawLen + 7 <= 8191 &&
              rel >= 0 &&
              rel + rawLen <= sliceLen &&
              outPos + 7 + rawLen <= out.byteLength
            ) {
              const frameLength = 7 + rawLen;
              out[outPos] = 0xff;
              out[outPos + 1] = 0xf1; // MPEG-4, layer 0, no CRC
              out[outPos + 2] =
                ((profile & 0x03) << 6) |
                ((freqIndex & 0x0f) << 2) |
                ((chanConfig >> 2) & 0x01);
              out[outPos + 3] =
                ((chanConfig & 0x03) << 6) | ((frameLength >> 11) & 0x03);
              out[outPos + 4] = (frameLength >> 3) & 0xff;
              out[outPos + 5] = ((frameLength & 0x07) << 5) | 0x1f;
              out[outPos + 6] = 0xfc;
              out.set(sliceBytes.subarray(rel, rel + rawLen), outPos + 7);
              outPos += frameLength;
            }
            rel += rawLen;
          }
        } else {
          if (rel >= 0 && chunkLen > 0) {
            const copyEnd = Math.min(sliceLen, rel + chunkLen);
            const copyLen = Math.min(copyEnd - rel, out.byteLength - outPos);
            if (copyLen > 0) {
              out.set(sliceBytes.subarray(rel, rel + copyLen), outPos);
              outPos += copyLen;
            }
          }
        }
      }
    }

    // Drop the temporary slice immediately so nothing pins its ArrayBuffer.
    sliceBytes = null;
    sliceCounter += 1;
    groupStart = groupEnd;

    if (sliceCounter % SLICE_YIELD_INTERVAL === 0) {
      await yieldToMain(signal);
    }
  }

  return outPos === out.byteLength ? out : out.slice(0, outPos);
}

function createAudioContext(): AudioContext {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!AudioCtx) {
    throw new Mp4ExtractionUnsupportedError('เบราว์เซอร์นี้ไม่รองรับ Web Audio API');
  }
  return new AudioCtx();
}

function decodeAudioCompat(
  audioCtx: AudioContext,
  buffer: ArrayBuffer,
): Promise<AudioBuffer> {
  return new Promise<AudioBuffer>((resolve, reject) => {
    let settled = false;
    const onSuccess = (decoded: AudioBuffer) => {
      if (settled) return;
      settled = true;
      resolve(decoded);
    };
    const onError = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(
        err instanceof Error
          ? err
          : new Error('ถอดรหัสเสียงด้วย AudioContext ไม่สำเร็จ'),
      );
    };

    try {
      const maybePromise = audioCtx.decodeAudioData(buffer, onSuccess, onError);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(onSuccess, onError);
      }
    } catch (error) {
      onError(error);
    }
  });
}

/**
 * Pure-JS downmix + resampling into a pre-allocated Mono 16 kHz Int16Array.
 * Avoids OfflineAudioContext (prevents Safari WebKit memory leaks) and allocates zero heap buffers.
 */
function downsampleMonoFloatToInt16Into(
  channels: Float32Array[],
  srcSampleRate: number,
  trimStartSec: number,
  out: Int16Array,
  outOffset: number,
  targetSamples: number,
  leadingSilenceSamples = 0,
): void {
  const numChannels = channels.length;
  if (numChannels === 0 || targetSamples <= 0) return;

  const srcLen = channels[0].length;
  if (srcLen === 0) return;

  const maxWritable = Math.min(targetSamples, out.length - outOffset);
  if (maxWritable <= 0) return;

  const startLocal = Math.min(maxWritable, Math.max(0, leadingSilenceSamples));
  const ratio = srcSampleRate / TARGET_SAMPLE_RATE;
  const srcOffset = Math.max(0, trimStartSec * srcSampleRate);

  if (ratio >= 1) {
    // Anti-aliased box-filter downsampling (fast unrolled paths for mono & stereo)
    if (numChannels === 1) {
      const ch0 = channels[0];
      for (let i = startLocal; i < maxWritable; i++) {
        const start = srcOffset + (i - startLocal) * ratio;
        if (start >= srcLen) break;
        const end = start + ratio < srcLen ? start + ratio : srcLen;
        const firstIdx = Math.floor(start);
        const lastIdx = Math.min(srcLen - 1, Math.floor(end));

        let sum = 0;
        let weightSum = 0;
        for (let s = firstIdx; s <= lastIdx; s++) {
          const wStart = start > s ? start : s;
          const wEnd = end < s + 1 ? end : s + 1;
          const weight = wEnd - wStart;
          if (weight > 0) {
            sum += ch0[s] * weight;
            weightSum += weight;
          }
        }

        const value = weightSum > 0 ? sum / weightSum : 0;
        const clamped = value < -1 ? -1 : value > 1 ? 1 : value;
        out[outOffset + i] =
          clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      }
    } else if (numChannels === 2) {
      const ch0 = channels[0];
      const ch1 = channels[1];
      for (let i = startLocal; i < maxWritable; i++) {
        const start = srcOffset + (i - startLocal) * ratio;
        if (start >= srcLen) break;
        const end = start + ratio < srcLen ? start + ratio : srcLen;
        const firstIdx = Math.floor(start);
        const lastIdx = Math.min(srcLen - 1, Math.floor(end));

        let sum = 0;
        let weightSum = 0;
        for (let s = firstIdx; s <= lastIdx; s++) {
          const wStart = start > s ? start : s;
          const wEnd = end < s + 1 ? end : s + 1;
          const weight = wEnd - wStart;
          if (weight > 0) {
            sum += (ch0[s] + ch1[s]) * 0.5 * weight;
            weightSum += weight;
          }
        }

        const value = weightSum > 0 ? sum / weightSum : 0;
        const clamped = value < -1 ? -1 : value > 1 ? 1 : value;
        out[outOffset + i] =
          clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      }
    } else {
      const invChannels = 1 / numChannels;
      for (let i = startLocal; i < maxWritable; i++) {
        const start = srcOffset + (i - startLocal) * ratio;
        if (start >= srcLen) break;
        const end = start + ratio < srcLen ? start + ratio : srcLen;
        const firstIdx = Math.floor(start);
        const lastIdx = Math.min(srcLen - 1, Math.floor(end));

        let sum = 0;
        let weightSum = 0;
        for (let s = firstIdx; s <= lastIdx; s++) {
          const wStart = start > s ? start : s;
          const wEnd = end < s + 1 ? end : s + 1;
          const weight = wEnd - wStart;
          if (weight <= 0) continue;

          let sampleMono = 0;
          for (let c = 0; c < numChannels; c++) {
            sampleMono += channels[c][s];
          }
          sum += sampleMono * invChannels * weight;
          weightSum += weight;
        }

        const value = weightSum > 0 ? sum / weightSum : 0;
        const clamped = value < -1 ? -1 : value > 1 ? 1 : value;
        out[outOffset + i] =
          clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      }
    }
  } else {
    // Linear interpolation upsampling
    const invChannels = 1 / numChannels;
    for (let i = startLocal; i < maxWritable; i++) {
      const pos = srcOffset + (i - startLocal) * ratio;
      if (pos >= srcLen) break;
      const idx0 = Math.floor(pos);
      const idx1 = Math.min(srcLen - 1, idx0 + 1);
      const frac = pos - idx0;

      let v0 = 0;
      let v1 = 0;
      for (let c = 0; c < numChannels; c++) {
        v0 += channels[c][idx0];
        v1 += channels[c][idx1];
      }
      const value = (v0 * (1 - frac) + v1 * frac) * invChannels;
      const clamped = value < -1 ? -1 : value > 1 ? 1 : value;
      out[outOffset + i] =
        clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
  }
}

function decodePcmBytesIntoMono16k(
  bytes: Uint8Array,
  codec: AudioCodecConfig,
  trimStartSec: number,
  out: Int16Array,
  outOffset: number,
  targetSamples: number,
  leadingSilenceSamples: number,
): void {
  const numChannels = Math.max(1, codec.channelCount);
  const frameBytes = numChannels * 2;
  const totalFrames = Math.floor(bytes.byteLength / frameBytes);
  if (totalFrames === 0) return;

  const littleEndian = codec.kind === 'pcm_s16le';
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const invChannels = 1 / numChannels;

  let mono: Float32Array | null = new Float32Array(totalFrames);
  for (let f = 0; f < totalFrames; f++) {
    let sum = 0;
    const base = f * frameBytes;
    for (let c = 0; c < numChannels; c++) {
      sum += view.getInt16(base + c * 2, littleEndian) / 32768;
    }
    mono[f] = sum * invChannels;
  }

  downsampleMonoFloatToInt16Into(
    [mono],
    codec.sampleRate,
    trimStartSec,
    out,
    outOffset,
    targetSamples,
    leadingSilenceSamples,
  );
  mono = null;
}

function buildWavHeader(pcmByteLength: number): ArrayBuffer {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + pcmByteLength, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, TARGET_SAMPLE_RATE, true); // 16 kHz
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, pcmByteLength, true);

  return header;
}

/**
 * Extracts audio from an MP4/M4V/MOV file (including 5 GB+ 64-bit co64 files)
 * over [range.start, range.end] using chunk-level streaming file.slice() reads,
 * short 10–12s decode windows, pre-allocated Mono 16 kHz Int16Array buffers,
 * and regular event-loop yields so Safari on iPadOS never freezes or OOM crashes.
 */
export async function extractMp4AudioChunksStreaming(
  file: File,
  range: TrimRange,
  onProgress?: ProgressCallback,
  signal?: AbortSignal,
): Promise<AudioChunk[]> {
  throwIfAborted(signal);

  const totalDuration = Math.max(0.1, range.end - range.start);
  const effectiveRange: TrimRange = {
    start: range.start,
    end: range.start + totalDuration,
  };
  reportProgress(onProgress, 2, 'กำลังอ่านหัวไฟล์ MP4...');
  await yieldToMain(signal);

  // 1. Locate moov via 16-byte header reads (skips mdat completely) and parse ONLY the audio track.
  const moovLoc = await locateMoovBox(file, signal);
  const track = await loadAudioTrackFromMoov(file, moovLoc, effectiveRange, onProgress, signal);

  reportProgress(onProgress, 8, 'กำลังคำนวณช่วงเสียงที่เลือก...');
  await yieldToMain(signal);

  const decodeWindowSec =
    track.codec.channelCount > 2
      ? DECODE_WINDOW_SECONDS_MULTICHANNEL
      : DECODE_WINDOW_SECONDS_STEREO;

  const totalWavChunks = Math.max(1, Math.ceil(totalDuration / WAV_CHUNK_MAX_SECONDS));

  // Pre-calculate exact window count for granular progress reporting.
  let totalWindows = 0;
  for (let wavIdx = 0; wavIdx < totalWavChunks; wavIdx++) {
    const chunkLocalStart = wavIdx * WAV_CHUNK_MAX_SECONDS;
    const chunkDurationSec = Math.min(
      WAV_CHUNK_MAX_SECONDS,
      totalDuration - chunkLocalStart,
    );
    totalWindows += Math.max(1, Math.ceil((chunkDurationSec - 1e-4) / decodeWindowSec));
  }

  const needsWebAudio = track.codec.kind === 'aac' || track.codec.kind === 'mp3';
  const audioCtx = needsWebAudio ? createAudioContext() : null;
  const outputChunks: AudioChunk[] = [];

  try {
    let processedDuration = 0;
    let currentWindow = 0;

    for (let wavIdx = 0; wavIdx < totalWavChunks; wavIdx++) {
      throwIfAborted(signal);

      const chunkLocalStart = wavIdx * WAV_CHUNK_MAX_SECONDS;
      const chunkStartSec = range.start + chunkLocalStart;
      const chunkDurationSec = Math.min(
        WAV_CHUNK_MAX_SECONDS,
        totalDuration - chunkLocalStart,
      );
      const chunkEndSec = chunkStartSec + chunkDurationSec;

      const totalTargetSamplesInChunk = Math.max(
        1,
        Math.round(chunkDurationSec * TARGET_SAMPLE_RATE),
      );

      // Pre-allocate ONE contiguous Int16Array per WAV chunk (zero-initialized for silence).
      const chunkPcm = new Int16Array(totalTargetSamplesInChunk);
      let emittedSamplesInChunk = 0;

      let winStart = chunkStartSec;
      while (winStart < chunkEndSec - 1e-4) {
        throwIfAborted(signal);
        currentWindow += 1;

        const winEnd = Math.min(chunkEndSec, winStart + decodeWindowSec);
        const isLastWindow = winEnd >= chunkEndSec - 1e-4;
        const winTargetSamples = isLastWindow
          ? Math.max(1, totalTargetSamplesInChunk - emittedSamplesInChunk)
          : Math.max(
              1,
              Math.round((winEnd - chunkStartSec) * TARGET_SAMPLE_RATE) -
                emittedSamplesInChunk,
            );

        const basePct = 10 + (processedDuration / totalDuration) * 84;
        reportProgress(
          onProgress,
          basePct,
          `กำลังดึงเสียงท่อนที่ ${currentWindow}/${totalWindows}...`,
        );

        // Convert presentation timestamps to track media ticks (accounting for elst)
        const mediaStartSec = winStart - track.presentationShiftSec;
        const mediaEndSec = winEnd - track.presentationShiftSec;
        const startTick = Math.max(0, Math.floor(mediaStartSec * track.timescale));
        const endTick = Math.max(startTick + 1, Math.ceil(mediaEndSec * track.timescale));

        const s0 = findSampleIndexAtMediaTick(track, startTick);
        let s1 = findSampleIndexAtMediaTick(track, endTick);
        if (s1 < track.totalSamples) s1 += 1; // include boundary sample covering endTick

        if (mediaEndSec <= 0 || s0 >= track.totalSamples || s1 <= s0) {
          // Pre-allocated chunkPcm is already zero-filled (silence).
          emittedSamplesInChunk += winTargetSamples;
        } else {
          // Add up to 2 preroll samples for clean AAC MDCT overlap initialization.
          const prerollCount = track.codec.kind === 'aac' ? Math.min(2, s0) : 0;
          const fetchStart = s0 - prerollCount;

          const plan = buildWindowAudioChunkPlan(track, fetchStart, s1);
          let windowStream: Uint8Array | null = await readWindowAudioStreamBuffer(
            file,
            track,
            plan,
            signal,
          );

          const fetchStartMediaSec =
            getSampleStartTick(track, fetchStart) / track.timescale;
          const fetchStartPresSec =
            fetchStartMediaSec + track.presentationShiftSec;
          const trimStartSec = Math.max(0, winStart - fetchStartPresSec);
          const leadingSilenceSamples = Math.max(
            0,
            Math.round((fetchStartPresSec - winStart) * TARGET_SAMPLE_RATE),
          );

          if (windowStream.byteLength > 0) {
            if (audioCtx && (track.codec.kind === 'aac' || track.codec.kind === 'mp3')) {
              let encodedBuffer: ArrayBuffer | null =
                windowStream.byteOffset === 0 &&
                windowStream.byteLength === windowStream.buffer.byteLength
                  ? (windowStream.buffer as ArrayBuffer)
                  : (windowStream.slice().buffer as ArrayBuffer);
              windowStream = null;

              let decoded: AudioBuffer | null = await decodeAudioCompat(
                audioCtx,
                encodedBuffer,
              );
              encodedBuffer = null;

              const channels: Float32Array[] = [];
              for (let c = 0; c < decoded.numberOfChannels; c++) {
                channels.push(decoded.getChannelData(c));
              }

              downsampleMonoFloatToInt16Into(
                channels,
                decoded.sampleRate,
                trimStartSec,
                chunkPcm,
                emittedSamplesInChunk,
                winTargetSamples,
                leadingSilenceSamples,
              );

              channels.length = 0;
              decoded = null;
            } else {
              decodePcmBytesIntoMono16k(
                windowStream,
                track.codec,
                trimStartSec,
                chunkPcm,
                emittedSamplesInChunk,
                winTargetSamples,
                leadingSilenceSamples,
              );
              windowStream = null;
            }
          } else {
            windowStream = null;
          }

          emittedSamplesInChunk += winTargetSamples;
        }

        processedDuration += winEnd - winStart;
        const pct = 10 + (processedDuration / totalDuration) * 86;
        reportProgress(
          onProgress,
          pct,
          totalWavChunks > 1
            ? `กำลังดึงเสียงท่อนที่ ${currentWindow}/${totalWindows} (ส่วนที่ ${wavIdx + 1}/${totalWavChunks}) · 16 kHz Mono`
            : `กำลังดึงเสียงท่อนที่ ${currentWindow}/${totalWindows} · 16 kHz Mono`,
        );

        winStart = winEnd;

        // Yield after every 10–12s window so Safari repaints progress and GC frees AudioBuffer.
        await yieldToMain(signal);
      }

      if (chunkPcm.byteLength === 0) {
        throw new Error('ไม่พบข้อมูลเสียงในช่วงเวลาที่เลือก');
      }

      reportProgress(
        onProgress,
        96,
        totalWavChunks > 1
          ? `กำลังประกอบไฟล์เสียง WAV ส่วนที่ ${wavIdx + 1}/${totalWavChunks}...`
          : 'กำลังประกอบไฟล์เสียง WAV...',
      );
      await yieldToMain(signal);

      const wavHeader = buildWavHeader(chunkPcm.byteLength);
      const blob = new Blob([wavHeader, chunkPcm.buffer as ArrayBuffer], {
        type: 'audio/wav',
      });

      outputChunks.push({
        blob,
        filename: `audio_${String(wavIdx + 1).padStart(3, '0')}.wav`,
        offsetSeconds: chunkStartSec,
        durationSeconds: chunkDurationSec,
        index: wavIdx,
        total: totalWavChunks,
      });
    }

    reportProgress(
      onProgress,
      100,
      outputChunks.length > 1
        ? `แยกเสียงเรียบร้อยแล้ว ${outputChunks.length} ส่วน`
        : 'แยกเสียงเรียบร้อยแล้ว',
    );

    return outputChunks;
  } finally {
    if (audioCtx) {
      await audioCtx.close().catch(() => undefined);
    }
  }
}
