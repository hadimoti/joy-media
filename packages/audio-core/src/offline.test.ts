import { describe, expect, it } from 'vitest';
import { renderOfflineAudio } from './offline.js';
import { StereoPeakLimiter } from './effects.js';
import { measureLoudness } from './analysis.js';
import type { AudioClipRenderSpec, OfflineRenderConfig } from './offline.js';
import type { AudioBus, AudioClipConfig, AudioEffect } from './graph.js';

describe('offline audio renderer', () => {
  function generateSineWave(
    frequency: number,
    amplitude: number,
    duration: number,
    sampleRate: number,
  ): Float32Array {
    const samples = new Float32Array(sampleRate * duration);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * amplitude;
    }
    return samples;
  }

  const defaultClipConfig: AudioClipConfig = {
    gain: 1.0,
    pan: 0,
    mute: false,
    solo: false,
  };

  describe('root frame PCM placement', () => {
    it.each([1, 2] as const)(
      'mixes legacy and prepared clips in %i-channel output across unaligned ranges',
      (channels) => {
        const legacy = new Float32Array([0.125, 0.25, 0.375, 0.5, 0.625]);
        const left = new Float32Array([1, 2, 3]);
        const right = new Float32Array([-1, -2, -3]);
        const clips: AudioClipRenderSpec[] = [
          {
            clipId: 'legacy',
            samples: legacy,
            channelData: [legacy, legacy],
            startUs: 375_000,
            config: defaultClipConfig,
            effects: [],
          },
          {
            clipId: 'projected',
            samples: left,
            channelData: [left, right],
            startUs: 999_999,
            rootFrame: { firstFrame: 2, sampleRate: 4 },
            config: defaultClipConfig,
            effects: [],
          },
        ];
        const config: OfflineRenderConfig = {
          sampleRate: 4,
          channels,
          startUs: 125_000,
          endUs: 1_125_000,
        };
        const result = renderOfflineAudio(clips, [], config);
        const expectedLeft = [0, 0.125, 1.25, 2.375];
        const expectedRight = [0, 0.125, -0.75, -1.625];
        for (let i = 0; i < 4; i++) {
          expect(result.channelData[0]![i]).toBeCloseTo(expectedLeft[i]!);
          if (channels === 2) expect(result.channelData[1]![i]).toBeCloseTo(expectedRight[i]!);
        }
        const later = renderOfflineAudio(clips, [], {
          ...config,
          startUs: 625_000,
          endUs: 1_625_000,
        });
        // The projected interval is [2, 5); the second range starts at frame 2.
        expect(later.channelData[0]![0]).toBeCloseTo(1.25);
        expect(later.channelData[0]![2]).toBeCloseTo(3.5);
        expect(later.channelData[0]![3]).toBeCloseTo(0.625);
      },
    );

    it.each([8_000, 44_100, 48_000])('uses exact integer root frames at %i Hz', (sampleRate) => {
      const samples = new Float32Array([0.25, 0.5]);
      const clip: AudioClipRenderSpec = {
        clipId: 'projected',
        samples,
        startUs: 0,
        rootFrame: { firstFrame: sampleRate + 1, sampleRate },
        config: defaultClipConfig,
        effects: [],
      };
      const result = renderOfflineAudio([clip], [], {
        sampleRate,
        channels: 1,
        startUs: 1_000_001,
        endUs: 1_001_001,
      });
      expect(result.samples[0]).toBe(0);
      expect(result.samples[1]).toBeCloseTo(0.25);
      expect(result.samples[2]).toBeCloseTo(0.5);
      expect(result.samples[3]).toBe(0);
    });

    it('rejects mismatched rates, unaligned channels and unsafe frame metadata', () => {
      const samples = new Float32Array([0.25, 0.5]);
      const clip: AudioClipRenderSpec = {
        clipId: 'projected',
        samples,
        startUs: 0,
        rootFrame: { firstFrame: 0, sampleRate: 4 },
        config: defaultClipConfig,
        effects: [],
      };
      for (const channels of [1, 2] as const) {
        const config: OfflineRenderConfig = {
          sampleRate: 4,
          channels,
          startUs: 0,
          endUs: 1_000_000,
        };
        expect(() =>
          renderOfflineAudio(
            [{ ...clip, rootFrame: { firstFrame: 0, sampleRate: 8 } }],
            [],
            config,
          ),
        ).toThrow(/placement/i);
        expect(() =>
          renderOfflineAudio(
            [
              {
                ...clip,
                rootFrame: {
                  firstFrame: Number.MAX_SAFE_INTEGER + 1,
                  sampleRate: 4,
                },
              },
            ],
            [],
            config,
          ),
        ).toThrow(/placement/i);
        expect(() =>
          renderOfflineAudio(
            [
              {
                ...clip,
                rootFrame: {
                  firstFrame: Number.MAX_SAFE_INTEGER,
                  sampleRate: 4,
                },
              },
            ],
            [],
            config,
          ),
        ).toThrow(/placement/i);
        expect(() =>
          renderOfflineAudio(
            [{ ...clip, channelData: [samples, new Float32Array(1)] }],
            [],
            config,
          ),
        ).toThrow(/aligned/i);
      }
    });

    it('uses floor for a range beginning before root time zero', () => {
      const samples = new Float32Array([0.5]);
      const clip: AudioClipRenderSpec = {
        clipId: 'projected',
        samples,
        startUs: 0,
        rootFrame: { firstFrame: 0, sampleRate: 4 },
        config: defaultClipConfig,
        effects: [],
      };
      const result = renderOfflineAudio([clip], [], {
        sampleRate: 4,
        channels: 1,
        startUs: -125_000,
        endUs: 625_000,
      });
      expect([...result.samples]).toEqual([0, 0.5, 0]);
    });
  });

  describe('absolute output intervals', () => {
    it.each([1, 2] as const)(
      'places ordinary and prepared PCM on the same grid in %i-channel output',
      (channels) => {
        const ordinary = new Float32Array([0.125, 0.25, 0.375]);
        const root = new Float32Array([0.0625, 0.125, 0.25, 0.5]);
        const clips: AudioClipRenderSpec[] = [
          {
            clipId: 'ordinary',
            samples: ordinary,
            channelData: [ordinary, ordinary],
            startUs: 375_000,
            config: defaultClipConfig,
            effects: [],
          },
          {
            clipId: 'root',
            samples: root,
            channelData: [root, root],
            startUs: 999_999,
            rootFrame: { firstFrame: 1, sampleRate: 4 },
            config: defaultClipConfig,
            effects: [],
          },
        ];
        const config: OfflineRenderConfig = {
          sampleRate: 4,
          channels,
          startUs: 125_000,
          endUs: 1_000_001,
          outputInterval: 'absolute-frame',
        };
        expect([...renderOfflineAudio(clips, [], config).samples]).toEqual([
          0.0625, 0.25, 0.5, 0.875,
        ]);
        // An aligned out-point is excluded even when there is PCM at that instant.
        expect([...renderOfflineAudio(clips, [], { ...config, endUs: 1_000_000 }).samples]).toEqual(
          [0.0625, 0.25, 0.5],
        );

        const bus: AudioBus = {
          id: 'track-bus',
          name: 'Track',
          inputs: ['ordinary', 'root'],
          track: { compositionId: 'root', trackId: 'track' },
          gain: 1,
          pan: 0,
          mute: false,
          solo: false,
        };
        const clipTimes = new Set<number>();
        const busTimes = new Set<number>();
        const driven: OfflineRenderConfig = {
          ...config,
          automation: {
            blockSize: 2,
            clipAt: (_id, timeUs, fallback) => {
              clipTimes.add(timeUs);
              return {
                ...fallback,
                gain: timeUs === 0 || timeUs === 1_000_000 ? 0.25 : 0.5,
              };
            },
            busAt: (_id, timeUs, fallback) => {
              busTimes.add(timeUs);
              return { ...fallback, gain: timeUs === 500_000 ? 0.25 : 0.75 };
            },
          },
        };
        const full = renderOfflineAudio(clips, [bus], driven);
        expect([...clipTimes]).toEqual([500_000, 1_000_000, 1_500_000, 0]);
        expect([...busTimes]).toEqual([0, 500_000, 1_000_000, 1_500_000]);
        const split = 520_000;
        const before = renderOfflineAudio(clips, [bus], {
          ...driven,
          endUs: split,
        });
        const after = renderOfflineAudio(clips, [bus], {
          ...driven,
          startUs: split,
        });
        expect(before.samples.length).toBe(2);
        expect(after.samples.length).toBe(2);
        for (let channel = 0; channel < channels; channel++)
          expect([...before.channelData[channel]!, ...after.channelData[channel]!]).toEqual([
            ...full.channelData[channel]!,
          ]);

        clipTimes.clear();
        busTimes.clear();
        const empty = renderOfflineAudio(clips, [bus], {
          ...driven,
          startUs: 520_000,
          endUs: 530_000,
        });
        expect(empty.durationUs).toBe(10_000);
        expect(empty.channelData.map((data) => data.length)).toEqual(Array(channels).fill(0));
        expect(empty.samples.length).toBe(0);
        expect(clipTimes.size).toBe(0);
        expect(busTimes.size).toBe(0);
      },
    );

    it('uses the absolute fractional sample timestamp at 44.1 kHz', () => {
      const rate = 44_100;
      const parsedTimes: number[] = [];
      const result = renderOfflineAudio(
        [
          {
            clipId: 'future',
            samples: new Float32Array([0.25]),
            startUs: 24,
            config: defaultClipConfig,
            effects: [],
          },
        ],
        [],
        {
          channels: 1,
          sampleRate: rate,
          startUs: 1,
          endUs: 46,
          outputInterval: 'absolute-frame',
          automation: {
            blockSize: 1,
            clipAt: (_id, timeUs, fallback) => {
              parsedTimes.push(timeUs);
              return fallback;
            },
          },
        },
      );
      expect([...result.samples]).toEqual([0, 0.25]);
      expect(parsedTimes).toEqual([45, 68]);
    });
  });

  describe('stereo export', () => {
    const config: OfflineRenderConfig = {
      sampleRate: 1_000_000,
      channels: 2,
      startUs: 0,
      endUs: 4,
    };
    const clip: AudioClipRenderSpec = {
      clipId: 'voice',
      samples: new Float32Array([1, 0, 0, 0]),
      startUs: 0,
      config: defaultClipConfig,
      effects: [],
    };
    it('keeps left/right source content separate at center', () => {
      const result = renderOfflineAudio(
        [
          {
            ...clip,
            channelData: [new Float32Array([1, 0, 0, 0]), new Float32Array([0, 1, 0, 0])],
          },
        ],
        [],
        config,
      );
      expect(result.channelData[0]![0]).toBeCloseTo(1);
      expect(result.channelData[0]![1]).toBeCloseTo(0);
      expect(result.channelData[1]![0]).toBeCloseTo(0);
      expect(result.channelData[1]![1]).toBeCloseTo(1);
    });
    it('mixes the full length of either stereo channel with gain and a clipped start', () => {
      const sources: [number[], number[]][] = [
        [[0.2], [0.4, 0.6, 0.8]],
        [[0.4, 0.6, 0.8], [0.2]],
      ];
      for (const [left, right] of sources) {
        const sourceLeft = new Float32Array(left);
        const sourceRight = new Float32Array(right);
        const result = renderOfflineAudio(
          [
            {
              ...clip,
              samples: sourceLeft,
              channelData: [sourceLeft, sourceRight],
              config: { ...clip.config, gain: 0.5 },
            },
          ],
          [],
          { ...config, startUs: 1 },
        );
        for (let i = 0; i < 3; i++) {
          expect(result.channelData[0]![i]).toBeCloseTo((left[i + 1] ?? 0) * 0.5);
          expect(result.channelData[1]![i]).toBeCloseTo((right[i + 1] ?? 0) * 0.5);
        }
        expect([...sourceLeft]).toEqual(Array.from(new Float32Array(left)));
        expect([...sourceRight]).toEqual(Array.from(new Float32Array(right)));
      }
    });
    it('links limiter gain across stereo channels without changing the source', () => {
      const left = new Float32Array([2, 0.5, 0.25, 0.25]);
      const right = new Float32Array([1, 0.25, 2, 0.125]);
      const result = renderOfflineAudio(
        [
          {
            ...clip,
            samples: left,
            channelData: [left, right],
            effects: [{ kind: 'limiter', ceiling: 0, releaseUs: 10 }],
          },
        ],
        [],
        config,
      );
      expect(result.channelData[0]![0]).toBeCloseTo(1);
      expect(result.channelData[1]![0]).toBeCloseTo(0.5);
      expect(result.channelData[0]![1]! / result.channelData[1]![1]!).toBeCloseTo(2);
      expect(result.channelData[1]![2]).toBeCloseTo(1);
      expect(result.channelData[0]![2]).toBeCloseTo(0.125);
      expect([...left]).toEqual([2, 0.5, 0.25, 0.25]);
      expect([...right]).toEqual([1, 0.25, 2, 0.125]);
    });
    it('limits an explicitly processed stereo multi-bus sum and preserves its envelope across blocks', () => {
      const voiceLeft = new Float32Array([0.75, 0.25, 0.125, 0.125, 0.125, 0]);
      const voiceRight = new Float32Array([0.125, -0.125, 0.125, -0.75, 0.125, 0]);
      const musicLeft = new Float32Array([0.375, 0.125, 0.0625, 0.0625, 0.0625, 0]);
      const musicRight = new Float32Array([0.1875, -0.0625, 0.0625, -0.375, 0.0625, 0]);
      const clips: AudioClipRenderSpec[] = [
        { ...clip, samples: voiceLeft, channelData: [voiceLeft, voiceRight] },
        {
          ...clip,
          clipId: 'music',
          samples: musicLeft,
          channelData: [musicLeft, musicRight],
        },
      ];
      const buses: AudioBus[] = [
        {
          id: 'master',
          name: 'Master',
          gain: 1,
          pan: 0,
          mute: false,
          solo: false,
          inputs: [],
        },
        {
          id: 'music-bus',
          name: 'Music',
          gain: 2,
          pan: 0,
          mute: false,
          solo: false,
          inputs: ['music'],
        },
      ];
      const mixed = renderOfflineAudio(clips, buses, { ...config, endUs: 6 });
      const left = mixed.channelData[0]!;
      const right = mixed.channelData[1]!;
      expect(left[0]).toBeCloseTo(1.5);
      expect(right[0]).toBeCloseTo(0.5);
      expect(mixed.clipping).toBe(true);

      // Selecting per-clip limiters does not turn them into a master limiter:
      // neither individual source exceeds the ceiling before bus gain and summing.
      const clipLimited = renderOfflineAudio(
        clips.map((source) => ({
          ...source,
          effects: [{ kind: 'limiter' as const, ceiling: 0, releaseUs: 2 }],
        })),
        buses,
        { ...config, endUs: 6 },
      );
      expect([...clipLimited.channelData[0]!]).toEqual([...left]);
      expect([...clipLimited.channelData[1]!]).toEqual([...right]);
      expect(clipLimited.clipping).toBe(true);

      const whole = new StereoPeakLimiter(0, 2, config.sampleRate).process(left, right);
      expect(whole[0][0]).toBeCloseTo(1);
      expect(whole[1][0]).toBeCloseTo(1 / 3);
      expect(whole[0][3]).toBeCloseTo(1 / 6);
      expect(whole[1][3]).toBeCloseTo(-1);
      expect(whole[0][1]! / left[1]!).toBeGreaterThan(whole[0][0]! / left[0]!);
      expect(whole[0][1]! / left[1]!).toBeLessThan(1);
      for (let i = 0; i < left.length; i++) {
        expect(Math.abs(whole[0][i]!)).toBeLessThanOrEqual(1);
        expect(Math.abs(whole[1][i]!)).toBeLessThanOrEqual(1);
        if (left[i] !== 0 && right[i] !== 0)
          expect(whole[0][i]! / left[i]!).toBeCloseTo(whole[1][i]! / right[i]!);
      }

      const blockLimiter = new StereoPeakLimiter(0, 2, config.sampleRate);
      const first = blockLimiter.process(left.slice(0, 1), right.slice(0, 1));
      const second = blockLimiter.process(left.slice(1), right.slice(1));
      expect([...first[0], ...second[0]]).toEqual([...whole[0]]);
      expect([...first[1], ...second[1]]).toEqual([...whole[1]]);
      const halfCeiling = new StereoPeakLimiter(20 * Math.log10(0.5), 2, config.sampleRate).process(
        left,
        right,
      );
      expect(halfCeiling[0][0]).toBeCloseTo(0.5);
      expect(halfCeiling[1][0]).toBeCloseTo(1 / 6);
      expect(halfCeiling[1][3]).toBeCloseTo(-0.5);
      expect([...voiceLeft]).toEqual([0.75, 0.25, 0.125, 0.125, 0.125, 0]);
      expect([...voiceRight]).toEqual([0.125, -0.125, 0.125, -0.75, 0.125, 0]);
      expect([...musicLeft]).toEqual([0.375, 0.125, 0.0625, 0.0625, 0.0625, 0]);
      expect([...musicRight]).toEqual([0.1875, -0.0625, 0.0625, -0.375, 0.0625, 0]);
      expect(left[0]).toBeCloseTo(1.5);
      expect(right[0]).toBeCloseTo(0.5);
    });
    it('pans mono with equal power and stereo with crossfeed, like Web Audio', () => {
      const center = renderOfflineAudio([clip], [], config);
      expect(center.channelData[0]![0]).toBeCloseTo(Math.SQRT1_2);
      expect(center.channelData[1]![0]).toBeCloseTo(Math.SQRT1_2);
      const result = renderOfflineAudio(
        [
          {
            ...clip,
            config: { ...clip.config, pan: 1 },
            channelData: [clip.samples, new Float32Array(4)],
          },
        ],
        [],
        config,
      );
      expect(result.channelData[0]![0]).toBeCloseTo(0);
      expect(result.channelData[1]![0]).toBeCloseTo(1);
    });
    it('combines bus and clip pan and respects explicit routing, solo and mute', () => {
      const buses: AudioBus[] = [
        {
          id: 'master',
          name: 'Master',
          gain: 1,
          pan: 0,
          mute: false,
          solo: false,
          inputs: [],
        },
        {
          id: 'voice-bus',
          name: 'Voice',
          gain: 0.5,
          pan: -0.5,
          mute: false,
          solo: true,
          inputs: ['voice'],
        },
      ];
      const voice = {
        ...clip,
        config: { ...clip.config, pan: -0.5, solo: true },
      };
      const result = renderOfflineAudio([voice, { ...clip, clipId: 'music' }], buses, config);
      expect(result.channelData[0]![0]).toBeCloseTo(0.5);
      expect(result.channelData[1]![0]).toBeCloseTo(0);
      const muted = renderOfflineAudio(
        [voice],
        buses.map((bus) => ({ ...bus, mute: true })),
        config,
      );
      expect(muted.channelData.every((channel) => channel.every((sample) => sample === 0))).toBe(
        true,
      );
    });
    it('renders clip overlap when the export range starts inside the clip', () => {
      const result = renderOfflineAudio(
        [
          {
            ...clip,
            samples: new Float32Array([1, 2, 3, 4]),
            config: { ...clip.config, pan: -1 },
          },
        ],
        [],
        { ...config, startUs: 2 },
      );
      expect([...result.channelData[0]!]).toEqual([3, 4]);
    });
    it('ramps pan independently in left and right outputs', () => {
      const result = renderOfflineAudio([{ ...clip, samples: new Float32Array(4).fill(1) }], [], {
        ...config,
        automation: {
          blockSize: 4,
          clipAt: (_id, timeUs, fallback) => ({
            ...fallback,
            pan: -1 + timeUs / 2,
          }),
        },
      });
      expect(result.channelData[0]![0]).toBeCloseTo(1);
      expect(result.channelData[1]![0]).toBeCloseTo(0);
      expect(result.channelData[0]![2]).toBeCloseTo(Math.SQRT1_2);
      expect(result.channelData[1]![2]).toBeCloseTo(Math.SQRT1_2);
    });
  });

  describe('master limiter', () => {
    const ceiling = 20 * Math.log10(0.5);
    const limiter = { enabled: true, ceiling, releaseUs: 200_000 };
    const voiceLeft = new Float32Array([
      0.75, 0.25, 0.125, 0.125, 0.125, 0.125, 0.125, 0.125, 0.125, 0.125,
    ]);
    const voiceRight = new Float32Array([
      0.125, -0.125, 0.125, -0.75, 0.125, 0.125, 0.125, 0.125, 0.125, 0.125,
    ]);
    const musicLeft = new Float32Array([
      0.375, 0.125, 0.0625, 0.0625, 0.0625, 0.0625, 0.0625, 0.0625, 0.0625, 0.0625,
    ]);
    const musicRight = new Float32Array([
      0.1875, -0.0625, 0.0625, -0.375, 0.0625, 0.0625, 0.0625, 0.0625, 0.0625, 0.0625,
    ]);
    const clips: AudioClipRenderSpec[] = [
      {
        clipId: 'voice',
        samples: voiceLeft,
        channelData: [voiceLeft, voiceRight],
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      },
      {
        clipId: 'music',
        samples: musicLeft,
        channelData: [musicLeft, musicRight],
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      },
    ];
    const master: AudioBus = {
      id: 'master',
      name: 'Master',
      gain: 1,
      pan: 0,
      mute: false,
      solo: false,
      inputs: [],
    };
    const music: AudioBus = {
      id: 'music-bus',
      name: 'Music',
      gain: 2,
      pan: 0,
      mute: false,
      solo: false,
      inputs: ['music'],
    };
    const config: OfflineRenderConfig = {
      sampleRate: 10,
      channels: 2,
      startUs: 0,
      endUs: 1_000_000,
    };

    it('limits the post-bus stereo sum with linked attack and release across blocks', () => {
      const buses = [{ ...master, masterLimiter: limiter }, music];
      const raw = renderOfflineAudio(clips, [master, music], {
        ...config,
        automation: { blockSize: 2 },
      });
      expect(raw.channelData[0]![0]).toBeCloseTo(1.5);
      expect(raw.channelData[1]![0]).toBeCloseTo(0.5);
      expect(raw.channelData[1]![3]).toBeCloseTo(-1.5);
      expect(raw.clipping).toBe(true);

      const result = renderOfflineAudio(clips, buses, {
        ...config,
        automation: { blockSize: 2 },
      });
      const [left, right] = result.channelData;
      const releaseAfterAttack = 1 - (2 / 3) * Math.exp(-0.5);
      expect(left![0]).toBeCloseTo(0.5);
      expect(right![0]).toBeCloseTo(1 / 6);
      expect(left![1]).toBeCloseTo(0.5 * releaseAfterAttack);
      expect(left![2]).toBeCloseTo(0.25 * (1 - (2 / 3) * Math.exp(-1)));
      expect(left![3]).toBeCloseTo(1 / 12);
      expect(right![3]).toBeCloseTo(-0.5);
      expect(left![4]).toBeCloseTo(0.25 * releaseAfterAttack);
      for (let i = 0; i < left!.length; i++) {
        expect(Math.abs(left![i]!)).toBeLessThanOrEqual(0.5000001);
        expect(Math.abs(right![i]!)).toBeLessThanOrEqual(0.5000001);
        expect(left![i]! / raw.channelData[0]![i]!).toBeCloseTo(
          right![i]! / raw.channelData[1]![i]!,
        );
        expect(result.samples[i]).toBeCloseTo((left![i]! + right![i]!) / 2);
      }
      for (const blockSize of [1, 4, 10]) {
        const other = renderOfflineAudio(clips, buses, {
          ...config,
          automation: { blockSize },
        });
        expect(other.channelData).toEqual(result.channelData);
      }
      expect(result.peakLevel).toBeCloseTo(20 * Math.log10(0.5 + 1e-10));
      expect(result.clipping).toBe(false);
      expect(result.loudness).toBeCloseTo(
        measureLoudness(result.samples, config.sampleRate).integrated,
      );
      expect(result.loudness).toBeLessThan(raw.loudness);
      expect([...voiceLeft]).toEqual([
        0.75, 0.25, 0.125, 0.125, 0.125, 0.125, 0.125, 0.125, 0.125, 0.125,
      ]);
      expect([...voiceRight]).toEqual([
        0.125, -0.125, 0.125, -0.75, 0.125, 0.125, 0.125, 0.125, 0.125, 0.125,
      ]);
      expect([...musicLeft]).toEqual([
        0.375, 0.125, 0.0625, 0.0625, 0.0625, 0.0625, 0.0625, 0.0625, 0.0625, 0.0625,
      ]);
      expect([...musicRight]).toEqual([
        0.1875, -0.0625, 0.0625, -0.375, 0.0625, 0.0625, 0.0625, 0.0625, 0.0625, 0.0625,
      ]);
    });

    it('leaves mono and stereo output unchanged when missing, disabled, or on a non-master bus', () => {
      for (const channels of [1, 2] as const) {
        const renderConfig = { ...config, channels };
        const original = renderOfflineAudio(clips, [music, master], renderConfig);
        const disabled = renderOfflineAudio(
          clips,
          [music, { ...master, masterLimiter: { ...limiter, enabled: false } }],
          renderConfig,
        );
        const nonMaster = renderOfflineAudio(
          clips,
          [{ ...music, masterLimiter: limiter }, master],
          renderConfig,
        );
        expect(disabled).toEqual(original);
        expect(nonMaster).toEqual(original);
        expect(original.clipping).toBe(true);
      }
    });

    it('limits mono through the selected fallback master and preserves its release across blocks', () => {
      const input = new Float32Array([2, 0.5, 0.5, 2, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
      const source: AudioClipRenderSpec = {
        clipId: 'mono',
        samples: input,
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };
      const fallback = { ...master, id: 'output', masterLimiter: limiter };
      const result = renderOfflineAudio([source], [fallback], {
        ...config,
        channels: 1,
        automation: { blockSize: 2 },
      });
      const releaseAfterAttack = 1 - 0.75 * Math.exp(-0.5);
      expect(result.samples[0]).toBeCloseTo(0.5);
      expect(result.samples[1]).toBeCloseTo(0.5 * releaseAfterAttack);
      expect(result.samples[2]).toBeCloseTo(0.5 * (1 - 0.75 * Math.exp(-1)));
      expect(result.samples[3]).toBeCloseTo(0.5);
      expect(result.samples[4]).toBeCloseTo(0.5 * releaseAfterAttack);
      expect(result.channelData[0]).toBe(result.samples);
      expect(result.peakLevel).toBeCloseTo(20 * Math.log10(0.5 + 1e-10));
      expect(result.clipping).toBe(false);
      expect(result.loudness).toBeCloseTo(
        measureLoudness(result.samples, config.sampleRate).integrated,
      );
      expect([...input]).toEqual([2, 0.5, 0.5, 2, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
    });

    it('leaves sub-ceiling signals unchanged when enabled', () => {
      const left = new Float32Array([0.25, -0.25, 0.125]);
      const right = new Float32Array([-0.125, 0.25, -0.25]);
      const source: AudioClipRenderSpec = {
        clipId: 'quiet',
        samples: left,
        channelData: [left, right],
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };
      for (const channels of [1, 2] as const) {
        const renderConfig = { ...config, channels, endUs: 300_000 };
        const original = renderOfflineAudio([source], [master], renderConfig);
        const result = renderOfflineAudio(
          [source],
          [{ ...master, masterLimiter: limiter }],
          renderConfig,
        );
        expect(result).toEqual(original);
      }
    });

    it('measures a limited right-channel peak instead of the mono compatibility mix', () => {
      const left = new Float32Array([0.25, 0.25, 0.25]);
      const right = new Float32Array([2, 0.25, 0.25]);
      const source: AudioClipRenderSpec = {
        clipId: 'right-peak',
        samples: left,
        channelData: [left, right],
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };
      const result = renderOfflineAudio(
        [source],
        [{ ...master, masterLimiter: { ...limiter, ceiling: 0 } }],
        { ...config, endUs: 300_000 },
      );
      expect(result.channelData[0]![0]).toBeCloseTo(0.125);
      expect(result.channelData[1]![0]).toBeCloseTo(1);
      expect(result.samples[0]).toBeCloseTo(0.5625);
      expect(result.peakLevel).toBeCloseTo(0);
      expect(result.clipping).toBe(true);
    });

    it('honors zero release and reports clipping at the 0 dBFS sample ceiling', () => {
      const input = new Float32Array([2, 0.5, 0.5]);
      const source: AudioClipRenderSpec = {
        clipId: 'mono',
        samples: input,
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };
      const result = renderOfflineAudio(
        [source],
        [
          {
            ...master,
            masterLimiter: { enabled: true, ceiling: 0, releaseUs: 0 },
          },
        ],
        {
          ...config,
          channels: 1,
          endUs: 300_000,
          automation: { blockSize: 1 },
        },
      );
      expect([...result.samples]).toEqual([1, 0.5, 0.5]);
      expect(result.clipping).toBe(true);
      expect(result.peakLevel).toBeCloseTo(0);
    });

    it('handles the minimum ceiling and maximum validated release', () => {
      const input = new Float32Array([2, 0.5]);
      const source: AudioClipRenderSpec = {
        clipId: 'mono',
        samples: input,
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };
      const result = renderOfflineAudio(
        [source],
        [
          {
            ...master,
            masterLimiter: {
              enabled: true,
              ceiling: -120,
              releaseUs: Number.MAX_SAFE_INTEGER,
            },
          },
        ],
        {
          ...config,
          channels: 1,
          endUs: 200_000,
          automation: { blockSize: 1 },
        },
      );
      expect(result.samples[0]).toBeCloseTo(0.000001, 10);
      expect(result.samples[1]).toBeCloseTo(0.00000025, 10);
      expect(result.clipping).toBe(false);
    });
  });

  describe('clip placement', () => {
    it('places clip at correct timeline position', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 2_000_000,
      };

      const clip: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples: new Float32Array([1.0, 1.0, 1.0, 1.0]),
        startUs: 1_000_000,
        config: defaultClipConfig,
        effects: [],
      };

      const result = renderOfflineAudio([clip], [], config);

      expect(result.samples.length).toBe(sampleRate * 2);
      expect(result.samples[0]).toBe(0);
      expect(result.samples[sampleRate]).toBeCloseTo(1.0, 1);
    });

    it('handles multiple clips at different positions', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 3_000_000,
      };

      const clip1: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples: new Float32Array([0.5, 0.5]),
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };

      const clip2: AudioClipRenderSpec = {
        clipId: 'clip2',
        samples: new Float32Array([0.3, 0.3]),
        startUs: 1_000_000,
        config: defaultClipConfig,
        effects: [],
      };

      const clip3: AudioClipRenderSpec = {
        clipId: 'clip3',
        samples: new Float32Array([0.2, 0.2]),
        startUs: 2_000_000,
        config: defaultClipConfig,
        effects: [],
      };

      const result = renderOfflineAudio([clip1, clip2, clip3], [], config);

      expect(result.samples[0]).toBeCloseTo(0.5, 1);
      expect(result.samples[sampleRate]).toBeCloseTo(0.3, 1);
      expect(result.samples[sampleRate * 2]).toBeCloseTo(0.2, 1);
    });

    it('skips clips outside render range', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 1_000_000,
        endUs: 2_000_000,
      };

      const clipBefore: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples: new Float32Array([1.0]),
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };

      const clipAfter: AudioClipRenderSpec = {
        clipId: 'clip2',
        samples: new Float32Array([1.0]),
        startUs: 3_000_000,
        config: defaultClipConfig,
        effects: [],
      };

      const clipInside: AudioClipRenderSpec = {
        clipId: 'clip3',
        samples: new Float32Array([0.5]),
        startUs: 1_500_000,
        config: defaultClipConfig,
        effects: [],
      };

      const result = renderOfflineAudio([clipBefore, clipAfter, clipInside], [], config);

      expect(result.samples[0]).toBe(0);
      expect(result.samples[sampleRate / 2]).toBeCloseTo(0.5, 1);
    });

    it('skips muted clips', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 1_000_000,
      };

      const mutedClip: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples: new Float32Array([1.0, 1.0]),
        startUs: 0,
        config: { ...defaultClipConfig, mute: true },
        effects: [],
      };

      const result = renderOfflineAudio([mutedClip], [], config);

      expect(result.samples[0]).toBe(0);
      expect(result.samples[1]).toBe(0);
    });
  });

  describe('effect application', () => {
    it('applies clip-level effects', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 1_000_000,
      };

      const samples = generateSineWave(1000, 0.5, 1, sampleRate);
      const eqEffect: AudioEffect = {
        kind: 'eq',
        bands: [{ frequency: 1000, gain: 6, q: 1, type: 'peaking' }],
      };

      const clip: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples,
        startUs: 0,
        config: defaultClipConfig,
        effects: [eqEffect],
      };

      const result = renderOfflineAudio([clip], [], config);

      expect(result.peakLevel).toBeGreaterThan(-10);
    });

    it('applies multiple effects in order', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 1_000_000,
      };

      const samples = generateSineWave(1000, 0.5, 1, sampleRate);
      const effects: AudioEffect[] = [
        {
          kind: 'eq',
          bands: [{ frequency: 1000, gain: 3, q: 1, type: 'peaking' }],
        },
        { kind: 'limiter', ceiling: -6, releaseUs: 50000 },
      ];

      const clip: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples,
        startUs: 0,
        config: defaultClipConfig,
        effects,
      };

      const result = renderOfflineAudio([clip], [], config);

      expect(result.peakLevel).toBeLessThan(-5);
    });

    it('applies track-bound bus effects after the track sum and before its fader', () => {
      const sampleRate = 48000;
      const samples = generateSineWave(1000, 0.1, 1, sampleRate);
      const clips: AudioClipRenderSpec[] = ['one', 'two'].map((clipId) => ({
        clipId,
        samples,
        channelData: [samples, samples],
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      }));
      const dialogue = {
        id: 'dialogue',
        name: 'Dialogue',
        gain: 0.5,
        pan: 0,
        mute: false,
        solo: false,
        inputs: ['one', 'two'],
        track: { compositionId: 'root', trackId: 'dialogue' },
      };
      const master = {
        id: 'master',
        name: 'Master',
        gain: 0.5,
        pan: 0,
        mute: false,
        solo: false,
        inputs: [],
      };
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 2,
        startUs: 0,
        endUs: 1_000_000,
      };
      const base = renderOfflineAudio(clips, [master, dialogue], config);
      const processed = renderOfflineAudio(clips, [master, dialogue], {
        ...config,
        busEffects: new Map([
          [
            'dialogue',
            [
              {
                kind: 'eq',
                bands: [{ frequency: 1000, gain: 6, q: 1, type: 'peaking' }],
              },
            ],
          ],
        ]),
      });
      expect(processed.peakLevel).toBeGreaterThan(base.peakLevel + 4);
    });
  });

  describe('clip config application', () => {
    it('applies gain', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 1_000_000,
      };

      const clip: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples: new Float32Array([0.5, 0.5]),
        startUs: 0,
        config: { ...defaultClipConfig, gain: 0.5 },
        effects: [],
      };

      const result = renderOfflineAudio([clip], [], config);

      expect(result.samples[0]).toBeCloseTo(0.25, 2);
    });

    it('applies fade-in', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 1_000_000,
      };

      const samples = new Float32Array(100).fill(1.0);
      const clip: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples,
        startUs: 0,
        config: { ...defaultClipConfig, fadeInUs: 1_000 },
        effects: [],
      };

      const result = renderOfflineAudio([clip], [], config);

      expect(result.samples[0]).toBeCloseTo(0.0, 2);
      expect(result.samples[24]).toBeCloseTo(0.5, 1);
    });

    it('applies fade-out', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 1_000_000,
      };

      const samples = new Float32Array(100).fill(1.0);
      const clip: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples,
        startUs: 0,
        config: { ...defaultClipConfig, fadeOutUs: 50_000 },
        effects: [],
      };

      const result = renderOfflineAudio([clip], [], config);

      expect(result.samples[99]).toBeCloseTo(0.0, 1);
    });
  });

  describe('bus routing', () => {
    it('routes clips through buses', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 1_000_000,
      };

      const buses: AudioBus[] = [
        {
          id: 'bus1',
          name: 'Master',
          gain: 1.0,
          pan: 0,
          mute: false,
          solo: false,
          inputs: [],
        },
      ];

      const clip: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples: new Float32Array([0.5, 0.5]),
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };

      const result = renderOfflineAudio([clip], buses, config);

      expect(result.samples[0]).toBeCloseTo(0.5, 1);
    });

    it('applies bus gain', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 1_000_000,
      };

      const buses: AudioBus[] = [
        {
          id: 'bus1',
          name: 'Master',
          gain: 0.5,
          pan: 0,
          mute: false,
          solo: false,
          inputs: [],
        },
      ];

      const clip: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples: new Float32Array([1.0, 1.0]),
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };

      const result = renderOfflineAudio([clip], buses, config);

      expect(result.samples[0]).toBeCloseTo(0.5, 1);
    });

    it('skips muted buses', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 1_000_000,
      };

      const buses: AudioBus[] = [
        {
          id: 'bus1',
          name: 'Master',
          gain: 1.0,
          pan: 0,
          mute: true,
          solo: false,
          inputs: [],
        },
      ];

      const clip: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples: new Float32Array([1.0, 1.0]),
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };

      const result = renderOfflineAudio([clip], buses, config);

      expect(result.samples[0]).toBeCloseTo(0, 1);
    });
  });

  describe('mixing', () => {
    it('mixes multiple clips correctly', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 1_000_000,
      };

      const clip1: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples: new Float32Array([0.3, 0.3]),
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };

      const clip2: AudioClipRenderSpec = {
        clipId: 'clip2',
        samples: new Float32Array([0.2, 0.2]),
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };

      const result = renderOfflineAudio([clip1, clip2], [], config);

      expect(result.samples[0]).toBeCloseTo(0.5, 1);
    });
  });

  describe('measurements', () => {
    it('measures peak level accurately', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 1_000_000,
      };

      const samples = generateSineWave(1000, 0.5, 1, sampleRate);
      const clip: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples,
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };

      const result = renderOfflineAudio([clip], [], config);

      expect(result.peakLevel).toBeLessThan(0);
      expect(result.peakLevel).toBeGreaterThan(-10);
    });

    it('measures loudness accurately', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 5_000_000,
      };

      const samples = generateSineWave(1000, 0.5, 5, sampleRate);
      const clip: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples,
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };

      const result = renderOfflineAudio([clip], [], config);

      expect(result.loudness).toBeLessThan(0);
      expect(result.loudness).toBeGreaterThan(-50);
    });

    it('detects clipping', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 1_000_000,
      };

      const clip: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples: new Float32Array([1.5, 1.5]),
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };

      const result = renderOfflineAudio([clip], [], config);

      expect(result.clipping).toBe(true);
    });

    it('reports no clipping for normal audio', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 1_000_000,
      };

      const clip: AudioClipRenderSpec = {
        clipId: 'clip1',
        samples: new Float32Array([0.5, 0.5]),
        startUs: 0,
        config: defaultClipConfig,
        effects: [],
      };

      const result = renderOfflineAudio([clip], [], config);

      expect(result.clipping).toBe(false);
    });

    it('returns correct duration', () => {
      const sampleRate = 48000;
      const config: OfflineRenderConfig = {
        sampleRate,
        channels: 1,
        startUs: 0,
        endUs: 2_000_000,
      };

      const result = renderOfflineAudio([], [], config);

      expect(result.durationUs).toBe(2_000_000);
      expect(result.sampleRate).toBe(sampleRate);
      expect(result.channels).toBe(1);
    });

    it('ramps resolved automation across short blocks without static zipper steps', () => {
      const result = renderOfflineAudio(
        [
          {
            clipId: 'automation',
            samples: new Float32Array([1, 1, 1, 1]),
            startUs: 0,
            config: defaultClipConfig,
            effects: [],
          },
        ],
        [],
        {
          sampleRate: 1_000_000,
          channels: 1,
          startUs: 0,
          endUs: 4,
          automation: {
            blockSize: 4,
            clipAt: (_clipId, timeUs, fallback) => ({
              ...fallback,
              gain: 1 - timeUs / 4,
            }),
          },
        },
      );
      expect([...result.samples]).toEqual([1, 0.75, 0.5, 0.25]);
    });
  });
});
