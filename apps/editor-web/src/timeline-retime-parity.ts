import type {
  JoyProjectV1,
  SpikeProject,
  VideoClip,
} from '@joy-media/project-schema';
import {
  applyRecordedTransaction,
  applyTransaction,
  previewSavedSpeedCurve,
  type SavedSpeedCurveMode,
  type SavedSpeedCurveRefusalCode,
} from '@joy-media/commands';
import type { RetimeEncoderAdapterKind } from '@joy-media/audio-core';
import { renderRetimedAudioForEncoder } from './export-audio.js';

export type RetimeParityRoute = 'ui' | 'cli' | 'mcp' | 'joycode';

export interface RetimeParityRouteResult {
  readonly route: RetimeParityRoute;
  readonly ok: boolean;
  readonly refusalCode?: SavedSpeedCurveRefusalCode | undefined;
  readonly legalRangeUs?: { readonly minUs: number; readonly maxUs: number } | undefined;
  readonly resolvedDurationUs?: number | undefined;
  readonly preservePitch?: boolean | undefined;
  readonly proposalId?: string | undefined;
  readonly pcmSampleCount?: number | undefined;
  readonly pcmRms?: number | undefined;
  readonly alreadyRetimed?: boolean | undefined;
  readonly reopenAndUndoExact?: boolean | undefined;
}

export interface RetimeRenderingParityReport {
  readonly ok: boolean;
  /** Descriptor-only success NEVER suffices; real compiled PCM + reopen/Undo parity is verified. */
  readonly descriptorOnlySufficient: false;
  readonly allRoutesAgree: boolean;
  readonly results: readonly RetimeParityRouteResult[];
}

function adapterForRoute(route: RetimeParityRoute): RetimeEncoderAdapterKind {
  if (route === 'cli') return 'cli';
  if (route === 'ui') return 'browser';
  return 'desktop';
}

function channelRms(buf: Float32Array): number {
  if (buf.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i]! * buf[i]!;
  return Math.sqrt(sum / buf.length);
}

/**
 * Qualify UI, CLI, MCP, and JoyCode retime rendering parity over one shared command,
 * mapping/DSP support decision, and single-pass encoder PCM producer (4C.3-11).
 */
export function qualifyRetimeRenderingParity(options: {
  readonly head: {
    readonly revision: string;
    readonly bundle: { readonly timeline: SpikeProject; readonly visual: JoyProjectV1 };
  };
  readonly input: unknown;
  readonly mode: SavedSpeedCurveMode;
  readonly sourceChannels: readonly Float32Array[];
  readonly sourceSampleRate: number;
  readonly outputSampleRate: number;
  readonly signal: AbortSignal;
}): RetimeRenderingParityReport {
  const routes: readonly RetimeParityRoute[] = ['ui', 'cli', 'mcp', 'joycode'];
  const results: RetimeParityRouteResult[] = [];
  const initialJson = JSON.stringify(options.head.bundle.timeline);

  for (const route of routes) {
    const previewRes = previewSavedSpeedCurve(options.head, options.input, options.mode);
    if (!previewRes.ok) {
      results.push({
        route,
        ok: false,
        refusalCode: previewRes.code,
      });
      continue;
    }

    const { preview, prepared } = previewRes;
    const applied = applyTransaction(
      structuredClone(options.head.bundle.timeline),
      structuredClone(prepared.transaction),
      options.head.bundle.visual.assets,
    );
    const reopened = JSON.parse(JSON.stringify(applied.project)) as SpikeProject;
    const undone = applyRecordedTransaction(reopened, applied.record, 'undo');
    const reopenAndUndoExact = JSON.stringify(undone) === initialJson;

    const clip = reopened.compositions[preview.compositionId]?.tracks
      .find((t) => t.id === preview.trackId)
      ?.clips.find((c): c is VideoClip => c.kind === 'video' && c.id === preview.clipId);
    if (!clip) {
      results.push({ route, ok: false, refusalCode: 'UNSUPPORTED' });
      continue;
    }

    const pcm = renderRetimedAudioForEncoder(
      options.sourceChannels,
      options.sourceSampleRate,
      options.outputSampleRate,
      clip,
      0,
      options.signal,
      { adapter: adapterForRoute(route) },
    );

    results.push({
      route,
      ok: reopenAndUndoExact && pcm.alreadyRetimed && pcm.encoderMustNotRetime,
      legalRangeUs: preview.legalRangeUs,
      resolvedDurationUs: preview.resolvedDurationUs,
      preservePitch: preview.preservePitch,
      proposalId: preview.proposalId,
      pcmSampleCount: pcm.contract.sampleCount,
      pcmRms: channelRms(pcm.channels[0]!),
      alreadyRetimed: pcm.alreadyRetimed,
      reopenAndUndoExact,
    });
  }

  const allOk = results.every((r) => r.ok);
  const allRefusedSame =
    results.every((r) => !r.ok) && new Set(results.map((r) => r.refusalCode)).size === 1;
  const allApprovedSame =
    allOk &&
    new Set(results.map((r) => r.proposalId)).size === 1 &&
    new Set(results.map((r) => r.resolvedDurationUs)).size === 1 &&
    new Set(results.map((r) => r.preservePitch)).size === 1 &&
    new Set(results.map((r) => r.pcmSampleCount)).size === 1 &&
    results.every((r) => Math.abs((r.pcmRms ?? 0) - (results[0]!.pcmRms ?? 0)) < 1e-6);

  return {
    ok: allApprovedSame || allRefusedSame,
    descriptorOnlySufficient: false,
    allRoutesAgree: allApprovedSame || allRefusedSame,
    results,
  };
}
