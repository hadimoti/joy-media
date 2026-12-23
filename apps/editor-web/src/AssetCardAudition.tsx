import {
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { LibraryWaveform, ProjectWaveform } from './LibraryWaveform.js';
import { AudioIcon, PauseIcon, PlayIcon } from './icons.js';
import { libraryAudioAudition, type AuditionSource } from './library-audio-audition.js';
import type { ProjectWaveformWitness } from './witnessed-waveform.js';

function isEditableAuditionTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type;
    return (
      type !== 'button' &&
      type !== 'submit' &&
      type !== 'reset' &&
      type !== 'checkbox' &&
      type !== 'radio'
    );
  }
  return target.closest('[contenteditable="true"], [contenteditable=""]') !== null;
}

export function handleAuditionKey(event: KeyboardEvent, source: AuditionSource): void {
  if (
    event.defaultPrevented ||
    event.nativeEvent.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    isEditableAuditionTarget(event.target)
  )
    return;
  if (event.key === ' ') {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) libraryAudioAudition.toggle(source);
  } else if (event.key === 'Escape' && libraryAudioAudition.stop(source.owner)) {
    event.preventDefault();
    event.stopPropagation();
  }
}

function timeLabel(seconds: number): string {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function durationLabel(seconds: number): string {
  if (seconds > 0 && seconds < 1) return '< 0:01';
  return timeLabel(seconds);
}

export function AssetCardAudition({
  source,
  name,
  assetId,
  libraryWitness,
  projectWitness,
  rootId,
  streamVersion,
  channelCount,
  addLabel,
}: {
  readonly source: AuditionSource;
  readonly name: string;
  readonly assetId: string;
  readonly libraryWitness?: string | undefined;
  readonly projectWitness?: ProjectWaveformWitness | undefined;
  readonly rootId?: string | undefined;
  readonly streamVersion?: string | undefined;
  readonly channelCount?: number | undefined;
  readonly addLabel?: string | undefined;
}) {
  const pointer = useRef<{ id: number; x: number; y: number; moved: boolean } | undefined>(
    undefined,
  );
  const suppressClick = useRef(false);
  const [measured, setMeasured] = useState<{ readonly key: string; readonly duration: number }>();
  const state = useSyncExternalStore(
    libraryAudioAudition.subscribe,
    () => libraryAudioAudition.stateFor(source.owner, source.key),
    () => undefined,
  );
  const measuredDuration = measured?.key === source.key ? measured.duration : 0;
  const duration = state?.duration || source.duration || measuredDuration || 0;
  const active = state?.phase === 'playing' || state?.phase === 'loading';
  useLayoutEffect(
    () => () => {
      pointer.current = undefined;
      libraryAudioAudition.stop(source.owner, source.key);
    },
    [source.owner, source.key],
  );
  const seek = (event: PointerEvent<HTMLButtonElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (width > 0) libraryAudioAudition.seek(source, (event.clientX - left) / width);
  };
  const cancel = (event: PointerEvent<HTMLButtonElement>) => {
    if (pointer.current?.id !== event.pointerId) return;
    pointer.current = undefined;
    libraryAudioAudition.stop(source.owner, source.key);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => handleAuditionKey(event, source);
  const handleMeasuredDuration = (seconds: number) => {
    if (Number.isFinite(seconds) && seconds > 0) {
      setMeasured((previous) =>
        previous?.key === source.key && previous.duration === seconds
          ? previous
          : { key: source.key, duration: seconds },
      );
    }
  };
  const progress = duration > 0 ? (state?.position ?? 0) / duration : 0;
  const waveformPlaying = state?.phase === 'playing' || state?.phase === 'paused';

  return (
    <div className="asset-card-audition" data-no-drag>
      <button
        type="button"
        className="asset-card-media asset-card-media--audio asset-card-audition-waveform"
        aria-label={addLabel ?? `Scrub ${name}`}
        title={addLabel ?? `Scrub ${name}`}
        onKeyDown={addLabel ? undefined : onKeyDown}
        onClick={(event) => {
          if (suppressClick.current) {
            suppressClick.current = false;
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          if (!addLabel && event.detail === 0) libraryAudioAudition.toggle(source);
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary || pointer.current !== undefined) return;
          event.stopPropagation();
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture?.(event.pointerId);
          suppressClick.current = false;
          pointer.current = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            moved: false,
          };
          if (!addLabel) seek(event);
        }}
        onPointerMove={(event) => {
          const drag = pointer.current;
          if (!drag || drag.id !== event.pointerId) return;
          if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 5)
            drag.moved = true;
          if (drag.moved || !addLabel) seek(event);
        }}
        onPointerUp={(event) => {
          const drag = pointer.current;
          if (!drag || drag.id !== event.pointerId) return;
          pointer.current = undefined;
          if (drag.moved || !addLabel) seek(event);
          suppressClick.current = Boolean(addLabel && drag.moved);
        }}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
      >
        {projectWitness ? (
          <ProjectWaveform
            projectId={projectWitness.source.projectId}
            projectAssetId={projectWitness.source.projectAssetId}
            revision={projectWitness.source.revision}
            expectedHash={projectWitness.expectedHash}
            expectedBytes={projectWitness.expectedBytes}
            streamVersion={streamVersion}
            channelCount={channelCount}
            {...(source.readOriginal === undefined ? {} : { readOriginal: source.readOriginal })}
            playing={waveformPlaying}
            progress={progress}
            onDuration={handleMeasuredDuration}
          />
        ) : libraryWitness || source.readOriginal ? (
          <LibraryWaveform
            original={source}
            libraryWitness={libraryWitness}
            rootId={rootId}
            streamVersion={streamVersion}
            channelCount={channelCount}
            assetId={assetId}
            playing={waveformPlaying}
            progress={progress}
            onDuration={handleMeasuredDuration}
          />
        ) : (
          <span className="asset-card-placeholder" aria-hidden="true">
            <AudioIcon />
          </span>
        )}
      </button>
      <button
        type="button"
        className="icon-button asset-card-audition-toggle"
        aria-label={`${active ? (state?.phase === 'loading' ? 'Cancel' : 'Pause') : 'Play'} ${name}`}
        title={`${active ? (state?.phase === 'loading' ? 'Cancel' : 'Pause') : 'Play'} ${name}`}
        aria-keyshortcuts="Space Escape"
        onKeyDown={onKeyDown}
        onClick={() => libraryAudioAudition.toggle(source)}
      >
        {active ? <PauseIcon /> : <PlayIcon />}
      </button>
      {state?.phase === 'error' ? (
        <span className="asset-card-audition-time" role="status">
          Audio unavailable
        </span>
      ) : duration > 0 ? (
        <span className="asset-card-audition-time">
          {state === undefined
            ? durationLabel(duration)
            : `${timeLabel(state.position)} / ${durationLabel(duration)}`}
        </span>
      ) : null}
    </div>
  );
}
