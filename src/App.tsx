import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertCircle,
  ArrowRight,
  Captions,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Copy,
  Cpu,
  Download,
  FileVideo,
  Languages,
  ListFilter,
  Mic,
  Play,
  RotateCcw,
  Scissors,
  Search,
  Settings2,
  Upload,
  X,
} from 'lucide-react';
import SettingsModal from './components/SettingsModal';
import {
  OPENROUTER_MODEL_PRESETS,
  type AppSettings,
  type BatchState,
  type ProcessingProgress,
  type ProcessingStage,
  type SubtitleCue,
  type SubtitleDisplayMode,
  type TrimRange,
} from './types';
import {
  copyToClipboard,
  downloadFile,
  formatDisplayTime,
  formatSrtTimestamp,
  generateSrt,
  loadSettings,
  parseDisplayTime,
  saveSettings,
} from './utils/srt';
import {
  extractAudioChunks,
  terminateFFmpeg,
  trimVideoLossless,
} from './services/ffmpegService';
import {
  applyHallucinationFilter,
  transcribeAudioChunks,
} from './services/groqService';
import {
  buildTranslationBatches,
  translateAllBatches,
  translateSingleBatch,
} from './services/openrouterService';

const IDLE: ProcessingProgress = {
  stage: 'idle',
  percent: 0,
  message: '',
};

const PAGE_SIZE = 40;

const DISPLAY_MODES: {
  value: SubtitleDisplayMode;
  label: string;
}[] = [
  { value: 'th', label: 'ไทย' },
  { value: 'both', label: 'จีน + ไทย' },
  { value: 'zh', label: '中文' },
  { value: 'off', label: 'ปิด' },
];

const FILTER_REASONS: Record<string, string> = {
  'empty-text': 'ไม่มีข้อความ',
  'high-no-speech': 'ตรวจพบช่วงไม่มีเสียงพูด',
  'low-confidence': 'ความมั่นใจต่ำ',
  'blacklist-match': 'ตรงกับรายการกรอง',
  'consecutive-duplicate': 'ข้อความซ้ำต่อเนื่อง',
};

const BATCH_LABELS: Record<BatchState['status'], string> = {
  idle: 'รอแปล',
  translating: 'กำลังแปล',
  done: 'สำเร็จ',
  error: 'ผิดพลาด',
};

const BATCH_COLORS: Record<BatchState['status'], string> = {
  idle: 'border-white/10 bg-white/[0.03] text-slate-400',
  translating: 'border-blue-400/40 bg-blue-400/10 text-blue-200',
  done: 'border-emerald-400/25 bg-emerald-400/10 text-emerald-300',
  error: 'border-rose-400/35 bg-rose-400/10 text-rose-300',
};

type ExportMode = Exclude<SubtitleDisplayMode, 'off'>;

type Notice = {
  type: 'success' | 'error' | 'info';
  message: string;
};

type ProgressCallback = (progress: ProcessingProgress) => void;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  if (bytes < 1024 ** 3) {
    return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  }

  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function editableTime(seconds: number): string {
  return formatSrtTimestamp(seconds).replace(',', '.');
}

function isFFmpegStage(stage: ProcessingStage): boolean {
  return (
    stage === 'loading-ffmpeg' ||
    stage === 'trimming' ||
    stage === 'extracting-audio'
  );
}

function mergeTranslations(
  cues: SubtitleCue[],
  batchIndex: number,
  translations: Record<number, string>,
): SubtitleCue[] {
  return cues.map(cue =>
    Object.prototype.hasOwnProperty.call(translations, cue.id)
      ? {
          ...cue,
          th: translations[cue.id],
          batchIndex,
        }
      : cue,
  );
}

export default function App() {
  const [settings, setSettings] = useState<AppSettings>(loadSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const [file, setFile] = useState<File | null>(null);
  const [videoURL, setVideoURL] = useState('');
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [dragging, setDragging] = useState(false);

  const [range, setRange] = useState<TrimRange>({
    start: 0,
    end: 0,
  });

  const [trimmedVideo, setTrimmedVideo] = useState<Blob | null>(null);
  const [transcriptRange, setTranscriptRange] = useState<TrimRange | null>(null);

  const [cues, setCues] = useState<SubtitleCue[]>([]);
  const [batchStates, setBatchStates] = useState<Record<number, BatchState>>({});
  const [displayMode, setDisplayMode] = useState<SubtitleDisplayMode>('both');
  const [exportMode, setExportMode] = useState<ExportMode>('th');
  const [relativeTime, setRelativeTime] = useState(true);

  const [showFiltered, setShowFiltered] = useState(false);
  const [onlyUntranslated, setOnlyUntranslated] = useState(false);
  const [followPlayback, setFollowPlayback] = useState(true);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);

  const [processing, setProcessing] = useState<ProcessingProgress>(IDLE);
  const [notice, setNotice] = useState<Notice | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stageRef = useRef<ProcessingStage>('idle');
  const previewEndRef = useRef<number | null>(null);

  const isProcessing = processing.stage !== 'idle';
  const ready = Boolean(file && videoURL && duration > 0);
  const selectedDuration = Math.max(0, range.end - range.start);
  const canProcess = ready && selectedDuration > 0 && !isProcessing;

  const baseName = file?.name.replace(/\.[^.]+$/, '') || 'substudio';

  const modelOptions = useMemo(() => {
    if (
      OPENROUTER_MODEL_PRESETS.some(
        model => model.id === settings.openrouterModel,
      )
    ) {
      return OPENROUTER_MODEL_PRESETS;
    }

    return [
      ...OPENROUTER_MODEL_PRESETS,
      {
        id: settings.openrouterModel,
        label: settings.openrouterModel,
      },
    ];
  }, [settings.openrouterModel]);

  const activeCues = useMemo(
    () => cues.filter(cue => !cue.filteredOut),
    [cues],
  );

  const translatedCount = useMemo(
    () => activeCues.filter(cue => cue.th.trim()).length,
    [activeCues],
  );

  const filteredCount = cues.length - activeCues.length;

  const { batches, initialStates } = useMemo(
    () => buildTranslationBatches(cues, settings.batchSize),
    [cues, settings.batchSize],
  );

  const states = useMemo(
    () => initialStates.map(state => batchStates[state.batchIndex] ?? state),
    [initialStates, batchStates],
  );

  const failedStates = states.filter(state => state.status === 'error');
  const completedBatches = states.filter(state => state.status === 'done').length;

  const currentCue = useMemo(() => {
    if (activeCues.length === 0) return undefined;

    let low = 0;
    let high = activeCues.length - 1;
    let candidate = -1;

    while (low <= high) {
      const middle = Math.floor((low + high) / 2);

      if (activeCues[middle].start <= currentTime) {
        candidate = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }

    if (
      candidate >= 0 &&
      currentTime < activeCues[candidate].end
    ) {
      return activeCues[candidate];
    }

    return undefined;
  }, [activeCues, currentTime]);

  const visibleCues = useMemo(() => {
    const query = search.trim().toLowerCase();

    return cues.filter(cue => {
      if (!showFiltered && cue.filteredOut) return false;
      if (onlyUntranslated && (cue.filteredOut || cue.th.trim())) return false;

      return (
        !query ||
        cue.zh.toLowerCase().includes(query) ||
        cue.th.toLowerCase().includes(query) ||
        String(cue.id) === query
      );
    });
  }, [cues, showFiltered, onlyUntranslated, search]);

  const pageCount = Math.max(1, Math.ceil(visibleCues.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount - 1);

  const pageCues = useMemo(
    () =>
      visibleCues.slice(
        currentPage * PAGE_SIZE,
        (currentPage + 1) * PAGE_SIZE,
      ),
    [visibleCues, currentPage],
  );

  const currentCueId = currentCue?.id;

  const exportCues = useMemo(() => {
    const offset = relativeTime ? transcriptRange?.start ?? 0 : 0;

    return activeCues.map(cue => ({
      ...cue,
      start: Math.max(0, cue.start - offset),
      end: Math.max(0, cue.end - offset),
    }));
  }, [activeCues, relativeTime, transcriptRange]);

  const srtContent = useMemo(
    () => generateSrt(exportCues, exportMode),
    [exportCues, exportMode],
  );

  useEffect(() => {
    if (!file) return;

    const url = URL.createObjectURL(file);

    setVideoURL(url);

    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      terminateFFmpeg();
    };
  }, []);

  useEffect(() => {
    if (!isProcessing || !('wakeLock' in navigator)) return;

    let lock: WakeLockSentinel | null = null;
    let disposed = false;
    let requesting = false;

    async function acquireWakeLock() {
      if (
        disposed ||
        requesting ||
        document.visibilityState !== 'visible' ||
        (lock && !lock.released)
      ) {
        return;
      }

      requesting = true;

      try {
        const sentinel = await navigator.wakeLock.request('screen');

        if (disposed || document.visibilityState !== 'visible') {
          await sentinel.release();
        } else {
          lock = sentinel;
        }
      } catch {
        // Safari may deny wake locks in low power mode.
      } finally {
        requesting = false;
      }
    }

    function handleVisibility() {
      if (document.visibilityState === 'visible') {
        void acquireWakeLock();
      }
    }

    void acquireWakeLock();

    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      disposed = true;

      document.removeEventListener('visibilitychange', handleVisibility);

      if (lock && !lock.released) {
        void lock.release().catch(() => undefined);
      }
    };
  }, [isProcessing]);

  const syncPlayback = useCallback(() => {
    const video = videoRef.current;

    if (!video) return;

    const previewEnd = previewEndRef.current;

    if (previewEnd !== null && video.currentTime >= previewEnd) {
      previewEndRef.current = null;
      video.pause();
      video.currentTime = previewEnd;
      setCurrentTime(previewEnd);
      return;
    }

    setCurrentTime(Math.floor(video.currentTime * 30) / 30);
  }, []);

  useEffect(() => {
    if (!playing) return;

    let frame = 0;

    function tick() {
      syncPlayback();

      if (videoRef.current && !videoRef.current.paused) {
        frame = requestAnimationFrame(tick);
      }
    }

    frame = requestAnimationFrame(tick);

    return () => cancelAnimationFrame(frame);
  }, [playing, syncPlayback]);

  useEffect(() => {
    if (!followPlayback || currentCueId === undefined) return;

    const index = visibleCues.findIndex(cue => cue.id === currentCueId);

    if (index < 0) return;

    const targetPage = Math.floor(index / PAGE_SIZE);

    if (targetPage !== currentPage) {
      setPage(targetPage);
      return;
    }

    const container = listRef.current;
    const row = container?.querySelector<HTMLElement>(
      `[data-cue-id="${currentCueId}"]`,
    );

    if (!container || !row) return;

    const outer = container.getBoundingClientRect();
    const inner = row.getBoundingClientRect();

    if (inner.top < outer.top || inner.bottom > outer.bottom) {
      container.scrollTo({
        top:
          container.scrollTop +
          inner.top -
          outer.top -
          (outer.height - inner.height) / 2,
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'auto'
          : 'smooth',
      });
    }
  }, [currentCueId, currentPage, followPlayback, visibleCues]);

  function notify(type: Notice['type'], message: string) {
    setNotice({ type, message });
  }

  function commitSettings(next: AppSettings) {
    saveSettings(next);

    const filtered = applyHallucinationFilter(cues, next);

    const membershipChanged = filtered.some(
      (cue, index) => cue.filteredOut !== cues[index].filteredOut,
    );

    if (membershipChanged || settings.batchSize !== next.batchSize) {
      setBatchStates({});
      setPage(0);
    }

    setSettings(next);
    setCues(filtered);
    notify('success', 'บันทึกการตั้งค่าเรียบร้อยแล้ว');
  }

  function changeModel(model: string) {
    try {
      const next = { ...settings, openrouterModel: model };

      saveSettings(next);
      setSettings(next);

      notify('success', 'เปลี่ยนโมเดลและบันทึกการตั้งค่าแล้ว');
    } catch (error) {
      notify('error', errorMessage(error));
    }
  }

  function toggleFilter() {
    try {
      commitSettings({
        ...settings,
        enableHallucinationFilter: !settings.enableHallucinationFilter,
      });
    } catch (error) {
      notify('error', errorMessage(error));
    }
  }

  function selectFile(next: File) {
    if (abortRef.current) return;

    if (
      !next.type.startsWith('video/') &&
      !/\.(mp4|mov|mkv|m4v|webm)$/i.test(next.name)
    ) {
      notify('error', 'กรุณาเลือกไฟล์วิดีโอที่รองรับ');
      return;
    }

    if (next.size === 0) {
      notify('error', 'ไฟล์วิดีโอว่างเปล่า');
      return;
    }

    if (
      cues.length > 0 &&
      !window.confirm('เปลี่ยนวิดีโอและล้างคำบรรยายปัจจุบันหรือไม่?')
    ) {
      return;
    }

    videoRef.current?.pause();
    previewEndRef.current = null;

    setVideoURL('');
    setFile(next);
    setDuration(0);
    setCurrentTime(0);
    setPlaying(false);
    setRange({ start: 0, end: 0 });
    setTrimmedVideo(null);
    setTranscriptRange(null);
    setCues([]);
    setBatchStates({});
    setSearch('');
    setPage(0);
    setShowFiltered(false);
    setOnlyUntranslated(false);
    setFollowPlayback(true);
    setNotice(null);
  }

  function handleMetadata() {
    const video = videoRef.current;

    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) {
      notify('error', 'Safari ไม่สามารถอ่านระยะเวลาของวิดีโอนี้ได้');
      return;
    }

    setDuration(video.duration);
    setRange({ start: 0, end: video.duration });
    setCurrentTime(0);
  }

  function seekTo(seconds: number) {
    const video = videoRef.current;

    if (!video || !ready || !Number.isFinite(seconds)) return;

    const nextTime = Math.max(0, Math.min(duration, seconds));

    previewEndRef.current = null;
    video.currentTime = nextTime;
    setCurrentTime(nextTime);
  }

  function updateRange(key: keyof TrimRange, value: number) {
    if (!ready || isProcessing || !Number.isFinite(value)) return;

    const minimum = Math.min(0.1, duration);

    const next =
      key === 'start'
        ? {
            start: Math.max(0, Math.min(value, range.end - minimum)),
            end: range.end,
          }
        : {
            start: range.start,
            end: Math.min(duration, Math.max(value, range.start + minimum)),
          };

    previewEndRef.current = null;
    setRange(next);
    setTrimmedVideo(null);
  }

  function commitTime(
    key: keyof TrimRange,
    input: HTMLInputElement,
  ) {
    const parsed = parseDisplayTime(input.value);

    if (
      parsed === null ||
      parsed > duration + 0.001 ||
      (key === 'start' && parsed >= range.end) ||
      (key === 'end' && parsed <= range.start)
    ) {
      input.value = editableTime(range[key]);
      notify('error', 'เวลาไม่ถูกต้อง กรุณาใช้ HH:MM:SS.mmm หรือ MM:SS.d');
      return;
    }

    const value = Math.min(parsed, duration);

    updateRange(key, value);
    input.value = editableTime(value);
  }

  function resetRange() {
    previewEndRef.current = null;
    setRange({ start: 0, end: duration });
    setTrimmedVideo(null);
  }

  async function playSelection(start: number, end: number) {
    const video = videoRef.current;

    if (!video || end <= start) return;

    try {
      video.currentTime = start;
      previewEndRef.current = end;
      setCurrentTime(start);

      await video.play();
    } catch (error) {
      previewEndRef.current = null;

      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        notify('error', 'ไม่สามารถเล่นวิดีโอได้ใน Safari');
      }
    }
  }

  function cancelProcessing() {
    const controller = abortRef.current;

    if (!controller) return;

    controller.abort();

    if (isFFmpegStage(stageRef.current)) {
      terminateFFmpeg();
    }

    abortRef.current = null;
    stageRef.current = 'idle';

    setProcessing(IDLE);

    setBatchStates(previous => {
      const next = { ...previous };

      for (const [index, state] of Object.entries(next)) {
        if (state.status === 'translating') {
          next[Number(index)] = {
            ...state,
            status: 'error',
            errorMessage: 'ยกเลิกการแปลชุดนี้แล้ว',
          };
        }
      }

      return next;
    });

    notify('info', 'ยกเลิกแล้ว ข้อมูลที่ประมวลผลสำเร็จยังคงอยู่');
  }

  async function runJob(
    stage: ProcessingStage,
    message: string,
    job: (signal: AbortSignal, report: ProgressCallback) => Promise<void>,
  ) {
    if (abortRef.current) return;

    const controller = new AbortController();

    abortRef.current = controller;
    stageRef.current = stage;

    setNotice(null);
    setProcessing({ stage, percent: 0, message });

    const report: ProgressCallback = progress => {
      if (controller.signal.aborted || abortRef.current !== controller) return;

      stageRef.current = progress.stage;

      setProcessing({
        ...progress,
        percent: Number.isFinite(progress.percent)
          ? Math.min(100, Math.max(0, progress.percent))
          : 0,
      });
    };

    try {
      await job(controller.signal, report);
    } catch (error) {
      if (
        !controller.signal.aborted &&
        abortRef.current === controller
      ) {
        notify('error', errorMessage(error));
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        stageRef.current = 'idle';
        setProcessing(IDLE);
      }
    }
  }

  function releaseMemory() {
    if (abortRef.current) return;

    terminateFFmpeg();
    setTrimmedVideo(null);

    notify('success', 'คืนหน่วยความจำ FFmpeg และไฟล์ตัดชั่วคราวแล้ว');
  }

  function trimVideo() {
    if (!file || !canProcess) return;

    const source = file;
    const selection = { ...range };

    videoRef.current?.pause();
    setTrimmedVideo(null);

    void runJob('loading-ffmpeg', 'กำลังเตรียม FFmpeg', async (signal, report) => {
      const blob = await trimVideoLossless(source, selection, report);

      if (signal.aborted) return;

      setTrimmedVideo(blob);
      notify('success', 'ตัดวิดีโอสำเร็จ พร้อมดาวน์โหลด MP4');
    });
  }

  function ensureKeys(requireGroq: boolean, requireRouter: boolean): boolean {
    if (requireGroq && !settings.groqApiKey.trim()) {
      notify('error', 'กรุณาระบุ Groq API Key ก่อนถอดเสียง');
      setSettingsOpen(true);
      return false;
    }

    if (
      requireRouter &&
      (!settings.openrouterApiKey.trim() || !settings.openrouterModel.trim())
    ) {
      notify('error', 'กรุณาระบุ OpenRouter API Key และ Model ID');
      setSettingsOpen(true);
      return false;
    }

    return true;
  }

  async function translateCues(
    sourceCues: SubtitleCue[],
    signal: AbortSignal,
    report: ProgressCallback,
  ) {
    if (signal.aborted) return;

    const plan = buildTranslationBatches(sourceCues, settings.batchSize);

    if (!plan.batches.length) {
      notify('info', 'ไม่มีคำบรรยายที่ผ่านตัวกรองสำหรับแปล');
      return;
    }

    let failed = 0;
    let received = 0;

    setBatchStates({});

    report({
      stage: 'translating',
      percent: 0,
      message: 'กำลังเตรียมชุดคำแปล',
    });

    await translateAllBatches(
      sourceCues,
      settings,
      {
        onBatchState: state => {
          if (signal.aborted) return;

          if (state.status === 'error') failed += 1;

          setBatchStates(previous => ({
            ...previous,
            [state.batchIndex]: state,
          }));
        },

        onBatchTranslated: (batchIndex, translatedMap) => {
          if (signal.aborted) return;

          received += Object.keys(translatedMap).length;

          setCues(previous =>
            mergeTranslations(previous, batchIndex, translatedMap),
          );
        },

        onProgress: report,
      },
      signal,
    );

    if (signal.aborted) return;

    const expected = plan.batches.reduce(
      (total, batch) => total + batch.length,
      0,
    );

    if (failed > 0) {
      notify(
        'error',
        `แปลแล้ว ${received}/${expected} บรรทัด มี ${failed} ชุดที่ต้องลองใหม่`,
      );
    } else if (received < expected) {
      notify(
        'info',
        `ได้รับคำแปล ${received}/${expected} บรรทัด ตรวจสอบชุดที่มีคำแปลไม่ครบ`,
      );
    } else {
      notify('success', `แปลสำเร็จ ${received} บรรทัด`);
    }
  }

  function transcribe(withTranslation: boolean) {
    if (!file || !canProcess || !ensureKeys(true, withTranslation)) return;

    if (
      cues.length > 0 &&
      !window.confirm('ถอดเสียงใหม่และแทนที่คำบรรยายปัจจุบันหรือไม่?')
    ) {
      return;
    }

    const source = file;
    const selection = { ...range };

    videoRef.current?.pause();

    void runJob('loading-ffmpeg', 'กำลังเตรียม FFmpeg', async (signal, report) => {
      const chunks = await extractAudioChunks(source, selection, report);

      if (signal.aborted) return;

      terminateFFmpeg();

      report({
        stage: 'transcribing',
        percent: 0,
        message: 'กำลังส่งเสียงไปยัง Groq Whisper',
      });

      const result = await transcribeAudioChunks(
        chunks,
        settings,
        report,
        signal,
      );

      chunks.length = 0;

      if (signal.aborted) return;

      setCues(result);
      setTranscriptRange(selection);
      setBatchStates({});
      setSearch('');
      setPage(0);
      setOnlyUntranslated(false);
      setShowFiltered(false);
      setFollowPlayback(true);
      setRelativeTime(true);

      const count = result.filter(cue => !cue.filteredOut).length;

      if (!count) {
        notify(
          'info',
          result.length
            ? 'ทุกบรรทัดถูกกรองออก สามารถตรวจสอบได้ในรายการคำบรรยาย'
            : 'ไม่พบเสียงพูดในช่วงเวลาที่เลือก',
        );
        return;
      }

      if (withTranslation) {
        await translateCues(result, signal, report);
      } else {
        notify('success', `ถอดเสียงสำเร็จ ${count}/${result.length} บรรทัด`);
      }
    });
  }

  function translateAll() {
    if (!activeCues.length || !ensureKeys(false, true)) return;

    if (
      translatedCount > 0 &&
      !window.confirm('แปลทุกชุดใหม่และแทนที่คำแปลที่ได้รับกลับมาหรือไม่?')
    ) {
      return;
    }

    void runJob(
      'translating',
      'กำลังเตรียมคำแปล',
      (signal, report) => translateCues(cues, signal, report),
    );
  }

  function retryBatch(batchIndex: number) {
    const batch = batches[batchIndex];
    const initial = initialStates[batchIndex];

    if (!batch?.length || !initial || !ensureKeys(false, true)) return;

    const context =
      batchIndex > 0 ? batches[batchIndex - 1].slice(-3) : [];

    void runJob(
      'translating',
      `กำลังแปลชุดที่ ${batchIndex + 1}`,
      async (signal, report) => {
        setBatchStates(previous => ({
          ...previous,
          [batchIndex]: {
            ...initial,
            status: 'translating',
          },
        }));

        report({
          stage: 'translating',
          percent: 10,
          message: `กำลังแปลชุดที่ ${batchIndex + 1}/${batches.length}`,
        });

        try {
          const translatedMap = await translateSingleBatch(
            batch,
            context,
            settings,
            signal,
          );

          if (signal.aborted) return;

          setCues(previous =>
            mergeTranslations(previous, batchIndex, translatedMap),
          );

          setBatchStates(previous => ({
            ...previous,
            [batchIndex]: {
              ...initial,
              status: 'done',
            },
          }));

          const count = Object.keys(translatedMap).length;

          report({
            stage: 'translating',
            percent: 100,
            message: `แปลชุดที่ ${batchIndex + 1} เรียบร้อยแล้ว`,
          });

          notify(
            count === batch.length ? 'success' : 'info',
            `ชุดที่ ${batchIndex + 1} ได้รับคำแปล ${count}/${batch.length} บรรทัด`,
          );
        } catch (error) {
          if (signal.aborted) return;

          setBatchStates(previous => ({
            ...previous,
            [batchIndex]: {
              ...initial,
              status: 'error',
              errorMessage: errorMessage(error),
            },
          }));

          throw error;
        }
      },
    );
  }

  function editCue(id: number, field: 'zh' | 'th', value: string) {
    if (isProcessing) return;

    setCues(previous =>
      previous.map(cue =>
        cue.id === id ? { ...cue, [field]: value } : cue,
      ),
    );
  }

  function reapplyFilter() {
    const next = applyHallucinationFilter(cues, settings);

    if (
      next.some((cue, index) => cue.filteredOut !== cues[index].filteredOut)
    ) {
      setBatchStates({});
    }

    setCues(next);
  }

  function changePage(next: number) {
    setFollowPlayback(false);
    setPage(Math.max(0, Math.min(pageCount - 1, next)));

    if (listRef.current) {
      listRef.current.scrollTop = 0;
    }
  }

  function downloadSrt(mode: ExportMode) {
    const content = generateSrt(exportCues, mode);

    if (!content) {
      notify('info', 'ยังไม่มีข้อความสำหรับส่งออกในภาษาที่เลือก');
      return;
    }

    const language = mode === 'both' ? 'ZH-TH' : mode.toUpperCase();

    downloadFile(
      content,
      `${baseName}_${language}.srt`,
      'application/x-subrip;charset=utf-8',
    );

    notify('success', `เตรียมไฟล์ ${language}.srt แล้ว`);
  }

  async function copySrt() {
    if (!srtContent) return;

    const copied = await copyToClipboard(srtContent);

    notify(
      copied ? 'success' : 'error',
      copied ? 'คัดลอก SRT แล้ว' : 'Safari ไม่อนุญาตให้คัดลอกข้อความ',
    );
  }

  return (
    <div className="safe-area min-h-screen">
      <div className="mx-auto max-w-[1800px] space-y-5 px-3 py-4 sm:px-5 lg:px-7">
        <header className="glass-panel flex flex-wrap items-center justify-between gap-4 p-4 sm:p-5">
          <div className="flex items-center gap-3">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-blue-300/20 bg-blue-400/10 text-blue-200">
              <Captions size={27} strokeWidth={1.7} />
            </div>

            <div>
              <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">
                ZH→TH SubStudio
              </h1>
              <p className="text-xs text-studio-muted">
                Video trimming · Verbatim subtitles
              </p>
            </div>
          </div>

          <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
            <select
              className="glass-input min-w-0 flex-1 sm:w-60 lg:w-72"
              aria-label="เลือกโมเดล OpenRouter"
              value={settings.openrouterModel}
              disabled={isProcessing}
              onChange={event => changeModel(event.target.value)}
            >
              {modelOptions.map(model => (
                <option key={model.id} value={model.id}>
                  {model.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              className="glass-btn shrink-0 px-3 text-studio-muted"
              aria-label="Release RAM"
              title="Release RAM"
              disabled={isProcessing}
              onClick={releaseMemory}
            >
              <Cpu size={20} />
            </button>

            <button
              type="button"
              className="glass-btn shrink-0 px-3"
              aria-label="ตั้งค่า"
              disabled={isProcessing}
              onClick={() => setSettingsOpen(true)}
            >
              <Settings2 size={20} />
              <span className="hidden md:inline">ตั้งค่า</span>
            </button>
          </div>
        </header>

        {isProcessing && (
          <section
            className="glass-panel space-y-3 p-4 sm:p-5"
            aria-live="polite"
          >
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-3">
                  <p className="text-sm font-medium text-blue-100">
                    {processing.message}
                  </p>
                  <span className="tabular-time text-sm text-blue-300">
                    {Math.round(processing.percent)}%
                  </span>
                </div>

                <div
                  role="progressbar"
                  aria-label="ความคืบหน้า"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(processing.percent)}
                  className="mt-3 h-2 overflow-hidden rounded-full bg-white/[0.08]"
                >
                  <div
                    className="glass-transition h-full rounded-full bg-gradient-to-r from-blue-500 via-blue-300 to-cyan-200"
                    style={{ width: `${processing.percent}%` }}
                  />
                </div>
              </div>

              <button
                type="button"
                className="glass-btn shrink-0 border-rose-300/20 text-rose-200"
                onClick={cancelProcessing}
              >
                <X size={18} />
                ยกเลิก
              </button>
            </div>

            <p className="flex items-center gap-2 text-xs text-amber-200/80">
              <AlertCircle size={15} />
              เปิดหน้าจอค้างไว้ระหว่างประมวลผล
            </p>
          </section>
        )}

        {notice && (
          <div
            role={notice.type === 'error' ? 'alert' : 'status'}
            className={`glass-card flex items-center gap-3 py-3 ${
              notice.type === 'error'
                ? 'border-rose-400/25 text-rose-200'
                : notice.type === 'success'
                  ? 'border-emerald-400/20 text-emerald-200'
                  : 'border-blue-400/20 text-blue-200'
            }`}
          >
            {notice.type === 'success' ? (
              <CheckCircle2 size={20} className="shrink-0" />
            ) : (
              <AlertCircle size={20} className="shrink-0" />
            )}

            <p className="min-w-0 flex-1 break-words text-sm">
              {notice.message}
            </p>

            <button
              type="button"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl"
              aria-label="ปิดข้อความ"
              onClick={() => setNotice(null)}
            >
              <X size={19} />
            </button>
          </div>
        )}

        <main className="grid grid-cols-1 items-start gap-5 lg:grid-cols-12">
          <div className="min-w-0 space-y-5 lg:col-span-7">
            <section className="glass-panel space-y-4 p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <FileVideo
                    size={21}
                    className="shrink-0 text-studio-accent"
                  />

                  <div className="min-w-0">
                    <h2 className="truncate font-semibold">
                      {file?.name ?? 'วิดีโอต้นฉบับ'}
                    </h2>

                    <p className="text-xs text-studio-muted">
                      {file
                        ? `${formatFileSize(file.size)} · ${formatDisplayTime(duration)}`
                        : 'MP4 · MOV · MKV'}
                    </p>
                  </div>
                </div>

                <input
                  ref={fileRef}
                  type="file"
                  accept="video/*,.mp4,.mov,.mkv"
                  hidden
                  disabled={isProcessing}
                  onChange={event => {
                    const next = event.target.files?.[0];
                    event.target.value = '';

                    if (next) selectFile(next);
                  }}
                />

                <button
                  type="button"
                  className="glass-btn shrink-0"
                  disabled={isProcessing}
                  onClick={() => fileRef.current?.click()}
                >
                  <Upload size={18} />
                  {file ? 'เปลี่ยนไฟล์' : 'เลือกไฟล์'}
                </button>
              </div>

              <div
                className={`glass-transition relative flex aspect-video w-full items-center justify-center overflow-hidden rounded-2xl border bg-black ${
                  dragging
                    ? 'border-blue-300 ring-4 ring-blue-400/15'
                    : 'border-white/10'
                }`}
                onDragOver={event => {
                  event.preventDefault();

                  if (!isProcessing) setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={event => {
                  event.preventDefault();
                  setDragging(false);

                  const next = event.dataTransfer.files[0];

                  if (next && !isProcessing) selectFile(next);
                }}
              >
                {videoURL ? (
                  <>
                    <video
                      key={videoURL}
                      ref={videoRef}
                      src={videoURL}
                      playsInline
                      controls
                      preload="metadata"
                      className="h-full w-full object-contain"
                      onLoadedMetadata={handleMetadata}
                      onTimeUpdate={syncPlayback}
                      onSeeked={syncPlayback}
                      onPlay={() => setPlaying(true)}
                      onPause={() => {
                        setPlaying(false);
                        previewEndRef.current = null;
                        syncPlayback();
                      }}
                      onEnded={() => {
                        setPlaying(false);
                        previewEndRef.current = null;
                      }}
                      onError={() => {
                        setPlaying(false);
                        setDuration(0);
                        notify(
                          'error',
                          'Safari ไม่สามารถเล่นไฟล์นี้ได้ กรุณาตรวจสอบรูปแบบวิดีโอและตัวเข้ารหัส',
                        );
                      }}
                    />

                    {displayMode !== 'off' && currentCue && (
                      <div className="pointer-events-none absolute inset-x-[4%] bottom-[16%] z-10 flex flex-col items-center gap-1 text-center">
                        {(displayMode === 'both' || displayMode === 'zh') &&
                          currentCue.zh && (
                            <div
                              lang="zh"
                              className="max-w-full whitespace-pre-wrap break-words rounded-lg bg-black/65 px-3 py-1 text-[clamp(14px,1.8vw,24px)] font-medium leading-snug text-slate-100"
                              style={{
                                textShadow: '0 2px 5px rgba(0,0,0,0.95)',
                              }}
                            >
                              {currentCue.zh}
                            </div>
                          )}

                        {(displayMode === 'both' || displayMode === 'th') &&
                          currentCue.th && (
                            <div
                              lang="th"
                              className="max-w-full whitespace-pre-wrap break-words rounded-lg bg-black/70 px-3 py-1 text-[clamp(16px,2.1vw,29px)] font-semibold leading-snug text-white"
                              style={{
                                textShadow: '0 2px 5px rgba(0,0,0,0.95)',
                              }}
                            >
                              {currentCue.th}
                            </div>
                          )}
                      </div>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    className="glass-transition flex h-full w-full flex-col items-center justify-center gap-4 bg-gradient-to-br from-slate-900/90 to-[#080d18] px-5"
                    disabled={isProcessing}
                    onClick={() => fileRef.current?.click()}
                  >
                    <div className="flex h-16 w-16 items-center justify-center rounded-2xl border border-blue-200/15 bg-blue-300/10 text-blue-200">
                      <Upload size={30} strokeWidth={1.5} />
                    </div>

                    <div className="space-y-1">
                      <p className="font-medium text-slate-100 sm:text-lg">
                        แตะเพื่อเลือกวิดีโอ
                      </p>
                      <p className="text-sm text-studio-muted">
                        หรือลากไฟล์มาวางที่นี่
                      </p>
                    </div>
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="tabular-time flex items-center gap-2 text-sm">
                  <Clock3 size={16} className="text-studio-muted" />
                  <span className="text-blue-200">
                    {formatDisplayTime(currentTime)}
                  </span>
                  <span className="text-slate-600">/</span>
                  <span className="text-studio-muted">
                    {formatDisplayTime(duration)}
                  </span>
                </div>

                <div
                  className="grid grid-cols-4 gap-1.5"
                  aria-label="ภาษาคำบรรยายบนวิดีโอ"
                >
                  {DISPLAY_MODES.map(mode => (
                    <button
                      key={mode.value}
                      type="button"
                      className="glass-btn px-2 text-xs sm:px-3 sm:text-sm"
                      aria-pressed={displayMode === mode.value}
                      onClick={() => setDisplayMode(mode.value)}
                    >
                      {mode.label}
                    </button>
                  ))}
                </div>
              </div>
            </section>

            <section className="glass-panel space-y-5 p-4 sm:p-5">
              <div className="flex items-center justify-between gap-3">
                <h2 className="flex items-center gap-2 font-semibold">
                  <Scissors size={20} className="text-studio-accent" />
                  เลือกช่วงวิดีโอ
                </h2>

                <button
                  type="button"
                  className="glass-btn px-3 text-sm"
                  disabled={!ready || isProcessing}
                  onClick={resetRange}
                >
                  <RotateCcw size={16} />
                  รีเซ็ต
                </button>
              </div>

              <div className="glass-card space-y-4">
                <div className="flex items-center justify-between gap-3 text-sm">
                  <span className="text-studio-muted">ระยะเวลาที่เลือก</span>
                  <span className="tabular-time font-medium text-blue-200">
                    {formatDisplayTime(selectedDuration)}
                  </span>
                </div>

                <div className="relative h-2 overflow-hidden rounded-full bg-white/10">
                  {duration > 0 && (
                    <>
                      <div
                        className="absolute inset-y-0 rounded-full bg-gradient-to-r from-blue-500 to-cyan-300"
                        style={{
                          left: `${(range.start / duration) * 100}%`,
                          width: `${(selectedDuration / duration) * 100}%`,
                        }}
                      />

                      <div
                        className="absolute inset-y-0 w-0.5 bg-white"
                        style={{
                          left: `${Math.min(99.8, (currentTime / duration) * 100)}%`,
                        }}
                      />
                    </>
                  )}
                </div>

                {(['start', 'end'] as const).map(key => (
                  <div key={key} className="space-y-2">
                    <div className="flex items-center justify-between gap-3">
                      <label
                        htmlFor={`range-${key}`}
                        className="text-sm font-medium text-slate-300"
                      >
                        {key === 'start' ? 'จุดเริ่มต้น' : 'จุดสิ้นสุด'}
                      </label>

                      <span className="tabular-time text-sm text-blue-200">
                        {editableTime(range[key])}
                      </span>
                    </div>

                    <input
                      id={`range-${key}`}
                      type="range"
                      className="h-11 w-full cursor-pointer accent-blue-300"
                      min={0}
                      max={duration || 1}
                      step={0.01}
                      value={range[key]}
                      disabled={!ready || isProcessing}
                      onChange={event =>
                        updateRange(key, Number(event.target.value))
                      }
                    />
                  </div>
                ))}

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  {(['start', 'end'] as const).map(key => (
                    <div key={key} className="min-w-0 space-y-2">
                      <label className="glass-label">
                        {key === 'start' ? 'เวลาเริ่ม' : 'เวลาสิ้นสุด'}

                        <input
                          key={`${key}-${range[key]}`}
                          type="text"
                          className="glass-input tabular-time text-center"
                          defaultValue={editableTime(range[key])}
                          disabled={!ready || isProcessing}
                          autoComplete="off"
                          spellCheck={false}
                          onBlur={event => commitTime(key, event.currentTarget)}
                          onKeyDown={event => {
                            if (event.key === 'Enter') {
                              event.currentTarget.blur();
                            }

                            if (event.key === 'Escape') {
                              event.currentTarget.value = editableTime(range[key]);
                              event.currentTarget.blur();
                            }
                          }}
                        />
                      </label>

                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          className="glass-btn px-2 text-xs"
                          disabled={!ready || isProcessing}
                          onClick={() =>
                            updateRange(
                              key,
                              videoRef.current?.currentTime ?? currentTime,
                            )
                          }
                        >
                          ใช้เวลาปัจจุบัน
                        </button>

                        <button
                          type="button"
                          className="glass-btn px-2 text-xs"
                          disabled={!ready}
                          onClick={() => seekTo(range[key])}
                        >
                          <ArrowRight size={15} />
                          ไปที่จุดนี้
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <button
                  type="button"
                  className="glass-btn"
                  disabled={!canProcess}
                  onClick={() => void playSelection(range.start, range.end)}
                >
                  <Play size={18} />
                  พรีวิวช่วงที่เลือก
                </button>

                <button
                  type="button"
                  className="glass-btn-primary"
                  disabled={!canProcess}
                  onClick={trimVideo}
                >
                  <Scissors size={18} />
                  ตัดวิดีโอ Lossless
                </button>
              </div>

              <p className="text-xs leading-6 text-studio-muted">
                การตัดแบบไม่เข้ารหัสใหม่อาจเริ่มใกล้คีย์เฟรมของวิดีโอต้นฉบับ
              </p>

              {trimmedVideo && (
                <div className="glass-card flex flex-wrap items-center justify-between gap-3 border-emerald-400/20">
                  <div>
                    <p className="flex items-center gap-2 text-sm font-medium text-emerald-200">
                      <CheckCircle2 size={17} />
                      ไฟล์ MP4 พร้อมแล้ว
                    </p>
                    <p className="mt-1 text-xs text-studio-muted">
                      {formatFileSize(trimmedVideo.size)}
                    </p>
                  </div>

                  <button
                    type="button"
                    className="glass-btn-primary"
                    onClick={() =>
                      downloadFile(
                        trimmedVideo,
                        `${baseName}_trimmed.mp4`,
                        'video/mp4',
                      )
                    }
                  >
                    <Download size={18} />
                    ดาวน์โหลด MP4
                  </button>
                </div>
              )}
            </section>

            <section className="glass-panel space-y-4 p-4 sm:p-5">
              <div className="flex items-center gap-2">
                <Mic size={21} className="text-studio-accent" />
                <h2 className="font-semibold">ถอดเสียงและแปลภาษา</h2>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="glass-card min-w-0 p-4">
                  <p className="text-xs text-studio-muted">Groq Whisper</p>
                  <p className="mt-1 truncate text-sm font-medium">
                    {settings.groqModel}
                  </p>
                  <p
                    className={`mt-2 text-xs ${
                      settings.groqApiKey.trim()
                        ? 'text-emerald-300'
                        : 'text-amber-200'
                    }`}
                  >
                    {settings.groqApiKey.trim() ? 'ตั้งค่า API Key แล้ว' : 'ยังไม่มี API Key'}
                  </p>
                </div>

                <div className="glass-card min-w-0 p-4">
                  <p className="text-xs text-studio-muted">OpenRouter</p>
                  <p
                    className="mt-1 truncate text-sm font-medium"
                    title={settings.openrouterModel}
                  >
                    {settings.openrouterModel}
                  </p>
                  <p
                    className={`mt-2 text-xs ${
                      settings.openrouterApiKey.trim()
                        ? 'text-emerald-300'
                        : 'text-amber-200'
                    }`}
                  >
                    {settings.openrouterApiKey.trim() ? 'ตั้งค่า API Key แล้ว' : 'ยังไม่มี API Key'}
                  </p>
                </div>
              </div>

              <button
                type="button"
                className="glass-btn-primary w-full py-4"
                disabled={!canProcess}
                onClick={() => transcribe(true)}
              >
                <Languages size={21} />
                ถอดเสียงจีนและแปลไทยอัตโนมัติ
              </button>

              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  className="glass-btn px-3"
                  disabled={!canProcess}
                  onClick={() => transcribe(false)}
                >
                  <Mic size={18} />
                  ถอดเสียงอย่างเดียว
                </button>

                <button
                  type="button"
                  className="glass-btn px-3"
                  disabled={!activeCues.length || isProcessing}
                  onClick={translateAll}
                >
                  <Languages size={18} />
                  แปลทุกชุด
                </button>
              </div>

              <p className="text-xs leading-6 text-studio-muted">
                ตัดวิดีโอและแยกเสียงบนอุปกรณ์
                การถอดเสียงจะส่งไฟล์เสียงไปยัง Groq
                และการแปลจะส่งข้อความไปยัง OpenRouter
              </p>
            </section>

            {states.length > 0 && (
              <section className="glass-panel space-y-4 p-4 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="flex items-center gap-2 font-semibold">
                    <Languages size={20} className="text-studio-accent" />
                    สถานะการแปล
                  </h2>

                  <span className="tabular-time text-sm text-studio-muted">
                    {completedBatches}/{states.length} ชุด
                  </span>
                </div>

                <div className="h-2 overflow-hidden rounded-full bg-white/10">
                  <div
                    className="glass-transition h-full rounded-full bg-emerald-300/80"
                    style={{
                      width: `${(completedBatches / states.length) * 100}%`,
                    }}
                  />
                </div>

                <div className="flex flex-wrap gap-2 text-xs text-studio-muted">
                  <span className="rounded-full bg-white/5 px-3 py-2">
                    {settings.batchSize} บรรทัด/ชุด
                  </span>

                  <span className="rounded-full bg-white/5 px-3 py-2">
                    Context 3 บรรทัด
                  </span>

                  <span className="rounded-full bg-white/5 px-3 py-2">
                    {settings.tonePreset}
                  </span>

                  {failedStates.length > 0 && (
                    <span className="rounded-full bg-rose-400/10 px-3 py-2 text-rose-300">
                      ผิดพลาด {failedStates.length} ชุด
                    </span>
                  )}
                </div>

                <div className="glass-scroll max-h-[420px] space-y-2">
                  {states.map(state => {
                    const batch = batches[state.batchIndex];

                    const doneCount = batch.filter(cue => cue.th.trim()).length;

                    const incomplete =
                      state.status === 'done' && doneCount < batch.length;

                    return (
                      <div
                        key={state.batchIndex}
                        className={`glass-transition rounded-2xl border p-3 ${
                          incomplete
                            ? 'border-amber-400/25 bg-amber-400/10 text-amber-200'
                            : BATCH_COLORS[state.status]
                        }`}
                      >
                        <div className="flex items-center justify-between gap-3">
                          <div className="min-w-0">
                            <p className="text-sm font-medium">
                              ชุดที่ {state.batchIndex + 1}
                              <span className="ml-2 text-xs opacity-75">
                                #{state.startId}–{state.endId}
                              </span>
                            </p>

                            <p className="mt-1 text-xs">
                              {incomplete
                                ? 'คำแปลไม่ครบ'
                                : BATCH_LABELS[state.status]}
                              {' · '}
                              {doneCount}/{batch.length} บรรทัด
                            </p>
                          </div>

                          <button
                            type="button"
                            className="glass-btn shrink-0 px-3 text-xs"
                            disabled={isProcessing}
                            onClick={() => retryBatch(state.batchIndex)}
                          >
                            <RotateCcw size={16} />
                            {state.status === 'idle' ? 'แปลชุดนี้' : 'ลองใหม่'}
                          </button>
                        </div>

                        {state.errorMessage && (
                          <p className="mt-2 break-words text-xs leading-5 text-rose-200">
                            {state.errorMessage}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </div>

          <div className="min-w-0 space-y-5 lg:col-span-5">
            <section className="glass-panel space-y-4 p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="flex items-center gap-2 font-semibold">
                  <Captions size={21} className="text-studio-accent" />
                  คำบรรยาย
                </h2>

                <span className="tabular-time rounded-full border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-studio-muted">
                  {cues.length} บรรทัด
                </span>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div className="glass-card min-w-0 p-3 text-center">
                  <p className="tabular-time text-2xl font-semibold text-blue-200">
                    {activeCues.length}
                  </p>
                  <p className="mt-1 text-xs text-studio-muted">ใช้งาน</p>
                </div>

                <div className="glass-card min-w-0 p-3 text-center">
                  <p className="tabular-time text-2xl font-semibold text-emerald-300">
                    {translatedCount}
                  </p>
                  <p className="mt-1 text-xs text-studio-muted">แปลแล้ว</p>
                </div>

                <div className="glass-card min-w-0 p-3 text-center">
                  <p className="tabular-time text-2xl font-semibold text-amber-200">
                    {filteredCount}
                  </p>
                  <p className="mt-1 text-xs text-studio-muted">ถูกกรอง</p>
                </div>
              </div>

              {transcriptRange && (
                <p className="tabular-time text-xs text-studio-muted">
                  ช่วงที่ถอดเสียง {editableTime(transcriptRange.start)}
                  {' – '}
                  {editableTime(transcriptRange.end)}
                </p>
              )}

              <div className="glass-card space-y-2 p-4">
                <label className="glass-toggle">
                  <span className="flex items-center gap-2">
                    <ListFilter size={17} className="text-studio-accent" />
                    กรองข้อความหลอน
                  </span>

                  <input
                    type="checkbox"
                    role="switch"
                    checked={settings.enableHallucinationFilter}
                    disabled={isProcessing}
                    onChange={toggleFilter}
                  />
                </label>

                <label className="glass-toggle">
                  แสดงบรรทัดที่ถูกกรอง
                  <input
                    type="checkbox"
                    role="switch"
                    checked={showFiltered}
                    onChange={event => {
                      setShowFiltered(event.target.checked);
                      setPage(0);
                    }}
                  />
                </label>

                <label className="glass-toggle">
                  เฉพาะบรรทัดที่ยังไม่แปล
                  <input
                    type="checkbox"
                    role="switch"
                    checked={onlyUntranslated}
                    onChange={event => {
                      setOnlyUntranslated(event.target.checked);
                      setPage(0);
                    }}
                  />
                </label>

                <label className="glass-toggle">
                  เลื่อนตามวิดีโอ
                  <input
                    type="checkbox"
                    role="switch"
                    checked={followPlayback}
                    onChange={event => setFollowPlayback(event.target.checked)}
                  />
                </label>
              </div>

              <div className="relative">
                <Search
                  size={18}
                  className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-studio-muted"
                />

                <input
                  type="search"
                  className="glass-input pl-11"
                  placeholder="ค้นหาภาษาจีน ไทย หรือเลขบรรทัด"
                  aria-label="ค้นหาคำบรรยาย"
                  value={search}
                  onChange={event => {
                    setSearch(event.target.value);
                    setPage(0);
                    setFollowPlayback(false);
                  }}
                />
              </div>

              {visibleCues.length > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <p className="tabular-time text-xs text-studio-muted">
                    {currentPage * PAGE_SIZE + 1}–
                    {Math.min((currentPage + 1) * PAGE_SIZE, visibleCues.length)}
                    {' / '}
                    {visibleCues.length}
                  </p>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className="glass-btn px-3"
                      aria-label="หน้าก่อนหน้า"
                      disabled={currentPage === 0}
                      onClick={() => changePage(currentPage - 1)}
                    >
                      <ChevronLeft size={18} />
                    </button>

                    <span className="tabular-time text-xs text-slate-300">
                      {currentPage + 1}/{pageCount}
                    </span>

                    <button
                      type="button"
                      className="glass-btn px-3"
                      aria-label="หน้าถัดไป"
                      disabled={currentPage >= pageCount - 1}
                      onClick={() => changePage(currentPage + 1)}
                    >
                      <ChevronRight size={18} />
                    </button>
                  </div>
                </div>
              )}

              <div
                ref={listRef}
                className="glass-scroll max-h-[65dvh] space-y-3 pr-1 lg:max-h-[78dvh]"
                onTouchMove={() => {
                  if (followPlayback) setFollowPlayback(false);
                }}
              >
                {pageCues.length === 0 ? (
                  <div className="flex min-h-64 flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-white/10 px-6 text-center">
                    <Captions
                      size={42}
                      strokeWidth={1.3}
                      className="text-slate-500"
                    />

                    <p className="text-sm text-slate-300">
                      {cues.length
                        ? 'ไม่พบบรรทัดที่ตรงกับตัวกรอง'
                        : 'ยังไม่มีคำบรรยาย'}
                    </p>

                    <p className="max-w-xs text-xs leading-6 text-studio-muted">
                      {cues.length
                        ? 'ลองล้างคำค้นหาหรือเปลี่ยนตัวกรอง'
                        : 'เลือกวิดีโอ กำหนดช่วงเวลา แล้วเริ่มถอดเสียงภาษาจีน'}
                    </p>
                  </div>
                ) : (
                  pageCues.map(cue => {
                    const selected = cue.id === currentCueId;

                    return (
                      <article
                        key={cue.id}
                        data-cue-id={cue.id}
                        className={`glass-card space-y-3 p-4 ${
                          selected
                            ? 'border-blue-300/45 bg-blue-400/10 ring-1 ring-blue-300/15'
                            : cue.filteredOut
                              ? 'border-amber-400/15 bg-amber-400/[0.04]'
                              : ''
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            className="flex min-h-11 min-w-0 flex-1 flex-wrap items-center gap-2 text-left"
                            disabled={!ready}
                            onClick={() => seekTo(cue.start)}
                          >
                            <span
                              className={`tabular-time rounded-lg px-2 py-1 text-xs ${
                                selected
                                  ? 'bg-blue-300/20 text-blue-100'
                                  : 'bg-white/5 text-slate-400'
                              }`}
                            >
                              #{cue.id}
                            </span>

                            <span className="tabular-time text-xs text-blue-200">
                              {formatDisplayTime(cue.start)}
                              {' – '}
                              {formatDisplayTime(cue.end)}
                            </span>
                          </button>

                          <button
                            type="button"
                            className="glass-btn shrink-0 px-3"
                            aria-label={`เล่นบรรทัดที่ ${cue.id}`}
                            disabled={!ready}
                            onClick={() => void playSelection(cue.start, cue.end)}
                          >
                            <Play size={16} />
                          </button>
                        </div>

                        {cue.filteredOut && (
                          <p className="flex items-center gap-2 text-xs text-amber-200">
                            <ListFilter size={14} />
                            {FILTER_REASONS[cue.filterReason ?? ''] ??
                              cue.filterReason ??
                              'ถูกกรองออก'}
                          </p>
                        )}

                        <label className="glass-label">
                          <span className="flex items-center justify-between text-xs text-studio-muted">
                            <span>中文</span>

                            {typeof cue.noSpeechProb === 'number' && (
                              <span className="tabular-time">
                                No speech {(cue.noSpeechProb * 100).toFixed(1)}%
                              </span>
                            )}
                          </span>

                          <textarea
                            lang="zh"
                            rows={2}
                            spellCheck={false}
                            className="glass-input min-h-[76px] resize-y leading-7"
                            value={cue.zh}
                            disabled={isProcessing}
                            onFocus={() => setFollowPlayback(false)}
                            onChange={event =>
                              editCue(cue.id, 'zh', event.target.value)
                            }
                            onBlur={reapplyFilter}
                          />
                        </label>

                        <label className="glass-label">
                          <span className="flex items-center justify-between text-xs">
                            <span className="text-blue-200">ภาษาไทย</span>

                            {cue.th.trim() ? (
                              <span className="flex items-center gap-1 text-emerald-300">
                                <CheckCircle2 size={13} />
                                แปลแล้ว
                              </span>
                            ) : (
                              <span className="text-studio-muted">
                                ยังไม่มีคำแปล
                              </span>
                            )}
                          </span>

                          <textarea
                            lang="th"
                            rows={2}
                            className="glass-input min-h-[82px] resize-y leading-7"
                            placeholder="คำแปลภาษาไทย"
                            value={cue.th}
                            disabled={isProcessing}
                            onFocus={() => {
                              setFollowPlayback(false);

                              if (onlyUntranslated) {
                                setOnlyUntranslated(false);
                              }
                            }}
                            onChange={event =>
                              editCue(cue.id, 'th', event.target.value)
                            }
                          />
                        </label>

                        {typeof cue.avgLogprob === 'number' && (
                          <p className="tabular-time text-[11px] text-slate-500">
                            Avg logprob {cue.avgLogprob.toFixed(3)}
                          </p>
                        )}
                      </article>
                    );
                  })
                )}
              </div>
            </section>

            <section className="glass-panel space-y-4 p-4 sm:p-5">
              <h2 className="flex items-center gap-2 font-semibold">
                <Download size={20} className="text-studio-accent" />
                ส่งออกคำบรรยาย
              </h2>

              <div className="grid grid-cols-3 gap-2">
                {DISPLAY_MODES.filter(mode => mode.value !== 'off').map(mode => (
                  <button
                    key={mode.value}
                    type="button"
                    className="glass-btn px-2 text-sm"
                    aria-pressed={exportMode === mode.value}
                    onClick={() => setExportMode(mode.value as ExportMode)}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>

              <div className="glass-card space-y-2 p-4">
                <label className="glass-toggle">
                  เริ่มเวลาตามคลิปที่ตัด
                  <input
                    type="checkbox"
                    role="switch"
                    checked={relativeTime}
                    onChange={event => setRelativeTime(event.target.checked)}
                  />
                </label>

                <p className="text-xs leading-6 text-studio-muted">
                  {relativeTime
                    ? `หักเวลาเริ่มต้น ${editableTime(transcriptRange?.start ?? 0)} ออกจากคำบรรยาย`
                    : 'ใช้เวลาเดิมของวิดีโอต้นฉบับ'}
                </p>

                {relativeTime &&
                  transcriptRange &&
                  (Math.abs(range.start - transcriptRange.start) > 0.001 ||
                    Math.abs(range.end - transcriptRange.end) > 0.001) && (
                    <p className="text-xs leading-6 text-amber-200">
                      ช่วงเวลาปัจจุบันต่างจากช่วงที่ถอดเสียง
                      ไฟล์ SRT จะอ้างอิงช่วงที่ถอดเสียง
                    </p>
                  )}
              </div>

              {exportMode === 'th' &&
                activeCues.length > translatedCount && (
                  <p className="flex items-start gap-2 text-xs leading-6 text-amber-200">
                    <AlertCircle size={16} className="mt-1 shrink-0" />
                    ยังไม่มีคำแปล {activeCues.length - translatedCount} บรรทัด
                    ไฟล์ภาษาไทยจะข้ามบรรทัดที่ว่าง
                  </p>
                )}

              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  className="glass-btn"
                  disabled={!srtContent}
                  onClick={() => void copySrt()}
                >
                  <Copy size={18} />
                  คัดลอก SRT
                </button>

                <button
                  type="button"
                  className="glass-btn-primary"
                  disabled={!srtContent}
                  onClick={() => downloadSrt(exportMode)}
                >
                  <Download size={18} />
                  ดาวน์โหลด
                </button>
              </div>

              {srtContent && (
                <details className="glass-card p-4">
                  <summary className="cursor-pointer text-sm font-medium text-blue-200">
                    พรีวิวไฟล์ SRT
                  </summary>

                  <pre className="glass-scroll mt-4 max-h-72 whitespace-pre-wrap break-words rounded-xl bg-black/25 p-3 font-mono text-xs leading-6 text-slate-300">
                    {srtContent}
                  </pre>
                </details>
              )}

              <p className="text-xs leading-6 text-studio-muted">
                ส่งออกเป็น UTF-8 พร้อมเรียงเลขบรรทัดใหม่
                และข้ามข้อความที่ถูกกรองออก
              </p>
            </section>
          </div>
        </main>

        <footer className="px-2 pb-3 pt-1 text-center text-xs leading-6 text-slate-500">
          ZH→TH SubStudio · Local-first workspace
          <br />
          คำบรรยายและวิดีโอชั่วคราวจะถูกล้างเมื่อรีโหลดหน้า
          กรุณาดาวน์โหลดไฟล์ก่อนปิดแอป
        </footer>
      </div>

      <SettingsModal
        isOpen={settingsOpen}
        settings={settings}
        onClose={() => setSettingsOpen(false)}
        onSave={commitSettings}
      />
    </div>
  );
}
