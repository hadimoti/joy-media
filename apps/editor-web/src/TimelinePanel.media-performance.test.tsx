// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { act, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import {
  readTimelineClipRenderCount,
  resetTimelineClipRenderCount,
  TimelinePanel,
} from './TimelinePanel.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('TimelinePanel media performance', () => {
  it('measures scrub commits on a 200-clip fixture and enforces an optional baseline budget', async () => {
    class ResizeObserverStub {
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    const project = withClips(
      emptySpikeProject({ trackCount: 1, durationUs: 200_000_000 }),
      'track-0',
      Array.from({ length: 200 }, (_, index) =>
        makeVideoClip(`scrub-${index}`, index * 1_000_000, 1_000_000),
      ),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const noop = vi.fn();
    const durationsMs: number[] = [];
    const baselineMs = Number(process.env.TD13_BASELINE_MS);
    const recordCommit = (_id: string, phase: string, actualDuration: number) => {
      if (phase === 'update') durationsMs.push(actualDuration);
    };

    const render = (playheadUs: number) => (
      <Profiler id="timeline-scrub" onRender={recordCommit}>
        <TimelinePanel
          project={project}
          playheadUs={playheadUs}
          playing={false}
          selectedIds={[]}
          viewport={{ originUs: 0, pixelsPerSecond: 280 }}
          onViewportChange={noop}
          autoFit={false}
          onAutoFitChange={noop}
          onTogglePlayback={noop}
          onSeek={noop}
          onToggleSelection={noop}
          onClearSelection={noop}
          onDispatch={noop}
        />
      </Profiler>
    );

    try {
      resetTimelineClipRenderCount();
      await act(async () => root.render(render(0)));
      expect(container.querySelectorAll('.timeline-clip')).toHaveLength(200);
      expect(readTimelineClipRenderCount()).toBe(200);

      resetTimelineClipRenderCount();
      const scrubSteps = [
        33_333, 66_666, 99_999, 133_332, 166_665, 200_000, 233_333, 266_666, 300_000, 333_333,
      ];
      for (const playheadUs of scrubSteps) {
        await act(async () => root.render(render(playheadUs)));
      }

      // Memoized <TimelineClip> + decoupled snapAnchors: 0 clip re-renders across 10 playhead scrubs!
      expect(readTimelineClipRenderCount()).toBe(0);

      const sorted = [...durationsMs].sort((left, right) => left - right);
      const medianMs = sorted[Math.floor(sorted.length / 2)]!;
      console.info(
        `[T-D13] 200-clip scrub median React commit: ${medianMs.toFixed(3)} ms (${durationsMs.length} updates)`,
      );
      expect(durationsMs).toHaveLength(10);
      expect(Number.isFinite(medianMs)).toBe(true);
      if (Number.isFinite(baselineMs) && baselineMs > 0) {
        expect(medianMs).toBeLessThanOrEqual(baselineMs * 1.1);
      }

      // Horizontal scroll within the 160px bucket updates --timeline-scroll-left and playhead
      // visibility synchronously with 0 React state commits.
      const commitsBeforeScroll = durationsMs.length;
      const scroller = container.querySelector<HTMLElement>('.timeline-tracks')!;
      const playhead = container.querySelector<HTMLElement>(
        '.timeline-tracks-inner > .timeline-playhead',
      )!;
      await act(async () => {
        scroller.scrollLeft = 120;
        scroller.dispatchEvent(new Event('scroll'));
      });
      expect(scroller.style.getPropertyValue('--timeline-scroll-left')).toBe('120px');
      expect(durationsMs).toHaveLength(commitsBeforeScroll);
      // Playhead at 0.333333s * 280px/s = ~93.3px < 120px scrollLeft => hidden behind sticky gutter!
      expect(playhead.style.visibility).toBe('hidden');
      const grid = container.querySelector<HTMLElement>('.timeline-tracks-grid')!;
      expect(grid.style.clipPath).toBe('inset(0px 0px 0px 120px)');

      // Scrubbing playhead past 120px (1.0s => 280px) reveals playhead without React 19 DOM desync,
      // and scrubbing back under 120px (0.2s => 56px) hides it again cleanly.
      await act(async () => root.render(render(1_000_000)));
      expect(playhead.style.visibility).toBe('');
      await act(async () => root.render(render(200_000)));
      expect(playhead.style.visibility).toBe('hidden');
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it('tracks all reactive plugin, missing-media, folder-binding, and agent-route keys in PanelContent memo deps while isolating scrub & zoom', () => {
    const appPath = './App.tsx';
    const appSource = readFileSync(fileURLToPath(new URL(appPath, import.meta.url)), 'utf8');
    const baseBlock = appSource.match(/const baseStaticDeps = \[([\s\S]*?)\];/)?.[1] ?? '';
    expect(baseBlock).toContain('context.loadProjectAssetBlob');
    expect(baseBlock).toContain('context.getProjectWaveformWitness');
    expect(baseBlock).toContain('context.folderBoundForTimeline');
    expect(baseBlock).toContain('context.confirmedSavedRevision');
    expect(baseBlock).toContain('context.missingMediaTick');
    expect(baseBlock).toContain('context.pluginRevision');
    expect(baseBlock).not.toContain('context.state.playheadUs');
    expect(baseBlock).not.toContain('context.timelineViewport');
    expect(baseBlock).not.toContain('context.agentContext');

    const zoomOnlyBlock =
      appSource.match(
        /\?\s*baseStaticDeps\s*:\s*isStaticOnZoomOnly\s*\?\s*\[([^\]]*)\]\s*:\s*undefined;/,
      )?.[1] ?? '';
    expect(zoomOnlyBlock).toContain('context.nativeApprovalRequired');
    expect(zoomOnlyBlock).toContain('context.activeAgentRoute');
    expect(zoomOnlyBlock).not.toContain('context.timelineViewport');
  });
});
