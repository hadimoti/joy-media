import { describe, expect, it } from 'vitest';
import {
  createEmptyEditorProject,
  createIdentityColorGrade,
  type JoyProjectV1,
  type TransitionV1,
} from '@joy-media/project-schema';
import { applyColorGradeToPixels } from '@joy-media/renderer-pixi';
import { withoutColorGrades } from './color-grade-bypass.js';
import {
  applyClipGradesToTransitionBitmaps,
  colorGradeForClipAtTime,
  isDecodedPreviewClipVisible,
} from './preview-frame-helpers.js';

describe('decoded preview frame visibility', () => {
  it('drops the retained frame of an available clip after seeking into offline clips', () => {
    const unavailable = new Set(['red', 'green']);
    expect(isDecodedPreviewClipVisible('blue', new Set(['blue']), unavailable, undefined)).toBe(
      true,
    );
    for (const clipId of unavailable) {
      const visible = new Set([clipId]);
      expect(isDecodedPreviewClipVisible('blue', visible, unavailable, undefined)).toBe(false);
      expect(isDecodedPreviewClipVisible(clipId, visible, unavailable, undefined)).toBe(false);
    }
  });

  it('still allows an overlapping clip or a valid transition partner', () => {
    const unavailable = new Set(['red']);
    expect(
      isDecodedPreviewClipVisible('blue', new Set(['blue', 'red']), unavailable, undefined),
    ).toBe(true);
    const transition = { leftClipId: 'blue', rightClipId: 'yellow' };
    expect(isDecodedPreviewClipVisible('blue', new Set(['yellow']), unavailable, transition)).toBe(
      true,
    );
    expect(isDecodedPreviewClipVisible('red', new Set(), unavailable, undefined)).toBe(false);
  });
});

it('transforms each declared transition partner before grade, including during grade bypass', () => {
  const { visual, timeline: initial } = createEmptyEditorProject({
    projectId: 'transition-input',
    title: 'Input',
    now: '2026-12-06T00:00:00Z',
    width: 320,
    height: 180,
    fps: 30,
    durationUs: 2_000_000,
  });
  const left = {
    id: 'left',
    kind: 'video' as const,
    assetId: 'a',
    startUs: 0,
    durationUs: 1_000_000,
    sourceInUs: 0,
  };
  const right = { ...left, id: 'right', assetId: 'b' };
  const root = initial.compositions[initial.rootCompositionId]!;
  const timeline = {
    ...initial,
    compositions: {
      ...initial.compositions,
      [initial.rootCompositionId]: {
        ...root,
        tracks: [
          {
            id: 'v',
            kind: 'video' as const,
            family: 'visual' as const,
            name: 'Video',
            order: 1,
            enabled: true,
            clips: [left, right],
          },
        ],
      },
    },
  };
  const transform = {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    crop: { left: 0, right: 0, top: 0, bottom: 0 },
  };
  const input = { id: 'input', effectId: 'log100-input', params: {}, enabled: true };
  const grade = createIdentityColorGrade();
  const project: JoyProjectV1 = {
    ...visual,
    pluginData: {
      ...visual.pluginData,
      'joy.clipObjects': { left: 'left-object', right: 'right-object' },
    },
    visualObjects: {
      'left-object': {
        id: 'left-object',
        kind: 'null',
        transform,
        effects: [input, { ...input, id: 'duplicate' }],
      },
      'right-object': {
        id: 'right-object',
        kind: 'null',
        transform,
        effects: [{ ...input, enabled: false }],
      },
    },
    clipColorGrades: { left: { ...grade, adjust: { ...grade.adjust!, saturation: 0 } } },
  };
  const transition = {
    id: 'fade',
    trackId: 'v',
    type: 'dissolve',
    durationUs: 500_000,
    leftClipId: 'left',
    rightClipId: 'right',
  } as TransitionV1;
  const leftBitmap = { width: 1, height: 1, data: new Uint8ClampedArray([48, 96, 192, 128]) };
  const rightBitmap = { width: 1, height: 1, data: new Uint8ClampedArray([48, 96, 192, 64]) };
  const graded = new Map([
    ['left', leftBitmap],
    ['right', rightBitmap],
  ]);
  applyClipGradesToTransitionBitmaps(project, timeline, transition, 0, graded);
  const expected = new Uint8ClampedArray([31, 61, 152, 128]);
  applyColorGradeToPixels(expected, colorGradeForClipAtTime(project, left, 0));
  expect([...graded.get('left')!.data]).toEqual([...expected]);
  expect(graded.get('right')).toBe(rightBitmap);
  const bypassed = new Map([
    ['left', leftBitmap],
    ['right', rightBitmap],
  ]);
  applyClipGradesToTransitionBitmaps(
    withoutColorGrades(project),
    timeline,
    transition,
    0,
    bypassed,
  );
  expect([...bypassed.get('left')!.data]).toEqual([31, 61, 152, 128]);
  const bothProject = {
    ...withoutColorGrades(project),
    visualObjects: {
      ...project.visualObjects,
      'right-object': { ...project.visualObjects['right-object']!, effects: [input] },
    },
  };
  const both = new Map([
    ['left', leftBitmap],
    ['right', rightBitmap],
  ]);
  applyClipGradesToTransitionBitmaps(bothProject, timeline, transition, 0, both);
  expect([...both.get('left')!.data]).toEqual([31, 61, 152, 128]);
  expect([...both.get('right')!.data]).toEqual([31, 61, 152, 64]);
  expect([...leftBitmap.data]).toEqual([48, 96, 192, 128]);
  expect([...rightBitmap.data]).toEqual([48, 96, 192, 64]);
});
