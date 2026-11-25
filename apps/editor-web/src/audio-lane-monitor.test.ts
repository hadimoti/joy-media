import { describe, expect, it, vi } from 'vitest';
import {
  buildReferenceSpikeProject,
  makeCompositionClip,
  makeVideoClip,
} from '@joy-media/test-fixtures';
import { EMPTY_AUDIO_STATE } from './audio-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { AudioLaneMonitor, type AudioLaneMonitorInput } from './audio-lane-monitor.js';
import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';

function setup() {
  const timeline = buildReferenceSpikeProject();
  const root = timeline.compositions.root!;
  const clip = makeVideoClip('voice-detached-audio', 1_000_000, 2_000_000, {
    assetId: 'voice.wav',
    sourceInUs: 3_000_000,
  });
  const project = {
    ...timeline,
    compositions: {
      ...timeline.compositions,
      root: {
        ...root,
        tracks: [
          ...root.tracks,
          {
            id: 'A1',
            kind: 'video' as const,
            family: 'audio' as const,
            order: -1,
            enabled: true,
            clips: [clip],
          },
        ],
      },
    },
  };
  const nodes: {
    readonly source: {
      buffer?: unknown;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
      onended?: () => void;
    };
    readonly gain: {
      gain: { value: number };
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    };
    readonly pan: {
      pan: { value: number };
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    };
    readonly buffer: { copyToChannel: ReturnType<typeof vi.fn> };
  }[] = [];
  const startGainValues: number[] = [];
  let latestBuffer = { copyToChannel: vi.fn() };
  let latestNodes: (typeof nodes)[number] | undefined;
  const context = {
    currentTime: 10,
    sampleRate: 48_000,
    destination: {},
    createBuffer: vi.fn(() => {
      latestBuffer = { copyToChannel: vi.fn() };
      return latestBuffer;
    }),
    createBufferSource: vi.fn(() => {
      const source = {
        start: vi.fn(() => {
          if (latestNodes !== undefined) startGainValues.push(latestNodes.gain.gain.value);
        }),
        stop: vi.fn(),
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      const gain = { gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
      const pan = { pan: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
      source.connect.mockReturnValue(gain);
      gain.connect.mockReturnValue(pan);
      pan.connect.mockReturnValue({});
      latestNodes = { source, gain, pan, buffer: latestBuffer };
      nodes.push(latestNodes);
      return source;
    }),
    createGain: vi.fn(() => latestNodes!.gain),
    createStereoPanner: vi.fn(() => latestNodes!.pan),
  } as unknown as AudioContext;
  const audio = {
    ...EMPTY_AUDIO_STATE,
    clips: { [clip.id]: { gain: 0.5, pan: -0.3, mute: false, solo: true } },
    buses: [
      { id: 'master', name: 'Master', gain: 0.8, pan: 0.1, mute: false, solo: false, inputs: [] },
    ],
  };
  const decode = vi.fn(async () => ({
    channels: [new Float32Array([0.25, -0.25]), new Float32Array([0.5, -0.5])],
    sampleRate: 2,
  }));
  const input: AudioLaneMonitorInput = {
    projectId: 'catalog-one',
    timeline: project,
    audio,
    playheadUs: 1_500_000,
    playing: true,
    context,
    decode,
  };
  return { input, nodes, decode, clip, startGainValues };
}

describe('AudioLaneMonitor', () => {
  it('decodes the same-source clip window, starts at the current timeline offset, and applies gain/pan', async () => {
    const { input, nodes, decode, clip } = setup();
    const monitor = new AudioLaneMonitor();
    monitor.sync(input);
    await vi.waitFor(() => expect(nodes).toHaveLength(1));
    expect(decode).toHaveBeenCalledWith(
      expect.objectContaining(clip),
      'voice.wav',
      48_000,
      expect.any(AbortSignal),
    );
    expect(nodes[0]!.buffer.copyToChannel).toHaveBeenCalledTimes(2);
    expect(nodes[0]!.source.buffer).toBe(nodes[0]!.buffer);
    expect(nodes[0]!.pan.connect).toHaveBeenCalledWith(input.context.destination);
    expect(nodes[0]!.source.start).toHaveBeenCalledWith(10.01, 0.5);
    expect(nodes[0]!.gain.gain.value).toBeCloseTo(0.4);
    expect(nodes[0]!.pan.pan.value).toBeCloseTo(-0.2);
    monitor.dispose();
    expect(nodes[0]!.source.stop).toHaveBeenCalledOnce();
  });

  it('silences muted/paused clips and seeks to the new clip-local offset', async () => {
    const { input, nodes, decode } = setup();
    const monitor = new AudioLaneMonitor();
    monitor.sync({
      ...input,
      audio: {
        ...input.audio,
        clips: { 'voice-detached-audio': { gain: 1, pan: 0, mute: true, solo: false } },
      },
    });
    expect(nodes).toHaveLength(0);
    expect(decode).not.toHaveBeenCalled();
    monitor.sync(input);
    await vi.waitFor(() => expect(nodes).toHaveLength(1));
    monitor.sync({ ...input, playheadUs: 1_510_000, seekRevision: 1 });
    await vi.waitFor(() => expect(nodes).toHaveLength(2));
    expect(nodes[0]!.source.stop).toHaveBeenCalledOnce();
    expect(nodes[1]!.source.start).toHaveBeenCalledWith(10.01, 0.51);
    monitor.sync({ ...input, playheadUs: 1_510_000, playing: false, seekRevision: 1 });
    expect(nodes[1]!.source.stop).toHaveBeenCalledOnce();
    monitor.dispose();
  });

  it('updates live gain/pan/mute without restarting the decoded voice', async () => {
    const { input, nodes, decode } = setup();
    const monitor = new AudioLaneMonitor();
    monitor.sync(input);
    await vi.waitFor(() => expect(nodes).toHaveLength(1));
    monitor.sync({
      ...input,
      audio: {
        ...input.audio,
        clips: { 'voice-detached-audio': { gain: 0.25, pan: 0.6, mute: false, solo: true } },
      },
    });
    expect(nodes[0]!.source.stop).not.toHaveBeenCalled();
    expect(nodes[0]!.gain.gain.value).toBeCloseTo(0.2);
    expect(nodes[0]!.pan.pan.value).toBeCloseTo(0.7);
    expect(decode).toHaveBeenCalledOnce();
    monitor.dispose();
  });

  it('ignores clip Solo on occurrences excluded by a track Solo', async () => {
    const { input, nodes, decode, clip } = setup();
    const root = input.timeline.compositions.root!;
    const audibleTrack = root.tracks.find((track) => track.id === 'A1')!;
    const excludedClip = { ...clip, id: 'excluded-voice', assetId: 'excluded.wav' };
    const timeline = {
      ...input.timeline,
      compositions: {
        ...input.timeline.compositions,
        root: {
          ...root,
          tracks: [
            { ...audibleTrack, solo: true },
            {
              ...audibleTrack,
              id: 'A2',
              order: 1,
              solo: false,
              clips: [excludedClip],
            },
          ],
        },
      },
    };
    const visual = {
      ...INITIAL_EDITOR_PROJECT,
      assets: {
        'voice.wav': { kind: 'audio' },
        'excluded.wav': { kind: 'audio' },
      },
    } as unknown as NonNullable<AudioLaneMonitorInput['visual']>;
    const monitor = new AudioLaneMonitor();
    monitor.sync({
      ...input,
      timeline,
      visual,
      audio: {
        ...input.audio,
        clips: {
          'voice-detached-audio': { gain: 1, pan: 0, mute: false, solo: false },
          'excluded-voice': { gain: 1, pan: 0, mute: false, solo: true },
        },
      },
    });

    await vi.waitFor(() => expect(nodes).toHaveLength(1));
    expect(decode).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'voice-detached-audio' }),
      'voice.wav',
      48_000,
      expect.any(AbortSignal),
    );
    monitor.dispose();
  });

  it('keeps a reused nested clip Solo eligible when another instance is track-muted', async () => {
    const { input, nodes, decode, clip } = setup();
    const root = input.timeline.compositions.root!;
    const childTrack = {
      ...root.tracks.find((track) => track.id === 'A1')!,
      family: 'audio' as const,
      clips: [clip],
    };
    const timeline = {
      ...input.timeline,
      compositions: {
        root: {
          ...root,
          tracks: [
            {
              ...root.tracks[0]!,
              id: 'parent-audible',
              family: 'audio' as const,
              clips: [makeCompositionClip('compound-audible', 0, 3_000_000, 'child', 0)],
            },
            {
              ...root.tracks[0]!,
              id: 'parent-muted',
              family: 'audio' as const,
              muted: true,
              clips: [makeCompositionClip('compound-muted', 0, 3_000_000, 'child', 0)],
            },
          ],
        },
        child: { ...root, id: 'child', tracks: [childTrack] },
      },
    };
    const monitor = new AudioLaneMonitor();
    monitor.sync({ ...input, timeline, playheadUs: 1_500_000 });

    await vi.waitFor(() => expect(nodes).toHaveLength(1));
    expect(decode).toHaveBeenCalledOnce();
    expect(decode).toHaveBeenCalledWith(
      expect.objectContaining({
        id: clip.id,
        compositionPath: ['compound-audible', clip.id],
      }),
      'voice.wav',
      48_000,
      expect.any(AbortSignal),
    );
    monitor.dispose();
  });

  it('lets eligible embedded-video audio Solo suppress detached WAV preview', () => {
    const { input, nodes, decode, clip } = setup();
    const root = input.timeline.compositions.root!;
    const embeddedClip = makeVideoClip('embedded-video', 1_000_000, 2_000_000, {
      assetId: 'camera.mp4',
    });
    const timeline = {
      ...input.timeline,
      compositions: {
        ...input.timeline.compositions,
        root: {
          ...root,
          tracks: [
            ...root.tracks,
            { ...root.tracks[0]!, id: 'V2', family: 'visual' as const, clips: [embeddedClip] },
          ],
        },
      },
    };
    const visual = {
      ...INITIAL_EDITOR_PROJECT,
      assets: {
        'voice.wav': { kind: 'audio' },
        'camera.mp4': { kind: 'video' },
      },
    } as unknown as NonNullable<AudioLaneMonitorInput['visual']>;
    const monitor = new AudioLaneMonitor();
    monitor.sync({
      ...input,
      timeline,
      visual,
      audio: {
        ...input.audio,
        clips: {
          [clip.id]: { gain: 0.5, pan: 0, mute: false, solo: false },
          [embeddedClip.id]: { gain: 1, pan: 0, mute: false, solo: true },
        },
      },
    });

    expect(decode).not.toHaveBeenCalled();
    expect(nodes).toHaveLength(0);
    monitor.dispose();
  });

  it('rechecks full-source Solo eligibility when a pending audio decode completes', async () => {
    const { input, nodes, clip, startGainValues } = setup();
    const root = input.timeline.compositions.root!;
    const excludedClip = { ...clip, id: 'excluded-voice', assetId: 'excluded.wav' };
    const timeline = {
      ...input.timeline,
      compositions: {
        ...input.timeline.compositions,
        root: {
          ...root,
          tracks: [
            { ...root.tracks.find((track) => track.id === 'A1')!, solo: true },
            {
              ...root.tracks.find((track) => track.id === 'A1')!,
              id: 'A2',
              order: 1,
              solo: false,
              clips: [excludedClip],
            },
          ],
        },
      },
    };
    const visual = {
      ...INITIAL_EDITOR_PROJECT,
      assets: {
        'voice.wav': { kind: 'audio' },
        'excluded.wav': { kind: 'audio' },
      },
    } as unknown as NonNullable<AudioLaneMonitorInput['visual']>;
    let finishDecode!: (value: { channels: Float32Array[]; sampleRate: number }) => void;
    const decode: AudioLaneMonitorInput['decode'] = () =>
      new Promise((resolve) => {
        finishDecode = resolve;
      });
    const monitor = new AudioLaneMonitor();
    const initial = {
      ...input,
      timeline,
      visual,
      decode,
      audio: {
        ...input.audio,
        clips: {
          [clip.id]: { gain: 0.5, pan: 0, mute: false, solo: false },
          'excluded-voice': { gain: 1, pan: 0, mute: false, solo: false },
        },
      },
    };
    monitor.sync(initial);
    expect(finishDecode).toBeTypeOf('function');
    monitor.sync({
      ...initial,
      audio: {
        ...initial.audio,
        clips: {
          ...initial.audio.clips,
          'excluded-voice': { gain: 1, pan: 0, mute: false, solo: true },
        },
      },
    });

    finishDecode({ channels: [new Float32Array([0.25, -0.25])], sampleRate: 2 });
    await vi.waitFor(() => expect(nodes).toHaveLength(1));
    expect(startGainValues[0]).toBeCloseTo(0.4);
    expect(nodes[0]!.gain.gain.value).toBeCloseTo(0.4);
    monitor.dispose();
  });

  it('rebuilds audio occurrences when visual Deck solo changes on the same timeline object', async () => {
    const { input, nodes } = setup();
    const root = input.timeline.compositions.root!;
    const firstTrack = root.tracks.find((track) => track.id === 'A1')!;
    const secondClip = { ...firstTrack.clips[0]!, id: 'second-voice', assetId: 'second.wav' };
    const timeline = {
      ...input.timeline,
      compositions: {
        ...input.timeline.compositions,
        root: {
          ...root,
          tracks: [...root.tracks, { ...firstTrack, id: 'A2', order: 1, clips: [secondClip] }],
        },
      },
    };
    const monitor = new AudioLaneMonitor();
    const initial = { ...input, timeline, audio: { ...input.audio, clips: {} } };
    monitor.sync(initial);
    await vi.waitFor(() => expect(nodes).toHaveLength(2));

    const visual = {
      timelineTrackDeck: {
        schemaVersion: 1,
        rows: [
          {
            compositionId: root.id,
            trackId: 'A1',
            family: 'audio',
            order: 0,
            enabled: true,
            locked: false,
            solo: true,
          },
          {
            compositionId: root.id,
            trackId: 'A2',
            family: 'audio',
            order: 1,
            enabled: true,
            locked: false,
            solo: false,
          },
        ],
      },
    } as unknown as NonNullable<AudioLaneMonitorInput['visual']>;
    expect(
      flattenRootTimelineVideoClips(timeline, 'audio', visual).filter((clip) => clip.isTrackMuted),
    ).toHaveLength(1);
    monitor.sync({
      ...initial,
      visual,
    });

    expect(nodes.map((node) => node.gain.gain.value)).toContain(0);
    monitor.dispose();
  });

  it('keeps active decode slots until cancelled work settles across rapid seeks', async () => {
    const { input, nodes, clip } = setup();
    const root = input.timeline.compositions.root!;
    const successor = { ...clip, id: 'voice-same-time', assetId: 'second.wav' };
    const timeline = {
      ...input.timeline,
      compositions: {
        ...input.timeline.compositions,
        root: {
          ...root,
          tracks: root.tracks.map((track) =>
            track.id === 'A1' ? { ...track, clips: [clip, successor] } : track,
          ),
        },
      },
    };
    const pending: {
      signal: AbortSignal;
      settle: (value: { channels: Float32Array[]; sampleRate: number }) => void;
    }[] = [];
    const decode: AudioLaneMonitorInput['decode'] = async (_clip, _assetId, _rate, signal) =>
      new Promise((settle) => pending.push({ signal, settle }));
    const monitor = new AudioLaneMonitor();
    const active = {
      ...input,
      timeline,
      decode,
      audio: { ...input.audio, clips: {} },
    };
    monitor.sync(active);
    expect(pending).toHaveLength(2);
    for (let revision = 1; revision <= 18; revision += 1) {
      monitor.sync({ ...active, seekRevision: revision, playheadUs: 1_600_000 });
    }
    expect(pending).toHaveLength(2);
    expect(pending.every((entry) => entry.signal.aborted)).toBe(true);
    const decoded = { channels: [new Float32Array([0.25, -0.25])], sampleRate: 2 };
    pending[0]!.settle(decoded);
    pending[1]!.settle(decoded);
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    expect(nodes).toHaveLength(0);
    expect(pending.slice(2).every((entry) => !entry.signal.aborted)).toBe(true);
    pending[2]!.settle(decoded);
    pending[3]!.settle(decoded);
    await vi.waitFor(() => expect(nodes).toHaveLength(2));
    expect(nodes[0]!.source.start).toHaveBeenCalledWith(10.01, 0.6);
    monitor.dispose();
  });

  it('plays the visible child source window and honors a muted compound ancestor', async () => {
    const { input, nodes, decode, clip } = setup();
    const root = input.timeline.compositions.root!;
    const audioTrack = root.tracks.find((track) => track.id === 'A1')!;
    const compound = makeCompositionClip('compound-a', 4_000_000, 900_000, 'child', 1_400_000);
    const parent = { ...root.tracks[0]!, enabled: true, clips: [compound] };
    const timeline = {
      ...input.timeline,
      compositions: {
        root: { ...root, tracks: [parent] },
        child: { ...root, id: 'child', tracks: [audioTrack] },
      },
    };
    const monitor = new AudioLaneMonitor();
    monitor.sync({ ...input, timeline, playheadUs: 4_300_000 });
    await vi.waitFor(() => expect(nodes).toHaveLength(1));
    expect(decode).toHaveBeenCalledWith(
      expect.objectContaining({
        id: clip.id,
        startUs: 4_000_000,
        sourceInUs: 3_400_000,
        durationUs: 900_000,
        compositionPath: ['compound-a', clip.id],
      }),
      'voice.wav',
      48_000,
      expect.any(AbortSignal),
    );
    expect(nodes[0]!.source.start).toHaveBeenCalledWith(10.01, 0.3);
    monitor.sync({
      ...input,
      playheadUs: 4_300_000,
      timeline: {
        ...timeline,
        compositions: {
          ...timeline.compositions,
          root: { ...timeline.compositions.root, tracks: [{ ...parent, muted: true }] },
        },
      },
    });
    expect(nodes[0]!.gain.gain.value).toBe(0);
    expect(decode).toHaveBeenCalledOnce();
    monitor.dispose();
  });

  it('does not decode unsupported remaps or retain nodes across a project switch', async () => {
    const { input, nodes, decode, clip } = setup();
    const remapped = {
      ...clip,
      timeRemap: {
        version: 2 as const,
        direction: 'forward' as const,
        keyframes: [{ timeUs: 0, sourceTimeUs: 3_000_000, interpolation: 'hold' as const }],
      },
    };
    const remapProject = {
      ...input.timeline,
      compositions: {
        ...input.timeline.compositions,
        root: {
          ...input.timeline.compositions.root!,
          tracks: input.timeline.compositions.root!.tracks.map((track) =>
            track.id === 'A1' ? { ...track, clips: [remapped] } : track,
          ),
        },
      },
    };
    const monitor = new AudioLaneMonitor();
    monitor.sync({ ...input, timeline: remapProject });
    expect(decode).not.toHaveBeenCalled();
    monitor.sync(input);
    await vi.waitFor(() => expect(nodes).toHaveLength(1));
    monitor.sync({ ...input, projectId: 'catalog-two' });
    expect(nodes[0]!.source.stop).toHaveBeenCalledOnce();
    monitor.dispose();
  });
});
