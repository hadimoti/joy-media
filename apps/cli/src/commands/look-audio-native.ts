import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  bakeLookFromAudio,
  selectCompositionAudioClip,
  type LookAudioBakeInput,
} from '@joy-media/motion-core';
import {
  resolveNativeProjectOriginal,
  type ProjectHead,
} from '@joy-media/project-persistence/desktop';
import { CommandFailure } from '../utils/project-loader.js';
import type { OriginalResolver } from './appearance-lut.js';
import { resolveWindowsRenderRuntime } from '../utils/windows-render-runtime.js';
import { runHeadlessRenderer } from './render-encode.js';
import {
  compileNativeLook,
  lookBakeDigest,
  nativeLookDefinition,
  type NativeLookOperation,
  type LookAudioAuthority,
} from './look-edit.js';

const MAX_INPUT_BYTES = 128 * 1024 * 1024;
const MAX_PCM_BYTES = 512 * 1024 * 1024;
type AudioLook = Exclude<NativeLookOperation, { kind: 'look.detach' }>;
function fail(code: string, message: string): never {
  throw new CommandFailure(code, message, 2);
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function readBoundedLookAudioFile(
  filePath: string,
  limit: number,
  expectedBytes?: number,
  expectedSha256?: string,
): Buffer {
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      !Number.isSafeInteger(before.size) ||
      before.size < 1 ||
      before.size > limit ||
      (expectedBytes !== undefined && before.size !== expectedBytes)
    )
      throw new Error('The private decode data changed or exceeds its byte limit.');
    const bytes = Buffer.alloc(before.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const n = readSync(fd, bytes, count, Math.min(64 * 1024, bytes.length - count), null);
      if (n === 0) break;
      count += n;
    }
    const after = fstatSync(fd);
    if (
      count !== before.size ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.nlink !== after.nlink ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      throw new Error('The private decode data changed while it was read.');
    const result = bytes.subarray(0, count);
    if (
      expectedSha256 !== undefined &&
      createHash('sha256').update(result).digest('hex') !== expectedSha256
    )
      throw new Error('The private decode data changed while it was read.');
    return result;
  } finally {
    closeSync(fd);
  }
}

/** Hash one opened native original before handing its private verified copy to the codec. */
function readVerifiedAudio(
  database: string,
  head: ProjectHead,
  assetId: string,
  resolveOriginal: OriginalResolver,
): { bytes: Buffer; sha256: string } {
  const asset = head.bundle.visual.assets[assetId];
  if (asset?.kind !== 'audio')
    fail('EDIT_LOOK_AUDIO_UNAVAILABLE', 'The saved composition audio is unavailable.');
  const source = resolveOriginal(database, asset);
  if (source.status !== 'ready')
    fail(
      'EDIT_LOOK_AUDIO_UNAVAILABLE',
      'Restore or relink the verified native audio original before baking.',
    );
  if (source.bytes < 1 || source.bytes > MAX_INPUT_BYTES)
    fail('EDIT_LOOK_AUDIO_LIMIT', 'Audio baking accepts verified encoded originals up to 128 MiB.');
  let handle: number | undefined;
  try {
    handle = openSync(source.path, constants.O_RDONLY | constants.O_NONBLOCK);
    const before = fstatSync(handle);
    if (!before.isFile() || before.size !== source.bytes)
      fail('EDIT_LOOK_AUDIO_CHANGED', 'The saved audio original changed.');
    const bytes = Buffer.alloc(source.bytes + 1);
    let count = 0;
    while (count < bytes.length) {
      const n = readSync(handle, bytes, count, bytes.length - count, null);
      if (n === 0) break;
      count += n;
    }
    const after = fstatSync(handle),
      sha256 = createHash('sha256').update(bytes.subarray(0, count)).digest('hex');
    if (
      count !== source.bytes ||
      sha256 !== source.sha256 ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      fail('EDIT_LOOK_AUDIO_CHANGED', 'The saved audio original changed.');
    return { bytes: bytes.subarray(0, count), sha256 };
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    return fail('EDIT_LOOK_AUDIO_UNAVAILABLE', 'The native audio original could not be verified.');
  } finally {
    if (handle !== undefined) {
      try {
        closeSync(handle);
      } catch {
        /* No native paths escape this boundary. */
      }
    }
  }
}
function sourceIdentity(database: string, head: ProjectHead, resolveOriginal: OriginalResolver) {
  const clip = selectCompositionAudioClip(head.bundle.visual);
  if (clip === undefined)
    fail('EDIT_LOOK_AUDIO_UNAVAILABLE', 'The root composition has no saved audio clip to bake.');
  if (
    ![clip.startUs, clip.durationUs, clip.sourceInUs].every(Number.isSafeInteger) ||
    clip.startUs < 0 ||
    clip.durationUs <= 0 ||
    clip.sourceInUs < 0 ||
    !Number.isSafeInteger(clip.startUs + clip.durationUs)
  )
    fail('EDIT_LOOK_AUDIO_CHANGED', 'The saved audio clip placement is malformed.');
  const duplicates =
    head.bundle.visual.universalTimeline?.items.filter((item) => item.id === clip.clipId) ?? [];
  if (duplicates.length !== 1)
    fail('EDIT_LOOK_AUDIO_CHANGED', 'The saved audio clip identity is ambiguous.');
  const source = readVerifiedAudio(database, head, clip.assetId, resolveOriginal);
  return { clip, source, identity: { ...clip, sha256: source.sha256, bytes: source.bytes.length } };
}
export function verifyNativeLookAudio(
  database: string,
  head: ProjectHead,
  operation: NativeLookOperation,
  resolveOriginal: OriginalResolver = resolveNativeProjectOriginal,
): void {
  if (operation.kind === 'look.detach' || !operation.bakeFromAudio) return;
  const { identity } = sourceIdentity(database, head, resolveOriginal);
  const proof = operation.audioAuthority;
  if (
    proof === undefined ||
    Object.entries(identity).some(
      ([key, value]) => proof[key as keyof LookAudioAuthority] !== value,
    )
  )
    fail(
      'EDIT_LOOK_AUDIO_CHANGED',
      'The reviewed audio original or placement changed. Prepare a fresh Look plan.',
    );
}
export function decodeLookPcm(
  receipt: unknown,
  bytes: Buffer,
): { sampleRate: number; channels: Float32Array[]; firstSample: number } {
  if (
    !record(receipt) ||
    receipt.version !== 1 ||
    receipt.kind !== 'decoded-look-audio' ||
    receipt.format !== 'f32le-planar' ||
    !Number.isSafeInteger(receipt.firstSample) ||
    (receipt.firstSample as number) < 0 ||
    !Number.isSafeInteger(receipt.frames) ||
    (receipt.frames as number) < 1 ||
    !Number.isSafeInteger(receipt.sampleRate) ||
    (receipt.sampleRate as number) < 8000 ||
    (receipt.sampleRate as number) > 192000 ||
    (receipt.channels !== 1 && receipt.channels !== 2) ||
    receipt.bytes !== bytes.length ||
    bytes.length > MAX_PCM_BYTES ||
    bytes.length !== (receipt.frames as number) * receipt.channels * 4 ||
    receipt.sha256 !== createHash('sha256').update(bytes).digest('hex')
  )
    fail(
      'EDIT_LOOK_AUDIO_DECODE_FAILED',
      'The packaged decoder did not return a valid bounded PCM receipt.',
    );
  const frames = receipt.frames as number,
    channels: Float32Array[] = [];
  for (let channel = 0; channel < receipt.channels; channel++) {
    const data = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      const value = bytes.readFloatLE((channel * frames + i) * 4);
      if (!Number.isFinite(value))
        fail('EDIT_LOOK_AUDIO_DECODE_FAILED', 'The decoder returned non-finite audio samples.');
      data[i] = value;
    }
    channels.push(data);
  }
  return {
    sampleRate: receipt.sampleRate as number,
    channels,
    firstSample: receipt.firstSample as number,
  };
}

/** Decode the same bounded Chromium source window used by the Desktop Look panel. */
export async function prepareNativeLookAudio(
  database: string,
  head: ProjectHead,
  operation: AudioLook,
  signal?: AbortSignal,
  resolveOriginal: OriginalResolver = resolveNativeProjectOriginal,
): Promise<{ operation: AudioLook; bakes: readonly LookAudioBakeInput[] }> {
  signal?.throwIfAborted();
  if (!operation.bakeFromAudio)
    fail('EDIT_LOOK_AUDIO_CHANGED', 'This operation does not request an audio bake.');
  // Validate all targets and locks before starting an owned codec child.
  compileNativeLook(head, { ...operation, bakeFromAudio: false });
  const { clip, source, identity } = sourceIdentity(database, head, resolveOriginal);
  const runtime = resolveWindowsRenderRuntime(import.meta.url);
  if (runtime === undefined)
    fail(
      'EDIT_LOOK_AUDIO_DECODER_UNAVAILABLE',
      'The codec is unavailable. Run audio-baked Looks from a supported JOY Media package.',
    );
  const base = await realpath(tmpdir());
  const work = await mkdtemp(join(base, 'joy-look-audio-'));
  let succeeded = false;
  try {
    const inputPath = join(work, 'input.audio'),
      requestPath = join(work, 'request.json');
    await writeFile(inputPath, source.bytes, { flag: 'wx' });
    await writeFile(
      requestPath,
      JSON.stringify({
        version: 1,
        kind: 'decode-look-audio',
        inputPath,
        sha256: source.sha256,
        bytes: source.bytes.length,
        sourceInUs: clip.sourceInUs,
        durationUs: clip.durationUs,
      }),
      { flag: 'wx' },
    );
    const exit = await runHeadlessRenderer(runtime, requestPath, signal);
    signal?.throwIfAborted();
    const resultPath = join(work, 'result.json'),
      outputPath = join(work, 'decoded.pcm');
    if (exit !== 0)
      fail(
        'EDIT_LOOK_AUDIO_DECODE_FAILED',
        'The packaged codec could not decode the selected audio window. Its failed scratch run was preserved.',
      );
    const receipt: unknown = JSON.parse(
      readBoundedLookAudioFile(resultPath, 8192).toString('utf8'),
    );
    const audio = decodeLookPcm(receipt, readBoundedLookAudioFile(outputPath, MAX_PCM_BYTES));
    if (
      audio.firstSample !== Math.floor((clip.sourceInUs / 1_000_000) * audio.sampleRate) ||
      audio.channels[0]!.length >
        Math.ceil(((clip.sourceInUs + clip.durationUs) / 1_000_000) * audio.sampleRate) -
          audio.firstSample
    )
      fail('EDIT_LOOK_AUDIO_DECODE_FAILED', 'The decoder returned a different source interval.');
    signal?.throwIfAborted();
    const baked = bakeLookFromAudio({
      definition: nativeLookDefinition(operation),
      controlValues: operation.controls,
      audio: {
        ...audio,
        sourceOffsetUs: Math.round((audio.firstSample / audio.sampleRate) * 1_000_000),
      },
      clip: {
        compositionStartUs: clip.startUs,
        compositionDurationUs: clip.durationUs,
        sourceAnchorUs: clip.sourceInUs,
        sourcePerComposition: { numerator: 1, denominator: 1 },
      },
    });
    if (baked.audioBakes.length === 0)
      fail('EDIT_LOOK_AUDIO_EMPTY', 'This Look has no audio-driven motion to bake.');
    signal?.throwIfAborted();
    const audioAuthority: LookAudioAuthority = {
      ...identity,
      bakeDigest: lookBakeDigest(baked.audioBakes),
    };
    if (
      operation.audioAuthority !== undefined &&
      JSON.stringify(operation.audioAuthority) !== JSON.stringify(audioAuthority)
    )
      fail(
        'EDIT_LOOK_AUDIO_CHANGED',
        'The reviewed audio bake changed. Prepare a fresh Look plan.',
      );
    verifyNativeLookAudio(database, head, { ...operation, audioAuthority }, resolveOriginal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    signal?.throwIfAborted();
    succeeded = true;
    return { operation: { ...operation, audioAuthority }, bakes: baked.audioBakes };
  } catch (error) {
    if (signal?.aborted === true) throw signal.reason;
    if (error instanceof CommandFailure) throw error;
    return fail(
      'EDIT_LOOK_AUDIO_DECODE_FAILED',
      'The packaged audio bake failed. Its scratch run was preserved.',
    );
  } finally {
    // Only this mkdtemp-owned successful codec directory is removed; failures retain evidence.
    if (succeeded) await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}
