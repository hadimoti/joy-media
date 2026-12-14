import { describe, expect, it } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { frameStartUs } from '@joy-media/project-schema';
import { buildRulerTicks, frameZoomLimit, formatFrameLabel } from '@joy-media/timeline-engine';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import { applyCompositionFrameRate, timelineRates } from './composition-frame-rate.js';

describe('composition frame grid', () => {
  it('saves both representations, preserves media timing, and undoes as one edit', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    };
    const original = buildReferenceSpikeProject();
    const id = original.rootCompositionId;
    const open = () => new EditorSession(storage, original, INITIAL_EDITOR_PROJECT);
    const session = open();
    const rate = { num: 30000, den: 1001 };
    expect(applyCompositionFrameRate(session, id, rate)).toBe(true);
    expect(applyCompositionFrameRate(session, id, rate)).toBe(false);
    expect(session.timelineProject.compositions[id]).toEqual({
      ...original.compositions[id],
      frameRate: rate,
    });
    session.undo();
    expect(session.timelineProject).toEqual(original);
    expect(session.visualProject.compositions.root?.frameRate).toEqual(
      INITIAL_EDITOR_PROJECT.compositions.root?.frameRate,
    );
    session.redo();
    const reopened = open();
    expect(reopened.timelineProject.compositions[id]?.frameRate).toEqual(rate);
    expect(reopened.visualProject.compositions.root?.frameRate).toEqual(rate);
    expect(() => applyCompositionFrameRate(reopened, id, { num: 30, den: 0 })).toThrow();
  });
  it.each(timelineRates)(
    'resolves individual frame boundaries at $num/$den without repeated seconds',
    (rate) => {
      const durationUs = 60_000_000;
      const pixelsPerSecond = frameZoomLimit(rate, durationUs);
      const ticks = buildRulerTicks({
        durationUs,
        pixelsPerSecond,
        frameRate: rate,
        minMajorPx: 96,
        visiblePx: { left: 0, width: 1900 },
      });
      expect(ticks.length).toBeGreaterThan(10);
      expect(ticks.length).toBeLessThan(25);
      for (const [index, tick] of ticks.entries()) {
        expect(tick.timeUs).toBe(frameStartUs(index, rate));
        expect(tick.major).toBe(true);
      }
      const labels = ticks.map((t) => formatFrameLabel(t.timeUs, rate));
      expect(new Set(labels).size).toBe(labels.length);
      const nominal = Math.round(rate.num / rate.den);
      expect(formatFrameLabel(frameStartUs(nominal, rate), rate)).toBe(
        nominal > 100 ? '0:01:000' : '0:01:00',
      );
    },
  );
  it('bounds DOM work on a scrolled two-hour sequence and uses absolute x offsets', () => {
    const rate = { num: 60000, den: 1001 };
    const durationUs = 7_200_000_000;
    const pixelsPerSecond = frameZoomLimit(rate, durationUs);
    const left = 3600 * pixelsPerSecond;
    const ticks = buildRulerTicks({
      durationUs,
      pixelsPerSecond,
      frameRate: rate,
      visiblePx: { left, width: 2500 },
    });
    expect(ticks.length).toBeLessThan(100);
    expect(ticks[0]!.xPx).toBeGreaterThan(left - 210);
    expect(ticks.at(-1)!.xPx).toBeGreaterThan(left + 2500);
    expect(pixelsPerSecond * 7200).toBeLessThanOrEqual(16_000_000);
  });
});
