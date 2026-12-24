import type { AudioChunk } from '../services/ffmpegService';
import type { ProcessingProgress, TrimRange } from '../types';

const TARGET_SAMPLE_RATE = 16000;
const WAV_CHUNK_MAX_SECONDS = 600; // 10 min @ 16 kHz mono 16-bit PCM ≈ 18.31 MB (< 24 MB Groq limit)
const DECODE_WINDOW_SECONDS_STEREO = 45;
const DECODE_WINDOW_SECONDS_MULTICHANNEL = 30;
const MAX_MOOV_BYTES = 128 * 1024 * 1024;
const MAX_COALESCE_GAP_BYTES = 16 * 1024;
const MAX_COALESCE_READ_BYTES = 4 * 1024 * 1024;
const TWO_POW_32 = 4294967296;

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000,
  24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

const KNOWN_TOP_LEVEL_BOXES = new Set([
  'ftyp',
  'moov',
  'mdat',
  'free',
  'skip',
  'wide',
  'pnot',
  'uuid',
  'meta',
  'pdin',
]);

export class Mp4ExtractionUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Mp4ExtractionUnsupportedError';
  }
}

type ProgressCallback = (p: ProcessingProgress) => void;

type AudioCodecKind = 'aac' | 'mp3' | 'pcm_s16le' | 'pcm_s16be';

interface SttsEntry {
  count: number;
  delta: number;
}

interface StscEntry {
  firstChunk: number; // 1-based
  samplesPerChunk: number;
}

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
  totalDurationTicks: number;
  /**
   * presentationSec = mediaSec + presentationShiftSec
   * mediaSec = presentationSec - presentationShiftSec
   */
  presentationShiftSec: number;
  codec: AudioCodecConfig;
  stts: SttsEntry[];
  stsc: StscEntry[];
  fixedSampleSize: number;
  sampleSizes: Uint32Array | null;
  chunkOffsets: Float64Array;
}

interface BoxSlice {
  type: string;
  start: number;
  bodyStart: number;
  end: number;
}

interface SampleByteSpan {
  fileOffset: number;
  size: number;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('ยกเลิกการแยกเสียงแล้ว', 'AbortError');
  }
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
 * Walks top-level boxes using 16-byte header reads, skipping mdat completely,
 * until the moov box is located (works whether moov is at start or end of a 5GB+ file).
 */
async function readMoovBox(
  file: File,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  let offset = 0;
  let iterations = 0;

  while (offset + 8 <= file.size && iterations < 4096) {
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
      if (payloadSize > MAX_MOOV_BYTES) {
        throw new Mp4ExtractionUnsupportedError('ข้อมูลเมตาดาต้า (moov) มีขนาดใหญ่ผิดปกติ');
      }
      return readFileSlice(file, offset + boxHeaderSize, payloadSize, signal);
    }

    const nextOffset = offset + boxSize;
    if (nextOffset <= offset) break;
    offset = nextOffset;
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
  let pos = bodyStart + 4;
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
  // AudioSampleEntry starts at entry.bodyStart:
  // 6 reserved + 2 data_reference_index = 8 bytes -> sound fields start at +8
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

      // MP3 stored inside mp4a (ISO 11172-3 / 13818-3)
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

      // AAC (MPEG-4 Audio = 0x40, MPEG-2 AAC = 0x66/0x67/0x68, or unspecified with ASC)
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

    // Fallback AAC-LC config derived from stsd header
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

function parseMvhdTimescale(data: Uint8Array, moovEnd: number): number {
  const mvhd = findBox(data, 0, moovEnd, 'mvhd');
  if (!mvhd || mvhd.bodyStart + 20 > mvhd.end) return 1000;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const version = data[mvhd.bodyStart];
  if (version === 1) {
    if (mvhd.bodyStart + 24 > mvhd.end) return 1000;
    return view.getUint32(mvhd.bodyStart + 20, false) || 1000;
  }
  return view.getUint32(mvhd.bodyStart + 12, false) || 1000;
}

function parseElstPresentationShift(
  data: Uint8Array,
  trak: BoxSlice,
  movieTimescale: number,
  mediaTimescale: number,
): number {
  const edts = findBox(data, trak.bodyStart, trak.end, 'edts');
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

function parseAudioTrackFromMoov(moovData: Uint8Array): ParsedAudioTrack {
  const moovEnd = moovData.byteLength;
  const view = new DataView(moovData.buffer, moovData.byteOffset, moovData.byteLength);
  const movieTimescale = parseMvhdTimescale(moovData, moovEnd);
  const topChildren = iterateChildBoxes(moovData, 0, moovEnd);

  let lastUnsupportedReason: string | null = null;
  let bestTrack: { track: ParsedAudioTrack; enabled: boolean } | null = null;

  for (const box of topChildren) {
    if (box.type !== 'trak') continue;

    const mdia = findBox(moovData, box.bodyStart, box.end, 'mdia');
    if (!mdia) continue;

    const hdlr = findBox(moovData, mdia.bodyStart, mdia.end, 'hdlr');
    if (!hdlr || hdlr.bodyStart + 12 > hdlr.end) continue;
    const handlerType = readFourCC(moovData, hdlr.bodyStart + 8);
    if (handlerType !== 'soun') continue;

    let enabled = true;
    const tkhd = findBox(moovData, box.bodyStart, box.end, 'tkhd');
    if (tkhd && tkhd.bodyStart + 4 <= tkhd.end) {
      const tkhdFlags =
        (moovData[tkhd.bodyStart + 1] << 16) |
        (moovData[tkhd.bodyStart + 2] << 8) |
        moovData[tkhd.bodyStart + 3];
      enabled = (tkhdFlags & 1) !== 0;
    }

    const mdhd = findBox(moovData, mdia.bodyStart, mdia.end, 'mdhd');
    if (!mdhd || mdhd.bodyStart + 20 > mdhd.end) continue;
    const mdhdVersion = moovData[mdhd.bodyStart];
    const timescale =
      mdhdVersion === 1
        ? view.getUint32(mdhd.bodyStart + 20, false)
        : view.getUint32(mdhd.bodyStart + 12, false);
    if (!timescale) continue;

    const minf = findBox(moovData, mdia.bodyStart, mdia.end, 'minf');
    if (!minf) continue;
    const stbl = findBox(moovData, minf.bodyStart, minf.end, 'stbl');
    if (!stbl) continue;

    const stsd = findBox(moovData, stbl.bodyStart, stbl.end, 'stsd');
    const sttsBox = findBox(moovData, stbl.bodyStart, stbl.end, 'stts');
    const stscBox = findBox(moovData, stbl.bodyStart, stbl.end, 'stsc');
    const stszBox = findBox(moovData, stbl.bodyStart, stbl.end, 'stsz');
    const stcoBox = findBox(moovData, stbl.bodyStart, stbl.end, 'stco');
    const co64Box = findBox(moovData, stbl.bodyStart, stbl.end, 'co64');

    if (!stsd || !sttsBox || !stscBox || !stszBox || (!stcoBox && !co64Box)) {
      lastUnsupportedReason = 'ไม่พบตารางเสียง (stsd/stts/stsc/stsz/stco) ในไฟล์';
      continue;
    }

    let codec: AudioCodecConfig;
    try {
      codec = parseStsdAudioConfig(moovData, stsd);
    } catch (error) {
      lastUnsupportedReason =
        error instanceof Error ? error.message : 'ไม่รองรับโคเดกเสียงในแทร็กนี้';
      continue;
    }

    // Parse stts
    const sttsCount = view.getUint32(sttsBox.bodyStart + 4, false);
    const stts: SttsEntry[] = [];
    let totalDurationTicks = 0;
    for (let i = 0; i < sttsCount; i++) {
      const entryPos = sttsBox.bodyStart + 8 + i * 8;
      if (entryPos + 8 > sttsBox.end) break;
      const count = view.getUint32(entryPos, false);
      const delta = view.getUint32(entryPos + 4, false);
      if (count > 0) {
        stts.push({ count, delta });
        totalDurationTicks += count * delta;
      }
    }

    // Parse stsc
    const stscCount = view.getUint32(stscBox.bodyStart + 4, false);
    const stsc: StscEntry[] = [];
    for (let i = 0; i < stscCount; i++) {
      const entryPos = stscBox.bodyStart + 8 + i * 12;
      if (entryPos + 12 > stscBox.end) break;
      const firstChunk = view.getUint32(entryPos, false);
      const samplesPerChunk = view.getUint32(entryPos + 4, false);
      stsc.push({ firstChunk, samplesPerChunk });
    }

    // Parse stsz
    const fixedSampleSize = view.getUint32(stszBox.bodyStart + 4, false);
    const totalSamples = view.getUint32(stszBox.bodyStart + 8, false);
    let sampleSizes: Uint32Array | null = null;
    if (fixedSampleSize === 0 && totalSamples > 0) {
      const available = Math.floor((stszBox.end - (stszBox.bodyStart + 12)) / 4);
      const count = Math.min(totalSamples, available);
      sampleSizes = new Uint32Array(count);
      for (let i = 0; i < count; i++) {
        sampleSizes[i] = view.getUint32(stszBox.bodyStart + 12 + i * 4, false);
      }
    }

    // Parse stco (32-bit) or co64 (64-bit) into Float64Array (exact up to 9 PB!)
    let chunkOffsets: Float64Array;
    if (co64Box) {
      const count = view.getUint32(co64Box.bodyStart + 4, false);
      const available = Math.floor((co64Box.end - (co64Box.bodyStart + 8)) / 8);
      const safeCount = Math.min(count, available);
      chunkOffsets = new Float64Array(safeCount);
      for (let i = 0; i < safeCount; i++) {
        chunkOffsets[i] = readUint64(view, co64Box.bodyStart + 8 + i * 8);
      }
    } else if (stcoBox) {
      const count = view.getUint32(stcoBox.bodyStart + 4, false);
      const available = Math.floor((stcoBox.end - (stcoBox.bodyStart + 8)) / 4);
      const safeCount = Math.min(count, available);
      chunkOffsets = new Float64Array(safeCount);
      for (let i = 0; i < safeCount; i++) {
        chunkOffsets[i] = view.getUint32(stcoBox.bodyStart + 8 + i * 4, false);
      }
    } else {
      continue;
    }

    if (totalSamples === 0 || chunkOffsets.length === 0 || stsc.length === 0 || stts.length === 0) {
      lastUnsupportedReason = 'ไฟล์ MP4 นี้อาจเป็นแบบ Fragmented MP4 (ไม่มีตารางตำแหน่งเสียงแบบมาตรฐาน)';
      continue;
    }

    const presentationShiftSec = parseElstPresentationShift(
      moovData,
      box,
      movieTimescale,
      timescale,
    );

    const parsed: ParsedAudioTrack = {
      timescale,
      totalSamples: sampleSizes ? sampleSizes.length : totalSamples,
      totalDurationTicks,
      presentationShiftSec,
      codec,
      stts,
      stsc,
      fixedSampleSize,
      sampleSizes,
      chunkOffsets,
    };

    if (!bestTrack || (!bestTrack.enabled && enabled)) {
      bestTrack = { track: parsed, enabled };
    }
    if (enabled) break;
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
  return track.sampleSizes ? track.sampleSizes[sampleIndex] : 0;
}

function findSampleIndexAtMediaTick(
  track: ParsedAudioTrack,
  targetTick: number,
): number {
  if (targetTick <= 0) return 0;

  let sampleCursor = 0;
  let tickCursor = 0;

  for (const entry of track.stts) {
    const runTicks = entry.count * entry.delta;
    if (tickCursor + runTicks > targetTick) {
      if (entry.delta <= 0) return Math.min(sampleCursor, track.totalSamples);
      const offsetInRun = Math.floor((targetTick - tickCursor) / entry.delta);
      return Math.min(sampleCursor + offsetInRun, track.totalSamples);
    }
    sampleCursor += entry.count;
    tickCursor += runTicks;
  }

  return track.totalSamples;
}

function getSampleStartTick(
  track: ParsedAudioTrack,
  sampleIndex: number,
): number {
  if (sampleIndex <= 0) return 0;

  let remaining = Math.min(sampleIndex, track.totalSamples);
  let tickCursor = 0;

  for (const entry of track.stts) {
    if (remaining <= entry.count) {
      return tickCursor + remaining * entry.delta;
    }
    remaining -= entry.count;
    tickCursor += entry.count * entry.delta;
  }

  return tickCursor;
}

/**
 * Resolves exact 64-bit file byte spans for samples [fromSample, toSample)
 * without walking unnecessary chunks.
 */
function resolveSampleByteSpans(
  track: ParsedAudioTrack,
  fromSample: number,
  toSample: number,
): SampleByteSpan[] {
  const startIdx = Math.max(0, fromSample);
  const endIdx = Math.min(track.totalSamples, toSample);
  if (endIdx <= startIdx) return [];

  const isPcm =
    track.codec.kind === 'pcm_s16le' || track.codec.kind === 'pcm_s16be';
  const pcmFrameBytes = Math.max(1, track.codec.channelCount) * 2;
  const fixedBytes =
    isPcm && track.fixedSampleSize <= 1
      ? pcmFrameBytes
      : track.fixedSampleSize;

  const spans: SampleByteSpan[] = [];
  const totalChunks = track.chunkOffsets.length;
  let sampleCursor = 0;

  for (let entryIdx = 0; entryIdx < track.stsc.length; entryIdx++) {
    const entry = track.stsc[entryIdx];
    const chunkStart = Math.max(0, entry.firstChunk - 1);
    const nextFirstChunk =
      entryIdx + 1 < track.stsc.length
        ? track.stsc[entryIdx + 1].firstChunk - 1
        : totalChunks;
    const chunkEnd = Math.min(totalChunks, nextFirstChunk);
    const spc = entry.samplesPerChunk;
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
      let byteOffset = track.chunkOffsets[chunkIdx];
      const chunkLastSample = Math.min(track.totalSamples, chunkFirstSample + spc);

      if (isPcm && fixedBytes > 0) {
        const skipCount = Math.max(0, startIdx - chunkFirstSample);
        const takeEnd = Math.min(endIdx, chunkLastSample);
        const takeCount = Math.max(0, takeEnd - (chunkFirstSample + skipCount));
        if (takeCount > 0) {
          spans.push({
            fileOffset: byteOffset + skipCount * fixedBytes,
            size: takeCount * fixedBytes,
          });
        }
      } else {
        for (let s = chunkFirstSample; s < chunkLastSample; s++) {
          const size = getSampleSize(track, s);
          if (s >= startIdx && s < endIdx) {
            spans.push({ fileOffset: byteOffset, size });
          }
          byteOffset += size;
        }
      }

      chunkIdx += 1;
      chunkFirstSample += spc;
    }

    sampleCursor += runSamples;
  }

  return spans;
}

/**
 * Reads only the required audio sample bytes via file.slice(), coalescing
 * adjacent/nearby audio spans while skipping all video bytes in between.
 */
async function readAudioSamplePayloads(
  file: File,
  spans: SampleByteSpan[],
  signal?: AbortSignal,
): Promise<Uint8Array[]> {
  if (spans.length === 0) return [];

  const payloads: Uint8Array[] = new Array(spans.length);

  // Group into read batches (contiguous or tiny gap <= 16 KB, max 4 MB per slice).
  let batchStart = 0;
  while (batchStart < spans.length) {
    throwIfAborted(signal);

    const firstSpan = spans[batchStart];
    const minOffset = firstSpan.fileOffset;
    let maxEnd = firstSpan.fileOffset + firstSpan.size;
    let batchEnd = batchStart + 1;

    while (batchEnd < spans.length) {
      const next = spans[batchEnd];
      const nextEnd = next.fileOffset + next.size;
      const gap = next.fileOffset - maxEnd;
      if (
        next.fileOffset >= minOffset &&
        gap >= 0 &&
        gap <= MAX_COALESCE_GAP_BYTES &&
        nextEnd - minOffset <= MAX_COALESCE_READ_BYTES
      ) {
        if (nextEnd > maxEnd) maxEnd = nextEnd;
        batchEnd += 1;
      } else {
        break;
      }
    }

    const totalLen = maxEnd - minOffset;
    const chunkBytes =
      totalLen > 0
        ? await readFileSlice(file, minOffset, totalLen, signal)
        : new Uint8Array(0);

    for (let i = batchStart; i < batchEnd; i++) {
      const span = spans[i];
      const relStart = span.fileOffset - minOffset;
      const relEnd = Math.min(chunkBytes.byteLength, relStart + span.size);
      if (relStart >= 0 && relEnd > relStart) {
        payloads[i] = chunkBytes.subarray(relStart, relEnd);
      } else {
        payloads[i] = new Uint8Array(0);
      }
    }

    batchStart = batchEnd;
  }

  return payloads;
}

function buildAdtsStream(
  frames: Uint8Array[],
  codec: AudioCodecConfig,
): ArrayBuffer {
  let totalBytes = 0;
  for (const frame of frames) {
    if (frame.byteLength > 0 && frame.byteLength + 7 <= 8191) {
      totalBytes += 7 + frame.byteLength;
    }
  }

  const out = new Uint8Array(totalBytes);
  const profile = codec.adtsProfile & 0x03;
  const freqIndex = codec.adtsFreqIndex & 0x0f;
  const chanConfig = codec.adtsChannelConfig & 0x07;

  let offset = 0;
  for (const frame of frames) {
    const rawLen = frame.byteLength;
    if (rawLen === 0 || rawLen + 7 > 8191) continue;

    const frameLength = 7 + rawLen;
    out[offset] = 0xff;
    out[offset + 1] = 0xf1; // MPEG-4, layer 0, no CRC
    out[offset + 2] =
      ((profile & 0x03) << 6) |
      ((freqIndex & 0x0f) << 2) |
      ((chanConfig >> 2) & 0x01);
    out[offset + 3] =
      ((chanConfig & 0x03) << 6) | ((frameLength >> 11) & 0x03);
    out[offset + 4] = (frameLength >> 3) & 0xff;
    out[offset + 5] = ((frameLength & 0x07) << 5) | 0x1f;
    out[offset + 6] = 0xfc;
    out.set(frame, offset + 7);
    offset += frameLength;
  }

  return out.buffer;
}

function concatFramesToBuffer(frames: Uint8Array[]): ArrayBuffer {
  let totalBytes = 0;
  for (const frame of frames) {
    totalBytes += frame.byteLength;
  }
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const frame of frames) {
    out.set(frame, offset);
    offset += frame.byteLength;
  }
  return out.buffer;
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

function downsampleMonoFloatToInt16(
  channels: Float32Array[],
  srcSampleRate: number,
  trimStartSec: number,
  targetSamples: number,
  leadingSilenceSamples = 0,
): Int16Array {
  const out = new Int16Array(targetSamples);
  const numChannels = channels.length;
  if (numChannels === 0 || targetSamples <= 0) return out;

  const srcLen = channels[0].length;
  if (srcLen === 0) return out;

  const startOut = Math.min(targetSamples, Math.max(0, leadingSilenceSamples));
  const ratio = srcSampleRate / TARGET_SAMPLE_RATE;
  const srcOffset = Math.max(0, trimStartSec * srcSampleRate);

  if (ratio >= 1) {
    // Fractional box-filter downsampling (anti-aliased, crisp speech)
    for (let i = startOut; i < targetSamples; i++) {
      const start = srcOffset + (i - startOut) * ratio;
      if (start >= srcLen) break;
      const end = Math.min(srcLen, start + ratio);
      const firstIdx = Math.floor(start);
      const lastIdx = Math.min(srcLen - 1, Math.floor(end));

      let sum = 0;
      let weightSum = 0;

      for (let s = firstIdx; s <= lastIdx; s++) {
        const wStart = Math.max(start, s);
        const wEnd = Math.min(end, s + 1);
        const weight = wEnd - wStart;
        if (weight <= 0) continue;

        let sampleMono = 0;
        for (let c = 0; c < numChannels; c++) {
          sampleMono += channels[c][s];
        }
        sum += (sampleMono / numChannels) * weight;
        weightSum += weight;
      }

      const value = weightSum > 0 ? sum / weightSum : 0;
      const clamped = value < -1 ? -1 : value > 1 ? 1 : value;
      out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
  } else {
    // Linear interpolation upsampling
    for (let i = startOut; i < targetSamples; i++) {
      const pos = srcOffset + (i - startOut) * ratio;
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
      const value = ((v0 * (1 - frac)) + (v1 * frac)) / numChannels;
      const clamped = value < -1 ? -1 : value > 1 ? 1 : value;
      out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
  }

  return out;
}

function decodePcmPayloadsToMono16k(
  payloads: Uint8Array[],
  codec: AudioCodecConfig,
  trimStartSec: number,
  targetSamples: number,
  leadingSilenceSamples: number,
): Int16Array {
  const bytes = new Uint8Array(concatFramesToBuffer(payloads));
  const numChannels = Math.max(1, codec.channelCount);
  const frameBytes = numChannels * 2;
  const totalFrames = Math.floor(bytes.byteLength / frameBytes);
  const littleEndian = codec.kind === 'pcm_s16le';
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const mono = new Float32Array(totalFrames);
  for (let f = 0; f < totalFrames; f++) {
    let sum = 0;
    const base = f * frameBytes;
    for (let c = 0; c < numChannels; c++) {
      sum += view.getInt16(base + c * 2, littleEndian) / 32768;
    }
    mono[f] = sum / numChannels;
  }

  return downsampleMonoFloatToInt16(
    [mono],
    codec.sampleRate,
    trimStartSec,
    targetSamples,
    leadingSilenceSamples,
  );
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
 * over [range.start, range.end] using streaming file.slice() reads and
 * short chunked AudioContext decoding to keep iPadOS RAM well below 100 MB.
 */
export async function extractMp4AudioChunksStreaming(
  file: File,
  range: TrimRange,
  onProgress?: ProgressCallback,
  signal?: AbortSignal,
): Promise<AudioChunk[]> {
  throwIfAborted(signal);

  const totalDuration = Math.max(0.1, range.end - range.start);
  reportProgress(onProgress, 2, 'กำลังอ่านโครงสร้างไฟล์วิดีโอ (สตรีมมิ่ง)');

  // 1. Locate and parse ONLY the moov box (mdat is skipped via 16-byte header reads).
  let moovData: Uint8Array | null = await readMoovBox(file, signal);
  const track = parseAudioTrackFromMoov(moovData);
  // Release moov buffer immediately so only compact typed arrays stay in RAM.
  moovData = null;

  reportProgress(onProgress, 8, 'กำลังคำนวณช่วงเสียงที่เลือก');

  const decodeWindowSec =
    track.codec.channelCount > 2
      ? DECODE_WINDOW_SECONDS_MULTICHANNEL
      : DECODE_WINDOW_SECONDS_STEREO;

  const totalWavChunks = Math.max(1, Math.ceil(totalDuration / WAV_CHUNK_MAX_SECONDS));
  const needsWebAudio = track.codec.kind === 'aac' || track.codec.kind === 'mp3';
  const audioCtx = needsWebAudio ? createAudioContext() : null;
  const outputChunks: AudioChunk[] = [];

  try {
    let processedDuration = 0;

    for (let wavIdx = 0; wavIdx < totalWavChunks; wavIdx++) {
      throwIfAborted(signal);

      const chunkLocalStart = wavIdx * WAV_CHUNK_MAX_SECONDS;
      const chunkStartSec = range.start + chunkLocalStart;
      const chunkDurationSec = Math.min(
        WAV_CHUNK_MAX_SECONDS,
        totalDuration - chunkLocalStart,
      );
      const chunkEndSec = chunkStartSec + chunkDurationSec;

      const pcmParts: ArrayBuffer[] = [];
      let pcmTotalBytes = 0;
      let emittedSamplesInChunk = 0;
      const totalTargetSamplesInChunk = Math.max(
        1,
        Math.round(chunkDurationSec * TARGET_SAMPLE_RATE),
      );

      let winStart = chunkStartSec;
      while (winStart < chunkEndSec - 1e-4) {
        throwIfAborted(signal);

        const winEnd = Math.min(chunkEndSec, winStart + decodeWindowSec);
        const isLastWindow = winEnd >= chunkEndSec - 1e-4;
        const winTargetSamples = isLastWindow
          ? Math.max(1, totalTargetSamplesInChunk - emittedSamplesInChunk)
          : Math.max(
              1,
              Math.round((winEnd - chunkStartSec) * TARGET_SAMPLE_RATE) -
                emittedSamplesInChunk,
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
          // Before track start (elst delay) or beyond audio track end: pad silence.
          const silence = new Int16Array(winTargetSamples);
          const silenceBuf = silence.buffer as ArrayBuffer;
          pcmParts.push(silenceBuf);
          pcmTotalBytes += silenceBuf.byteLength;
          emittedSamplesInChunk += winTargetSamples;
        } else {
          // Add up to 2 preroll samples for clean AAC MDCT overlap initialization.
          const prerollCount =
            track.codec.kind === 'aac' ? Math.min(2, s0) : 0;
          const fetchStart = s0 - prerollCount;

          const spans = resolveSampleByteSpans(track, fetchStart, s1);
          const payloads = await readAudioSamplePayloads(file, spans, signal);

          const fetchStartMediaSec =
            getSampleStartTick(track, fetchStart) / track.timescale;
          const fetchStartPresSec =
            fetchStartMediaSec + track.presentationShiftSec;
          const trimStartSec = Math.max(0, winStart - fetchStartPresSec);
          const leadingSilenceSamples = Math.max(
            0,
            Math.round((fetchStartPresSec - winStart) * TARGET_SAMPLE_RATE),
          );

          let pcmInt16: Int16Array;

          if (audioCtx && track.codec.kind === 'aac') {
            let adtsBuffer: ArrayBuffer | null = buildAdtsStream(
              payloads,
              track.codec,
            );
            payloads.length = 0;

            if (adtsBuffer.byteLength === 0) {
              pcmInt16 = new Int16Array(winTargetSamples);
            } else {
              let decoded: AudioBuffer | null = await decodeAudioCompat(
                audioCtx,
                adtsBuffer,
              );
              adtsBuffer = null;

              const channels: Float32Array[] = [];
              for (let c = 0; c < decoded.numberOfChannels; c++) {
                channels.push(decoded.getChannelData(c));
              }
              pcmInt16 = downsampleMonoFloatToInt16(
                channels,
                decoded.sampleRate,
                trimStartSec,
                winTargetSamples,
                leadingSilenceSamples,
              );
              channels.length = 0;
              decoded = null;
            }
          } else if (audioCtx && track.codec.kind === 'mp3') {
            let mp3Buffer: ArrayBuffer | null = concatFramesToBuffer(payloads);
            payloads.length = 0;

            if (mp3Buffer.byteLength === 0) {
              pcmInt16 = new Int16Array(winTargetSamples);
            } else {
              let decoded: AudioBuffer | null = await decodeAudioCompat(
                audioCtx,
                mp3Buffer,
              );
              mp3Buffer = null;

              const channels: Float32Array[] = [];
              for (let c = 0; c < decoded.numberOfChannels; c++) {
                channels.push(decoded.getChannelData(c));
              }
              pcmInt16 = downsampleMonoFloatToInt16(
                channels,
                decoded.sampleRate,
                trimStartSec,
                winTargetSamples,
                leadingSilenceSamples,
              );
              channels.length = 0;
              decoded = null;
            }
          } else {
            pcmInt16 = decodePcmPayloadsToMono16k(
              payloads,
              track.codec,
              trimStartSec,
              winTargetSamples,
              leadingSilenceSamples,
            );
            payloads.length = 0;
          }

          const pcmBuf = pcmInt16.buffer as ArrayBuffer;
          pcmParts.push(pcmBuf);
          pcmTotalBytes += pcmBuf.byteLength;
          emittedSamplesInChunk += pcmInt16.length;
        }

        processedDuration += winEnd - winStart;
        const pct = 10 + (processedDuration / totalDuration) * 86;
        reportProgress(
          onProgress,
          pct,
          totalWavChunks > 1
            ? `กำลังแยกเสียงแบบสตรีม ส่วนที่ ${wavIdx + 1}/${totalWavChunks} · 16 kHz Mono`
            : 'กำลังแยกเสียงแบบสตรีม · 16 kHz Mono',
        );

        winStart = winEnd;
      }

      if (pcmTotalBytes === 0) {
        throw new Error('ไม่พบข้อมูลเสียงในช่วงเวลาที่เลือก');
      }

      const wavHeader = buildWavHeader(pcmTotalBytes);
      const blob = new Blob([wavHeader, ...pcmParts], { type: 'audio/wav' });
      pcmParts.length = 0;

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
