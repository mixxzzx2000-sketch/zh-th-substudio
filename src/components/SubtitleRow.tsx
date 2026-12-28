import { memo, type ChangeEvent } from 'react';
import { ArrowRight, CheckCircle2, Play } from 'lucide-react';
import { sourceScript, type SubtitleCue } from '../types';
import { formatDisplayTime } from '../utils/srt';

export interface SubtitleRowProps {
  cue: SubtitleCue;
  isCurrent: boolean;
  ready: boolean;
  isProcessing: boolean;
  filterReasonLabel?: string;
  onSeek: (seconds: number) => void;
  onPlaySelection: (start: number, end: number) => void;
  onEditCue: (id: number, field: 'zh' | 'th', value: string) => void;
  onFocusZh: () => void;
  onFocusTh: () => void;
  onBlurZh: () => void;
}

function SubtitleRowComponent({
  cue,
  isCurrent,
  ready,
  isProcessing,
  filterReasonLabel,
  onSeek,
  onPlaySelection,
  onEditCue,
  onFocusZh,
  onFocusTh,
  onBlurZh,
}: SubtitleRowProps) {
  const script = sourceScript(cue.zh);
  const sourceLabel = script === 'mixed' ? 'ZH/EN' : script === 'und' ? 'SRC' : script.toUpperCase();
  function handleZhChange(event: ChangeEvent<HTMLTextAreaElement>) {
    onEditCue(cue.id, 'zh', event.target.value);
  }

  function handleThChange(event: ChangeEvent<HTMLTextAreaElement>) {
    onEditCue(cue.id, 'th', event.target.value);
  }

  return (
    <article
      data-cue-id={cue.id}
      className="cue-row"
      data-current={isCurrent}
      data-filtered={Boolean(cue.filteredOut)}
    >
      <div className="cue-heading">
        <button
          className="cue-time"
          type="button"
          disabled={!ready}
          onClick={() => onSeek(cue.start)}
        >
          <span>#{cue.id}</span>
          {formatDisplayTime(cue.start)} <ArrowRight size={13} aria-hidden="true" /> {formatDisplayTime(cue.end)}
        </button>
        <button
          type="button"
          className="listen"
          aria-label={`เล่นบรรทัดที่ ${cue.id}`}
          disabled={!ready}
          onClick={() => onPlaySelection(cue.start, cue.end)}
        >
          <Play size={14} fill="currentColor" aria-hidden="true" />
        </button>
      </div>
      {cue.filteredOut && (
        <p className="warning">
          {filterReasonLabel ?? cue.filterReason ?? 'ถูกกรองออก'}
        </p>
      )}
      <label className="cue-editor">
        <span className="cue-lang-pill">{sourceLabel}</span>
        <textarea
          lang={script === 'mixed' ? 'mul' : script}
          rows={2}
          spellCheck={false}
          aria-label={`ต้นฉบับ ${sourceLabel} บรรทัดที่ ${cue.id}`}
          value={cue.zh}
          disabled={isProcessing}
          onFocus={onFocusZh}
          onChange={handleZhChange}
          onBlur={onBlurZh}
        />
      </label>
      <label className="cue-editor thai">
        <span className="cue-lang-pill">TH</span>
        <textarea
          lang="th"
          rows={2}
          placeholder="คำแปลภาษาไทย"
          aria-label={`ภาษาไทย บรรทัดที่ ${cue.id}`}
          value={cue.th}
          disabled={isProcessing}
          onFocus={onFocusTh}
          onChange={handleThChange}
        />
      </label>
      <div className="confidence">
        {typeof cue.noSpeechProb === 'number' && (
          <span>No speech {(cue.noSpeechProb * 100).toFixed(1)}%</span>
        )}
        {typeof cue.avgLogprob === 'number' && (
          <span>Avg logprob {cue.avgLogprob.toFixed(3)}</span>
        )}
        {cue.th.trim() && (
          <span className="success">
            <CheckCircle2 size={13} aria-hidden="true" /> แปลแล้ว
          </span>
        )}
      </div>
    </article>
  );
}

const SubtitleRow = memo(SubtitleRowComponent);

export default SubtitleRow;
