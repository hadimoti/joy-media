import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import {
  continuousNonVideoSegment,
  playbackNextForProject,
  playbackStartForProject,
  programPlaybackEndUs,
} from './timeline-nested-playback.js';

function makeMixedTimeline(): { project: SpikeProject; authority: JoyProjectV1 } {
  const base = emptySpikeProject({ durationUs: 12_000_000, trackCount: 2 });
  const withVideo = withClips(base, 'track-0', [
    makeVideoClip('v1', 0, 2_000_000, { assetId: 'intro.mp4' }),
  ]);
  const withAudio = withClips(withVideo, 'track-1', [
    makeVideoClip('a1', 3_000_000, 6_000_000, { assetId: 'narration.wav' }),
  ]);
  const root = withAudio.compositions.root!;
  const project: SpikeProject = {
    ...withAudio,
    compositions: {
      ...withAudio.compositions,
      root: {
        ...root,
        tracks: [
          { ...root.tracks[0]!, family: 'visual' },
          { ...root.tracks[1]!, family: 'audio' },
        ],
      },
    },
  };
  const authority = {
    assets: {
      'intro.mp4': { id: 'intro.mp4', kind: 'video' },
      'narration.wav': { id: 'narration.wav', kind: 'audio' },
    },
    pluginData: {
      'joy.timelineElementKinds': { v1: 'video', a1: 'audio' },
    },
    timelineTrackDeck: {
      rows: [
        { compositionId: 'root', trackId: 'track-0', family: 'visual', enabled: true, solo: false },
        { compositionId: 'root', trackId: 'track-1', family: 'audio', enabled: true, solo: false },
      ],
    },
  } as unknown as JoyProjectV1;
  return { project, authority };
}

describe('continuous gap-crossing & mixed-track timeline playback', () => {
  it('plays Video 0..2s, crosses empty gap 2..3s, plays Audio 3..9s, and stops at 9s', () => {
    const { project, authority } = makeMixedTimeline();
    const onUnsupported = vi.fn();

    expect(programPlaybackEndUs(project, authority)).toBe(9_000_000);

    // Start at 0s -> begins in Video 1 (0..2s)
    expect(playbackStartForProject(project, authority, 0, onUnsupported)).toBe(0);
    expect(continuousNonVideoSegment(project, authority, 0)).toBeUndefined();

    // End of Video 1 (2s) -> continues smoothly at 2s across 2..3s gap and 3..9s audio
    expect(playbackNextForProject(project, authority, 2_000_000, onUnsupported)).toBe(2_000_000);
    expect(continuousNonVideoSegment(project, authority, 2_000_000)).toEqual({
      startUs: 2_000_000,
      endUs: 9_000_000,
      handoff: 'program-end',
    });

    // At true program end (9s): stops when Loop is off, wraps to 0 when Loop is on
    expect(
      playbackNextForProject(project, authority, 9_000_000, onUnsupported, { loop: false }),
    ).toBeUndefined();
    expect(
      playbackNextForProject(project, authority, 9_000_000, onUnsupported, { loop: true }),
    ).toBe(0);
    expect(continuousNonVideoSegment(project, authority, 9_000_000)).toBeUndefined();
    expect(onUnsupported).not.toHaveBeenCalled();
  });

  it('starts from seeked playhead inside empty gap (2.5s) or standalone audio (4s) without wrapping to 0', () => {
    const { project, authority } = makeMixedTimeline();
    const onUnsupported = vi.fn();

    // Seeking to 2.5s (inside empty gap 2..3s)
    expect(playbackStartForProject(project, authority, 2_500_000, onUnsupported)).toBe(2_500_000);
    expect(continuousNonVideoSegment(project, authority, 2_500_000)).toEqual({
      startUs: 2_500_000,
      endUs: 9_000_000,
      handoff: 'program-end',
    });

    // Seeking to 4.0s (inside Audio 3..9s past the 0..2s video clip)
    expect(playbackStartForProject(project, authority, 4_000_000, onUnsupported)).toBe(4_000_000);
    expect(continuousNonVideoSegment(project, authority, 4_000_000)).toEqual({
      startUs: 4_000_000,
      endUs: 9_000_000,
      handoff: 'program-end',
    });

    // Starting at or past true program end wraps back to 0
    expect(playbackStartForProject(project, authority, 9_000_000, onUnsupported)).toBe(0);
    expect(playbackStartForProject(project, authority, 11_000_000, onUnsupported)).toBe(0);
    expect(onUnsupported).not.toHaveBeenCalled();
  });

  it('traverses a gap between two video clips (0..2s and 4..6s) smoothly and hands off to the second video at 4s', () => {
    const project = withClips(emptySpikeProject({ durationUs: 10_000_000 }), 'track-0', [
      makeVideoClip('v1', 0, 2_000_000, { assetId: 'clip-1.mp4' }),
      makeVideoClip('v2', 4_000_000, 2_000_000, { assetId: 'clip-2.mp4' }),
    ]);
    const onUnsupported = vi.fn();

    expect(programPlaybackEndUs(project)).toBe(6_000_000);

    // At end of v1 (2s): stays at 2s (does NOT jump straight to 4s) and runs gap clock until 4s
    expect(playbackNextForProject(project, undefined, 2_000_000, onUnsupported)).toBe(2_000_000);
    expect(continuousNonVideoSegment(project, undefined, 2_000_000)).toEqual({
      startUs: 2_000_000,
      endUs: 4_000_000,
      handoff: 'next-video',
    });

    // Seeking inside the gap (3s) starts from 3s and hands off to v2 at 4s
    expect(playbackStartForProject(project, undefined, 3_000_000, onUnsupported)).toBe(3_000_000);
    expect(continuousNonVideoSegment(project, undefined, 3_000_000)).toEqual({
      startUs: 3_000_000,
      endUs: 4_000_000,
      handoff: 'next-video',
    });

    // At 4s: v2 owns playback (no longer a non-video segment)
    expect(continuousNonVideoSegment(project, undefined, 4_000_000)).toBeUndefined();

    // At 6s (end of v2): stops unless Loop is enabled
    expect(
      playbackNextForProject(project, undefined, 6_000_000, onUnsupported, { loop: false }),
    ).toBeUndefined();
    expect(
      playbackNextForProject(project, undefined, 6_000_000, onUnsupported, { loop: true }),
    ).toBe(0);
    expect(onUnsupported).not.toHaveBeenCalled();
  });

  it('traverses a leading empty gap (0..2s) before the first video clip (2..5s)', () => {
    const project = withClips(emptySpikeProject({ durationUs: 10_000_000 }), 'track-0', [
      makeVideoClip('v1', 2_000_000, 3_000_000, { assetId: 'clip-1.mp4' }),
    ]);
    const onUnsupported = vi.fn();

    expect(programPlaybackEndUs(project)).toBe(5_000_000);
    expect(playbackStartForProject(project, undefined, 0, onUnsupported)).toBe(0);
    expect(continuousNonVideoSegment(project, undefined, 0)).toEqual({
      startUs: 0,
      endUs: 2_000_000,
      handoff: 'next-video',
    });
  });

  it('continues past video into HTML scenes, still images, and overlapping audio-to-video handoffs', () => {
    const base = emptySpikeProject({ durationUs: 12_000_000, trackCount: 2 });
    const withVisual = withClips(base, 'track-0', [
      makeVideoClip('v1', 0, 2_000_000, { assetId: 'a.mp4' }),
      makeVideoClip('html-title', 3_000_000, 2_000_000, { assetId: 'scene-1' }),
      makeVideoClip('v2', 6_000_000, 2_000_000, { assetId: 'b.mp4' }),
    ]);
    const withAudio = withClips(withVisual, 'track-1', [
      makeVideoClip('bed', 2_500_000, 6_500_000, { assetId: 'custom-track-name' }),
    ]);
    const root = withAudio.compositions.root!;
    const project: SpikeProject = {
      ...withAudio,
      compositions: {
        ...withAudio.compositions,
        root: {
          ...root,
          tracks: [
            { ...root.tracks[0]!, family: 'visual' },
            { ...root.tracks[1]!, family: 'audio' },
          ],
        },
      },
    };
    const authority = {
      assets: {
        'a.mp4': { id: 'a.mp4', kind: 'video' },
        'b.mp4': { id: 'b.mp4', kind: 'video' },
      },
      pluginData: {
        'joy.timelineElementKinds': { v1: 'video', 'html-title': 'html-scene', v2: 'video' },
      },
    } as unknown as JoyProjectV1;

    // Audio bed extends to 9s, past v2 (8s)
    expect(programPlaybackEndUs(project, authority)).toBe(9_000_000);
    // From 2s (after v1), crosses gap + html-title up to v2 at 6s
    expect(continuousNonVideoSegment(project, authority, 2_000_000)).toEqual({
      startUs: 2_000_000,
      endUs: 6_000_000,
      handoff: 'next-video',
    });
    // From 8s (after v2), continues through audio tail up to 9s
    expect(continuousNonVideoSegment(project, authority, 8_000_000)).toEqual({
      startUs: 8_000_000,
      endUs: 9_000_000,
      handoff: 'program-end',
    });
  });

  it('returns undefined cleanly on an empty timeline', () => {
    const empty = emptySpikeProject({ durationUs: 10_000_000 });
    const onUnsupported = vi.fn();
    expect(programPlaybackEndUs(empty)).toBe(0);
    expect(playbackStartForProject(empty, undefined, 0, onUnsupported)).toBeUndefined();
    expect(playbackNextForProject(empty, undefined, 0, onUnsupported)).toBeUndefined();
    expect(continuousNonVideoSegment(empty, undefined, 0)).toBeUndefined();
    expect(onUnsupported).not.toHaveBeenCalled();
  });

  it('wires continuous gap clock and loop-aware end handling in App.tsx', () => {
    const appSource = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
    expect(appSource).toContain('continuousNonVideoSegment(');
    expect(appSource).toContain("mode: 'gap'");
    expect(appSource).toContain("owner.handoff === 'next-video'");
    expect(appSource).toContain('{ loop: monitorLoopRef.current }');
  });
});
