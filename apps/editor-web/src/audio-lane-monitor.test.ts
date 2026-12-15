import { describe, expect, it, vi } from 'vitest';
import {
  buildReferenceSpikeProject,
  makeCompositionClip,
  makeVideoClip,
} from '@joy-media/test-fixtures';
import { EMPTY_AUDIO_STATE } from './audio-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { AudioLaneMonitor, type AudioLaneMonitorInput } from './audio-lane-monitor.js';
import { connectPreviewMixSource, createPreviewMixBus } from './preview-mix-bus.js';
import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';
import {
  audioOnlyPlacements,
  audioOnlySegment,
  silentTrackPlaybackEnd,
} from './audio-only-playback.js';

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
  const splitters: { connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] =
    [];
  const analysers: {
    fftSize: number;
    disconnect: ReturnType<typeof vi.fn>;
    getFloatTimeDomainData: ReturnType<typeof vi.fn>;
  }[] = [];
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
    createChannelSplitter: vi.fn(() => {
      const splitter = { connect: vi.fn(), disconnect: vi.fn() };
      splitters.push(splitter);
      return splitter;
    }),
    createAnalyser: vi.fn(() => {
      const analyser = { fftSize: 2048, disconnect: vi.fn(), getFloatTimeDomainData: vi.fn() };
      analysers.push(analyser);
      return analyser;
    }),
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
  return { input, nodes, decode, clip, startGainValues, splitters, analysers };
}

describe('AudioLaneMonitor', () => {
  it('keeps audio-only gaps and gives visual video its existing transport', () => {
    const { input, clip } = setup();
    const root = input.timeline.compositions.root!;
    const audioTrack = root.tracks.find((track) => track.family === 'audio')!;
    const second = { ...clip, id: 'second', startUs: 5_000_000, durationUs: 1_000_000 };
    const timeline = {
      ...input.timeline,
      compositions: {
        ...input.timeline.compositions,
        root: { ...root, tracks: [{ ...audioTrack, clips: [clip, second] }] },
      },
    };
    const placements = audioOnlyPlacements(timeline, INITIAL_EDITOR_PROJECT);
    expect(audioOnlySegment(placements, 0)).toEqual({ startUs: 0, endUs: 6_000_000 });
    expect(audioOnlySegment(placements, 3_000_000)).toEqual({
      startUs: 3_000_000,
      endUs: 6_000_000,
    });
    expect(audioOnlySegment(placements, 6_000_000)).toEqual({
      startUs: 1_000_000,
      endUs: 6_000_000,
    });
    expect(audioOnlyPlacements(input.timeline, INITIAL_EDITOR_PROJECT)).toBeUndefined();
    expect(silentTrackPlaybackEnd(timeline, placements)).toBeUndefined();
  });
  it('finds the authored stop for muted or hidden tracks without requiring an audible source', () => {
    const { input, clip } = setup();
    const root = input.timeline.compositions.root!;
    const audioTrack = root.tracks.find((track) => track.family === 'audio')!;
    const second = { ...clip, id: 'later', startUs: 5_000_000, durationUs: 1_000_000 };
    const timeline = {
      ...input.timeline,
      compositions: {
        root: { ...root, tracks: [{ ...audioTrack, muted: true, clips: [clip, second] }] },
      },
    };
    const muted = audioOnlyPlacements(timeline, INITIAL_EDITOR_PROJECT);
    expect(muted?.every(({ isTrackMuted }) => isTrackMuted)).toBe(true);
    expect(silentTrackPlaybackEnd(timeline, muted)).toBe(6_000_000);

    const hidden = {
      ...timeline,
      compositions: {
        root: { ...root, tracks: [{ ...audioTrack, enabled: false, clips: [second] }] },
      },
    };
    const hiddenPlacements = audioOnlyPlacements(hidden, INITIAL_EDITOR_PROJECT);
    expect(hiddenPlacements).toEqual([]);
    expect(silentTrackPlaybackEnd(hidden, hiddenPlacements)).toBe(6_000_000);
    const empty = { ...hidden, compositions: { root: { ...root, tracks: [] } } };
    expect(silentTrackPlaybackEnd(empty, [])).toBeUndefined();
  });
  it('prepares the active voice before the clock starts and reports unavailable audio', async () => {
    const { input, nodes, decode } = setup();
    const monitor = new AudioLaneMonitor();
    await monitor.prepare(input, new AbortController().signal, () => true);
    expect(decode).toHaveBeenCalledOnce();
    expect(nodes).toHaveLength(0);
    monitor.startPreparedProgram(input, new AbortController().signal, () => true);
    expect(nodes).toHaveLength(1);
    monitor.sync(input);
    expect(decode).toHaveBeenCalledOnce();
    monitor.dispose();
    await expect(
      monitor.prepare(
        { ...input, decode: async () => undefined },
        new AbortController().signal,
        () => true,
      ),
    ).rejects.toThrow(/unavailable/);
  });

  it('schedules overlapping voices on one context clock without restarting the spanning voice', async () => {
    const { input, nodes, clip } = setup();
    const root = input.timeline.compositions.root!;
    const audioTrack = root.tracks.find((track) => track.family === 'audio')!;
    const long = { ...clip, id: 'long', startUs: 0, durationUs: 12_000_000 };
    const short = { ...clip, id: 'short', startUs: 3_000_000, durationUs: 3_000_000 };
    const timeline = {
      ...input.timeline,
      compositions: {
        ...input.timeline.compositions,
        root: {
          ...root,
          durationUs: 12_000_000,
          tracks: [{ ...audioTrack, clips: [long, short] }],
        },
      },
    };
    const program = { ...input, timeline, playheadUs: 0, audio: { ...input.audio, clips: {} } };
    const monitor = new AudioLaneMonitor();
    const signal = new AbortController().signal;
    await monitor.prepare(program, signal, () => true);
    expect(monitor.startPreparedProgram(program, signal, () => true)).toBe(10.1);
    expect(nodes).toHaveLength(2);
    expect(nodes[0]!.source.start).toHaveBeenCalledWith(10.1, 0, 12);
    expect(nodes[1]!.source.start).toHaveBeenCalledWith(13.1, 0, 3);
    Object.defineProperty(program.context, 'currentTime', { value: 13.1, configurable: true });
    monitor.sync({ ...program, playheadUs: 3_000_000 });
    expect(nodes[0]!.source.stop).not.toHaveBeenCalled();
    expect(nodes).toHaveLength(2);
    monitor.dispose();
  });

  it('does not finish scheduling after a pause interrupts its owner', async () => {
    const { input, nodes } = setup();
    const monitor = new AudioLaneMonitor();
    const signal = new AbortController().signal;
    await monitor.prepare(input, signal, () => true);
    let checks = 0;
    expect(() => monitor.startPreparedProgram(input, signal, () => ++checks === 1)).toThrow(
      /stale/,
    );
    expect(nodes[0]!.source.stop).toHaveBeenCalled();
  });

  it('chooses its anchor after expensive voice construction', async () => {
    const { input, nodes } = setup();
    const monitor = new AudioLaneMonitor();
    const signal = new AbortController().signal;
    await monitor.prepare(input, signal, () => true);
    const createAnalyser = vi.mocked(input.context.createAnalyser);
    const original = createAnalyser.getMockImplementation()!;
    createAnalyser.mockImplementation(() => {
      Object.defineProperty(input.context, 'currentTime', { value: 10.5, configurable: true });
      return original();
    });
    expect(monitor.startPreparedProgram(input, signal, () => true)).toBe(10.6);
    expect(nodes[0]!.source.start).toHaveBeenCalledWith(10.6, 0.5, 1.5);
  });

  it('cleans every owned voice if the context passes a scheduled start', async () => {
    const { input, nodes, clip } = setup();
    const root = input.timeline.compositions.root!;
    const audioTrack = root.tracks.find((track) => track.family === 'audio')!;
    const second = { ...clip, id: 'second', startUs: 4_000_000 };
    const timeline = {
      ...input.timeline,
      compositions: {
        ...input.timeline.compositions,
        root: { ...root, tracks: [{ ...audioTrack, clips: [clip, second] }] },
      },
    };
    const program = { ...input, timeline, audio: { ...input.audio, clips: {} } };
    const monitor = new AudioLaneMonitor();
    const signal = new AbortController().signal;
    await monitor.prepare(program, signal, () => true);
    const createSource = vi.mocked(program.context.createBufferSource);
    const original = createSource.getMockImplementation()!;
    createSource.mockImplementation(() => {
      const source = original();
      if (nodes.length === 1)
        vi.mocked(source.start).mockImplementation(() => {
          Object.defineProperty(program.context, 'currentTime', { value: 99, configurable: true });
        });
      return source;
    });
    expect(() => monitor.startPreparedProgram(program, signal, () => true)).toThrow(
      /scheduled in time/,
    );
    expect(nodes).toHaveLength(2);
    expect(nodes.every((node) => node.source.disconnect.mock.calls.length > 0)).toBe(true);
    expect(nodes[1]!.source.start).not.toHaveBeenCalled();
  });

  it('prepares muted audio so it can be unmuted without losing its voice', async () => {
    const { input, decode, clip, nodes } = setup();
    const monitor = new AudioLaneMonitor();
    const muted = {
      ...input,
      audio: {
        ...input.audio,
        clips: {
          [clip.id]: { gain: 1, pan: 0, mute: true, solo: false },
        },
      },
    };
    const signal = new AbortController().signal;
    await monitor.prepare(muted, signal, () => true);
    monitor.startPreparedProgram(muted, signal, () => true);
    expect(decode).toHaveBeenCalledOnce();
    expect(nodes[0]!.gain.gain.value).toBe(0);
    monitor.sync({
      ...muted,
      audio: {
        ...muted.audio,
        clips: { [clip.id]: { gain: 1, pan: 0, mute: false, solo: false } },
      },
    });
    expect(nodes[0]!.gain.gain.value).toBeGreaterThan(0);
  });

  it('does not cache a decode that completes after the transport changes', async () => {
    const { input, decode } = setup();
    let settle!: (value: Awaited<ReturnType<typeof decode>>) => void;
    const delayed = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<typeof decode>>>((resolve) => {
          settle = resolve;
        }),
    );
    const monitor = new AudioLaneMonitor();
    let current = true;
    const preparing = monitor.prepare(
      { ...input, decode: delayed },
      new AbortController().signal,
      () => current,
    );
    current = false;
    settle(await decode());
    await preparing;
    await monitor.prepare(input, new AbortController().signal, () => true);
    expect(decode).toHaveBeenCalledTimes(2);
  });
  it('routes lane voices to the shared bus across seek and disposes them without disconnecting the bus', async () => {
    const { input, nodes } = setup();
    const bus = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
    const output = createPreviewMixBus({
      destination: input.context.destination,
      createGain: () => bus,
    } as unknown as AudioContext);
    const video = { connect: vi.fn() } as unknown as AudioNode;
    const replacement = { connect: vi.fn() } as unknown as AudioNode;
    const analyser = { label: 'meter' } as unknown as AnalyserNode;
    connectPreviewMixSource(video, output);
    connectPreviewMixSource(replacement, output);
    const monitor = new AudioLaneMonitor();
    monitor.sync({ ...input, output });
    await vi.waitFor(() => expect(nodes).toHaveLength(1));
    expect(nodes[0]!.pan.connect).toHaveBeenCalledWith(output);
    expect(nodes[0]!.pan.connect).not.toHaveBeenCalledWith(analyser);
    expect(nodes[0]!.pan.connect).not.toHaveBeenCalledWith(input.context.destination);
    expect(video.connect).toHaveBeenCalledWith(output);
    expect(replacement.connect).toHaveBeenCalledWith(output);
    expect(bus.connect).toHaveBeenCalledOnce();
    expect(bus.connect).toHaveBeenCalledWith(input.context.destination);
    monitor.sync({ ...input, output, playheadUs: 1_510_000, seekRevision: 1 });
    await vi.waitFor(() => expect(nodes).toHaveLength(2));
    expect(nodes[0]!.source.stop).toHaveBeenCalledOnce();
    expect(nodes[1]!.pan.connect).toHaveBeenCalledWith(output);
    expect(nodes[1]!.source.start).toHaveBeenCalledWith(10.01, 0.51);
    monitor.dispose();
    expect(nodes[1]!.source.stop).toHaveBeenCalledOnce();
    expect(nodes[1]!.pan.disconnect).toHaveBeenCalledOnce();
    expect(bus.disconnect).not.toHaveBeenCalled();
  });

  it('exposes a passive stereo tap for the root clip and clears it on mute, seek and stop', async () => {
    const { input, nodes, clip, splitters, analysers } = setup();
    const bus = {} as AudioNode;
    const monitor = new AudioLaneMonitor();
    expect(monitor.readClipAnalyser(clip.id)).toBeNull();
    monitor.sync({ ...input, output: bus });
    await vi.waitFor(() => expect(nodes).toHaveLength(1));
    expect(monitor.readClipAnalyser(clip.id)).toMatchObject({
      left: analysers[0],
      right: analysers[1],
    });
    expect(nodes[0]!.pan.connect).toHaveBeenCalledWith(bus);
    expect(nodes[0]!.pan.connect).toHaveBeenCalledWith(splitters[0]);
    expect(splitters[0]!.connect).toHaveBeenCalledWith(analysers[0], 0);
    expect(splitters[0]!.connect).toHaveBeenCalledWith(analysers[1], 1);
    const muted = {
      ...input.audio,
      clips: { [clip.id]: { ...input.audio.clips[clip.id]!, mute: true } },
    };
    monitor.sync({ ...input, output: bus, audio: muted });
    expect(monitor.readClipAnalyser(clip.id)).toBeNull();
    monitor.sync({ ...input, output: bus, seekRevision: 1 });
    await vi.waitFor(() => expect(nodes).toHaveLength(2));
    expect(splitters[0]!.disconnect).toHaveBeenCalledOnce();
    expect(analysers[0]!.disconnect).toHaveBeenCalledOnce();
    expect(analysers[1]!.disconnect).toHaveBeenCalledOnce();
    monitor.sync({ ...input, output: bus, playing: false });
    expect(monitor.readClipAnalyser(clip.id)).toBeNull();
    expect(splitters[1]!.disconnect).toHaveBeenCalledOnce();
    expect(monitor.readClipAnalyser('other')).toBeNull();
    monitor.dispose();
  });

  it('keeps audio playing and reports an unavailable meter when the tap cannot be created', async () => {
    const { input, nodes, clip } = setup();
    vi.mocked(input.context.createChannelSplitter).mockImplementationOnce(() => {
      throw new Error('unsupported');
    });
    const monitor = new AudioLaneMonitor();
    monitor.sync(input);
    await vi.waitFor(() => expect(nodes).toHaveLength(1));
    expect(nodes[0]!.source.start).toHaveBeenCalledOnce();
    expect(monitor.readClipAnalyser(clip.id)).toBeUndefined();
    monitor.dispose();
  });

  it('restarts an active voice if its output changes', async () => {
    const { input, nodes } = setup();
    const first = { label: 'first' } as unknown as AudioNode;
    const second = { label: 'second' } as unknown as AudioNode;
    const monitor = new AudioLaneMonitor();
    monitor.sync({ ...input, output: first });
    await vi.waitFor(() => expect(nodes).toHaveLength(1));
    monitor.sync({ ...input, output: second });
    await vi.waitFor(() => expect(nodes).toHaveLength(2));
    expect(nodes[0]!.source.stop).toHaveBeenCalledOnce();
    expect(nodes[1]!.pan.connect).toHaveBeenCalledWith(second);
    monitor.dispose();
  });

  it('does not start an in-flight decode on the old output after a routing change', async () => {
    const { input, nodes } = setup();
    const first = { label: 'first' } as unknown as AudioNode;
    const second = { label: 'second' } as unknown as AudioNode;
    let finishFirst!: (value: { channels: Float32Array[]; sampleRate: number }) => void;
    const decode = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ channels: Float32Array[]; sampleRate: number }>((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockResolvedValue({ channels: [new Float32Array([0.25])], sampleRate: 2 });
    const monitor = new AudioLaneMonitor();
    monitor.sync({ ...input, output: first, decode });
    monitor.sync({ ...input, output: second, decode });
    finishFirst({ channels: [new Float32Array([0.25])], sampleRate: 2 });
    await vi.waitFor(() => expect(nodes).toHaveLength(1));
    expect(decode).toHaveBeenCalledTimes(2);
    expect(nodes[0]!.pan.connect).toHaveBeenCalledWith(second);
    expect(nodes[0]!.pan.connect).not.toHaveBeenCalledWith(first);
    monitor.dispose();
  });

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

  it('does not start a curve in the legacy lane or let its unsupported Solo suppress an ordinary voice', async () => {
    const { input, nodes, decode, clip } = setup();
    const root = input.timeline.compositions.root!;
    const curve = {
      ...clip,
      id: 'authored-video-curve',
      assetId: 'camera.mp4',
      timeRemap: {
        version: 2 as const,
        direction: 'forward' as const,
        keyframes: [{ timeUs: 0, sourceTimeUs: 0, interpolation: 'hold' as const }],
      },
    };
    const visual = {
      ...INITIAL_EDITOR_PROJECT,
      assets: {
        'voice.wav': { kind: 'audio' },
        'camera.mp4': { kind: 'video' },
      },
    } as unknown as NonNullable<AudioLaneMonitorInput['visual']>;
    const timeline = {
      ...input.timeline,
      compositions: {
        ...input.timeline.compositions,
        root: {
          ...root,
          tracks: root.tracks.map((track) =>
            track.id === 'A1' ? { ...track, clips: [clip, curve] } : track,
          ),
        },
      },
    };
    const monitor = new AudioLaneMonitor();
    try {
      monitor.sync({
        ...input,
        visual,
        timeline,
        audio: {
          ...input.audio,
          clips: {
            [clip.id]: { gain: 0.5, pan: 0, mute: false, solo: false },
            [curve.id]: { gain: 1, pan: 0, mute: false, solo: true },
          },
        },
      });
      await vi.waitFor(() => expect(nodes).toHaveLength(1));
      expect(decode).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: clip.id }),
        'voice.wav',
        48_000,
        expect.any(AbortSignal),
      );
      expect(nodes[0]!.source.start).toHaveBeenCalledTimes(1);
      expect(nodes[0]!.gain.gain.value).toBe(0.4);
    } finally {
      monitor.dispose();
    }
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

  it.each(['active', 'pending'] as const)(
    'stops %s audio on a refused clipped remap projection',
    async (phase) => {
      const { input, nodes, clip } = setup();
      const root = input.timeline.compositions.root!;
      const audioTrack = root.tracks.find((track) => track.id === 'A1')!;
      const remapped = {
        ...clip,
        timeRemap: {
          version: 2 as const,
          direction: 'forward' as const,
          keyframes: [{ timeUs: 0, sourceTimeUs: 3_000_000, interpolation: 'hold' as const }],
        },
      };
      const timeline = {
        ...input.timeline,
        compositions: {
          root: {
            ...root,
            tracks: [
              {
                ...root.tracks[0]!,
                clips: [makeCompositionClip('compound', 1_000_000, 1_000_000, 'child', 1_500_000)],
              },
            ],
          },
          child: { ...root, id: 'child', tracks: [{ ...audioTrack, clips: [remapped] }] },
        },
      };
      const monitor = new AudioLaneMonitor();
      let finishDecode!: (value: { channels: Float32Array[]; sampleRate: number }) => void;
      const waiting = new Promise<{ channels: Float32Array[]; sampleRate: number }>((resolve) => {
        finishDecode = resolve;
      });
      const pendingDecode = vi.fn((_clip, _assetId, _rate, _signal: AbortSignal) => waiting);
      try {
        monitor.sync(phase === 'pending' ? { ...input, decode: pendingDecode } : input);
        if (phase === 'active') await vi.waitFor(() => expect(nodes).toHaveLength(1));
        monitor.sync({ ...input, timeline });
        if (phase === 'active') {
          expect(nodes[0]!.source.stop).toHaveBeenCalledOnce();
        } else {
          expect(pendingDecode.mock.calls[0]![3].aborted).toBe(true);
          finishDecode({ channels: [new Float32Array(2)], sampleRate: 2 });
          await waiting;
          await Promise.resolve();
          expect(nodes).toHaveLength(0);
        }
        monitor.sync({ ...input, timeline });
        expect(nodes).toHaveLength(phase === 'active' ? 1 : 0);
      } finally {
        monitor.dispose();
      }
    },
  );
});
