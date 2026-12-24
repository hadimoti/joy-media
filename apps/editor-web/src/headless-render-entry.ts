import { decodeHeadlessLookAudio } from './headless-look-audio.js';
import './content-fonts-css.js';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  renderHeadlessAudioBus,
  renderHeadlessMp4,
  verifyExistingMp4,
} from './headless-mp4-render.js';
import { renderHeadlessFrame } from './headless-frame-render.js';
import {
  appendArrayBufferInChunks,
  appendBlobInChunks,
  appendInterleavedPcm,
} from './headless-render-chunks.js';

type HeadlessRequest =
  | {
      readonly kind: 'render';
      readonly bundle: ProjectDocumentBundle;
      readonly preset: string;
      readonly nativeAac: boolean;
      readonly range?: { readonly startSeconds: number; readonly endSeconds: number };
      readonly videoBitrate?: number;
      readonly crf?: number;
      readonly durationMode?: 'active' | 'composition';
      readonly busId?: string;
      readonly ownerRevision?: string;
      readonly verifiedFolderMedia?: boolean;
    }
  | {
      readonly kind: 'sample-frame';
      readonly bundle: ProjectDocumentBundle;
      readonly timeUs: number;
    }
  | {
      readonly kind: 'decode-look-audio';
      readonly inputUrl: string;
      readonly sourceInUs: number;
      readonly durationUs: number;
    }
  | { readonly kind: 'verify-export'; readonly inputUrl: string }
  | { readonly kind: 'probe-video'; readonly inputUrl: string };

interface HeadlessRenderBridge {
  request(): Promise<HeadlessRequest>;
  append(bytes: ArrayBuffer): Promise<void>;
  beginNativeAac(info: { sampleRate: number; bitrate: number; frames: number }): Promise<void>;
  beginNativeProres(info: {
    width: number;
    height: number;
    frameCount: number;
    rate: { num: number; den: number };
    durationUs: number;
    frames: number;
  }): Promise<void>;
  beginNativePngSequence(info: {
    width: number;
    height: number;
    frameCount: number;
    rate: { num: number; den: number };
    durationUs: number;
  }): Promise<void>;
  appendNativeAudio(bytes: ArrayBuffer): Promise<void>;
  finishNativeAac(): Promise<unknown>;
  finishNativePngSequence(): Promise<Record<string, unknown>>;
  finish(verification: unknown): Promise<void>;
  fail(message: string): Promise<void>;
}

const bridge = (window as Window & { readonly joyHeadlessRender?: HeadlessRenderBridge })
  .joyHeadlessRender;

async function run(transport: HeadlessRenderBridge): Promise<void> {
  try {
    const request = await transport.request();
    if (request.kind === 'decode-look-audio') {
      const response = await fetch(new URL(request.inputUrl, window.location.href));
      if (!response.ok) throw new Error('The verified Look audio input is unavailable.');
      const decoded = await decodeHeadlessLookAudio(await response.arrayBuffer(), {
        sourceInUs: request.sourceInUs,
        durationUs: request.durationUs,
      });
      await appendArrayBufferInChunks(decoded.bytes, transport.append);
      await transport.finish({
        format: decoded.format,
        sampleRate: decoded.sampleRate,
        channels: decoded.channels,
        frames: decoded.frames,
        firstSample: decoded.firstSample,
        bytes: decoded.bytes.byteLength,
      });
      return;
    }
    if (request.kind === 'verify-export' || request.kind === 'probe-video') {
      const verification = await verifyExistingMp4(
        new URL(request.inputUrl, window.location.href),
        new AbortController().signal,
        request.kind === 'probe-video'
          ? {
              maxDurationUs: 600_000_000,
              maxVideoTracks: 1,
              maxAudioTracks: 8,
              maxPixels: 33_554_432,
              requireH264: true,
            }
          : undefined,
      );
      await transport.finish(verification);
      return;
    }
    if (request.kind === 'sample-frame') {
      const { blob, width, height } = await renderHeadlessFrame({
        bundle: request.bundle,
        timeUs: request.timeUs,
        loadAsset: async (id, signal) => {
          const response = await fetch('/headless-asset/' + encodeURIComponent(id), { signal });
          return response.ok ? response.blob() : undefined;
        },
        signal: new AbortController().signal,
      });
      const bytes = await blob.arrayBuffer();
      await appendArrayBufferInChunks(bytes, transport.append);
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
      await transport.finish({ width, height, bytes: blob.size, sha256 });
      return;
    }
    if (request.preset === 'audio-bus') {
      if (
        request.range === undefined ||
        request.busId === undefined ||
        request.ownerRevision === undefined
      )
        throw new Error('The saved audio bus request is incomplete.');
      const audio = await renderHeadlessAudioBus({
        bundle: request.bundle,
        busId: request.busId,
        range: request.range,
        ownerRevision: request.ownerRevision,
        ...(request.verifiedFolderMedia === true ? { verifiedFolderMedia: true } : {}),
        loadAsset: async (id, signal) => {
          const response = await fetch('/headless-asset/' + encodeURIComponent(id), { signal });
          return response.ok ? response.blob() : undefined;
        },
        signal: new AbortController().signal,
      });
      await appendInterleavedPcm(audio.channels, transport.append, audio.frames);
      await transport.finish({
        format: 'f32le-interleaved',
        busId: audio.busId,
        sampleRate: audio.sampleRate,
        channels: 2,
        frames: audio.frames,
        durationUs: audio.durationUs,
        startUs: audio.startUs,
        endUs: audio.endUs,
        range: request.range,
        bytes: audio.frames * 8,
      });
      return;
    }
    let nativeUsed = false;
    const { blob, verification } = await renderHeadlessMp4({
      ...request,
      ...(request.preset === 'prores'
        ? {
            nativeProres: async (input: {
              width: number;
              height: number;
              frameCount: number;
              rate: { num: number; den: number };
              durationUs: number;
              audioFrames: number;
              channels: readonly Float32Array[];
              frame: (index: number) => Promise<Blob>;
            }) => {
              nativeUsed = true;
              const frames = input.audioFrames;
              await transport.beginNativeProres({
                width: input.width,
                height: input.height,
                frameCount: input.frameCount,
                rate: input.rate,
                durationUs: input.durationUs,
                frames,
              });
              await appendInterleavedPcm(input.channels, transport.appendNativeAudio, frames);
              for (let index = 0; index < input.frameCount; index += 1)
                await appendBlobInChunks(await input.frame(index), transport.append);
              return (await transport.finishNativeAac()) as Record<string, unknown>;
            },
          }
        : {}),
      ...(request.preset === 'png-sequence'
        ? {
            nativePngSequence: async (input: {
              width: number;
              height: number;
              frameCount: number;
              rate: { num: number; den: number };
              durationUs: number;
              frame: (index: number) => Promise<Blob>;
            }) => {
              nativeUsed = true;
              await transport.beginNativePngSequence({
                width: input.width,
                height: input.height,
                frameCount: input.frameCount,
                rate: input.rate,
                durationUs: input.durationUs,
              });
              for (let index = 0; index < input.frameCount; index += 1)
                await appendBlobInChunks(await input.frame(index), transport.append);
              return await transport.finishNativePngSequence();
            },
          }
        : {}),
      ...(request.nativeAac
        ? {
            prepareNativeAac: async (
              audio: { sampleRate: number; bitrate: number },
              frames: number,
            ) => {
              nativeUsed = true;
              await transport.beginNativeAac({
                sampleRate: audio.sampleRate,
                bitrate: audio.bitrate,
                frames,
              });
            },
            nativeAacMux: async (
              video: Blob,
              channels: readonly Float32Array[],
              _audio: { sampleRate: number; bitrate: number },
              frames: number,
            ) => {
              await appendBlobInChunks(video, transport.append);
              await appendInterleavedPcm(channels, transport.appendNativeAudio, frames);
              await transport.finishNativeAac();
              const response = await fetch('/headless-native-final.mp4');
              if (!response.ok) throw new Error('The native AAC output is unavailable.');
              return response.blob();
            },
          }
        : {}),
      loadAsset: async (id, signal) => {
        const response = await fetch('/headless-asset/' + encodeURIComponent(id), { signal });
        return response.ok ? response.blob() : undefined;
      },
      signal: new AbortController().signal,
    });
    if (!nativeUsed) {
      if (blob === undefined) throw new Error('The renderer returned no media.');
      await appendBlobInChunks(blob, transport.append);
    }
    await transport.finish(verification);
  } catch (error) {
    await transport.fail(error instanceof Error ? error.message : 'The offscreen renderer failed.');
  }
}

if (bridge !== undefined) void run(bridge);
