import { expect, it, vi } from 'vitest';
import { buildReferenceSpikeProject, makeVideoClip } from '@joy-media/test-fixtures';
import { AudioLaneMonitor, type AudioLaneMonitorInput } from './audio-lane-monitor.js';
import { EMPTY_AUDIO_STATE } from './audio-session.js';

it('sums scheduled voices once through a shared track and keeps them running on edits', async () => {
  const project = buildReferenceSpikeProject();
  const root = project.compositions.root!;
  const clips = [makeVideoClip('a', 0, 2_000_000), makeVideoClip('b', 1_000_000, 1_000_000)];
  const timeline = {
    ...project,
    compositions: {
      ...project.compositions,
      root: {
        ...root,
        tracks: [
          {
            id: 'A1',
            kind: 'video' as const,
            family: 'audio' as const,
            enabled: true,
            order: 0,
            clips,
          },
        ],
      },
    },
  };
  const nodes: any[] = [];
  const node = (kind: string) => {
    const n: any = {
      kind,
      gain: { value: 1 },
      pan: { value: 0 },
      fftSize: 2048,
      connect: vi.fn((target) => target),
      disconnect: vi.fn(),
      stop: vi.fn(),
      start: vi.fn(),
      copyToChannel: vi.fn(),
      getFloatTimeDomainData: vi.fn(),
    };
    nodes.push(n);
    return n;
  };
  const destination = node('destination');
  const context = {
    currentTime: 10,
    sampleRate: 48_000,
    destination,
    createBuffer: () => node('buffer'),
    createBufferSource: () => node('source'),
    createGain: () => node('gain'),
    createStereoPanner: () => node('pan'),
    createChannelSplitter: () => node('splitter'),
    createAnalyser: () => node('analyser'),
  } as unknown as AudioContext;
  const master = { ...EMPTY_AUDIO_STATE.buses[0]!, gain: 0.5, pan: 0.3 };
  const bus = {
    id: 'track',
    name: 'Track',
    gain: 0.4,
    pan: -0.2,
    mute: false,
    solo: false,
    inputs: [],
    track: { compositionId: 'root', trackId: 'A1' },
  };
  const input: AudioLaneMonitorInput = {
    projectId: 'p',
    timeline,
    context,
    playheadUs: 0,
    playing: true,
    audio: { clips: {}, effects: [], buses: [master, bus] },
    decode: async () => ({ channels: [new Float32Array(10)], sampleRate: 48_000 }),
  };
  const monitor = new AudioLaneMonitor();
  const signal = new AbortController().signal;
  await monitor.prepare(input, signal, () => true);
  monitor.startPreparedProgram(input, signal, () => true);
  const sources = nodes.filter((n) => n.kind === 'source');
  expect(sources).toHaveLength(2);
  const sharedGain = nodes.find((n) => n.kind === 'gain' && n.gain.value === 0.4);
  const incoming = nodes.filter(
    (n) =>
      n.kind === 'pan' && n.connect.mock.calls.some(([target]: any[]) => target === sharedGain),
  );
  expect(incoming).toHaveLength(2);
  expect(
    nodes.filter((n) => n.connect.mock.calls.some(([target]: any[]) => target === destination)),
  ).toHaveLength(1);
  expect(monitor.readTrackAnalyser('root', 'A1')).toBeDefined();
  expect(monitor.readClipAnalyser('a')).toMatchObject({ position: 'pre-track' });
  monitor.sync({ ...input, audio: { ...input.audio, buses: [{ ...master, mute: true }, bus] } });
  expect(monitor.readClipAnalyser('a')).toMatchObject({ position: 'pre-track' });
  monitor.sync({ ...input, audio: { ...input.audio, buses: [master, { ...bus, mute: true }] } });
  expect(monitor.readClipAnalyser('a')).toMatchObject({ position: 'pre-track' });
  expect(sharedGain.gain.value).toBe(0);
  expect(sources.every((source) => source.stop.mock.calls.length === 0)).toBe(true);
  monitor.sync({ ...input, audio: { ...input.audio, buses: [{ ...master, solo: true }, bus] } });
  expect(sources.every((source) => source.connect.mock.calls[0][0].gain.value === 0)).toBe(true);
  sources[0].onended();
  expect(sharedGain.disconnect).not.toHaveBeenCalled(); // The future scheduled voice still owns it.
  monitor.sync({ ...input, audio: { ...input.audio, buses: [master] } });
  expect(sharedGain.disconnect).toHaveBeenCalledOnce();
  expect(sources[1].stop).not.toHaveBeenCalled();
  Object.defineProperty(context, 'currentTime', { value: 11, configurable: true });
  monitor.sync({ ...input, playheadUs: 1_000_000, audio: { ...input.audio, buses: [master] } });
  expect(monitor.readClipAnalyser('b')).toMatchObject({ position: 'post-master' });
  monitor.sync({
    ...input,
    playheadUs: 1_000_000,
    audio: { ...input.audio, buses: [{ ...master, mute: true }] },
  });
  expect(monitor.readClipAnalyser('b')).toBeNull();
  monitor.sync({
    ...input,
    playheadUs: 1_000_000,
    audio: { ...input.audio, buses: [master, { ...bus, id: 'rebound' }] },
  });
  expect(monitor.readClipAnalyser('b')).toMatchObject({ position: 'pre-track' });
  expect(sources[1].stop).not.toHaveBeenCalled();
  const reboundGain = nodes.filter((n) => n.kind === 'gain' && n.gain.value === 0.4).at(-1);
  monitor.dispose();
  expect(reboundGain.disconnect).toHaveBeenCalledOnce();
  expect(monitor.readTrackAnalyser('root', 'A1')).toBeNull();
});

it('withholds a whole-track meter while another audible member is pending or failed', async () => {
  const project = buildReferenceSpikeProject();
  const root = project.compositions.root!;
  const clips = [makeVideoClip('ready', 0, 2_000_000), makeVideoClip('waiting', 0, 2_000_000)];
  const timeline = {
    ...project,
    compositions: {
      ...project.compositions,
      root: {
        ...root,
        tracks: [
          {
            id: 'A1',
            kind: 'video' as const,
            family: 'audio' as const,
            enabled: true,
            order: 0,
            clips,
          },
        ],
      },
    },
  };
  const node = () => ({
    gain: { value: 1 },
    pan: { value: 0 },
    fftSize: 2048,
    connect: vi.fn((target) => target),
    disconnect: vi.fn(),
    stop: vi.fn(),
    start: vi.fn(),
    copyToChannel: vi.fn(),
  });
  const context = {
    currentTime: 10,
    sampleRate: 48_000,
    destination: node(),
    createBuffer: node,
    createBufferSource: node,
    createGain: node,
    createStereoPanner: node,
    createChannelSplitter: node,
    createAnalyser: node,
  } as unknown as AudioContext;
  let fail!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => {
    fail = reject;
  });
  const bus = {
    id: 'track',
    name: 'Track',
    gain: 1,
    pan: 0,
    mute: false,
    solo: false,
    inputs: [],
    track: { compositionId: 'root', trackId: 'A1' },
  };
  const input: AudioLaneMonitorInput = {
    projectId: 'p',
    timeline,
    context,
    playheadUs: 0,
    playing: true,
    audio: { clips: {}, effects: [], buses: [EMPTY_AUDIO_STATE.buses[0]!, bus] },
    decode: async (clip) =>
      clip.id === 'waiting' ? pending : { channels: [new Float32Array(10)], sampleRate: 48_000 },
  };
  const monitor = new AudioLaneMonitor();
  monitor.sync(input);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(monitor.readClipAnalyser('ready')).toBeDefined();
  expect(monitor.readTrackAnalyser('root', 'A1')).toBeUndefined();
  fail(new Error('decode failed'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(monitor.readTrackAnalyser('root', 'A1')).toBeUndefined();
  monitor.sync({
    ...input,
    audio: { ...input.audio, clips: { waiting: { gain: 1, pan: 0, mute: true, solo: false } } },
  });
  expect(monitor.readTrackAnalyser('root', 'A1')).toBeDefined();
  monitor.dispose();
});
