import { useCallback, useEffect, useRef, useState } from 'react';
import { exportPcm16Wav, VOICEOVER_MAX_DURATION_MS } from '@joy-media/audio-core';
import type { DesktopJoyBridge } from './desktop-client.js';
import type { TimelinePickerBatch } from './TimelinePanel.js';

/** A take is imported through the same scoped project-folder path as a timeline picker. */
export function VoiceoverRecorder({
  beginImport,
}: {
  readonly beginImport: (files: readonly File[]) => TimelinePickerBatch;
}) {
  const [status, setStatus] = useState<'idle' | 'requesting' | 'recording' | 'saving'>('idle');
  const [message, setMessage] = useState('');
  const alive = useRef(true);
  const generation = useRef(0);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const batch = useRef<TimelinePickerBatch | null>(null);
  const pendingChunks = useRef<Blob[] | null>(null);
  const audio = useRef<AudioContext | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const busy = useRef(false);
  const permission = useRef<{
    id: string;
    end: NonNullable<DesktopJoyBridge['endVoiceoverMicrophoneAccess']>;
  } | null>(null);

  const revokePermission = useCallback(() => {
    const grant = permission.current;
    permission.current = null;
    if (grant !== null) {
      try {
        grant.end(grant.id);
      } catch {
        /* The main process also expires the grant. */
      }
    }
  }, []);

  const cancelCurrent = useCallback(() => {
    generation.current++;
    revokePermission();
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    if (pendingChunks.current !== null) pendingChunks.current.length = 0;
    pendingChunks.current = null;
    const activeRecorder = recorder.current;
    recorder.current = null;
    const activeStream = stream.current;
    stream.current = null;
    activeStream?.getTracks().forEach((track) => track.stop());
    if (activeRecorder !== null && activeRecorder.state !== 'inactive') {
      try {
        activeRecorder.stop();
      } catch {
        // The stream has already been released.
      }
    }
    const activeBatch = batch.current;
    batch.current = null;
    activeBatch?.cancel();
    activeBatch?.finish();
    const activeAudio = audio.current;
    audio.current = null;
    if (activeAudio !== null) void activeAudio.close().catch(() => undefined);
    busy.current = false;
  }, [revokePermission]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      cancelCurrent();
    };
  }, [cancelCurrent]);

  const start = async () => {
    if (busy.current) return;
    busy.current = true;
    const take = ++generation.current;
    const current = () => alive.current && generation.current === take;
    setStatus('requesting');
    setMessage('');
    let grantId: string | undefined;
    try {
      const desktop = window.joyDesktop;
      if (desktop !== undefined) {
        const begin = desktop.beginVoiceoverMicrophoneAccess;
        const end = desktop.endVoiceoverMicrophoneAccess;
        if (begin === undefined || end === undefined)
          throw new Error('Microphone access is unavailable in this window.');
        grantId = begin();
        permission.current = { id: grantId, end };
      }
      const acquired = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (!current()) {
        acquired.getTracks().forEach((track) => track.stop());
        return;
      }
      stream.current = acquired;
      const instance = new MediaRecorder(acquired);
      recorder.current = instance;
      const chunks: Blob[] = [];
      pendingChunks.current = chunks;
      let failed = false;
      let reachedLimit = false;
      instance.ondataavailable = (event) => {
        if (current() && event.data.size > 0) chunks.push(event.data);
      };
      instance.onerror = () => {
        failed = true;
      };
      instance.onstop = () => {
        if (!current() || recorder.current !== instance) return;
        if (timer.current !== null) clearTimeout(timer.current);
        timer.current = null;
        acquired.getTracks().forEach((track) => track.stop());
        stream.current = null;
        recorder.current = null;
        setStatus('saving');
        void (async () => {
          let context: AudioContext | null = null;
          let owner: TimelinePickerBatch | null = null;
          try {
            if (failed) throw new Error('Microphone recording failed.');
            if (chunks.length === 0) throw new Error('No audio was recorded.');
            const bytes = await new Blob(chunks).arrayBuffer();
            chunks.length = 0;
            if (!current()) return;
            context = new AudioContext();
            audio.current = context;
            const decoded = await context.decodeAudioData(bytes);
            if (!current()) return;
            if (decoded.length === 0 || decoded.numberOfChannels === 0)
              throw new Error('No audio was recorded.');
            const mono = new Float32Array(decoded.length);
            for (let channel = 0; channel < decoded.numberOfChannels; channel++) {
              const samples = decoded.getChannelData(channel);
              for (let index = 0; index < mono.length; index++)
                mono[index] = mono[index]! + samples[index]! / decoded.numberOfChannels;
            }
            const wav = exportPcm16Wav(mono, decoded.sampleRate);
            const file = new File([new Uint8Array(wav.bytes)], 'Voiceover.wav', {
              type: 'audio/wav',
            });
            owner = beginImport([file]);
            if (!current()) {
              owner.cancel();
              owner.finish();
              owner = null;
              return;
            }
            batch.current = owner;
            const asset = await owner.importFile(file, 0);
            if (!current() || !owner.current()) return;
            owner.place([asset]);
            if (current())
              setMessage(
                reachedLimit
                  ? `Voiceover reached the ${VOICEOVER_MAX_DURATION_MS / 1000}-second limit and was added to the timeline.`
                  : 'Voiceover added to the timeline.',
              );
          } catch (error) {
            if (current())
              setMessage(error instanceof Error ? error.message : 'Voiceover could not be saved.');
          } finally {
            chunks.length = 0;
            if (pendingChunks.current === chunks) pendingChunks.current = null;
            if (owner !== null && batch.current === owner) {
              batch.current = null;
              owner.finish();
            }
            if (context !== null && audio.current === context) {
              audio.current = null;
              void context.close().catch(() => undefined);
            }
            if (current()) {
              busy.current = false;
              setStatus('idle');
            }
          }
        })();
      };
      instance.start();
      setStatus('recording');
      timer.current = setTimeout(() => {
        if (current() && instance.state === 'recording') {
          reachedLimit = true;
          instance.stop();
        }
      }, VOICEOVER_MAX_DURATION_MS);
    } catch (error) {
      if (current()) {
        cancelCurrent();
        setStatus('idle');
        setMessage(error instanceof Error ? error.message : 'Microphone unavailable.');
      }
    } finally {
      if (grantId !== undefined && permission.current?.id === grantId) revokePermission();
    }
  };
  const recordLabel = status === 'recording' ? 'Stop voiceover' : 'Record voiceover';
  return (
    <div>
      <button
        type="button"
        className={status === 'recording' ? undefined : 'icon-button'}
        aria-label={recordLabel}
        title={recordLabel}
        data-guide="Record voiceover"
        data-joy-voiceover-record={status === 'idle' ? 'true' : undefined}
        disabled={status === 'requesting' || status === 'saving'}
        onClick={() => {
          if (status === 'recording') {
            if (recorder.current?.state === 'recording') recorder.current.stop();
          } else void start();
        }}
      >
        {status === 'recording' ? (
          'Stop voiceover'
        ) : (
          <svg
            aria-hidden="true"
            width="16"
            height="14"
            viewBox="0 0 22 19"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              transform="translate(-1 -2)"
              d="M9,13 C6.790861,13 5,11.209139 5,9 C5,6.790861 6.790861,5 9,5 C11.209139,5 13,6.790861 13,9 C13,11.209139 11.209139,13 9,13 Z M9,15 C11.67,15 17,16.34 17,19 L17,20 C17,20.55 16.55,21 16,21 L2,21 C1.45,21 1,20.55 1,20 L1,19 C1,16.34 6.33,15 9,15 Z M15.47,7.77 C15.28,7.3 15.36,6.76 15.7,6.41 L15.71,6.4 C16.3,5.81 17.3,5.95 17.68,6.69 C18.46,8.2 18.46,9.9 17.7,11.35 C17.32,12.08 16.33,12.2 15.75,11.62 L15.72,11.59 C15.36,11.23 15.28,10.7 15.47,10.23 C15.79,9.44 15.79,8.56 15.47,7.77 Z M19.18,2.89 C19.67,2.4 20.51,2.44 20.93,2.99 C23.69,6.64 23.68,11.47 20.93,15.01 C20.51,15.56 19.68,15.6 19.19,15.11 L19.16,15.08 C18.77,14.69 18.7,14.07 19.02,13.62 C21.01,10.78 21.02,7.11 19.05,4.37 C18.72,3.91 18.78,3.29 19.18,2.89 Z"
              fill="currentColor"
            />
          </svg>
        )}
      </button>
      {status !== 'idle' && (
        <button
          type="button"
          onClick={() => {
            if (!busy.current) return;
            cancelCurrent();
            setStatus('idle');
            setMessage('Voiceover canceled.');
          }}
        >
          Cancel voiceover
        </button>
      )}
      {(message || status !== 'idle') && (
        <span role="status">
          {message ||
            (status === 'requesting'
              ? 'Requesting microphone access…'
              : status === 'recording'
                ? `Recording voiceover… Maximum take: ${VOICEOVER_MAX_DURATION_MS / 1000} seconds.`
                : 'Saving voiceover…')}
        </span>
      )}
    </div>
  );
}
