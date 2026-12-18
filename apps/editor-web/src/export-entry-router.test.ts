// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { DestinationContext } from './destination-routing.js';
import type { ExportCodecCapabilities, ExportStageContext } from './export-draft.js';
import { createExportEntryController, type ExportLauncherSource } from './export-entry-router.js';

function makeContext(overrides: Partial<DestinationContext> = {}): DestinationContext {
  return {
    active: true,
    projectId: 'proj-export-router',
    generationId: 'gen-1',
    revisionId: 'rev-3',
    compositionId: 'comp-root',
    occurrencePath: [],
    selectedIds: ['clip-1'],
    ...overrides,
  };
}

function makeStage(): ExportStageContext {
  return {
    projectId: 'proj-export-router',
    projectTitle: 'Launch Cut',
    rootCompositionId: 'comp-root',
    projectRevision: 'rev-3',
    historyCursorSequence: 4,
    canvas: { width: 1920, height: 1080 },
    sequenceFrameRate: { num: 30, den: 1 },
    sequenceDurationUs: 15_000_000,
    defaultPresetId: 'youtube-1080',
    markedRange: { startUs: 2_000_000, endUs: 7_000_000 },
    selectedRanges: [{ startUs: 1_000_000, endUs: 4_000_000 }],
    playheadTimeUs: 3_000_000,
  };
}

const CAPABILITIES: ExportCodecCapabilities = {
  codecVerifierAvailable: { hevc: true, vp9: true },
};

describe('7B.1-06: Wire old export entries to the qualified dialog without early retirement', () => {
  it('routes header, menu, command, and legacy export launchers into one dialog controller with intended draft and focus', () => {
    const controller = createExportEntryController('export-primary');
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    const focusSpy = vi.spyOn(trigger, 'focus');

    const launchers: readonly ExportLauncherSource[] = [
      'header-button',
      'app-menu',
      'command-palette',
      'legacy-export-entry',
      'legacy-output-entry',
      'legacy-format-export-action',
    ];

    for (const source of launchers) {
      const expectedKind = source === 'command-palette' ? 'still-png' : 'mp4';
      const expectedRange = source === 'legacy-export-entry' ? 'in-out' : 'full';
      const result = controller.launch(
        {
          source,
          targetKind: expectedKind,
          rangeMode: expectedRange,
          returnFocusElement: trigger,
        },
        makeContext(),
        makeStage(),
        CAPABILITIES,
      );

      expect(result.status, source).toBe('opened');
      expect(result.bypassedReview).toBe(false);
      expect(result.createdSecondController).toBe(false);
      expect(result.state.open).toBe(true);
      expect(result.state.controllerId).toBe('export-primary');
      expect(result.state.requiresReview).toBe(true);
      expect(result.state.launchedFrom).toBe(source);
      expect(result.state.draft?.targetKind).toBe(expectedKind);
      expect(result.state.draft?.rangeMode).toBe(expectedRange);
      expect(result.state.focusPolicy).toBe('first-control');
    }

    // Closing restores focus to the originating trigger.
    const closed = controller.close();
    expect(closed.open).toBe(false);
    expect(focusSpy).toHaveBeenCalledTimes(1);
    trigger.remove();
  });

  it('guards inactive/stale contexts and preserves focus when an active input draft owns focus', () => {
    const controller = createExportEntryController();
    const input = document.createElement('input');
    document.body.appendChild(input);

    const guarded = controller.launch(
      { source: 'header-button' },
      makeContext({ active: false }),
      makeStage(),
      CAPABILITIES,
    );
    expect(guarded.status).toBe('guarded');
    expect(guarded.resolution.status).toBe('guarded');
    expect(controller.getState().open).toBe(false);

    const preservedFocus = controller.launch(
      { source: 'app-menu', focus: 'first-control' },
      makeContext(),
      makeStage(),
      CAPABILITIES,
      { activeElement: input, hasActiveDraft: true },
    );
    expect(preservedFocus.status).toBe('opened');
    expect(preservedFocus.state.focusPolicy).toBe('preserve');
    input.remove();
  });

  it('retains legacy canvas/format retirement ownership under 3C / 7B.2 handoff gates', () => {
    const controller = createExportEntryController();
    expect(controller.getState().legacyCanvasFormatRetained).toBe(true);
    expect(controller.getState().retirementOwnedBy).toEqual(['3C', '7B.2']);

    const canvasFormatResolution = controller.resolveLegacyCanvasFormatEntry(makeContext());
    expect(canvasFormatResolution).toMatchObject({
      status: 'guarded',
      reason: 'receiver-not-qualified',
      receiverId: 'monitor.format',
      legacyEntry: 'format',
    });
  });
});
