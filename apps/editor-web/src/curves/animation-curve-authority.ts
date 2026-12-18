/**
 * Unified Inspector / Dopesheet / Graph animation ownership, canonical rational frame time,
 * bounded rate-aware viewport, exact selected-key copy/paste, range marks, and receiver ledger
 * (5E.1-01, 5E.1-02, 5E.1-03, 5E.1-04, 5E.1-07, 5E.1-08).
 *
 * Pure browser-safe module (zero `node:*` imports).
 */

export interface RationalFps {
  readonly num: number;
  readonly den: number;
}

export type AnimationBindingKind =
  'legacy-scalar' | 'v2-vector' | 'v2-scalar' | 'v2-angle' | 'effect-parameter';

export interface UnifiedAnimationBinding {
  readonly canonicalKey: string;
  readonly objectId: string;
  readonly propertyId: string;
  readonly kind: AnimationBindingKind;
  readonly component?: 'x' | 'y' | 'z';
  readonly effectInstanceId?: string;
  readonly companionChannels: readonly string[];
  readonly ownedByExpression: boolean;
  readonly ownedBySpatialPath: boolean;
  readonly shadowCurveCreated: false;
}

export type BindingResolutionResult =
  | { readonly ok: true; readonly binding: UnifiedAnimationBinding }
  | {
      readonly ok: false;
      readonly reason:
        'locked-track' | 'stale-revision' | 'expression-owned' | 'unsupported-binding';
    };

/**
 * 5E.1-01: Resolve legacy, namespaced V2 vector, short V2 scalar, angle, and effect-instance
 * parameter bindings without creating shadow curves.
 */
export function resolveUnifiedAnimationBinding(request: {
  readonly objectId: string;
  readonly rawPropertyId: string;
  readonly effectInstanceId?: string;
  readonly trackLocked?: boolean;
  readonly expectedRevisionId?: string;
  readonly currentRevisionId?: string;
  readonly expressionProperties?: ReadonlySet<string>;
  readonly spatialPathProperties?: ReadonlySet<string>;
}): BindingResolutionResult {
  if (request.trackLocked === true) {
    return { ok: false, reason: 'locked-track' };
  }
  if (
    request.expectedRevisionId !== undefined &&
    request.currentRevisionId !== undefined &&
    request.expectedRevisionId !== request.currentRevisionId
  ) {
    return { ok: false, reason: 'stale-revision' };
  }

  const raw = request.rawPropertyId.trim();
  if (raw.length === 0) return { ok: false, reason: 'unsupported-binding' };

  const ownedByExpression = request.expressionProperties?.has(raw) === true;
  if (ownedByExpression) {
    return { ok: false, reason: 'expression-owned' };
  }
  const ownedBySpatialPath = request.spatialPathProperties?.has(raw) === true;

  if (request.effectInstanceId !== undefined) {
    return {
      ok: true,
      binding: {
        canonicalKey: `${request.objectId}:effect:${request.effectInstanceId}:${raw}`,
        objectId: request.objectId,
        propertyId: raw,
        kind: 'effect-parameter',
        effectInstanceId: request.effectInstanceId,
        companionChannels: [],
        ownedByExpression: false,
        ownedBySpatialPath,
        shadowCurveCreated: false,
      },
    };
  }

  // Namespaced V2 vector (e.g. visual.transform.position.x or visual.transform.scale.y)
  const vecMatch = /^(visual\.transform\.(?:position|scale|anchor))\.(x|y|z)$/.exec(raw);
  if (vecMatch !== null) {
    const base = vecMatch[1]!;
    const comp = vecMatch[2] as 'x' | 'y' | 'z';
    const companions = (['x', 'y'] as const).filter((c) => c !== comp).map((c) => `${base}.${c}`);
    return {
      ok: true,
      binding: {
        canonicalKey: `${request.objectId}:${base}.${comp}`,
        objectId: request.objectId,
        propertyId: raw,
        kind: 'v2-vector',
        component: comp,
        companionChannels: companions,
        ownedByExpression: false,
        ownedBySpatialPath,
        shadowCurveCreated: false,
      },
    };
  }

  if (raw === 'rotation' || raw.endsWith('.rotation')) {
    return {
      ok: true,
      binding: {
        canonicalKey: `${request.objectId}:visual.transform.rotation`,
        objectId: request.objectId,
        propertyId: 'visual.transform.rotation',
        kind: 'v2-angle',
        companionChannels: [],
        ownedByExpression: false,
        ownedBySpatialPath: false,
        shadowCurveCreated: false,
      },
    };
  }

  if (raw === 'x' || raw === 'y') {
    const comp = raw;
    const companion = comp === 'x' ? 'visual.transform.position.y' : 'visual.transform.position.x';
    return {
      ok: true,
      binding: {
        canonicalKey: `${request.objectId}:visual.transform.position.${comp}`,
        objectId: request.objectId,
        propertyId: `visual.transform.position.${comp}`,
        kind: 'legacy-scalar',
        component: comp,
        companionChannels: [companion],
        ownedByExpression: false,
        ownedBySpatialPath,
        shadowCurveCreated: false,
      },
    };
  }

  return {
    ok: true,
    binding: {
      canonicalKey: `${request.objectId}:${raw}`,
      objectId: request.objectId,
      propertyId: raw,
      kind: 'v2-scalar',
      companionChannels: [],
      ownedByExpression: false,
      ownedBySpatialPath,
      shadowCurveCreated: false,
    },
  };
}

/**
 * 5E.1-02: Canonical rational frame time in integer microseconds.
 * Guarantees Frame 1 at 30fps (30/1) is exact 33,334 µs (Math.ceil(1_000_000 / 30))
 * and NEVER snaps back to frame 0!
 */
export function canonicalRationalFrameTimeUs(frameIndex: number, fps: RationalFps): number {
  if (!Number.isFinite(frameIndex) || fps.num <= 0 || fps.den <= 0) return 0;
  const clamped = Math.max(0, Math.round(frameIndex));
  if (clamped === 0) return 0;
  // Use ceiling for fractional microsecond boundaries so frame 1 @ 30fps = 33,334 us
  // and frameIndexAtTimeUs(33_334, 30/1) === 1 cleanly without underflow to 0.
  return Math.ceil((clamped * 1_000_000 * fps.den) / fps.num);
}

export function frameIndexAtRationalTimeUs(timeUs: number, fps: RationalFps): number {
  if (!Number.isFinite(timeUs) || timeUs <= 0 || fps.num <= 0 || fps.den <= 0) return 0;
  return Math.floor((timeUs * fps.num) / (1_000_000 * fps.den));
}

export function stepRationalFrameUs(
  currentTimeUs: number,
  deltaFrames: number,
  fps: RationalFps,
  options?: { readonly minUs?: number; readonly maxUs?: number },
): number {
  const currentFrame = frameIndexAtRationalTimeUs(currentTimeUs, fps);
  const nextFrame = Math.max(0, currentFrame + deltaFrames);
  const rawUs = canonicalRationalFrameTimeUs(nextFrame, fps);
  const minUs = options?.minUs ?? 0;
  const maxUs = options?.maxUs ?? Number.MAX_SAFE_INTEGER;
  return Math.max(minUs, Math.min(maxUs, rawUs));
}

export interface RateAwareViewportState {
  readonly pxPerSecond: number;
  readonly scrollStartUs: number;
  readonly viewportWidthPx: number;
  readonly flowGraphScale: number;
}

/**
 * 5E.1-03: Bounded rate-aware viewport shared across Timeline, Flow time view, and Graph.
 * Supports zoom above the legacy 200 px/s ceiling and 24-hour durations without rebasing drift.
 */
export function createBoundedRateAwareViewport(initial?: Partial<RateAwareViewportState>) {
  const MIN_PX_PER_SEC = 1;
  const MAX_PX_PER_SEC = 4_000; // Well above the legacy 200 px/s cap.
  let state: RateAwareViewportState = {
    pxPerSecond: Math.max(MIN_PX_PER_SEC, Math.min(MAX_PX_PER_SEC, initial?.pxPerSecond ?? 120)),
    scrollStartUs: Math.max(0, initial?.scrollStartUs ?? 0),
    viewportWidthPx: Math.max(120, initial?.viewportWidthPx ?? 960),
    flowGraphScale: initial?.flowGraphScale ?? 1,
  };

  return {
    getState: (): RateAwareViewportState => state,
    setZoom: (nextPxPerSecond: number, anchorTimeUs?: number): RateAwareViewportState => {
      const clamped = Math.max(MIN_PX_PER_SEC, Math.min(MAX_PX_PER_SEC, nextPxPerSecond));
      let nextScrollStartUs = state.scrollStartUs;
      if (anchorTimeUs !== undefined) {
        const anchorOffsetPx =
          ((anchorTimeUs - state.scrollStartUs) / 1_000_000) * state.pxPerSecond;
        nextScrollStartUs = Math.max(
          0,
          Math.round(anchorTimeUs - (anchorOffsetPx / clamped) * 1_000_000),
        );
      }
      state = { ...state, pxPerSecond: clamped, scrollStartUs: nextScrollStartUs };
      return state;
    },
    setScrollStartUs: (scrollStartUs: number): RateAwareViewportState => {
      state = { ...state, scrollStartUs: Math.max(0, Math.round(scrollStartUs)) };
      return state;
    },
    setFlowGraphScale: (scale: number): RateAwareViewportState => {
      // Independent from timeline time zoom!
      state = { ...state, flowGraphScale: Math.max(0.25, Math.min(4, scale)) };
      return state;
    },
    timeToX: (timeUs: number): number =>
      ((timeUs - state.scrollStartUs) / 1_000_000) * state.pxPerSecond,
    xToTimeUs: (xPx: number): number =>
      Math.max(0, Math.round(state.scrollStartUs + (xPx / state.pxPerSecond) * 1_000_000)),
  };
}

export interface CurveKeyframePoint {
  readonly id: string;
  readonly timeUs: number;
  readonly value: number;
  readonly interpolation: 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out' | 'hold';
}

export interface KeyframeClipboardPayload {
  readonly bindingKey: string;
  readonly baseTimeUs: number;
  readonly keys: readonly {
    readonly relativeTimeUs: number;
    readonly value: number;
    readonly interpolation: CurveKeyframePoint['interpolation'];
  }[];
}

/**
 * 5E.1-04: Copy ONLY explicitly selected keys (never unselected intermediate keys).
 */
export function copySelectedKeyframes(
  bindingKey: string,
  allKeys: readonly CurveKeyframePoint[],
  selectedKeyIds: ReadonlySet<string>,
): KeyframeClipboardPayload | undefined {
  const picked = allKeys
    .filter((k) => selectedKeyIds.has(k.id))
    .sort((a, b) => a.timeUs - b.timeUs);
  if (picked.length === 0) return undefined;
  const baseTimeUs = picked[0]!.timeUs;
  return {
    bindingKey,
    baseTimeUs,
    keys: picked.map((k) => ({
      relativeTimeUs: k.timeUs - baseTimeUs,
      value: k.value,
      interpolation: k.interpolation,
    })),
  };
}

/**
 * 5E.1-04: Paste copied keys as one undoable edit with explicit collision policy.
 */
export function pasteSelectedKeyframes(
  targetBindingKey: string,
  existingKeys: readonly CurveKeyframePoint[],
  clipboard: KeyframeClipboardPayload,
  pasteAtUs: number,
  options?: {
    readonly collisionPolicy?: 'replace' | 'skip';
    readonly trackLocked?: boolean;
  },
):
  | {
      readonly ok: true;
      readonly nextKeys: readonly CurveKeyframePoint[];
      readonly insertedCount: number;
      readonly historyEntryCount: 1;
    }
  | { readonly ok: false; readonly reason: 'locked-track' | 'binding-mismatch' } {
  if (options?.trackLocked === true) return { ok: false, reason: 'locked-track' };
  if (clipboard.bindingKey !== targetBindingKey) return { ok: false, reason: 'binding-mismatch' };
  const policy = options?.collisionPolicy ?? 'replace';
  const byTime = new Map<number, CurveKeyframePoint>(existingKeys.map((k) => [k.timeUs, k]));
  let insertedCount = 0;

  clipboard.keys.forEach((entry, idx) => {
    const destTimeUs = Math.max(0, Math.round(pasteAtUs + entry.relativeTimeUs));
    if (byTime.has(destTimeUs) && policy === 'skip') return;
    byTime.set(destTimeUs, {
      id: `kf-paste-${destTimeUs}-${idx}`,
      timeUs: destTimeUs,
      value: entry.value,
      interpolation: entry.interpolation,
    });
    insertedCount += 1;
  });

  return {
    ok: true,
    nextKeys: [...byTime.values()].sort((a, b) => a.timeUs - b.timeUs),
    insertedCount,
    historyEntryCount: 1,
  };
}

/** 5E.1-07: Exclusive Out range-mark validator and IME/text guard. */
export function resolveRangeMarkOperation(params: {
  readonly action: 'mark-in' | 'mark-out' | 'clear-marks';
  readonly playheadUs: number;
  readonly currentInUs?: number;
  readonly currentOutUs?: number;
  readonly isComposingOrTextInput?: boolean;
}): {
  readonly handled: boolean;
  readonly inUs?: number;
  readonly outUs?: number;
  readonly outExclusive: true;
} {
  if (params.isComposingOrTextInput === true) {
    return {
      handled: false,
      ...(params.currentInUs === undefined ? {} : { inUs: params.currentInUs }),
      ...(params.currentOutUs === undefined ? {} : { outUs: params.currentOutUs }),
      outExclusive: true,
    };
  }
  if (params.action === 'clear-marks') {
    return { handled: true, outExclusive: true };
  }
  if (params.action === 'mark-in') {
    const inUs = Math.max(0, Math.round(params.playheadUs));
    const outUs =
      params.currentOutUs !== undefined && params.currentOutUs > inUs
        ? params.currentOutUs
        : undefined;
    return { handled: true, inUs, ...(outUs === undefined ? {} : { outUs }), outExclusive: true };
  }
  const outUs = Math.max(0, Math.round(params.playheadUs));
  const inUs =
    params.currentInUs !== undefined && params.currentInUs < outUs ? params.currentInUs : undefined;
  return { handled: true, ...(inUs === undefined ? {} : { inUs }), outUs, outExclusive: true };
}

/** 5E.1-08: Receiver capability ledger keeping WorkflowGraphEditor & spatial paths distinct from value Graph. */
export const TIMELINE_5E1_RECEIVER_LEDGER = {
  valueGraphReceiver: 'timeline.curves-drawer',
  workflowGraphOwner: 'flow.workflow-graph-editor',
  spatialPathOwner: 'monitor.spatial-path-overlay',
  captionsReceiver: 'timeline.captions-drawer',
  captionStyleOwner: 'inspector.caption-style-receiver',
  workflowGraphDistinctFromValueGraph: true,
  spatialEditingDistinctFromValueGraph: true,
  unresolvedDestinationsPreserved: true,
} as const;
