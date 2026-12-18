import {
  prepareSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type Rational,
  type SpeedCurvePlacement,
} from '@joy-media/project-schema';
import {
  QUALIFIED_RETIME_AUDIO_POLICY,
  isQualifiedRetimeRate,
  type QualifiedRetimeAudioMode,
} from '@joy-media/audio-core';

export type RetimeAuthoringRoute = 'ui' | 'cli' | 'mcp' | 'joycode';

export interface RetimeRouteEvaluation {
  readonly route: RetimeAuthoringRoute;
  readonly ok: boolean;
  readonly resolvedDurationUs?: number | undefined;
  readonly pitchMode?: QualifiedRetimeAudioMode | undefined;
  readonly legalRangeUs?: { readonly minUs: number; readonly maxUs: number } | undefined;
  readonly compiledKeyframeCount?: number | undefined;
  readonly refusalCode?: string | undefined;
}

/**
 * Evaluates a speed-curve authoring request through the exact shared schema + DSP policy
 * across UI, CLI, MCP, and JoyCode routes (4C.3-11). Descriptor-only stubs without real
 * compiled remap keyframes are rejected.
 */
export function evaluateRetimeRouteContract(
  route: RetimeAuthoringRoute,
  placement: SpeedCurvePlacement,
  options: {
    readonly sourceFrameRate: Rational;
    readonly audioSampleRate?: number | undefined;
    readonly staleRevision?: boolean | undefined;
  },
): RetimeRouteEvaluation {
  if (options.staleRevision === true) {
    return { route, ok: false, refusalCode: 'STALE_REVISION' };
  }
  const compiled = resolveSpeedCurveEdit(placement, {
    sourceFrameRate: options.sourceFrameRate,
    ...(options.audioSampleRate !== undefined ? { audioSampleRate: options.audioSampleRate } : {}),
  });
  if (!compiled.ok) {
    return { route, ok: false, refusalCode: 'UNSUPPORTED_CURVE' };
  }
  const pitchMode: QualifiedRetimeAudioMode = placement.curve.preservePitch
    ? 'preserve-pitch'
    : 'follow-rate';
  const minSpeed = Math.min(...placement.curve.points.map((p) => p.speed));
  const maxSpeed = Math.max(...placement.curve.points.map((p) => p.speed));
  if (!isQualifiedRetimeRate(minSpeed) || !isQualifiedRetimeRate(maxSpeed)) {
    return { route, ok: false, refusalCode: 'RATE_OUTSIDE_QUALIFIED_AUDIO_RANGE' };
  }
  const sourceSpanUs = placement.source.endUs - placement.source.startUs;
  const minUs = Math.max(1, Math.round(sourceSpanUs / QUALIFIED_RETIME_AUDIO_POLICY.maxRate));
  const maxUs = Math.max(minUs, Math.round(sourceSpanUs / QUALIFIED_RETIME_AUDIO_POLICY.minRate));
  return {
    route,
    ok: true,
    resolvedDurationUs: compiled.placement.durationUs,
    pitchMode,
    legalRangeUs: { minUs, maxUs },
    compiledKeyframeCount: compiled.remap.keyframes.length,
  };
}

/** Verify all four local authoring routes agree on legal range, duration, pitch mode, and refusals (4C.3-11). */
export function assertFourRouteRetimeParity(evaluations: readonly RetimeRouteEvaluation[]): {
  readonly ok: boolean;
  readonly routes: readonly RetimeAuthoringRoute[];
  readonly mismatch?: string;
} {
  const expectedRoutes: readonly RetimeAuthoringRoute[] = ['ui', 'cli', 'mcp', 'joycode'];
  const present = new Set(evaluations.map((e) => e.route));
  for (const r of expectedRoutes) {
    if (!present.has(r)) {
      return { ok: false, routes: [...present], mismatch: `Missing route ${r}` };
    }
  }
  const baseline = evaluations[0]!;
  for (const current of evaluations.slice(1)) {
    if (
      current.ok !== baseline.ok ||
      current.resolvedDurationUs !== baseline.resolvedDurationUs ||
      current.pitchMode !== baseline.pitchMode ||
      current.refusalCode !== baseline.refusalCode ||
      current.compiledKeyframeCount !== baseline.compiledKeyframeCount ||
      current.legalRangeUs?.minUs !== baseline.legalRangeUs?.minUs ||
      current.legalRangeUs?.maxUs !== baseline.legalRangeUs?.maxUs
    ) {
      return {
        ok: false,
        routes: [...present],
        mismatch: `Route ${current.route} diverged from ${baseline.route}`,
      };
    }
    if (current.ok && (current.compiledKeyframeCount ?? 0) < 2) {
      return {
        ok: false,
        routes: [...present],
        mismatch: `Route ${current.route} returned descriptor-only result without compiled keyframes`,
      };
    }
  }
  return { ok: true, routes: expectedRoutes };
}

export interface NumberedFrameOracleSample {
  readonly label: 'head' | 'middle' | 'tail' | `knot-${number}` | `frame-${number}`;
  readonly compositionTimeUs: number;
  readonly sourceTimeUs: number;
  readonly expectedSourceFrameId: number;
  readonly direction: 'forward' | 'reverse';
}

export interface NumberedFrameClockOracle {
  readonly compositionFrameRate: Rational;
  readonly sourceFrameRate: Rational;
  readonly direction: 'forward' | 'reverse';
  readonly durationUs: number;
  readonly samples: readonly NumberedFrameOracleSample[];
}

/**
 * Shared numbered-frame visual clock oracle across Monitor playback, transition/nested
 * sampling, decoded export, and reusable `5B-12` filmstrip expected frame IDs (4C.3-12).
 */
export function buildNumberedFrameClockOracle(
  placement: SpeedCurvePlacement,
  options: {
    readonly compositionFrameRate: Rational;
    readonly sourceFrameRate: Rational;
    readonly selectedRangeUs?: { readonly startUs: number; readonly endUs: number } | undefined;
  },
): NumberedFrameClockOracle {
  const prepared = prepareSpeedCurvePlacement(placement);
  const { compositionFrameRate, sourceFrameRate } = options;
  const startUs = options.selectedRangeUs?.startUs ?? 0;
  const endUs = Math.min(
    placement.durationUs,
    options.selectedRangeUs?.endUs ?? placement.durationUs,
  );
  const frameIdAt = (sourceTimeUs: number): number =>
    Math.max(
      0,
      Math.floor((sourceTimeUs * sourceFrameRate.num) / (sourceFrameRate.den * 1_000_000)),
    );

  const sourceSpanUs = Math.max(1, placement.source.endUs - placement.source.startUs);
  const probe = (
    label: NumberedFrameOracleSample['label'],
    compositionTimeUs: number,
  ): NumberedFrameOracleSample => {
    const clamped = Math.max(
      0,
      Math.min(Math.max(0, placement.durationUs - 1), Math.round(compositionTimeUs)),
    );
    const progress = prepared.progressAtUs(clamped);
    const sourceTimeUs =
      placement.source.direction === 'forward'
        ? Math.round(placement.source.startUs + progress * (sourceSpanUs - 1))
        : Math.round(placement.source.endUs - 1 - progress * (sourceSpanUs - 1));
    return {
      label,
      compositionTimeUs: clamped,
      sourceTimeUs,
      expectedSourceFrameId: frameIdAt(sourceTimeUs),
      direction: placement.source.direction,
    };
  };

  const samples: NumberedFrameOracleSample[] = [
    probe('head', startUs),
    probe('middle', startUs + Math.floor((endUs - startUs) / 2)),
    probe('tail', Math.max(startUs, endUs - 1)),
  ];

  placement.curve.points.forEach((pt, idx) => {
    const tUs = Math.round(pt.at * placement.durationUs);
    if (tUs >= startUs && tUs <= endUs) {
      samples.push(probe(`knot-${idx}`, tUs));
    }
  });

  return Object.freeze({
    compositionFrameRate,
    sourceFrameRate,
    direction: placement.source.direction,
    durationUs: placement.durationUs,
    samples: Object.freeze(samples),
  });
}
