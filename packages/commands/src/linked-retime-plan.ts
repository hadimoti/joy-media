import {
  resolveSpeedCurveEdit,
  resolveSpeedCurveGrid,
  validateAuthoredSpeedSources,
  validateSpikeProject,
  type JoyProjectV1,
  type Rational,
  type SpeedCurveLimits,
  type SpikeProject,
  type TimelineLinkGroup,
  type Track,
  type VideoClip,
} from '@joy-media/project-schema';

interface TrustedLinkedRetimeMember {
  readonly track: Track;
  readonly clip: VideoClip;
  /** A shared source-time origin established by the host, never an asset or clip ID. */
  readonly sourceClock: object;
  /** Verified original bytes and duration observed by the same host authority. */
  readonly original: {
    readonly sha256: string;
    readonly bytes: number;
    readonly durationUs: number;
  };
  readonly sourceFrameRate?: Rational;
  readonly audioSampleRate?: number;
  readonly limits?: SpeedCurveLimits;
}

interface TrustedLinkedRetimeGroup {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
  readonly revision: string;
  readonly group: TimelineLinkGroup;
  readonly members: readonly TrustedLinkedRetimeMember[];
}

interface LinkedRetimeScope {
  readonly projectId: string;
  readonly revision: string;
  readonly compositionId: string;
  readonly groupId: string;
}

/** Host dependency. Membership must come from independently issued, durable ownership. */
interface LinkedRetimeAuthority {
  resolve(scope: LinkedRetimeScope): TrustedLinkedRetimeGroup | undefined;
}

interface LinkedRetimeRequest extends LinkedRetimeScope {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
  readonly fixedEdge: 'start' | 'end';
  readonly targetDurationUs: number;
}

function refuse(
  code: 'authority' | 'identity' | 'unsupported' | 'locked' | 'collision' | 'infeasible',
  reason: string,
) {
  return { ok: false, code, reason } as const;
}

function ratesAgree(left: Rational | undefined, right: Rational | undefined): boolean {
  return left === undefined || right === undefined
    ? left === right
    : left.num === right.num && left.den === right.den;
}

function sameRemap(left: VideoClip['timeRemap'], right: VideoClip['timeRemap']): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.direction === right.direction &&
    left.keyframes.length === right.keyframes.length &&
    left.keyframes.every((key, index) => {
      const other = right.keyframes[index]!;
      return (
        key.timeUs === other.timeUs &&
        key.sourceTimeUs === other.sourceTimeUs &&
        key.interpolation === other.interpolation
      );
    })
  );
}

/**
 * Planning only. The authority is injected by a trusted caller, outside the
 * request. No production caller can currently issue this evidence, and this
 * helper is deliberately absent from the command registry and public exports.
 */
export function createLinkedRetimePlanner(authority?: LinkedRetimeAuthority) {
  return (request: LinkedRetimeRequest) => {
    const {
      timeline,
      visual,
      projectId,
      revision,
      compositionId,
      groupId,
      fixedEdge,
      targetDurationUs,
    } = request;
    const proof = authority?.resolve({ projectId, revision, compositionId, groupId });
    if (
      !proof ||
      proof.revision !== revision ||
      proof.timeline !== timeline ||
      proof.visual !== visual ||
      timeline.id !== projectId ||
      proof.group.compositionId !== compositionId ||
      proof.group.id !== groupId
    )
      return refuse('authority', 'Linked retiming requires current host-owned member provenance.');

    const composition = timeline.compositions[compositionId];
    if (!composition || timeline.rootCompositionId !== compositionId)
      return refuse('unsupported', 'Nested linked retiming needs occurrence authority.');
    const { group, members } = proof;
    const groups = timeline.linkGroups ?? [];
    const ids = new Set(group.clipIds);
    const tokens = group.memberIdentities ?? [];
    if (
      groups.filter((item) => item.id === groupId && item.compositionId === compositionId)
        .length !== 1 ||
      !groups.includes(group) ||
      group.identityVersion !== 1 ||
      ids.size < 2 ||
      ids.size !== group.clipIds.length ||
      tokens.length !== ids.size ||
      new Set(tokens.map((entry) => entry.clipId)).size !== ids.size ||
      new Set(tokens.map((entry) => entry.identity)).size !== ids.size ||
      tokens.some((entry) => !entry.identity || !ids.has(entry.clipId)) ||
      members.length !== ids.size ||
      new Set(members.map(({ clip }) => clip.id)).size !== ids.size ||
      new Set(composition.tracks.map((track) => track.id)).size !== composition.tracks.length ||
      groups.some(
        (item) =>
          item !== group &&
          item.compositionId === compositionId &&
          item.clipIds.some((id) => ids.has(id)),
      )
    )
      return refuse('identity', 'Linked group membership is missing, duplicated, or ambiguous.');
    if (
      (fixedEdge !== 'start' && fixedEdge !== 'end') ||
      !Number.isSafeInteger(targetDurationUs) ||
      targetDurationUs < 1
    )
      return refuse('infeasible', 'Linked retiming needs a valid fixed edge and integer duration.');

    const [anchor] = members;
    const anchorClip = anchor!.clip;
    const allClips = composition.tracks.flatMap((track) => track.clips);
    const plans = [];
    for (const {
      track,
      clip,
      sourceClock,
      original,
      sourceFrameRate,
      audioSampleRate,
      limits,
    } of members) {
      const identity = tokens.find((entry) => entry.clipId === clip.id);
      if (
        !ids.has(clip.id) ||
        !identity ||
        clip.linkIdentity !== identity.identity ||
        !composition.tracks.includes(track) ||
        !track.clips.includes(clip) ||
        allClips.filter((item) => item.id === clip.id).length !== 1 ||
        allClips.filter((item) => item.linkIdentity === identity.identity).length !== 1
      )
        return refuse('identity', 'A linked member was deleted, recreated, or moved.');
      if (
        track.locked === true ||
        visual.timelineTrackDeck?.rows.some(
          (row) =>
            row.compositionId === compositionId && row.trackId === track.id && row.locked === true,
        )
      )
        return refuse('locked', 'A linked member is on a locked track.');

      const authored = clip.speedCurve;
      if (
        !authored ||
        authored.pitchMode !== 'follow-rate' ||
        typeof sourceClock !== 'object' ||
        sourceClock === null ||
        sourceClock !== anchor!.sourceClock ||
        clip.startUs !== anchorClip.startUs ||
        clip.durationUs !== anchorClip.durationUs ||
        !sameRemap(clip.timeRemap, anchorClip.timeRemap) ||
        !ratesAgree(sourceFrameRate, authored.sourceFrameRate) ||
        audioSampleRate !== authored.audioSampleRate
      )
        return refuse(
          'unsupported',
          'Only coextensive members on the same verified source clock can be retimed.',
        );

      if (
        !original ||
        original.sha256 !== authored.sha256 ||
        original.bytes !== authored.bytes ||
        original.durationUs !== authored.placement.source.mediaDurationUs
      )
        return refuse('identity', 'A linked member no longer matches the verified original.');

      const endUs = clip.startUs + clip.durationUs;
      let left = 0;
      let right = composition.durationUs;
      for (const neighbor of track.clips) {
        if (neighbor === clip) continue;
        const neighborEnd = neighbor.startUs + neighbor.durationUs;
        if (neighborEnd <= clip.startUs) left = Math.max(left, neighborEnd);
        else if (neighbor.startUs >= endUs) right = Math.min(right, neighbor.startUs);
        else return refuse('collision', 'A linked member overlaps a neighbor.');
      }
      const maxUs = fixedEdge === 'start' ? right - clip.startUs : endUs - left;
      if (targetDurationUs > maxUs)
        return refuse(
          'collision',
          'The requested linked duration would cross a neighboring clip or the composition edge.',
        );
      plans.push({
        trackId: track.id,
        before: clip,
        authored,
        placement: authored.placement,
        ...(limits === undefined ? {} : { limits }),
        available: { minUs: 1, maxUs },
      });
    }

    if (
      validateSpikeProject(timeline).length > 0 ||
      validateAuthoredSpeedSources(timeline, visual).length > 0
    )
      return refuse('identity', 'A linked timing snapshot or saved source identity is invalid.');

    const fixedUs =
      fixedEdge === 'start' ? anchorClip.startUs : anchorClip.startUs + anchorClip.durationUs;
    let grid: ReturnType<typeof resolveSpeedCurveGrid>;
    try {
      grid = resolveSpeedCurveGrid({
        members: plans,
        frameRate: composition.frameRate,
        fixedEdge,
        fixedUs,
        available: { minUs: 1, maxUs: composition.durationUs },
        targetDurationUs,
      });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return refuse('infeasible', error.message);
    }
    if (targetDurationUs < grid.minUs || targetDurationUs > grid.maxUs)
      return refuse(
        'infeasible',
        'The requested duration is outside the common legal speed range.',
      );

    const result = [];
    let sharedMap: VideoClip['timeRemap'];
    for (const { trackId, before, authored, placement, limits } of plans) {
      const compiled = resolveSpeedCurveEdit(
        { ...placement, durationUs: grid.durationUs },
        {
          ...(limits === undefined ? {} : { limits }),
          ...(authored.sourceFrameRate === undefined
            ? {}
            : { sourceFrameRate: authored.sourceFrameRate }),
          ...(authored.audioSampleRate === undefined
            ? {}
            : { audioSampleRate: authored.audioSampleRate }),
        },
      );
      if (!compiled.ok) return refuse('infeasible', compiled.reason);
      if (sharedMap !== undefined && !sameRemap(sharedMap, compiled.remap))
        return refuse('infeasible', 'The linked members cannot share one compiled source clock.');
      sharedMap ??= compiled.remap;
      const after: VideoClip = {
        ...before,
        startUs: grid.startUs,
        durationUs: grid.durationUs,
        sourceInUs: sharedMap.keyframes[0]!.sourceTimeUs,
        timeRemap: sharedMap,
        speedCurve: {
          ...authored,
          placement: compiled.placement,
          effectiveSpeedScale: compiled.effectiveSpeedScale,
        },
      };
      result.push({ trackId, before, after });
    }
    return {
      ok: true,
      baseRevision: revision,
      compositionId,
      groupId,
      deltaUs: grid.durationUs - anchorClip.durationUs,
      members: result,
    } as const;
  };
}
