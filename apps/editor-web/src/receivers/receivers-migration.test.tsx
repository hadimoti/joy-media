// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TextSpanReceiver,
  applyParentTextStylePreservingSpans,
  clearSpanOverride,
  resolveSpanEffectiveStyle,
  type InheritedTextStyle,
  type TextSpanEntry,
} from './TextSpanReceiver.js';
import {
  buildCaptionStyleHandoff,
  resolveCaptionCueByOccurrence,
  resolveCaptionOccurrenceSeekUs,
  type CaptionOccurrenceRef,
} from './caption-occurrence-handoff.js';
import { CREATE_QUALIFIED_RECEIVERS, resolveCreateToolRoute } from '../create-routing.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Contextual Text Span, Caption Occurrence & Route Migration Receivers (4D-04, 4D-06, 4D-08)', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('preserves span overrides, inherited values, bidi slices, and parent-update isolation (4D-04)', async () => {
    const parent: InheritedTextStyle = {
      fontFamily: 'Vazirmatn, Inter, sans-serif',
      fontSizePx: 48,
      fontWeight: 700,
      fillColor: '#ffffff',
      letterSpacingEm: 0,
    };
    const span: TextSpanEntry = {
      id: 'span-1',
      start: 0,
      end: 10,
      overrides: { fillColor: '#ffd568' },
      animationBindingKey: 'text-1:span-1:opacity',
    };

    const resolved = resolveSpanEffectiveStyle(parent, span);
    expect(resolved.effective.fontSizePx).toBe(48);
    expect(resolved.effective.fillColor).toBe('#ffd568');
    expect(resolved.explicitKeys).toEqual(['fillColor']);
    expect(resolved.inheritedKeys).toContain('fontSizePx');

    // Changing parent fontSizePx must NOT erase span-specific fillColor override or animation binding.
    const updated = applyParentTextStylePreservingSpans(parent, { fontSizePx: 64 }, [span]);
    expect(updated.parent.fontSizePx).toBe(64);
    expect(updated.spans[0]?.overrides.fillColor).toBe('#ffd568');
    expect(updated.spans[0]?.animationBindingKey).toBe('text-1:span-1:opacity');
    expect(resolveSpanEffectiveStyle(updated.parent, updated.spans[0]!).effective).toMatchObject({
      fontSizePx: 64,
      fillColor: '#ffd568',
    });

    // Clearing explicit color override returns cleanly to inherited parent fillColor.
    const cleared = clearSpanOverride(updated.spans[0]!, 'fillColor');
    expect(cleared.overrides.fillColor).toBeUndefined();
    expect(resolveSpanEffectiveStyle(updated.parent, cleared).effective.fillColor).toBe('#ffffff');

    // Mount TextSpanReceiver with mixed Persian/English bidi text and verify override clear UI.
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const onCommitSpan = vi.fn();

    await act(async () => {
      root!.render(
        <TextSpanReceiver
          text="سلام World 2026"
          parentStyle={parent}
          span={span}
          onCommitSpan={onCommitSpan}
        />,
      );
    });

    const slice = container.querySelector('[data-testid="text-span-slice"]')!;
    expect(slice.getAttribute('dir')).toBe('auto');
    expect(slice.textContent).toBe('سلام World');
    const clearBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Clear color override',
    )!;
    await act(async () => clearBtn.click());
    expect(onCommitSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'span-1',
        overrides: {},
        animationBindingKey: 'text-1:span-1:opacity',
      }),
    );
  });

  it('seeks via segmentTimelineRange and preserves exact caption occurrence, language, and draft without cross-occurrence substitution (4D-06)', () => {
    const occA: CaptionOccurrenceRef = {
      occurrencePath: ['comp-root', 'nested-1', 'occ-a'],
      clipId: 'cap-clip-1',
      sourceCueId: 'cue-7',
      cueSourceStartUs: 2_000_000,
      cueSourceEndUs: 4_000_000,
      segmentTimelineRange: {
        timelineStartUs: 10_000_000,
        timelineEndUs: 20_000_000,
        sourceStartUs: 1_000_000,
        speedRatio: 1,
      },
      text: 'سلام دنیا',
      language: 'fa',
    };
    const occB: CaptionOccurrenceRef = {
      ...occA,
      occurrencePath: ['comp-root', 'nested-1', 'occ-b'],
      segmentTimelineRange: {
        timelineStartUs: 30_000_000,
        timelineEndUs: 40_000_000,
        sourceStartUs: 1_000_000,
        speedRatio: 2,
      },
    };

    // Seek maps through each occurrence's segmentTimelineRange accurately.
    expect(resolveCaptionOccurrenceSeekUs(occA)).toBe(11_000_000);
    expect(resolveCaptionOccurrenceSeekUs(occB)).toBe(30_500_000);

    // Exact occurrence match never substitutes identical text from occA when querying occB or missing occC.
    expect(
      resolveCaptionCueByOccurrence([occA, occB], {
        occurrencePath: ['comp-root', 'nested-1', 'occ-b'],
        clipId: 'cap-clip-1',
        sourceCueId: 'cue-7',
      }),
    ).toBe(occB);
    expect(
      resolveCaptionCueByOccurrence([occA, occB], {
        occurrencePath: ['comp-root', 'nested-1', 'occ-missing'],
        clipId: 'cap-clip-1',
        sourceCueId: 'cue-7',
      }),
    ).toBeUndefined();

    // Style handoff retains exact occurrence, language, unsaved draft text, selection, and mapped cursor.
    const handoff = buildCaptionStyleHandoff({
      occurrence: occB,
      draftText: 'سلام دنیا (ویرایش)',
      selectedIds: ['cap-clip-1'],
    });
    expect(handoff).toEqual({
      occurrencePath: ['comp-root', 'nested-1', 'occ-b'],
      clipId: 'cap-clip-1',
      sourceCueId: 'cue-7',
      language: 'fa',
      draftText: 'سلام دنیا (ویرایش)',
      selectedIds: ['cap-clip-1'],
      timeCursorUs: 30_500_000,
      destination: 'inspector.caption-style',
    });
  });

  it('migrates legacy Text and Caption routes to contextual receivers without losing draft, focus, target, or history (4D-08)', () => {
    const ctx = {
      active: true,
      projectId: 'proj-4d',
      generationId: 'gen-1',
      revisionId: 'rev-5',
      compositionId: 'comp-root',
      occurrencePath: ['comp-root'],
      selectedIds: ['clip-cap-1'],
    };

    const captionStyle = resolveCreateToolRoute('captions', ctx, ctx, {
      target: { kind: 'clip', id: 'clip-cap-1' },
      qualifiedReceivers: CREATE_QUALIFIED_RECEIVERS,
      hasActiveDraft: true,
      focus: 'first-control',
    });
    expect(captionStyle.status).toBe('ready');
    if (captionStyle.status === 'ready') {
      expect(captionStyle.destination.dockPanelId).toBe('inspector');
      expect(captionStyle.destination.sectionId).toBe('caption-style');
      expect(captionStyle.effectiveFocus).toBe('preserve');
      expect(captionStyle.destination.history).toBe('preserve');
      expect(captionStyle.documentMutated).toBe(false);
    }

    const textClip = resolveCreateToolRoute('text', ctx, ctx, {
      target: { kind: 'clip', id: 'clip-cap-1' },
      focus: 'restore-last',
    });
    expect(textClip.status).toBe('ready');
    if (textClip.status === 'ready') {
      expect(textClip.destination.dockPanelId).toBe('inspector');
      expect(textClip.destination.sectionId).toBe('text');
      expect(textClip.destination.selection.target).toEqual({ kind: 'clip', id: 'clip-cap-1' });
      expect(textClip.documentMutated).toBe(false);
    }
  });
});
