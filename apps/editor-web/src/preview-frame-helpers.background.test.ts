import { describe, expect, it } from 'vitest';
import { createEmptyEditorProject, type JoyProjectV1 } from '@joy-media/project-schema';
import { buildRenderFrameIR } from '@joy-media/visual-object-renderer';
import { renderFrameOptions } from './preview-frame-helpers.js';

function fixture() {
  return createEmptyEditorProject({
    projectId: 'background-regression',
    title: 'Saved composition background',
    now: '2026-11-26T00:00:00.000Z',
    width: 320,
    height: 180,
    fps: 30,
    durationUs: 8_000_000,
  });
}

function frameFor(project: JoyProjectV1) {
  return buildRenderFrameIR(
    project.rootCompositionId,
    500_000,
    320,
    180,
    [],
    renderFrameOptions(project, fixture().timeline, 500_000),
  );
}

function withBackground(background: string): JoyProjectV1 {
  const { visual } = fixture();
  return {
    ...visual,
    compositions: {
      ...visual.compositions,
      root: { ...visual.compositions.root!, background },
    },
  };
}

describe('saved composition background in export frames', () => {
  it('renders a new empty project with its saved black background', () => {
    const { visual } = fixture();
    expect(visual.compositions.root!.background).toBe('#000000');
    expect(frameFor(visual).background).toEqual({ r: 0, g: 0, b: 0, a: 255 });
  });

  it.each([
    ['#E33a75', { r: 227, g: 58, b: 117, a: 255 }],
    ['#a4C', { r: 170, g: 68, b: 204, a: 255 }],
    ['#20408066', { r: 32, g: 64, b: 128, a: 102 }],
    ['#0F08', { r: 0, g: 255, b: 0, a: 136 }],
    ['#00000000', { r: 0, g: 0, b: 0, a: 0 }],
    ['  #102030  ', { r: 16, g: 32, b: 48, a: 255 }],
  ] as const)('preserves the saved channels for %s', (background, expected) => {
    expect(frameFor(withBackground(background)).background).toEqual(expected);
  });

  it('uses the declared composition id instead of the literal root key', () => {
    const visual = withBackground('#ff0000');
    const selected: JoyProjectV1 = {
      ...visual,
      rootCompositionId: 'selected',
      compositions: {
        ...visual.compositions,
        selected: { ...visual.compositions.root!, id: 'selected', background: '#123456' },
      },
    };
    const frame = frameFor(selected);
    expect(frame.compositionId).toBe('selected');
    expect(frame.background).toEqual({ r: 18, g: 52, b: 86, a: 255 });
  });

  it.each(['', 'invalid', '#12', '#xyz', '#12345', '#123456789'])(
    'preserves the existing renderer fallback for invalid saved color %s',
    (background) => {
      expect(frameFor(withBackground(background)).background).toEqual({
        r: 12,
        g: 16,
        b: 28,
        a: 255,
      });
    },
  );
});
