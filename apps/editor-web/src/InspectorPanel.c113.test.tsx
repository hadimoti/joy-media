// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AudioState } from '@joy-media/commands';
import type { JoyProjectV1, VisualObjectV1 } from '@joy-media/project-schema';
import { effectRegistry, registerBuiltins } from '@joy-media/visual-effects';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorPanelContext, type EditorPanelContextValue } from './editor-panel-context.js';
import { InspectorPanel } from './InspectorPanel.js';
import {
  COLOR_PRIMARY_CONTROLS,
  DEFAULT_INSPECTOR_COLOR_GRADE,
} from './inspector-color-receiver.js';

if (!effectRegistry.hasEffect('brightness-contrast')) registerBuiltins();

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeProject(trackLocked = false): JoyProjectV1 {
  return {
    schemaVersion: 1,
    id: 'proj-c113',
    title: 'C113 Sequence',
    createdAt: '2026-12-16T00:00:00Z',
    updatedAt: '2026-12-16T00:00:00Z',
    rootCompositionId: 'comp-1',
    settings: { defaultLocale: 'en-US' },
    compositions: {
      'comp-1': {
        id: 'comp-1',
        name: 'Main Cut',
        width: 1920,
        height: 1080,
        pixelAspectRatio: { num: 1, den: 1 },
        frameRate: { num: 30, den: 1 },
        durationUs: 10_000_000,
        background: '#000000',
        tracks: [
          {
            id: 'track-raw-uuid-1',
            name: 'V1 Hero',
            kind: 'video',
            muted: false,
            locked: trackLocked,
            clips: [
              { id: 'clip-1', visualObjectId: 'obj-1', startUs: 0, durationUs: 5_000_000 },
            ] as never[],
          },
        ],
      },
    },
    assets: {},
    visualObjects: {},
    variables: {},
    markers: [],
  } as unknown as JoyProjectV1;
}

const IMAGE_OBJ = {
  id: 'obj-1',
  kind: 'image',
  transform: {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  },
  effects: [
    { id: 'fx-1', effectId: 'brightness-contrast', enabled: true, params: {} },
    { id: 'fx-2', effectId: 'brightness-contrast', enabled: true, params: {} },
  ],
} as unknown as VisualObjectV1;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
});

describe('InspectorPanel C113 contextual features (4B-03/04/05/07/09/11)', () => {
  it('renders one human-named contextual lock strip instead of 6 repeated raw-ID errors and blocks writes (4B-11)', async () => {
    const onUnlockTrack = vi.fn();
    const onSetStatic = vi.fn();
    const project = makeProject(true);
    const context = {
      timelineProject: {
        compositions: [
          {
            id: 'comp-1',
            tracks: [
              {
                id: 'track-raw-uuid-1',
                name: 'V1 Hero',
                locked: true,
                clips: [{ id: 'clip-1', visualObjectId: 'obj-1' }],
              },
            ],
          },
        ],
      },
      visualProject: project,
    } as unknown as EditorPanelContextValue;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <EditorPanelContext.Provider value={context}>
          <InspectorPanel
            useContextualShell
            object={IMAGE_OBJ}
            selectedClipId="clip-1"
            selectedName="Hero Shot"
            selectedTrackName="V1 Hero"
            lockedTrackId="track-raw-uuid-1"
            onUnlockTrack={onUnlockTrack}
            project={project}
            allObjects={{ [IMAGE_OBJ.id]: IMAGE_OBJ }}
            playheadUs={0}
            onSetStatic={onSetStatic}
            onDispatch={() => undefined}
          />
        </EditorPanelContext.Provider>,
      );
    });

    const lockStrips = container.querySelectorAll('[data-testid="inspector-lock-strip"]');
    expect(lockStrips).toHaveLength(1);
    expect(lockStrips[0]!.textContent).toContain('V1 Hero is locked');
    expect(lockStrips[0]!.textContent).not.toContain('track-raw-uuid-1');

    // No repeated per-row lock descriptions on the 6 transform rows.
    const rowDescriptions = [...container.querySelectorAll('.property-row-description')];
    expect(rowDescriptions.filter((el) => /locked/i.test(el.textContent ?? ''))).toHaveLength(0);

    // Open Transform accordion (closed by default) and verify inputs remain disabled.
    const transformToggle = container.querySelector<HTMLButtonElement>(
      '.inspector-section-toggle',
    )!;
    await act(async () => transformToggle.click());
    const xInput = container.querySelector<HTMLInputElement>('#insp-x')!;
    expect(xInput.disabled).toBe(true);

    // Single Unlock button targets the exact owning track ID once.
    const unlockBtn = container.querySelector<HTMLButtonElement>('[aria-label="Unlock V1 Hero"]')!;
    await act(async () => unlockBtn.click());
    expect(onUnlockTrack).toHaveBeenCalledTimes(1);
    expect(onUnlockTrack).toHaveBeenCalledWith('track-raw-uuid-1');
  });

  it('mounts Crop & fill, Adjustment destination routing, distinct multi-instance Effects, and Clip Audio with mixer routes (4B-03/04/05/09)', async () => {
    const onToggleMonitorCrop = vi.fn();
    const onNavigateCreateAdjustment = vi.fn();
    const onOpenMixerRoute = vi.fn();
    const onAudioChange = vi.fn();
    const audioState: AudioState = {
      clips: {
        'clip-1': {
          gain: 1,
          pan: 0,
          mute: false,
          solo: false,
          fadeInUs: 250_000,
          fadeOutUs: 500_000,
        },
      },
      buses: [],
      effects: [],
    };

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <InspectorPanel
          useContextualShell
          object={IMAGE_OBJ}
          selectedClipId="clip-1"
          selectedName="Hero Shot"
          selectedKind="video"
          selectedTrackName="V1 Hero"
          project={makeProject(false)}
          allObjects={{ [IMAGE_OBJ.id]: IMAGE_OBJ }}
          playheadUs={0}
          audioState={audioState}
          onAudioChange={onAudioChange}
          onToggleMonitorCrop={onToggleMonitorCrop}
          onNavigateCreateAdjustment={onNavigateCreateAdjustment}
          onOpenMixerRoute={onOpenMixerRoute}
          clipAudioDsp={[
            { id: 'eq', label: 'Parametric EQ', available: true, enabled: false },
            {
              id: 'denoise',
              label: 'Voice Denoise',
              available: false,
              enabled: false,
              unavailableReason: 'Runtime offline',
            },
          ]}
          onSetStatic={() => undefined}
          onDispatch={() => undefined}
        />,
      );
    });

    // 4B-04: Crop & fill accordion + Monitor crop toggle + qualified Adjustment destination.
    const cropBtn = container.querySelector<HTMLButtonElement>(
      '[aria-label="Toggle Monitor crop mode"]',
    )!;
    await act(async () => cropBtn.click());
    expect(onToggleMonitorCrop).toHaveBeenCalledOnce();

    const adjBtn = container.querySelector<HTMLButtonElement>(
      '[aria-label="Open Adjustment layer destination"]',
    )!;
    await act(async () => adjBtn.click());
    expect(onNavigateCreateAdjustment).toHaveBeenCalledOnce();

    // Expand Effects and Audio accordions (all accordions start closed by default).
    const effectsBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('.section-accordion-trigger'),
    ].find((b) => b.textContent?.includes('Effects'))!;
    const audioBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('.inspector-section-toggle'),
    ].find((b) => b.textContent?.includes('Audio'))!;
    await act(async () => {
      effectsBtn.click();
      audioBtn.click();
    });

    // 4B-05: Two instances of brightness-contrast keep distinct IDs in contextual Edit receiver.
    const instances = [...container.querySelectorAll<HTMLElement>('[data-effect-instance-id]')];
    expect(instances.map((el) => el.dataset.effectInstanceId)).toEqual(['fx-1', 'fx-2']);

    // 4B-09: Clip Audio shows truthful Off/Unavailable DSP and routes Track/Master Mixer without mutating clip state.
    expect(container.querySelector('[data-active-dsp="false"]')?.textContent).toBe('Off');
    expect(container.querySelector('[data-dsp-id="denoise"]')?.textContent).toContain(
      'Runtime offline',
    );

    const trackMixerBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Track Mixer',
    )!;
    const masterMixerBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Master Mixer',
    )!;
    await act(async () => {
      trackMixerBtn.click();
      masterMixerBtn.click();
    });
    expect(onOpenMixerRoute).toHaveBeenNthCalledWith(1, {
      scope: 'track-mixer',
      trackId: 'V1 Hero',
      mutatesClipState: false,
    });
    expect(onOpenMixerRoute).toHaveBeenNthCalledWith(2, {
      scope: 'master-mixer',
      mutatesClipState: false,
    });
    expect(onAudioChange).not.toHaveBeenCalled();
  });

  it('mounts complete Color receiver with all 12 Primary controls, wheels, curves, HSL, LUT, and utility row for Clip and Output targets (4B-07)', async () => {
    const onColorGradeChange = vi.fn();
    const onToggleColorCompare = vi.fn();
    const onToggleColorScopes = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    // 1. Idle selection -> Color mode targets Output.
    await act(async () => {
      root!.render(
        <InspectorPanel
          useContextualShell
          contextualMode="color"
          object={undefined}
          project={makeProject(false)}
          allObjects={{}}
          playheadUs={0}
          colorGrade={DEFAULT_INSPECTOR_COLOR_GRADE}
          onColorGradeChange={onColorGradeChange}
          onToggleColorCompare={onToggleColorCompare}
          onToggleColorScopes={onToggleColorScopes}
          onSetStatic={() => undefined}
          onDispatch={() => undefined}
        />,
      );
    });

    expect(
      container.querySelector('[data-testid="inspector-color-target-badge"]')?.textContent,
    ).toBe('Output');
    expect(container.querySelectorAll('[data-color-primary]')).toHaveLength(
      COLOR_PRIMARY_CONTROLS.length,
    );
    expect(COLOR_PRIMARY_CONTROLS).toHaveLength(12);
    expect(
      container.querySelector('[data-section-anchor="inspector-color-wheels"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-section-anchor="inspector-color-curves"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-section-anchor="inspector-color-hsl"]')).not.toBeNull();
    expect(container.querySelector('[data-section-anchor="inspector-color-look"]')).not.toBeNull();

    // Utility row actions: Compare, Scopes, Bypass, Reset.
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[aria-label="Compare before and after"]')!
        .click();
      container!.querySelector<HTMLButtonElement>('[aria-label="Toggle video scopes"]')!.click();
      container!.querySelector<HTMLButtonElement>('[aria-label="Bypass color grade"]')!.click();
    });
    expect(onToggleColorCompare).toHaveBeenCalledOnce();
    expect(onToggleColorScopes).toHaveBeenCalledOnce();
    expect(onColorGradeChange).toHaveBeenCalledWith(
      'output',
      'comp-1',
      expect.objectContaining({ bypassed: true }),
      'Bypass color grade',
    );

    // 2. Visual clip selected -> Color mode targets Clip.
    await act(async () => {
      root!.render(
        <InspectorPanel
          useContextualShell
          contextualMode="color"
          object={IMAGE_OBJ}
          selectedClipId="clip-1"
          selectedName="Hero Shot"
          selectedKind="image"
          project={makeProject(false)}
          allObjects={{ [IMAGE_OBJ.id]: IMAGE_OBJ }}
          playheadUs={0}
          colorGrade={DEFAULT_INSPECTOR_COLOR_GRADE}
          onColorGradeChange={onColorGradeChange}
          onSetStatic={() => undefined}
          onDispatch={() => undefined}
        />,
      );
    });
    expect(
      container.querySelector('[data-testid="inspector-color-target-badge"]')?.textContent,
    ).toBe('Clip');
  });
});
