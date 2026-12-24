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

  it('BUG-P11-CLI-02: keeps 9:16 placement presets distinct inside Y 230..1440 and honors explicit xPx/yPx', () => {
    const head1080 = makeHead(1080, 1920);
    const presets = ['top', 'upper', 'center', 'lower-third', 'bottom'] as const;
    const ys = Object.fromEntries(
      presets.map((placementPreset) => {
        const bundle = compileTitleInsertion(
          head1080,
          {
            kind: 'text.insertTemplate',
            templateId: 'bold-stack',
            content: 'Safe Line',
            startUs: 0,
            durationUs: 2_000_000,
            placementPreset,
          },
          `plan-${placementPreset}`,
        );
        return [
          placementPreset,
          bundle.visual.visualObjects[`text-bold-stack-plan-${placementPreset}-0`]?.transform.y,
        ];
      }),
    );
    expect(ys['top']).toBe(240);
    expect(ys['upper']).toBe(320);
    expect(ys['center']).toBe(960);
    expect(ys['lower-third']).toBe(1320);
    expect(ys['bottom']).toBe(1360);
    expect(ys['top']).not.toBe(ys['upper']);
    expect(ys['top']!).toBeGreaterThanOrEqual(230);
    expect(ys['bottom']!).toBeLessThanOrEqual(1400);

    const customBundle = compileTitleInsertion(
      head1080,
      {
        kind: 'text.insertTemplate',
        templateId: 'highlight-word',
        content: 'Pixel exact',
        startUs: 0,
        durationUs: 2_000_000,
        placementPreset: 'upper',
        xPx: 540,
        yPx: 1325,
      },
      'plan-custom-xy',
    );
    const customObj = customBundle.visual.visualObjects['text-highlight-word-plan-custom-xy-0']!;
    expect(customObj.transform.x).toBe(540);
    // Default anchorY:'center' offsets transform.y upward by half text height + leading
    expect(customObj.transform.y).toBeLessThan(1300);
    expect(customObj.transform.y).toBeGreaterThan(1240);

    const topAnchoredBundle = compileTitleInsertion(
      head1080,
      {
        kind: 'text.insertTemplate',
        templateId: 'highlight-word',
        content: 'Top exact',
        startUs: 0,
        durationUs: 2_000_000,
        placementPreset: 'upper',
        xPx: 540,
        yPx: 1325,
        anchorY: 'top',
      },
      'plan-custom-top',
    );
    const topObj = topAnchoredBundle.visual.visualObjects['text-highlight-word-plan-custom-top-0']!;
    expect(topObj.transform.x).toBe(540);
    expect(topObj.transform.y).toBe(1325);

    expect(() =>
      compileTitleInsertion(
        head1080,
        {
          kind: 'text.insertTemplate',
          templateId: 'highlight-word',
          content: 'Out of bounds',
          startUs: 0,
          durationUs: 2_000_000,
          placementPreset: 'upper',
          yPx: 250_000,
        },
        'plan-bad-y',
      ),
    ).toThrow(/yPx/u);
  });
});
