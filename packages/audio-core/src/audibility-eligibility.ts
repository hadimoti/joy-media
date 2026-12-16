/**
 * Unified audio audibility, mute, and solo eligibility decision (4C.3-07).
 *
 * Covers every audio source family (`embedded`, `replacement`, `detached`,
 * `separate-lane`, `remapped`) with one deterministic matrix shared by
 * preview, meter, and export:
 * - Asset validation (`assetValid`) stays strictly separate from audible decoding (`shouldDecode`).
 * - Muted clips/tracks/curves stay silent, cannot suppress other tracks, and never trigger avoidable decode.
 * - Track solo and clip solo are evaluated on distinct, qualified matrices (including multiple solos
 *   and muted solos where mute wins over solo).
 */

export type AudioSourceFamily =
  | 'embedded'
  | 'replacement'
  | 'detached'
  | 'separate-lane'
  | 'remapped';

export interface AudioAudibilityCandidate {
  readonly id: string;
  readonly trackId: string;
  readonly family: AudioSourceFamily;
  /** True when the underlying source asset/binding passes structural & coverage validation. */
  readonly assetValid: boolean;
  readonly trackMuted?: boolean | undefined;
  readonly trackHidden?: boolean | undefined;
  readonly trackSolo?: boolean | undefined;
  readonly clipMuted?: boolean | undefined;
  readonly clipSolo?: boolean | undefined;
  /** Optional clip/track gain (<= 0 is silent and skips avoidable decode). */
  readonly gain?: number | undefined;
  /** True when a video/curve clip's audio cannot play on this route (e.g., frozen rate=0 or unsupported remap). */
  readonly routePlayable?: boolean | undefined;
}

export type AudioInaudibilityReason =
  | 'audible'
  | 'asset-invalid'
  | 'route-unplayable'
  | 'track-muted'
  | 'track-hidden'
  | 'clip-muted'
  | 'zero-gain'
  | 'suppressed-by-track-solo'
  | 'suppressed-by-clip-solo';

export interface AudioAudibilityDecision {
  readonly id: string;
  readonly trackId: string;
  readonly family: AudioSourceFamily;
  /** Asset validation outcome — independent of mute/solo/decode state. */
  readonly assetValid: boolean;
  /** Whether this source contributes audible signal to preview, meter, and export. */
  readonly audible: boolean;
  /** Whether audio decode/PCM rendering should be scheduled (never true when muted/suppressed/invalid). */
  readonly shouldDecode: boolean;
  readonly reason: AudioInaudibilityReason;
}

export interface AudioAudibilityMatrixResult {
  readonly hasActiveTrackSolo: boolean;
  readonly hasActiveClipSolo: boolean;
  readonly activeSoloTrackIds: readonly string[];
  readonly activeSoloClipIds: readonly string[];
  readonly decisions: readonly AudioAudibilityDecision[];
}

function isUnmutedAndPlayable(candidate: AudioAudibilityCandidate): boolean {
  if (!candidate.assetValid) return false;
  if (candidate.routePlayable === false) return false;
  if (candidate.trackMuted === true) return false;
  if (candidate.trackHidden === true) return false;
  if (candidate.clipMuted === true) return false;
  if (candidate.gain !== undefined && candidate.gain <= 0) return false;
  return true;
}

/**
 * Evaluate one unified audibility & decode-eligibility matrix across all source families.
 *
 * Rules:
 * 1. A muted track (`trackMuted === true`) or muted clip (`clipMuted === true`) is NEVER audible
 *    and NEVER activates solo suppression (a muted solo or muted curve cannot silence other tracks).
 * 2. Track solo activates iff at least one unmuted, unhidden track has `trackSolo === true`
 *    (even if that track has multiple soloed tracks — all unmuted soloed tracks remain audible).
 * 3. Clip solo activates iff at least one unmuted, playable, asset-valid clip has `clipSolo === true`
 *    (supporting multiple clip solos simultaneously).
 * 4. When both track solo and clip solo are active, a candidate must belong to an active soloed track
 *    AND be an active soloed clip (distinct matrices composed deterministically).
 * 5. `assetValid` is always preserved verbatim so callers validate assets separately from decoding.
 */
export function evaluateAudioAudibilityMatrix(
  candidates: readonly AudioAudibilityCandidate[],
): AudioAudibilityMatrixResult {
  const soloTrackSet = new Set<string>();
  const soloClipSet = new Set<string>();

  for (const candidate of candidates) {
    // Muted track solo cannot suppress other tracks.
    if (
      candidate.trackSolo === true &&
      candidate.trackMuted !== true &&
      candidate.trackHidden !== true
    ) {
      soloTrackSet.add(candidate.trackId);
    }
    // Muted or unplayable clip solo (including a muted curve) cannot suppress other tracks/clips.
    if (candidate.clipSolo === true && isUnmutedAndPlayable(candidate)) {
      soloClipSet.add(candidate.id);
    }
  }

  const hasActiveTrackSolo = soloTrackSet.size > 0;
  const hasActiveClipSolo = soloClipSet.size > 0;

  const decisions: AudioAudibilityDecision[] = candidates.map((candidate) => {
    const base = {
      id: candidate.id,
      trackId: candidate.trackId,
      family: candidate.family,
      assetValid: candidate.assetValid,
    };

    if (!candidate.assetValid) {
      return { ...base, audible: false, shouldDecode: false, reason: 'asset-invalid' };
    }
    if (candidate.routePlayable === false) {
      return { ...base, audible: false, shouldDecode: false, reason: 'route-unplayable' };
    }
    if (candidate.trackMuted === true) {
      return { ...base, audible: false, shouldDecode: false, reason: 'track-muted' };
    }
    if (candidate.trackHidden === true) {
      return { ...base, audible: false, shouldDecode: false, reason: 'track-hidden' };
    }
    if (candidate.clipMuted === true) {
      return { ...base, audible: false, shouldDecode: false, reason: 'clip-muted' };
    }
    if (candidate.gain !== undefined && candidate.gain <= 0) {
      return { ...base, audible: false, shouldDecode: false, reason: 'zero-gain' };
    }
    if (hasActiveTrackSolo && !soloTrackSet.has(candidate.trackId)) {
      return { ...base, audible: false, shouldDecode: false, reason: 'suppressed-by-track-solo' };
    }
    if (hasActiveClipSolo && !soloClipSet.has(candidate.id)) {
      return { ...base, audible: false, shouldDecode: false, reason: 'suppressed-by-clip-solo' };
    }
    return { ...base, audible: true, shouldDecode: true, reason: 'audible' };
  });

  return {
    hasActiveTrackSolo,
    hasActiveClipSolo,
    activeSoloTrackIds: [...soloTrackSet],
    activeSoloClipIds: [...soloClipSet],
    decisions,
  };
}
