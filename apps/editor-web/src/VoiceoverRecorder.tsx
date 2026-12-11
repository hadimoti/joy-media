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
  return (
    <div>
      <button
        type="button"
        data-joy-voiceover-record={status === 'idle' ? 'true' : undefined}
        disabled={status === 'requesting' || status === 'saving'}
        onClick={() => {
          if (status === 'recording') {
            if (recorder.current?.state === 'recording') recorder.current.stop();
          } else void start();
        }}
      >
        {status === 'recording' ? 'Stop voiceover' : 'Record voiceover'}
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
