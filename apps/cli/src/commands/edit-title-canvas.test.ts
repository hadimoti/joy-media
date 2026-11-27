import { describe, expect, it } from 'vitest';
import { createEmptyEditorProject, textTemplateById } from '@joy-media/project-schema';
import { compileTitleInsertion } from './edit-cmd.js';

describe('CLI title canvas geometry', () => {
  it('keeps the unscaled preset style on the 1920x1080 reference canvas', () => {
    const { timeline, visual } = createEmptyEditorProject({
      projectId: 'title-hd-test',
      title: 'Full HD title',
      now: '2026-01-01T00:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 30,
    });
    const head = { bundle: { timeline, visual } } as Parameters<typeof compileTitleInsertion>[0];
    const result = compileTitleInsertion(
      head,
      {
        kind: 'text.insertTemplate',
        templateId: 'bold-stack',
        content: 'Reference title',
        startUs: 0,
        durationUs: 1_000_000,
        placementPreset: 'center',
      },
      'full-hd',
    );
    expect(result.visual.visualObjects['text-bold-stack-full-hd-0']).toMatchObject({
      textStyle: textTemplateById('bold-stack')!.style,
      transform: { x: 960, y: 540 },
    });
  });

  it('uses visual root dimensions for title style and position when the timeline differs', () => {
    const { timeline, visual } = createEmptyEditorProject({
      projectId: 'title-canvas-test',
      title: 'Title canvas',
      now: '2026-01-01T00:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 30,
    });
    const root = visual.rootCompositionId;
    const smallVisual = {
      ...visual,
      compositions: {
        ...visual.compositions,
        [root]: { ...visual.compositions[root]!, width: 640, height: 360 },
      },
    };
    expect(timeline.compositions[timeline.rootCompositionId]!.width).not.toBe(640);
    const head = { bundle: { timeline, visual: smallVisual } } as Parameters<
      typeof compileTitleInsertion
    >[0];
    const result = compileTitleInsertion(
      head,
      {
        kind: 'text.insertTemplate',
        templateId: 'clean-title',
        content: 'JOY Laptop سلام',
        startUs: 0,
        durationUs: 1_000_000,
        placementPreset: 'center',
      },
      'canvas',
    );
    expect(result.visual.visualObjects['text-clean-title-canvas-0']).toMatchObject({
      textStyle: { fontSizePx: 34 },
      transform: { x: 320, y: 180 },
    });
  });
});
