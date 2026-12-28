import { describe, expect, it } from 'vitest';
import { applyRecordedTransaction } from '@joy-media/commands';
import { frameIndexAtUs, frameStartUs, type SpikeProject } from '@joy-media/project-schema';
import {
  applyFrameTrim,
  applyRationalClipRate,
  applyRationalFreezeFrame,
  applyRippleTrim,
  applyRollEdit,
  applySlideEdit,
  applySlipEdit,
  applyEmbeddedAvFrameRippleDelete,
  validateEmbeddedAvFrameRippleDelete,
  buildRulerTicks,
  clampPixelsPerSecond,
  clipRateLabel,
  commitMove,
  createCompoundCommand,
  fitPixelsPerSecond,
  formatRulerLabel,
  placeDuplicateAfter,
  pixelToTime,
  previewMove,
  rippleDelete,
  snapTime,
  splitCommand,
  timeToPixel,
  toggleSelection,
  toggleClipReverseCommand,
  trimCommand,
  toggleTrackFlag,
  virtualTracks,
  visibleRange,
} from './index.js';

describe('embedded A/V frame ripple deletion', () => {
  for (const rate of [
    { num: 24000, den: 1001 },
    { num: 30000, den: 1001 },
    { num: 25, den: 1 },
  ]) {
    const { num, den } = rate;
    const frame = (n: number) => frameStartUs(n, rate);
    const fixture = (): SpikeProject => ({
      schemaVersion: 0,
      id: 'synthetic-ripple',
      rootCompositionId: 'root',
      compositions: {
        root: {
          id: 'root',
          name: 'Root',
          width: 1920,
          height: 1080,
          frameRate: rate,
          durationUs: frame(100),
          tracks: [
            {
              id: 'v',
              kind: 'video',
              family: 'visual',
              order: 0,
              enabled: true,
              clips: [
                {
                  kind: 'video',
                  id: 'first',
                  assetId: 'av-1',
                  startUs: 0,
                  durationUs: frame(30),
                  sourceInUs: 0,
                },
                {
                  kind: 'video',
                  id: 'second',
                  assetId: 'av-2',
                  startUs: frame(30),
                  durationUs: frame(60) - frame(30),
                  sourceInUs: 1234,
                },
              ],
            },
            { id: 'a', kind: 'video', family: 'audio', order: 1, enabled: true, clips: [] },
          ],
        },
      },
    });

    it(`moves embedded audio with video at ${num}/${den} and supports undo and redo`, () => {
      const project = fixture();
      const before = structuredClone(project);
      expect(validateEmbeddedAvFrameRippleDelete(project, 'root', 'v', 'first')).toBeUndefined();
      expect(project).toEqual(before);
      const result = applyEmbeddedAvFrameRippleDelete(project, 'root', 'v', 'first');
      expect(project).toEqual(before);
      expect(result.project.compositions.root!.tracks[0]!.clips).toEqual([
        {
          kind: 'video',
          id: 'second',
          assetId: 'av-2',
          startUs: 0,
          durationUs: frame(30),
          sourceInUs: 1234,
        },
      ]);
      const undone = applyRecordedTransaction(result.project, result.record, 'undo');
      expect(undone).toEqual(project);
      expect(applyRecordedTransaction(undone, result.record, 'redo')).toEqual(result.project);
    });

    it(`refuses locked, populated, or overlapping tracks at ${num}/${den}`, () => {
      const base = fixture();
      const root = base.compositions.root!;
      const video = root.tracks[0]!;
      const audio = root.tracks[1]!;
      const firstClip = video.clips[0]!;
      if (firstClip.kind !== 'video') throw new Error('Expected synthetic video clip');
      const withTracks = (tracks: typeof root.tracks): SpikeProject => ({
        ...base,
        compositions: { root: { ...root, tracks } },
      });
      const cases = [
        withTracks([{ ...video, locked: true }, audio]),
        withTracks([video, { ...audio, locked: true }]),
        withTracks([video, { ...audio, clips: [{ ...video.clips[0]!, id: 'separate-audio' }] }]),
        withTracks([
          { ...video, clips: [video.clips[0]!, { ...video.clips[1]!, startUs: frame(29) }] },
          audio,
        ]),
        withTracks([
          { ...video, clips: [{ ...video.clips[0]!, durationUs: frame(30) - 1 }, video.clips[1]!] },
          audio,
        ]),
        withTracks([
          { ...video, clips: [video.clips[0]!, { ...video.clips[1]!, id: 'first' }] },
          audio,
        ]),
        withTracks([
          { ...video, clips: [{ ...firstClip, playbackRate: 2 }, video.clips[1]!] },
          audio,
        ]),
      ];
      for (const project of cases) {
        const before = structuredClone(project);
        expect(() => validateEmbeddedAvFrameRippleDelete(project, 'root', 'v', 'first')).toThrow();
        expect(() => applyEmbeddedAvFrameRippleDelete(project, 'root', 'v', 'first')).toThrow();
        expect(project).toEqual(before);
      }
    });

    it(`requires revalidation against a changed snapshot at ${num}/${den}`, () => {
      const project = fixture();
      expect(() =>
        validateEmbeddedAvFrameRippleDelete(project, 'root', 'v', 'first'),
      ).not.toThrow();
      const root = project.compositions.root!;
      const changed: SpikeProject = {
        ...project,
        compositions: {
          root: {
            ...root,
            tracks: [
              {
                ...root.tracks[0]!,
                clips: root.tracks[0]!.clips.filter((clip) => clip.id !== 'first'),
              },
              root.tracks[1]!,
            ],
          },
        },
      };
      const before = structuredClone(changed);
      expect(() => validateEmbeddedAvFrameRippleDelete(changed, 'root', 'v', 'first')).toThrow(
        /unknown ripple target/,
      );
      expect(() => applyEmbeddedAvFrameRippleDelete(changed, 'root', 'v', 'first')).toThrow(
        /unknown ripple target/,
      );
      expect(changed).toEqual(before);
    });

    if (den === 1001)
      it(`refuses a fractional-frame phase shift at ${num}/${den}`, () => {
        const base = fixture();
        const root = base.compositions.root!;
        const video = root.tracks[0]!;
        const audio = root.tracks[1]!;
        const project: SpikeProject = {
          ...base,
          compositions: {
            root: {
              ...root,
              tracks: [
                {
                  ...video,
                  clips: [
                    { ...video.clips[0]!, durationUs: frame(1) },
                    { ...video.clips[1]!, startUs: frame(2), durationUs: frame(3) - frame(2) },
                  ],
                },
                audio,
              ],
            },
          },
        };
        const before = structuredClone(project);
        expect(() => validateEmbeddedAvFrameRippleDelete(project, 'root', 'v', 'first')).toThrow(
          /frame grid/,
        );
        expect(() => applyEmbeddedAvFrameRippleDelete(project, 'root', 'v', 'first')).toThrow(
          /frame grid/,
        );
        expect(project).toEqual(before);
      });
  }
});

describe('frame-indexed trim', () => {
  for (const num of [24000, 30000]) {
    it(`trims at exact ${num}/1001 frame boundaries and undoes without drift`, () => {
      const rate = { num, den: 1001 };
      const frame = (n: number) => frameStartUs(n, rate);
      const project: SpikeProject = {
        schemaVersion: 0,
        id: 'synthetic',
        rootCompositionId: 'root',
        compositions: {
          root: {
            id: 'root',
            name: 'Root',
            width: 1920,
            height: 1080,
            frameRate: rate,
            durationUs: frame(300),
            tracks: [
              {
                id: 'v',
                kind: 'video',
                order: 0,
                enabled: true,
                clips: [
                  {
                    kind: 'video',
                    id: 'av',
                    assetId: 'synthetic-av',
                    startUs: frame(10),
                    durationUs: frame(200) - frame(10),
                    sourceInUs: 1_000_000,
                  },
                ],
              },
            ],
          },
        },
      };
      let current = project;
      for (let n = 11; n <= 110; n++) {
        current = applyFrameTrim(current, 'root', 'v', 'av', 'start', n).project;
      }
      const clip = current.compositions.root!.tracks[0]!.clips[0]!;
      expect(clip).toMatchObject({
        startUs: frame(110),
        durationUs: frame(200) - frame(110),
        sourceInUs: 1_000_000 + frame(110) - frame(10),
        assetId: 'synthetic-av',
      });
      const result = applyFrameTrim(current, 'root', 'v', 'av', 'end', 150);
      expect(result.project.compositions.root!.tracks[0]!.clips[0]!.durationUs).toBe(
        frame(150) - frame(110),
      );
      expect(applyRecordedTransaction(result.project, result.record, 'undo')).toEqual(current);
      const startTrim = applyFrameTrim(project, 'root', 'v', 'av', 'start', 11);
      const undone = applyRecordedTransaction(startTrim.project, startTrim.record, 'undo');
      expect(undone).toEqual(project);
      expect(applyRecordedTransaction(undone, startTrim.record, 'redo')).toEqual(startTrim.project);
      const locked = {
        ...project,
        compositions: {
          root: {
            ...project.compositions.root!,
            tracks: [{ ...project.compositions.root!.tracks[0]!, locked: true }],
          },
        },
      };
      const before = structuredClone(locked);
      expect(() => applyFrameTrim(locked, 'root', 'v', 'av', 'start', 11)).toThrow(/locked/);
      expect(locked).toEqual(before);
      expect(() => applyFrameTrim(project, 'root', 'v', 'av', 'end', 201)).toThrow(/inside/);
      expect(() => applyFrameTrim(project, 'root', 'v', 'missing', 'end', 100)).toThrow(/target/);
      const changedRate = structuredClone(project);
      const track = changedRate.compositions.root!.tracks[0]!;
      const speedClip = { ...track.clips[0]!, playbackRate: 2 };
      const speedProject = {
        ...project,
        compositions: {
          root: { ...project.compositions.root!, tracks: [{ ...track, clips: [speedClip] }] },
        },
      };
      expect(() => applyFrameTrim(speedProject, 'root', 'v', 'av', 'start', 11)).toThrow(
        /normal-speed/,
      );
      expect(project.compositions.root!.tracks[0]!.clips[0]!.startUs).toBe(frame(10));
    });
  }
});
describe('timeline coordinates', () => {
  it('round trips coordinates and snaps inside the pixel threshold', () => {
    const viewport = { originUs: 1_000_000, pixelsPerSecond: 100 };
    expect(pixelToTime(timeToPixel(2_500_000, viewport), viewport)).toBe(2_500_000);
    expect(snapTime(2_049_000, [2_000_000], viewport, 8)).toBe(2_000_000);
    expect(snapTime(2_090_000, [2_000_000], viewport, 8)).toBe(2_090_000);
  });
  it('keeps drag previews transient and emits one snapped move command on commit', () => {
    const viewport = { originUs: 0, pixelsPerSecond: 100 };
    const preview = previewMove('clip-a', 0, 1_049_000, [1_000_000], viewport);
    expect(preview.snappedStartUs).toBe(1_000_000);
    expect(commitMove('root', 'track-0', preview)).toMatchObject({
      type: 'timeline.moveClip',
      payload: { newStartUs: 1_000_000 },
    });
    expect(visibleRange(viewport, 250)).toEqual({ startUs: 0, endUs: 2_500_000 });
  });
  it('builds selection, trim/split, and atomic ripple-delete intent', () => {
    expect(toggleSelection({ clipIds: ['a'] }, 'b')).toEqual({ clipIds: ['a', 'b'] });
    expect(trimCommand('root', 't', 'a', 'end', 10)).toMatchObject({
      type: 'timeline.trimClipEnd',
    });
    expect(splitCommand('root', 't', 'a', 5, 'a-2')).toMatchObject({ type: 'timeline.splitClip' });
    expect(toggleClipReverseCommand('root', 't', 'a')).toMatchObject({
      type: 'timeline.toggleClipReverse',
    });
    expect(createCompoundCommand('root', 't', ['a', 'b'], 'nested', 'compound')).toMatchObject({
      type: 'timeline.createCompound',
      payload: { clipIds: ['a', 'b'], compoundCompositionId: 'nested' },
    });
    expect(
      rippleDelete(
        'root',
        't',
        [
          { id: 'a', startUs: 0, durationUs: 10 },
          { id: 'b', startUs: 20, durationUs: 10 },
        ],
        'a',
      ),
    ).toMatchObject({
      commands: [
        { type: 'timeline.removeClip' },
        { type: 'timeline.moveClip', payload: { clipId: 'b', newStartUs: 10 } },
      ],
    });
  });
  it('virtualizes visible track rows and keeps track controls ephemeral', () => {
    const tracks = [
      { id: 'a', heightPx: 20, locked: false, visible: true, solo: false },
      { id: 'b', heightPx: 20, locked: false, visible: true, solo: false },
      { id: 'c', heightPx: 20, locked: false, visible: true, solo: false },
    ];
    expect(virtualTracks(tracks, 20, 20).map((track) => track.id)).toEqual(['a', 'b', 'c']);
    expect(toggleTrackFlag(tracks[0]!, 'visible').visible).toBe(false);
  });
  it('fits zoom to width and places duplicates after gaps', () => {
    expect(fitPixelsPerSecond(10_000_000, 224, 24)).toBe(20);
    expect(fitPixelsPerSecond(7_200_000_000, 1_024, 24)).toBeCloseTo(1_000 / 7_200);
    expect(clampPixelsPerSecond(1000)).toBe(200);
    expect(
      placeDuplicateAfter({ id: 'a', startUs: 0, durationUs: 10 }, [
        { id: 'a', startUs: 0, durationUs: 10 },
        { id: 'b', startUs: 10, durationUs: 5 },
      ]),
    ).toBe(15);
    expect(
      clipRateLabel({
        kind: 'video',
        id: 'x',
        startUs: 0,
        durationUs: 1,
        assetId: 'a',
        sourceInUs: 0,
        playbackRate: 2,
      }),
    ).toBe('2×');
    expect(
      clipRateLabel({
        kind: 'video',
        id: 'x',
        startUs: 0,
        durationUs: 1,
        assetId: 'a',
        sourceInUs: 0,
        playbackRate: 0,
      }),
    ).toBe('❄');
    expect(
      clipRateLabel({
        kind: 'video',
        id: 'reverse',
        startUs: 0,
        durationUs: 1,
        assetId: 'a',
        sourceInUs: 0,
        reversed: true,
      }),
    ).toBe('↺');
  });
});

describe('ruler ticks', () => {
  it('uses denser majors when zoomed in and sparser when zoomed out', () => {
    const durationUs = 60_000_000;
    const dense = buildRulerTicks({ durationUs, pixelsPerSecond: 200, minMajorPx: 80 });
    const sparse = buildRulerTicks({ durationUs, pixelsPerSecond: 5, minMajorPx: 80 });
    const denseMajors = dense.filter((t) => t.major);
    const sparseMajors = sparse.filter((t) => t.major);
    expect(denseMajors.length).toBeGreaterThan(sparseMajors.length);
    // At 200 px/s, 0.5s major = 100px ≥ 80 → majors every 0.5s
    expect(denseMajors[1]!.timeUs - denseMajors[0]!.timeUs).toBe(500_000);
    // At 5 px/s, 30s major = 150px → majors every 30s
    expect(sparseMajors[1]!.timeUs - sparseMajors[0]!.timeUs).toBe(30_000_000);
  });
  it('clamps ticks to duration and formats compact labels', () => {
    const ticks = buildRulerTicks({
      durationUs: 2_500_000,
      pixelsPerSecond: 100,
      minMajorPx: 80,
    });
    expect(ticks.every((t) => t.timeUs <= 2_500_000)).toBe(true);
    expect(ticks.some((t) => t.timeUs === 0)).toBe(true);
    expect(formatRulerLabel(0)).toBe('0:00');
    expect(formatRulerLabel(65_000_000)).toBe('1:05');
    expect(formatRulerLabel(3_661_000_000)).toBe('1:01:01');
  });
});

describe('snapTime binary search', () => {
  const viewport = { originUs: 0, pixelsPerSecond: 1 };
  it('returns the proposed time when candidates are empty', () => {
    expect(snapTime(1_000_000, [], viewport)).toBe(1_000_000);
  });

  it('matches the linear scan result for unsorted small candidate sets', () => {
    const tight = { originUs: 0, pixelsPerSecond: 100 };
    expect(snapTime(2_049_000, [2_000_000], tight, 8)).toBe(2_000_000);
    expect(snapTime(2_090_000, [2_000_000], tight, 8)).toBe(2_090_000);
  });

  it('locates the nearest neighbour in O(log N) over 32+ sorted candidates', () => {
    const candidates: number[] = [];
    for (let i = 0; i < 64; i++) candidates.push(i * 1_000_000);
    // Exactly on a candidate
    expect(snapTime(33_000_000, candidates, viewport)).toBe(33_000_000);
    // Between two candidates, prefers the closer one
    expect(snapTime(33_400_000, candidates, viewport)).toBe(33_000_000);
    expect(snapTime(33_600_000, candidates, viewport)).toBe(34_000_000);
    // Outside the threshold, returns the proposal unchanged
    expect(snapTime(33_400_000, candidates, viewport, 0.1)).toBe(33_400_000);
  });

  it('accepts unsorted 32+ candidate arrays and still picks the true nearest', () => {
    const sorted: number[] = [];
    for (let i = 0; i < 64; i++) sorted.push(i * 1_000_000);
    const shuffled = [...sorted].reverse();
    expect(snapTime(40_400_000, shuffled, viewport)).toBe(40_000_000);
  });
});

describe('EDIT-01-T1 rational-tick ripple, roll, slip and slide', () => {
  const target = { compositionId: 'root', trackId: 'v' };
  for (const rate of [
    { num: 24000, den: 1001 },
    { num: 30000, den: 1001 },
    { num: 30, den: 1 },
  ]) {
    const { num, den } = rate;
    const frame = (n: number) => frameStartUs(n, rate);
    const fixture = (): SpikeProject => ({
      schemaVersion: 0,
      id: 'synthetic-rational',
      rootCompositionId: 'root',
      compositions: {
        root: {
          id: 'root',
          name: 'Root',
          width: 1920,
          height: 1080,
          frameRate: rate,
          durationUs: frame(400),
          tracks: [
            {
              id: 'v',
              kind: 'video',
              family: 'visual',
              order: 0,
              enabled: true,
              clips: [
                {
                  kind: 'video',
                  id: 'a',
                  assetId: 'av-a',
                  startUs: 0,
                  durationUs: frame(30),
                  sourceInUs: 0,
                },
                {
                  kind: 'video',
                  id: 'b',
                  assetId: 'av-b',
                  startUs: frame(30),
                  durationUs: frame(60) - frame(30),
                  sourceInUs: frame(100),
                },
                {
                  kind: 'video',
                  id: 'c',
                  assetId: 'av-c',
                  startUs: frame(60),
                  durationUs: frame(90) - frame(60),
                  sourceInUs: frame(200),
                },
              ],
            },
            {
              id: 'locked-audio',
              kind: 'video',
              family: 'audio',
              order: 1,
              enabled: true,
              locked: true,
              clips: [
                {
                  kind: 'video',
                  id: 'music',
                  assetId: 'music',
                  startUs: 0,
                  durationUs: frame(90),
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    });
    const clips = (project: SpikeProject, trackIndex = 0) =>
      Object.fromEntries(
        project.compositions.root!.tracks[trackIndex]!.clips.map((clip) => [clip.id, clip]),
      );
    const onGrid = (project: SpikeProject) => {
      for (const clip of project.compositions.root!.tracks[0]!.clips) {
        for (const time of [clip.startUs, clip.startUs + clip.durationUs]) {
          expect(frame(frameIndexAtUs(time, rate)), `${clip.id}@${time}`).toBe(time);
        }
      }
    };
    const roundTrip = (project: SpikeProject, result: ReturnType<typeof applyRippleTrim>) => {
      expect(result.record.commands.length).toBeGreaterThan(0);
      for (const command of result.record.commands) {
        expect([
          'timeline.trimClipStart',
          'timeline.trimClipEnd',
          'timeline.moveClip',
          'timeline.slipClip',
        ]).toContain(command.type);
      }
      const undone = applyRecordedTransaction(result.project, result.record, 'undo');
      expect(undone).toEqual(project);
      expect(applyRecordedTransaction(undone, result.record, 'redo')).toEqual(result.project);
      expect(clips(result.project, 1)).toEqual(clips(project, 1));
      onGrid(result.project);
    };

    it(`ripples end and start edges on the ${num}/${den} grid`, () => {
      const project = fixture();
      const before = structuredClone(project);
      const shorter = applyRippleTrim(project, target, 'b', 'end', 50);
      expect(project).toEqual(before);
      expect(clips(shorter.project)).toMatchObject({
        a: { startUs: 0, durationUs: frame(30) },
        b: { startUs: frame(30), durationUs: frame(50) - frame(30), sourceInUs: frame(100) },
        c: { startUs: frame(50), durationUs: frame(80) - frame(50), sourceInUs: frame(200) },
      });
      roundTrip(project, shorter);

      const longer = applyRippleTrim(project, target, 'b', 'end', 71);
      expect(clips(longer.project)).toMatchObject({
        b: { startUs: frame(30), durationUs: frame(71) - frame(30) },
        c: { startUs: frame(71), durationUs: frame(101) - frame(71) },
      });
      roundTrip(project, longer);

      const head = applyRippleTrim(project, target, 'b', 'start', 40);
      expect(clips(head.project)).toMatchObject({
        b: {
          startUs: frame(30),
          durationUs: frame(50) - frame(30),
          sourceInUs: frame(100) + frame(40) - frame(30),
        },
        c: { startUs: frame(50), durationUs: frame(80) - frame(50) },
      });
      roundTrip(project, head);

      const restored = applyRippleTrim(head.project, target, 'b', 'start', 20);
      expect(clips(restored.project).b).toMatchObject({
        startUs: frame(30),
        durationUs: frame(60) - frame(30),
      });
      expect(clips(restored.project).c).toMatchObject({
        startUs: frame(60),
        durationUs: frame(90) - frame(60),
      });
    });

    it(`rolls, slips and slides without moving the locked track at ${num}/${den}`, () => {
      const project = fixture();
      const roll = applyRollEdit(project, target, 'a', 'b', 35);
      expect(clips(roll.project)).toMatchObject({
        a: { startUs: 0, durationUs: frame(35) },
        b: {
          startUs: frame(35),
          durationUs: frame(60) - frame(35),
          sourceInUs: frame(100) + frame(35) - frame(30),
        },
        c: { startUs: frame(60) },
      });
      roundTrip(project, roll);
      const rollBack = applyRollEdit(project, target, 'a', 'b', 25);
      expect(clips(rollBack.project).b).toMatchObject({
        startUs: frame(25),
        durationUs: frame(60) - frame(25),
        sourceInUs: frame(100) - (frame(30) - frame(25)),
      });
      roundTrip(project, rollBack);

      for (const [delta, source] of [
        [5, frame(205)],
        [-5, frame(195)],
      ] as const) {
        const slip = applySlipEdit(project, target, 'c', delta);
        expect(clips(slip.project).c).toMatchObject({
          startUs: frame(60),
          durationUs: frame(90) - frame(60),
          sourceInUs: source,
        });
        expect(clips(slip.project).b).toEqual(clips(project).b);
        roundTrip(project, slip);
      }

      const slide = applySlideEdit(project, target, 'b', 4);
      expect(clips(slide.project)).toMatchObject({
        a: { startUs: 0, durationUs: frame(34) },
        b: { startUs: frame(34), durationUs: frame(64) - frame(34), sourceInUs: frame(100) },
        c: {
          startUs: frame(64),
          durationUs: frame(90) - frame(64),
          sourceInUs: frame(200) + frame(64) - frame(60),
        },
      });
      roundTrip(project, slide);
      const slideBack = applySlideEdit(project, target, 'b', -7);
      expect(clips(slideBack.project)).toMatchObject({
        a: { durationUs: frame(23) },
        b: { startUs: frame(23), durationUs: frame(53) - frame(23) },
        c: {
          startUs: frame(53),
          durationUs: frame(90) - frame(53),
          sourceInUs: frame(200) - (frame(60) - frame(53)),
        },
      });
      roundTrip(project, slideBack);
    });

    it(`slips an entire nested window in either direction at ${num}/${den} with an exact inverse`, () => {
      const base = fixture();
      const root = base.compositions.root!;
      const original = {
        id: 'compound',
        kind: 'composition' as const,
        compositionId: 'child',
        startUs: frame(30),
        durationUs: frame(60) - frame(30),
        childOffsetUs: frame(60),
      };
      const project = {
        ...base,
        compositions: {
          ...base.compositions,
          child: { ...root, id: 'child', tracks: [] },
          root: {
            ...root,
            tracks: root.tracks.map((track) =>
              track.id === 'v'
                ? {
                    ...track,
                    clips: track.clips.map((clip) => (clip.id === 'b' ? original : clip)),
                  }
                : track,
            ),
          },
        },
      };
      for (const delta of [-50, 50]) {
        const result = applySlipEdit(project, target, original.id, delta);
        expect(result.record.commands.map((command) => command.type)).toEqual([
          'timeline.slipClip',
        ]);
        expect(clips(result.project)[original.id]).toEqual({
          ...original,
          childOffsetUs: frame(60 + delta),
        });
        roundTrip(project, result);
      }
    });

    it(`requires known media for a large video slip at ${num}/${den}`, () => {
      expect(() => applySlipEdit(fixture(), target, 'b', 60)).toThrow(
        expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
      );
    });

    it(`stays on the grid and undoes 120 mixed edits exactly at ${num}/${den}`, () => {
      const project = fixture();
      const history: Array<ReturnType<typeof applyRippleTrim>> = [];
      let current = project;
      const step = (result: ReturnType<typeof applyRippleTrim>) => {
        history.push(result);
        current = result.project;
        onGrid(current);
      };
      for (let index = 1; index <= 30; index++) {
        const cut = 30 + (index % 7) + 1;
        if (frameIndexAtUs(clips(current).b!.startUs, rate) !== cut)
          step(applyRollEdit(current, target, 'a', 'b', cut));
        step(applySlideEdit(current, target, 'b', index % 2 === 0 ? 1 : -1));
        step(applySlipEdit(current, target, 'c', index % 3 === 0 ? 2 : -1));
        const c = clips(current).c!;
        const endFrame = frameIndexAtUs(c.startUs + c.durationUs, rate);
        const wanted = frameIndexAtUs(c.startUs, rate) + 20 + (index % 5);
        if (wanted !== endFrame) step(applyRippleTrim(current, target, 'c', 'end', wanted));
      }
      expect(history.length).toBeGreaterThanOrEqual(90);
      let undone = current;
      for (const result of [...history].reverse()) {
        undone = applyRecordedTransaction(undone, result.record, 'undo');
      }
      expect(undone).toEqual(project);
      let rolled = project;
      for (const cut of [31, 37, 29, 45, 30])
        rolled = applyRollEdit(rolled, target, 'a', 'b', cut).project;
      expect(rolled).toEqual(project);
    });

    it(`refuses locked tracks, linked A/V members, off-grid and speed-changed clips at ${num}/${den}`, () => {
      const project = fixture();
      const root = project.compositions.root!;
      const video = root.tracks[0]!;
      const withVideo = (track: typeof video, extra: Partial<SpikeProject> = {}): SpikeProject => ({
        ...project,
        ...extra,
        compositions: { root: { ...root, tracks: [track, root.tracks[1]!] } },
      });
      const cases: Array<[SpikeProject, () => unknown, RegExp]> = [];
      const locked = withVideo({ ...video, locked: true });
      cases.push([locked, () => applyRippleTrim(locked, target, 'b', 'end', 50), /locked/]);
      cases.push([
        project,
        () =>
          applyRollEdit(
            project,
            { compositionId: 'root', trackId: 'locked-audio' },
            'music',
            'music',
            10,
          ),
        /locked/,
      ]);
      const linked = withVideo(video, {
        linkGroups: [{ id: 'av', compositionId: 'root', clipIds: ['c', 'music'] }],
      });
      cases.push([linked, () => applyRippleTrim(linked, target, 'b', 'end', 50), /linked A\/V/]);
      cases.push([linked, () => applySlipEdit(linked, target, 'c', 1), /linked A\/V/]);
      const offGrid = withVideo({
        ...video,
        clips: [
          video.clips[0]!,
          { ...video.clips[1]!, durationUs: video.clips[1]!.durationUs - 1 },
          video.clips[2]!,
        ],
      });
      cases.push([offGrid, () => applyRollEdit(offGrid, target, 'a', 'b', 35), /frame grid/]);
      const speed = withVideo({
        ...video,
        clips: [
          video.clips[0]!,
          video.clips[1]!,
          { ...video.clips[2]!, playbackRate: 2 } as (typeof video.clips)[number],
        ],
      });
      cases.push([speed, () => applySlipEdit(speed, target, 'c', 1), /normal-speed/]);
      cases.push([project, () => applyRollEdit(project, target, 'a', 'c', 40), /adjacent/]);
      cases.push([project, () => applySlideEdit(project, target, 'a', 1), /adjacent/]);
      cases.push([
        project,
        () => applyRippleTrim(project, target, 'b', 'end', 30),
        /at least one frame/,
      ]);
      cases.push([project, () => applySlideEdit(project, target, 'b', 40), /each neighbour/]);
      for (const [subject, edit, message] of cases) {
        const before = structuredClone(subject);
        expect(edit).toThrow(message);
        expect(subject).toEqual(before);
      }
    });

    it(`enforces verified media bounds atomically across ripple, roll, slip and slide at ${num}/${den}`, () => {
      const project = fixture();
      const [clipA, clipB, clipC] = project.compositions.root!.tracks[0]!.clips;
      if (clipA?.kind !== 'video' || clipB?.kind !== 'video' || clipC?.kind !== 'video') {
        throw new Error('Expected video clips');
      }
      const assets = {
        [clipA.assetId]: {
          id: clipA.assetId,
          kind: 'video' as const,
          displayName: 'A',
          descriptor: { mimeType: 'video/mp4', durationUs: clipA.sourceInUs + clipA.durationUs },
        },
        [clipB.assetId]: {
          id: clipB.assetId,
          kind: 'video' as const,
          displayName: 'B',
          descriptor: {
            mimeType: 'video/mp4',
            durationUs: clipB.sourceInUs + clipB.durationUs + frame(2),
          },
        },
        [clipC.assetId]: {
          id: clipC.assetId,
          kind: 'video' as const,
          displayName: 'C',
          descriptor: {
            mimeType: 'video/mp4',
            durationUs: clipC.sourceInUs + clipC.durationUs + frame(2),
          },
        },
      };
      const before = JSON.stringify(project);
      // Ripple end beyond A's media duration refuses atomically.
      expect(() => applyRippleTrim(project, target, 'a', 'end', 35, assets)).toThrow(
        /available source/,
      );
      // Roll right beyond A's media duration refuses atomically.
      expect(() => applyRollEdit(project, target, 'a', 'b', 35, assets)).toThrow(
        /available source/,
      );
      // Small slip beyond C's tail handle refuses atomically (still < clip.durationUs).
      expect(() => applySlipEdit(project, target, 'c', 5, assets)).toThrow(/available source/);
      // Slide right beyond A's media duration refuses atomically.
      expect(() => applySlideEdit(project, target, 'b', 5, assets)).toThrow(/available source/);
      expect(JSON.stringify(project)).toBe(before);

      // In-bounds edits with assets succeed and round-trip cleanly.
      const legalSlip = applySlipEdit(project, target, 'c', 1, assets);
      expect(clips(legalSlip.project).c).toMatchObject({
        startUs: clipC.startUs,
        durationUs: clipC.durationUs,
      });
      roundTrip(project, legalSlip);
    });
  }
});

describe('NTSC 29.97 fps full-duration rational freeze-frame and clip-rate edits', () => {
  it('avoids +1us source-boundary overrun on full-duration freeze-frame and clip-rate changes', () => {
    const rate = { num: 30000, den: 1001 };
    const frame = (index: number) => frameStartUs(index, rate);
    // 11-frame clip: split at frame 1 leaves [33367, 367033) dur=333666;
    // shifting +1 or +2 frames lands on dur=333667 (+1us over mediaUs=367033).
    const fullDurationUs = frame(11);
    const project: SpikeProject = {
      id: 'ntsc-test',
      schemaVersion: 0,
      rootCompositionId: 'root',
      compositions: {
        root: {
          id: 'root',
          name: 'NTSC',
          width: 1920,
          height: 1080,
          frameRate: rate,
          durationUs: frame(300),
          tracks: [
            {
              id: 'v1',
              kind: 'video',
              name: 'V1',
              order: 0,
              enabled: true,
              clips: [
                {
                  kind: 'video',
                  id: 'a',
                  assetId: 'asset-a',
                  startUs: 0,
                  durationUs: fullDurationUs,
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    };
    const assets = {
      'asset-a': {
        id: 'asset-a',
        kind: 'video' as const,
        displayName: 'A',
        descriptor: {
          mimeType: 'video/mp4',
          durationUs: fullDurationUs,
        },
      },
    };
    const target = { compositionId: 'root', trackId: 'v1' };

    const frozen = applyRationalFreezeFrame(
      project,
      target,
      'a',
      1,
      1,
      { freezeClipId: 'a-hold', rightClipId: 'a-right' },
      assets,
    );
    const frozenClips = frozen.project.compositions
      .root!.tracks[0]!.clips.slice()
      .sort((l, r) => l.startUs - r.startUs);
    expect(frozenClips.map((c) => c.id)).toEqual(['a', 'a-hold', 'a-right']);
    const rightHalf = frozenClips[2]!;
    if (rightHalf.kind === 'video') {
      expect(rightHalf.sourceInUs + rightHalf.durationUs).toBeLessThanOrEqual(fullDurationUs);
    }
    expect(frozenClips[1]!.startUs).toBe(frozenClips[0]!.startUs + frozenClips[0]!.durationUs);
    expect(frozenClips[2]!.startUs).toBe(frozenClips[1]!.startUs + frozenClips[1]!.durationUs);

    // Clip rate change forwarding assets must also succeed without +1us overrun.
    const slowed = applyRationalClipRate(project, target, 'a', 0.5, assets);
    const slowedClip = slowed.project.compositions.root!.tracks[0]!.clips[0]!;
    expect(slowedClip.kind).toBe('video');
    if (slowedClip.kind === 'video') {
      expect(
        slowedClip.sourceInUs + Math.round(slowedClip.durationUs * (slowedClip.playbackRate ?? 1)),
      ).toBeLessThanOrEqual(fullDurationUs);
    }
  });
});
