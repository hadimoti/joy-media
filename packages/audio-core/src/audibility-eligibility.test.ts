import { describe, expect, it } from 'vitest';
import {
  evaluateAudioAudibilityMatrix,
  type AudioAudibilityCandidate,
} from './audibility-eligibility.js';

describe('unified audio audibility & solo/mute eligibility (4C.3-07)', () => {
  it('covers all 5 source families and keeps asset validation separate from audible decode', () => {
    const candidates: AudioAudibilityCandidate[] = [
      { id: 'emb', trackId: 'v1', family: 'embedded', assetValid: true },
      { id: 'rep', trackId: 'v2', family: 'replacement', assetValid: true, clipMuted: true },
      { id: 'det', trackId: 'a1', family: 'detached', assetValid: false },
      { id: 'lane', trackId: 'a2', family: 'separate-lane', assetValid: true, gain: 0 },
      { id: 'remap', trackId: 'v3', family: 'remapped', assetValid: true, trackMuted: true },
    ];
    const result = evaluateAudioAudibilityMatrix(candidates);
    const byId = Object.fromEntries(result.decisions.map((d) => [d.id, d]));

    expect(byId.emb).toMatchObject({
      assetValid: true,
      audible: true,
      shouldDecode: true,
      reason: 'audible',
    });
    // Muted replacement clip keeps assetValid=true, but skips avoidable decode!
    expect(byId.rep).toMatchObject({
      assetValid: true,
      audible: false,
      shouldDecode: false,
      reason: 'clip-muted',
    });
    // Invalid detached asset fails validation and never decodes.
    expect(byId.det).toMatchObject({
      assetValid: false,
      audible: false,
      shouldDecode: false,
      reason: 'asset-invalid',
    });
    // Zero-gain lane skips decode.
    expect(byId.lane).toMatchObject({
      assetValid: true,
      audible: false,
      shouldDecode: false,
      reason: 'zero-gain',
    });
    // Muted remapped curve stays silent, skips decode, and cannot suppress emb.
    expect(byId.remap).toMatchObject({
      assetValid: true,
      audible: false,
      shouldDecode: false,
      reason: 'track-muted',
    });
  });

  it('prevents muted curves and muted solos from suppressing other tracks', () => {
    const candidates: AudioAudibilityCandidate[] = [
      // Muted curve with clipSolo=true AND trackSolo=true — must NEVER suppress 'other'!
      {
        id: 'muted-curve',
        trackId: 't-curve',
        family: 'remapped',
        assetValid: true,
        trackMuted: true,
        trackSolo: true,
        clipSolo: true,
      },
      {
        id: 'clip-muted-solo',
        trackId: 't-a',
        family: 'embedded',
        assetValid: true,
        clipMuted: true,
        clipSolo: true,
      },
      { id: 'other', trackId: 't-other', family: 'separate-lane', assetValid: true },
    ];
    const result = evaluateAudioAudibilityMatrix(candidates);
    expect(result.hasActiveTrackSolo).toBe(false);
    expect(result.hasActiveClipSolo).toBe(false);
    const byId = Object.fromEntries(result.decisions.map((d) => [d.id, d]));
    expect(byId['muted-curve']!.shouldDecode).toBe(false);
    expect(byId['clip-muted-solo']!.shouldDecode).toBe(false);
    expect(byId.other).toMatchObject({ audible: true, shouldDecode: true, reason: 'audible' });
  });

  it('evaluates distinct track-solo and clip-solo matrices including multiple solos', () => {
    const candidates: AudioAudibilityCandidate[] = [
      { id: 't1-a', trackId: 't1', family: 'embedded', assetValid: true, trackSolo: true },
      { id: 't2-a', trackId: 't2', family: 'detached', assetValid: true, trackSolo: true },
      { id: 't3-a', trackId: 't3', family: 'separate-lane', assetValid: true },
    ];
    const multiTrackSolo = evaluateAudioAudibilityMatrix(candidates);
    expect(multiTrackSolo.hasActiveTrackSolo).toBe(true);
    expect(multiTrackSolo.hasActiveClipSolo).toBe(false);
    expect(multiTrackSolo.activeSoloTrackIds).toEqual(['t1', 't2']);
    const tById = Object.fromEntries(multiTrackSolo.decisions.map((d) => [d.id, d]));
    expect(tById['t1-a']!.audible).toBe(true);
    expect(tById['t2-a']!.audible).toBe(true);
    expect(tById['t3-a']).toMatchObject({
      audible: false,
      shouldDecode: false,
      reason: 'suppressed-by-track-solo',
    });

    // Multi clip-solo combined with track-solo keeps the matrices distinct and composable.
    const mixed = evaluateAudioAudibilityMatrix([
      {
        id: 'c1',
        trackId: 't1',
        family: 'embedded',
        assetValid: true,
        trackSolo: true,
        clipSolo: true,
      },
      { id: 'c2', trackId: 't1', family: 'replacement', assetValid: true, trackSolo: true },
      { id: 'c3', trackId: 't2', family: 'remapped', assetValid: true, clipSolo: true },
    ]);
    expect(mixed.hasActiveTrackSolo).toBe(true);
    expect(mixed.hasActiveClipSolo).toBe(true);
    const mById = Object.fromEntries(mixed.decisions.map((d) => [d.id, d]));
    expect(mById.c1!.audible).toBe(true);
    expect(mById.c2!.reason).toBe('suppressed-by-clip-solo');
    expect(mById.c3!.reason).toBe('suppressed-by-track-solo');
  });
});
