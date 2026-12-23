import { describe, expect, it } from 'vitest';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import type { ProjectHead } from './project-head-store.js';
import { compileTitleInsertion } from './prepared-title.js';

function makeHead(width: number, height: number): ProjectHead {
  const { timeline, visual } = createEmptyEditorProject({
    projectId: 'proj-1',
    title: 'Test',
    now: '2026-12-23T00:00:00.000Z',
    width,
    height,
    fps: 30,
    durationUs: 10_000_000,
  });
  return {
    projectId: 'proj-1',
    revision: 'rev-1',
    bundle: {
      timeline,
      visual,
      lookInstances: { id: timeline.id, instances: [] },
    },
  } as unknown as ProjectHead;
}

describe('compileTitleInsertion RTL and first-strong-letter anchor parity', () => {
  it('places explicit RTL templates at the right safe margin and matches first-strong-letter auto direction', () => {
    const head1080 = makeHead(1080, 1920);
    const rtlBundle = compileTitleInsertion(
      head1080,
      {
        kind: 'text.insertTemplate',
        templateId: 'rtl-editorial-title',
        content: 'داستان از اینجا شروع می‌شود',
        startUs: 0,
        durationUs: 3_000_000,
        placementPreset: 'center',
      },
      'plan-rtl',
    );
    expect(rtlBundle.visual.visualObjects['text-rtl-editorial-title-plan-rtl-0']?.transform.x).toBe(
      Math.round(1080 * 0.9),
    );

    const persianAutoBundle = compileTitleInsertion(
      head1080,
      {
        kind: 'text.insertTemplate',
        templateId: 'name-role',
        content: 'هادی متین',
        startUs: 0,
        durationUs: 3_000_000,
        placementPreset: 'lower-third',
      },
      'plan-fa-auto',
    );
    expect(
      persianAutoBundle.visual.visualObjects['text-name-role-plan-fa-auto-0']?.transform.x,
    ).toBe(Math.round(1080 * 0.9));

    const latinLeadingAutoBundle = compileTitleInsertion(
      head1080,
      {
        kind: 'text.insertTemplate',
        templateId: 'name-role',
        content: 'JOY Media 1.2.2 را باز کن.',
        startUs: 0,
        durationUs: 3_000_000,
        placementPreset: 'lower-third',
      },
      'plan-mixed-auto',
    );
    expect(
      latinLeadingAutoBundle.visual.visualObjects['text-name-role-plan-mixed-auto-0']?.transform.x,
    ).toBe(Math.round(1080 * 0.1));
  });
});
