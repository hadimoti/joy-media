import {
  WaveformWavError,
  type WaveformPeakCancelResult,
  type WaveformPeakFailure,
  type WaveformPeakResult,
  type WaveformPeakSourceRequest,
  type WaveformWavWitness,
} from '@joy-media/audio-core';
import {
  ASSET_LIBRARY_ROOT_CHANGED,
  resolveLibraryFolderSource,
  type AssetLibraryCatalogWitnesses,
} from '../store/asset-library.js';
import { inspectDesktopWavWaveformSource } from './waveform-wav-extraction.js';
import { readDesktopWaveformPeaks } from './waveform-peaks.js';
import type { WaveformPeakCache } from './waveform-peak-cache.js';

type SourceFailure = Extract<
  WaveformPeakFailure,
  'stale' | 'missing' | 'unsupported' | 'unavailable' | 'busy'
>;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const LIBRARY_TOKEN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const LIBRARY_ASSET = /^joylib-[a-f0-9]{64}$/u;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const WAV_MIME = new Set(['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave']);
const MAX_ACTIVE = 2;

/** Source-owner capability. Neither the path nor the inspection survives into the IPC reply. */
export interface WaveformIpcSource {
  readonly path: string;
  readonly witness: WaveformWavWitness;
  readonly isCurrent: () => boolean;
  readonly revalidate: () => Promise<boolean>;
  readonly release?: () => Promise<void>;
}

export type WaveformSourceResolution =
  | { readonly kind: 'resolved'; readonly source: WaveformIpcSource }
  | { readonly kind: SourceFailure };

export interface WaveformPeakPage {
  readonly page: object;
  readonly isCurrent: () => boolean;
}

interface WaveformPeakIpcOptions {
  readonly cache: WaveformPeakCache;
  readonly libraryWitnesses: AssetLibraryCatalogWitnesses;
  readonly resolveProject?: (
    source: Extract<WaveformPeakSourceRequest, { kind: 'project' }>,
    signal: AbortSignal,
  ) => Promise<WaveformSourceResolution>;
  readonly inspect?: typeof inspectDesktopWavWaveformSource;
  readonly read?: typeof readDesktopWaveformPeaks;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function opaque(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    !Array.from(value, (character) => character.charCodeAt(0)).some(
      (code) => code < 32 || code === 127,
    )
  );
}

function parseSource(source: unknown): WaveformPeakSourceRequest | undefined {
  if (!record(source)) return;
  if (
    source.kind === 'library' &&
    exactKeys(source, ['kind', 'libraryWitness', 'assetId']) &&
    typeof source.libraryWitness === 'string' &&
    LIBRARY_TOKEN.test(source.libraryWitness) &&
    typeof source.assetId === 'string' &&
    LIBRARY_ASSET.test(source.assetId)
  )
    return { kind: 'library', libraryWitness: source.libraryWitness, assetId: source.assetId };
  if (
    source.kind === 'project' &&
    exactKeys(source, ['kind', 'projectId', 'projectAssetId', 'revision']) &&
    typeof source.projectId === 'string' &&
    PROJECT_ID.test(source.projectId) &&
    opaque(source.projectAssetId, 1024) &&
    !/[\\/:]/u.test(source.projectAssetId) &&
    source.projectAssetId !== '.' &&
    source.projectAssetId !== '..' &&
    opaque(source.revision, 256)
  )
    return {
      kind: 'project',
      projectId: source.projectId,
      projectAssetId: source.projectAssetId,
      revision: source.revision,
    };
}

function parseRequestId(payload: unknown, keys: readonly string[]): string | undefined {
  return record(payload) &&
    exactKeys(payload, keys) &&
    payload.version === 1 &&
    typeof payload.requestId === 'string' &&
    REQUEST_ID.test(payload.requestId)
    ? payload.requestId
    : undefined;
}

async function resolveLibrary(
  registry: AssetLibraryCatalogWitnesses,
  source: Extract<WaveformPeakSourceRequest, { kind: 'library' }>,
): Promise<WaveformSourceResolution> {
  const binding = registry.resolve(source.libraryWitness);
  if (binding?.isValid?.() !== true) return { kind: 'stale' };
  try {
    const original = await resolveLibraryFolderSource(binding, source.assetId);
    if (original.kind !== 'audio' || !WAV_MIME.has(original.mimeType.toLowerCase()))
      return { kind: 'unsupported' };
    return {
      kind: 'resolved',
      source: {
        path: original.sourcePath,
        witness: { sha256: original.sha256, sourceBytes: original.bytes },
        isCurrent: () => binding.isValid?.() === true,
        revalidate: () => original.valid(),
      },
    };
  } catch (error) {
    if (error instanceof Error) {
      if (
        error.message === ASSET_LIBRARY_ROOT_CHANGED ||
        error.message === 'Library original changed.'
      )
        return { kind: 'stale' };
      if (
        (error as NodeJS.ErrnoException).code === 'ENOENT' ||
        error.message === 'Library entry is unavailable.'
      )
        return { kind: 'missing' };
    }
    return { kind: 'unavailable' };
  }
}

export function createWaveformPeakIpc(options: WaveformPeakIpcOptions) {
  const active = new Map<string, { readonly page: object; readonly controller: AbortController }>();
  const inspect = options.inspect ?? inspectDesktopWavWaveformSource;
  const read = options.read ?? readDesktopWaveformPeaks;
  return {
    async read(payload: unknown, owner?: WaveformPeakPage): Promise<WaveformPeakResult> {
      const requestId = parseRequestId(payload, ['version', 'requestId', 'source']);
      const request = record(payload) ? parseSource(payload.source) : undefined;
      if (!requestId || !request || !owner) return { kind: 'invalid' };
      if (!owner.isCurrent()) return { kind: 'stale' };
      if (active.size >= MAX_ACTIVE || active.has(requestId)) return { kind: 'busy' };
      const controller = new AbortController();
      active.set(requestId, { page: owner.page, controller });
      let source: WaveformIpcSource | undefined;
      const current = () => owner.isCurrent() && source?.isCurrent() !== false;
      const interrupted = (): WaveformPeakResult | undefined => {
        if (!owner.isCurrent()) return { kind: 'stale' };
        if (controller.signal.aborted) return { kind: 'cancelled' };
        if (!current()) return { kind: 'stale' };
      };
      const build = async (): Promise<WaveformPeakResult> => {
        const resolved: WaveformSourceResolution =
          request.kind === 'library'
            ? await resolveLibrary(options.libraryWitnesses, request)
            : ((await options.resolveProject?.(request, controller.signal)) ?? {
                kind: 'unsupported',
              });
        if (resolved.kind === 'resolved') source = resolved.source;
        const retired = interrupted();
        if (retired) return retired;
        if (resolved.kind !== 'resolved') return resolved;
        const { source: bound } = resolved;
        const { identity } = await inspect(bound.path, bound.witness, controller.signal);
        const stillCurrent = await bound.revalidate();
        const stopped = interrupted();
        if (stopped) return stopped;
        if (!stillCurrent) return { kind: 'stale' };
        const peaks = await read(
          options.cache,
          {
            path: bound.path,
            identity,
            isCurrent: current,
            revalidate: bound.revalidate,
          },
          controller.signal,
        );
        const valid = await bound.revalidate();
        return (
          interrupted() ??
          (valid
            ? { kind: 'ready', identity: peaks.identity, bytes: peaks.bytes }
            : { kind: 'stale' })
        );
      };
      let result: WaveformPeakResult;
      try {
        result = await build();
      } catch (error) {
        result = interrupted() ?? failureOf(error);
      } finally {
        try {
          await source?.release?.();
        } catch {
          result = { kind: 'unavailable' };
        } finally {
          active.delete(requestId);
        }
      }
      if (!owner.isCurrent()) return { kind: 'stale' };
      if (controller.signal.aborted) return { kind: 'cancelled' };
      return result;
    },
    cancel(payload: unknown, owner?: WaveformPeakPage): WaveformPeakCancelResult {
      const requestId = parseRequestId(payload, ['version', 'requestId']);
      if (!requestId || !owner) return { kind: 'invalid' };
      const attempt = active.get(requestId);
      if (
        !attempt ||
        attempt.page !== owner.page ||
        !owner.isCurrent() ||
        attempt.controller.signal.aborted
      )
        return { kind: 'unknown' };
      attempt.controller.abort();
      return { kind: 'dispatched' };
    },
    revoke(page?: object): void {
      for (const attempt of active.values()) {
        if (page === undefined || attempt.page === page) attempt.controller.abort();
      }
    },
  };
}

function failureOf(error: unknown): WaveformPeakResult {
  if (error instanceof WaveformWavError)
    return { kind: error.code === 'WAV_SOURCE_CHANGED' ? 'stale' : 'unsupported' };
  if (error instanceof DOMException && error.name === 'AbortError') return { kind: 'stale' };
  return { kind: 'unavailable' };
}
