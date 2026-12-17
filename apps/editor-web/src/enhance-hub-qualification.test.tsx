// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LooksPanel } from './LooksPanel.js';
import { resolveLookApplyDecision, validateCubeLutText } from './look-lut-controller.js';
import {
  AudioEnhancementPanel,
  resolveAudioEnhancementScope,
} from './AudioEnhancementPanel.js';
import {
  CANONICAL_ENHANCE_TOOLS,
  LIBRARY_RAIL_DISPOSITION,
  resolveTreatmentRouteHandoff,
} from './treatment-route-handoff.js';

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
    const polishBtn = container.querySelector<HTMLButtonElement>('[data-preset-id="voice-polish"]')!;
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
  });
});
