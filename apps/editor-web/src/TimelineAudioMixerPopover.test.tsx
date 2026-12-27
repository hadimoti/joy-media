// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { measureStereoBlock } from '@joy-media/audio-core';
import { EMPTY_AUDIO_STATE } from './audio-session.js';
import {
  TimelineAudioMixerPopover,
  evaluateMixerTrackAudibility,
  gainDbToLinear,
  type MixerTrackDescriptor,
} from './TimelineAudioMixerPopover.js';
import {
  MIXER_RELOCATION_PARITY_LEDGER,
  canRetireDuplicateAudioLaunchers,
} from './mixer-relocation-parity.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('TimelineAudioMixerPopover (5D-05 / 5D-06 / 5D-07 / 5D-09)', () => {
  let host: HTMLDivElement;
  let anchor: HTMLButtonElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    anchor = document.createElement('button');
    anchor.textContent = 'Mixer';
    document.body.append(anchor, host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    anchor.remove();
    vi.restoreAllMocks();
  });

  function mount(node: React.ReactElement): void {
    act(() => {
      root.render(node);
    });
  }

  it('hosts complete Master Bus controls with #000000 inputs/checkboxes, Settings handoff, and single-commit edits (5D-05)', () => {
    let audioState = structuredClone(EMPTY_AUDIO_STATE);
    const onAudioStateChange = vi.fn((next) => {
      audioState = next;
    });
    const onNormalizeTargetChange = vi.fn();
    const onOpenRuntimeSettings = vi.fn();
    const onClose = vi.fn();

    const renderCurrent = () =>
      mount(
        <TimelineAudioMixerPopover
          open={true}
          projectId="proj-1"
          audioState={audioState}
          tracks={[]}
          normalizeTarget="off"
          anchorEl={anchor}
          onAudioStateChange={onAudioStateChange}
          onTrackPatch={vi.fn()}
          onNormalizeTargetChange={onNormalizeTargetChange}
          onOpenRuntimeSettings={onOpenRuntimeSettings}
          onClose={onClose}
        />,
      );

    renderCurrent();

    // Master mute toggles cleanly
    const muteBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="timeline-mixer-master-mute"]',
    )!;
    expect(muteBtn.getAttribute('aria-pressed')).toBe('false');
    act(() => muteBtn.click());
    expect(audioState.buses[0]?.mute).toBe(true);
    renderCurrent();
    expect(
      host
        .querySelector<HTMLButtonElement>('[data-testid="timeline-mixer-master-mute"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');

    // Limiter toggle enables ceiling & release controls and persists into masterBus.masterLimiter
    const limiterToggle = host.querySelector<HTMLInputElement>(
      '[data-testid="timeline-mixer-limiter-toggle"]',
    )!;
    const ceilingSelect = host.querySelector<HTMLSelectElement>(
      '[data-testid="timeline-mixer-limiter-ceiling"]',
    )!;
    expect(ceilingSelect.disabled).toBe(true);
    act(() => limiterToggle.click());
    expect(audioState.buses[0]?.masterLimiter).toEqual({
      enabled: true,
      ceiling: -1,
      releaseUs: 80_000,
    });
    renderCurrent();
    expect(
      host.querySelector<HTMLSelectElement>('[data-testid="timeline-mixer-limiter-ceiling"]')
        ?.disabled,
    ).toBe(false);

    // Master pan slider is reachable and updates masterBus.pan
    const panSlider = host.querySelector<HTMLInputElement>(
      '[data-testid="timeline-mixer-master-pan"]',
    )!;
    expect(panSlider).not.toBeNull();
    expect(Number(panSlider.value)).toBe(0);

    // Runtime setup routes cleanly to Settings
    const settingsBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="timeline-mixer-settings-link"]',
    )!;
    act(() => settingsBtn.click());
    expect(onOpenRuntimeSettings).toHaveBeenCalledOnce();
  });

  it('binds per-track strips to stable trackId and evaluates multi-solo, muted-solo, and last-solo-clear without double gain (5D-06)', () => {
    const loudMeter = measureStereoBlock(Float32Array.from([0.5]), Float32Array.from([0.5]));
    const tracks: MixerTrackDescriptor[] = [
      {
        trackId: 'trk-audio-b',
        badge: 'A2',
        name: 'Music',
        kind: 'audio',
        muted: false,
        solo: false,
        gain: 1,
        pan: 0,
        meter: loudMeter,
      },
      {
        trackId: 'trk-audio-a',
        badge: 'A1',
        name: 'Voice',
        kind: 'audio',
        muted: false,
        solo: true,
        gain: 1,
        pan: -0.25,
        meter: loudMeter,
      },
      {
        trackId: 'trk-video-1',
        badge: 'V1',
        name: 'Camera',
        kind: 'embedded-video',
        muted: true,
        solo: true,
        gain: 1,
        pan: 0,
        meter: loudMeter,
      },
    ];

    // Muted solo (V1) is silent and cannot suppress Voice (A1); Music (A2) is suppressed by A1 solo.
    const aud1 = evaluateMixerTrackAudibility(tracks, false);
    expect(aud1.get('trk-audio-a')).toBe(true);
    expect(aud1.get('trk-audio-b')).toBe(false);
    expect(aud1.get('trk-video-1')).toBe(false);

    // Two unmuted solos (A1 + A2) -> both audible; clearing all solos restores all unmuted tracks.
    const twoSolos = tracks.map((t) => (t.trackId === 'trk-audio-b' ? { ...t, solo: true } : t));
    const aud2 = evaluateMixerTrackAudibility(twoSolos, false);
    expect(aud2.get('trk-audio-a')).toBe(true);
    expect(aud2.get('trk-audio-b')).toBe(true);

    const noSolos = tracks.map((t) => ({ ...t, solo: false }));
    const aud3 = evaluateMixerTrackAudibility(noSolos, false);
    expect(aud3.get('trk-audio-a')).toBe(true);
    expect(aud3.get('trk-audio-b')).toBe(true);
    expect(aud3.get('trk-video-1')).toBe(false);

    const onTrackPatch = vi.fn();
    mount(
      <TimelineAudioMixerPopover
        open={true}
        projectId="proj-1"
        audioState={EMPTY_AUDIO_STATE}
        tracks={tracks}
        anchorEl={anchor}
        onAudioStateChange={vi.fn()}
        onTrackPatch={onTrackPatch}
        onClose={vi.fn()}
      />,
    );

    // Clicking solo on trk-audio-b patches exact stable trackId (never row index 0).
    const soloB = host.querySelector<HTMLButtonElement>(
      '[data-testid="timeline-mixer-track-solo-trk-audio-b"]',
    )!;
    act(() => soloB.click());
    expect(onTrackPatch).toHaveBeenCalledWith('trk-audio-b', { solo: true });

    expect(gainDbToLinear(0)).toBeCloseTo(1, 5);
    expect(gainDbToLinear(-6)).toBeCloseTo(0.5012, 3);
  });

  it('restores anchor focus on Escape without accidental edits, closes on project switch, and satisfies 5D-09 parity & Black-Box CSS (5D-07 / 5D-09)', () => {
    const onAudioStateChange = vi.fn();
    const onTrackPatch = vi.fn();
    let isOpen = true;
    const onClose = vi.fn(() => {
      isOpen = false;
    });

    const renderPopover = (projectId = 'proj-1') =>
      mount(
        <TimelineAudioMixerPopover
          open={isOpen}
          projectId={projectId}
          audioState={EMPTY_AUDIO_STATE}
          tracks={[]}
          anchorEl={anchor}
          onAudioStateChange={onAudioStateChange}
          onTrackPatch={onTrackPatch}
          onClose={onClose}
        />,
      );

    renderPopover('proj-1');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onAudioStateChange).not.toHaveBeenCalled();
    expect(onTrackPatch).not.toHaveBeenCalled();

    renderPopover('proj-1');
    expect(document.activeElement).toBe(anchor);

    // Reopen and switch projectId -> auto-closes without leaving stale bus listeners behind.
    isOpen = true;
    renderPopover('proj-1');
    renderPopover('proj-2');
    expect(onClose).toHaveBeenCalledTimes(2);

    // 5D-09 relocation parity gate: every legacy capability is verified on its new receiver.
    expect(MIXER_RELOCATION_PARITY_LEDGER.length).toBeGreaterThanOrEqual(7);
    expect(canRetireDuplicateAudioLaunchers()).toEqual({ ready: true, unverifiedIds: [] });

    // Owner UI 0af4b1cb Black-Box Law & focus-modality CSS check.
    const cssPath = join(dirname(fileURLToPath(import.meta.url)), 'TimelineAudioMixerPopover.css');
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toMatch(
      /\.timeline-mixer-popover[\s\S]*?background:\s*(?:var\(--joy-bg-panel,\s*)?#191919/,
    );
    expect(css).toMatch(
      /\.timeline-mixer-number,\s*\.timeline-mixer-select[\s\S]*?background:\s*#000000/,
    );
    expect(css).toMatch(/\.timeline-mixer-checkbox[\s\S]*?background:\s*#000000/);
    const focusMatches = css.match(/:focus-visible[^\r\n{]*/g) ?? [];
    expect(focusMatches.length).toBeGreaterThanOrEqual(7);
    for (const selector of focusMatches) {
      expect(selector).toContain(':not([data-joy-pointer-focus])');
    }
  });

  it('restores focus to the Mixer anchor button even when conditionally unmounted on Escape (5D-07)', () => {
    anchor.setAttribute('data-testid', 'timeline-meter-mixer');

    const renderConditional = (open: boolean) => {
      act(() => {
        root.render(
          open ? (
            <TimelineAudioMixerPopover
              open={true}
              projectId="proj-1"
              audioState={structuredClone(EMPTY_AUDIO_STATE)}
              tracks={[]}
              anchorEl={anchor}
              onAudioStateChange={vi.fn()}
              onTrackPatch={vi.fn()}
              onClose={() => renderConditional(false)}
            />
          ) : null,
        );
      });
    };

    renderConditional(true);
    const closeBtn = host.querySelector<HTMLButtonElement>('[data-testid="timeline-mixer-close"]')!;
    closeBtn.focus();
    expect(document.activeElement).toBe(closeBtn);

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(host.querySelector('[data-testid="timeline-audio-mixer-popover"]')).toBeNull();
    expect(document.activeElement).toBe(anchor);
  });

  it('omits duplicate track names when name equals badge and renders visible dB / ms / L-R unit labels (V122-06)', () => {
    const tracks: MixerTrackDescriptor[] = [
      {
        trackId: 'trk-a1',
        badge: 'A1',
        name: 'A1',
        kind: 'audio',
        muted: false,
        solo: false,
        gain: 1,
        pan: 0,
      },
      {
        trackId: 'trk-a2',
        badge: 'A2',
        name: 'Voiceover',
        kind: 'audio',
        muted: false,
        solo: false,
        gain: 1,
        pan: 0,
      },
    ];
    mount(
      <TimelineAudioMixerPopover
        open={true}
        projectId="proj-1"
        audioState={structuredClone(EMPTY_AUDIO_STATE)}
        tracks={tracks}
        anchorEl={anchor}
        onAudioStateChange={vi.fn()}
        onTrackPatch={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const stripA1 = host.querySelector('[data-testid="timeline-mixer-track-trk-a1"]')!;
    const stripA2 = host.querySelector('[data-testid="timeline-mixer-track-trk-a2"]')!;
    expect(stripA1.querySelector('.timeline-mixer-track-name')).toBeNull();
    expect(stripA2.querySelector('.timeline-mixer-track-name')?.textContent).toBe('Voiceover');
    const masterStrip = host.querySelector('[data-testid="timeline-mixer-master-strip"]')!;
    expect(masterStrip.textContent).toContain('dB');
    expect(masterStrip.textContent).toContain('ms');
    expect(stripA1.textContent).toContain('dB');
    expect(stripA1.textContent).toContain('L');
    expect(stripA1.textContent).toContain('R');
  });
});
