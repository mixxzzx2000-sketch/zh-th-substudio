import type {
  AppSettings,
  ProcessingProgress,
  SubtitleCue,
} from '../types';
import type { AudioChunk } from './ffmpegService';

const GROQ_ENDPOINT =
  'https://api.groq.com/openai/v1/audio/transcriptions';

type GroqWhisperModel = AppSettings['groqModel'];

interface GroqSegment {
  start: number;
  end: number;
  text: string;
  no_speech_prob?: number;
  avg_logprob?: number;
}

interface GroqTranscriptionResponse {
  text?: string;
  duration?: number;
  segments?: GroqSegment[];
}

export interface TranscribeChunkCompletedPayload {
  chunkIndex: number;
  chunkTotal: number;
  chunk: AudioChunk;
  chunkCues: SubtitleCue[];
  transcribedUpToSec: number;
  modelUsed: GroqWhisperModel;
}

export interface TranscribeAudioOptions {
  sourceLanguage?: 'zh' | 'en';
  startingCueId?: number;
  displayChunkOffset?: number;
  displayChunkTotal?: number;
  onChunkCompleted?: (
    payload: TranscribeChunkCompletedPayload,
  ) => void | Promise<void>;
}

/**
 * Parses one or more Groq API keys separated by commas or newlines.
 */
export function parseGroqApiKeys(raw: string): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];

  for (const part of raw.split(/[\r\n,]+/)) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      keys.push(trimmed);
    }
  }

  return keys;
}

function getCandidateModels(primary: GroqWhisperModel): GroqWhisperModel[] {
  if (primary === 'whisper-large-v3-turbo') {
    return ['whisper-large-v3-turbo', 'whisper-large-v3'];
  }
  return ['whisper-large-v3', 'whisper-large-v3-turbo'];
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('ยกเลิกการถอดเสียงแล้ว', 'AbortError');
  }
}

function normalizeSubtitleText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase();
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseDurationTextToSeconds(text: string): number | null {
  const normalized = text.trim().toLowerCase();
  if (!normalized) return null;

  const unitRegex =
    /(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m(?!s)|seconds?|secs?|s|ms)/gi;
  let totalSec = 0;
  let matched = false;
  let match: RegExpExecArray | null = unitRegex.exec(normalized);

  while (match !== null) {
    const value = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (Number.isFinite(value) && value >= 0) {
      matched = true;
      if (unit.startsWith('h')) {
        totalSec += value * 3600;
      } else if (unit === 'ms') {
        totalSec += value / 1000;
      } else if (unit.startsWith('m')) {
        totalSec += value * 60;
      } else {
        totalSec += value;
      }
    }
    match = unitRegex.exec(normalized);
  }

  return matched && totalSec > 0 ? Math.ceil(totalSec) : null;
}

function extractRateLimitWaitSeconds(
  response: Response,
  errorMessage: string,
): number | null {
  const candidates: number[] = [];

  const retryAfter = response.headers.get('retry-after')?.trim();
  if (retryAfter) {
    const asNumber = Number(retryAfter);
    if (Number.isFinite(asNumber) && asNumber > 0) {
      candidates.push(Math.ceil(asNumber));
    } else {
      const asDate = Date.parse(retryAfter);
      if (Number.isFinite(asDate)) {
        const diffSec = Math.ceil((asDate - Date.now()) / 1000);
        if (diffSec > 0) candidates.push(diffSec);
      }
    }
  }

  const resetHeaders = [
    response.headers.get('x-ratelimit-reset-requests'),
    response.headers.get('x-ratelimit-reset-tokens'),
  ];
  for (const headerVal of resetHeaders) {
    if (!headerVal) continue;
    const parsed = parseDurationTextToSeconds(headerVal);
    if (parsed !== null) candidates.push(parsed);
  }

  const msgMatch = errorMessage.match(
    /try again in\s+([0-9a-z.\s]+?)(?:[.,;]|$)/i,
  );
  if (msgMatch?.[1]) {
    const parsed = parseDurationTextToSeconds(msgMatch[1]);
    if (parsed !== null) candidates.push(parsed);
  }

  if (candidates.length === 0) return null;
  return Math.min(...candidates);
}

function formatThaiWaitDuration(totalSeconds: number): string {
  const sec = Math.max(1, Math.ceil(totalSeconds));
  const hours = Math.floor(sec / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  const remSec = sec % 60;

  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} ชั่วโมง`);
  if (minutes > 0) parts.push(`${minutes} นาที`);
  if (remSec > 0 && hours === 0) parts.push(`${remSec} วินาที`);
  return parts.join(' ') || `${sec} วินาที`;
}

async function readGroqError(response: Response): Promise<string> {
  const body = await response.text();

  try {
    const data = JSON.parse(body) as {
      error?:
        | {
            message?: string;
            code?: string;
          }
        | string;
      message?: string;
    };

    const message =
      typeof data.error === 'string'
        ? data.error
        : data.error?.message ?? data.message;

    if (typeof message === 'string' && message.trim()) {
      return message.trim();
    }
  } catch {
    // Non-JSON error responses are handled below.
  }

  return (
    body.trim().slice(0, 500) ||
    response.statusText ||
    'Unknown Groq API error'
  );
}

function buildTranscriptionFormData(
  chunk: AudioChunk,
  model: GroqWhisperModel,
  prompt: string,
  language: 'zh' | 'en',
): FormData {
  const formData = new FormData();
  formData.append('file', chunk.blob, chunk.filename);
  formData.append('model', model);
  formData.append('language', language);
  formData.append('response_format', 'verbose_json');
  formData.append('timestamp_granularities[]', 'segment');
  formData.append('temperature', '0');

  if (prompt) {
    formData.append('prompt', prompt);
  }

  return formData;
}

interface Gap { start: number; end: number }

async function uncoveredWindows(chunk: AudioChunk, cues: SubtitleCue[]) {
  const windows: Gap[][] = [];
  let cursor = 0;
  async function addUntil(stop: number) {
    if (stop - cursor < 0.8) return;
    while (cursor < stop - 0.001) {
      const remaining = stop - cursor;
      let end = remaining <= 28 ? stop : cursor + (remaining < 32 ? remaining / 2 : 28);
      if (end < stop && chunk.blob.type === 'audio/wav') {
        // Prefer a quiet 200 ms pause within four seconds before the split.
        const byteEnd = 44 + Math.round(end * 16000) * 2;
        const samples = new Int16Array(await chunk.blob.slice(byteEnd - 128000, byteEnd).arrayBuffer());
        let best = Infinity;
        let cut = end;
        for (let i = 0; i + 3200 <= samples.length; i += 1600) {
          let energy = 0;
          for (let j = i; j < i + 3200; j++) energy += samples[j] ** 2;
          if (energy <= best) {
            best = energy;
            cut = end - 4 + (i + 1600) / 16000;
          }
        }
        end = cut;
      }
      const last = windows[windows.length - 1];
      const gap = { start: cursor, end };
      if (last && end - last[0].start <= 28) last.push(gap);
      else windows.push([gap]);
      cursor = end;
    }
  }
  for (const cue of cues) {
    if (cue.filteredOut || !cue.zh.trim()) continue;
    await addUntil(cue.start - chunk.offsetSeconds);
    cursor = Math.max(cursor, cue.end - chunk.offsetSeconds);
  }
  await addUntil(chunk.durationSeconds);
  return windows;
}

// Keep the original timeline between gaps so the recognizer has context.
async function gapAudio(chunk: AudioChunk, offset: number, seconds: number, gaps: Gap[]) {
  const rate = 16000;
  const count = Math.floor(seconds * rate);
  const pad = rate / 2;
  const pcm = new Int16Array(count + pad * 2);
  if (chunk.blob.type === 'audio/wav') {
    const bytes = await chunk.blob.slice(44 + Math.round(offset * rate) * 2, 44 + (Math.round(offset * rate) + count) * 2).arrayBuffer();
    pcm.set(new Int16Array(bytes), pad);
  } else if (chunk.blob.type === 'audio/mpeg' && typeof OfflineAudioContext !== 'undefined') {
    const ctx = new OfflineAudioContext(1, 1, rate);
    // FFmpeg fallback emits 32 kbps CBR MP3. Include preroll for frame sync.
    const from = Math.max(0, Math.floor(offset) - 1);
    const decoded = await ctx.decodeAudioData(await chunk.blob.slice(from * 4000, (from + 32) * 4000).arrayBuffer());
    const channel = decoded.getChannelData(0).subarray(Math.round((offset - from) * rate));
    for (let i = 0; i < Math.min(count, channel.length); i++) {
      pcm[i + pad] = Math.round(Math.max(-1, Math.min(1, channel[i])) * 32767);
    }
  } else return;
  let peak = 0;
  for (const value of pcm) peak = Math.max(peak, Math.abs(value));
  const audible = gaps.filter(gap => {
    const begin = pad + Math.round((gap.start - offset) * rate);
    const end = pad + Math.round((gap.end - offset) * rate);
    let hits = 0;
    for (let i = begin; i < end; i++) {
      if (Math.abs(pcm[i]) > 100 && ++hits >= 400) return true;
    }
    return false;
  });
  if (!audible.length) return;
  const gain = Math.min(6, 28000 / peak);
  if (gain > 1) for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(pcm[i] * gain);
  const header = new DataView(new ArrayBuffer(44));
  header.setUint32(0, 0x52494646);
  header.setUint32(4, 36 + pcm.byteLength, true);
  header.setUint32(8, 0x57415645);
  header.setUint32(12, 0x666d7420);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, rate, true);
  header.setUint32(28, rate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  header.setUint32(36, 0x64617461);
  header.setUint32(40, pcm.byteLength, true);
  return { blob: new Blob([header.buffer, pcm.buffer], { type: 'audio/wav' }), audible };
}

export function applyHallucinationFilter(
  cues: SubtitleCue[],
  settings: AppSettings,
): SubtitleCue[] {
  if (!settings.enableHallucinationFilter) {
    return cues.map(cue => ({
      ...cue,
      filteredOut: false,
      filterReason: undefined,
    }));
  }

  const blacklist = settings.hallucinationBlacklist
    .map(entry => entry.trim().normalize('NFKC').toLowerCase())
    .filter(Boolean);

  const keys = cues.map(cue => normalizeSubtitleText(cue.zh.trim()));
  let lastKept = -1;
  return cues.map((cue, i) => {
    const normalized = keys[i] ?? '';
    const searchable = cue.zh.trim().normalize('NFKC').toLowerCase();
    const kept = cues[lastKept];
    const overlap = kept ? Math.min(kept.end, cue.end) - Math.max(kept.start, cue.start) : 0;
    const duplicate = !!kept && normalized === keys[lastKept] &&
      overlap > 0 && Math.abs(cue.start - kept.start) < 0.15 &&
      overlap >= 0.85 * Math.min(kept.end - kept.start, cue.end - cue.start);
    const likelySilence = isFiniteNumber(cue.noSpeechProb) && cue.noSpeechProb > settings.noSpeechThreshold;
    const uncertain = isFiniteNumber(cue.avgLogprob) && cue.avgLogprob < settings.avgLogprobThreshold;
    let filterReason: string | undefined;

    if (!normalized) {
      filterReason = 'empty-text';
    } else if (likelySilence && uncertain) {
      filterReason = 'high-no-speech';
    } else if (blacklist.some(entry => searchable === entry || normalized === normalizeSubtitleText(entry))) {
      filterReason = 'blacklist-match';
    } else if (duplicate) {
      filterReason = 'consecutive-duplicate';
    }

    if (!filterReason) lastKept = i;
    return {
      ...cue,
      filteredOut: filterReason !== undefined,
      filterReason,
    };
  });
}

export async function transcribeAudioChunks(
  chunks: AudioChunk[],
  settings: AppSettings,
  onProgress?: (p: ProcessingProgress) => void,
  signal?: AbortSignal,
  options?: TranscribeAudioOptions,
): Promise<SubtitleCue[]> {
  throwIfAborted(signal);

  const apiKeys = parseGroqApiKeys(settings.groqApiKey);
  const language = options?.sourceLanguage ?? 'zh';
  const prompt = language === 'en' ? '' : settings.groqPrompt.trim();

  if (apiKeys.length === 0) {
    throw new Error('กรุณาระบุ Groq API Key ในหน้าตั้งค่า');
  }

  if (chunks.length === 0) {
    onProgress?.({
      stage: 'transcribing',
      percent: 100,
      message: 'ไม่มีไฟล์เสียงสำหรับถอดเสียง',
    });

    return [];
  }

  const candidateModels = getCandidateModels(settings.groqModel);
  const attemptPlan: { keyIndex: number; apiKey: string; model: GroqWhisperModel }[] = [];
  for (let keyIndex = 0; keyIndex < apiKeys.length; keyIndex++) {
    for (const model of candidateModels) {
      attemptPlan.push({
        keyIndex,
        apiKey: apiKeys[keyIndex],
        model,
      });
    }
  }

  // Remember (keyIndex:model) pairs that already hit HTTP 429 during this run so
  // subsequent chunks jump straight to a working model/key without wasted calls.
  const exhaustedPairs = new Set<string>();

  const displayOffset = options?.displayChunkOffset ?? 0;
  const displayTotal = options?.displayChunkTotal ?? chunks.length;

  const rawCues: SubtitleCue[] = [];
  let nextId = options?.startingCueId ?? 1;
  let completedInRun = 0;
  let retriesLeft = 3;

  for (let index = 0; index < chunks.length; index++) {
    throwIfAborted(signal);

    const chunk = chunks[index];
    const shownIndex = displayOffset + index + 1;
    const chunkLabel = `${shownIndex}/${displayTotal}`;
    const basePercent = Math.floor((index / chunks.length) * 100);

    if (chunk.blob.size === 0) {
      throw new Error(`ไฟล์เสียงส่วนที่ ${chunkLabel} ว่างเปล่า`);
    }

    let response: Response | null = null;
    let usedModel: GroqWhisperModel = settings.groqModel;
    let minWaitSeconds: number | null = null;
    let lastRateLimitMessage = '';
    let triedAnyCandidate = false;
    let activeKeyIndex = -1;

    for (const candidate of attemptPlan) {
      const pairId = `${candidate.keyIndex}:${candidate.model}`;
      if (exhaustedPairs.has(pairId)) continue;

      throwIfAborted(signal);

      if (!triedAnyCandidate) {
        const keySuffix =
          apiKeys.length > 1 ? ` · คีย์ #${candidate.keyIndex + 1}` : '';
        const modelSuffix =
          candidate.model !== settings.groqModel ? ` (${candidate.model})` : '';
        onProgress?.({
          stage: 'transcribing',
          percent: basePercent,
          message: `กำลังถอดเสียงภาษา${language === 'en' ? 'อังกฤษ' : 'จีน'} ${chunkLabel}${modelSuffix}${keySuffix}`,
        });
      } else if (candidate.keyIndex !== activeKeyIndex) {
        onProgress?.({
          stage: 'transcribing',
          percent: basePercent,
          message: `ส่วนที่ ${chunkLabel} ติด 429 · สลับไปใช้คีย์สำรอง #${candidate.keyIndex + 1} (${candidate.model}) อัตโนมัติ...`,
        });
      } else {
        onProgress?.({
          stage: 'transcribing',
          percent: basePercent,
          message: `ส่วนที่ ${chunkLabel} ติด 429 · สลับไปใช้ ${candidate.model} อัตโนมัติ...`,
        });
      }

      triedAnyCandidate = true;
      activeKeyIndex = candidate.keyIndex;

      const formData = buildTranscriptionFormData(chunk, candidate.model, prompt, language);
      const res = await fetch(GROQ_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${candidate.apiKey}`,
        },
        body: formData,
        signal,
      });

      throwIfAborted(signal);

      if (res.ok) {
        response = res;
        usedModel = candidate.model;
        break;
      }

      const errorText = await readGroqError(res);
      throwIfAborted(signal);

      if (res.status === 429) {
        exhaustedPairs.add(pairId);
        lastRateLimitMessage = errorText;
        const waitSec = extractRateLimitWaitSeconds(res, errorText);
        if (
          waitSec !== null &&
          (minWaitSeconds === null || waitSec < minWaitSeconds)
        ) {
          minWaitSeconds = waitSec;
        }
        continue;
      }

      throw new Error(
        `Groq HTTP ${res.status} · ส่วนที่ ${chunkLabel}: ${errorText}`,
      );
    }

    if (!response) {
      const waitHint =
        minWaitSeconds !== null
          ? `กรุณารอประมาณ ${formatThaiWaitDuration(minWaitSeconds)} แล้วกด "ถอดเสียงต่อจากส่วนที่ค้าง"`
          : 'กรุณารอสักครู่หรือเพิ่ม Groq API Key สำรอง (คั่นด้วย ,) แล้วกด "ถอดเสียงต่อจากส่วนที่ค้าง"';
      const savedNote =
        completedInRun > 0 || displayOffset > 0
          ? ' (บันทึกผลส่วนที่ถอดเสร็จแล้วไว้เรียบร้อย)'
          : '';
      const detail = lastRateLimitMessage ? ` — ${lastRateLimitMessage}` : '';
      throw new Error(
        `Groq HTTP 429 · ส่วนที่ ${chunkLabel} (ทุกโมเดลและทุกคีย์เต็มโควต้า): ${waitHint}${savedNote}${detail}`,
      );
    }

    let data: GroqTranscriptionResponse;

    try {
      data = (await response.json()) as GroqTranscriptionResponse;
    } catch {
      throwIfAborted(signal);

      throw new Error(
        `Groq ส่งข้อมูล JSON ไม่ถูกต้องในส่วนที่ ${chunkLabel}`,
      );
    }

    throwIfAborted(signal);

    if (!data || typeof data !== 'object') {
      throw new Error(
        `Groq ส่งข้อมูลการถอดเสียงไม่ถูกต้องในส่วนที่ ${chunkLabel}`,
      );
    }

    const chunkRawCues: SubtitleCue[] = [];

    if (Array.isArray(data.segments) && data.segments.length > 0) {
      for (const segment of data.segments) {
        throwIfAborted(signal);

        if (
          !segment ||
          typeof segment.text !== 'string' ||
          !isFiniteNumber(segment.start) ||
          !isFiniteNumber(segment.end) ||
          segment.end < 0 || segment.start >= chunk.durationSeconds ||
          segment.end < segment.start
        ) {
          continue;
        }

        const cue: SubtitleCue = {
          id: 0,
          start: chunk.offsetSeconds + Math.max(0, segment.start),
          end: chunk.offsetSeconds + Math.min(chunk.durationSeconds, segment.end),
          zh: segment.text.trim(),
          th: '',
          noSpeechProb: isFiniteNumber(segment.no_speech_prob)
            ? segment.no_speech_prob
            : undefined,
          avgLogprob: isFiniteNumber(segment.avg_logprob)
            ? segment.avg_logprob
            : undefined,
        };
        chunkRawCues.push(cue);

      }
    }
    chunkRawCues.sort((a, b) => a.start - b.start);
    // A zero-length cue is invisible during playback. Stop before the next line.
    for (let i = 0; i < chunkRawCues.length; i++) {
      const cue = chunkRawCues[i];
      if (!cue || cue.end > cue.start) continue;
      const next = chunkRawCues[i + 1];
      if (next && next.start === cue.start) {
        if (normalizeSubtitleText(cue.zh) !== normalizeSubtitleText(next.zh)) {
          next.zh = cue.zh + next.zh;
        }
        chunkRawCues.splice(i--, 1);
        continue;
      }
      cue.end = Math.min(cue.start + 0.8, next?.start ?? chunk.offsetSeconds + chunk.durationSeconds);
    }
    if (!chunkRawCues.length && typeof data.text === 'string' && data.text.trim()) {
      const duration =
        isFiniteNumber(data.duration) && data.duration > 0
          ? Math.min(data.duration, chunk.durationSeconds)
          : chunk.durationSeconds;

      const cue: SubtitleCue = {
        id: 0,
        start: chunk.offsetSeconds,
        end: chunk.offsetSeconds + duration,
        zh: data.text.trim(),
        th: '',
      };
      chunkRawCues.push(cue);

    }

    const primary = applyHallucinationFilter(chunkRawCues, settings);
    const windows = retriesLeft ? await uncoveredWindows(chunk, primary).catch(() => []) : [];
    // Sample the beginning, middle and end first on long gaps.
    const priority = new Set([0, Math.floor(windows.length / 2), windows.length - 1]);
    const ordered = [...windows.filter((_, i) => priority.has(i)),
      ...windows.filter((_, i) => !priority.has(i))];
    for (const gaps of ordered) {
      if (!retriesLeft || !apiKeys[activeKeyIndex]) break;
      throwIfAborted(signal);
      const offset = gaps[0].start;
      const duration = gaps[gaps.length - 1].end - offset;
      try {
        const audio = await gapAudio(chunk, offset, duration, gaps);
        throwIfAborted(signal);
        if (!audio) continue;
        retriesLeft--;
        onProgress?.({ stage: 'transcribing', percent: basePercent,
          message: `ตรวจเสียงที่ขาดช่วง · วินาทีที่ ${Math.floor(chunk.offsetSeconds + offset)}` });
        const body = buildTranscriptionFormData(
          { ...chunk, blob: audio.blob, filename: 'gap.wav' }, usedModel, '', language,
        );
        const retry = await fetch(GROQ_ENDPOINT, {
          method: 'POST', body, signal,
          headers: { Authorization: `Bearer ${apiKeys[activeKeyIndex]}` },
        });
        if (!retry.ok) { retriesLeft = 0; break; }
        const result = await retry.json() as GroqTranscriptionResponse;
        for (const line of result.segments ?? []) {
          if (!line || typeof line.text !== 'string' || !line.text.trim() ||
              !isFiniteNumber(line.start) || !isFiniteNumber(line.end)) continue;
          const start = offset + line.start - 0.5;
          const end = offset + line.end - 0.5;
          const middle = (start + end) / 2;
          const gap = audio.audible.find(g => middle >= g.start && middle < g.end);
          if (!gap || end <= start) continue;
          const from = Math.max(start, gap.start);
          const to = Math.min(end, gap.end);
          if (to - from < (end - start) * 0.6) continue;
          chunkRawCues.push({
            id: 0, zh: line.text.trim(), th: '',
            start: chunk.offsetSeconds + from, end: chunk.offsetSeconds + to,
            noSpeechProb: line.no_speech_prob, avgLogprob: line.avg_logprob,
          });
        }
      } catch {
        throwIfAborted(signal);
        retriesLeft = 0;
      }
    }
    throwIfAborted(signal);
    chunkRawCues.sort((a, b) => a.start - b.start);
    for (const cue of chunkRawCues) {
      cue.sourceLanguage = language;
      cue.id = nextId++;
      rawCues.push(cue);
    }
    completedInRun += 1;

    const startIndex = rawCues.length - chunkRawCues.length;
    const contextStart = Math.max(0, startIndex - 12);
    const filteredChunkCues = applyHallucinationFilter(rawCues.slice(contextStart), settings)
      .slice(startIndex - contextStart);
    const transcribedUpToSec = chunk.offsetSeconds + chunk.durationSeconds;

    if (options?.onChunkCompleted) {
      await options.onChunkCompleted({
        chunkIndex: index,
        chunkTotal: chunks.length,
        chunk,
        chunkCues: filteredChunkCues,
        transcribedUpToSec,
        modelUsed: usedModel,
      });
    }

    onProgress?.({
      stage: 'transcribing',
      percent: Math.round(((index + 1) / chunks.length) * 100),
      message: `ถอดเสียงแล้ว ${chunkLabel} (${usedModel}) · บันทึกจุดค้างแล้ว`,
    });
  }

  throwIfAborted(signal);

  const filteredCues = applyHallucinationFilter(rawCues, settings);
  const activeCount = filteredCues.filter(cue => !cue.filteredOut).length;

  onProgress?.({
    stage: 'transcribing',
    percent: 100,
    message: `ถอดเสียงเรียบร้อยแล้ว ${activeCount}/${filteredCues.length} บรรทัด`,
  });

  return filteredCues;
}
