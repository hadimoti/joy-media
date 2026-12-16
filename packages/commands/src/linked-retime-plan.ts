import {
  frameIndexAtUs,
  frameStartUs,
  projectUniversalRetime,
  resolveSpeedCurveEdit,
  resolveSpeedCurveGrid,
  speedCurveDurationBounds,
  speedCurveOutputLimitUs,
  validateAuthoredSpeedSources,
  validateSpikeProject,
  type JoyProjectV1,
  type Rational,
  type SpeedCurveLimits,
  type SpeedCurveV1,
  type SpikeProject,
  type TimelineLinkGroup,
  type Track,
  type VideoClip,
} from '@joy-media/project-schema';

export interface TrustedLinkedRetimeMember {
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

export interface TrustedLinkedRetimeGroup {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
  readonly revision: string;
  readonly group: TimelineLinkGroup;
  readonly members: readonly TrustedLinkedRetimeMember[];
}

export interface LinkedRetimeScope {
  readonly projectId: string;
  readonly revision: string;
  readonly compositionId: string;
  readonly groupId: string;
}

/** Host dependency. Membership must come from independently issued, durable ownership. */
export interface LinkedRetimeAuthority {
  resolve(scope: LinkedRetimeScope): TrustedLinkedRetimeGroup | undefined;
}

export interface LinkedRetimeRequest extends LinkedRetimeScope {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
  readonly fixedEdge: 'start' | 'end';
  readonly targetDurationUs: number;
}

export type LinkedRetimeRefusalCode =
  | 'authority'
  | 'identity'
  | 'unsupported'
  | 'locked'
  | 'collision'
  | 'infeasible';

export interface LinkedRetimeRefusal {
  readonly ok: false;
  readonly code: LinkedRetimeRefusalCode;
  readonly reason: string;
}

export interface LinkedRetimePlannedMember {
  readonly trackId: string;
  readonly before: VideoClip;
  readonly after: VideoClip;
}

export interface LinkedRetimePlanSuccess {
  readonly ok: true;
  readonly baseRevision: string;
  readonly compositionId: string;
  readonly groupId: string;
  readonly deltaUs: number;
  readonly members: readonly LinkedRetimePlannedMember[];
}

export type LinkedRetimePlanResult = LinkedRetimePlanSuccess | LinkedRetimeRefusal;

export interface LinkedRetimeUndoReceipt {
  readonly baseRevision: string;
  readonly nextRevision: string;
  readonly compositionId: string;
  readonly groupId: string;
  readonly deltaUs: number;
}

export interface LinkedRetimeCommitSuccess {
  readonly ok: true;
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
  readonly plan: LinkedRetimePlanSuccess;
  readonly receipt: LinkedRetimeUndoReceipt;
}

export type LinkedRetimeCommitResult = LinkedRetimeCommitSuccess | LinkedRetimeRefusal;

export interface LinkedRetimeReplaySuccess {
  readonly ok: true;
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
  readonly revision: string;
}

export type LinkedRetimeReplayResult = LinkedRetimeReplaySuccess | LinkedRetimeRefusal;

function refuse(code: LinkedRetimeRefusalCode, reason: string): LinkedRetimeRefusal {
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

function sameCurveShape(left: SpeedCurveV1, right: SpeedCurveV1): boolean {
  return (
    left.version === right.version &&
    left.preservePitch === right.preservePitch &&
    left.points.length === right.points.length &&
    left.points.every((point, index) => {
      const other = right.points[index]!;
      return point.at === other.at && point.speed === other.speed && point.easing === other.easing;
    })
  );
}

function nearestFrameUs(timeUs: number, frameRate: Rational): number {
  const clamped = Math.max(0, Math.round(timeUs));
  const index = frameIndexAtUs(clamped, frameRate);
  const low = frameStartUs(index, frameRate);
  const high = frameStartUs(index + 1, frameRate);
  return Math.abs(high - clamped) < Math.abs(clamped - low) ? high : low;
}

function isTrackLocked(
  visual: JoyProjectV1,
  compositionId: string,
  track: Track,
): boolean {
  return (
    track.locked === true ||
    visual.timelineTrackDeck?.rows.some(
      (row) => row.compositionId === compositionId && row.trackId === track.id && row.locked === true,
    ) === true
  );
}

/**
 * Planning only. The authority is injected by a trusted caller, outside the
 * request. Serialized metadata or forged snapshots never establish authority.
 */
export function createLinkedRetimePlanner(authority?: LinkedRetimeAuthority) {
  return (request: LinkedRetimeRequest): LinkedRetimePlanResult => {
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
    const anchorAuthored = anchorClip.speedCurve;
    if (
      !anchorAuthored ||
      anchorAuthored.pitchMode !== 'follow-rate' ||
      typeof anchor!.sourceClock !== 'object' ||
      anchor!.sourceClock === null
    )
      return refuse(
        'unsupported',
        'Linked retiming requires authored follow-rate members on one verified source clock.',
      );

    const allClips = composition.tracks.flatMap((track) => track.clips);
    const allProjectClips = Object.values(timeline.compositions).flatMap((comp) =>
      comp.tracks.flatMap((track) => track.clips),
    );
    const allCoextensive = members.every(
      ({ clip }) =>
        clip.startUs === anchorClip.startUs &&
        clip.durationUs === anchorClip.durationUs &&
        sameRemap(clip.timeRemap, anchorClip.timeRemap),
    );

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
        allClips.filter((item) => item.linkIdentity === identity.identity).length !== 1 ||
        allProjectClips.filter((item) => item.linkIdentity === identity.identity).length !== 1
      )
        return refuse('identity', 'A linked member was deleted, recreated, or moved.');
      if (isTrackLocked(visual, compositionId, track))
        return refuse('locked', 'A linked member is on a locked track.');

      const authored = clip.speedCurve;
      if (
        !authored ||
        authored.pitchMode !== 'follow-rate' ||
        typeof sourceClock !== 'object' ||
        sourceClock === null ||
        sourceClock !== anchor!.sourceClock ||
        authored.placement.source.direction !== anchorAuthored.placement.source.direction ||
        !sameCurveShape(authored.placement.curve, anchorAuthored.placement.curve) ||
        !ratesAgree(sourceFrameRate, authored.sourceFrameRate) ||
        audioSampleRate !== authored.audioSampleRate
      )
        return refuse(
          'unsupported',
          'Only members sharing one verified source clock and speed map can be retimed together.',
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
      if (allCoextensive && targetDurationUs > maxUs)
        return refuse(
          'collision',
          'The requested linked duration would cross a neighboring clip or the composition edge.',
        );
      plans.push({
        trackId: track.id,
        before: clip,
        authored,
        placement: authored.placement,
        leftBoundUs: left,
        rightBoundUs: right,
        ...(limits === undefined ? {} : { limits }),
        available: { minUs: 1, maxUs: Math.max(1, maxUs) },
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
        members: allCoextensive ? plans : [plans[0]!],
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

    const anchorStartUs = anchorClip.startUs;
    const anchorEndUs = anchorClip.startUs + anchorClip.durationUs;
    const anchorDurationUs = anchorClip.durationUs;
    const oneFrameUs = frameStartUs(1, composition.frameRate);

    const result: LinkedRetimePlannedMember[] = [];
    let sharedMap: VideoClip['timeRemap'];
    for (const member of plans) {
      const { trackId, before, authored, placement, limits, leftBoundUs, rightBoundUs } = member;
      let nextStartUs = grid.startUs;
      let nextDurationUs = grid.durationUs;
      if (!allCoextensive && before !== anchorClip) {
        const relStart = before.startUs - fixedUs;
        const relEnd = before.startUs + before.durationUs - fixedUs;
        const scale = grid.durationUs / anchorDurationUs;
        const mappedStart =
          before.startUs === anchorStartUs
            ? grid.startUs
            : relStart === 0
              ? fixedUs
              : nearestFrameUs(fixedUs + Math.round(relStart * scale), composition.frameRate);
        const mappedEnd =
          before.startUs + before.durationUs === anchorEndUs
            ? grid.endUs
            : relEnd === 0
              ? fixedUs
              : nearestFrameUs(fixedUs + Math.round(relEnd * scale), composition.frameRate);
        if (mappedStart < leftBoundUs || mappedEnd > rightBoundUs || mappedStart < 0)
          return refuse(
            'collision',
            'The retimed relative-offset member would cross a neighboring clip or composition edge.',
          );
        const mappedDuration = mappedEnd - mappedStart;
        if (mappedDuration < oneFrameUs)
          return refuse('infeasible', 'The retimed relative-offset member has less than one frame.');
        const bounds = speedCurveDurationBounds(placement, limits);
        const outputLimit = speedCurveOutputLimitUs(placement, authored.audioSampleRate);
        if (
          mappedDuration < Math.ceil(bounds.minUs) ||
          mappedDuration > Math.floor(bounds.maxUs) ||
          mappedDuration > outputLimit
        )
          return refuse(
            'infeasible',
            'The retimed relative-offset member falls outside its legal speed range.',
          );
        nextStartUs = mappedStart;
        nextDurationUs = mappedDuration;
      } else if (
        grid.startUs < leftBoundUs ||
        grid.startUs + grid.durationUs > rightBoundUs
      ) {
        return refuse(
          'collision',
          'The requested linked duration would cross a neighboring clip or the composition edge.',
        );
      }

      const compiled = resolveSpeedCurveEdit(
        { ...placement, durationUs: nextDurationUs },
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
      let remap = compiled.remap;
      if (allCoextensive) {
        if (sharedMap !== undefined && !sameRemap(sharedMap, compiled.remap))
          return refuse('infeasible', 'The linked members cannot share one compiled source clock.');
        sharedMap ??= compiled.remap;
        remap = sharedMap;
      }
      const after: VideoClip = {
        ...before,
        startUs: nextStartUs,
        durationUs: nextDurationUs,
        sourceInUs: remap.keyframes[0]!.sourceTimeUs,
        timeRemap: remap,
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

interface StoredLinkedRetimeInverse {
  readonly authority: LinkedRetimeAuthority;
  readonly beforeTimeline: SpikeProject;
  readonly beforeVisual: JoyProjectV1;
  readonly afterTimeline: SpikeProject;
  readonly afterVisual: JoyProjectV1;
  readonly baseRevision: string;
  readonly nextRevision: string;
  readonly compositionId: string;
  readonly groupId: string;
  readonly members: readonly LinkedRetimePlannedMember[];
}

/** Private, unforgeable provenance table for atomic linked-retime Undo/Redo receipts. */
const trustedReceipts = new WeakMap<LinkedRetimeUndoReceipt, StoredLinkedRetimeInverse>();

function applyPlannedMembersToTimeline(
  timeline: SpikeProject,
  compositionId: string,
  members: readonly LinkedRetimePlannedMember[],
): SpikeProject {
  const composition = timeline.compositions[compositionId]!;
  const byTrack = new Map<string, Map<string, VideoClip>>();
  for (const { trackId, before, after } of members) {
    let map = byTrack.get(trackId);
    if (!map) {
      map = new Map();
      byTrack.set(trackId, map);
    }
    map.set(before.id, after);
  }
  return {
    ...timeline,
    compositions: {
      ...timeline.compositions,
      [compositionId]: {
        ...composition,
        tracks: composition.tracks.map((track) => {
          const updates = byTrack.get(track.id);
          if (!updates) return track;
          return {
            ...track,
            clips: track.clips.map((clip) => updates.get(clip.id) ?? clip),
          };
        }),
      },
    },
  };
}

/**
 * Atomic all-or-none linked-retime executor with private host-bound Undo/Redo provenance.
 * Leaves all untrusted generic command paths closed; serialized/cloned receipts are refused.
 */
export function createLinkedRetimeExecutor(authority?: LinkedRetimeAuthority) {
  const plan = createLinkedRetimePlanner(authority);

  function execute(
    request: LinkedRetimeRequest & { readonly nextRevision: string },
  ): LinkedRetimeCommitResult {
    if (!authority || !request.nextRevision || request.nextRevision === request.revision) {
      return refuse('authority', 'Linked retiming requires a distinct next host revision.');
    }
    const planned = plan(request);
    if (!planned.ok) return planned;

    const nextTimeline = applyPlannedMembersToTimeline(
      request.timeline,
      planned.compositionId,
      planned.members,
    );

    let nextVisual = request.visual;
    for (const { trackId, before, after } of planned.members) {
      const projected = projectUniversalRetime(nextVisual, {
        compositionId: planned.compositionId,
        trackId,
        clipId: before.id,
        before,
        after,
      });
      if (!projected) {
        return refuse(
          'identity',
          `Linked member "${before.id}" disagreed with the paired universal timeline placement.`,
        );
      }
      nextVisual = projected;
    }

    if (
      validateSpikeProject(nextTimeline).length > 0 ||
      validateAuthoredSpeedSources(nextTimeline, nextVisual).length > 0
    ) {
      return refuse('infeasible', 'The combined linked retime result failed project validation.');
    }

    const receipt: LinkedRetimeUndoReceipt = Object.freeze({
      baseRevision: planned.baseRevision,
      nextRevision: request.nextRevision,
      compositionId: planned.compositionId,
      groupId: planned.groupId,
      deltaUs: planned.deltaUs,
    });
    trustedReceipts.set(receipt, {
      authority,
      beforeTimeline: request.timeline,
      beforeVisual: request.visual,
      afterTimeline: nextTimeline,
      afterVisual: nextVisual,
      baseRevision: planned.baseRevision,
      nextRevision: request.nextRevision,
      compositionId: planned.compositionId,
      groupId: planned.groupId,
      members: planned.members,
    });

    return {
      ok: true,
      timeline: nextTimeline,
      visual: nextVisual,
      plan: planned,
      receipt,
    };
  }

  function replay(
    direction: 'undo' | 'redo',
    receipt: LinkedRetimeUndoReceipt,
    current: {
      readonly timeline: SpikeProject;
      readonly visual: JoyProjectV1;
      readonly revision: string;
    },
  ): LinkedRetimeReplayResult {
    const stored = trustedReceipts.get(receipt);
    if (!stored || !authority || stored.authority !== authority) {
      return refuse('authority', 'Linked retime undo/redo requires an unforgeable host receipt.');
    }
    const expectedRevision = direction === 'undo' ? stored.nextRevision : stored.baseRevision;
    const expectedTimeline = direction === 'undo' ? stored.afterTimeline : stored.beforeTimeline;
    const expectedVisual = direction === 'undo' ? stored.afterVisual : stored.beforeVisual;
    if (
      current.revision !== expectedRevision ||
      current.timeline !== expectedTimeline ||
      current.visual !== expectedVisual
    ) {
      return refuse('authority', 'Linked retime undo/redo refused because the project changed.');
    }
    const composition = current.timeline.compositions[stored.compositionId];
    if (!composition) return refuse('identity', 'Linked composition is missing.');
    for (const { trackId } of stored.members) {
      const track = composition.tracks.find((row) => row.id === trackId);
      if (!track) return refuse('identity', 'A linked member track is missing.');
      if (isTrackLocked(current.visual, stored.compositionId, track)) {
        return refuse('locked', 'A linked member track is locked.');
      }
    }
    return direction === 'undo'
      ? {
          ok: true,
          timeline: stored.beforeTimeline,
          visual: stored.beforeVisual,
          revision: stored.baseRevision,
        }
      : {
          ok: true,
          timeline: stored.afterTimeline,
          visual: stored.afterVisual,
          revision: stored.nextRevision,
        };
  }

  return {
    plan,
    execute,
    undo: (
      receipt: LinkedRetimeUndoReceipt,
      current: {
        readonly timeline: SpikeProject;
        readonly visual: JoyProjectV1;
        readonly revision: string;
      },
    ) => replay('undo', receipt, current),
    redo: (
      receipt: LinkedRetimeUndoReceipt,
      current: {
        readonly timeline: SpikeProject;
        readonly visual: JoyProjectV1;
        readonly revision: string;
      },
    ) => replay('redo', receipt, current),
  };
}
