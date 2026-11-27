import { describe, expect, it } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from '../../../editor-web/src/editor-project.js';
import { compileTitleInsertion } from './edit-cmd.js';

describe('CLI title canvas geometry', () => {
  it('uses visual root dimensions for title style and position when the timeline differs', () => {
    const timeline = buildReferenceSpikeProject();
    const visual = INITIAL_EDITOR_PROJECT;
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
