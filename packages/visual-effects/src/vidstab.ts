/**
 * Pure two-pass FFmpeg vidstab planning, validation, and filtergraph escaping.
 *
 * Node process spawning lives in `vidstab-runner.ts` so browser bundles
 * importing `@joy-media/visual-effects` remain completely free of `node:*`.
 */

export type VidstabInterpolation = 'no' | 'linear' | 'bilinear' | 'bicubic';
export type VidstabCropMode = 'keep' | 'black';
export type VidstabOptAlgo = 'opt' | 'gauss' | 'avg';

export interface VidstabOptions {
  /** Pass 1 shakiness [1..10], default 5. */
  readonly shakiness?: number;
  /** Pass 1 accuracy [1..15] (>= shakiness), default 15. */
  readonly accuracy?: number;
  /** Pass 1 region scan step size [1..32], default 6. */
  readonly stepsize?: number;
  /** Pass 1 minimum contrast threshold [0..1], default 0.25. */
  readonly mincontrast?: number;
  /** Pass 2 smoothing radius [0..1000], default 15. */
  readonly smoothing?: number;
  /** Pass 2 camera path optimization algorithm, default 'opt'. */
  readonly optalgo?: VidstabOptAlgo;
  /** Pass 2 crop mode, default 'black'. */
  readonly crop?: VidstabCropMode;
  /** Pass 2 zoom percentage [-100..100], default 0. */
  readonly zoom?: number;
  /** Pass 2 optimal zoom mode (0=off, 1=static, 2=dynamic), default 1. */
  readonly optzoom?: 0 | 1 | 2;
  /** Pass 2 resampling interpolation, default 'bilinear'. */
  readonly interpol?: VidstabInterpolation;
  /** Virtual tripod mode (locks camera to reference frame), default false. */
  readonly tripod?: boolean;
  /** Optional post-stabilization sharpening, default false. */
  readonly unsharp?: boolean | { readonly lumaSize?: number; readonly lumaAmount?: number };
}

export interface NormalizedVidstabOptions {
  readonly shakiness: number;
  readonly accuracy: number;
  readonly stepsize: number;
  readonly mincontrast: number;
  readonly smoothing: number;
  readonly optalgo: VidstabOptAlgo;
  readonly crop: VidstabCropMode;
  readonly zoom: number;
  readonly optzoom: 0 | 1 | 2;
  readonly interpol: VidstabInterpolation;
  readonly tripod: boolean;
  readonly unsharp: {
    readonly enabled: boolean;
    readonly lumaSize: number;
    readonly lumaAmount: number;
  };
}

export interface AvailableFfmpegFilters {
  readonly vidstabdetect: boolean;
  readonly vidstabtransform: boolean;
  readonly unsharp: boolean;
}

export type VidstabDiagnosticCode =
  | 'OK'
  | 'FFMPEG_MISSING'
  | 'VIDSTAB_FILTER_MISSING'
  | 'INVALID_PATH'
  | 'SYMLINK_REJECTED'
  | 'PASS1_FAILED'
  | 'PASS2_FAILED'
  | 'OUTPUT_MISSING';

export interface VidstabResult {
  readonly ok: boolean;
  readonly code: VidstabDiagnosticCode;
  readonly message: string;
  readonly missingFilters?: readonly string[];
  readonly detectFilter?: string;
  readonly transformFilter?: string;
  readonly tempDirCleaned: boolean;
  readonly outputBytes?: number;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clampFloat(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function clampOddInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const clamped = clampInt(value, fallback, min, max);
  return clamped % 2 === 1 ? clamped : clamped === max ? clamped - 1 : clamped + 1;
}

export function normalizeVidstabOptions(options: VidstabOptions = {}): NormalizedVidstabOptions {
  const shakiness = clampInt(options.shakiness, 5, 1, 10);
  const accuracy = Math.max(shakiness, clampInt(options.accuracy, 15, 1, 15));
  const stepsize = clampInt(options.stepsize, 6, 1, 32);
  const mincontrast = clampFloat(options.mincontrast, 0.25, 0, 1);
  const smoothing = clampInt(options.smoothing, 15, 0, 1000);
  const optalgo: VidstabOptAlgo =
    options.optalgo === 'gauss' || options.optalgo === 'avg' ? options.optalgo : 'opt';
  const crop: VidstabCropMode = options.crop === 'keep' ? 'keep' : 'black';
  const zoom = clampFloat(options.zoom, 0, -100, 100);
  const optzoom: 0 | 1 | 2 = options.optzoom === 0 || options.optzoom === 2 ? options.optzoom : 1;
  const interpol: VidstabInterpolation =
    options.interpol === 'no' || options.interpol === 'linear' || options.interpol === 'bicubic'
      ? options.interpol
      : 'bilinear';
  const tripod = options.tripod === true;
  const unsharpSpec =
    typeof options.unsharp === 'object' && options.unsharp !== null
      ? {
          enabled: true,
          lumaSize: clampOddInt(options.unsharp.lumaSize, 5, 3, 23),
          lumaAmount: clampFloat(options.unsharp.lumaAmount, 0.8, -2, 5),
        }
      : {
          enabled: options.unsharp === true,
          lumaSize: 5,
          lumaAmount: 0.8,
        };

  return {
    shakiness,
    accuracy,
    stepsize,
    mincontrast,
    smoothing,
    optalgo,
    crop,
    zoom,
    optzoom,
    interpol,
    tripod,
    unsharp: unsharpSpec,
  };
}

/**
 * Validates and escapes a filtergraph filename/option value to prevent
 * filtergraph syntax injection (`;`, `,`, `[`, `]`, control chars, quotes).
 */
export function escapeFfmpegFilterValue(value: string): string {
  if (!value || value.length > 260) {
    throw new RangeError('Filtergraph filename value must be a non-empty bounded string');
  }
  if (/[\r\n\0;[\]'"]/.test(value)) {
    throw new RangeError('Filtergraph value contains disallowed control or separator characters');
  }
  const normalized = value.replaceAll('\\', '/');
  return normalized.replaceAll(':', '\\:').replaceAll(',', '\\,');
}

export function buildVidstabDetectFilter(
  trfPath: string,
  options: NormalizedVidstabOptions,
): string {
  const escaped = escapeFfmpegFilterValue(trfPath);
  const parts = [
    `result=${escaped}`,
    `shakiness=${options.shakiness}`,
    `accuracy=${options.accuracy}`,
    `stepsize=${options.stepsize}`,
    `mincontrast=${options.mincontrast.toFixed(4)}`,
  ];
  if (options.tripod) parts.push('tripod=1');
  return `vidstabdetect=${parts.join(':')}`;
}

export function buildVidstabTransformFilter(
  trfPath: string,
  options: NormalizedVidstabOptions,
): string {
  const escaped = escapeFfmpegFilterValue(trfPath);
  const parts = [
    `input=${escaped}`,
    `smoothing=${options.smoothing}`,
    `optalgo=${options.optalgo}`,
    `crop=${options.crop}`,
    `zoom=${options.zoom.toFixed(2)}`,
    `optzoom=${options.optzoom}`,
    `interpol=${options.interpol}`,
  ];
  if (options.tripod) parts.push('tripod=1');
  const stab = `vidstabtransform=${parts.join(':')}`;
  if (!options.unsharp.enabled) return stab;
  const size = options.unsharp.lumaSize;
  const amount = options.unsharp.lumaAmount.toFixed(2);
  return `${stab},unsharp=lx=${size}:ly=${size}:la=${amount}:cx=3:cy=3:ca=0`;
}

export function parseAvailableFfmpegFilters(filterListOutput: string): AvailableFfmpegFilters {
  return {
    vidstabdetect: /\bvidstabdetect\b/.test(filterListOutput),
    vidstabtransform: /\bvidstabtransform\b/.test(filterListOutput),
    unsharp: /\bunsharp\b/.test(filterListOutput),
  };
}
