// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LooksPanel } from './LooksPanel.js';
import { resolveLookApplyDecision, validateCubeLutText } from './look-lut-controller.js';
import { AudioEnhancementPanel, resolveAudioEnhancementScope } from './AudioEnhancementPanel.js';
import {
  CANONICAL_ENHANCE_TOOLS,
  LIBRARY_RAIL_DISPOSITION,
  RETIRED_SPLIT_ENHANCE_PANELS,
  resolveTreatmentRouteHandoff,
} from './treatment-route-handoff.js';
import {
  buildTreatmentLayerInsertion,
  DEFAULT_ADJUSTMENT_LAYER_DURATION_US,
} from './adjustment-layer.js';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { TransitionsPanel } from './TransitionsPanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const here = dirname(fileURLToPath(import.meta.url));

describe('Enhance hub qualification (2B-02..07, 2C-01..08)', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('2C-03 & 2C-04: enforces Clip vs Output look ownership, validates .cube LUTs, and renders minimal LooksPanel with #000000 inputs', async () => {
    // Deselecting a clip during a pending clip edit NEVER silently retargets Output!
    const refused = resolveLookApplyDecision(
      {
        startedScope: 'clip',
        startedClipId: 'clip-1',
        startedRevisionId: 'rev-1',
        lookId: 'warm-cinema',
        intensity: 0.8,
      },
      {
        activeScope: 'clip',
        revisionId: 'rev-1',
        bypassed: false,
        comparing: false,
      },
    );
    expect(refused).toEqual({ ok: false, reason: 'clip-deselected' });

    const cubeValid = validateCubeLutText(
      'cinema.cube',
      ['TITLE "Cinema"', 'LUT_3D_SIZE 2', ...Array.from({ length: 8 }, () => '0.5 0.5 0.5')].join(
        '\n',
      ),
    );
    expect(cubeValid).toEqual({ ok: true, title: 'Cinema', lutSize: 2 });
    expect(validateCubeLutText('bad.txt', '').ok).toBe(false);

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const onApplyLook = vi.fn();
    const onOpenColorInspector = vi.fn();
    await act(async () => {
      root!.render(
        <LooksPanel
          targetScope="output"
          revisionId="rev-1"
          activeLookId="none"
          intensity={1}
          onChangeTargetScope={vi.fn()}
          onApplyLook={onApplyLook}
          onImportCubeLut={vi.fn()}
          onOpenColorInspector={onOpenColorInspector}
        />,
      );
    });

    const warmBtn = container.querySelector<HTMLButtonElement>('[data-look-id="warm-cinema"]')!;
    await act(async () => warmBtn.click());
    expect(onApplyLook).toHaveBeenCalledWith(
      expect.objectContaining({ targetScope: 'output', lookId: 'warm-cinema', intensity: 1 }),
    );

    const gradeBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Grade in Inspector',
    )!;
    await act(async () => gradeBtn.click());
    expect(onOpenColorInspector).toHaveBeenCalledOnce();

    const css = readFileSync(join(here, 'LooksPanel.css'), 'utf8');
    expect(css).toContain('background: var(--joy-bg-input, #000000)');
    expect(css).toContain(':focus-visible:not([data-joy-pointer-focus])');
  });

  it('2C-05 & 2C-06: resolves partial audio coverage truthfully and separates Browser DSP apply from Local AI worker jobs', async () => {
    const clips = [
      {
        clipId: 'c-ok',
        label: 'Voice 1',
        selected: true,
        isDialogue: true,
        hasAudio: true,
        trackLocked: false,
      },
      {
        clipId: 'c-locked',
        label: 'Locked Track',
        selected: true,
        isDialogue: true,
        hasAudio: true,
        trackLocked: true,
      },
    ];
    const resolved = resolveAudioEnhancementScope('selected', clips);
    expect(resolved.eligibleClipIds).toEqual(['c-ok']);
    expect(resolved.skippedLockedIds).toEqual(['c-locked']);
    expect(resolved.partialCoverage).toBe(true);

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const onApplyBrowserDsp = vi.fn();
    const onStartLocalAiJob = vi.fn();
    const onCancelJob = vi.fn();
    const onOpenRuntimeSettings = vi.fn();
    await act(async () => {
      root!.render(
        <AudioEnhancementPanel
          clips={clips}
          localWorkerReady={false}
          activeJob={{
            jobId: 'job-aud-7',
            presetId: 'deepfilternet-denoise',
            progressPercent: 55,
            state: 'running',
          }}
          onApplyBrowserDsp={onApplyBrowserDsp}
          onStartLocalAiJob={onStartLocalAiJob}
          onCancelJob={onCancelJob}
          onOpenRuntimeSettings={onOpenRuntimeSettings}
        />,
      );
    });

    // Browser DSP works immediately on unlocked eligible clips; Local AI stays disabled until runtime ready.
    const polishBtn = container.querySelector<HTMLButtonElement>(
      '[data-preset-id="voice-polish"]',
    )!;
    const aiBtn = container.querySelector<HTMLButtonElement>(
      '[data-preset-id="deepfilternet-denoise"]',
    )!;
    expect(aiBtn.disabled).toBe(true);
    await act(async () => polishBtn.click());
    expect(onApplyBrowserDsp).toHaveBeenCalledWith('voice-polish', ['c-ok']);

    const cancelBtn = container.querySelector<HTMLButtonElement>(
      '[aria-label="Cancel audio enhancement job"]',
    )!;
    await act(async () => cancelBtn.click());
    expect(onCancelJob).toHaveBeenCalledWith('job-aud-7');

    const setupBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Setup',
    )!;
    await act(async () => setupBtn.click());
    expect(onOpenRuntimeSettings).toHaveBeenCalledOnce();

    const css = readFileSync(join(here, 'AudioEnhancementPanel.css'), 'utf8');
    expect(css).toContain('background: var(--joy-bg-input, #000000)');
    expect(css).toContain(':focus-visible:not([data-joy-pointer-focus])');
  });

  it('2C-07 & 2C-08: routes legacy treatment commands cleanly without losing pending intent and preserves 0af4b1cb 38px LibraryRail disposition', () => {
    expect(CANONICAL_ENHANCE_TOOLS.map((t) => t.id)).toEqual([
      'effects',
      'transitions',
      'motion',
      'looks',
      'audio',
    ]);
    expect(resolveTreatmentRouteHandoff('filters')).toMatchObject({
      destination: 'enhance.effects',
      enhanceTool: 'effects',
      duplicateControllerMounted: false,
    });
    expect(resolveTreatmentRouteHandoff('adjust')).toMatchObject({
      destination: 'enhance.effects',
      pendingIntent: 'add-adjustment-layer',
    });
    expect(resolveTreatmentRouteHandoff('color', { pendingIntent: 'hsl' })).toMatchObject({
      destination: 'inspector.color',
      pendingIntent: 'hsl',
      preservesPendingDraft: true,
    });
    expect(resolveTreatmentRouteHandoff('living-looks').destination).toBe('joycode.living-looks');
    expect(resolveTreatmentRouteHandoff('audio-mixer').destination).toBe('timeline.mixer');
    expect(LIBRARY_RAIL_DISPOSITION.ownerOverrideCommit).toBe('0af4b1cb');
    expect(LIBRARY_RAIL_DISPOSITION.preservedIconOnly38pxRailConsumers).toEqual([
      'EffectsPanel.tsx',
      'TransitionsPanel.tsx',
    ]);
    expect(RETIRED_SPLIT_ENHANCE_PANELS.distinctFrom31FileStudioManifest).toBe(true);
    expect(RETIRED_SPLIT_ENHANCE_PANELS.redirectedLegacyCommands).toEqual(['filters', 'adjust']);
  });

  it('2B-06: rejects locked track and stale revision on shared adjustment-layer insertion and honors playhead/default duration', () => {
    const timeline = buildReferenceSpikeProject();
    const rootComp = timeline.compositions[timeline.rootCompositionId]!;
    const firstClip = rootComp.tracks[0]!.clips[0]!;

    const atPlayhead = buildTreatmentLayerInsertion({
      timeline,
      project: INITIAL_EDITOR_PROJECT,
      targetClipId: firstClip.id,
      token: 'tok-1',
      kind: 'adjust',
      playheadUs: 2_000_000,
    });
    const insertCmd = atPlayhead.timeline.commands.find((c) => c.type === 'timeline.insertClip');
    expect(insertCmd).toBeDefined();
    if (insertCmd?.type === 'timeline.insertClip') {
      expect(insertCmd.payload.clip.startUs).toBe(2_000_000);
      expect(insertCmd.payload.clip.durationUs).toBe(DEFAULT_ADJUSTMENT_LAYER_DURATION_US);
    }

    const lockedTimeline = structuredClone(timeline);
    (
      lockedTimeline.compositions[lockedTimeline.rootCompositionId]!.tracks[0] as unknown as {
        locked: boolean;
      }
    ).locked = true;
    expect(() =>
      buildTreatmentLayerInsertion({
        timeline: lockedTimeline,
        project: INITIAL_EDITOR_PROJECT,
        targetClipId: firstClip.id,
        token: 'tok-2',
        kind: 'adjust',
      }),
    ).toThrow(/locked/i);

    expect(() =>
      buildTreatmentLayerInsertion({
        timeline,
        project: INITIAL_EDITOR_PROJECT,
        targetClipId: firstClip.id,
        token: 'tok-3',
        kind: 'adjust',
        expectedRevisionId: 'rev-a',
        liveRevisionId: 'rev-b',
      }),
    ).toThrow(/changed/i);
  });

  it('2C-01 & 2C-02: hands off newly added transition to cut Inspector and refuses locked tracks', async () => {
    const timeline = buildReferenceSpikeProject();
    const onAddTransition = vi.fn();
    const onOpenTransitionInspector = vi.fn();
    const showToast = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <TransitionsPanel
          delegateInspectorEditing
          project={INITIAL_EDITOR_PROJECT}
          timelineProject={timeline}
          selectedClipIds={['intro', 'product']}
          onAddTransition={onAddTransition}
          onRemoveTransition={vi.fn()}
          onUpdateTransition={vi.fn()}
          onOpenTransitionInspector={onOpenTransitionInspector}
          showToast={showToast}
        />,
      );
    });

    const panel = container.querySelector<HTMLElement>(
      '[data-testid="enhance-transitions-panel"]',
    )!;
    expect(panel.getAttribute('data-delegate-inspector')).toBe('true');
    // Single click card applies new transition and hands off immediately to cut Inspector
    const card = container.querySelector<HTMLElement>('[data-library-id="gl:fade"]')!;
    expect(card).not.toBeNull();
    await act(async () => {
      card.click();
    });
    expect(onAddTransition).toHaveBeenCalledOnce();
    expect(onOpenTransitionInspector).toHaveBeenCalledOnce();

    // Locked track refuses transition mutation cleanly with actionable toast
    const lockedTimeline = structuredClone(timeline);
    (
      lockedTimeline.compositions[lockedTimeline.rootCompositionId]!.tracks[0] as unknown as {
        locked: boolean;
      }
    ).locked = true;
    const onAddLocked = vi.fn();
    const onToastLocked = vi.fn();
    await act(async () => {
      root!.render(
        <TransitionsPanel
          delegateInspectorEditing
          project={INITIAL_EDITOR_PROJECT}
          timelineProject={lockedTimeline}
          selectedClipIds={['intro', 'product']}
          onAddTransition={onAddLocked}
          onRemoveTransition={vi.fn()}
          onUpdateTransition={vi.fn()}
          showToast={onToastLocked}
        />,
      );
    });
    const lockedCard = container.querySelector<HTMLElement>('[data-library-id="gl:fade"]')!;
    await act(async () => {
      lockedCard.click();
    });
    expect(onAddLocked).not.toHaveBeenCalled();
    expect(onToastLocked).toHaveBeenCalledWith(expect.stringMatching(/Unlock the track/i), 'info');
  });
});
