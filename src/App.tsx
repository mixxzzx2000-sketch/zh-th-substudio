import {
  lazy,
  memo,
  Suspense,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type LucideIcon,
  AlertCircle,
  AudioLines,
  BookmarkCheck,
  BookmarkPlus,
  BookOpen,
  ChevronDown,
  Crosshair,
  FastForward,
  FileText,
  FolderOpen,
  History,
  Layers3,
  Library,
  Loader2,
  Maximize,
  Maximize2,
  Minimize,
  Minimize2,
  Pause,
  Rewind,
  ShieldCheck,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Captions,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Cloud,
  Copy,
  Cpu,
  Download,
  FileVideo,
  Languages,
  Mic,
  Play,
  RotateCcw,
  Scissors,
  Search,
  Settings,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import LibraryModal from './components/LibraryModal';
import SubtitleRow from './components/SubtitleRow';

const GlossaryModal = lazy(() => import('./components/GlossaryModal'));
const SettingsModal = lazy(() => import('./components/SettingsModal'));
const CloudProjectsModal = lazy(() => import('./components/CloudProjectsModal'));
import type { CloudProject, CloudProjectRef } from './services/cloudProjects';
import { useCloudLibrary, type LibraryViewItem } from './services/cloudLibrary';
import {
  OPENROUTER_MODEL_PRESETS,
  type AppSettings,
  type BatchState,
  type ProcessingProgress,
  type ProcessingStage,
  type SubtitleCue,
  type SubtitleDisplayMode,
  type TranscriptionProgressInfo,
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
  buildDraftKey,
  deleteDraftCheckpointByKey,
  extractTranscriptionProgress,
  getLatestDraftCheckpoint,
  hasIncompleteTranscription,
  loadDraftCheckpoint,
  saveDraftCheckpoint,
  type DraftCheckpoint,
} from './utils/draftStorage';
import {
  formatGlossaryForPrompt,
  getActiveGlossaryPreset,
  getValidGlossaryEntries,
  loadGlossaryStore,
  saveGlossaryStore,
  type GlossaryStore,
} from './utils/glossaryStorage';
import {
  captureVideoThumbnail,
  deleteLibraryItem,
  estimateDeviceStorage,
  formatLibrarySaveError,
  formatLibrarySize,
  getStorageSummary,
  inspectLibraryStorage,
  listLibraryItems,
  loadLibraryVideoFile,
  purgeOrphanStorage,
  requestPersistentStorage,
  saveLibraryItem,
  scanAndRecoverOrphanVideos,
  sortLibraryItems,
  updateLibraryWatchState,
  type LibraryItem,
  type LibraryStorageInspection,
  type PurgeOrphanStorageResult,
  type ScanRecoverOrphansResult,
  type StorageSummary,
} from './utils/libraryStorage';
import { acquireWakeLock } from './utils/wakeLock';
import {
  extractAudioChunks,
  terminateFFmpeg,
  trimVideoLossless,
} from './services/ffmpegService';
import {
  applyHallucinationFilter,
  parseGroqApiKeys,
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

const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;

const SUB_TUNER_STORAGE_KEY = 'zh_th_substudio_sub_tuner_v1';

interface SubtitleTunerSettings {
  offsetNormal: number;
  offsetFullscreen: number;
  scale: number;
  bgOpacity: number;
}

const DEFAULT_SUB_TUNER: SubtitleTunerSettings = {
  offsetNormal: 0,
  offsetFullscreen: 0,
  scale: 1,
  bgOpacity: 94,
};

function loadSubtitleTuner(): SubtitleTunerSettings {
  try {
    const raw = localStorage.getItem(SUB_TUNER_STORAGE_KEY);
    if (!raw) return DEFAULT_SUB_TUNER;
    const parsed = JSON.parse(raw) as Partial<SubtitleTunerSettings>;
    return {
      offsetNormal:
        typeof parsed.offsetNormal === 'number' && Number.isFinite(parsed.offsetNormal)
          ? Math.min(140, Math.max(-10, parsed.offsetNormal))
          : DEFAULT_SUB_TUNER.offsetNormal,
      offsetFullscreen:
        typeof parsed.offsetFullscreen === 'number' && Number.isFinite(parsed.offsetFullscreen)
          ? Math.min(180, Math.max(-40, parsed.offsetFullscreen))
          : DEFAULT_SUB_TUNER.offsetFullscreen,
      scale:
        typeof parsed.scale === 'number' && Number.isFinite(parsed.scale)
          ? Math.min(1.6, Math.max(0.7, parsed.scale))
          : DEFAULT_SUB_TUNER.scale,
      bgOpacity:
        typeof parsed.bgOpacity === 'number' && Number.isFinite(parsed.bgOpacity)
          ? Math.min(100, Math.max(0, Math.round(parsed.bgOpacity)))
          : DEFAULT_SUB_TUNER.bgOpacity,
    };
  } catch {
    return DEFAULT_SUB_TUNER;
  }
}

function saveSubtitleTuner(next: SubtitleTunerSettings): void {
  try {
    localStorage.setItem(SUB_TUNER_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors in private mode.
  }
}

const EMPTY_STORAGE_SUMMARY: StorageSummary = {
  itemCount: 0,
  totalBytes: 0,
  opfsCount: 0,
  idbCount: 0,
  quotaBytes: null,
  usageBytes: null,
  persisted: null,
};

const PAGE_SIZE = 40;

function formatPlayerClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '00:00';
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(secs)}`
    : `${pad(minutes)}:${pad(secs)}`;
}

/** O(log N) binary search for the active subtitle cue covering timeSec. */
function findActiveCueIndex(list: SubtitleCue[], timeSec: number): number {
  if (list.length === 0) return -1;
  let low = 0;
  let high = list.length - 1;
  let candidate = -1;

  while (low <= high) {
    const middle = (low + high) >>> 1;
    if (list[middle].start <= timeSec) {
      candidate = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  if (candidate >= 0 && timeSec < list[candidate].end) {
    return candidate;
  }
  return -1;
}

/** O(log N) binary search by ascending cue ID with linear fallback. */
function findCueIndexById(list: SubtitleCue[], id: number): number {
  let low = 0;
  let high = list.length - 1;

  while (low <= high) {
    const middle = (low + high) >>> 1;
    const midId = list[middle].id;
    if (midId === id) return middle;
    if (midId < id) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  return list.findIndex(cue => cue.id === id);
}

/** Explicitly purges WebKit video decoder buffers before revoking a Blob URL or unmounting. */
function releaseVideoElement(video: HTMLVideoElement | null): void {
  if (!video) return;
  try {
    video.pause();
    video.removeAttribute('src');
    video.srcObject = null;
    video.load();
  } catch {
    // Ignore media teardown errors during unmount.
  }
}

const DISPLAY_MODES: {
  value: SubtitleDisplayMode;
  label: string;
}[] = [
  { value: 'th', label: 'ไทย' },
  { value: 'both', label: 'จีน+ไทย' },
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

type Tab = 'cues' | 'batches' | 'export';

type Segment<T extends string> = {
  value: T;
  label: string;
  icon?: LucideIcon;
  badge?: number;
};

function SegmentedControl<T extends string>({
  label, options, value, onChange,
}: {
  label: string;
  options: readonly Segment<T>[];
  value: T;
  onChange: (value: T) => void;
}) {
  const active = options.findIndex(option => option.value === value);

  return (
    <div className="segments" role="group" aria-label={label}>
      <div className="segment-rail">
        <span aria-hidden="true" className="segment-thumb" style={{
          width: `${100 / options.length}%`,
          transform: `translateX(${Math.max(0, active) * 100}%)`,
        }} />
        {options.map(({ value: id, label: text, icon: Icon, badge }, index) => (
          <button type="button" key={id} aria-pressed={id === value}
            onClick={() => onChange(id)}
            onKeyDown={event => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              event.preventDefault();
              const delta = event.key === 'ArrowRight' ? 1 : -1;
              const next = (index + delta + options.length) % options.length;
              onChange(options[next].value);
              event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
            }}>
            {Icon && <Icon aria-hidden="true" size={17} />}
            {text}
            {badge ? <b className="failure-count" aria-label={`ผิดพลาด ${badge} ชุด`}>{badge}</b> : null}
          </button>
        ))}
      </div>
    </div>
  );
}

// Decorative orbital artwork is mounted only before a video is loaded.
const FilmLight = memo(function FilmLight() {
  return (
    <svg className="film-light" aria-hidden="true" viewBox="0 0 960 540" preserveAspectRatio="xMidYMid slice">
      <defs>
        <radialGradient id="halo">
          <stop stopColor="#ffc06a"/><stop offset=".43" stopColor="#fa842d" stopOpacity=".8"/>
          <stop offset=".61" stopColor="#b65b2d" stopOpacity=".33"/><stop offset="1" stopColor="#0c2225" stopOpacity="0"/>
        </radialGradient>
        <radialGradient id="umbra" cx=".27" cy=".29" r=".75">
          <stop stopColor="#071718"/><stop offset=".7" stopColor="#102b2b"/>
          <stop offset=".9" stopColor="#35645d"/><stop offset=".98" stopColor="#b49267"/><stop offset="1" stopColor="#ffcd8e"/>
        </radialGradient>
        <linearGradient id="dust" x1="0" x2="1" y1="0" y2="0">
          <stop stopColor="#7cd5c1" stopOpacity="0"/><stop offset=".25" stopColor="#9bd8c3"/>
          <stop offset=".58" stopColor="#ffe2ac"/><stop offset=".8" stopColor="#f99a4c"/>
          <stop offset="1" stopColor="#ff9048" stopOpacity="0"/>
        </linearGradient>
        <clipPath id="orb-cut"><circle r="147"/></clipPath>
      </defs>
      <g transform="translate(701 262)">
        <circle r="326" fill="url(#halo)" cx="42" cy="-36"/>
        {Array.from({length:116},(_,i) => <circle key={i} cx={(i*347)%950-690} cy={(i*i*13+i*7)%537-262}
          fill={i%4 ? '#acf0d4':'#ffd495'} opacity={.15+(i%9)*.07} r={i%12===0?2:.85}/>)}
        <g fill="none" stroke="#b1d8c3">
          <circle r="211" strokeOpacity=".22" strokeDasharray="2 8" strokeWidth="5"/>
          <circle r="224" strokeOpacity=".16"/><circle r="278" strokeOpacity=".14"/>
        </g>
        <g transform="rotate(-27)" fill="none" stroke="url(#dust)">
          {Array.from({length:24},(_,i)=><ellipse key={i} rx={224+i*8} ry={49+i*1.9}
            strokeWidth={i%8===0?2:.8} opacity={.27+(i%5)*.1}/>)}
        </g>
        <g className="solar-core">
          <circle r="149" fill="#ffd08b"/>
          <circle r="147" fill="url(#umbra)" cx="-2" cy="2"/>
          <g clipPath="url(#orb-cut)" transform="rotate(-27)" fill="none" stroke="#addac6">
            {Array.from({length:55},(_,i)=><path key={i} opacity={.028+(i%6)*.011}
              d={`M-160 ${i*6-170} Q0 ${i*6-116} 160 ${i*6-170}`} strokeWidth={i%4+1}/>)}
          </g>
        </g>
        <g transform="rotate(-27)" fill="none" stroke="url(#dust)">
          {Array.from({length:32},(_,i)=><path key={i}
            d={`M${-211-i*8} 0 a${211+i*8} ${43+i*2} 0 0 0 ${422+i*16} 0`}
            strokeWidth={i===8?5:i%7===0?2.5:1} opacity={i===8?1:.2+(i%6)*.11}/>)}
        </g>
        <g className="satellites">
          <circle cx="-175" cy="-119" r="5" fill="#ffe1ae"/>
          <circle cx="91" cy="190" r="9" fill="#88c9b0"/>
          <path d="M145 -170l3 17 17 3-17 3-3 17-3-17-17-3 17-3z" fill="#fff0b6"/>
        </g>
      </g>
    </svg>
  );
});

const EXPORT_MODES: Segment<ExportMode>[] = DISPLAY_MODES.filter(
  (mode): mode is Segment<ExportMode> => mode.value !== 'off',
);

function ProgressTrack({ percent }: { percent: number }) {
  return (
    <div role="progressbar" aria-label="ความคืบหน้า" aria-valuemin={0}
      aria-valuemax={100} aria-valuenow={Math.round(percent)} className="progress-track">
      <span style={{ transform: `scaleX(${percent / 100})` }} />
    </div>
  );
}

function EmptyState({ kind, title, children }: {
  kind: Tab;
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="empty-state">
      <div className="language-art" aria-hidden="true">
        <i>{kind === 'cues' ? '中' : kind === 'batches' ? <Layers3 /> : <FileText />}</i>
        <i>{kind === 'cues' ? 'ก' : kind === 'batches' ? <Languages /> : <Download />}</i>
      </div>
      <h2>{title}</h2>
      <p>{children}</p>
    </div>
  );
}

type DragPart = keyof TrimRange | 'playhead';

function TrimTimeline({
  duration, range, disabled, onRange, onSeek, playheadRef, videoRef,
}: {
  duration: number;
  range: TrimRange;
  disabled: boolean;
  onRange: (part: keyof TrimRange, seconds: number) => void;
  onSeek: (seconds: number) => void;
  playheadRef: RefObject<HTMLSpanElement>;
  videoRef: RefObject<HTMLVideoElement>;
}) {
  const railRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; part: DragPart; origin: number; width: number } | null>(null);
  const pendingFrame = useRef<number | null>(null);
  const latestTime = useRef<number | null>(null);
  const fraction = (time: number) => duration > 0 ? Math.max(0, Math.min(1, time / duration)) : 0;

  function cancelDrag() {
    if (pendingFrame.current !== null) cancelAnimationFrame(pendingFrame.current);
    pendingFrame.current = null;
    latestTime.current = null;
    drag.current = null;
  }

  useEffect(() => cancelDrag, [duration, disabled]);
  const start = fraction(range.start);
  const end = duration ? fraction(range.end) : 1;

  function setTime(part: DragPart, seconds: number) {
    if (disabled) return;
    if (part === 'playhead') onSeek(seconds);
    else onRange(part, seconds);
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const point = drag.current;
    if (!point || event.pointerId !== point.id) return;
    const ratio = Math.min(1, Math.max(0, (event.clientX - point.origin) / point.width));
    latestTime.current = ratio === 1 ? duration : Math.round(ratio * duration * 100) / 100;
    if (pendingFrame.current === null) {
      pendingFrame.current = requestAnimationFrame(() => {
        pendingFrame.current = null;
        if (drag.current === point && latestTime.current !== null) {
          setTime(point.part, latestTime.current);
          latestTime.current = null;
        }
      });
    }
  }

  function finish(event: PointerEvent<HTMLDivElement>) {
    const point = drag.current;
    if (!point || event.pointerId !== point.id) return;
    const time = latestTime.current;
    cancelDrag();
    if (time !== null) setTime(point.part, time);
  }

  function begin(event: PointerEvent<HTMLDivElement>) {
    if (disabled || !event.isPrimary || event.button !== 0 || !railRef.current) return;
    const rail = railRef.current.getBoundingClientRect();
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-part]');
    if (!rail.width) return;
    let part = (target?.dataset.part ?? 'playhead') as DragPart;
    // When handles touch, keep both edges reachable.
    if (target && (end - start) * rail.width < 44) {
      part = event.clientX < rail.left + (start + end) * rail.width / 2 ? 'start' : 'end';
    }
    const origin = part === 'playhead' ? rail.left : event.clientX - fraction(range[part]) * rail.width;
    drag.current = { id: event.pointerId, origin, part, width: rail.width };
    event.currentTarget.setPointerCapture(event.pointerId);
    if (part === 'playhead') move(event);
  }

  function step(event: KeyboardEvent<HTMLElement>, part: DragPart) {
    const time = part === 'playhead' ? videoRef.current?.currentTime ?? 0 : range[part];
    const delta = event.shiftKey ? 1 : 0.1;
    const keys: Record<string, number> = {
      ArrowLeft: time - delta, ArrowDown: time - delta,
      ArrowRight: time + delta, ArrowUp: time + delta,
      Home: 0, End: duration,
    };

    if (Object.prototype.hasOwnProperty.call(keys, event.key)) {
      event.preventDefault();
      setTime(part, keys[event.key]);
    }
  }

  return (
    <div className="timeline" data-disabled={disabled} data-empty={!duration}
      onPointerDown={begin} onPointerMove={move}
      onPointerUp={finish} onPointerCancel={cancelDrag}
      onLostPointerCapture={event => {
        if (event.target === event.currentTarget && drag.current?.id === event.pointerId) cancelDrag();
      }}>
      <div className="timeline-rail" ref={railRef}>
        <span className="trim-band" style={{
          left: `${start * 100}%`, right: `${(1 - end) * 100}%`,
        }} />
        <span className="ruler" />
        <span ref={playheadRef} role="slider" aria-label="ตำแหน่งเล่นวิดีโอ"
          aria-disabled={disabled} aria-valuemin={0} aria-valuemax={duration}
          aria-valuenow={videoRef.current?.currentTime || 0}
          className="playhead" tabIndex={disabled ? -1 : 0}
          onKeyDown={event => step(event, 'playhead')} />
      </div>
      {(['start', 'end'] as const).map(part => {
        const position = part === 'start' ? start : end;
        return (
          <span key={part} data-part={part}
            style={{ left: `calc(${position * 100}% - ${position * 44}px)` }} role="slider" aria-disabled={disabled}
            aria-label={part === 'start' ? 'จุดเริ่มต้น' : 'จุดสิ้นสุด'}
            aria-valuemin={part === 'start' ? 0 : Math.min(range.start + 0.1, duration)}
            aria-valuemax={part === 'end' ? duration : Math.max(0, range.end - 0.1)}
            aria-valuenow={range[part]} aria-valuetext={editableTime(range[part])}
            onKeyDown={event => step(event, part)}
            tabIndex={disabled ? -1 : 0} className="trim-handle" />
        );
      })}
    </div>
  );
}

export default function App() {
  const [tab, setTab] = useState<Tab>('cues');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filterRef = useRef<HTMLDivElement>(null);
  const playheadRef = useRef<HTMLSpanElement>(null);
  const [settings, setSettings] = useState<AppSettings>(loadSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [cloudOpen, setCloudOpen] = useState(false);
  const [cloudProject, setCloudProject] = useState<CloudProjectRef | null>(null);

  const [glossary, setGlossary] = useState<GlossaryStore>(loadGlossaryStore);
  const [glossaryOpen, setGlossaryOpen] = useState(false);

  const [pendingDraft, setPendingDraft] = useState<DraftCheckpoint | null>(null);
  const [draftBannerMode, setDraftBannerMode] = useState<'matched' | 'startup'>('matched');
  const [transcriptionProgress, setTranscriptionProgress] =
    useState<TranscriptionProgressInfo | null>(null);
  const transcriptionProgressRef = useRef<TranscriptionProgressInfo | null>(null);
  transcriptionProgressRef.current = transcriptionProgress;

  const updateTranscriptionProgress = useCallback(
    (next: TranscriptionProgressInfo | null) => {
      transcriptionProgressRef.current = next;
      setTranscriptionProgress(next);
    },
    [],
  );

  const [inspectorCollapsed, setInspectorCollapsed] = useState(false);
  const panelLabel = inspectorCollapsed ? "เปิดแผงคำบรรยาย" : "ย่อแผงคำบรรยาย";
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryItems, setLibraryItems] = useState<LibraryItem[]>([]);
  const cloudLibrary = useCloudLibrary(libraryItems, setLibraryItems);
  const libraryCloudRefresh = cloudLibrary.refresh;
  const openedLibraryUpdatedAtRef = useRef<number | undefined>(undefined);
  const [librarySummary, setLibrarySummary] =
    useState<StorageSummary>(EMPTY_STORAGE_SUMMARY);
  const [libraryLoading, setLibraryLoading] = useState(true);
  const [activeLibraryId, setActiveLibraryId] = useState<string | null>(null);
  const [savingLibrary, setSavingLibrary] = useState(false);
  const [saveLibraryPercent, setSaveLibraryPercent] = useState<number | null>(null);
  const [openingLibraryId, setOpeningLibraryId] = useState<string | null>(null);
  const [deletingLibraryId, setDeletingLibraryId] = useState<string | null>(null);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [recoveringLibrary, setRecoveringLibrary] = useState(false);
  const [libraryInspection, setLibraryInspection] =
    useState<LibraryStorageInspection | null>(null);
  const [inspectingLibraryStorage, setInspectingLibraryStorage] =
    useState(false);
  const [purgingLibrary, setPurgingLibrary] = useState(false);

  const [file, setFile] = useState<File | null>(null);
  const [videoURL, setVideoURL] = useState('');
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false);
  const [tunerOpen, setTunerOpen] = useState(false);
  const [subTuner, setSubTuner] = useState<SubtitleTunerSettings>(loadSubtitleTuner);
  const [seekHud, setSeekHud] = useState<{
    side: 'left' | 'right';
    seconds: number;
    key: number;
  } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fsFit, setFsFit] = useState<'contain' | 'cover'>('contain');
  const [fsControlsVisible, setFsControlsVisible] = useState(true);
  const [scrubbing, setScrubbing] = useState(false);
  const [dragging, setDragging] = useState(false);

  const [range, setRange] = useState<TrimRange>({
    start: 0,
    end: 0,
  });

  const [trimmedVideo, setTrimmedVideo] = useState<Blob | null>(null);
  const [transcriptRange, setTranscriptRange] = useState<TrimRange | null>(null);

  const [cues, setCues] = useState<SubtitleCue[]>([]);
  const [audioLanguage, setAudioLanguage] = useState<'zh' | 'en'>('zh');
  const isEnglish = (cues.length ? cues[0].sourceLanguage ?? 'zh' : audioLanguage) === 'en';
  const labelSource = (value: SubtitleDisplayMode) => value === 'both' ? 'EN+ไทย' : 'EN';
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

  const cinemaPlayerRef = useRef<HTMLElement>(null);
  const fsHideTimerRef = useRef<number | null>(null);
  const tapTimerRef = useRef<number | null>(null);
  const lastTapRef = useRef<{ time: number; zone: 'left' | 'center' | 'right' } | null>(null);
  const seekHudTimerRef = useRef<number | null>(null);
  const draftEditTimerRef = useRef<number | null>(null);
  const fileStateRef = useRef<File | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const scrubberRef = useRef<HTMLInputElement>(null);
  const playerClockRef = useRef<HTMLSpanElement>(null);
  const dockClockRef = useRef<HTMLSpanElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stageRef = useRef<ProcessingStage>('idle');
  const previewEndRef = useRef<number | null>(null);
  const videoUrlRef = useRef('');
  const currentTimeRef = useRef(0);
  const lastUiSyncAtRef = useRef(0);
  const lastDisplaySecRef = useRef(-1);
  const activeCueIdRef = useRef<number | undefined>(undefined);
  const activeCuesRef = useRef<SubtitleCue[]>([]);
  const durationRef = useRef(0);
  const readyRef = useRef(false);
  const isProcessingRef = useRef(false);
  const onlyUntranslatedRef = useRef(false);
  const cuesRef = useRef<SubtitleCue[]>(cues);
  const settingsRef = useRef<AppSettings>(settings);
  const rangeRef = useRef<TrimRange>(range);
  const transcriptRangeRef = useRef<TrimRange | null>(transcriptRange);
  const batchStatesRef = useRef<Record<number, BatchState>>(batchStates);
  const activeLibraryIdRef = useRef<string | null>(null);
  const pendingResumeTimeRef = useRef<number | null>(null);
  const lastToggleAtRef = useRef<number>(0);
  const lastPlayButtonAtRef = useRef<number>(0);
  const lastPlayAttemptAtRef = useRef<number>(0);
  const intentionalPauseAtRef = useRef<number>(0);
  const persistPlaybackPositionRef = useRef<
    (force: boolean, options?: { resetToStart?: boolean }) => void
  >(() => undefined);
  const lastSavedPositionRef = useRef<{
    id: string | null;
    time: number;
    savedAt: number;
  }>({ id: null, time: -1, savedAt: 0 });

  activeLibraryIdRef.current = activeLibraryId;
  fileStateRef.current = file;
  durationRef.current = duration;
  onlyUntranslatedRef.current = onlyUntranslated;
  cuesRef.current = cues;
  settingsRef.current = settings;
  rangeRef.current = range;
  transcriptRangeRef.current = transcriptRange;
  batchStatesRef.current = batchStates;

  const syncTimeDom = useCallback((timeSec: number, durSec: number) => {
    const safeTime = Number.isFinite(timeSec) && timeSec > 0 ? timeSec : 0;
    const safeDur = Number.isFinite(durSec) && durSec > 0 ? durSec : 0;
    const clamped = safeDur > 0 ? Math.min(safeTime, safeDur) : safeTime;
    const ratio = safeDur > 0 ? Math.min(1, Math.max(0, clamped / safeDur)) : 0;

    if (playheadRef.current) {
      playheadRef.current.style.left = `${ratio * 100}%`;
    }
    if (scrubberRef.current) {
      scrubberRef.current.value = String(clamped);
      scrubberRef.current.style.setProperty('--scrub-progress', `${ratio * 100}%`);
    }
    const playerText = formatPlayerClock(clamped);
    if (playerClockRef.current && playerClockRef.current.textContent !== playerText) {
      playerClockRef.current.textContent = playerText;
    }
    const dockText = formatDisplayTime(clamped);
    if (dockClockRef.current && dockClockRef.current.textContent !== dockText) {
      dockClockRef.current.textContent = dockText;
    }
  }, []);

  const activeGlossaryPreset = useMemo(
    () => getActiveGlossaryPreset(glossary),
    [glossary],
  );

  const glossaryValidCount = useMemo(
    () => getValidGlossaryEntries(activeGlossaryPreset).length,
    [activeGlossaryPreset],
  );

  const glossaryPrompt = useMemo(
    () => formatGlossaryForPrompt(glossary),
    [glossary],
  );

  const clearFsHideTimer = useCallback(() => {
    if (fsHideTimerRef.current !== null) {
      window.clearTimeout(fsHideTimerRef.current);
      fsHideTimerRef.current = null;
    }
  }, []);

  const revealFsControls = useCallback(() => {
    setFsControlsVisible(true);
    clearFsHideTimer();
    if (isFullscreen && playing && !scrubbing && !speedMenuOpen && !tunerOpen) {
      fsHideTimerRef.current = window.setTimeout(() => {
        setFsControlsVisible(false);
        fsHideTimerRef.current = null;
      }, 2500);
    }
  }, [clearFsHideTimer, isFullscreen, playing, scrubbing, speedMenuOpen, tunerOpen]);

  useEffect(() => {
    if (!isFullscreen || !playing || scrubbing || speedMenuOpen || tunerOpen) {
      clearFsHideTimer();
      setFsControlsVisible(true);
      return;
    }

    clearFsHideTimer();
    fsHideTimerRef.current = window.setTimeout(() => {
      setFsControlsVisible(false);
      fsHideTimerRef.current = null;
    }, 2500);

    return clearFsHideTimer;
  }, [isFullscreen, playing, scrubbing, speedMenuOpen, tunerOpen, clearFsHideTimer]);

  useEffect(() => {
    saveSubtitleTuner(subTuner);
  }, [subTuner]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate, videoURL]);

  useEffect(() => {
    syncTimeDom(currentTimeRef.current, duration);
  }, [duration, videoURL, syncTimeDom]);

  useEffect(() => {
    let disposed = false;
    void getLatestDraftCheckpoint().then(draft => {
      if (disposed || !draft || fileStateRef.current) return;
      setPendingDraft(draft);
      setDraftBannerMode('startup');
    });
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (fsHideTimerRef.current !== null) {
        window.clearTimeout(fsHideTimerRef.current);
        fsHideTimerRef.current = null;
      }
      if (tapTimerRef.current !== null) {
        window.clearTimeout(tapTimerRef.current);
        tapTimerRef.current = null;
      }
      if (seekHudTimerRef.current !== null) {
        window.clearTimeout(seekHudTimerRef.current);
        seekHudTimerRef.current = null;
      }
      if (draftEditTimerRef.current !== null) {
        window.clearTimeout(draftEditTimerRef.current);
        draftEditTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const container = cinemaPlayerRef.current;

    function handleFullscreenChange() {
      const doc = document as Document & {
        webkitFullscreenElement?: Element | null;
        webkitCurrentFullScreenElement?: Element | null;
      };
      const nextFs = Boolean(
        doc.fullscreenElement ||
          doc.webkitFullscreenElement ||
          doc.webkitCurrentFullScreenElement,
      );
      setIsFullscreen(nextFs);
      setFsControlsVisible(true);
      if (!nextFs) {
        setScrubbing(false);
      }
    }

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    container?.addEventListener('fullscreenchange', handleFullscreenChange);
    container?.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
      container?.removeEventListener('fullscreenchange', handleFullscreenChange);
      container?.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
    };
  }, []);

  const persistDraftSnapshot = useCallback(
    (
      targetFile: File | null,
      nextCues: SubtitleCue[],
      nextBatchStates: Record<number, BatchState>,
      nextRange: TrimRange,
      nextTranscriptRange: TrimRange | null,
      nextLibraryId: string | null,
      nextDuration?: number,
      nextTranscriptionProgress?: TranscriptionProgressInfo | null,
    ): Promise<void> => {
      const txProgress =
        nextTranscriptionProgress !== undefined
          ? nextTranscriptionProgress
          : transcriptionProgressRef.current;
      const hasPendingTx = Boolean(
        txProgress &&
          !txProgress.completed &&
          txProgress.transcribedUpToSec < txProgress.clipEndSec - 1,
      );
      if (!targetFile || (nextCues.length === 0 && !hasPendingTx)) {
        return Promise.resolve();
      }
      const activeList = nextCues.filter(cue => !cue.filteredOut);
      const translated = activeList.filter(cue => cue.th.trim()).length;
      const preset = getActiveGlossaryPreset(glossary);
      const checkpoint: DraftCheckpoint = {
        key: buildDraftKey(targetFile.name, targetFile.size),
        fileName: targetFile.name,
        fileSize: targetFile.size,
        duration: nextDuration ?? duration,
        range: { ...nextRange },
        transcriptRange: nextTranscriptRange ? { ...nextTranscriptRange } : null,
        cues: nextCues.map(cue => ({ ...cue })),
        batchStates: { ...nextBatchStates },
        glossaryPresetId: glossary.enabled ? preset.id : null,
        glossaryPresetName: glossary.enabled ? preset.name : '',
        libraryId: nextLibraryId,
        translatedCount: translated,
        activeCount: activeList.length,
        ...(txProgress
          ? {
              clipStartSec: txProgress.clipStartSec,
              clipEndSec: txProgress.clipEndSec,
              transcribedUpToSec: txProgress.transcribedUpToSec,
              completedChunkCount: txProgress.completedChunkCount,
              totalChunkCount: txProgress.totalChunkCount,
              transcriptionCompleted: txProgress.completed,
            }
          : {}),
        updatedAt: Date.now(),
      };
      return saveDraftCheckpoint(checkpoint);
    },
    [duration, glossary],
  );

  const isProcessing = processing.stage !== 'idle';
  const ready = Boolean(file && videoURL && duration > 0);
  isProcessingRef.current = isProcessing;
  readyRef.current = ready;
  const selectedDuration = Math.max(0, range.end - range.start);
  const canProcess = ready && selectedDuration > 0 && !isProcessing;

  const baseName = file?.name.replace(/\.[^.]+$/, '') || cloudProject?.title.replace(/[\\/:*?"<>|]/g, '_') || 'substudio';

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
  activeCuesRef.current = activeCues;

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

  const [failedCount, completedBatches] = useMemo(() => [
    states.filter(state => state.status === 'error').length,
    states.filter(state => state.status === 'done').length,
  ], [states]);

  const currentCue = useMemo(() => {
    const index = findActiveCueIndex(activeCues, currentTime);
    return index >= 0 ? activeCues[index] : undefined;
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
  activeCueIdRef.current = currentCueId;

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

  const replaceVideoSource = useCallback((nextFile: File) => {
    // Purge WebKit media decoder buffers before revoking old Blob URL.
    intentionalPauseAtRef.current = Date.now();
    releaseVideoElement(videoRef.current);

    const prevUrl = videoUrlRef.current;
    if (prevUrl) {
      URL.revokeObjectURL(prevUrl);
      videoUrlRef.current = '';
    }

    currentTimeRef.current = 0;
    lastDisplaySecRef.current = -1;
    lastUiSyncAtRef.current = 0;
    activeCueIdRef.current = undefined;

    const nextUrl = URL.createObjectURL(nextFile);
    videoUrlRef.current = nextUrl;
    setFile(nextFile);
    setVideoURL(nextUrl);
  }, []);

  const libraryReadId = useRef(0);
  const refreshLibrary = useCallback(
    async (showSpinner = false, includeInspection = false, inspectEmpty = false) => {
      const request = ++libraryReadId.current;
      if (showSpinner) setLibraryLoading(true);
      if (inspectEmpty) setLibraryInspection(null);
      try {
        const items = await listLibraryItems();
        if (request !== libraryReadId.current) return;
        setLibraryItems(items);
        setLibraryError(null);
        setLibraryLoading(false);
        libraryCloudRefresh();
        void getStorageSummary(items).then(summary => {
          if (request === libraryReadId.current) setLibrarySummary(summary);
        }).catch(() => { /* Storage estimates are optional. */ });
        if (includeInspection || (inspectEmpty && items.length === 0)) {
          setInspectingLibraryStorage(true);
          try {
            const inspection = await inspectLibraryStorage(items);
            if (request === libraryReadId.current) setLibraryInspection(inspection);
          } catch {
            if (request === libraryReadId.current && inspectEmpty) {
              setLibraryError('ตรวจไฟล์ในเครื่องไม่สำเร็จ กรุณาลองอ่านคลังอีกครั้ง');
            }
          }
        }
      } catch (error) {
        if (request !== libraryReadId.current) return;
        const message = errorMessage(error);
        setLibraryError(message);
        // Still fetch real device storage usage even if IndexedDB failed to open.
        const device = await estimateDeviceStorage();
        setLibrarySummary(previous => ({
          ...previous,
          quotaBytes: device.quotaBytes,
          usageBytes: device.usageBytes,
          persisted: device.persisted,
        }));
      } finally {
        if (request === libraryReadId.current) {
          setLibraryLoading(false);
          setInspectingLibraryStorage(false);
        }
      }
    },
    [libraryCloudRefresh],
  );

  const handleInspectLibraryStorage =
    useCallback(async (): Promise<LibraryStorageInspection> => {
      setInspectingLibraryStorage(true);
      try {
        const inspection = await inspectLibraryStorage();
        setLibraryInspection(inspection);
        setLibrarySummary(previous => ({
          ...previous,
          quotaBytes: inspection.quotaBytes,
          usageBytes: inspection.usageBytes,
          persisted: inspection.persisted,
        }));
        return inspection;
      } finally {
        setInspectingLibraryStorage(false);
      }
    }, []);

  const handleRecoverLibraryOrphans =
    useCallback(async (): Promise<ScanRecoverOrphansResult> => {
      setRecoveringLibrary(true);
      try {
        const result = await scanAndRecoverOrphanVideos();
        await refreshLibrary(false, true);
        if (result.recoveredCount > 0) {
          notify(
            'success',
            `กู้คืนวิดีโอตกค้างกลับเข้าคลังแล้ว ${result.recoveredCount} เรื่อง (${formatLibrarySize(result.recoveredBytes)})`,
          );
        }
        return result;
      } finally {
        setRecoveringLibrary(false);
      }
    }, [refreshLibrary]);

  const handlePurgeLibraryOrphans =
    useCallback(async (): Promise<PurgeOrphanStorageResult> => {
      setPurgingLibrary(true);
      try {
        const result = await purgeOrphanStorage();
        await refreshLibrary(false, true);
        if (result.totalRemovedCount > 0) {
          notify(
            'success',
            `ล้างไฟล์ตกค้างแล้ว ${result.totalRemovedCount} รายการ เคลียร์พื้นที่ได้ ${formatLibrarySize(result.totalFreedBytes)}`,
          );
        } else {
          notify('info', 'ไม่พบไฟล์ตกค้างที่ต้องล้าง');
        }
        return result;
      } finally {
        setPurgingLibrary(false);
      }
    }, [refreshLibrary]);

  const persistPlaybackPosition = useCallback(
    (force: boolean, options?: { resetToStart?: boolean }) => {
      const id = activeLibraryIdRef.current;
      const video = videoRef.current;
      if (!id || !video || !Number.isFinite(video.currentTime)) return;

      // Never overwrite a saved resume point with 0 before Safari finishes seeking to it.
      if (pendingResumeTimeRef.current !== null && !options?.resetToStart) {
        return;
      }

      const rawPos = Math.max(0, video.currentTime);
      const dur =
        Number.isFinite(video.duration) && video.duration > 0
          ? video.duration
          : durationRef.current;
      const isFinished =
        options?.resetToStart === true || (dur > 3 && rawPos >= dur - 3);
      const posToSave = isFinished ? 0 : rawPos;
      const now = Date.now();
      const last = lastSavedPositionRef.current;

      if (!force) {
        if (last.id === id && now - last.savedAt < 5000) return;
        if (last.id === id && !isFinished && Math.abs(posToSave - last.time) < 0.5) {
          return;
        }
      } else if (
        !options?.resetToStart &&
        last.id === id &&
        Math.abs(posToSave - last.time) < 0.2
      ) {
        return;
      }

      lastSavedPositionRef.current = { id, time: posToSave, savedAt: now };

      void updateLibraryWatchState(id, { lastPlaybackTime: posToSave })
        .then(() => {
          setLibraryItems(previous =>
            previous.map(item =>
              item.id === id
                ? {
                    ...item,
                    lastPosition: posToSave,
                    lastPlaybackTime: posToSave,
                  }
                : item,
            ),
          );
          if (force) libraryCloudRefresh();
        })
        .catch(() => undefined);
    },
    [libraryCloudRefresh],
  );

  persistPlaybackPositionRef.current = persistPlaybackPosition;

  const handleCloseLibrary = useCallback(() => setLibraryOpen(false), []);

  useEffect(() => {
    void requestPersistentStorage();
    void refreshLibrary(true);
  }, [refreshLibrary]);

  useEffect(() => {
    if (!libraryOpen) return;
    const reload = () => { void refreshLibrary(true, false, true); };
    reload();
    const restore = (e: PageTransitionEvent) => { if (e.persisted) reload(); };
    window.addEventListener('pageshow', restore);
    return () => window.removeEventListener('pageshow', restore);
  }, [libraryOpen, refreshLibrary]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const vv = window.visualViewport;
    if (!vv) return;

    const rootStyle = document.documentElement.style;
    let rafId = 0;
    let lastKb = '0px';

    const isEditableElement = (el: Element | null): boolean => {
      if (!el || !(el instanceof HTMLElement)) return false;
      if (el.isContentEditable) return true;
      const tag = el.tagName;
      if (tag === 'TEXTAREA') return true;
      if (tag === 'INPUT') {
        const type = ((el as HTMLInputElement).type || 'text').toLowerCase();
        return !['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'file'].includes(
          type,
        );
      }
      return false;
    };

    const applyKeyboardInset = () => {
      rafId = 0;
      const isPinchZoomed = typeof vv.scale === 'number' && vv.scale > 1.05;
      const heightDiff = Math.round(window.innerHeight - vv.height);
      const keyboardOpen =
        !isPinchZoomed &&
        heightDiff > 120 &&
        isEditableElement(document.activeElement);
      const nextKb = keyboardOpen ? `${heightDiff}px` : '0px';

      if (nextKb !== lastKb) {
        lastKb = nextKb;
        rootStyle.setProperty('--kb-inset', nextKb);
      }
    };

    const scheduleSync = () => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(applyKeyboardInset);
    };

    rootStyle.setProperty('--kb-inset', '0px');
    vv.addEventListener('resize', scheduleSync);
    document.addEventListener('focusin', scheduleSync);
    document.addEventListener('focusout', scheduleSync);

    return () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
      vv.removeEventListener('resize', scheduleSync);
      document.removeEventListener('focusin', scheduleSync);
      document.removeEventListener('focusout', scheduleSync);
      rootStyle.removeProperty('--kb-inset');
    };
  }, []);

  useEffect(() => {
    function flushPosition() {
      if (document.visibilityState === 'hidden') {
        persistPlaybackPositionRef.current(true);
      }
    }
    function handlePageHide() {
      persistPlaybackPositionRef.current(true);
    }

    document.addEventListener('visibilitychange', flushPosition);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      document.removeEventListener('visibilitychange', flushPosition);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, []);

  useEffect(() => {
    return () => {
      persistPlaybackPositionRef.current(true);
      intentionalPauseAtRef.current = Date.now();
      releaseVideoElement(videoRef.current);
      if (videoUrlRef.current) {
        URL.revokeObjectURL(videoUrlRef.current);
        videoUrlRef.current = '';
      }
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

  const syncPlayback = useCallback((forceState = false) => {
    const video = videoRef.current;

    if (!video) return;

    const rawTime = Number.isFinite(video.currentTime)
      ? Math.max(0, video.currentTime)
      : 0;
    const dur =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : durationRef.current;

    const previewEnd = previewEndRef.current;

    if (!video.seeking && previewEnd !== null && rawTime >= previewEnd) {
      previewEndRef.current = null;
      intentionalPauseAtRef.current = Date.now();
      video.pause();
      video.currentTime = previewEnd;
      currentTimeRef.current = previewEnd;
      syncTimeDom(previewEnd, dur);
      lastDisplaySecRef.current = Math.floor(previewEnd);
      lastUiSyncAtRef.current = performance.now();
      const idx = findActiveCueIndex(activeCuesRef.current, previewEnd);
      activeCueIdRef.current = idx >= 0 ? activeCuesRef.current[idx].id : undefined;
      setCurrentTime(previewEnd);
      persistPlaybackPosition(true);
      return;
    }

    // Update playhead, scrubber, and clock text directly via DOM refs at 60fps without re-rendering App.
    currentTimeRef.current = rawTime;
    syncTimeDom(rawTime, dur);

    // Trigger React state update immediately when active subtitle changes (via Binary Search),
    // or throttle clock sync to displayed-second changes (>= 250ms) / explicit seek & pause.
    const nextIdx = findActiveCueIndex(activeCuesRef.current, rawTime);
    const nextCueId = nextIdx >= 0 ? activeCuesRef.current[nextIdx].id : undefined;
    const cueChanged = nextCueId !== activeCueIdRef.current;
    const displaySec = Math.floor(rawTime);
    const now = performance.now();

    if (
      forceState ||
      cueChanged ||
      (displaySec !== lastDisplaySecRef.current && now - lastUiSyncAtRef.current >= 250)
    ) {
      activeCueIdRef.current = nextCueId;
      lastDisplaySecRef.current = displaySec;
      lastUiSyncAtRef.current = now;
      setCurrentTime(rawTime);
    }

    if (!video.paused) {
      persistPlaybackPosition(false);
    }
  }, [persistPlaybackPosition, syncTimeDom]);

  useEffect(() => {
    if (!playing) return;

    let frame = 0;

    function tick() {
      syncPlayback(false);

      if (videoRef.current && !videoRef.current.paused) {
        frame = requestAnimationFrame(tick);
      }
    }

    frame = requestAnimationFrame(tick);

    return () => cancelAnimationFrame(frame);
  }, [playing, syncPlayback]);

  useEffect(() => {
    if (tab !== 'cues' || !followPlayback || currentCueId === undefined) return;

    const index = findCueIndexById(visibleCues, currentCueId);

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
  }, [currentCueId, currentPage, followPlayback, visibleCues, tab]);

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

  function commitGlossary(next: GlossaryStore) {
    saveGlossaryStore(next);
    setGlossary(next);
    const preset = getActiveGlossaryPreset(next);
    const count = getValidGlossaryEntries(preset).length;
    notify(
      'success',
      next.enabled
        ? `บันทึกและเปิดใช้พจนานุกรม "${preset.name}" (${count} รายการ)`
        : `บันทึกพจนานุกรม "${preset.name}" แล้ว (ปิดใช้งานอยู่)`,
    );
  }

  function applyDraftCheckpoint(
    draft: DraftCheckpoint,
    targetDuration?: number,
    options?: { silent?: boolean },
  ): {
    restoredCues: SubtitleCue[];
    restoredBatchStates: Record<number, BatchState>;
    txProgress: TranscriptionProgressInfo | null;
  } {
    // A local draft is a separate workspace; do not overwrite an unrelated cloud project.
    setCloudProject(null);
    const validDuration = targetDuration && targetDuration > 0 ? targetDuration : duration;
    const restoredCues = draft.cues.map(cue => ({ ...cue }));
    const restoredBatchStates = { ...draft.batchStates };
    const txProgress = extractTranscriptionProgress(draft);

    setCues(restoredCues);
    setBatchStates(restoredBatchStates);
    updateTranscriptionProgress(txProgress);

    if (draft.range && draft.range.end > draft.range.start) {
      if (validDuration > 0) {
        const clampedStart = Math.max(0, Math.min(draft.range.start, validDuration));
        const clampedEnd = Math.max(clampedStart, Math.min(draft.range.end, validDuration));
        if (clampedEnd > clampedStart) {
          setRange({ start: clampedStart, end: clampedEnd });
        }
      } else {
        setRange({ ...draft.range });
      }
    }
    setTranscriptRange(draft.transcriptRange ? { ...draft.transcriptRange } : null);
    setSearch('');
    setPage(0);
    setShowFiltered(false);
    setOnlyUntranslated(false);
    setFollowPlayback(true);

    if (
      draft.glossaryPresetId &&
      glossary.presets.some(preset => preset.id === draft.glossaryPresetId)
    ) {
      const nextGlossary: GlossaryStore = {
        ...glossary,
        enabled: true,
        activePresetId: draft.glossaryPresetId,
      };
      saveGlossaryStore(nextGlossary);
      setGlossary(nextGlossary);
    }

    setPendingDraft(null);
    const activeTotal = restoredCues.filter(c => !c.filteredOut).length;
    const translatedTotal = restoredCues.filter(c => !c.filteredOut && c.th.trim()).length;
    const isTxIncomplete = Boolean(
      txProgress &&
        !txProgress.completed &&
        txProgress.transcribedUpToSec < txProgress.clipEndSec - 1,
    );
    setTab(!isTxIncomplete && translatedTotal < activeTotal ? 'batches' : 'cues');

    if (!options?.silent) {
      if (isTxIncomplete && txProgress) {
        notify(
          'success',
          `กู้คืนผลถอดเสียง ${txProgress.completedChunkCount}/${txProgress.totalChunkCount} ส่วนแล้ว (${activeTotal} บรรทัด) กด "ถอดเสียงต่อจากส่วนที่ค้าง" เพื่อทำต่อได้เลย`,
        );
      } else {
        notify(
          'success',
          `กู้คืนงานค้างแล้ว (แปลแล้ว ${translatedTotal}/${activeTotal} บรรทัด)`,
        );
      }
    }

    return { restoredCues, restoredBatchStates, txProgress };
  }

  async function handleResumeDraft(autoStartTranscription = false) {
    if (!pendingDraft) return;
    const draft = pendingDraft;

    if (draftBannerMode === 'startup' && !file) {
      if (draft.libraryId) {
        const libItem = libraryItems.find(item => item.id === draft.libraryId);
        if (libItem) {
          await handleOpenLibraryItem(libItem, draft);
          return;
        }
      }
      fileRef.current?.click();
      notify('info', `กรุณาเลือกไฟล์ "${draft.fileName}" เพื่อทำต่อจากจุดค้าง`);
      return;
    }

    const restored = applyDraftCheckpoint(draft, undefined, {
      silent: autoStartTranscription && hasIncompleteTranscription(draft),
    });

    if (
      autoStartTranscription &&
      restored.txProgress &&
      !restored.txProgress.completed &&
      restored.txProgress.transcribedUpToSec < restored.txProgress.clipEndSec - 1
    ) {
      resumeTranscription({
        overrideProgress: restored.txProgress,
        overrideCues: restored.restoredCues,
        overrideBatchStates: restored.restoredBatchStates,
      });
    }
  }

  function handleDiscardDraft() {
    if (!pendingDraft) return;
    const key = pendingDraft.key;
    setPendingDraft(null);
    updateTranscriptionProgress(null);
    void deleteDraftCheckpointByKey(key);
    notify('info', 'ล้างงานค้างเรียบร้อยแล้ว เริ่มงานใหม่ได้เลย');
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

    // Opening a cloud project does not download the video. Reattach the matching local
    // file without resetting the restored dialogue or trim range.
    if (cloudProject && !file && (
      cloudProject.media
        ? next.name === cloudProject.media.name && next.size === cloudProject.media.size
        : window.confirm('ใช้วิดีโอนี้กับคำบรรยายของโปรเจกต์คลาวด์ปัจจุบันหรือไม่?')
    )) {
      setActiveLibraryId(null);
      setPendingDraft(null);
      updateTranscriptionProgress(null);
      setCloudProject({ ...cloudProject, media: { name: next.name, size: next.size } });
      replaceVideoSource(next);
      setPlaying(false);
      setCurrentTime(0);
      notify('success', 'นำวิดีโอในอุปกรณ์มาเชื่อมกับคำบรรยายบนคลาวด์แล้ว');
      return;
    }

    if (
      cues.length > 0 &&
      !window.confirm('เปลี่ยนวิดีโอและล้างคำบรรยายปัจจุบันหรือไม่?')
    ) {
      return;
    }

    persistPlaybackPosition(true);
    intentionalPauseAtRef.current = Date.now();
    videoRef.current?.pause();
    previewEndRef.current = null;
    pendingResumeTimeRef.current = null;
    lastSavedPositionRef.current = { id: null, time: -1, savedAt: 0 };

    currentTimeRef.current = 0;
    lastDisplaySecRef.current = 0;
    syncTimeDom(0, 0);
    setTab('cues');
    setActiveLibraryId(null);
    setCloudProject(null);
    setPendingDraft(null);
    updateTranscriptionProgress(null);
    setSpeedMenuOpen(false);
    setTunerOpen(false);
    replaceVideoSource(next);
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

    void loadDraftCheckpoint(next.name, next.size).then(draft => {
      if (
        draft &&
        fileStateRef.current?.name === next.name &&
        fileStateRef.current?.size === next.size
      ) {
        setPendingDraft(draft);
        setDraftBannerMode('matched');
      }
    });
  }

  async function handleSaveToLibrary() {
    if (!file || isProcessing || savingLibrary) return;

    setSavingLibrary(true);
    setSaveLibraryPercent(null);
    const releaseWakeLock = acquireWakeLock('save-library');
    try {
      const video = videoRef.current;
      const currentPos =
        video && Number.isFinite(video.currentTime)
          ? Math.max(0, video.currentTime)
          : currentTime;
      const actualDuration =
        video && Number.isFinite(video.duration) && video.duration > 0
          ? video.duration
          : duration;

      const existing = activeLibraryId
        ? libraryItems.find(item => item.id === activeLibraryId)
        : undefined;
      const thumbnailDataUrl = captureVideoThumbnail(
        video,
        existing?.thumbnailDataUrl ?? '',
      );

      if (existing) {
        if (openedLibraryUpdatedAtRef.current !== undefined &&
            existing.cloudLink && existing.updatedAt !== openedLibraryUpdatedAtRef.current &&
            !window.confirm('คำบรรยายบนคลาวด์มีเวอร์ชันใหม่กว่า ต้องการบันทึกเวอร์ชันที่เปิดอยู่ทับหรือไม่?')) return;
        openedLibraryUpdatedAtRef.current = existing.updatedAt;
        const updated = await saveLibraryItem({
          id: existing.id,
          cues,
          duration: actualDuration,
          thumbnailDataUrl,
          lastPosition: currentPos,
        });
        openedLibraryUpdatedAtRef.current = updated.updatedAt;
        lastSavedPositionRef.current = {
          id: updated.id,
          time: updated.lastPosition,
          savedAt: Date.now(),
        };
        await refreshLibrary(false);
        notify('success', 'อัปเดตซับไตเติลและข้อมูลในคลังเรียบร้อยแล้ว');
      } else {
        setSaveLibraryPercent(0);
        const saved = await saveLibraryItem({
          file,
          title: baseName,
          duration: actualDuration,
          cues,
          thumbnailDataUrl,
          lastPosition: currentPos,
          onProgress: progress => {
            setSaveLibraryPercent(progress.percent);
          },
        });
        setActiveLibraryId(saved.id);
        openedLibraryUpdatedAtRef.current = saved.updatedAt;
        lastSavedPositionRef.current = {
          id: saved.id,
          time: saved.lastPosition,
          savedAt: Date.now(),
        };
        await refreshLibrary(false);
        notify(
          'success',
          `บันทึกลงคลังเรียบร้อยแล้ว (${saved.storageBackend === 'opfs' ? 'OPFS' : 'IndexedDB'})`,
        );
      }
    } catch (error) {
      notify('error', formatLibrarySaveError(error, file.size));
    } finally {
      releaseWakeLock();
      setSavingLibrary(false);
      setSaveLibraryPercent(null);
    }
  }

  async function handleOpenLibraryItem(
    item: LibraryViewItem,
    autoResumeDraft?: DraftCheckpoint,
    selectedFile?: File,
  ) {
    if (isProcessing || openingLibraryId || deletingLibraryId) return;

    if (
      !autoResumeDraft &&
      (!activeLibraryId || cloudProject) &&
      cues.length > 0 &&
      !window.confirm('เปิดวิดีโอจากคลังและแทนที่คำบรรยายที่ยังไม่บันทึกหรือไม่?')
    ) {
      return;
    }

    setOpeningLibraryId(item.id);
    try {
      persistPlaybackPosition(true);
      if (item.cloudOnly) {
        if (!selectedFile || selectedFile.name !== item.fileName || selectedFile.size !== item.size) {
          throw new Error('กรุณาเลือกไฟล์ต้นฉบับชื่อและขนาดตรงกับ ' + item.fileName);
        }
        if (item.cloudLink?.ownerId !== cloudLibrary.owner) throw new Error('กรุณาเข้าสู่ระบบบัญชีเดิม');
        const saved = await saveLibraryItem({
          id: item.id, title: item.title, file: selectedFile, duration: item.duration, cues: item.cues,
          thumbnailDataUrl: item.thumbnailDataUrl, lastPosition: item.lastPlaybackTime ?? item.lastPosition,
          cloudLink: item.cloudLink, playbackUpdatedAt: item.playbackUpdatedAt,
        });
        item = saved;
        await refreshLibrary(false);
      }
      const loadedFile = await loadLibraryVideoFile(item.id);
      openedLibraryUpdatedAtRef.current = item.updatedAt;

      const watchedAt = Date.now();
      const savedTime =
        typeof item.lastPlaybackTime === 'number' &&
        Number.isFinite(item.lastPlaybackTime)
          ? Math.max(0, item.lastPlaybackTime)
          : Math.max(0, item.lastPosition || 0);
      const hasResumableTime =
        savedTime > 2 && (item.duration <= 0 || savedTime < item.duration - 3);
      const resumeTarget = hasResumableTime ? savedTime : null;
      const initialDisplayTime = resumeTarget ?? 0;

      intentionalPauseAtRef.current = Date.now();
      videoRef.current?.pause();
      previewEndRef.current = null;
      pendingResumeTimeRef.current = resumeTarget;
      lastSavedPositionRef.current = {
        id: item.id,
        time: initialDisplayTime,
        savedAt: watchedAt,
      };

      // Immediately persist lastWatchedAt (metadata-only) and bump this clip to the top of the library.
      void updateLibraryWatchState(item.id, { lastWatchedAt: watchedAt }).catch(
        () => undefined,
      );
      setLibraryItems(previous =>
        sortLibraryItems(
          previous.map(entry =>
            entry.id === item.id
              ? { ...entry, lastWatchedAt: watchedAt }
              : entry,
          ),
        ),
      );

      setTab('cues');
      setActiveLibraryId(item.id);
      setCloudProject(null);
      setPendingDraft(null);
      updateTranscriptionProgress(null);
      setSpeedMenuOpen(false);
      setTunerOpen(false);
      replaceVideoSource(loadedFile);
      setDuration(item.duration);
      currentTimeRef.current = initialDisplayTime;
      lastDisplaySecRef.current = Math.floor(initialDisplayTime);
      syncTimeDom(initialDisplayTime, item.duration);
      setCurrentTime(initialDisplayTime);
      setPlaying(false);
      setRange({ start: 0, end: item.duration });
      setTrimmedVideo(null);
      setTranscriptRange(null);
      setCues(item.cues.map(cue => ({ ...cue })));
      setBatchStates({});
      setSearch('');
      setPage(0);
      setShowFiltered(false);
      setOnlyUntranslated(false);
      setFollowPlayback(true);
      setLibraryOpen(false);

      if (autoResumeDraft) {
        applyDraftCheckpoint(autoResumeDraft, item.duration);
      } else {
        notify('success', `เปิด "${item.title}" จากคลังแล้ว`);
        void loadDraftCheckpoint(loadedFile.name, loadedFile.size).then(draft => {
          if (
            !draft ||
            fileStateRef.current?.name !== loadedFile.name ||
            fileStateRef.current?.size !== loadedFile.size
          ) {
            return;
          }
          const itemTranslated = item.cues.filter(
            cue => !cue.filteredOut && cue.th.trim(),
          ).length;
          if (
            hasIncompleteTranscription(draft) ||
            item.cues.length === 0 ||
            draft.translatedCount !== itemTranslated ||
            draft.updatedAt > item.updatedAt
          ) {
            setPendingDraft(draft);
            setDraftBannerMode('matched');
          }
        });
      }
    } catch (error) {
      notify('error', errorMessage(error));
    } finally {
      setOpeningLibraryId(null);
    }
  }

  async function handleRenameLibraryItem(id: string, nextTitle: string) {
    await saveLibraryItem({ id, title: nextTitle });
    await refreshLibrary(false);
    notify('success', 'เปลี่ยนชื่อเรื่องในคลังแล้ว');
  }

  async function handleDeleteLibraryItem(id: string) {
    if (deletingLibraryId) return;
    setDeletingLibraryId(id);
    try {
      const item = cloudLibrary.items.find(entry => entry.id === id);
      if (item) await cloudLibrary.archive(item);
      if (!item?.cloudOnly) await deleteLibraryItem(id);
      if (activeLibraryIdRef.current === id) {
        setActiveLibraryId(null);
        pendingResumeTimeRef.current = null;
        lastSavedPositionRef.current = { id: null, time: -1, savedAt: 0 };
      }
      setLibraryInspection(null);
      await refreshLibrary(false, false);
      notify('success', 'ลบวิดีโอออกจากคลังแล้ว');
    } catch (error) {
      notify('error', errorMessage(error));
      throw error;
    } finally {
      setDeletingLibraryId(null);
    }
  }

  function applyPendingResume(
    video: HTMLVideoElement,
    source: 'loadedmetadata' | 'canplay',
  ) {
    // Never touch currentTime if the video is already playing.
    if (!video.paused) {
      pendingResumeTimeRef.current = null;
      return;
    }

    const dur =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const pending = pendingResumeTimeRef.current;

    if (pending === null) {
      if (source === 'loadedmetadata') {
        currentTimeRef.current = 0;
        lastDisplaySecRef.current = 0;
        syncTimeDom(0, dur);
        setCurrentTime(0);
      }
      return;
    }

    if (
      !Number.isFinite(pending) ||
      pending <= 2 ||
      (dur > 3 && pending >= dur - 3)
    ) {
      pendingResumeTimeRef.current = null;
      if (source === 'loadedmetadata') {
        currentTimeRef.current = 0;
        lastDisplaySecRef.current = 0;
        syncTimeDom(0, dur);
        setCurrentTime(0);
      }
      return;
    }

    if (video.readyState < 1 || dur <= 0) {
      return;
    }

    // One-shot consume BEFORE setting currentTime so Safari never seeks twice.
    pendingResumeTimeRef.current = null;

    const targetTime = Math.max(0, Math.min(pending, Math.max(0, dur - 0.1)));
    try {
      video.currentTime = targetTime;
    } catch {
      // Ignore if Safari rejects seek on unseekable media.
    }

    currentTimeRef.current = targetTime;
    lastDisplaySecRef.current = Math.floor(targetTime);
    lastUiSyncAtRef.current = performance.now();
    const idx = findActiveCueIndex(activeCuesRef.current, targetTime);
    activeCueIdRef.current = idx >= 0 ? activeCuesRef.current[idx].id : undefined;
    syncTimeDom(targetTime, dur);
    setCurrentTime(targetTime);

    if (activeLibraryIdRef.current) {
      lastSavedPositionRef.current = {
        id: activeLibraryIdRef.current,
        time: targetTime,
        savedAt: Date.now(),
      };
    }
  }

  function handleMetadata() {
    const video = videoRef.current;

    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) {
      notify('error', 'Safari ไม่สามารถอ่านระยะเวลาของวิดีโอนี้ได้');
      return;
    }

    video.playbackRate = playbackRate;
    setDuration(video.duration);
    setRange(previous =>
      previous.end > previous.start && previous.end <= video.duration
        ? previous
        : { start: 0, end: video.duration },
    );

    applyPendingResume(video, 'loadedmetadata');
  }

  function handleCanPlay() {
    const video = videoRef.current;
    if (!video || pendingResumeTimeRef.current === null || !video.paused) return;
    if (video.readyState >= 1) {
      applyPendingResume(video, 'canplay');
    }
  }

  const seekTo = useCallback((seconds: number) => {
    const video = videoRef.current;
    const dur = durationRef.current;

    if (!video || !readyRef.current || !Number.isFinite(seconds)) return;

    const nextTime = Math.max(0, Math.min(dur, seconds));

    previewEndRef.current = null;
    pendingResumeTimeRef.current = null;
    video.currentTime = nextTime;
    currentTimeRef.current = nextTime;
    lastDisplaySecRef.current = Math.floor(nextTime);
    lastUiSyncAtRef.current = performance.now();
    const idx = findActiveCueIndex(activeCuesRef.current, nextTime);
    activeCueIdRef.current = idx >= 0 ? activeCuesRef.current[idx].id : undefined;
    syncTimeDom(nextTime, dur);
    setCurrentTime(nextTime);
  }, [syncTimeDom]);

  function playOnly() {
    const video = videoRef.current;
    if (!video || !ready) return;

    const nowPerf = performance.now();
    lastPlayButtonAtRef.current = nowPerf;

    if (tapTimerRef.current !== null) {
      window.clearTimeout(tapTimerRef.current);
      tapTimerRef.current = null;
    }

    previewEndRef.current = null;
    pendingResumeTimeRef.current = null;

    if (video.paused || video.ended) {
      lastToggleAtRef.current = nowPerf;
      lastPlayAttemptAtRef.current = Date.now();
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        void playPromise.catch((error: unknown) => {
          const errName =
            error instanceof Error && error.name ? error.name : 'PlayError';
          const errMsg =
            error instanceof Error && error.message ? `: ${error.message}` : '';
          notify('error', `Safari ปฏิเสธการเล่นวิดีโอ (${errName}${errMsg})`);
        });
      }
    }
  }

  function togglePlayback(fromPlayButton = false) {
    const video = videoRef.current;
    if (!video || !ready) return;

    const nowPerf = performance.now();
    if (fromPlayButton) {
      lastPlayButtonAtRef.current = nowPerf;
    }
    if (nowPerf - lastToggleAtRef.current < 400) return;
    lastToggleAtRef.current = nowPerf;

    if (tapTimerRef.current !== null) {
      window.clearTimeout(tapTimerRef.current);
      tapTimerRef.current = null;
    }

    // Always clear any subtitle-line preview end and pending resume when user manually toggles playback.
    previewEndRef.current = null;
    pendingResumeTimeRef.current = null;

    if (video.paused || video.ended) {
      lastPlayAttemptAtRef.current = Date.now();
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        void playPromise.catch((error: unknown) => {
          const errName =
            error instanceof Error && error.name ? error.name : 'PlayError';
          const errMsg =
            error instanceof Error && error.message ? `: ${error.message}` : '';
          notify('error', `Safari ปฏิเสธการเล่นวิดีโอ (${errName}${errMsg})`);
        });
      }
    } else {
      intentionalPauseAtRef.current = Date.now();
      video.pause();
    }
  }

  function toggleMute() {
    const video = videoRef.current;
    if (!video) return;
    const nextMuted = !video.muted;
    video.muted = nextMuted;
    setMuted(nextMuted);
  }

  async function toggleFullscreen() {
    const container = cinemaPlayerRef.current as (HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    }) | null;
    const video = videoRef.current as (HTMLVideoElement & {
      webkitEnterFullscreen?: () => void;
    }) | null;
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitCurrentFullScreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };

    if (
      doc.fullscreenElement ||
      doc.webkitFullscreenElement ||
      doc.webkitCurrentFullScreenElement
    ) {
      try {
        if (doc.exitFullscreen) {
          await doc.exitFullscreen();
        } else if (doc.webkitExitFullscreen) {
          await doc.webkitExitFullscreen();
        }
      } catch {
        // Ignore fullscreen exit error
      }
      return;
    }

    if (container) {
      try {
        if (container.requestFullscreen) {
          await container.requestFullscreen();
          return;
        }
        if (container.webkitRequestFullscreen) {
          await container.webkitRequestFullscreen();
          return;
        }
      } catch {
        // Fall through to native WebKit video fullscreen on iOS/iPadOS
      }
    }

    if (video?.webkitEnterFullscreen) {
      try {
        video.webkitEnterFullscreen();
      } catch {
        notify('error', 'ไม่สามารถเปิดโหมดเต็มจอได้');
      }
    }
  }

  function selectPlaybackRate(rate: number) {
    setPlaybackRate(rate);
    if (videoRef.current) {
      videoRef.current.playbackRate = rate;
    }
    setSpeedMenuOpen(false);
    if (isFullscreen) revealFsControls();
  }

  function handleVideoTap(event: MouseEvent<HTMLVideoElement>) {
    event.stopPropagation();
    if (!ready) return;
    if (performance.now() - lastPlayButtonAtRef.current < 450) {
      return;
    }

    if (speedMenuOpen || tunerOpen) {
      setSpeedMenuOpen(false);
      setTunerOpen(false);
      if (isFullscreen) revealFsControls();
      return;
    }

    const rect = event.currentTarget.getBoundingClientRect();
    const relX = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
    const zone: 'left' | 'center' | 'right' =
      relX < 0.3 ? 'left' : relX > 0.7 ? 'right' : 'center';
    const now = Date.now();
    const prevTap = lastTapRef.current;

    if (
      zone !== 'center' &&
      prevTap &&
      prevTap.zone === zone &&
      now - prevTap.time < 320
    ) {
      if (tapTimerRef.current !== null) {
        window.clearTimeout(tapTimerRef.current);
        tapTimerRef.current = null;
      }
      lastTapRef.current = { time: now, zone };

      const delta = zone === 'left' ? -10 : 10;
      const nextTime = (videoRef.current?.currentTime ?? currentTime) + delta;
      seekTo(nextTime);
      persistPlaybackPosition(true);

      setSeekHud(previous => ({
        side: zone,
        seconds: previous && previous.side === zone ? previous.seconds + 10 : 10,
        key: (previous?.key ?? 0) + 1,
      }));
      if (seekHudTimerRef.current !== null) {
        window.clearTimeout(seekHudTimerRef.current);
      }
      seekHudTimerRef.current = window.setTimeout(() => {
        setSeekHud(null);
        seekHudTimerRef.current = null;
      }, 760);
      return;
    }

    const runSingleTap = () => {
      if (isFullscreen) {
        if (!fsControlsVisible) {
          revealFsControls();
        } else {
          togglePlayback();
          revealFsControls();
        }
      } else {
        togglePlayback();
      }
    };

    const isPausedNow = Boolean(videoRef.current?.paused || videoRef.current?.ended);

    // Call togglePlayback synchronously inside the click gesture when center-tapped or paused
    // so Safari iPadOS never loses user activation on video.play().
    if (zone === 'center' || isPausedNow) {
      if (tapTimerRef.current !== null) {
        window.clearTimeout(tapTimerRef.current);
        tapTimerRef.current = null;
      }
      lastTapRef.current = zone === 'center' ? null : { time: now, zone };
      runSingleTap();
      return;
    }

    lastTapRef.current = { time: now, zone };
    if (tapTimerRef.current !== null) {
      window.clearTimeout(tapTimerRef.current);
    }
    tapTimerRef.current = window.setTimeout(() => {
      tapTimerRef.current = null;
      runSingleTap();
    }, 260);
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
    if (next.start === range.start && next.end === range.end) return;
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

  const playSelection = useCallback((start: number, end: number) => {
    const video = videoRef.current;

    if (!video || end <= start) return;

    if (tapTimerRef.current !== null) {
      window.clearTimeout(tapTimerRef.current);
      tapTimerRef.current = null;
    }

    pendingResumeTimeRef.current = null;
    video.currentTime = start;
    previewEndRef.current = end;
    currentTimeRef.current = start;
    lastDisplaySecRef.current = Math.floor(start);
    lastUiSyncAtRef.current = performance.now();
    const idx = findActiveCueIndex(activeCuesRef.current, start);
    activeCueIdRef.current = idx >= 0 ? activeCuesRef.current[idx].id : undefined;
    syncTimeDom(start, durationRef.current);
    setCurrentTime(start);

    lastPlayAttemptAtRef.current = Date.now();
    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      void playPromise.catch((error: unknown) => {
        previewEndRef.current = null;
        const errName =
          error instanceof Error && error.name ? error.name : 'PlayError';
        const errMsg =
          error instanceof Error && error.message ? `: ${error.message}` : '';
        notify('error', `Safari ปฏิเสธการเล่นวิดีโอ (${errName}${errMsg})`);
      });
    }
  }, [syncTimeDom]);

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

    const releaseWakeLock = acquireWakeLock(`job:${stage}`);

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
      releaseWakeLock();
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

    intentionalPauseAtRef.current = Date.now();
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
    if (requireGroq && parseGroqApiKeys(settings.groqApiKey).length === 0) {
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
    options?: {
      onlyMissing?: boolean;
      targetFile?: File | null;
      targetRange?: TrimRange;
      targetTranscriptRange?: TrimRange | null;
      targetLibraryId?: string | null;
    },
  ) {
    if (signal.aborted) return;

    const onlyMissing = Boolean(options?.onlyMissing);
    const targetFile = options?.targetFile !== undefined ? options.targetFile : file;
    const targetRange = options?.targetRange ?? range;
    const targetTranscriptRange =
      options?.targetTranscriptRange !== undefined
        ? options.targetTranscriptRange
        : transcriptRange;
    const targetLibraryId =
      options?.targetLibraryId !== undefined
        ? options.targetLibraryId
        : activeLibraryIdRef.current;

    const plan = buildTranslationBatches(sourceCues, settings.batchSize);

    if (!plan.batches.length) {
      notify('info', 'ไม่มีคำบรรยายที่ผ่านตัวกรองสำหรับแปล');
      return;
    }

    const expected = onlyMissing
      ? plan.batches.reduce(
          (total, batch) => total + batch.filter(cue => !cue.th.trim()).length,
          0,
        )
      : plan.batches.reduce((total, batch) => total + batch.length, 0);

    if (onlyMissing && expected === 0) {
      notify('info', 'แปลครบทุกบรรทัดแล้ว ไม่มีบรรทัดที่ค้างอยู่');
      return;
    }

    let failed = 0;
    let received = 0;
    let workingCues = sourceCues.map(cue => ({ ...cue }));
    const workingBatchStates: Record<number, BatchState> = onlyMissing
      ? { ...batchStates }
      : {};

    if (!onlyMissing) {
      setBatchStates({});
    }

    report({
      stage: 'translating',
      percent: 0,
      message: onlyMissing
        ? `กำลังเตรียมแปลต่อเฉพาะบรรทัดที่ค้าง (${expected} บรรทัด)`
        : 'กำลังเตรียมชุดคำแปล',
    });

    await translateAllBatches(
      sourceCues,
      settings,
      {
        onBatchState: state => {
          if (signal.aborted) return;

          if (state.status === 'error') failed += 1;

          workingBatchStates[state.batchIndex] = state;
          setBatchStates(previous => ({
            ...previous,
            [state.batchIndex]: state,
          }));

          if (state.status === 'done' || state.status === 'error') {
            persistDraftSnapshot(
              targetFile,
              workingCues,
              workingBatchStates,
              targetRange,
              targetTranscriptRange,
              targetLibraryId,
            );
          }
        },

        onBatchTranslated: (batchIndex, translatedMap) => {
          if (signal.aborted) return;

          received += Object.keys(translatedMap).length;
          workingCues = mergeTranslations(workingCues, batchIndex, translatedMap);

          setCues(previous =>
            mergeTranslations(previous, batchIndex, translatedMap),
          );

          persistDraftSnapshot(
            targetFile,
            workingCues,
            workingBatchStates,
            targetRange,
            targetTranscriptRange,
            targetLibraryId,
          );
        },

        onProgress: report,
      },
      signal,
      {
        glossaryPrompt,
        onlyMissing,
      },
    );

    if (signal.aborted) return;

    if (failed > 0) {
      notify(
        'error',
        `แปลแล้ว ${received}/${expected} บรรทัด มี ${failed} ชุดที่ต้องลองใหม่ (บันทึกงานค้างอัตโนมัติแล้ว)`,
      );
    } else if (received < expected) {
      notify(
        'info',
        `ได้รับคำแปล ${received}/${expected} บรรทัด ตรวจสอบชุดที่มีคำแปลไม่ครบ`,
      );
    } else {
      notify(
        'success',
        onlyMissing
          ? `แปลต่อส่วนที่ค้างสำเร็จ ${received} บรรทัด`
          : `แปลสำเร็จ ${received} บรรทัด`,
      );
    }
  }

  function mergeTranscribedCues(
    existing: SubtitleCue[],
    incoming: SubtitleCue[],
  ): SubtitleCue[] {
    const combined = [
      ...existing.map(cue => ({ ...cue })),
      ...incoming.map(cue => ({ ...cue })),
    ];
    combined.sort((a, b) => a.start - b.start || a.end - b.end);

    const deduped: SubtitleCue[] = [];
    for (const cue of combined) {
      const prev = deduped[deduped.length - 1];
      if (
        prev &&
        Math.abs(prev.start - cue.start) < 0.15 &&
        prev.zh.trim() === cue.zh.trim()
      ) {
        continue;
      }
      deduped.push({
        ...cue,
        id: deduped.length + 1,
      });
    }

    return deduped;
  }

  function runTranscriptionFlow(params: {
    source: File;
    clipRange: TrimRange;
    extractRange: TrimRange;
    initialCues: SubtitleCue[];
    initialBatchStates: Record<number, BatchState>;
    baseCompletedChunks: number;
    priorTotalChunks: number;
    withTranslation: boolean;
    sourceLibraryId: string | null;
    isResume: boolean;
  }) {
    const {
      source,
      clipRange,
      extractRange,
      initialCues,
      initialBatchStates,
      baseCompletedChunks,
      priorTotalChunks,
      withTranslation,
      sourceLibraryId,
      isResume,
    } = params;

    setPendingDraft(null);
    intentionalPauseAtRef.current = Date.now();
    videoRef.current?.pause();

    void runJob(
      'extracting-audio',
      isResume
        ? `กำลังดึงเสียงช่วงที่เหลือ (${formatDisplayTime(extractRange.start)} – ${formatDisplayTime(extractRange.end)})...`
        : 'กำลังอ่านหัวไฟล์ MP4...',
      async (signal, report) => {
        const chunks = await extractAudioChunks(source, extractRange, report, signal);

        try {
          if (signal.aborted) return;

          terminateFFmpeg();

          const grandTotalChunks = Math.max(
            priorTotalChunks,
            baseCompletedChunks + chunks.length,
          );
          let workingCues = initialCues.map(cue => ({ ...cue }));
          const workingBatchStates: Record<number, BatchState> = isResume
            ? { ...initialBatchStates }
            : {};

          report({
            stage: 'transcribing',
            percent: 0,
            message: isResume
              ? `กำลังถอดเสียงต่อส่วนที่ ${baseCompletedChunks + 1}/${grandTotalChunks}...`
              : 'กำลังส่งเสียงไปยัง Groq Whisper',
          });

          let incompleteReview = false;
          await transcribeAudioChunks(chunks, settings, report, signal, {
            onReviewIncomplete: () => { incompleteReview = true; },
            sourceLanguage: isResume && initialCues.length ? initialCues[0].sourceLanguage ?? 'zh' : audioLanguage,
            startingCueId: workingCues.length + 1,
            displayChunkOffset: baseCompletedChunks,
            displayChunkTotal: grandTotalChunks,
            onChunkCompleted: async payload => {
              if (signal.aborted) return;

              workingCues = mergeTranscribedCues(workingCues, payload.chunkCues);
              const completedCount = baseCompletedChunks + payload.chunkIndex + 1;
              const clampedUpTo = Math.min(
                clipRange.end,
                payload.transcribedUpToSec,
              );
              const isComplete =
                payload.chunkIndex + 1 >= chunks.length ||
                clampedUpTo >= clipRange.end - 1;

              const nextTxProgress: TranscriptionProgressInfo = {
                clipStartSec: clipRange.start,
                clipEndSec: clipRange.end,
                transcribedUpToSec: isComplete ? clipRange.end : clampedUpTo,
                completedChunkCount: completedCount,
                totalChunkCount: grandTotalChunks,
                completed: isComplete,
              };

              setCues(workingCues);
              setTranscriptRange(clipRange);
              updateTranscriptionProgress(nextTxProgress);

              if (!isResume && payload.chunkIndex === 0) {
                setBatchStates({});
                setSearch('');
                setPage(0);
                setOnlyUntranslated(false);
                setShowFiltered(false);
                setFollowPlayback(true);
                setRelativeTime(true);
              }

              // Persist immediately after each chunk so HTTP 429 / network drops never lose progress.
              await persistDraftSnapshot(
                source,
                workingCues,
                workingBatchStates,
                clipRange,
                clipRange,
                sourceLibraryId,
                undefined,
                nextTxProgress,
              );
            },
          });

          if (signal.aborted) return;

          const finalTxProgress: TranscriptionProgressInfo = {
            clipStartSec: clipRange.start,
            clipEndSec: clipRange.end,
            transcribedUpToSec: clipRange.end,
            completedChunkCount: grandTotalChunks,
            totalChunkCount: grandTotalChunks,
            completed: true,
          };

          setCues(workingCues);
          setTranscriptRange(clipRange);
          updateTranscriptionProgress(finalTxProgress);

          if (!isResume) {
            setBatchStates({});
            setSearch('');
            setPage(0);
            setOnlyUntranslated(false);
            setShowFiltered(false);
            setFollowPlayback(true);
            setRelativeTime(true);
          }

          await persistDraftSnapshot(
            source,
            workingCues,
            workingBatchStates,
            clipRange,
            clipRange,
            sourceLibraryId,
            undefined,
            finalTxProgress,
          );

          const count = workingCues.filter(cue => !cue.filteredOut).length;

          if (!count) {
            notify(
              'info',
              workingCues.length
                ? 'ทุกบรรทัดถูกกรองออก สามารถตรวจสอบได้ในรายการคำบรรยาย'
                : incompleteReview ? 'รอบแรกไม่มีข้อความและตรวจเสียงรอบสองไม่ครบ' : 'ไม่พบเสียงพูดในช่วงเวลาที่เลือก',
            );
            return;
          }

          if (withTranslation) {
            await translateCues(workingCues, signal, report, {
              onlyMissing: isResume,
              targetFile: source,
              targetRange: clipRange,
              targetTranscriptRange: clipRange,
              targetLibraryId: sourceLibraryId,
            });
          } else {
            notify(
              'success',
              isResume
                ? `ถอดเสียงต่อครบทุกส่วนแล้ว (${count}/${workingCues.length} บรรทัด)`
                : `ถอดเสียงสำเร็จ ${count}/${workingCues.length} บรรทัด (บันทึกจุดค้างอัตโนมัติแล้ว)`,
            );
          }
          if (incompleteReview && !signal.aborted) {
            notify('info', 'ตรวจเสียงรอบสองไม่ครบ บันทึกผลรอบแรกและส่วนที่ตรวจสำเร็จแล้ว');
          }
        } finally {
          chunks.length = 0;
        }
      },
    );
  }

  function transcribe(withTranslation: boolean) {
    if (!file || !canProcess || !ensureKeys(true, withTranslation)) return;

    if (
      cues.length > 0 &&
      !window.confirm('ถอดเสียงใหม่และแทนที่คำบรรยายปัจจุบันหรือไม่?')
    ) {
      return;
    }

    const selection = { ...range };
    runTranscriptionFlow({
      source: file,
      clipRange: selection,
      extractRange: selection,
      initialCues: [],
      initialBatchStates: {},
      baseCompletedChunks: 0,
      priorTotalChunks: 0,
      withTranslation,
      sourceLibraryId: activeLibraryIdRef.current,
      isResume: false,
    });
  }

  function resumeTranscription(options?: {
    overrideProgress?: TranscriptionProgressInfo;
    overrideCues?: SubtitleCue[];
    overrideBatchStates?: Record<number, BatchState>;
  }) {
    if (!file || isProcessing) return;

    const progress = options?.overrideProgress ?? transcriptionProgressRef.current;
    if (
      !progress ||
      progress.completed ||
      progress.transcribedUpToSec >= progress.clipEndSec - 1
    ) {
      return;
    }

    if (!ensureKeys(true, false)) return;

    const clipRange: TrimRange = {
      start: Math.max(0, progress.clipStartSec),
      end: Math.min(duration > 0 ? duration : progress.clipEndSec, progress.clipEndSec),
    };
    const resumeStart = Math.max(clipRange.start, progress.transcribedUpToSec);
    if (clipRange.end - resumeStart <= 0.5) return;

    runTranscriptionFlow({
      source: file,
      clipRange,
      extractRange: { start: resumeStart, end: clipRange.end },
      initialCues: options?.overrideCues ?? cues,
      initialBatchStates: options?.overrideBatchStates ?? batchStates,
      baseCompletedChunks: progress.completedChunkCount,
      priorTotalChunks: progress.totalChunkCount,
      withTranslation: false,
      sourceLibraryId: activeLibraryIdRef.current,
      isResume: true,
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
      (signal, report) => translateCues(cues, signal, report, { onlyMissing: false }),
    );
  }

  function resumeMissingTranslations() {
    if (!activeCues.length || !ensureKeys(false, true)) return;
    if (activeCues.length - translatedCount <= 0) {
      notify('info', 'แปลครบทุกบรรทัดแล้ว ไม่มีบรรทัดที่ค้างอยู่');
      return;
    }

    void runJob(
      'translating',
      'กำลังแปลต่อเฉพาะบรรทัดที่ค้าง',
      (signal, report) => translateCues(cues, signal, report, { onlyMissing: true }),
    );
  }

  function retryBatch(batchIndex: number) {
    const batch = batches[batchIndex];
    const initial = initialStates[batchIndex];

    if (!batch?.length || !initial || !ensureKeys(false, true)) return;

    const context =
      batchIndex > 0 ? batches[batchIndex - 1].slice(-6) : [];
    const targetFile = file;
    const targetRange = { ...range };
    const targetTranscriptRange = transcriptRange ? { ...transcriptRange } : null;
    const targetLibraryId = activeLibraryIdRef.current;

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
            glossaryPrompt,
            batches[batchIndex + 1]?.slice(0, 3) ?? [],
          );

          if (signal.aborted) return;

          const nextCues = mergeTranslations(cues, batchIndex, translatedMap);
          const nextBatchStates: Record<number, BatchState> = {
            ...batchStates,
            [batchIndex]: {
              ...initial,
              status: 'done',
              errorMessage: undefined,
            },
          };

          setCues(previous =>
            mergeTranslations(previous, batchIndex, translatedMap),
          );

          setBatchStates(previous => ({
            ...previous,
            [batchIndex]: {
              ...initial,
              status: 'done',
              errorMessage: undefined,
            },
          }));

          persistDraftSnapshot(
            targetFile,
            nextCues,
            nextBatchStates,
            targetRange,
            targetTranscriptRange,
            targetLibraryId,
          );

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

  const editCue = useCallback((id: number, field: 'zh' | 'th', value: string) => {
    if (isProcessingRef.current) return;

    setCues(previous => {
      const next = previous.map(cue =>
        cue.id === id ? { ...cue, [field]: value } : cue,
      );
      const currentFile = fileStateRef.current;
      if (currentFile) {
        if (draftEditTimerRef.current !== null) {
          window.clearTimeout(draftEditTimerRef.current);
        }
        const currentRange = { ...rangeRef.current };
        const currentTranscriptRange = transcriptRangeRef.current
          ? { ...transcriptRangeRef.current }
          : null;
        const currentLibId = activeLibraryIdRef.current;
        const currentBatchStates = { ...batchStatesRef.current };
        draftEditTimerRef.current = window.setTimeout(() => {
          draftEditTimerRef.current = null;
          void persistDraftSnapshot(
            currentFile,
            next,
            currentBatchStates,
            currentRange,
            currentTranscriptRange,
            currentLibId,
          );
        }, 1000);
      }
      return next;
    });
  }, [persistDraftSnapshot]);

  const reapplyFilter = useCallback(() => {
    const currentCues = cuesRef.current;
    const next = applyHallucinationFilter(currentCues, settingsRef.current);

    if (
      next.some((cue, index) => cue.filteredOut !== currentCues[index].filteredOut)
    ) {
      setBatchStates({});
    }

    setCues(next);
  }, []);

  const handleFocusZh = useCallback(() => {
    setFollowPlayback(false);
  }, []);

  const handleFocusTh = useCallback(() => {
    setFollowPlayback(false);
    if (onlyUntranslatedRef.current) {
      setOnlyUntranslated(false);
    }
  }, []);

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

    const source = isEnglish ? 'EN' : 'ZH';
    const language = mode === 'both' ? source + '-TH' : mode === 'zh' ? source : 'TH';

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

  useEffect(() => {
    if (!notice || notice.type === 'error') return;
    const timer = window.setTimeout(() => setNotice(null), 5200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!filtersOpen) return;
    function dismiss(event: Event) {
      if (event.target instanceof Node && !filterRef.current?.contains(event.target)) {
        setFiltersOpen(false);
      }
    }
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') {
        setFiltersOpen(false);
        filterRef.current?.querySelector('button')?.focus();
      }
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [filtersOpen]);

  const missingKeys =
    parseGroqApiKeys(settings.groqApiKey).length === 0 ||
    !settings.openrouterApiKey.trim();
  const hasIncompleteTx = Boolean(
    transcriptionProgress &&
      !transcriptionProgress.completed &&
      transcriptionProgress.transcribedUpToSec < transcriptionProgress.clipEndSec - 1,
  );
  const pendingDraftIncompleteTx = hasIncompleteTranscription(pendingDraft);
  const tabs: Segment<Tab>[] = [
    { value: 'cues', label: 'คำบรรยาย', icon: Captions },
    { value: 'batches', label: 'ชุดแปล', icon: Layers3, badge: failedCount },
    { value: 'export', label: 'ส่งออก', icon: Download },
  ];

  // Playback updates the clock independently of the memoized editor rows.
  const cueRows = useMemo(
    () =>
      pageCues.map(cue => (
        <SubtitleRow
          key={cue.id}
          cue={cue}
          isCurrent={cue.id === currentCueId}
          ready={ready}
          isProcessing={isProcessing}
          filterReasonLabel={
            cue.filterReason
              ? FILTER_REASONS[cue.filterReason] ?? cue.filterReason
              : undefined
          }
          onSeek={seekTo}
          onPlaySelection={playSelection}
          onEditCue={editCue}
          onFocusZh={handleFocusZh}
          onFocusTh={handleFocusTh}
          onBlurZh={reapplyFilter}
        />
      )),
    [
      pageCues,
      currentCueId,
      ready,
      isProcessing,
      seekTo,
      playSelection,
      editCue,
      handleFocusZh,
      handleFocusTh,
      reapplyFilter,
    ],
  );

  const batchRows = useMemo(() => states.map(state => {
    const batch = batches[state.batchIndex];
    const doneCount = batch.filter(cue => cue.th.trim()).length;
    const incomplete = state.status === 'done' && doneCount < batch.length;

    return (
      <article
        key={state.batchIndex}
        className="batch-row"
        data-status={incomplete ? 'partial' : state.status}
      >
        <div className="batch-line">
          <div>
            <h3>ชุดที่ {state.batchIndex + 1} <small>#{state.startId}–{state.endId}</small></h3>
            <p><span>{incomplete ? 'คำแปลไม่ครบ' : BATCH_LABELS[state.status]}</span>
              {' · '}{doneCount}/{batch.length} บรรทัด</p>
          </div>
          <button type="button" className="glass-btn" disabled={isProcessing}
            onClick={() => retryBatch(state.batchIndex)}>
            <RotateCcw size={16} />{state.status === 'idle' ? 'แปลชุดนี้' : 'ลองใหม่'}
          </button>
        </div>
        {state.errorMessage && <p className="error-text">{state.errorMessage}</p>}
      </article>
    );
  }), [states, batches, initialStates, isProcessing, settings, glossaryPrompt, cues, batchStates, file, range, transcriptRange]);

  const untranslatedCount = Math.max(0, activeCues.length - translatedCount);
  const activeSubOffset = isFullscreen ? subTuner.offsetFullscreen : subTuner.offsetNormal;

  function restoreCloudProject(project: CloudProject): boolean {
    if (abortRef.current || savingLibrary || openingLibraryId || deletingLibraryId) return false;
    if ((file || cues.length > 0 || cloudProject) && !window.confirm('เปิดโปรเจกต์จากคลาวด์และแทนที่งานที่กำลังเปิดอยู่หรือไม่? งานบนคลาวด์ที่บันทึกไว้จะไม่ถูกลบ')) return false;
    const data = project.project_data;
    const sameMedia = Boolean(file && data.media && file.name === data.media.name && file.size === data.media.size);
    persistPlaybackPosition(true);
    intentionalPauseAtRef.current = Date.now();
    videoRef.current?.pause();
    previewEndRef.current = null;
    pendingResumeTimeRef.current = null;
    if (!sameMedia) {
      releaseVideoElement(videoRef.current);
      if (videoUrlRef.current) URL.revokeObjectURL(videoUrlRef.current);
      videoUrlRef.current = '';
      setFile(null);
      setVideoURL('');
      setDuration(data.duration);
      setActiveLibraryId(null);
      lastSavedPositionRef.current = { id: null, time: -1, savedAt: 0 };
    } else {
      try { if (videoRef.current) videoRef.current.currentTime = 0; } catch { /* unseekable video */ }
    }
    currentTimeRef.current = 0;
    lastDisplaySecRef.current = -1;
    activeCueIdRef.current = undefined;
    syncTimeDom(0, sameMedia ? duration : data.duration);
    setCurrentTime(0);
    setPlaying(false);
    setTrimmedVideo(null);
    setPendingDraft(null);
    updateTranscriptionProgress(null);
    setRange({ ...data.range });
    setTranscriptRange(data.transcriptRange ? { ...data.transcriptRange } : null);
    setCues(data.cues.map(cue => ({ ...cue })));
    setBatchStates({});
    setDisplayMode(data.displayMode);
    setExportMode(data.exportMode);
    setRelativeTime(data.relativeTime);
    setSearch('');
    setPage(0);
    setShowFiltered(false);
    setOnlyUntranslated(false);
    setFollowPlayback(true);
    setLibraryOpen(false);
    setTab('cues');
    setCloudProject({ id: project.id, owner_id: project.owner_id, title: project.title,
      revision: project.revision, updated_at: project.updated_at, media: data.media });
    notify('success', sameMedia ? `เปิด "${project.title}" แล้ว` : `เปิด "${project.title}" แล้ว สามารถแก้ไขและส่งออกคำบรรยาย หรือเลือกวิดีโอเดิมเพื่อเล่นต่อ`);
    return true;
  }

  return (
    <div className="studio">
      <header className="topbar primary-glass" data-processing={isProcessing}>
        <h1 className="brand">
          <span className="app-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32" fill="currentColor">
              <path d="M10 5.9c0-1.4 1.5-2.2 2.7-1.5l12 6.8c1.2.7 1.2 2.4 0 3.1l-12 6.8c-1.2.7-2.7-.1-2.7-1.5Z" />
              <path d="M5 25h9m4 0h9" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
            </svg>
          </span>
          <span className="brand-meta">
            <span className="brand-name">SubStudio</span>
            <small className="brand-sub">EN · ZH → TH</small>
          </span>
        </h1>

        <div className="utilities">
          <button type="button" className="glass-btn library-trigger"
            aria-label={`คลังวิดีโอ (${cloudLibrary.items.length} เรื่อง)`}
            aria-pressed={libraryOpen}
            data-active={libraryOpen}
            title={libraryOpen ? 'กลับไปสตูดิโอ' : 'คลังวิดีโอออฟไลน์'}
            disabled={isProcessing || Boolean(openingLibraryId || deletingLibraryId)}
            onClick={() => {
              if (libraryOpen) {
                setLibraryOpen(false);
                return;
              }
              intentionalPauseAtRef.current = Date.now();
              videoRef.current?.pause();
              persistPlaybackPosition(true);
              setFiltersOpen(false);
              setSpeedMenuOpen(false);
              setTunerOpen(false);
              setLibraryOpen(true);
              window.scrollTo({ top: 0, behavior: 'auto' });
            }}>
            <Library size={18} />
            <span>คลังวิดีโอ</span>
            <b className="library-badge" data-nonempty={cloudLibrary.items.length > 0}>
              {libraryLoading && !cloudLibrary.items.length ? "…" : cloudLibrary.items.length}
            </b>
          </button>
          <label className="model-picker control-glass">
            <Layers3 size={18} />
            <span>{modelOptions.find(model => model.id === settings.openrouterModel)?.label}</span>
            <ChevronDown size={16} />
            <select aria-label="เลือกโมเดล OpenRouter" disabled={isProcessing}
              value={settings.openrouterModel} onChange={event => changeModel(event.target.value)}>
              {modelOptions.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
            </select>
          </label>
          <button type="button" className="glass-btn circle cloud-trigger" aria-label="โปรเจกต์บนคลาวด์"
            title={cloudProject ? `คลาวด์: ${cloudProject.title}` : 'โปรเจกต์บนคลาวด์'}
            disabled={isProcessing || savingLibrary || Boolean(openingLibraryId || deletingLibraryId)}
            onClick={() => { intentionalPauseAtRef.current = Date.now(); videoRef.current?.pause(); setCloudOpen(true); }}>
            <Cloud size={20} />
            {cloudProject && <i className="cloud-linked-dot" aria-hidden="true" />}
          </button>
          {!libraryOpen && (
            <div className="hidden min-[960px]:block">
              <button type="button" className="glass-btn circle"
                aria-label={panelLabel} title={panelLabel}
                aria-expanded={!inspectorCollapsed} aria-controls="subtitle-inspector"
                onClick={() => {
                  setFiltersOpen(false);
                  setInspectorCollapsed(value => !value);
                }}>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="2" y="4" width="20" height="16" rx="4" />
                  <path d="M15.5 4v16" />
                  <path d={inspectorCollapsed ? "M10.5 9l-3 3 3 3" : "M7.5 9l3 3-3 3"} />
                </svg>
              </button>
            </div>
          )}
          <button type="button" className="glass-btn circle" aria-label="Release RAM"
            title="Release RAM" disabled={isProcessing} onClick={releaseMemory}>
            <Cpu size={20} />
          </button>
          <button type="button" className="glass-btn circle" aria-label="ตั้งค่า"
            title={missingKeys ? 'ตั้งค่า API Key' : 'ตั้งค่า'} disabled={isProcessing}
            onClick={() => setSettingsOpen(true)}>
            <Settings size={21} />
            {missingKeys && <i className="status-dot" aria-hidden="true" />}
          </button>
        </div>
      </header>

      {isProcessing && (
        <div className="activity-anchor">
          <section className="activity primary-glass" aria-label="สถานะการประมวลผล">
            <div className="activity-symbol"><AudioLines size={23} /></div>
            <div className="activity-body">
              <div className="activity-title">
                <span role="status">{processing.message}</span>
                <strong>{Math.round(processing.percent)}%</strong>
              </div>
              <ProgressTrack percent={processing.percent} />
              <small>เปิดหน้าจอค้างไว้ระหว่างประมวลผล</small>
            </div>
            <button type="button" className="glass-btn cancel-job" onClick={cancelProcessing}>
              <X size={17} />ยกเลิก
            </button>
          </section>
        </div>
      )}

      {notice && (
        <div className="toast-anchor">
          <div className="toast primary-glass" data-tone={notice.type}
            role={notice.type === 'error' ? 'alert' : 'status'}>
            {notice.type === 'success' ? <CheckCircle2 size={20} /> : <AlertCircle size={20} />}
            <p>{notice.message}</p>
            <button type="button" className="circle" aria-label="ปิดข้อความ" onClick={() => setNotice(null)}>
              <X size={18} />
            </button>
          </div>
        </div>
      )}

      <div className="studio-view" hidden={libraryOpen}>
      {pendingDraft && !isProcessing && (
        <section className="draft-banner primary-glass enter" role="status" aria-label="กู้คืนงานค้างอัตโนมัติ">
          <div className="draft-banner-info">
            <span className="draft-banner-icon" aria-hidden="true">
              <History size={19} />
            </span>
            <div className="draft-banner-text">
              <strong>
                {pendingDraftIncompleteTx
                  ? draftBannerMode === 'startup'
                    ? `พบงานถอดเสียงค้าง "${pendingDraft.fileName}" (${pendingDraft.completedChunkCount ?? 0}/${pendingDraft.totalChunkCount ?? '?'} ส่วน · ถึง ${formatDisplayTime(pendingDraft.transcribedUpToSec ?? 0)})`
                    : `พบงานถอดเสียงค้าง (${pendingDraft.completedChunkCount ?? 0}/${pendingDraft.totalChunkCount ?? '?'} ส่วน · ถึง ${formatDisplayTime(pendingDraft.transcribedUpToSec ?? 0)} / ${formatDisplayTime(pendingDraft.clipEndSec ?? pendingDraft.range.end)})`
                  : draftBannerMode === 'startup'
                    ? `พบงานค้างล่าสุด "${pendingDraft.fileName}" (แปลแล้ว ${pendingDraft.translatedCount} / ${pendingDraft.activeCount} บรรทัด)`
                    : `พบงานค้าง (แปลแล้ว ${pendingDraft.translatedCount} / ${pendingDraft.activeCount} บรรทัด)`}
              </strong>
              <small>
                {pendingDraftIncompleteTx
                  ? `บันทึกซับแล้ว ${pendingDraft.activeCount} บรรทัด · ถอดต่อเฉพาะช่วงเวลาที่เหลือโดยไม่เสียโควต้าซ้ำ`
                  : 'บันทึกจุดค้างอัตโนมัติในอุปกรณ์'}
                {pendingDraft.glossaryPresetName
                  ? ` · พจนานุกรม: ${pendingDraft.glossaryPresetName}`
                  : ''}
              </small>
            </div>
          </div>
          <div className="draft-banner-actions">
            {pendingDraftIncompleteTx && draftBannerMode === 'matched' ? (
              <>
                <button
                  type="button"
                  className="glass-btn-primary draft-resume-btn"
                  onClick={() => void handleResumeDraft(true)}
                >
                  ถอดเสียงต่อจากส่วนที่ค้าง
                </button>
                <button
                  type="button"
                  className="glass-btn"
                  onClick={() => void handleResumeDraft(false)}
                >
                  ดูซับที่ถอดไว้
                </button>
              </>
            ) : (
              <button
                type="button"
                className="glass-btn-primary draft-resume-btn"
                onClick={() => void handleResumeDraft(false)}
              >
                {draftBannerMode === 'startup' &&
                !libraryItems.some(item => item.id === pendingDraft.libraryId)
                  ? 'เลือกไฟล์เดิมเพื่อทำต่อ'
                  : pendingDraftIncompleteTx
                    ? 'เปิดคลิปเพื่อถอดเสียงต่อ'
                    : 'ทำต่อจากเดิม'}
              </button>
            )}
            <button
              type="button"
              className="glass-btn draft-discard-btn"
              onClick={handleDiscardDraft}
            >
              เริ่มใหม่
            </button>
          </div>
        </section>
      )}
      <main className="workspace grid grid-cols-1 lg:grid-cols-12">
        <div className="stage lg:col-span-7" style={inspectorCollapsed ? { gridColumn: "1 / -1" } : undefined}>
          <section ref={cinemaPlayerRef}
            className={
              isFullscreen
                ? `cinema is-fullscreen${fsFit === 'cover' ? ' is-cover' : ''}`
                : 'cinema enter'
            }
            style={{
              '--sub-offset': `${activeSubOffset}px`,
              '--sub-scale': String(subTuner.scale),
              '--sub-bg-opacity': String(subTuner.bgOpacity / 100),
            } as CSSProperties}
            aria-label="วิดีโอต้นฉบับ"
            data-drag={dragging}
            data-loaded={!!videoURL}
            data-playing={playing}
            data-fullscreen={isFullscreen}
            data-tuner-open={tunerOpen}
            data-controls-hidden={isFullscreen && !fsControlsVisible}
            onPointerMove={event => {
              if (isFullscreen && event.pointerType !== 'touch') {
                revealFsControls();
              }
            }}
            onDragOver={event => {
              event.preventDefault();
              if (!isProcessing) setDragging(true);
            }}
            onDragLeave={event => {
              if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
                setDragging(false);
              }
            }}
            onDrop={event => {
              event.preventDefault();
              setDragging(false);
              const next = event.dataTransfer.files[0];
              if (next && !isProcessing) selectFile(next);
            }}>
            <input ref={fileRef} type="file" hidden disabled={isProcessing}
              accept="video/*,.mp4,.mov,.mkv"
              onChange={event => {
                const next = event.target.files?.[0];
                event.target.value = '';
                if (next) selectFile(next);
              }} />

            <div className="cinema-screen">
              {videoURL ? (
                <>
                  <video key={videoURL} ref={videoRef} src={videoURL} playsInline muted={muted} preload="auto"
                    onClick={handleVideoTap}
                    onVolumeChange={event => setMuted(event.currentTarget.muted || event.currentTarget.volume === 0)}
                    onLoadedMetadata={handleMetadata}
                    onCanPlay={handleCanPlay}
                    onTimeUpdate={() => syncPlayback(false)}
                    onSeeked={() => {
                      syncPlayback(true);
                      persistPlaybackPosition(true);
                    }}
                    onPlay={() => {
                      pendingResumeTimeRef.current = null;
                      setPlaying(true);
                    }}
                    onPause={event => {
                      const v = event.currentTarget;
                      const now = Date.now();
                      const sincePlayAttempt = now - lastPlayAttemptAtRef.current;
                      const sinceIntentionalPause = now - intentionalPauseAtRef.current;

                      setPlaying(false);
                      previewEndRef.current = null;
                      syncPlayback(true);
                      persistPlaybackPosition(true);

                      if (
                        lastPlayAttemptAtRef.current > 0 &&
                        sincePlayAttempt <= 2000 &&
                        sinceIntentionalPause > 500 &&
                        !v.ended
                      ) {
                        notify(
                          'error',
                          `Safari หยุดเล่นเอง (rs=${v.readyState} ns=${v.networkState} seek=${v.seeking ? 1 : 0} t=${v.currentTime.toFixed(1)} err=${v.error?.code ?? 0})`,
                        );
                      }
                    }}
                    onEnded={() => {
                      setPlaying(false);
                      previewEndRef.current = null;
                      pendingResumeTimeRef.current = null;
                      persistPlaybackPosition(true, { resetToStart: true });
                    }}
                    onError={event => {
                      const v = event.currentTarget;
                      const code = v.error?.code ?? 0;
                      const detail = v.error?.message ? `: ${v.error.message}` : '';
                      setPlaying(false);
                      setDuration(0);
                      notify(
                        'error',
                        `Safari ไม่สามารถเล่นไฟล์นี้ได้ (code=${code}${detail})`,
                      );
                    }} />
                  <button
                    type="button"
                    className="cinema-play-overlay"
                    aria-label="เล่นวิดีโอ"
                    aria-hidden={playing}
                    tabIndex={playing ? -1 : 0}
                    disabled={!ready}
                    style={{
                      opacity: playing ? 0 : ready ? 1 : 0.52,
                      pointerEvents: playing ? 'none' : 'auto',
                      transition: 'opacity 380ms var(--ease-fade)',
                    }}
                    onPointerDown={event => event.stopPropagation()}
                    onClick={event => {
                      event.stopPropagation();
                      playOnly();
                      if (isFullscreen) revealFsControls();
                    }}
                  >
                    <Play size={30} fill="currentColor" aria-hidden="true" />
                  </button>
                  {seekHud && (
                    <div
                      key={seekHud.key}
                      className={`seek-hud seek-hud-${seekHud.side}`}
                      aria-live="polite"
                    >
                      {seekHud.side === 'left' ? (
                        <Rewind size={22} aria-hidden="true" />
                      ) : (
                        <FastForward size={22} aria-hidden="true" />
                      )}
                      <span>
                        {seekHud.side === 'left' ? `-${seekHud.seconds}` : `+${seekHud.seconds}`} วิ
                      </span>
                    </div>
                  )}
                  {currentCue && displayMode !== 'off' && (
                    <div className="cinema-captions" key={currentCue.id}>
                      {(displayMode === 'both' || displayMode === 'zh') && currentCue.zh &&
                        <span lang={currentCue.sourceLanguage ?? 'zh'}>{currentCue.zh}</span>}
                      {(displayMode === 'both' || displayMode === 'th') && currentCue.th &&
                        <span lang="th">{currentCue.th}</span>}
                    </div>
                  )}
                </>
              ) : (
                <button type="button" className="drop-target" disabled={isProcessing}
                  onClick={() => fileRef.current?.click()} aria-label="นำเข้าวิดีโอ">
                  <FilmLight />
                  <span className="upload-emblem"><Upload size={29} strokeWidth={1.75} /></span>
                  <strong>{dragging ? 'ปล่อยไฟล์เพื่อเปิด' : cloudProject ? 'เชื่อมวิดีโอต้นฉบับ' : 'นำเข้าวิดีโอ'}</strong>
                  <span>{cloudProject?.media ? `เลือก ${cloudProject.media.name}` : 'แตะเพื่อเลือกไฟล์ หรือลากมาวางที่นี่'}</span>
                  <small>MP4 <i /> MOV <i /> MKV</small>
                </button>
              )}
            </div>

            {videoURL && speedMenuOpen && (
              <div
                className="player-popover speed-popover primary-glass"
                role="menu"
                aria-label="ความเร็วการเล่นวิดีโอ"
                onPointerDown={event => {
                  event.stopPropagation();
                  if (isFullscreen) revealFsControls();
                }}
              >
                <div className="popover-head">
                  <span>ความเร็ว</span>
                  <button
                    type="button"
                    className="popover-close"
                    aria-label="ปิดเมนูความเร็ว"
                    onClick={() => setSpeedMenuOpen(false)}
                  >
                    <X size={15} />
                  </button>
                </div>
                <div className="speed-options">
                  {PLAYBACK_SPEEDS.map(rate => (
                    <button
                      key={rate}
                      type="button"
                      role="menuitemradio"
                      aria-checked={playbackRate === rate}
                      className={`speed-option${playbackRate === rate ? ' is-selected' : ''}`}
                      onClick={() => selectPlaybackRate(rate)}
                    >
                      {rate}x
                    </button>
                  ))}
                </div>
              </div>
            )}

            {videoURL && tunerOpen && (
              <div
                className="player-popover tuner-popover primary-glass"
                role="dialog"
                aria-label="ปรับซับเรียลไทม์"
                onPointerDown={event => {
                  event.stopPropagation();
                  if (isFullscreen) revealFsControls();
                }}
              >
                <div className="popover-head">
                  <div className="tuner-head-title">
                    <SlidersHorizontal size={15} aria-hidden="true" />
                    <span>ปรับซับเรียลไทม์</span>
                    <em className="tuner-mode-tag">{isFullscreen ? 'เต็มจอ' : 'จอปกติ'}</em>
                  </div>
                  <div className="tuner-head-actions">
                    <button
                      type="button"
                      className="tuner-reset-btn"
                      onClick={() =>
                        setSubTuner(previous => ({
                          ...DEFAULT_SUB_TUNER,
                          offsetNormal: isFullscreen
                            ? previous.offsetNormal
                            : DEFAULT_SUB_TUNER.offsetNormal,
                          offsetFullscreen: isFullscreen
                            ? DEFAULT_SUB_TUNER.offsetFullscreen
                            : previous.offsetFullscreen,
                        }))
                      }
                    >
                      <RotateCcw size={13} aria-hidden="true" />
                      รีเซ็ต
                    </button>
                    <button
                      type="button"
                      className="popover-close"
                      aria-label="ปิดตัวปรับซับ"
                      onClick={() => setTunerOpen(false)}
                    >
                      <X size={15} />
                    </button>
                  </div>
                </div>

                <label className="tuner-row">
                  <div className="tuner-row-label">
                    <span>ความสูงกล่องซับ</span>
                    <b>{activeSubOffset >= 0 ? `+${activeSubOffset}` : activeSubOffset} px</b>
                  </div>
                  <input
                    type="range"
                    className="tuner-slider"
                    min={isFullscreen ? -40 : -10}
                    max={isFullscreen ? 180 : 140}
                    step={2}
                    value={activeSubOffset}
                    onChange={event => {
                      const val = Number(event.target.value);
                      setSubTuner(previous =>
                        isFullscreen
                          ? { ...previous, offsetFullscreen: val }
                          : { ...previous, offsetNormal: val },
                      );
                    }}
                  />
                </label>

                <label className="tuner-row">
                  <div className="tuner-row-label">
                    <span>ขนาดตัวอักษรซับ</span>
                    <b>{Math.round(subTuner.scale * 100)}%</b>
                  </div>
                  <input
                    type="range"
                    className="tuner-slider"
                    min={0.7}
                    max={1.6}
                    step={0.05}
                    value={subTuner.scale}
                    onChange={event =>
                      setSubTuner(previous => ({
                        ...previous,
                        scale: Number(event.target.value),
                      }))
                    }
                  />
                </label>

                <label className="tuner-row">
                  <div className="tuner-row-label">
                    <span>ความทึบพื้นหลังซับ</span>
                    <b>{subTuner.bgOpacity}%</b>
                  </div>
                  <input
                    type="range"
                    className="tuner-slider"
                    min={0}
                    max={100}
                    step={2}
                    value={subTuner.bgOpacity}
                    onChange={event =>
                      setSubTuner(previous => ({
                        ...previous,
                        bgOpacity: Number(event.target.value),
                      }))
                    }
                  />
                </label>
              </div>
            )}

            {videoURL && (
              <div
                className="player-controls"
                role="group"
                aria-label="ควบคุมการเล่นวิดีโอ"
                onClick={event => event.stopPropagation()}
                onPointerDown={event => {
                  event.stopPropagation();
                  if (isFullscreen) revealFsControls();
                }}
              >
                <button
                  type="button"
                  className="player-btn player-btn-play"
                  aria-label={playing ? 'หยุดชั่วคราว' : 'เล่นวิดีโอ'}
                  disabled={!ready}
                  onClick={event => {
                    event.stopPropagation();
                    togglePlayback(true);
                    if (isFullscreen) revealFsControls();
                  }}
                >
                  {playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}
                </button>
                <input
                  ref={scrubberRef}
                  type="range"
                  className="player-scrubber"
                  aria-label="ตำแหน่งเวลาวิดีโอ"
                  min={0}
                  max={duration || 0}
                  step={0.05}
                  defaultValue={0}
                  disabled={!ready}
                  onPointerDown={() => {
                    setScrubbing(true);
                    if (isFullscreen) revealFsControls();
                  }}
                  onTouchStart={() => {
                    setScrubbing(true);
                    if (isFullscreen) revealFsControls();
                  }}
                  onChange={event => {
                    seekTo(Number(event.target.value));
                    if (isFullscreen) revealFsControls();
                  }}
                  onPointerUp={() => {
                    setScrubbing(false);
                    persistPlaybackPosition(true);
                  }}
                  onPointerCancel={() => setScrubbing(false)}
                  onTouchEnd={() => {
                    setScrubbing(false);
                    persistPlaybackPosition(true);
                  }}
                  onTouchCancel={() => setScrubbing(false)}
                  onBlur={() => setScrubbing(false)}
                />
                <span className="player-time">
                  <span ref={playerClockRef}>{formatPlayerClock(currentTime)}</span> / {formatPlayerClock(duration)}
                </span>
                <button
                  type="button"
                  className={`player-btn player-speed-btn${playbackRate !== 1 || speedMenuOpen ? ' is-active' : ''}`}
                  aria-label={`ความเร็ววิดีโอ ${playbackRate}x`}
                  aria-expanded={speedMenuOpen}
                  title="ความเร็วการเล่น"
                  disabled={!ready}
                  onClick={() => {
                    setTunerOpen(false);
                    setSpeedMenuOpen(previous => !previous);
                    if (isFullscreen) revealFsControls();
                  }}
                >
                  {playbackRate}x
                </button>
                <button
                  type="button"
                  className={`player-btn player-tuner-btn${tunerOpen ? ' is-active' : ''}`}
                  aria-label="ปรับซับเรียลไทม์"
                  aria-expanded={tunerOpen}
                  title="ปรับซับ"
                  disabled={!ready}
                  onClick={() => {
                    setSpeedMenuOpen(false);
                    setTunerOpen(previous => !previous);
                    if (isFullscreen) revealFsControls();
                  }}
                >
                  <SlidersHorizontal size={17} />
                </button>
                <button
                  type="button"
                  className="player-btn"
                  aria-label={muted ? 'เปิดเสียง' : 'ปิดเสียง'}
                  title={muted ? 'เปิดเสียง' : 'ปิดเสียง'}
                  disabled={!ready}
                  onClick={() => {
                    toggleMute();
                    if (isFullscreen) revealFsControls();
                  }}
                >
                  {muted ? <VolumeX size={18} /> : <Volume2 size={18} />}
                </button>
                {isFullscreen && (
                  <button
                    type="button"
                    className={`player-btn player-btn-fit${fsFit === 'cover' ? ' is-active' : ''}`}
                    aria-label={fsFit === 'cover' ? 'สลับเป็นพอดีจอ' : 'สลับเป็นขยายเต็มขอบ'}
                    title={fsFit === 'cover' ? 'พอดีจอ (Contain)' : 'ขยายเต็มขอบ (Cover)'}
                    aria-pressed={fsFit === 'cover'}
                    onClick={() => {
                      setFsFit(previous => (previous === 'contain' ? 'cover' : 'contain'));
                      revealFsControls();
                    }}
                  >
                    {fsFit === 'cover' ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
                  </button>
                )}
                <button
                  type="button"
                  className="player-btn"
                  aria-label={isFullscreen ? 'ออกจากเต็มจอ' : 'เต็มจอ'}
                  title={isFullscreen ? 'ออกจากเต็มจอ' : 'เต็มจอ'}
                  disabled={!ready}
                  onClick={() => void toggleFullscreen()}
                >
                  {isFullscreen ? <Minimize size={18} /> : <Maximize size={18} />}
                </button>
              </div>
            )}
          </section>

          <section className="cinema-bar glass-panel enter" data-saving={savingLibrary} aria-label="ข้อมูลไฟล์และภาษาคำบรรยาย">
            {file && (
              <div className="cinema-bar-meta">
                <div className="clip-info">
                  <FileVideo size={17} />
                  <div>
                    <strong title={file.name}>{file.name}</strong>
                    <small>{formatFileSize(file.size)} · {formatDisplayTime(duration)}</small>
                  </div>
                </div>
                <div className="cinema-bar-actions">
                  <button type="button" className="glass-btn save-library-btn"
                    data-saved={Boolean(activeLibraryId)}
                    disabled={isProcessing || savingLibrary}
                    onClick={() => void handleSaveToLibrary()}>
                    {savingLibrary ? (
                      <>
                        <Loader2 size={16} className="spin" />
                        {saveLibraryPercent !== null
                          ? `กำลังบันทึก ${saveLibraryPercent}%...`
                          : 'กำลังบันทึก...'}
                      </>
                    ) : activeLibraryId ? (
                      <>
                        <BookmarkCheck size={17} />
                        อัปเดตในคลัง
                      </>
                    ) : (
                      <>
                        <BookmarkPlus size={17} />
                        บันทึกลงคลัง
                      </>
                    )}
                  </button>
                  <button type="button" className="glass-btn file-switch" disabled={isProcessing}
                    onClick={() => fileRef.current?.click()}>
                    <FolderOpen size={17} />เปลี่ยนไฟล์
                  </button>
                </div>
              </div>
            )}
            <div className="cinema-bar-lang">
              <span className="cinema-bar-label">
                <Captions size={16} aria-hidden="true" />
                <span>คำบรรยาย</span>
              </span>
              <SegmentedControl<SubtitleDisplayMode> label="ภาษาคำบรรยายบนวิดีโอ" options={isEnglish ? DISPLAY_MODES.map(m => m.value === 'zh' || m.value === 'both' ? { ...m, label: labelSource(m.value) } : m) : DISPLAY_MODES}
                value={displayMode} onChange={setDisplayMode} />
            </div>
          </section>

          <section className="dock glass-panel enter" data-processing={isProcessing} aria-label="ตัดวิดีโอและถอดเสียง">
            <div className="dock-header">
              <h2><Scissors size={19} />ตัดคลิป</h2>
              <div className="playback-clock">
                <span ref={dockClockRef}>{formatDisplayTime(currentTime)}</span> / {formatDisplayTime(duration)}
              </div>
              <button type="button" className="glass-btn preview-btn" disabled={!canProcess}
                onClick={() => void playSelection(range.start, range.end)}>
                <Play size={14} fill="currentColor" />พรีวิวช่วง
              </button>
              <button type="button" className="glass-btn circle" title="รีเซ็ตช่วงเวลา" aria-label="รีเซ็ตช่วงเวลา"
                disabled={!ready || isProcessing} onClick={resetRange}><RotateCcw size={17} /></button>
            </div>

            <TrimTimeline duration={duration} range={range} disabled={!ready || isProcessing}
              onRange={updateRange} onSeek={seekTo} playheadRef={playheadRef} videoRef={videoRef} />

            <div className="trim-fields">
              {(['start', 'end'] as const).map(key => (
                <div className="trim-field" key={key}>
                  <label>
                    {key === 'start' ? 'เริ่ม' : 'สิ้นสุด'}
                    <input key={`${key}-${range[key]}`}
                      type="text" aria-label={key === 'start' ? 'เวลาเริ่ม' : 'เวลาสิ้นสุด'}
                      defaultValue={editableTime(range[key])} disabled={!ready || isProcessing}
                      autoComplete="off" spellCheck={false}
                      onBlur={event => commitTime(key, event.currentTarget)}
                      onKeyDown={event => {
                        if (event.key === 'Enter') event.currentTarget.blur();
                        if (event.key === 'Escape') {
                          event.currentTarget.value = editableTime(range[key]);
                          event.currentTarget.blur();
                        }
                      }} />
                  </label>
                  <button type="button" className="snap-btn" title="ใช้เวลาปัจจุบัน"
                    aria-label={key === 'start' ? 'ใช้เวลาปัจจุบันเป็นจุดเริ่มต้น' : 'ใช้เวลาปัจจุบันเป็นจุดสิ้นสุด'}
                    disabled={!ready || isProcessing}
                    onClick={() => updateRange(key, videoRef.current?.currentTime ?? currentTime)}>
                    <Crosshair size={17} /><span>ใช้เวลาปัจจุบัน</span>
                  </button>
                  <button type="button" className="snap-btn" title="ไปที่จุดนี้"
                    aria-label={key === 'start' ? 'ไปที่จุดนี้ (เริ่ม)' : 'ไปที่จุดนี้ (สิ้นสุด)'}
                    disabled={!ready} onClick={() => seekTo(range[key])}>
                    {key === 'start' ? <SkipBack size={16} /> : <SkipForward size={16} />}
                    <span>ไปที่จุดนี้</span>
                  </button>
                </div>
              ))}
            </div>
            <div className="range-caption">
              <Clock3 size={14} /> ระยะเวลาที่เลือก <b>{formatDisplayTime(selectedDuration)}</b>
            </div>

            <div className="dock-actions">
              <div className="flex items-center gap-3">
                <span className="shrink-0 text-sm">ภาษาเสียง</span>
                <div className="min-w-0 flex-1">
                  <SegmentedControl<'zh' | 'en'> label="ภาษาเสียงต้นฉบับ"
                    options={[{ value: 'zh', label: 'จีน' }, { value: 'en', label: 'อังกฤษ' }]}
                    value={audioLanguage} onChange={lang => { if (!isProcessing) setAudioLanguage(lang); }} />
                </div>
              </div>
              {hasIncompleteTx && transcriptionProgress && (
                <button
                  type="button"
                  className="glass-btn-primary automatic"
                  disabled={!file || isProcessing}
                  onClick={() => resumeTranscription()}
                >
                  <RotateCcw size={18} />
                  ถอดเสียงต่อจากส่วนที่ค้าง ({transcriptionProgress.completedChunkCount}/{transcriptionProgress.totalChunkCount} · ต่อจาก {formatDisplayTime(transcriptionProgress.transcribedUpToSec)})
                </button>
              )}
              <button type="button" className="glass-btn-primary automatic" disabled={!canProcess}
                onClick={() => transcribe(true)}>
                <AudioLines size={22} />ถอดเสียง{audioLanguage === 'en' ? 'อังกฤษ' : 'จีน'}และแปลไทยอัตโนมัติ
              </button>
              <div className="dock-secondary-actions">
                <button type="button" className="glass-btn" disabled={!canProcess} onClick={() => transcribe(false)}>
                  <Mic size={17} aria-hidden="true" /><span>ถอดเสียงอย่างเดียว</span>
                </button>
                <label className="glass-btn dock-srt-import">
                  <input type="file" accept=".srt,.txt,text/plain" style={{ display: "none" }} onChange={async (e) => { const file = e.target.files?.[0]; if (!file) return; const raw = (await file.text()).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"); const isTh = /[ก-๙]/.test(raw); const toSec = (ts: string): number => { const m = ts.trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/); return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000 : 0; }; const parsed: SubtitleCue[] = []; let idx = 0; for (const blk of raw.split(/\n{2,}/)) { const lines = blk.split("\n").map((l) => l.trim()).filter(Boolean); const ti = lines.findIndex((l) => l.includes("-->")); if (ti < 0) continue; const ps = (lines[ti] ?? "").split("-->"); if (ps.length < 2) continue; const txt = lines.slice(ti + 1).join("\n").trim(); if (!txt) continue; idx += 1; parsed.push({ id: idx, start: toSec(ps[0] ?? ""), end: toSec(ps[1] ?? ""), zh: isTh ? "" : txt, th: isTh ? txt : "" }); } if (parsed.length > 0) setCues(parsed); e.target.value = ""; }} />
                  <FileText size={17} aria-hidden="true" /><span>นำเข้า .srt</span>
                </label>
                <button type="button" className="glass-btn" disabled={!canProcess}
                  title="การตัดแบบไม่เข้ารหัสใหม่อาจเริ่มใกล้คีย์เฟรมของวิดีโอต้นฉบับ" onClick={trimVideo}>
                  <Scissors size={17} aria-hidden="true" /><span>ตัดคลิป Lossless</span>
                </button>
              </div>
              {trimmedVideo && (
                <>
                  <button type="button" className="glass-btn download-clip"
                    onClick={() => downloadFile(trimmedVideo, `${baseName}_trimmed.mp4`, 'video/mp4')}>
                    <Download size={18} />ดาวน์โหลด MP4 <small>{formatFileSize(trimmedVideo.size)}</small>
                  </button>
                  <p className="trim-note">คลิป Lossless อาจเริ่มที่คีย์เฟรมก่อนจุดที่เลือก ทำให้เวลาในไฟล์ SRT คลาดเคลื่อนได้</p>
                </>
              )}
            </div>
          </section>
        </div>

        <aside id="subtitle-inspector" className={`inspector-frame lg:col-span-5${inspectorCollapsed ? " min-[960px]:!hidden" : ""}`} aria-label="จัดการคำบรรยาย">
          <div className="inspector glass-panel enter" data-processing={isProcessing}>
            <SegmentedControl<Tab> label="เครื่องมือคำบรรยาย" options={tabs} value={tab}
              onChange={next => {
                setFiltersOpen(false);
                setTab(next);
              }} />

            <div className="panes">
              <section className="pane" aria-label="คำบรรยาย" aria-hidden={tab !== 'cues'}
                ref={element => { if (element) element.inert = tab !== 'cues'; }}>
                <dl className="stats">
                  <div><dt>ใช้งาน</dt><dd>{activeCues.length}</dd></div>
                  <div><dt>แปลแล้ว</dt><dd>{translatedCount}</dd></div>
                  <div><dt>ถูกกรอง</dt><dd>{filteredCount}</dd></div>
                </dl>

                <div className="search-line">
                  <label className="search-box">
                    <Search size={19} />
                    <input type="search" placeholder="ค้นหาคำบรรยาย" aria-label="ค้นหาต้นฉบับ ไทย หรือเลขบรรทัด"
                      value={search} onChange={event => {
                        setSearch(event.target.value);
                        setPage(0);
                        setFollowPlayback(false);
                      }} />
                  </label>
                  <div ref={filterRef}>
                    <button className="glass-btn circle" type="button" aria-label="ตัวกรองคำบรรยาย"
                      aria-expanded={filtersOpen} aria-controls="cue-filters"
                      onClick={() => setFiltersOpen(previous => !previous)}>
                      <SlidersHorizontal size={18} />
                      {(showFiltered || onlyUntranslated) && <i className="status-dot" />}
                    </button>
                    {filtersOpen && (
                      <div id="cue-filters" className="filter-menu primary-glass">
                        <label className="glass-toggle">กรองข้อความหลอน
                          <input type="checkbox" role="switch" checked={settings.enableHallucinationFilter}
                            disabled={isProcessing} onChange={toggleFilter} />
                        </label>
                        <label className="glass-toggle">แสดงบรรทัดที่ถูกกรอง
                          <input type="checkbox" role="switch" checked={showFiltered}
                            onChange={event => { setShowFiltered(event.target.checked); setPage(0); }} />
                        </label>
                        <label className="glass-toggle">เฉพาะบรรทัดที่ยังไม่แปล
                          <input type="checkbox" role="switch" checked={onlyUntranslated}
                            onChange={event => { setOnlyUntranslated(event.target.checked); setPage(0); }} />
                        </label>
                        <label className="glass-toggle">เลื่อนตามวิดีโอ
                          <input type="checkbox" role="switch" checked={followPlayback}
                            onChange={event => setFollowPlayback(event.target.checked)} />
                        </label>
                      </div>
                    )}
                  </div>
                </div>

                <div ref={listRef} className="scroll-area cue-list"
                  onTouchMove={() => { if (followPlayback) setFollowPlayback(false); }}>
                  {pageCues.length ? cueRows : (
                    <EmptyState kind="cues" title={cues.length ? 'ไม่พบบรรทัดที่ตรงกัน' : 'ยังไม่มีคำบรรยาย'}>
                      {cues.length ? 'ลองล้างคำค้นหาหรือเปลี่ยนตัวกรอง' : 'เลือกวิดีโอแล้วเริ่มถอดเสียงเพื่อดูคำบรรยายที่นี่'}
                    </EmptyState>
                  )}
                </div>

                {visibleCues.length > 0 && (
                  <nav className="pagination" aria-label="หน้าคำบรรยาย">
                    <span>{currentPage * PAGE_SIZE + 1}–{Math.min((currentPage + 1) * PAGE_SIZE, visibleCues.length)}
                      {' / '}{visibleCues.length} บรรทัด</span>
                    <button type="button" className="glass-btn circle" aria-label="หน้าก่อนหน้า"
                      disabled={currentPage === 0} onClick={() => changePage(currentPage - 1)}>
                      <ChevronLeft size={18} />
                    </button>
                    <b>{currentPage + 1}/{pageCount}</b>
                    <button type="button" className="glass-btn circle" aria-label="หน้าถัดไป"
                      disabled={currentPage >= pageCount - 1} onClick={() => changePage(currentPage + 1)}>
                      <ChevronRight size={18} />
                    </button>
                  </nav>
                )}
              </section>

              <section className="pane" aria-label="ชุดแปล" aria-hidden={tab !== 'batches'}
                ref={element => { if (element) element.inert = tab !== 'batches'; }}>
                <div className="batch-overview">
                  <div className="batch-line">
                    <h2>ความคืบหน้า</h2>
                    <b>{completedBatches}/{states.length} ชุด</b>
                  </div>
                  <ProgressTrack percent={states.length ? (completedBatches / states.length) * 100 : 0} />
                  <div className="chips">
                    <span>{settings.batchSize} บรรทัด/ชุด</span>
                    <span>บริบท 3 บรรทัด</span>
                    <span>{settings.tonePreset}</span>
                    {glossary.enabled && glossaryValidCount > 0 && (
                      <span className="chip-accent">
                        พจนานุกรม: {activeGlossaryPreset.name} ({glossaryValidCount})
                      </span>
                    )}
                  </div>
                  <div className="batch-action-stack">
                    {translatedCount > 0 && untranslatedCount > 0 ? (
                      <button
                        type="button"
                        className="glass-btn-primary"
                        disabled={!activeCues.length || isProcessing}
                        onClick={resumeMissingTranslations}
                      >
                        <Languages size={20} />
                        แปลต่อเฉพาะบรรทัดที่ค้าง ({untranslatedCount})
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="glass-btn-primary"
                        disabled={!activeCues.length || isProcessing}
                        onClick={translateAll}
                      >
                        <Languages size={20} />
                        แปลทุกชุด
                      </button>
                    )}
                    <div className="batch-secondary-actions">
                      {translatedCount > 0 && untranslatedCount > 0 ? (
                        <button
                          type="button"
                          className="glass-btn"
                          disabled={!activeCues.length || isProcessing}
                          onClick={translateAll}
                        >
                          <RotateCcw size={16} />
                          แปลทุกชุดใหม่
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="glass-btn"
                          disabled={!activeCues.length || isProcessing || untranslatedCount === 0}
                          onClick={resumeMissingTranslations}
                        >
                          <History size={16} />
                          แปลต่อเฉพาะที่ค้าง
                        </button>
                      )}
                      <button
                        type="button"
                        className={`glass-btn glossary-trigger-btn${glossary.enabled && glossaryValidCount > 0 ? ' is-active' : ''}`}
                        disabled={isProcessing}
                        onClick={() => setGlossaryOpen(true)}
                      >
                        <BookOpen size={16} />
                        <span>พจนานุกรมชื่อ</span>
                        {glossaryValidCount > 0 && (
                          <b className="glossary-count-pill">{glossaryValidCount}</b>
                        )}
                      </button>
                    </div>
                  </div>
                </div>
                <div className="scroll-area batch-list">
                  {states.length ? batchRows : (
                    <EmptyState kind="batches" title="ยังไม่มีชุดแปล">
                      เมื่อถอดเสียงแล้ว บรรทัดที่ผ่านตัวกรองจะถูกแบ่งเป็นชุดที่นี่
                    </EmptyState>
                  )}
                </div>
              </section>

              <section className="pane" aria-label="ส่งออก" aria-hidden={tab !== 'export'}
                ref={element => { if (element) element.inert = tab !== 'export'; }}>
                <div className="scroll-area export-options">
                  <h2>ภาษาของไฟล์ SRT</h2>
                  <SegmentedControl<ExportMode> label="ภาษาสำหรับส่งออก" options={isEnglish ? EXPORT_MODES.map(m => m.value === 'zh' || m.value === 'both' ? { ...m, label: labelSource(m.value) } : m) : EXPORT_MODES}
                    value={exportMode} onChange={setExportMode} />
                  <label className="glass-toggle">
                    เริ่มเวลาตามคลิปที่ตัด (00:00)
                    <input type="checkbox" role="switch" checked={relativeTime}
                      onChange={event => setRelativeTime(event.target.checked)} />
                  </label>
                  <p className="subtext">
                    {relativeTime
                      ? `หักเวลาเริ่มต้น ${editableTime(transcriptRange?.start ?? 0)} ออกจากคำบรรยาย`
                      : 'ใช้เวลาเดิมของวิดีโอต้นฉบับ'}
                  </p>
                  {transcriptRange && (
                    <p className="subtext">ช่วงที่ถอดเสียง {editableTime(transcriptRange.start)} – {editableTime(transcriptRange.end)}</p>
                  )}
                  {relativeTime && transcriptRange &&
                    (Math.abs(range.start - transcriptRange.start) > 0.001 ||
                      Math.abs(range.end - transcriptRange.end) > 0.001) && (
                      <p className="warning">
                        ช่วงเวลาปัจจุบันต่างจากช่วงที่ถอดเสียง ไฟล์ SRT จะอ้างอิงช่วงที่ถอดเสียง
                      </p>
                    )}
                  {exportMode === 'th' && activeCues.length > translatedCount && (
                    <p className="warning">
                      ยังไม่มีคำแปล {activeCues.length - translatedCount} บรรทัด ไฟล์ภาษาไทยจะข้ามบรรทัดที่ว่าง
                    </p>
                  )}
                  {srtContent ? (
                    <details className="srt-drawer" open>
                      <summary><FileText size={18} />พรีวิวไฟล์ SRT<ChevronDown size={17} /></summary>
                      <pre>{srtContent}</pre>
                    </details>
                  ) : (
                    <EmptyState kind="export" title="ยังไม่มีข้อความสำหรับส่งออก">
                      คำบรรยายในภาษาที่เลือกจะแสดงที่นี่
                    </EmptyState>
                  )}
                </div>
                <div className="export-footer">
                  <p className="subtext">UTF-8 · เรียงเลขใหม่และข้ามบรรทัดที่ถูกกรอง</p>
                  <div>
                    <button type="button" className="glass-btn" disabled={!srtContent} onClick={() => void copySrt()}>
                      <Copy size={17} />คัดลอก SRT
                    </button>
                    <button type="button" className="glass-btn-primary" disabled={!srtContent}
                      onClick={() => downloadSrt(exportMode)}>
                      <Download size={18} />ดาวน์โหลด .srt
                    </button>
                  </div>
                </div>
              </section>
            </div>
          </div>
        </aside>
      </main>

      <footer className="privacy">
        <ShieldCheck size={15} />
        <span>ตัดวิดีโอบนอุปกรณ์ · ส่งเสียงไปยัง Groq และข้อความไปยัง OpenRouter</span>
        <span>ดาวน์โหลดไฟล์ก่อนปิดหรือรีโหลดหน้า</span>
      </footer>
      </div>

      {libraryOpen && (
        <LibraryModal
          isOpen={libraryOpen}
          onClose={handleCloseLibrary}
          items={cloudLibrary.items}
          cloudStatus={cloudLibrary.configured ? {
            signedIn: !!cloudLibrary.owner, enabled: cloudLibrary.enabled, busy: cloudLibrary.busy,
            error: cloudLibrary.error, conflictCount: cloudLibrary.conflicts.size,
          } : undefined}
          onCloudConnect={() => setCloudOpen(true)}
          onCloudEnable={cloudLibrary.enable}
          onCloudRefresh={cloudLibrary.refresh}
          onResolveConflict={cloudLibrary.resolveConflict}
          onAttachItem={(item, selectedFile) => handleOpenLibraryItem(item, undefined, selectedFile)}
          summary={librarySummary}
          storageInspection={libraryInspection}
          inspectingStorage={inspectingLibraryStorage}
          activeLibraryId={activeLibraryId}
          loading={libraryLoading}
          loadError={libraryError}
          onRetryRead={() => void refreshLibrary(true, false, true)}
          recovering={recoveringLibrary}
          purging={purgingLibrary}
          openingId={openingLibraryId}
          deletingId={deletingLibraryId}
          disabled={isProcessing || savingLibrary}
          onOpenItem={handleOpenLibraryItem}
          onRenameItem={handleRenameLibraryItem}
          onDeleteItem={handleDeleteLibraryItem}
          onInspectStorage={handleInspectLibraryStorage}
          onRecoverOrphans={handleRecoverLibraryOrphans}
          onPurgeOrphans={handlePurgeLibraryOrphans}
        />
      )}

      <Suspense
        fallback={
          glossaryOpen || settingsOpen || cloudOpen ? (
            <div className="toast-anchor" role="status" aria-live="polite">
              <div className="toast primary-glass">
                <Loader2 size={18} className="spin" aria-hidden="true" />
                <p>กำลังโหลดหน้าต่าง...</p>
              </div>
            </div>
          ) : null
        }
      >
        {cloudOpen && (
          <CloudProjectsModal
            active={cloudProject}
            snapshot={file || cues.length > 0 || cloudProject ? {
              version: 1,
              media: file ? { name: file.name, size: file.size } : cloudProject?.media ?? null,
              duration: Math.max(0, duration), range, transcriptRange, cues,
              displayMode, exportMode, relativeTime,
            } : null}
            onSaved={setCloudProject}
            onRestore={restoreCloudProject}
            onClose={() => setCloudOpen(false)}
          />
        )}
        {glossaryOpen && (
          <GlossaryModal
            isOpen={glossaryOpen}
            store={glossary}
            onClose={() => setGlossaryOpen(false)}
            onSave={commitGlossary}
          />
        )}

        {settingsOpen && (
          <SettingsModal
            isOpen={settingsOpen}
            settings={settings}
            onClose={() => setSettingsOpen(false)}
            onSave={commitSettings}
          />
        )}
      </Suspense>
    </div>
  );
}
