import { useEffect, useRef, useState } from 'react';
import { derivePackedWaveformCardPreview } from '@joy-media/audio-core';
import { requestDesktopWaveformPeaks } from './desktop-client.js';
import { WaveformPendingScheduler } from './waveform-pending-scheduler.js';

type Preview = ReturnType<typeof derivePackedWaveformCardPreview>;
type Failure =
  'invalid' | 'cancelled' | 'stale' | 'missing' | 'unsupported' | 'unavailable' | 'busy';
type Outcome = { kind: 'ready' | 'silent'; preview: Preview } | { kind: Failure };
const scheduler = new WaveformPendingScheduler<Outcome>(2, 256);
function previewKind(preview: Preview): 'ready' | 'silent' | 'unavailable' {
  const samples = preview
    .flat()
    .filter((peak): peak is NonNullable<typeof peak> => peak !== undefined);
  return samples.length === 0
    ? 'unavailable'
    : samples.every((p) => p.min === 0 && p.max === 0)
      ? 'silent'
      : 'ready';
}
const labels: Record<'pending' | 'ready' | 'silent' | Failure, string> = {
  pending: 'Audio waveform loading',
  ready: 'Audio waveform',
  silent: 'Silent audio waveform',
  invalid: 'Audio waveform request invalid',
  cancelled: 'Audio waveform cancelled',
  stale: 'Audio waveform source changed',
  missing: 'Audio source missing',
  unsupported: 'Audio waveform unsupported',
  unavailable: 'Audio waveform unavailable',
  busy: 'Audio waveform busy',
};
const cache = new Map<string, { value: Preview; bytes: number }>();
const owners = new Map<string, number>();
const MAX_PREVIEW_BYTES = 512 * 1024;
let used = 0;
function keep(key: string, value: Preview): void {
  const count = owners.get(key) ?? 0;
  if (!count) return;
  const bytes = value.reduce((n, channel) => n + channel.length * 24, 0);
  if (bytes > MAX_PREVIEW_BYTES) return;
  const old = cache.get(key);
  if (old) used -= old.bytes;
  cache.delete(key);
  while (used + bytes > MAX_PREVIEW_BYTES && cache.size) {
    const first = cache.keys().next().value as string;
    used -= cache.get(first)!.bytes;
    cache.delete(first);
  }
  cache.set(key, { value, bytes });
  used += bytes;
}
function releaseOwner(key: string) {
  const count = (owners.get(key) ?? 1) - 1;
  if (count > 0) owners.set(key, count);
  else {
    owners.delete(key);
    const old = cache.get(key);
    if (old) {
      used -= old.bytes;
      cache.delete(key);
    }
  }
}
/** Caller must rotate libraryWitness when its source generation changes. */
export function LibraryWaveform({
  libraryWitness,
  assetId,
  playing,
}: {
  readonly libraryWitness: string;
  readonly assetId: string;
  readonly playing: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const key = JSON.stringify([libraryWitness, assetId]);
  const [state, setState] = useState<{
    key: string;
    kind: 'pending' | 'ready' | 'silent' | Failure;
    preview?: Preview;
  }>({ key, kind: 'pending' });
  useEffect(() => {
    const node = canvas.current;
    if (!node) return;
    let alive = true,
      release: (() => void) | undefined;
    owners.set(key, (owners.get(key) ?? 0) + 1);
    setState({ key, kind: 'pending' });
    const begin = () => {
      if (!alive || release) return;
      const cached = cache.get(key);
      if (cached) {
        const kind = previewKind(cached.value);
        setState({ key, kind, preview: cached.value });
        return;
      }
      try {
        release = scheduler.acquire(
          key,
          key,
          true,
          async (signal) => {
            const result = await requestDesktopWaveformPeaks(
              { kind: 'library', libraryWitness, assetId },
              signal,
            );
            if (signal.aborted) return { kind: 'cancelled' } as const;
            if (result.kind !== 'ready') return { kind: result.kind };
            if (assetId !== 'joylib-' + result.identity.sha256) return { kind: 'stale' } as const;
            const preview = derivePackedWaveformCardPreview(result.bytes, result.identity);
            const kind = previewKind(preview);
            return kind === 'unavailable' ? { kind } : { kind, preview };
          },
          (outcome) => {
            if (!alive) return;
            if (outcome.kind === 'ready' || outcome.kind === 'silent') {
              keep(key, outcome.preview);
              setState({ key, kind: outcome.kind, preview: outcome.preview });
            } else setState({ key, kind: outcome.kind });
          },
          () => {
            if (alive) setState({ key, kind: 'unavailable' });
          },
        );
      } catch {
        if (alive) setState({ key, kind: 'unavailable' });
      }
    };
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? undefined
        : new IntersectionObserver((entries) => {
            if (entries.some((entry) => entry.isIntersecting)) begin();
            else {
              release?.();
              release = undefined;
            }
          });
    if (observer) observer.observe(node);
    else begin();
    return () => {
      alive = false;
      observer?.disconnect();
      release?.();
      releaseOwner(key);
    };
  }, [key, libraryWitness, assetId]);
  useEffect(() => {
    const node = canvas.current;
    if (!node) return;
    const ctx = node.getContext('2d');
    if (!ctx) return;
    const draw = () => {
      const rect = node.getBoundingClientRect();
      const width = Math.max(1, rect.width),
        height = Math.max(1, rect.height),
        dpr = window.devicePixelRatio || 1;
      node.width = Math.max(1, Math.round(width * dpr));
      node.height = Math.max(1, Math.round(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      if (
        state.key !== key ||
        (state.kind !== 'ready' && state.kind !== 'silent') ||
        !state.preview
      ) {
        ctx.fillStyle = '#9ca7b7';
        if (state.key === key && state.kind !== 'pending') {
          ctx.font = '18px system-ui';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('♪', width / 2, height / 2);
        } else ctx.fillRect(width * 0.12, height / 2, width * 0.76, 1 / dpr);
        return;
      }
      const gradient = ctx.createLinearGradient(0, 0, 0, height);
      gradient.addColorStop(0, playing ? '#34d399' : '#60a5fa');
      gradient.addColorStop(1, playing ? '#5eead4' : '#3b6ea5');
      ctx.fillStyle = gradient;
      const bars = 80;
      for (let i = 0; i < bars; i++) {
        let amplitude = 0,
          seen = false;
        for (const channel of state.preview) {
          const from = Math.floor((i * channel.length) / bars),
            to = Math.floor(((i + 1) * channel.length) / bars);
          for (let n = from; n < to; n++) {
            const peak = channel[n];
            if (peak) {
              seen = true;
              amplitude = Math.max(amplitude, Math.abs(peak.min), Math.abs(peak.max));
            }
          }
        }
        if (seen) {
          const h = Math.max(1 / dpr, Math.min(1, amplitude) * height * 0.82);
          ctx.fillRect(
            (i * width) / bars,
            (height - h) / 2,
            amplitude === 0 ? width / bars : Math.max(1 / dpr, width / bars - 1 / dpr),
            h,
          );
        }
      }
    };
    draw();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(draw);
    observer?.observe(node);
    return () => observer?.disconnect();
  }, [key, state, playing]);
  return (
    <canvas
      ref={canvas}
      role="img"
      aria-label={labels[state.key === key ? state.kind : 'pending']}
      data-waveform-state={state.key === key ? state.kind : 'pending'}
      style={{ width: '100%', height: '100%' }}
    />
  );
}
