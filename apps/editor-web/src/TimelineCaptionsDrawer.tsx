import { useMemo, useRef, useState } from 'react';
import type { CaptionDocumentV1, CaptionSegmentV1 } from '@joy-media/project-schema';
import {
  formatSrt,
  formatWebVtt,
  parseSrt,
  parseWebVtt,
  searchCaptionSegments,
  segmentDisplayText,
} from '@joy-media/captions-core';
import {
  AutoCaptionIcon,
  CloseIcon,
  DownloadIcon,
  PlusIcon,
  SlidersIcon,
  TrashIcon,
  UploadIcon,
} from './icons.js';
import './TimelineCaptionsDrawer.css';

export const CC_DRAWER_MIN_HEIGHT_PX = 160;
export const CC_DRAWER_DEFAULT_HEIGHT_PX = 220;
export const CC_DRAWER_MAX_HEIGHT_PX = 420;

export interface TimelineCaptionsDrawerProps {
  /** Closed by default (zero height) until explicitly toggled. */
  readonly open: boolean;
  readonly onClose: () => void;
  readonly document?: CaptionDocumentV1 | undefined;
  readonly selectedSegmentId?: string | undefined;
  readonly playheadUs: number;
  readonly language: string;
  readonly onLanguageChange: (language: string) => void;
  readonly asrModel: string;
  readonly onAsrModelChange: (model: string) => void;
  readonly asrBusy?: boolean | undefined;
  readonly onTranscribeLocal?:
    ((options: { readonly language: string; readonly model: string }) => void) | undefined;
  readonly onSelectSegment: (segmentId: string, seekTimeUs: number) => void;
  readonly onAddCue: (atUs: number) => void;
  readonly onUpdateCue: (
    segmentId: string,
    patch: { readonly startUs?: number; readonly endUs?: number; readonly text?: string },
  ) => void;
  readonly onDeleteCue: (segmentId: string) => void;
  readonly onImportSubtitles?:
    | ((
        cues: readonly {
          readonly startUs: number;
          readonly endUs: number;
          readonly text: string;
        }[],
      ) => void)
    | undefined;
  readonly onExportSubtitles?: ((format: 'srt' | 'vtt', content: string) => void) | undefined;
  /** Routes caption styling directly to the qualified Inspector receiver (zero duplicate style panel). */
  readonly onOpenInspectorStyling?: (() => void) | undefined;
}

function formatSecondsInput(timeUs: number): string {
  return (Math.max(0, timeUs) / 1_000_000).toFixed(3);
}

function parseSecondsInput(raw: string): number | undefined {
  const numeric = Number(raw.trim());
  if (!Number.isFinite(numeric) || numeric < 0) return undefined;
  return Math.round(numeric * 1_000_000);
}

function clampHeight(heightPx: number): number {
  return Math.max(CC_DRAWER_MIN_HEIGHT_PX, Math.min(CC_DRAWER_MAX_HEIGHT_PX, Math.round(heightPx)));
}

/**
 * Normalizes cue segments that carry a raw `.text` field (without `.textOverride`)
 * so captions-core search, display, and SRT/WebVTT export always see edited cue text.
 */
function normalizeCaptionDocument(
  doc: CaptionDocumentV1 | undefined,
): CaptionDocumentV1 | undefined {
  if (doc === undefined) return undefined;
  let changed = false;
  const segments = doc.segments.map((segment) => {
    const legacyText = (segment as CaptionSegmentV1 & { readonly text?: string }).text;
    if (segment.textOverride === undefined && typeof legacyText === 'string') {
      changed = true;
      return { ...segment, textOverride: legacyText };
    }
    return segment;
  });
  return changed ? { ...doc, segments } : doc;
}

interface LastSubtitleExport {
  readonly format: 'srt' | 'vtt';
  readonly chars: number;
  readonly valid: boolean;
  readonly preview: string;
}

function isValidSubtitleOutput(format: 'srt' | 'vtt', output: string): boolean {
  if (format === 'vtt') {
    return /^WEBVTT\b/.test(output) && output.trim().length > 6;
  }
  return /\d{2}:\d{2}:\d{2},\d{3}\s*-->\s*\d{2}:\d{2}:\d{2},\d{3}/.test(output);
}

/**
 * Default-collapsed resizable CC drawer (5E.1-06 / 5E.2-05):
 * - Single-row toolbar: search + Add Cue + local ASR triplet (language | model | Transcribe) +
 *   SRT/VTT import/export + Inspector Styling route + Close.
 * - Full-width cue rows: Start | End | natural bidi (`dir="auto"`) textarea | Delete.
 * - Zero duplicate style panel and zero explanatory wall; preserves language & draft across edits.
 */
export function TimelineCaptionsDrawer({
  open,
  onClose,
  document: captionDoc,
  selectedSegmentId,
  playheadUs,
  language,
  onLanguageChange,
  asrModel,
  onAsrModelChange,
  asrBusy = false,
  onTranscribeLocal,
  onSelectSegment,
  onAddCue,
  onUpdateCue,
  onDeleteCue,
  onImportSubtitles,
  onExportSubtitles,
  onOpenInspectorStyling,
}: TimelineCaptionsDrawerProps) {
  const [heightPx, setHeightPx] = useState(CC_DRAWER_DEFAULT_HEIGHT_PX);
  const [searchQuery, setSearchQuery] = useState('');
  const [importError, setImportError] = useState<string | undefined>(undefined);
  const [internalSelectedId, setInternalSelectedId] = useState<string | undefined>(undefined);
  const [lastExport, setLastExport] = useState<LastSubtitleExport | undefined>(undefined);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const normalizedDoc = useMemo(() => normalizeCaptionDocument(captionDoc), [captionDoc]);
  const activeSegmentId = selectedSegmentId ?? internalSelectedId;

  const visibleSegments: readonly CaptionSegmentV1[] = useMemo(() => {
    if (normalizedDoc === undefined) return [];
    const trimmed = searchQuery.trim();
    if (trimmed === '') return normalizedDoc.segments;
    const matchedIds = new Set(
      searchCaptionSegments(normalizedDoc, trimmed).map((m) => m.segment.id),
    );
    return normalizedDoc.segments.filter((segment) => matchedIds.has(segment.id));
  }, [normalizedDoc, searchQuery]);

  if (!open) return null;

  const handleImportFile = async (file: File | undefined) => {
    if (file === undefined || onImportSubtitles === undefined) return;
    try {
      const content = await file.text();
      const importOptions = {
        documentId: normalizedDoc?.id ?? 'imported-captions',
        language: language || 'en',
      };
      const parsed = file.name.toLowerCase().endsWith('.vtt')
        ? parseWebVtt(content, importOptions)
        : parseSrt(content, importOptions);
      onImportSubtitles(
        parsed.document.segments.map((seg) => ({
          startUs: seg.startUs,
          endUs: seg.endUs,
          text: segmentDisplayText(parsed.document, seg),
        })),
      );
      setImportError(undefined);
    } catch (error) {
      setImportError(error instanceof Error ? error.message : 'Unable to parse subtitle file.');
    }
  };

  const handleExport = (format: 'srt' | 'vtt') => {
    if (normalizedDoc === undefined || onExportSubtitles === undefined) return;
    const output = format === 'vtt' ? formatWebVtt(normalizedDoc) : formatSrt(normalizedDoc);
    setLastExport({
      format,
      chars: output.length,
      valid: isValidSubtitleOutput(format, output),
      preview: output.slice(0, 120).replace(/\r?\n/g, ' | '),
    });
    onExportSubtitles(format, output);
  };

  return (
    <section
      className="timeline-cc-drawer"
      data-testid="timeline-cc-drawer"
      data-visible-cue-count={visibleSegments.length}
      data-selected-segment-id={activeSegmentId ?? ''}
      data-last-export-format={lastExport?.format ?? ''}
      data-last-export-chars={lastExport?.chars ?? 0}
      data-last-export-valid={lastExport === undefined ? '' : lastExport.valid ? 'true' : 'false'}
      data-last-export-preview={lastExport?.preview ?? ''}
      aria-label="Captions drawer"
      style={{ height: `${heightPx}px` }}
    >
      <button
        type="button"
        className="timeline-cc-resize-handle"
        aria-label="Resize captions drawer"
        title="Resize captions drawer (Arrow Up / Down)"
        onKeyDown={(event) => {
          if (event.key === 'ArrowUp') {
            event.preventDefault();
            setHeightPx((h) => clampHeight(h + 24));
          } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            setHeightPx((h) => clampHeight(h - 24));
          }
        }}
      />

      <div className="timeline-cc-toolbar" role="toolbar" aria-label="Captions controls">
        <input
          type="search"
          className="timeline-cc-search"
          dir="auto"
          aria-label="Search caption cues"
          placeholder="Search cues..."
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.currentTarget.value)}
        />

        <button
          type="button"
          className="timeline-cc-btn"
          data-testid="cc-add-cue"
          title="Add caption cue at playhead"
          onClick={() => onAddCue(playheadUs)}
        >
          <PlusIcon />
          Cue
        </button>

        <div className="timeline-cc-asr-triplet" role="group" aria-label="Local transcription">
          <select
            aria-label="Caption language"
            className="timeline-cc-select"
            value={language}
            onChange={(event) => onLanguageChange(event.currentTarget.value)}
          >
            <option value="en">EN</option>
            <option value="fa">FA</option>
            <option value="auto">Auto</option>
          </select>
          <select
            aria-label="Local ASR model"
            className="timeline-cc-select"
            value={asrModel}
            onChange={(event) => onAsrModelChange(event.currentTarget.value)}
          >
            <option value="whisper-small">Whisper Small</option>
            <option value="whisper-medium">Whisper Medium</option>
          </select>
          <button
            type="button"
            className="timeline-cc-btn"
            data-testid="cc-transcribe-local"
            disabled={asrBusy || onTranscribeLocal === undefined}
            title="Run local speech transcription"
            onClick={() => onTranscribeLocal?.({ language, model: asrModel })}
          >
            <AutoCaptionIcon />
            {asrBusy ? 'Transcribing...' : 'Transcribe'}
          </button>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept=".srt,.vtt"
          hidden
          aria-label="Import SRT or VTT subtitle file"
          onChange={(event) => {
            void handleImportFile(event.currentTarget.files?.[0]);
            event.currentTarget.value = '';
          }}
        />
        <button
          type="button"
          className="timeline-cc-icon-btn"
          aria-label="Import SRT or VTT"
          title="Import SRT or VTT"
          disabled={onImportSubtitles === undefined}
          onClick={() => fileInputRef.current?.click()}
        >
          <UploadIcon />
        </button>
        <button
          type="button"
          className="timeline-cc-icon-btn"
          data-testid="cc-export-srt"
          aria-label="Export SRT"
          title="Export SRT"
          disabled={captionDoc === undefined || onExportSubtitles === undefined}
          onClick={() => handleExport('srt')}
        >
          <DownloadIcon />
        </button>
        <button
          type="button"
          className="timeline-cc-btn"
          data-testid="cc-export-vtt"
          title="Export WebVTT"
          disabled={captionDoc === undefined || onExportSubtitles === undefined}
          onClick={() => handleExport('vtt')}
        >
          VTT
        </button>

        {onOpenInspectorStyling !== undefined && (
          <button
            type="button"
            className="timeline-cc-btn"
            data-testid="cc-route-inspector-style"
            title="Style captions in Inspector"
            onClick={onOpenInspectorStyling}
          >
            <SlidersIcon />
            Style
          </button>
        )}

        <button
          type="button"
          className="timeline-cc-icon-btn"
          aria-label="Close captions drawer"
          title="Close captions drawer"
          onClick={onClose}
        >
          <CloseIcon />
        </button>
      </div>

      {importError !== undefined && (
        <p className="timeline-cc-empty" role="alert">
          {importError}
        </p>
      )}

      <div className="timeline-cc-list" data-testid="cc-cue-list">
        {visibleSegments.length === 0 ? (
          <p className="timeline-cc-empty">No matching cues.</p>
        ) : (
          visibleSegments.map((segment) => {
            const startUs = segment.startUs;
            const endUs = segment.endUs;
            const text = normalizedDoc
              ? segmentDisplayText(normalizedDoc, segment)
              : (segment.textOverride ?? '');
            const isSelected = activeSegmentId === segment.id;
            return (
              <div
                key={segment.id}
                className={`timeline-cc-row${isSelected ? ' is-selected' : ''}`}
                data-cue-id={segment.id}
                onClick={() => {
                  setInternalSelectedId(segment.id);
                  onSelectSegment(segment.id, startUs);
                }}
              >
                <input
                  type="text"
                  className="timeline-cc-time-input"
                  aria-label={`Cue ${segment.id} start time`}
                  defaultValue={formatSecondsInput(startUs)}
                  onBlur={(event) => {
                    const parsed = parseSecondsInput(event.currentTarget.value);
                    if (parsed !== undefined && parsed !== startUs) {
                      onUpdateCue(segment.id, { startUs: parsed });
                    }
                  }}
                />
                <input
                  type="text"
                  className="timeline-cc-time-input"
                  aria-label={`Cue ${segment.id} end time`}
                  defaultValue={formatSecondsInput(endUs)}
                  onBlur={(event) => {
                    const parsed = parseSecondsInput(event.currentTarget.value);
                    if (parsed !== undefined && parsed !== endUs) {
                      onUpdateCue(segment.id, { endUs: parsed });
                    }
                  }}
                />
                <textarea
                  className="timeline-cc-text-input"
                  dir="auto"
                  rows={1}
                  aria-label={`Cue ${segment.id} text`}
                  defaultValue={text}
                  onChange={(event) => onUpdateCue(segment.id, { text: event.currentTarget.value })}
                />
                <button
                  type="button"
                  className="timeline-cc-icon-btn"
                  aria-label={`Delete cue ${segment.id}`}
                  title="Delete cue"
                  onClick={(event) => {
                    event.stopPropagation();
                    onDeleteCue(segment.id);
                  }}
                >
                  <TrashIcon />
                </button>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
