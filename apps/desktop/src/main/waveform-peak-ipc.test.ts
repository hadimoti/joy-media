import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  decodeWaveformPeakFile,
  encodeWaveformPeakFile,
  exportPcm16Wav,
  inspectWavWaveformSource,
  MAX_WAVEFORM_WAV_CHUNK_BYTES,
  WaveformPeakPyramidBuilder,
} from '@joy-media/audio-core';
import { createAssetLibraryCatalogWitnesses } from '../store/asset-library.js';
import { WaveformPeakCache } from './waveform-peak-cache.js';
import { createWaveformPeakIpc, type WaveformIpcSource } from './waveform-peak-ipc.js';

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'joy-waveform-ipc-'));
  temporary.push(directory);
  const library = join(directory, 'library');
  mkdirSync(join(library, 'audio'), { recursive: true });
  const pcm = Float32Array.of(0, -1, 0.125, 0.5);
  const wav = exportPcm16Wav(pcm, 48_000);
  const sha256 = createHash('sha256').update(wav.bytes).digest('hex');
  const assetId = `joylib-${sha256}`;
  const sourcePath = join(library, 'audio', assetId);
  writeFileSync(sourcePath, wav.bytes);
  writeFileSync(
    join(library, 'catalog.json'),
    JSON.stringify({
      assets: [
        {
          id: assetId,
          sha256,
          bytes: wav.bytes.length,
          kind: 'audio',
          displayName: 'public.wav',
          descriptor: { mimeType: 'audio/wav' },
        },
      ],
    }),
  );
  const libraryWitnesses = createAssetLibraryCatalogWitnesses(() => [library]);
  const libraryWitness = await libraryWitnesses.finishRead(
    await libraryWitnesses.beginRead(library),
  );
  const request = {
    version: 1,
    requestId: 'waveform-fixture',
    source: { kind: 'library', libraryWitness, assetId },
  };
  const cacheDirectory = join(directory, 'cache');
  const cache = new WaveformPeakCache(cacheDirectory, 1024 * 1024, 1024 * 1024);
  const inspect = vi.fn(async (path, witness, signal) =>
    inspectWavWaveformSource(
      witness,
      createReadStream(path, { highWaterMark: MAX_WAVEFORM_WAV_CHUNK_BYTES }),
      signal,
    ),
  );
  const read = vi.fn(async (_cache, owned, signal) => {
    signal.throwIfAborted();
    const builder = new WaveformPeakPyramidBuilder(owned.identity);
    builder.add([pcm], 0);
    return { identity: owned.identity, bytes: builder.finish() };
  });
  const options = { cache, libraryWitnesses, inspect, read };
  return {
    options,
    request,
    assetId,
    sourcePath,
    sourceBytes: wav.bytes,
    cacheDirectory,
    owner: { page: {}, isCurrent: () => true },
  };
}

it('answers only the exact opaque library request and returns checked bytes without source metadata leakage', async () => {
  const f = await fixture();
  const ipc = createWaveformPeakIpc(f.options);
  await expect(
    ipc.read({ ...f.request, source: { ...f.request.source, path: f.sourcePath } }, f.owner),
  ).resolves.toEqual({ kind: 'invalid' });
  await expect(ipc.read(f.request)).resolves.toEqual({ kind: 'invalid' });
  expect(f.options.inspect).not.toHaveBeenCalled();
  const reply = await ipc.read(f.request, f.owner);
  expect(reply.kind).toBe('ready');
  if (reply.kind !== 'ready') return;
  expect(Object.keys(reply).sort()).toEqual(['bytes', 'identity', 'kind']);
  expect(reply.identity).toMatchObject({
    sha256: f.assetId.slice(7),
    sampleRate: 48_000,
    channels: 1,
    sampleCount: 4,
  });
  expect(decodeWaveformPeakFile(reply.bytes, reply.identity).levels[0]!.channels[0]![0]!.min).toBe(
    -1,
  );
  expect(f.options.inspect).toHaveBeenCalledExactlyOnceWith(
    f.sourcePath,
    { sha256: f.assetId.slice(7), sourceBytes: f.sourceBytes.length },
    expect.any(AbortSignal),
  );
});

it('refuses unknown assets, stale witnesses and changed same-size originals before cache access', async () => {
  const f = await fixture();
  const ipc = createWaveformPeakIpc(f.options);
  await expect(
    ipc.read(
      { ...f.request, source: { ...f.request.source, assetId: 'joylib-' + '0'.repeat(64) } },
      f.owner,
    ),
  ).resolves.toEqual({ kind: 'missing' });
  const modified = f.sourceBytes.slice();
  const index = modified.length - 1;
  modified[index] = modified[index]! ^ 1;
  writeFileSync(f.sourcePath, modified);
  await expect(ipc.read(f.request, f.owner)).resolves.toEqual({ kind: 'stale' });
  expect(f.options.read).not.toHaveBeenCalled();
  f.options.libraryWitnesses.invalidate();
  await expect(ipc.read(f.request, f.owner)).resolves.toEqual({ kind: 'stale' });
});

it('honors only the originating page cancellation and fences library rotation while a read is pending', async () => {
  const f = await fixture();
  const ipc = createWaveformPeakIpc(f.options);
  const gate: { release?: () => void } = {};
  f.options.read.mockImplementation(async (_cache, owned) => {
    await new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    return {
      identity: owned.identity,
      bytes: new Uint8Array(0),
    };
  });
  const pending = ipc.read(f.request, f.owner);
  try {
    await vi.waitFor(() => expect(gate.release).toBeDefined());
    const cancel = { requestId: f.request.requestId, version: 1 };
    expect(ipc.cancel(cancel, { ...f.owner, page: {} })).toEqual({ kind: 'unknown' });
    expect(ipc.cancel(cancel, f.owner)).toEqual({ kind: 'dispatched' });
    expect(ipc.cancel(cancel, f.owner)).toEqual({ kind: 'unknown' });
    expect(f.options.read.mock.calls[0]?.[2].aborted).toBe(true);
    gate.release?.();
    await expect(pending).resolves.toEqual({ kind: 'cancelled' });
  } finally {
    gate.release?.();
  }

  Reflect.deleteProperty(gate, 'release');
  const stale = ipc.read(f.request, f.owner);
  try {
    await vi.waitFor(() => expect(gate.release).toBeDefined());
    f.options.libraryWitnesses.invalidate();
    gate.release?.();
    await expect(stale).resolves.toEqual({ kind: 'stale' });
  } finally {
    gate.release?.();
  }
});

it('forwards a head-bound project request and waits for source release before accepting the result', async () => {
  const f = await fixture();
  let resolveRelease: (() => void) | undefined;
  const release = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveRelease = resolve;
      }),
  );
  const projectSource: WaveformIpcSource = {
    path: f.sourcePath,
    witness: { sourceBytes: f.sourceBytes.length, sha256: f.assetId.slice(7) },
    isCurrent: () => true,
    revalidate: async () => true,
    release,
  };
  const resolver = vi.fn(async () => ({ kind: 'resolved' as const, source: projectSource }));
  const ipc = createWaveformPeakIpc({ ...f.options, resolveProject: resolver });
  const source = {
    kind: 'project',
    revision: 'r1',
    projectId: 'project-1',
    projectAssetId: 'asset-1',
  };
  let current = true;
  const pending = ipc.read({ ...f.request, source }, { page: {}, isCurrent: () => current });
  try {
    await vi.waitFor(() => expect(resolveRelease).toBeDefined());
    expect(resolver).toHaveBeenCalledExactlyOnceWith(source, expect.any(AbortSignal));
    current = false;
    resolveRelease?.();
    await expect(pending).resolves.toEqual({ kind: 'stale' });
    expect(release).toHaveBeenCalledTimes(1);
  } finally {
    resolveRelease?.();
  }
});

it('revalidates the source immediately before writing a disk entry', async () => {
  const f = await fixture();
  const witness = { sha256: f.assetId.slice(7), sourceBytes: f.sourceBytes.length };
  const { identity } = await f.options.inspect(f.sourcePath, witness, undefined);
  const pcm = Float32Array.of(0, -1, 0.125, 0.5);
  const builder = new WaveformPeakPyramidBuilder(identity);
  builder.add([pcm], 0);
  const packed = encodeWaveformPeakFile(decodeWaveformPeakFile(builder.finish(), identity));
  const revalidate = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(
    f.options.cache.get(
      identity,
      () => true,
      async () => packed,
      revalidate,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(revalidate).toHaveBeenCalledTimes(2);
  expect(f.options.cache.memoryUsed).toBe(0);
});
