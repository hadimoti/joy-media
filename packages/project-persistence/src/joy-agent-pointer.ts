import {
  frameIndexAtUs,
  frameStartUs,
  rational,
  type Clip,
  type Rational,
  type SpikeProject,
  type Track,
} from '@joy-media/project-schema';

export const JOY_AGENT_POINTER_VERSION = 1 as const;
export const JOY_AGENT_POINTER_SCHEME = 'joy-pointer:' as const;

export interface JoyAgentFrameRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface JoyAgentTimelinePointer {
  readonly version: typeof JOY_AGENT_POINTER_VERSION;
  readonly pointerId: string;
  readonly projectId: string;
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  /** Optional display label (informational only; identity is strictly `clipId`). */
  readonly clipLabel?: string;
  readonly timebase: {
    readonly fpsNum: number;
    readonly fpsDen: number;
  };
  readonly frame: number;
  readonly intervalEndFrame?: number;
  /** Exact microsecond start of `frame` under `timebase` via rational `frameStartUs`. */
  readonly timeUs: number;
  readonly intervalEndUs?: number;
  readonly frameRegion?: JoyAgentFrameRegion;
}

export interface CreateJoyAgentTimelinePointerInput {
  readonly pointerId?: string;
  readonly projectId: string;
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly clipLabel?: string;
  readonly timebase: Rational | { readonly fpsNum: number; readonly fpsDen: number };
  readonly frame: number;
  readonly intervalEndFrame?: number;
  readonly frameRegion?: JoyAgentFrameRegion;
}

export type JoyAgentPointerResolution =
  | {
      readonly ok: true;
      readonly pointer: JoyAgentTimelinePointer;
      readonly clip: Clip;
      readonly track: Track;
      readonly compositionId: string;
      readonly exactFrameUs: number;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'INVALID_POINTER'
        | 'PROJECT_MISMATCH'
        | 'COMPOSITION_NOT_FOUND'
        | 'CLIP_NOT_FOUND';
      readonly reason: string;
    };

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UNSAFE_LABEL_PATTERN =
  /(?:bearer\s+|sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|(?:api[_-]?key|secret|token|password|credential)\s*[:=])/i;

function normalizeTimebase(
  tb: Rational | { readonly fpsNum: number; readonly fpsDen: number },
): { readonly fpsNum: number; readonly fpsDen: number } {
  const num = 'num' in tb ? tb.num : tb.fpsNum;
  const den = 'den' in tb ? tb.den : tb.fpsDen;
  const valid = rational(num, den);
  return { fpsNum: valid.num, fpsDen: valid.den };
}

function validateSafeId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SAFE_ID_PATTERN.test(value)) {
    throw new TypeError(`Invalid ${label}: must be a bounded opaque identifier.`);
  }
  return value;
}

function validateFrameRegion(region: JoyAgentFrameRegion | undefined): JoyAgentFrameRegion | undefined {
  if (region === undefined) return undefined;
  const coords = [region.x, region.y, region.width, region.height];
  if (coords.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
    throw new RangeError('Frame region coordinates must be finite numbers.');
  }
  if (
    region.x < 0 ||
    region.y < 0 ||
    region.width <= 0 ||
    region.height <= 0 ||
    region.x + region.width > 1 + 1e-9 ||
    region.y + region.height > 1 + 1e-9
  ) {
    throw new RangeError('Frame region must be normalized within [0, 1].');
  }
  return Object.freeze({
    x: Number(region.x.toFixed(6)),
    y: Number(region.y.toFixed(6)),
    width: Number(region.width.toFixed(6)),
    height: Number(region.height.toFixed(6)),
  });
}

function validateClipLabel(label: string | undefined): string | undefined {
  if (label === undefined) return undefined;
  const trimmed = label.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > 120 || UNSAFE_LABEL_PATTERN.test(trimmed)) {
    throw new TypeError('Invalid clipLabel for pointer.');
  }
  return trimmed;
}

/** Creates a canonical, zoom-independent pointer binding exact clip ID, rational frame, and optional region. */
export function createJoyAgentTimelinePointer(
  input: CreateJoyAgentTimelinePointerInput,
): JoyAgentTimelinePointer {
  const projectId = validateSafeId(input.projectId, 'projectId');
  const compositionId = validateSafeId(input.compositionId, 'compositionId');
  const trackId = validateSafeId(input.trackId, 'trackId');
  const clipId = validateSafeId(input.clipId, 'clipId');
  const tb = normalizeTimebase(input.timebase);
  if (!Number.isSafeInteger(input.frame) || input.frame < 0) {
    throw new RangeError('Pointer frame must be a non-negative safe integer.');
  }
  if (
    input.intervalEndFrame !== undefined &&
    (!Number.isSafeInteger(input.intervalEndFrame) || input.intervalEndFrame < input.frame)
  ) {
    throw new RangeError('Pointer intervalEndFrame must be a safe integer >= frame.');
  }
  const timeUs = frameStartUs(input.frame, { num: tb.fpsNum, den: tb.fpsDen });
  const intervalEndUs =
    input.intervalEndFrame === undefined
      ? undefined
      : frameStartUs(input.intervalEndFrame, { num: tb.fpsNum, den: tb.fpsDen });
  const frameRegion = validateFrameRegion(input.frameRegion);
  const clipLabel = validateClipLabel(input.clipLabel);
  const pointerId =
    input.pointerId !== undefined
      ? validateSafeId(input.pointerId, 'pointerId')
      : `ptr-${clipId}-f${input.frame}`;

  return Object.freeze({
    version: JOY_AGENT_POINTER_VERSION,
    pointerId,
    projectId,
    compositionId,
    trackId,
    clipId,
    ...(clipLabel === undefined ? {} : { clipLabel }),
    timebase: Object.freeze(tb),
    frame: input.frame,
    ...(input.intervalEndFrame === undefined ? {} : { intervalEndFrame: input.intervalEndFrame }),
    timeUs,
    ...(intervalEndUs === undefined ? {} : { intervalEndUs }),
    ...(frameRegion === undefined ? {} : { frameRegion }),
  });
}

/** Creates a pointer from a timeline microsecond instant, snapping strictly via `frameIndexAtUs`. */
export function createJoyAgentTimelinePointerAtUs(input: {
  readonly project: SpikeProject;
  readonly clipId: string;
  readonly timeUs: number;
  readonly intervalEndUs?: number;
  readonly clipLabel?: string;
  readonly frameRegion?: JoyAgentFrameRegion;
}): JoyAgentTimelinePointer {
  const located = findClipInProject(input.project, input.clipId);
  if (located === undefined) {
    throw new Error(`Clip '${input.clipId}' was not found in project '${input.project.id}'.`);
  }
  const rate = located.compositionFrameRate;
  const frame = frameIndexAtUs(input.timeUs, rate);
  const intervalEndFrame =
    input.intervalEndUs === undefined ? undefined : frameIndexAtUs(input.intervalEndUs, rate);
  return createJoyAgentTimelinePointer({
    projectId: input.project.id,
    compositionId: located.compositionId,
    trackId: located.track.id,
    clipId: located.clip.id,
    ...(input.clipLabel === undefined ? {} : { clipLabel: input.clipLabel }),
    timebase: rate,
    frame,
    ...(intervalEndFrame === undefined ? {} : { intervalEndFrame }),
    ...(input.frameRegion === undefined ? {} : { frameRegion: input.frameRegion }),
  });
}

/** Encodes a pointer into a canonical zoom-independent `joy-pointer://v1/...` agent link. */
export function encodeJoyAgentPointerUri(pointer: JoyAgentTimelinePointer): string {
  const params = new URLSearchParams();
  params.set('trackId', pointer.trackId);
  params.set('frame', String(pointer.frame));
  params.set('fpsNum', String(pointer.timebase.fpsNum));
  params.set('fpsDen', String(pointer.timebase.fpsDen));
  params.set('pointerId', pointer.pointerId);
  if (pointer.intervalEndFrame !== undefined) {
    params.set('endFrame', String(pointer.intervalEndFrame));
  }
  if (pointer.frameRegion !== undefined) {
    params.set(
      'region',
      `${pointer.frameRegion.x},${pointer.frameRegion.y},${pointer.frameRegion.width},${pointer.frameRegion.height}`,
    );
  }
  if (pointer.clipLabel !== undefined) {
    params.set('label', pointer.clipLabel);
  }
  return `joy-pointer://v1/${encodeURIComponent(pointer.projectId)}/${encodeURIComponent(pointer.compositionId)}/${encodeURIComponent(pointer.clipId)}?${params.toString()}`;
}

/** Parses and validates a `joy-pointer://v1/...` URI into a canonical timeline pointer. */
export function parseJoyAgentPointerUri(uri: string): JoyAgentTimelinePointer | undefined {
  if (typeof uri !== 'string' || !uri.startsWith('joy-pointer://v1/')) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== JOY_AGENT_POINTER_SCHEME || parsed.hostname !== 'v1') return undefined;
  const parts = parsed.pathname.split('/').filter((part) => part.length > 0);
  if (parts.length !== 3) return undefined;
  let projectId: string;
  let compositionId: string;
  let clipId: string;
  try {
    projectId = decodeURIComponent(parts[0]!);
    compositionId = decodeURIComponent(parts[1]!);
    clipId = decodeURIComponent(parts[2]!);
  } catch {
    return undefined;
  }
  const trackId = parsed.searchParams.get('trackId');
  const frameRaw = parsed.searchParams.get('frame');
  const fpsNumRaw = parsed.searchParams.get('fpsNum');
  const fpsDenRaw = parsed.searchParams.get('fpsDen');
  if (trackId === null || frameRaw === null || fpsNumRaw === null || fpsDenRaw === null) {
    return undefined;
  }
  const frame = Number(frameRaw);
  const fpsNum = Number(fpsNumRaw);
  const fpsDen = Number(fpsDenRaw);
  const endFrameRaw = parsed.searchParams.get('endFrame');
  const intervalEndFrame = endFrameRaw === null ? undefined : Number(endFrameRaw);
  const regionRaw = parsed.searchParams.get('region');
  let frameRegion: JoyAgentFrameRegion | undefined;
  if (regionRaw !== null) {
    const segments = regionRaw.split(',').map((item) => Number(item));
    if (segments.length !== 4) return undefined;
    frameRegion = {
      x: segments[0]!,
      y: segments[1]!,
      width: segments[2]!,
      height: segments[3]!,
    };
  }
  const pointerId = parsed.searchParams.get('pointerId') ?? undefined;
  const clipLabel = parsed.searchParams.get('label') ?? undefined;
  try {
    return createJoyAgentTimelinePointer({
      ...(pointerId === undefined ? {} : { pointerId }),
      projectId,
      compositionId,
      trackId,
      clipId,
      ...(clipLabel === undefined ? {} : { clipLabel }),
      timebase: { fpsNum, fpsDen },
      frame,
      ...(intervalEndFrame === undefined ? {} : { intervalEndFrame }),
      ...(frameRegion === undefined ? {} : { frameRegion }),
    });
  } catch {
    return undefined;
  }
}

/** Resolves a pointer or `joy-pointer://` URI against `SpikeProject` purely by canonical ID, never clip name. */
export function resolveJoyAgentTimelinePointer(
  pointerOrUri: JoyAgentTimelinePointer | string,
  project: SpikeProject,
): JoyAgentPointerResolution {
  const pointer =
    typeof pointerOrUri === 'string' ? parseJoyAgentPointerUri(pointerOrUri) : pointerOrUri;
  if (pointer === undefined || pointer.version !== JOY_AGENT_POINTER_VERSION) {
    return Object.freeze({
      ok: false,
      code: 'INVALID_POINTER',
      reason: 'Pointer or joy-pointer URI is malformed.',
    });
  }
  if (pointer.projectId !== project.id) {
    return Object.freeze({
      ok: false,
      code: 'PROJECT_MISMATCH',
      reason: `Pointer belongs to project '${pointer.projectId}', not '${project.id}'.`,
    });
  }
  const composition = project.compositions[pointer.compositionId];
  if (composition === undefined) {
    return Object.freeze({
      ok: false,
      code: 'COMPOSITION_NOT_FOUND',
      reason: `Composition '${pointer.compositionId}' was not found.`,
    });
  }
  for (const track of composition.tracks) {
    const clip = track.clips.find((candidate) => candidate.id === pointer.clipId);
    if (clip !== undefined) {
      const exactFrameUs = frameStartUs(pointer.frame, {
        num: pointer.timebase.fpsNum,
        den: pointer.timebase.fpsDen,
      });
      return Object.freeze({
        ok: true,
        pointer: createJoyAgentTimelinePointer({
          pointerId: pointer.pointerId,
          projectId: pointer.projectId,
          compositionId: pointer.compositionId,
          trackId: track.id,
          clipId: clip.id,
          ...(pointer.clipLabel === undefined ? {} : { clipLabel: pointer.clipLabel }),
          timebase: pointer.timebase,
          frame: pointer.frame,
          ...(pointer.intervalEndFrame === undefined
            ? {}
            : { intervalEndFrame: pointer.intervalEndFrame }),
          ...(pointer.frameRegion === undefined ? {} : { frameRegion: pointer.frameRegion }),
        }),
        clip,
        track,
        compositionId: composition.id,
        exactFrameUs,
      });
    }
  }
  return Object.freeze({
    ok: false,
    code: 'CLIP_NOT_FOUND',
    reason: `Clip '${pointer.clipId}' was not found in composition '${pointer.compositionId}'.`,
  });
}

function findClipInProject(
  project: SpikeProject,
  clipId: string,
):
  | {
      readonly compositionId: string;
      readonly compositionFrameRate: Rational;
      readonly track: Track;
      readonly clip: Clip;
    }
  | undefined {
  for (const composition of Object.values(project.compositions)) {
    for (const track of composition.tracks) {
      const clip = track.clips.find((candidate) => candidate.id === clipId);
      if (clip !== undefined) {
        return {
          compositionId: composition.id,
          compositionFrameRate: composition.frameRate,
          track,
          clip,
        };
      }
    }
  }
  return undefined;
}
