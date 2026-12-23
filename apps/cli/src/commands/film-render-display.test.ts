import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, delimiter, isAbsolute, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect, vi } from 'vitest';
import * as processTree from '@joy-media/joy-agent-engine/node';
import {
  createProjectFolder,
  importProjectFolderAsset,
} from '@joy-media/project-persistence/desktop';
import {
  canonicalBindingKey,
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  type PropertyBindingV2,
} from '@joy-media/project-schema';
import { filmTools, resolveFilmTools } from './film-render-tools.js';
import { compileStockMediaInsert } from './edit-cmd.js';
import { FolderFilmMedia, reverseWindowFrames } from './film-render-folder-media.js';
import {
  buildAssSubtitleScript,
  composeFilmFrameAtIndex,
  planFilmProgramAndRange,
  extractTextOverlayEvents,
} from './film-render-compositor.js';

it('requires an absolute co-installed encoder and probe outside the working directory', () => {
  const { ffmpeg, ffprobe } = filmTools();
  expect(isAbsolute(ffmpeg) && isAbsolute(ffprobe)).toBe(true);
  expect(dirname(ffmpeg)).toBe(dirname(ffprobe));
  expect(() => resolveFilmTools(['.', dirname(ffmpeg)].join(delimiter), dirname(ffmpeg))).toThrow(
    'MEDIA_TOOLS_UNAVAILABLE',
  );
});

it('bounds large reverse windows before RGBA expansion', () => {
  expect(reverseWindowFrames(1920, 1080, true)).toBe(32);
  expect(reverseWindowFrames(3840, 2160, true)).toBe(8);
  expect(reverseWindowFrames(3840, 2160, false)).toBe(3);
});

it('decodes 30 full-HD reverse samples in one window from a visual-only clip', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-reverse-'));
  const projectId = 'reverse';
  const opened = await createProjectFolder(root, 'Reverse', projectId);
  if (!opened.ok) throw new Error(opened.message);
  let media: FolderFilmMedia | undefined;
  const spawn = vi.spyOn(processTree, 'spawnManagedTreeProcess');
  try {
    const path = join(root, 'source.mp4');
    execFileSync(
      filmTools().ffmpeg,
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=black:s=1920x1080:r=30:d=1,drawbox=color=white:t=fill:enable=gte(n\\,15)',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        path,
      ],
      { windowsHide: true },
    );
    const imported = await importProjectFolderAsset(opened.value, {
      id: 'source',
      kind: 'video',
      displayName: 'movie',
      path,
      mimeType: 'video/mp4',
    });
    if (!imported.ok) throw new Error(imported.message);
    const bundle = {
      ...createEmptyEditorProject({
        projectId,
        title: projectId,
        now: '2026-01-01T00:00:00Z',
        width: 1920,
        height: 1080,
        fps: 30,
        durationUs: 1_000_000,
      }),
      lookInstances: emptyLookInstancesDocument(projectId),
    };
    const placed = compileStockMediaInsert(
      { projectId, revision: 'seed', bundle },
      {
        asset: {
          id: 'source',
          kind: 'video',
          displayName: 'movie',
          sha256: imported.value.sha256,
          bytes: imported.value.bytes,
          descriptor: { width: 1920, height: 1080, durationUs: 1_000_000, mimeType: 'video/mp4' },
        },
        clipId: 'reverse-clip',
        durationUs: 1_000_000,
      },
    ).bundle;
    const visual = placed.visual,
      comp = visual.compositions[visual.rootCompositionId]!;
    const tracks = comp.tracks.map((track) => ({
      ...track,
      clips: track.clips.map((clip) => ({ ...clip, sourceInUs: 966667, reversed: true })),
    }));
    const retimed = {
      ...bundle,
      visual: { ...visual, compositions: { [comp.id]: { ...comp, tracks } } },
    };
    const plan = planFilmProgramAndRange(retimed, {
      preset: 'master',
      quality: 'high',
      width: 1920,
      height: 1080,
    });
    media = new FolderFilmMedia(opened.value, retimed, root, plan, new AbortController().signal);
    for (let n = 0; n < 30; n++) {
      const frame = (await media.frame(n)).clips.get('reverse-clip')!;
      expect(frame.rgba.byteLength).toBe(1920 * 1080 * 4);
      expect(frame.rgba[0]! > 220).toBe(n < 15);
    }
    expect(spawn.mock.calls.filter(([cmd]) => cmd === filmTools().ffmpeg)).toHaveLength(1);
  } finally {
    spawn.mockRestore();
    if (media) await media.close();
    else await opened.value.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it('keeps text event times relative to the excerpt', () => {
  const projectId = 'text-excerpt';
  const project = createEmptyEditorProject({
    projectId,
    title: projectId,
    now: '2026-01-01T00:00:00Z',
    width: 320,
    height: 180,
    fps: 30,
    durationUs: 5_000_000,
  });
  const bundle = {
    ...project,
    visual: {
      ...project.visual,
      visualObjects: {
        label: {
          id: 'label',
          kind: 'text' as const,
          text: 'excerpt',
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      },
    },
    lookInstances: emptyLookInstancesDocument(projectId),
  };
  const plan = planFilmProgramAndRange(bundle, {
    preset: 'workprint',
    quality: 'standard',
    startSec: 2,
    endSec: 3,
    strictRange: true,
  });
  expect(extractTextOverlayEvents(bundle, plan)[0]).toMatchObject({ startUs: 0, endUs: 1_000_000 });
});

it('renders rotated anamorphic video using display dimensions instead of coded dimensions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-display-'));
  const projectId = 'orientation';
  const opened = await createProjectFolder(root, 'Display', projectId);
  if (!opened.ok) throw new Error(opened.message);
  let media: FolderFilmMedia | undefined;
  try {
    const path = join(root, 'portrait.mp4'),
      coded = join(root, 'coded.mp4');
    const { ffmpeg } = filmTools();
    execFileSync(
      ffmpeg,
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=red:s=96x64:r=10:d=1',
        '-vf',
        'setsar=2/1',
        '-c:v',
        'libx264',
        coded,
      ],
      { windowsHide: true },
    );
    const cover = join(root, 'art.jpg');
    execFileSync(
      ffmpeg,
      ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=32x32', '-frames:v', '1', cover],
      { windowsHide: true },
    );
    const rotate = execFileSync(ffmpeg, ['-hide_banner', '-h', 'full'], {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 8_000_000,
    }).includes('-display_rotation');
    execFileSync(
      ffmpeg,
      [
        '-v',
        'error',
        ...(rotate ? ['-display_rotation:v:0', '90'] : []),
        '-i',
        coded,
        '-i',
        cover,
        '-map',
        '0:v:0',
        '-map',
        '1:v:0',
        '-c',
        'copy',
        '-disposition:v:1',
        'attached_pic',
        ...(!rotate ? ['-metadata:s:v:0', 'rotate=90'] : []),
        path,
      ],
      { windowsHide: true },
    );
    const imported = await importProjectFolderAsset(opened.value, {
      id: 'portrait',
      kind: 'video',
      displayName: 'portrait',
      path,
      mimeType: 'video/mp4',
    });
    if (!imported.ok) throw new Error(imported.message);
    const bundle = {
      ...createEmptyEditorProject({
        projectId,
        title: projectId,
        now: '2026-01-01T00:00:00Z',
        width: 320,
        height: 180,
        fps: 30,
        durationUs: 1_000_000,
      }),
      lookInstances: emptyLookInstancesDocument(projectId),
    };
    const placed = compileStockMediaInsert(
      { projectId, revision: 'seed', bundle },
      {
        asset: {
          id: 'portrait',
          kind: 'video',
          displayName: 'portrait',
          sha256: imported.value.sha256,
          bytes: imported.value.bytes,
          descriptor: { width: 96, height: 64, durationUs: 1_000_000, mimeType: 'video/mp4' },
        },
        clipId: 'portrait-clip',
        durationUs: 1_000_000,
      },
    ).bundle;
    const plan = planFilmProgramAndRange(placed, {
      preset: 'workprint',
      quality: 'standard',
      width: 320,
      height: 180,
    });
    media = new FolderFilmMedia(opened.value, placed, root, plan, new AbortController().signal);
    const frames = await media.frame(0);
    expect(() =>
      composeFilmFrameAtIndex(
        placed,
        plan,
        {
          images: new Map(),
          audioStereo: new Map(),
          sceneTextures: new Map(),
          requiresFolderFrames: true,
        },
        [],
        0,
      ),
    ).toThrow('MEDIA_FOLDER_FRAMES_REQUIRED');
    expect(frames.clips.get('portrait-clip')).toMatchObject({ sourceWidth: 64, sourceHeight: 192 });
    const pixels = composeFilmFrameAtIndex(
      placed,
      plan,
      { images: new Map(), audioStereo: new Map(), sceneTextures: new Map() },
      [],
      0,
      frames,
    ).rgba;
    const red = (x: number) => pixels[(90 * 320 + x) * 4]!;
    expect(red(129)).toBeLessThan(12);
    expect(red(131)).toBeGreaterThan(220);
    expect(red(188)).toBeGreaterThan(220);
    expect(red(191)).toBeLessThan(12);
  } finally {
    if (media) await media.close();
    else await opened.value.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it('emits ASS opacity alpha and transition tags and ramps decoded text brightness across frames', () => {
  const projectId = 'text-opacity-anim';
  const project = createEmptyEditorProject({
    projectId,
    title: projectId,
    now: '2026-01-01T00:00:00Z',
    width: 320,
    height: 180,
    fps: 30,
    durationUs: 1_000_000,
  });
  const animBinding: PropertyBindingV2 = {
    ownerKind: 'visual-object',
    ownerId: 'c8-fa-animated',
    propertyId: 'opacity',
    timeDomain: 'composition',
  };
  const bundle = {
    ...project,
    visual: {
      ...project.visual,
      visualObjects: {
        'c8-fa-animated': {
          id: 'c8-fa-animated',
          kind: 'text' as const,
          text: 'JOY FADE TEST',
          transform: {
            x: 160,
            y: 90,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 0.25,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
        'static-dim': {
          id: 'static-dim',
          kind: 'text' as const,
          text: 'STATIC',
          transform: {
            x: 160,
            y: 30,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 0.5,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      },
      propertyAnimations: {
        [canonicalBindingKey(animBinding)]: {
          binding: animBinding,
          value: {
            kind: 'scalar' as const,
            curve: {
              keyframes: [
                { timeUs: 0, value: 0.25, interpolation: 'linear' as const },
                { timeUs: 1_000_000, value: 1.0, interpolation: 'linear' as const },
              ],
            },
          },
        },
      },
    },
    lookInstances: emptyLookInstancesDocument(projectId),
  };

  const plan = planFilmProgramAndRange(bundle, {
    preset: 'workprint',
    quality: 'standard',
    width: 320,
    height: 180,
  });
  const events = extractTextOverlayEvents(bundle, plan);
  const animatedEv = events.find((e) => e.id === 'c8-fa-animated');
  const staticEv = events.find((e) => e.id === 'static-dim');
  expect(animatedEv?.initialOpacity).toBeCloseTo(0.25, 4);
  expect(animatedEv?.opacitySegments).toEqual([{ startMs: 0, endMs: 1000, targetOpacity: 1 }]);
  expect(staticEv?.initialOpacity).toBeCloseTo(0.5, 4);
  expect(staticEv?.opacitySegments).toBeUndefined();

  const ass = buildAssSubtitleScript(plan, events);
  expect(ass).toBeDefined();
  expect(ass).toContain('\\alpha&HBF&\\t(0,1000,\\alpha&H00&)');
  expect(ass).toContain('\\alpha&H80&');

  // Render the animated event alone through ffmpeg+libass and verify decoded frames actually ramp brightness.
  const animatedOnlyAss = buildAssSubtitleScript(plan, [animatedEv!])!;
  const root = mkdtempSync(join(tmpdir(), 'joy-ass-opacity-'));
  try {
    writeFileSync(join(root, 'overlay.ass'), animatedOnlyAss, 'utf8');
    const raw = execFileSync(
      filmTools().ffmpeg,
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=black:s=320x180:r=30:d=1',
        '-vf',
        'ass=overlay.ass',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        'pipe:1',
      ],
      { cwd: root, windowsHide: true, maxBuffer: 320 * 180 * 4 * 40 },
    );
    const frameBytes = 320 * 180 * 4;
    expect(raw.byteLength).toBeGreaterThanOrEqual(frameBytes * 29);

    const frameStats = (frameIndex: number) => {
      const start = frameIndex * frameBytes;
      let maxLuma = 0;
      let brightPixels = 0;
      let totalLuma = 0;
      for (let off = start; off < start + frameBytes; off += 4) {
        const luma = raw[off]!;
        if (luma > maxLuma) maxLuma = luma;
        if (luma >= 150) brightPixels += 1;
        totalLuma += luma;
      }
      return { maxLuma, brightPixels, totalLuma };
    };

    const early = frameStats(1);
    const mid = frameStats(15);
    const late = frameStats(28);
    expect(early.maxLuma).toBeGreaterThan(20);
    expect(early.maxLuma).toBeLessThan(120);
    expect(mid.maxLuma).toBeGreaterThan(early.maxLuma + 40);
    expect(late.maxLuma).toBeGreaterThan(200);
    expect(late.brightPixels).toBeGreaterThan(early.brightPixels + 200);
    expect(late.totalLuma).toBeGreaterThan(early.totalLuma * 2.5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
