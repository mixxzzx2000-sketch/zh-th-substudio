import type {
  AppSettings,
  ProcessingProgress,
  SubtitleCue,
} from '../types';
import type { AudioChunk } from './ffmpegService';

const GROQ_ENDPOINT =
  'https://api.groq.com/openai/v1/audio/transcriptions';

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

async function readGroqError(response: Response): Promise<string> {
  const body = await response.text();

  try {
    const data = JSON.parse(body) as {
      error?: {
        message?: string;
        code?: string;
      } | string;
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

  let previousText = '';
  let consecutiveCount = 0;

  return cues.map(cue => {
    const text = cue.zh.trim();
    const normalized = normalizeSubtitleText(text);
    const searchable = text.normalize('NFKC').toLowerCase();

    if (normalized) {
      if (normalized === previousText) {
        consecutiveCount += 1;
      } else {
        previousText = normalized;
        consecutiveCount = 1;
      }
    }

    let filterReason: string | undefined;

    if (!normalized) {
      filterReason = 'empty-text';
    } else if (
      typeof cue.noSpeechProb === 'number' &&
      cue.noSpeechProb > settings.noSpeechThreshold
    ) {
      filterReason = 'high-no-speech';
    } else if (
      typeof cue.avgLogprob === 'number' &&
      cue.avgLogprob < settings.avgLogprobThreshold
    ) {
      filterReason = 'low-confidence';
    } else if (
      blacklist.some(entry => searchable.includes(entry))
    ) {
      filterReason = 'blacklist-match';
    } else if (consecutiveCount > 2) {
      filterReason = 'consecutive-duplicate';
    }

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
): Promise<SubtitleCue[]> {
  throwIfAborted(signal);

  const apiKey = settings.groqApiKey.trim();
  const prompt = settings.groqPrompt.trim();

  if (!apiKey) {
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

  const rawCues: SubtitleCue[] = [];
  let nextId = 1;

  for (let index = 0; index < chunks.length; index++) {
    throwIfAborted(signal);

    const chunk = chunks[index];
    const chunkLabel = `${index + 1}/${chunks.length}`;

    if (chunk.blob.size === 0) {
      throw new Error(`ไฟล์เสียงส่วนที่ ${chunkLabel} ว่างเปล่า`);
    }

    onProgress?.({
      stage: 'transcribing',
      percent: Math.floor((index / chunks.length) * 100),
      message: `กำลังถอดเสียงภาษาจีน ${chunkLabel}`,
    });

    const formData = new FormData();

    formData.append('file', chunk.blob, chunk.filename);
    formData.append('model', settings.groqModel);
    formData.append('language', 'zh');
    formData.append('response_format', 'verbose_json');
    formData.append('timestamp_granularities[]', 'segment');
    formData.append('temperature', '0');

    if (prompt) {
      formData.append('prompt', prompt);
    }

    const response = await fetch(GROQ_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      body: formData,
      signal,
    });

    throwIfAborted(signal);

    if (!response.ok) {
      const message = await readGroqError(response);

      throwIfAborted(signal);

      throw new Error(
        `Groq HTTP ${response.status} · ส่วนที่ ${chunkLabel}: ${message}`,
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

    if (Array.isArray(data.segments) && data.segments.length > 0) {
      for (const segment of data.segments) {
        throwIfAborted(signal);

        if (
          !segment ||
          typeof segment.text !== 'string' ||
          !isFiniteNumber(segment.start) ||
          !isFiniteNumber(segment.end) ||
          segment.start < 0 ||
          segment.end < segment.start
        ) {
          continue;
        }

        rawCues.push({
          id: nextId++,
          start: chunk.offsetSeconds + segment.start,
          end: chunk.offsetSeconds + segment.end,
          zh: segment.text.trim(),
          th: '',
          noSpeechProb: isFiniteNumber(segment.no_speech_prob)
            ? segment.no_speech_prob
            : undefined,
          avgLogprob: isFiniteNumber(segment.avg_logprob)
            ? segment.avg_logprob
            : undefined,
        });
      }
    } else if (typeof data.text === 'string' && data.text.trim()) {
      const duration =
        isFiniteNumber(data.duration) && data.duration > 0
          ? Math.min(data.duration, chunk.durationSeconds)
          : chunk.durationSeconds;

      rawCues.push({
        id: nextId++,
        start: chunk.offsetSeconds,
        end: chunk.offsetSeconds + duration,
        zh: data.text.trim(),
        th: '',
      });
    }

    onProgress?.({
      stage: 'transcribing',
      percent: Math.round(((index + 1) / chunks.length) * 100),
      message: `ถอดเสียงแล้ว ${chunkLabel} · ${rawCues.length} บรรทัด`,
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
