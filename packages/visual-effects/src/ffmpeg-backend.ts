/**
 * ffmpeg native filter backend for supported visual effects.
 *
 * Maps each effect ID to an ffmpeg filtergraph snippet that produces
 * equivalent output. Effects without ffmpeg support return undefined.
 */

import type { EffectInstanceV1 } from './types.js';
import { GAUSSIAN_BLUR_WEIGHTS, gaussianBlurPlan } from './blur-contract.js';

/**
 * Params are a union (number | string | boolean | tuples), so every numeric
 * read has to narrow. Previously these were used in arithmetic directly, which
 * both failed to typecheck and would have emitted `NaN` into a filtergraph had
 * a non-numeric value ever reached here.
 */
function numParam(params: EffectInstanceV1['params'], key: string, fallback: number): number {
  const raw = params[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
}

function clampNum(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function assertValidFilterLabel(label: string, role: string): string {
  if (!/^[A-Za-z0-9_.:-]+$/.test(label)) {
    throw new RangeError(`Invalid FFmpeg ${role} label`);
  }
  return label;
}

function safeBranchPrefix(label: string): string {
  return label.replace(/[^A-Za-z0-9_]/g, '_');
}

/** ffmpeg filterchain string for one effect instance, or undefined if unsupported. */
export function effectToFfmpegFilter(
  effect: EffectInstanceV1,
  inputLabel: string,
  outputLabel: string,
): string | undefined {
  if (!effect.enabled) return undefined;
  const safeIn = assertValidFilterLabel(inputLabel, 'input');
  const safeOut = assertValidFilterLabel(outputLabel, 'output');
  const branch = safeBranchPrefix(safeOut);

  switch (effect.effectId) {
    case 'chroma-key': {
      // Restrict the screen choice to known values; never interpolate user text
      // into a filtergraph. Keep source alpha by multiplying it by the key matte.
      const blue = effect.params.screen === 'blue';
      const similarity = Math.max(0, Math.min(1, numParam(effect.params, 'similarity', 0.1)));
      const blend = Math.max(0, Math.min(1, numParam(effect.params, 'blend', 0.1)));
      const spill = Math.max(0, Math.min(1, numParam(effect.params, 'spill', 0)));
      const distance = blue
        ? 'sqrt(r(X,Y)*r(X,Y)+g(X,Y)*g(X,Y)+(b(X,Y)-255)*(b(X,Y)-255))/441.67295593'
        : 'sqrt(r(X,Y)*r(X,Y)+(g(X,Y)-255)*(g(X,Y)-255)+b(X,Y)*b(X,Y))/441.67295593';
      const matte =
        blend === 0
          ? `gt(${distance},${similarity})`
          : `clip((${distance}-${similarity})/${blend},0,1)`;
      const suppress = (channel: string, other: string) =>
        `${channel}(X,Y)-${spill}*max(${channel}(X,Y)-max(r(X,Y),${other}(X,Y)),0)`;
      const green = blue ? 'g(X,Y)' : suppress('g', 'b');
      const blueExpr = blue ? suppress('b', 'g') : 'b(X,Y)';
      return `[${safeIn}]format=gbrap,geq=r='r(X,Y)':g='${green}':b='${blueExpr}':a='alpha(X,Y)*${matte}',format=rgba[${safeOut}]`;
    }

    case 'brightness-contrast': {
      // Match the RGB color matrix used by preview/headless: contrast scales
      // each color around mid-grey, then brightness adds a normalized offset.
      // FFmpeg's `eq` brightness is normalized and applies in YUV; multiplying
      // it by 255 both clamps ordinary values and changes colored pixels wrongly.
      const brightness = Math.max(-1, Math.min(1, numParam(effect.params, 'brightness', 0)));
      const contrast = Math.max(-1, Math.min(1, numParam(effect.params, 'contrast', 0)));
      const scale = 1 + contrast;
      const offset = brightness + 0.5 * (1 - scale);
      const sign = offset < 0 ? '-' : '+';
      const expression = `clip(val*${scale.toFixed(8)}${sign}${Math.abs(offset).toFixed(8)}*maxval,0,maxval)`;
      return `[${safeIn}]lutrgb=r='${expression}':g='${expression}':b='${expression}'[${safeOut}]`;
    }

    case 'sepia': {
      const amount = clampNum(numParam(effect.params, 'amount', 0.5), 0, 1);
      const r = (1 - 0.607 * amount).toFixed(4);
      const g = (1 - 0.314 * amount).toFixed(4);
      const b = (1 - 0.869 * amount).toFixed(4);
      return (
        `[${safeIn}]colorchannelmixer=` +
        `rr=${r}:rg=${(0.769 * amount).toFixed(4)}:rb=${(0.189 * amount).toFixed(4)}:` +
        `gr=${(0.349 * amount).toFixed(4)}:gg=${g}:gb=${(0.168 * amount).toFixed(4)}:` +
        `br=${(0.272 * amount).toFixed(4)}:bg=${(0.534 * amount).toFixed(4)}:bb=${b}[${safeOut}]`
      );
    }

    case 'gaussian-blur':
    case 'blur': {
      return gaussianBlurFiltergraph(effect.params.amount, safeIn, safeOut);
    }

    case 'hue-saturation': {
      const hueAmount = clampNum(numParam(effect.params, 'hue', 0), -1, 1);
      const saturation = clampNum(numParam(effect.params, 'saturation', 0), -1, 1);
      // The neutral color operation is an exact no-op; routing through FFmpeg's
      // hue filter needlessly converts pixel formats and changes RGB/alpha values.
      if (hueAmount === 0 && saturation === 0) return `[${safeIn}]null[${safeOut}]`;
      const hue = hueAmount * 180;
      const sat = (saturation + 1).toFixed(2);
      return `[${safeIn}]hue=h=${hue.toFixed(1)}:s=${sat}[${safeOut}]`;
    }

    case 'vignette': {
      const amount = clampNum(numParam(effect.params, 'amount', 0.35), 0, 1);
      if (amount === 0) return `[${safeIn}]null[${safeOut}]`;
      const vig = `clip((hypot(X-W/2,Y-H/2)/max(hypot(W/2,H/2),1)-0.35)/0.65,0,1)*${amount.toFixed(4)}`;
      const scale = `(1-(${vig}))`;
      return `[${safeIn}]format=gbrap,geq=r='r(X,Y)*${scale}':g='g(X,Y)*${scale}':b='b(X,Y)*${scale}':a='alpha(X,Y)',format=rgba[${safeOut}]`;
    }

    case 'posterize': {
      const levels = Math.round(clampNum(numParam(effect.params, 'levels', 8), 2, 32));
      const factor = (255 / (levels - 1)).toFixed(8);
      const expr = `clip(round(val/${factor})*${factor},0,255)`;
      return `[${safeIn}]format=gbrap,lutrgb=r='${expr}':g='${expr}':b='${expr}',format=rgba[${safeOut}]`;
    }

    case 'pixelate':
    case 'mosaic': {
      const fallback = effect.effectId === 'mosaic' ? 16 : 8;
      const blockSize = Math.round(clampNum(numParam(effect.params, 'blockSize', fallback), 2, 64));
      const half = Math.floor(blockSize / 2);
      const sx = `min(W-1,floor(X/${blockSize})*${blockSize}+${half})`;
      const sy = `min(H-1,floor(Y/${blockSize})*${blockSize}+${half})`;
      return `[${safeIn}]format=gbrap,geq=r='r(${sx},${sy})':g='g(${sx},${sy})':b='b(${sx},${sy})':a='alpha(${sx},${sy})',format=rgba[${safeOut}]`;
    }

    case 'noise':
    case 'grain': {
      const amount = clampNum(numParam(effect.params, 'amount', 0.2), 0, 1);
      if (amount === 0) return `[${safeIn}]null[${safeOut}]`;
      const strength = Math.max(1, Math.min(100, Math.round(amount * 100)));
      const seed = Math.abs(Math.trunc(numParam(effect.params, 'seed', 42))) % 2_147_483_647;
      return `[${safeIn}]format=gbrap,noise=c0s=${strength}:c0f=u:c0_seed=${seed}:c1s=${strength}:c1f=u:c1_seed=${seed}:c2s=${strength}:c2f=u:c2_seed=${seed},format=rgba[${safeOut}]`;
    }

    case 'unsharp-mask':
    case 'sharpen': {
      const fallbackAmount = effect.effectId === 'sharpen' ? 0.3 : 0.5;
      const amount = clampNum(numParam(effect.params, 'amount', fallbackAmount), 0, 2);
      if (amount === 0) return `[${safeIn}]null[${safeOut}]`;
      const radius = clampNum(numParam(effect.params, 'radius', 1), 0.5, 5);
      const rawSize = Math.max(3, Math.min(23, Math.round(radius * 2) * 2 + 1));
      const size = rawSize % 2 === 1 ? rawSize : Math.min(23, rawSize + 1);
      const lumaAmount = Math.min(5, amount * 2.5);
      return `[${safeIn}]format=gbrap,unsharp=lx=${size}:ly=${size}:la=${lumaAmount.toFixed(4)}:cx=${size}:cy=${size}:ca=${lumaAmount.toFixed(4)},format=rgba[${safeOut}]`;
    }

    case 'vibrance': {
      const amount = clampNum(numParam(effect.params, 'amount', 0), -1, 1);
      if (amount === 0) return `[${safeIn}]null[${safeOut}]`;
      return `[${safeIn}]format=gbrap,vibrance=intensity=${amount.toFixed(4)},format=rgba[${safeOut}]`;
    }

    case 'monochrome': {
      const threshold = clampNum(numParam(effect.params, 'threshold', 0.5), 0, 1);
      const softness = Math.max(
        0.0001,
        clampNum(numParam(effect.params, 'softness', 0.04), 0, 0.5) * 0.5,
      );
      const contrast = clampNum(numParam(effect.params, 'contrast', 0.2), -1, 2);
      const invert = numParam(effect.params, 'invert', 0) >= 0.5;
      const luma = `(0.2126*r(X,Y)+0.7152*g(X,Y)+0.0722*b(X,Y))/255`;
      const tone = `((${luma}-0.5)*${(1 + contrast).toFixed(4)}+0.5)`;
      const t = `clip((${tone}-${(threshold - softness).toFixed(6)})/${(2 * softness).toFixed(6)},0,1)`;
      const smooth = `(${t}*${t}*(3-2*${t}))`;
      const finalExpr = invert ? `255*(1-${smooth})` : `255*${smooth}`;
      return `[${safeIn}]format=gbrap,geq=r='${finalExpr}':g='${finalExpr}':b='${finalExpr}':a='alpha(X,Y)',format=rgba[${safeOut}]`;
    }

    case 'color-overlay': {
      const r = Math.round(clampNum(numParam(effect.params, 'r', 255), 0, 255));
      const g = Math.round(clampNum(numParam(effect.params, 'g', 0), 0, 255));
      const b = Math.round(clampNum(numParam(effect.params, 'b', 0), 0, 255));
      const opacity = clampNum(numParam(effect.params, 'opacity', 0.3), 0, 1);
      if (opacity === 0) return `[${safeIn}]null[${safeOut}]`;
      const inv = (1 - opacity).toFixed(4);
      const op = opacity.toFixed(4);
      return `[${safeIn}]format=gbrap,lutrgb=r='clip(val*${inv}+${r}*${op},0,255)':g='clip(val*${inv}+${g}*${op},0,255)':b='clip(val*${inv}+${b}*${op},0,255)',format=rgba[${safeOut}]`;
    }

    case 'curves': {
      const shadows = clampNum(numParam(effect.params, 'shadows', 0), -0.5, 0.5);
      const midtones = clampNum(numParam(effect.params, 'midtones', 0), -0.5, 0.5);
      const highlights = clampNum(numParam(effect.params, 'highlights', 0), -0.5, 0.5);
      if (shadows === 0 && midtones === 0 && highlights === 0) return `[${safeIn}]null[${safeOut}]`;
      const lum = `(0.2126*r(X,Y)+0.7152*g(X,Y)+0.0722*b(X,Y))/255`;
      const sw = `pow(1-${lum},2)`;
      const hw = `pow(${lum},2)`;
      const mw = `clip(1-${sw}-${hw},0,1)`;
      const delta = `255*(${shadows.toFixed(4)}*${sw}+${midtones.toFixed(4)}*${mw}+${highlights.toFixed(4)}*${hw})`;
      const channel = (ch: string) => `clip(${ch}(X,Y)+${delta},0,255)`;
      return `[${safeIn}]format=gbrap,geq=r='${channel('r')}':g='${channel('g')}':b='${channel('b')}':a='alpha(X,Y)',format=rgba[${safeOut}]`;
    }

    case 'crt': {
      const scanlines = clampNum(numParam(effect.params, 'scanlines', 0.5), 0, 1);
      const shift = 2;
      const scanMask = `(1-${scanlines.toFixed(4)}*(0.5+0.5*sin(Y*3.14159265)))`;
      return `[${safeIn}]format=gbrap,geq=r='clip(r(min(W-1,X+${shift}),Y)*${scanMask},0,255)':g='clip(g(X,Y)*${scanMask},0,255)':b='clip(b(max(0,X-${shift}),Y)*${scanMask},0,255)':a='alpha(X,Y)',format=rgba[${safeOut}]`;
    }

    case 'edge-detect': {
      const threshold = clampNum(numParam(effect.params, 'threshold', 0.3), 0.05, 0.8);
      const low = Math.max(0.02, Math.min(0.45, threshold * 0.45));
      const high = Math.max(low + 0.05, Math.min(0.95, threshold * 1.15));
      return (
        `[${safeIn}]format=gbrap,split[${branch}_orig][${branch}_ed];` +
        `[${branch}_ed]edgedetect=low=${low.toFixed(4)}:high=${high.toFixed(4)}:mode=colormix,format=rgb24[${branch}_rgb];` +
        `[${branch}_orig]alphaextract[${branch}_a];` +
        `[${branch}_rgb][${branch}_a]alphamerge,format=rgba[${safeOut}]`
      );
    }

    case 'emboss': {
      const strength = clampNum(numParam(effect.params, 'strength', 1), 0.1, 5);
      const s = strength.toFixed(3);
      const neg2 = (-2 * strength).toFixed(3);
      const neg1 = (-1 * strength).toFixed(3);
      const pos2 = (2 * strength).toFixed(3);
      const matrix = `${neg2} ${neg1} 0 ${neg1} 1 ${s} 0 ${s} ${pos2}`;
      return `[${safeIn}]format=gbrap,convolution=0m='${matrix}':1m='${matrix}':2m='${matrix}':0bias=128:1bias=128:2bias=128,format=rgba[${safeOut}]`;
    }

    case 'glow':
    case 'bloom': {
      const amount = clampNum(numParam(effect.params, 'amount', 0.4), 0, 1);
      if (amount === 0) return `[${safeIn}]null[${safeOut}]`;
      const sigma = Math.max(1, amount * 10).toFixed(2);
      const opacity = Math.min(1, amount * 0.9).toFixed(4);
      if (effect.effectId === 'bloom') {
        const threshold = Math.round(
          clampNum(numParam(effect.params, 'threshold', 0.6), 0, 1) * 255,
        );
        const bright = `if(gt(val,${threshold}),val,0)`;
        return (
          `[${safeIn}]format=gbrap,split[${branch}_b][${branch}_s];` +
          `[${branch}_s]lutrgb=r='${bright}':g='${bright}':b='${bright}',gblur=sigma=${sigma}[${branch}_g];` +
          `[${branch}_b][${branch}_g]blend=c0_mode=screen:c1_mode=screen:c2_mode=screen:c3_mode=normal:all_opacity=${opacity},format=rgba[${safeOut}]`
        );
      }
      return (
        `[${safeIn}]format=gbrap,split[${branch}_b][${branch}_s];` +
        `[${branch}_s]gblur=sigma=${sigma}[${branch}_g];` +
        `[${branch}_b][${branch}_g]blend=c0_mode=screen:c1_mode=screen:c2_mode=screen:c3_mode=normal:all_opacity=${opacity},format=rgba[${safeOut}]`
      );
    }

    case 'chromatic-aberration': {
      const shift = Math.round(
        clampNum(numParam(effect.params, 'shiftPx', numParam(effect.params, 'amount', 2)), 0, 32),
      );
      if (shift === 0) return `[${safeIn}]null[${safeOut}]`;
      return `[${safeIn}]format=gbrap,geq=r='r(max(0,X-${shift}),Y)':g='g(X,Y)':b='b(min(W-1,X+${shift}),Y)':a='alpha(X,Y)',format=rgba[${safeOut}]`;
    }

    default:
      return undefined;
  }
}

/** Filtergraph string for a full effect stack applied to one input source. */
export function effectStackToFfmpegFiltergraph(
  effects: readonly EffectInstanceV1[],
  inputLabel: string = '0:v',
): string | undefined {
  if (!effects || effects.length === 0) return undefined;

  const enabledEffects = effects.filter((e) => e.enabled);
  if (enabledEffects.length === 0) return undefined;

  let currentInput = assertValidFilterLabel(inputLabel, 'input');
  const chains: string[] = [];
  const padding = enabledEffects.reduce(
    (total, effect) =>
      total +
      (effect.effectId === 'blur' || effect.effectId === 'gaussian-blur'
        ? gaussianBlurPlan(effect.params.amount).padding
        : 0),
    0,
  );
  // Keep a shared halo through the complete stack. Cropping each blur would
  // discard samples that a later blur can bring back into the visible frame.
  if (padding > 0) {
    currentInput = 'stack_padded';
    chains.push(
      `[${inputLabel}]format=gbrap,pad=iw+${padding * 2}:ih+${padding * 2}:${padding}:${padding}:color=black@0[${currentInput}]`,
    );
  }

  for (let i = 0; i < enabledEffects.length; i++) {
    const outputLabel = `e${i}`;
    const effect = enabledEffects[i]!;
    const chain =
      padding > 0 && (effect.effectId === 'blur' || effect.effectId === 'gaussian-blur')
        ? gaussianBlurFiltergraph(effect.params.amount, currentInput, outputLabel, 0)
        : effectToFfmpegFilter(effect, currentInput, outputLabel);
    if (chain) {
      chains.push(chain);
      currentInput = outputLabel;
    }
  }

  if (chains.length === 0) return undefined;

  const finish =
    padding > 0
      ? `crop=iw-${padding * 2}:ih-${padding * 2}:${padding}:${padding},format=rgba`
      : 'null';
  return chains.join(';\n') + `;[${currentInput}]${finish}[v]`;
}

/** Native RGB/alpha equations retain the same samples and rounding as the preview kernel. */
function gaussianBlurFiltergraph(
  amount: unknown,
  inputLabel: string,
  outputLabel: string,
  backingPadding?: number,
): string {
  const plan = gaussianBlurPlan(amount);
  if (plan.amount === 0) return `[${inputLabel}]null[${outputLabel}]`;
  const padding = backingPadding ?? plan.padding;
  const equation = (rgb: (channel: string) => string, alpha: string): string =>
    `geq=r='${rgb('r')}':g='${rgb('g')}':b='${rgb('b')}':a='${alpha}':interpolation=bilinear`;
  const filters = [
    'format=gbrap',
    ...(padding > 0
      ? [`pad=iw+${padding * 2}:ih+${padding * 2}:${padding}:${padding}:color=black@0`]
      : []),
    equation((channel) => `floor(${channel}(X,Y)*alpha(X,Y)/255+0.5)`, 'alpha(X,Y)'),
  ];
  for (const pass of plan.passes) {
    const sample = (channel: string): string => {
      const terms = GAUSSIAN_BLUR_WEIGHTS.map((weight, tap) => {
        const offset = ((tap - 2) * pass.spacing).toFixed(12);
        const x = pass.axis === 'x' ? `X+(${offset})` : 'X';
        const y = pass.axis === 'y' ? `Y+(${offset})` : 'Y';
        return `${channel}(${x},${y})*${weight}`;
      });
      return `floor(${terms.join('+')}+0.5)`;
    };
    filters.push(equation(sample, sample('alpha')));
  }
  filters.push(
    equation(
      (channel) => `if(gt(alpha(X,Y),0),clip(floor(${channel}(X,Y)*255/alpha(X,Y)+0.5),0,255),0)`,
      'alpha(X,Y)',
    ),
    ...(padding > 0 ? [`crop=iw-${padding * 2}:ih-${padding * 2}:${padding}:${padding}`] : []),
    'format=rgba',
  );
  return `[${inputLabel}]${filters.join(',')}[${outputLabel}]`;
}
