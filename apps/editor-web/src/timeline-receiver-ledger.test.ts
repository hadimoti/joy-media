import { describe, expect, it } from 'vitest';
import {
  canRetireLegacyTimelineRoute,
  TIMELINE_ADD_MENU_ACTIONS,
  TIMELINE_RECEIVER_LEDGER,
  TIMELINE_TOOLBAR_SPEC,
} from './timeline-receiver-ledger.js';

describe('5E.1-08 / 5E.2-01 / 5E.2-06: Timeline receiver capability ledger, toolbar & Add menu contract', () => {
  it('retires only qualified legacy routes while keeping WorkflowGraphEditor and SpatialCanvasEditor distinct from value GraphEditor', () => {
    expect(canRetireLegacyTimelineRoute('motion.dopesheet')).toBe(true);
    expect(canRetireLegacyTimelineRoute('motion.value-graph')).toBe(true);
    expect(canRetireLegacyTimelineRoute('captions.cues-and-transcript')).toBe(true);
    expect(canRetireLegacyTimelineRoute('monitor.mark-in-out')).toBe(true);

    // WorkflowGraphEditor and SpatialCanvasEditor remain preserved and strictly distinct from value GraphEditor
    expect(canRetireLegacyTimelineRoute('flow.workflow-graph')).toBe(false);
    expect(canRetireLegacyTimelineRoute('flow.spatial-canvas')).toBe(false);
    expect(canRetireLegacyTimelineRoute('unknown.route')).toBe(false);

    const flowEntries = TIMELINE_RECEIVER_LEDGER.filter(
      (entry) =>
        entry.receiverId === 'workflow-graph-editor' ||
        entry.receiverId === 'spatial-canvas-editor',
    );
    expect(flowEntries).toHaveLength(2);
    expect(flowEntries.every((e) => e.distinctFromValueGraph)).toBe(true);
  });

  it('keeps one canonical action per toolbar control, icon-only Fit, and Rate Stretch gated pre-4C.4', () => {
    const ids = TIMELINE_TOOLBAR_SPEC.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    const fit = TIMELINE_TOOLBAR_SPEC.find((item) => item.id === 'fit-width-svg');
    expect(fit?.iconOnly).toBe(true);
    expect(fit?.publiclyExposed).toBe(true);
    const rateStretch = TIMELINE_TOOLBAR_SPEC.find((item) => item.id === 'tool-rate-stretch');
    expect(rateStretch?.publiclyExposed).toBe(false);
  });

  it('routes Add menu adjustment insertion through shared 2B-06 authority with zero history mutations on dismiss', () => {
    const adj = TIMELINE_ADD_MENU_ACTIONS.find((a) => a.id === 'adjustment-layer');
    expect(adj?.commandAuthority).toBe('adjustment.insertShared2B06');
    expect(
      TIMELINE_ADD_MENU_ACTIONS.every((a) => a.mutatesHistoryOnNavigateOrDismiss === false),
    ).toBe(true);
  });
});
