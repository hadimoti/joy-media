// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptySpikeProject, makeVideoClip } from '@joy-media/test-fixtures';
import { TimelinePanel } from './TimelinePanel.js';
import {
  cleanTimelineClipDisplayName,
  computeClipHeaderVisibility,
  stickyClipNameOffsetPx,
  TIMELINE_CLIP_KIND_GEOMETRY,
  timelineClipGeometryForKind,
  type TimelineClipChromeKind,
} from './timeline-clip-chrome.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | undefined;
let mountedHost: HTMLElement | undefined;

afterEach(async () => {
  if (mountedRoot !== undefined) {
    await act(async () => mountedRoot?.unmount());
    mountedRoot = undefined;
  }
  mountedHost?.remove();
  mountedHost = undefined;
});

const clipChromeCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'timeline-clip-chrome.css'),
  'utf8',
);

describe('5B-07: Per-kind clip heights, headers and sticky visible names', () => {
  it('defines tailored height and preview geometry for every timeline clip kind', () => {
    const requiredKinds: readonly TimelineClipChromeKind[] = [
      'video',
      'image',
      'audio',
      'text',
      'caption',
      'adjust',
      'effect',
      'motion',
      'html',
      'scene3d',
      'transition',
    ];
    for (const kind of requiredKinds) {
      const geom = timelineClipGeometryForKind(kind);
      expect(geom.kind).toBe(kind);
      expect(geom.heightPx).toBeGreaterThanOrEqual(24);
      expect(geom.headerHeightPx).toBeGreaterThanOrEqual(16);
    }
    expect(TIMELINE_CLIP_KIND_GEOMETRY.video.previewMode).toBe('filmstrip');
    expect(TIMELINE_CLIP_KIND_GEOMETRY.audio.previewMode).toBe('waveform');
    expect(TIMELINE_CLIP_KIND_GEOMETRY.text.previewMode).toBe('text-snippet');
    expect(TIMELINE_CLIP_KIND_GEOMETRY.caption.previewMode).toBe('caption-line');
    expect(TIMELINE_CLIP_KIND_GEOMETRY.adjust.previewMode).toBe('badge-bar');
    expect(TIMELINE_CLIP_KIND_GEOMETRY.html.previewMode).toBe('scene-preview');
    expect(TIMELINE_CLIP_KIND_GEOMETRY.scene3d.previewMode).toBe('scene-preview');
    expect(TIMELINE_CLIP_KIND_GEOMETRY.transition.previewMode).toBe('junction');
    expect(TIMELINE_CLIP_KIND_GEOMETRY.video.heightPx).toBeGreaterThan(
      TIMELINE_CLIP_KIND_GEOMETRY.text.heightPx,
    );
  });

  it('keeps sticky-left names readable when a long clip starts offscreen and bounds against the right edge', () => {
    expect(stickyClipNameOffsetPx(100, 50, 600)).toBe(0);
    expect(stickyClipNameOffsetPx(100, 320, 600)).toBe(220);
    expect(stickyClipNameOffsetPx(100, 900, 600, 48)).toBe(552);
    expect(clipChromeCss).toContain('.timeline-clip-name-sticky');
    expect(clipChromeCss).toContain('position: sticky;');
    expect(clipChromeCss).toContain('.timeline-clip-label[hidden]');
    expect(clipChromeCss).toContain(':focus-visible:not([data-joy-pointer-focus])');
    // 5B-10: Single owner-approved 1.5px clip perimeter without stacked outline/box-shadow frames.
    expect(clipChromeCss).toContain('border: 1.5px solid var(--joy-accent, #ffd568);');
    expect(clipChromeCss).toContain('box-shadow: none;');
    // Owner UI Law: clip title strip must remain transparent (never black fill/scrim).
    expect(clipChromeCss).toContain('background: transparent;');
    expect(clipChromeCss).not.toContain('rgba(0, 0, 0, 0.72)');
  });

  it('drops secondary duration/flags/badges on narrow clips before names/icons overlap and removes raw metadata clutter', () => {
    const wide = computeClipHeaderVisibility(220, { flagCount: 2, hasBadge: true });
    expect(wide).toEqual({
      showIcon: true,
      showName: true,
      showBadge: true,
      showFlags: true,
      showDuration: true,
    });

    // Narrower clip hides duration first while keeping name/icon/badge/flags.
    const medium = computeClipHeaderVisibility(155, { flagCount: 2, hasBadge: true });
    expect(medium.showName).toBe(true);
    expect(medium.showDuration).toBe(false);

    // Tight clip hides duration, flags, and speed badge before hiding name/icon.
    const narrow = computeClipHeaderVisibility(68, { flagCount: 2, hasBadge: true });
    expect(narrow).toEqual({
      showIcon: true,
      showName: true,
      showBadge: false,
      showFlags: false,
      showDuration: false,
    });

    // Ultra-narrow clip keeps icon only without colliding text.
    const tiny = computeClipHeaderVisibility(32, { flagCount: 2, hasBadge: true });
    expect(tiny).toEqual({
      showIcon: true,
      showName: false,
      showBadge: false,
      showFlags: false,
      showDuration: false,
    });

    expect(cleanTimelineClipDisplayName('C:\\Media\\B-Roll_Shot04.mp4')).toBe('B-Roll_Shot04');
    expect(cleanTimelineClipDisplayName(`joylib-${'a'.repeat(64)}`)).toBe('Clip');
    expect(cleanTimelineClipDisplayName('  ')).toBe('Clip');
  });

  it('renders a single sticky clip label once on wide clips (no duplicate name) and hides it on narrow clips', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const base = emptySpikeProject({ trackCount: 1, durationUs: 30_000_000 });
    const composition = base.compositions.root!;
    const wideClip = makeVideoClip('wide-1', 0, 5_000_000);
    const narrowClip = makeVideoClip('narrow-1', 6_000_000, 1_000_000);
    const project = {
      ...base,
      compositions: {
        root: {
          ...composition,
          tracks: [{ ...composition.tracks[0]!, clips: [wideClip, narrowClip] }],
        },
      },
    };
    mountedHost = document.createElement('div');
    document.body.appendChild(mountedHost);
    mountedRoot = createRoot(mountedHost);
    const noop = vi.fn();
    await act(async () => {
      mountedRoot?.render(
        <TimelinePanel
          project={project}
          playheadUs={0}
          playing={false}
          selectedIds={[]}
          viewport={{ originUs: 0, pixelsPerSecond: 40 }}
          assetDisplayNames={{ [wideClip.assetId]: 'IntroCut.mp4' }}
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

    const wideEl = mountedHost.querySelector<HTMLElement>('[data-clip-id="wide-1"]')!;
    expect(wideEl.querySelectorAll('.timeline-clip-label')).toHaveLength(1);
    expect(wideEl.querySelectorAll('.timeline-clip-name-sticky')).toHaveLength(1);
    const wideLabel = wideEl.querySelector<HTMLElement>('.timeline-clip-label')!;
    expect(wideLabel.hidden).toBe(false);
    expect(wideLabel.textContent?.trim()).toBe('IntroCut');
    const wideChromeText =
      wideEl.querySelector<HTMLElement>('.timeline-clip-chrome')?.textContent ?? '';
    // Name appears ONCE (never duplicated as "IntroCut IntroCut").
    expect(wideChromeText.split('IntroCut').length - 1).toBe(1);

    // Narrow 40px clip (< 48px chrome / < 52px name) does not render a colliding visible label.
    const narrowEl = mountedHost.querySelector<HTMLElement>('[data-clip-id="narrow-1"]')!;
    const narrowVisibleLabel = narrowEl.querySelector<HTMLElement>(
      '.timeline-clip-label:not([hidden])',
    );
    expect(narrowVisibleLabel).toBeNull();
    vi.unstubAllGlobals();
  });

  it('suppresses playback speed badges on text and non-media clips even when playbackRate !== 1 while keeping video speed badges (BUG-P11-JC-21)', async () => {
    vi.stubGlobal('ResizeObserver', undefined);
    const base = emptySpikeProject({ trackCount: 1, durationUs: 15_000_000 });
    const composition = base.compositions.root!;
    const textClip = { ...makeVideoClip('text-1', 0, 4_000_000), playbackRate: 2.27 };
    const videoClip = { ...makeVideoClip('vid-1', 5_000_000, 5_000_000), playbackRate: 2 };
    const project = {
      ...base,
      compositions: {
        root: {
          ...composition,
          tracks: [{ ...composition.tracks[0]!, clips: [textClip, videoClip] }],
        },
      },
    };
    mountedHost = document.createElement('div');
    document.body.appendChild(mountedHost);
    mountedRoot = createRoot(mountedHost);
    const noop = vi.fn();
    await act(async () => {
      mountedRoot?.render(
        <TimelinePanel
          project={project}
          playheadUs={0}
          playing={false}
          selectedIds={[]}
          viewport={{ originUs: 0, pixelsPerSecond: 60 }}
          elementKinds={{ 'text-1': 'text', 'vid-1': 'video' }}
          assetDisplayNames={{
            [textClip.assetId]: 'Clean Title',
          }}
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

    const textEl = mountedHost.querySelector<HTMLElement>('[data-clip-id="text-1"]')!;
    expect(textEl.querySelector('.timeline-clip-badge')).toBeNull();
    expect(textEl.textContent).not.toContain('2.27');

    const vidEl = mountedHost.querySelector<HTMLElement>('[data-clip-id="vid-1"]')!;
    expect(vidEl.querySelector('.timeline-clip-badge')?.textContent).toContain('2×');
    vi.unstubAllGlobals();
  });
});
