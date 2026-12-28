// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptySpikeProject, makeVideoClip } from '@joy-media/test-fixtures';
import { POINTER_FOCUS_ATTRIBUTE } from './focus-modality.js';
import { TimelinePanel } from './TimelinePanel.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(async () => {
  if (root !== undefined) {
    await act(async () => root?.unmount());
    root = undefined;
  }
  host?.remove();
  host = undefined;
  vi.unstubAllGlobals();
});

describe('5C-02 & 5C-03 live wiring in TimelinePanel.tsx', () => {
  it('numbers visual tracks bottom-up (V2 above V1), audio top-down (A1), preserves custom names, and keeps idle runways quiet', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const base = emptySpikeProject({ trackCount: 2, durationUs: 20_000_000 });
    const comp = base.compositions.root!;
    const vTop = {
      ...comp.tracks[0]!,
      id: 'track-v-top',
      kind: 'video' as const,
      name: 'Titles',
      order: 0,
      clips: [makeVideoClip('c-top', 0, 2_000_000)],
    };
    const vBottom = {
      ...comp.tracks[1]!,
      id: 'track-v-bottom',
      kind: 'video' as const,
      name: 'Video 1',
      order: 1,
      clips: [makeVideoClip('c-bot', 0, 2_000_000)],
    };
    const aFirst = {
      ...comp.tracks[1]!,
      id: 'track-a-1',
      kind: 'video' as const,
      family: 'audio' as const,
      name: 'Dialogue',
      order: 2,
      clips: [],
    };
    const project = {
      ...base,
      compositions: {
        root: {
          ...comp,
          tracks: [vTop, vBottom, aFirst],
        },
      },
    };

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const noop = vi.fn();

    await act(async () => {
      root?.render(
        <TimelinePanel
          project={project}
          playheadUs={0}
          playing={false}
          selectedIds={[]}
          viewport={{ originUs: 0, pixelsPerSecond: 40 }}
          onViewportChange={noop}
          autoFit={false}
          onAutoFitChange={noop}
          onTogglePlayback={noop}
          onSeek={noop}
          onToggleSelection={noop}
          onClearSelection={noop}
          onDispatch={noop}
        />,
      );
    });

    // 5C-02: Visual tracks count bottom-up (V2 above V1), audio top-down (A1), with SVG family icons.
    const trackControlsLabels = [
      ...host.querySelectorAll<HTMLElement>('.timeline-track .timeline-track-controls'),
    ].map((el) => el.getAttribute('aria-label'));
    expect(trackControlsLabels).toEqual([
      'V2 track controls',
      'V1 track controls',
      'A1 track controls',
    ]);
    const familyIcons = [
      ...host.querySelectorAll<HTMLElement>('.timeline-track .timeline-track-family-icon'),
    ].map((el) => el.dataset.trackFamilyIcon);
    expect(familyIcons).toEqual(['visual', 'visual', 'audio']);

    // Custom names survive ("Titles", "Dialogue"), while redundant default "Video 1" is not duplicated.
    // Note: visual tracks display in descending order (`track-v-bottom` order 1 = V2, `track-v-top` order 0 = V1).
    const topTrack = host.querySelector<HTMLElement>('[data-track-id="track-v-top"]')!;
    const botTrack = host.querySelector<HTMLElement>('[data-track-id="track-v-bottom"]')!;
    const audioTrack = host.querySelector<HTMLElement>('[data-track-id="track-a-1"]')!;
    expect(topTrack.querySelector('.timeline-track-label')?.getAttribute('title')).toBe(
      'V1 Titles',
    );
    expect(botTrack.querySelector('.timeline-track-label')?.getAttribute('title')).toBe('V2');
    expect(audioTrack.querySelector('.timeline-track-label')?.getAttribute('title')).toBe(
      'A1 Dialogue',
    );

    // No idle DSP dot when no active DSP effects exist.
    expect(host.querySelectorAll('[data-track-dsp-active="true"]')).toHaveLength(0);

    // 5C-03: Idle runways render ZERO "Audio runway" / "Visual runway" / "Drop compatible media here" noise.
    expect(host.textContent).not.toContain('Audio runway');
    expect(host.textContent).not.toContain('Visual runway');
    expect(host.textContent).not.toContain('Drop compatible media here');

    // Pointer-focused runway + Space MUST NOT activate library (yields to global transport play/pause).
    const runway = host.querySelector<HTMLElement>('.timeline-runway');
    if (runway !== null) {
      expect(runway.dataset.runwayQuiet).toBe('true');
      expect(runway.dataset.runwayDragActive).toBe('false');
      runway.setAttribute(POINTER_FOCUS_ATTRIBUTE, '');
      const pointerSpace = new KeyboardEvent('keydown', {
        key: ' ',
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        runway.dispatchEvent(pointerSpace);
      });
      expect(pointerSpace.defaultPrevented).toBe(false);
    }
  });
});
