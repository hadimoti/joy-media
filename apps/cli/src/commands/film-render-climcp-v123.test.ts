import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { EMPTY_ARTIFACT_STORE } from '@joy-media/commands';
import {
  createProjectFolder,
  importProjectFolderAsset,
} from '@joy-media/project-persistence/desktop';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  EMPTY_WORKFLOW_GRAPH,
} from '@joy-media/project-schema';
import { browserRemuxArgs } from '@joy-media/export-core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ASS_CSS_FONT_SCALE,
  ASS_TOP_ANCHOR_LEADING_RATIO,
  buildAssSubtitleScript,
  composeFilmFrameAtIndex,
  decodeAudioFileWithFfmpeg,
  extractTextOverlayEvents,
  mixOfflineAudioRange,
  planFilmProgramAndRange,
  resolveOccludedTextEventIds,
} from './film-render-compositor.js';
import { executeFilmRenderPipeline } from './film-render-worker.js';
import {
  encodeDeterministicPng,
  renderSavedProjectArtifact,
} from '../mcp/headless-project-render.js';
import { filmTools } from './film-render-tools.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
function makeTempDir(prefix = 'joy-climcp-v123-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Generate a 48 kHz stereo 16-bit PCM WAV buffer with a pure sine wave at `freqHz` and `dbFs`. */
function buildStereoPcmS16Wav(
  freqHz: number,
  dbFs: number,
  durationSec: number,
  sampleRate = 48_000,
): Buffer {
  const frames = Math.round(durationSec * sampleRate);
  const dataBytes = frames * 4; // 2 channels * 2 bytes/sample
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  const amp = Math.pow(10, dbFs / 20);
  for (let i = 0; i < frames; i += 1) {
    const s = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amp;
    const pcm = Math.max(-32768, Math.min(32767, Math.round(s * 32767)));
    buf.writeInt16LE(pcm, 44 + i * 4);
    buf.writeInt16LE(pcm, 44 + i * 4 + 2);
  }
  return buf;
}

/** Exact single-frequency Goertzel / DFT magnitude (linear peak equivalent) on a mono buffer. */
function dftMagnitude(samples: Float32Array, freqHz: number, sampleRate: number): number {
  let re = 0;
  let im = 0;
  const n = samples.length;
  for (let i = 0; i < n; i += 1) {
    const phase = (2 * Math.PI * freqHz * i) / sampleRate;
    re += samples[i]! * Math.cos(phase);
    im -= samples[i]! * Math.sin(phase);
  }
  return (2 * Math.hypot(re, im)) / n;
}

function makeBundle(options: {
  readonly projectId: string;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly compDurationUs?: number;
  readonly clipDurationUs?: number;
}) {
  const width = options.width ?? 1080;
  const height = options.height ?? 1920;
  const fps = options.fps ?? 30;
  const compDurationUs = options.compDurationUs ?? 6_000_000;
  const clipDurationUs = options.clipDurationUs ?? 3_000_000;
  const created = createEmptyEditorProject({
    projectId: options.projectId,
    title: 'CLIMCP v123 Test',
    now: '2026-12-24T00:00:00Z',
    width,
    height,
    fps,
    durationUs: compDurationUs,
  });
  return {
    visual: created.visual,
    timeline: {
      schemaVersion: 0,
      id: options.projectId,
      rootCompositionId: created.visual.rootCompositionId,
      compositions: {
        [created.visual.rootCompositionId]: {
          id: created.visual.rootCompositionId,
          name: 'Root',
          width,
          height,
          durationUs: compDurationUs,
          frameRate: { num: fps, den: 1 },
          tracks: [
            {
              id: 'track-0',
              kind: 'video' as const,
              name: 'V1',
              order: 0,
              enabled: true,
              clips: [
                {
                  id: 'clip-v1',
                  kind: 'video' as const,
                  assetId: 'asset-video-placeholder',
                  startUs: 0,
                  durationUs: clipDurationUs,
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    },
    graph: EMPTY_WORKFLOW_GRAPH,
    artifacts: EMPTY_ARTIFACT_STORE,
    lookInstances: emptyLookInstancesDocument(options.projectId),
  };
}

describe('BUG-CLIMCP-v123 rendering, audio, Z-order, color tags & duration regressions', () => {
  it('BUG-CLIMCP-v123-01: decodes and sums 48 kHz stereo pcm_s16le WAV stems (220 Hz + 660 Hz) at 1.0x pitch and unity gain', async () => {
    const dir = makeTempDir();
    const wav1Path = join(dir, 'a1.wav');
    const wav2Path = join(dir, 'a2.wav');
    const wav1Bytes = buildStereoPcmS16Wav(220, -12, 1.0, 48_000);
    const wav2Bytes = buildStereoPcmS16Wav(660, -14, 1.0, 48_000);
    writeFileSync(wav1Path, wav1Bytes);
    writeFileSync(wav2Path, wav2Bytes);

    const decoded1 = await decodeAudioFileWithFfmpeg(wav1Path, 48_000);
    const decoded2 = await decodeAudioFileWithFfmpeg(wav2Path, 48_000);
    expect(decoded1).toBeDefined();
    expect(decoded2).toBeDefined();

    const base = makeBundle({
      projectId: 'audio-parity-1',
      width: 640,
      height: 360,
      fps: 30,
      compDurationUs: 2_000_000,
      clipDurationUs: 1_000_000,
    });
    const rootId = base.visual.rootCompositionId;
    const sha1 = createHash('sha256').update(wav1Bytes).digest('hex');
    const sha2 = createHash('sha256').update(wav2Bytes).digest('hex');
    const bundle = {
      ...base,
      visual: {
        ...base.visual,
        assets: {
          a1: {
            id: 'a1',
            kind: 'audio' as const,
            displayName: 'a1.wav',
            sha256: sha1,
            bytes: wav1Bytes.length,
          },
          a2: {
            id: 'a2',
            kind: 'audio' as const,
            displayName: 'a2.wav',
            sha256: sha2,
            bytes: wav2Bytes.length,
          },
        },
        compositions: {
          ...base.visual.compositions,
          [rootId]: {
            ...base.visual.compositions[rootId]!,
            tracks: [
              {
                id: 'track-1',
                kind: 'video' as const,
                family: 'audio' as const,
                name: 'A1',
                order: 1,
                enabled: true,
                locked: false,
                clips: [
                  {
                    id: 'c1',
                    kind: 'video' as const,
                    assetId: 'a1',
                    startUs: 0,
                    durationUs: 1_000_000,
                    sourceInUs: 0,
                  },
                ],
              },
              {
                id: 'track-a2',
                kind: 'video' as const,
                family: 'audio' as const,
                name: 'A2',
                order: 2,
                enabled: true,
                locked: false,
                clips: [
                  {
                    id: 'c2',
                    kind: 'video' as const,
                    assetId: 'a2',
                    startUs: 0,
                    durationUs: 1_000_000,
                    sourceInUs: 0,
                  },
                ],
              },
            ],
          },
        },
        audio: {
          clips: {
            c1: { gain: 1, pan: 0, mute: false, solo: false, fadeInUs: 0, fadeOutUs: 0 },
            c2: { gain: 1, pan: 0, mute: false, solo: false, fadeInUs: 0, fadeOutUs: 0 },
          },
          buses: [{ id: 'master', name: 'Master', gain: 1, pan: 0, mute: false }],
          effects: [],
        },
      },
    };
    const plan = planFilmProgramAndRange(bundle as never, { preset: 'master' });
    const mixed = mixOfflineAudioRange(
      bundle as never,
      {
        images: new Map(),
        sceneTextures: new Map(),
        audioStereo: new Map([
          ['a1', decoded1!],
          ['a2', decoded2!],
        ]),
      },
      plan,
    );

    const mono = new Float32Array(mixed.sampleCount);
    let sumSq = 0;
    for (let i = 0; i < mixed.sampleCount; i += 1) {
      const l = mixed.pcmInterleavedF32.readFloatLE(i * 8);
      const r = mixed.pcmInterleavedF32.readFloatLE(i * 8 + 4);
      expect(l).toBeCloseTo(r, 4);
      mono[i] = l;
      sumSq += l * l;
    }
    const rmsDb = 20 * Math.log10(Math.sqrt(sumSq / mono.length));
    const expectedAmp1 = Math.pow(10, -12 / 20);
    const expectedAmp2 = Math.pow(10, -14 / 20);
    const expectedRmsDb = 20 * Math.log10(Math.sqrt((expectedAmp1 ** 2 + expectedAmp2 ** 2) / 2));

    // Analytical peak of expectedAmp1 * sin(x) + expectedAmp2 * sin(3x) (1:3 harmonic opposition at pi/2).
    let theoreticalPeak = 0;
    for (let k = 0; k < 4096; k += 1) {
      const th = (2 * Math.PI * k) / 4096;
      theoreticalPeak = Math.max(
        theoreticalPeak,
        Math.abs(expectedAmp1 * Math.sin(th) + expectedAmp2 * Math.sin(3 * th)),
      );
    }
    expect(mixed.audioPeakDb).toBeLessThan(0);
    expect(mixed.audioPeakDb).toBeCloseTo(20 * Math.log10(theoreticalPeak), 1);
    expect(rmsDb).toBeCloseTo(expectedRmsDb, 1);

    const mag220 = dftMagnitude(mono, 220, 48_000);
    const mag440 = dftMagnitude(mono, 440, 48_000);
    const mag660 = dftMagnitude(mono, 660, 48_000);
    const mag1320 = dftMagnitude(mono, 1320, 48_000);
    const mag2200 = dftMagnitude(mono, 2200, 48_000);

    expect(mag220).toBeCloseTo(expectedAmp1, 3);
    expect(mag660).toBeCloseTo(expectedAmp2, 3);
    expect(mag440).toBeLessThan(0.001);
    expect(mag1320).toBeLessThan(0.001);
    expect(mag2200).toBeLessThan(0.001);

    // Missing PCM for a backed audio asset must fail loudly instead of emitting a 440 Hz sine wave.
    expect(() =>
      mixOfflineAudioRange(
        bundle as never,
        { images: new Map(), sceneTextures: new Map(), audioStereo: new Map() },
        plan,
      ),
    ).toThrow(/MEDIA_AUDIO_PCM_MISSING/);
  });

  it('BUG-CLIMCP-v123-01 (folder pipeline): materializes and decodes WAV originals inside .joyproj folders', async () => {
    const dir = makeTempDir();
    const projectDir = join(dir, 'projects');
    mkdirSync(projectDir, { recursive: true });
    const wavBytes = buildStereoPcmS16Wav(220, -12, 1.0, 48_000);
    const wavPath = join(dir, 'tone-220.wav');
    writeFileSync(wavPath, wavBytes);

    const created = await createProjectFolder(projectDir, 'Folder Audio', 'proj-folder-audio');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const imported = await importProjectFolderAsset(created.value, {
      id: 'wav-1',
      kind: 'audio',
      displayName: 'tone-220.wav',
      path: wavPath,
      mimeType: 'audio/wav',
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    const wavSha = imported.value.sha256;
    await created.value.close();

    const base = makeBundle({
      projectId: 'proj-folder-audio',
      width: 320,
      height: 180,
      fps: 30,
      compDurationUs: 1_000_000,
      clipDurationUs: 1_000_000,
    });
    const rootId = base.visual.rootCompositionId;
    const bundle = {
      ...base,
      visual: {
        ...base.visual,
        assets: {
          'wav-1': {
            id: 'wav-1',
            kind: 'audio' as const,
            displayName: 'tone-220.wav',
            sha256: wavSha,
            bytes: wavBytes.length,
          },
        },
        compositions: {
          ...base.visual.compositions,
          [rootId]: {
            ...base.visual.compositions[rootId]!,
            tracks: [
              {
                id: 'track-a1',
                kind: 'video' as const,
                family: 'audio' as const,
                name: 'A1',
                order: 0,
                enabled: true,
                locked: false,
                clips: [
                  {
                    id: 'clip-a1',
                    kind: 'video' as const,
                    assetId: 'wav-1',
                    startUs: 0,
                    durationUs: 1_000_000,
                    sourceInUs: 0,
                  },
                ],
              },
            ],
          },
        },
        audio: {
          clips: {
            'clip-a1': { gain: 1, pan: 0, mute: false, solo: false, fadeInUs: 0, fadeOutUs: 0 },
          },
          buses: [{ id: 'master', name: 'Master', gain: 1, pan: 0, mute: false }],
          effects: [],
        },
      },
    };
    const outMp4 = join(dir, 'folder-audio-master.mp4');
    const qcBase = join(dir, 'qc-folder-audio');
    const result = await executeFilmRenderPipeline({
      runId: 'workprint-1234567890ab',
      projectId: 'proj-folder-audio',
      expectedRevision: 'rev-1',
      preset: 'master',
      quality: 'high',
      outputPath: outMp4,
      artifactsDir: qcBase,
      artifactPrefix: 'fa',
      projectFolderRoot: created.value.root,
      deadlineMs: 60_000,
      bundle: bundle as never,
    });

    const { stdout } = await execFileAsync(
      filmTools().ffmpeg,
      [
        '-v',
        'error',
        '-i',
        result.outputPath,
        '-vn',
        '-f',
        'f32le',
        '-ac',
        '1',
        '-ar',
        '48000',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 },
    );
    const mono = new Float32Array(Math.floor(stdout.byteLength / 4));
    for (let i = 0; i < mono.length; i += 1) mono[i] = stdout.readFloatLE(i * 4);
    expect(dftMagnitude(mono, 220, 48_000)).toBeGreaterThan(0.15);
    expect(dftMagnitude(mono, 440, 48_000)).toBeLessThan(0.02);
    expect(result.audioPeakDb).toBeLessThan(0);
  });

  it('BUG-CLIMCP-v123-02 & 04 & 15: renders full-res 1080x1920@30fps MP4 with audio & bt709 tags, non-blank PNG, no opaque text plates, and active extent by default', async () => {
    const dir = makeTempDir();
    const base = makeBundle({
      projectId: 'parity-1080p',
      width: 1080,
      height: 1920,
      fps: 30,
      compDurationUs: 6_000_000,
      clipDurationUs: 1_000_000,
    });
    const rootId = base.visual.rootCompositionId;
    const bundle = {
      ...base,
      visual: {
        ...base.visual,
        compositions: {
          ...base.visual.compositions,
          [rootId]: {
            ...base.visual.compositions[rootId]!,
            tracks: [
              {
                id: 'track-text',
                kind: 'video' as const,
                family: 'visual' as const,
                name: 'Text',
                order: 0,
                enabled: true,
                locked: false,
                clips: [
                  {
                    id: 'clip-t1',
                    kind: 'video' as const,
                    assetId: 'none',
                    startUs: 0,
                    durationUs: 1_000_000,
                    sourceInUs: 0,
                  },
                ],
              },
            ],
          },
        },
        visualObjects: {
          'title-1': {
            id: 'title-1',
            kind: 'text' as const,
            transform: { x: 540, y: 400, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1 },
            text: 'STILLNESS',
            textStyle: {
              fontFamily: 'Inter Variable',
              fontSizePx: 72,
              fontWeight: 700,
              italic: false,
              lineHeight: 1.2,
              tracking: 0,
              direction: 'ltr' as const,
              align: 'center' as const,
              fill: { kind: 'solid' as const, color: '#FFFFFF' },
              blendMode: 'normal' as const,
              opacity: 1,
            },
          },
        },
        pluginData: { 'joy.clipObjects': { 'clip-t1': 'title-1' } },
      },
    };

    // BUG-CLIMCP-v123-15: default durationMode trims to active 1.0s clip extent; 'composition' keeps 6.0s.
    const activePlan = planFilmProgramAndRange(bundle as never, { preset: 'master' });
    const compPlan = planFilmProgramAndRange(bundle as never, {
      preset: 'master',
      durationMode: 'composition',
    });
    expect(activePlan.durationUs).toBe(1_000_000);
    expect(activePlan.frameCount).toBe(30);
    expect(compPlan.durationUs).toBe(6_000_000);
    expect(compPlan.frameCount).toBe(180);

    // BUG-CLIMCP-v123-04: no opaque plate box in ASS style or software RGBA canvas.
    const events = extractTextOverlayEvents(bundle as never, activePlan);
    const ass = buildAssSubtitleScript(activePlan, events);
    expect(ass).toContain(',1,0,0,5,16,16,16,178');
    expect(ass).not.toContain('&HB0121216');
    expect(ass).not.toContain(',3,6,0,5,');
    const preAssFrame = composeFilmFrameAtIndex(
      bundle as never,
      activePlan,
      { images: new Map(), audioStereo: new Map(), sceneTextures: new Map() },
      events,
      0,
    );
    const centerOff = (400 * 1080 + 540) * 4;
    expect(preAssFrame.rgba[centerOff]).toBe(0);
    expect(preAssFrame.rgba[centerOff + 1]).toBe(0);
    expect(preAssFrame.rgba[centerOff + 2]).toBe(0);

    // BUG-CLIMCP-v123-02: headless-mp4 produces full 1080x1920@30fps H.264/AAC MP4 with bt709 tags.
    const mp4Path = join(dir, 'headless.mp4');
    const mp4Receipt = await renderSavedProjectArtifact({
      project: bundle.visual as never,
      bundle: bundle as never,
      projectId: 'parity-1080p',
      revision: 'rev-1',
      preset: 'headless-mp4',
      format: 'mp4',
      outputPath: mp4Path,
    });
    expect(mp4Receipt.width).toBe(1080);
    expect(mp4Receipt.height).toBe(1920);
    expect(mp4Receipt.frameCount).toBe(30);
    const { stdout: probeJson } = await execFileAsync(filmTools().ffprobe, [
      '-v',
      'error',
      '-show_streams',
      '-of',
      'json',
      mp4Path,
    ]);
    const streams = (JSON.parse(probeJson) as { streams: Array<Record<string, unknown>> }).streams;
    const video = streams.find((s) => s.codec_type === 'video');
    const audio = streams.find((s) => s.codec_type === 'audio');
    expect(video?.width).toBe(1080);
    expect(video?.height).toBe(1920);
    expect(video?.r_frame_rate).toBe('30/1');
    expect(video?.color_space).toBe('bt709');
    expect(video?.color_primaries).toBe('bt709');
    expect(video?.color_transfer).toBe('bt709');
    expect(audio?.codec_name).toBe('aac');

    // BUG-CLIMCP-v123-02: headless-png produces full 1080x1920 PNG with actual rendered text pixels.
    const pngPath = join(dir, 'headless.png');
    const pngReceipt = await renderSavedProjectArtifact({
      project: bundle.visual as never,
      bundle: bundle as never,
      projectId: 'parity-1080p',
      revision: 'rev-1',
      preset: 'headless-png',
      format: 'png',
      timeUs: 500_000,
      outputPath: pngPath,
    });
    expect(pngReceipt.width).toBe(1080);
    expect(pngReceipt.height).toBe(1920);
    const { stdout: decodedPng } = await execFileAsync(
      filmTools().ffmpeg,
      ['-v', 'error', '-i', pngPath, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 },
    );
    let brightPixels = 0;
    for (let i = 0; i < decodedPng.byteLength; i += 4) {
      if (decodedPng[i]! > 200 && decodedPng[i + 1]! > 200 && decodedPng[i + 2]! > 200) {
        brightPixels += 1;
      }
    }
    expect(brightPixels).toBeGreaterThan(200);
  }, 60_000);

  it('BUG-CLIMCP-v123-05: composites higher visual tracks above lower text tracks (V2 PNG occludes V1 text)', async () => {
    const dir = makeTempDir();
    const redRgba = Buffer.alloc(320 * 180 * 4);
    for (let p = 0; p < 320 * 180; p += 1) {
      redRgba[p * 4] = 255;
      redRgba[p * 4 + 3] = 255;
    }
    const redPng = encodeDeterministicPng(320, 180, redRgba);
    const redPath = join(dir, 'red.png');
    writeFileSync(redPath, redPng);
    const redSha = createHash('sha256').update(redPng).digest('hex');

    const projectDir = join(dir, 'projects');
    mkdirSync(projectDir, { recursive: true });
    const created = await createProjectFolder(projectDir, 'Z-Order Parity', 'zorder-parity');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const imported = await importProjectFolderAsset(created.value, {
      id: 'red-img',
      kind: 'image',
      displayName: 'red.png',
      path: redPath,
      mimeType: 'image/png',
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    await created.value.close();

    const base = makeBundle({
      projectId: 'zorder-parity',
      width: 320,
      height: 180,
      fps: 30,
      compDurationUs: 1_000_000,
      clipDurationUs: 1_000_000,
    });
    const rootId = base.visual.rootCompositionId;
    const bundle = {
      ...base,
      visual: {
        ...base.visual,
        assets: {
          'red-img': {
            id: 'red-img',
            kind: 'image' as const,
            displayName: 'red.png',
            sha256: redSha,
            bytes: redPng.length,
            descriptor: { mimeType: 'image/png', width: 320, height: 180 },
          },
        },
        compositions: {
          ...base.visual.compositions,
          [rootId]: {
            ...base.visual.compositions[rootId]!,
            tracks: [
              {
                id: 'track-text-low',
                kind: 'video' as const,
                family: 'visual' as const,
                name: 'Text Low',
                order: 0,
                enabled: true,
                locked: false,
                clips: [
                  {
                    id: 'clip-t-low',
                    kind: 'video' as const,
                    assetId: 'none',
                    startUs: 0,
                    durationUs: 1_000_000,
                    sourceInUs: 0,
                  },
                ],
              },
              {
                id: 'track-v2-overlay',
                kind: 'video' as const,
                family: 'visual' as const,
                name: 'V2 Overlay',
                order: 2,
                enabled: true,
                locked: false,
                clips: [
                  {
                    id: 'clip-red',
                    kind: 'video' as const,
                    assetId: 'red-img',
                    startUs: 0,
                    durationUs: 1_000_000,
                    sourceInUs: 0,
                  },
                ],
              },
            ],
          },
        },
        visualObjects: {
          'text-low': {
            id: 'text-low',
            kind: 'text' as const,
            transform: { x: 160, y: 90, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1 },
            text: 'HIDDEN',
            textStyle: {
              fontFamily: 'Inter Variable',
              fontSizePx: 64,
              fontWeight: 700,
              italic: false,
              lineHeight: 1.2,
              tracking: 0,
              direction: 'ltr' as const,
              align: 'center' as const,
              fill: { kind: 'solid' as const, color: '#FFFFFF' },
              blendMode: 'normal' as const,
              opacity: 1,
            },
          },
        },
        pluginData: { 'joy.clipObjects': { 'clip-t-low': 'text-low' } },
      },
    };
    const plan = planFilmProgramAndRange(bundle as never, {
      preset: 'master',
      width: 320,
      height: 180,
    });
    const textEvents = extractTextOverlayEvents(bundle as never, plan);
    expect(resolveOccludedTextEventIds(bundle as never, plan, textEvents).has('text-low')).toBe(
      true,
    );

    const outMp4 = join(dir, 'zorder.mp4');
    const result = await executeFilmRenderPipeline({
      runId: 'workprint-abcdef123456',
      projectId: 'zorder-parity',
      expectedRevision: 'rev-1',
      preset: 'master',
      quality: 'high',
      width: 320,
      height: 180,
      outputPath: outMp4,
      artifactsDir: join(dir, 'qc-zorder'),
      artifactPrefix: 'z',
      projectFolderRoot: created.value.root,
      deadlineMs: 60_000,
      bundle: bundle as never,
    });
    const { stdout: frameRaw } = await execFileAsync(
      filmTools().ffmpeg,
      [
        '-v',
        'error',
        '-i',
        result.outputPath,
        '-frames:v',
        '1',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 },
    );
    // Every pixel in the center text region must be red (no white text bleeding over V2 overlay).
    let whitePixels = 0;
    for (let y = 60; y < 120; y += 1) {
      for (let x = 80; x < 240; x += 1) {
        const off = (y * 320 + x) * 4;
        if (frameRaw[off + 1]! > 120 && frameRaw[off + 2]! > 120) whitePixels += 1;
      }
    }
    expect(whitePixels).toBe(0);
    // Sanity check red channel dominates.
    const center = (90 * 320 + 160) * 4;
    expect(frameRaw[center]!).toBeGreaterThan(200);
  }, 60_000);

  it('BUG-CLIMCP-v123-06: export-core browserRemuxArgs honors explicit crf when videoBitrate is omitted', () => {
    const args = browserRemuxArgs(
      'in.mp4',
      'out.mp4',
      30,
      30,
      true,
      undefined,
      undefined,
      48_000,
      'h264',
      'software',
      { num: 30, den: 1 },
      22,
    );
    const crfIdx = args.indexOf('-crf');
    expect(crfIdx).toBeGreaterThanOrEqual(0);
    expect(args[crfIdx + 1]).toBe('22');
  });

  it('BUG-P11-CLI-01: aligns libass text anchor, top-leading, and CSS-em glyph scale within <= 4 px of Pixi/Mediabunny', async () => {
    const dir = makeTempDir('joy-p11-cli01-');
    const base = makeBundle({
      projectId: 'p11-text-parity',
      width: 1080,
      height: 1920,
      fps: 30,
      compDurationUs: 2_000_000,
      clipDurationUs: 1_000_000,
    });
    const rootId = base.visual.rootCompositionId;
    const bundle = {
      ...base,
      visual: {
        ...base.visual,
        compositions: {
          ...base.visual.compositions,
          [rootId]: {
            ...base.visual.compositions[rootId]!,
            tracks: [
              {
                id: 'track-text',
                kind: 'video' as const,
                family: 'visual' as const,
                name: 'Text',
                order: 1,
                enabled: true,
                locked: false,
                clips: [
                  {
                    id: 'clip-hw',
                    kind: 'video' as const,
                    assetId: 'joy.text:highlight-word',
                    startUs: 0,
                    durationUs: 1_000_000,
                    sourceInUs: 0,
                  },
                ],
              },
            ],
          },
        },
        visualObjects: {
          'text-hw': {
            id: 'text-hw',
            kind: 'text' as const,
            transform: { x: 540, y: 384, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1 },
            text: 'A red result\ncan leave.',
            textDocument: {
              blocks: [
                {
                  id: 'b0',
                  runs: [
                    { text: 'A red ' },
                    { text: 'result', style: { highlightColor: '#EA3943' } },
                    { text: '\ncan leave.' },
                  ],
                },
              ],
            },
            textStyle: {
              fontFamily: 'Inter Variable',
              fontSizePx: 68,
              fontWeight: 750,
              italic: false,
              lineHeight: 1.2,
              tracking: 0,
              direction: 'ltr' as const,
              align: 'center' as const,
              fill: { kind: 'solid' as const, color: '#FFFFFF' },
              blendMode: 'normal' as const,
              opacity: 1,
            },
          },
        },
        pluginData: { 'joy.clipObjects': { 'clip-hw': 'text-hw' } },
      },
    };
    const plan = planFilmProgramAndRange(bundle as never, { preset: 'master' });
    const events = extractTextOverlayEvents(bundle as never, plan);
    expect(events).toHaveLength(1);
    expect(events[0]?.assAlignment).toBe(8);
    expect(events[0]?.verticalAnchor).toBe('top');
    expect(events[0]?.xCenterPx).toBe(540);
    expect(events[0]?.yCenterPx).toBe(384);

    const ass = buildAssSubtitleScript(plan, events, { staticZeroBased: true })!;
    const expectedFs = Math.round(68 * ASS_CSS_FONT_SCALE);
    const expectedPosY = Math.round(384 + 68 * ASS_TOP_ANCHOR_LEADING_RATIO);
    expect(ass).toContain(`\\an8\\pos(540,${expectedPosY})\\fs${expectedFs}`);

    const assPath = join(dir, 'parity.ass');
    writeFileSync(assPath, ass, 'utf8');
    const { stdout: raw } = await execFileAsync(
      filmTools().ffmpeg,
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=1080x1920:d=0.1:r=10,format=rgba',
        '-vf',
        'ass=parity.ass',
        '-frames:v',
        '1',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        'pipe:1',
      ],
      { cwd: dir, encoding: 'buffer', maxBuffer: 20 * 1024 * 1024 },
    );
    let minY = 1920;
    let maxY = -1;
    let redPx = 0;
    for (let py = 0; py < 1920; py += 1) {
      for (let px = 0; px < 1080; px += 1) {
        const o = (py * 1080 + px) * 4;
        const r = raw[o]!;
        const g = raw[o + 1]!;
        const b = raw[o + 2]!;
        if (r > 40 || g > 40 || b > 40) {
          if (py < minY) minY = py;
          if (py > maxY) maxY = py;
          if (r > 150 && g < 100 && b < 100) redPx += 1;
        }
      }
    }
    const cy = (minY + maxY) / 2;
    // Matches Mediabunny/Pixi ground truth (Y = 402..531, cy = 466.5) within <= 4 px.
    // Windows DirectWrite falls back to Arial Bold (~3701 red px); Linux fontconfig falls back to DejaVu/Liberation Sans (~2676 red px).
    expect(Math.abs(minY - 402)).toBeLessThanOrEqual(4);
    expect(Math.abs(maxY - 531)).toBeLessThanOrEqual(4);
    expect(Math.abs(cy - 466.5)).toBeLessThanOrEqual(4);
    const minExpectedRedPx = process.platform === 'win32' ? 3300 : 2400;
    expect(redPx).toBeGreaterThanOrEqual(minExpectedRedPx);
    expect(redPx).toBeLessThanOrEqual(4100);
  });

  it('CLI-V123-04: skips orphaned html-scene visualObjects with no timeline clip binding during composition', () => {
    const base = makeBundle({
      projectId: 'orphan-html-skip',
      width: 320,
      height: 180,
      fps: 30,
      compDurationUs: 4_000_000,
      clipDurationUs: 4_000_000,
    });
    const rootId = base.visual.rootCompositionId;
    const bundle = {
      ...base,
      visual: {
        ...base.visual,
        compositions: {
          ...base.visual.compositions,
          [rootId]: {
            ...base.visual.compositions[rootId]!,
            tracks: [],
          },
        },
        visualObjects: {
          'orphan-html-1': {
            id: 'orphan-html-1',
            kind: 'html-scene' as const,
            agentSceneId: 'removed-scene',
            transform: {
              x: 40,
              y: 40,
              scaleX: 1,
              scaleY: 1,
              rotationDeg: 0,
              opacity: 1,
              crop: { left: 0, top: 0, right: 0, bottom: 0 },
            },
          },
        },
      },
      timeline: {
        ...base.timeline,
        compositions: {
          ...base.timeline.compositions,
          [rootId]: {
            ...base.timeline.compositions[rootId]!,
            tracks: [],
          },
        },
      },
    };
    const plan = planFilmProgramAndRange(bundle as never, { preset: 'master' });
    const frame = composeFilmFrameAtIndex(
      bundle as never,
      plan,
      { images: new Map(), sceneTextures: new Map(), audioStereo: new Map() },
      [],
      15, // 0.5s — previously inside the bogus 0..4s fallback window
    );
    // Expect pure black canvas (no ghost indigo/dark-slate overlay rectangle drawn).
    let nonBlackPixels = 0;
    for (let i = 0; i < frame.rgba.length; i += 4) {
      if (frame.rgba[i]! > 0 || frame.rgba[i + 1]! > 0 || frame.rgba[i + 2]! > 0) {
        nonBlackPixels += 1;
      }
    }
    expect(nonBlackPixels).toBe(0);
  });
});
