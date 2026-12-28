// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { AgentHtmlSceneRecordV1 } from '@joy-media/project-schema';
import {
  clearHtmlSceneTextOverrides,
  extractEditableHtmlSceneTexts,
  upsertHtmlSceneTextOverride,
} from './html-scene-text-slots.js';

describe('html-scene-text-slots (BUG-v124-08)', () => {
  const sampleScene: AgentHtmlSceneRecordV1 = {
    id: 'v124-captions-scene',
    runtime: 'openfilm-0.1',
    title: 'After Applause Captions',
    entryPath: 'index.html',
    width: 1080,
    height: 1920,
    fps: 30,
    durationUs: 23_000_000,
    transparentBackground: true,
    contentRevision: 1,
    updatedAtIso: '2026-12-28T00:00:00.000Z',
    inlineFiles: {
      'index.html': `<!DOCTYPE html><html><head><style>.beat{color:#fff}</style></head><body>
        <div id="stage">
          <div id="beat1" class="beat"><span class="line l1">Applause has</span><span class="line l2 accent grad-amber">a leash.</span></div>
          <div id="beat2" class="beat"><span class="line l1">You feel it</span><span class="line l2 accent grad-amber">next time.</span></div>
        </div>
        <script>console.log("ignore me");</script>
      </body></html>`,
    },
  };

  it('extracts deterministic editable selectors for all visible HTML scene text lines', () => {
    const slots = extractEditableHtmlSceneTexts(sampleScene);
    expect(slots).toHaveLength(4);
    expect(slots[0]).toEqual({
      selector: '#beat1 .l1',
      defaultText: 'Applause has',
      label: 'beat1 · l1',
    });
    expect(slots[1]).toEqual({
      selector: '#beat1 .l2',
      defaultText: 'a leash.',
      label: 'beat1 · l2',
    });
    expect(slots[2]?.defaultText).toBe('You feel it');
    expect(slots[3]?.defaultText).toBe('next time.');
  });

  it('upserts and cleanly resets non-destructive text DOM overrides', () => {
    const updated = upsertHtmlSceneTextOverride([], '#beat1 .l1', 'Silence has', 'Applause has');
    expect(updated).toEqual([{ at: '#beat1 .l1', text: 'Silence has' }]);

    const editedAgain = upsertHtmlSceneTextOverride(
      updated,
      '#beat1 .l1',
      'Fame has',
      'Applause has',
    );
    expect(editedAgain).toEqual([{ at: '#beat1 .l1', text: 'Fame has' }]);

    const reset = upsertHtmlSceneTextOverride(
      editedAgain,
      '#beat1 .l1',
      'Applause has',
      'Applause has',
    );
    expect(reset).toEqual([]);
  });

  it('does not flatten parent elements with mixed styled inline children', () => {
    const mixedScene: AgentHtmlSceneRecordV1 = {
      ...sampleScene,
      inlineFiles: {
        'index.html':
          '<html><body><div id="beat1">Silence is <span class="accent grad-amber">loud.</span></div></body></html>',
      },
    };
    const slots = extractEditableHtmlSceneTexts(mixedScene);
    expect(slots).toHaveLength(1);
    expect(slots[0]?.selector).toBe('#beat1 .accent');
    expect(slots[0]?.defaultText).toBe('loud.');
  });

  it('clearHtmlSceneTextOverrides strips only text keys while preserving spatial/style overrides', () => {
    const cleared = clearHtmlSceneTextOverrides([
      { at: '#beat1 .l1', text: 'Custom' },
      { at: '#beat1 .l2', text: 'Custom 2', translatePx: [12, -8], hidden: false },
      { at: '#stage', scale: 1.1 },
    ]);
    expect(cleared).toEqual([
      { at: '#beat1 .l2', translatePx: [12, -8], hidden: false },
      { at: '#stage', scale: 1.1 },
    ]);
  });
});
