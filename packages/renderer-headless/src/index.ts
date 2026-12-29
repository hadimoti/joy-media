/**
 * WP-00.3 deterministic reference path. It has no preview/GPU dependency and
 * consumes the same evaluated Render IR as the Pixi adapter.
 *
 * P16: CPU-side effect pass applied per-node before compositing into the frame.
 */

import type {
  RenderFrameIR,
  Rgba,
  VisualRenderNode,
  EffectInstanceIR,
  NodeRect,
} from '@joy-media/render-ir';
import {
  cropNodeBox,
  flattenRenderNodes,
  frameToLocalPoint,
  isRotated,
  resolveParagraphTextDirections,
  textPlateBounds,
  validateRenderFrameIR,
} from '@joy-media/render-ir';
import { applyCreativeEffect, type PixelOrigin } from './creative-effects.js';
import { applyGaussianBlur } from './blur-pixels.js';
import { gaussianBlurPlan } from '@joy-media/visual-effects/blur-contract';
import {
  applyLog100ToRgba,
  bezierMaskAlpha,
  bezierMaskGeometry,
  chromaKeyColor,
  chromaKeyParams,
  rectangleMaskAlpha,
  rectangleMaskGeometry,
} from '@joy-media/visual-effects';

export const PACKAGE_NAME = '@joy-media/renderer-headless' as const;
export {
  evaluateSceneWorldGeometry,
  renderHeadlessScene3D,
  type EvaluateSceneWorldGeometryOptions,
  type EvaluatedMeshNodeWorldGeometry,
  type EvaluatedSceneWorldGeometryResult,
  type SceneTextureImage,
  type RenderHeadlessScene3DClipOptions,
  type RenderHeadlessScene3DOptions,
  type ProjectedSceneNodeSample,
  type HeadlessScene3DRenderResult,
} from './scene3d-raster.js';

export interface HeadlessFrame {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
}

export interface EffectDiagnostic {
  readonly instanceId: string;
  readonly effectId: string;
  readonly status: 'applied' | 'bypassed' | 'unsupported' | 'error';
}

export function renderHeadlessFrame(frame: RenderFrameIR): HeadlessFrame {
  validateRenderFrameIR(frame);
  const width = frame.viewport.width;
  const height = frame.viewport.height;
  const pixels = fillBackground(width, height, frame.background);
  const orderedNodes = flattenRenderNodes(frame.nodes)
    .map((node, position) => ({ node, position }))
    .sort((left, right) => left.node.zIndex - right.node.zIndex || left.position - right.position);

  for (const { node } of orderedNodes) {
    const effects = 'effects' in node ? node.effects : undefined;
    const padding = (effects ?? []).reduce(
      (total, effect) =>
        total +
        (effect.enabled && (effect.kind === 'blur' || effect.kind === 'gaussian-blur')
          ? gaussianBlurPlan(effect.params.amount).padding
          : 0),
      0,
    );
    const layerWidth = width + padding * 2;
    const layerHeight = height + padding * 2;
    const layerPixels = new Uint8Array(layerWidth * layerHeight * 4);
    const layerNode =
      padding === 0
        ? node
        : {
            ...node,
            transform: {
              ...node.transform,
              translateX: node.transform.translateX + padding,
              translateY: node.transform.translateY + padding,
            },
          };
    // The browser filters the layer before applying its crop mask. Preserve
    // off-frame source pixels until the blur is complete, then crop to output.
    if (layerNode.kind === 'text')
      drawTextRaw(layerPixels, layerWidth, layerHeight, layerNode, padding > 0);
    else drawSurfaceRaw(layerPixels, layerWidth, layerHeight, layerNode, padding > 0);
    applyHeadlessEffects(
      layerPixels,
      layerWidth,
      layerHeight,
      effects,
      {
        x: -padding,
        y: -padding,
        frameWidth: width,
        frameHeight: height,
      },
      node,
    );
    const nodePixels =
      padding === 0 ? layerPixels : cropFilteredLayer(layerPixels, width, height, padding, node);
    compositeNode(pixels, nodePixels, width, height, node.opacity);
  }
  return { width, height, pixels };
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

function cropFilteredLayer(
  layer: Uint8Array,
  width: number,
  height: number,
  padding: number,
  node: VisualRenderNode,
): Uint8Array {
  const result = new Uint8Array(width * height * 4);
  const layerWidth = width + padding * 2;
  let fullBox: NodeRect;
  if (node.kind === 'text') {
    const direction =
      resolveParagraphTextDirections(node.text, node.direction ?? 'auto')[0] ?? 'ltr';
    fullBox = textPlateBounds(
      node.text.length * 4,
      5,
      node.align,
      node.background === undefined ? 0 : 1,
      direction,
    );
  } else {
    fullBox = { x: 0, y: 0, width: node.width, height: node.height };
  }
  const crop = cropNodeBox(fullBox, node.transform.crop);
  const hasCrop =
    crop.x !== fullBox.x ||
    crop.y !== fullBox.y ||
    crop.width !== fullBox.width ||
    crop.height !== fullBox.height;

  const rowBytes = width * 4;
  const layerRowBytes = layerWidth * 4;
  const padBytes = padding * 4;

  if (!hasCrop) {
    for (let y = 0; y < height; y++) {
      const rowSrc = (y + padding) * layerRowBytes + padBytes;
      result.set(layer.subarray(rowSrc, rowSrc + rowBytes), y * rowBytes);
    }
    return result;
  }

  const cropRight = crop.x + crop.width;
  const cropBottom = crop.y + crop.height;
  for (let y = 0; y < height; y++) {
    const srcRow = (y + padding) * layerRowBytes + padBytes;
    const dstRow = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const local = frameToLocalPoint(node.transform, crop, { x: x + 0.5, y: y + 0.5 });
      if (local.x < crop.x || local.x >= cropRight || local.y < crop.y || local.y >= cropBottom)
        continue;
      const source = srcRow + x * 4;
      const target = dstRow + x * 4;
      result[target] = layer[source]!;
      result[target + 1] = layer[source + 1]!;
      result[target + 2] = layer[source + 2]!;
      result[target + 3] = layer[source + 3]!;
    }
  }
  return result;
}

function compositeNode(
  dest: Uint8Array,
  src: Uint8Array,
  width: number,
  height: number,
  opacity: number,
): void {
  const len = width * height * 4;
  for (let base = 0; base < len; base += 4) {
    compositeRgba(dest, base, src[base]!, src[base + 1]!, src[base + 2]!, src[base + 3]!, opacity);
  }
}

function fillBackground(width: number, height: number, background: Rgba): Uint8Array {
  const pixelCount = width * height;
  const result = new Uint8Array(pixelCount * 4);
  if (IS_LITTLE_ENDIAN) {
    const packed =
      ((background.a & 0xff) << 24) |
      ((background.b & 0xff) << 16) |
      ((background.g & 0xff) << 8) |
      (background.r & 0xff);
    new Uint32Array(result.buffer, result.byteOffset, pixelCount).fill(packed >>> 0);
    return result;
  }
  const r = background.r;
  const g = background.g;
  const b = background.b;
  const a = background.a;
  for (let base = 0; base < pixelCount * 4; base += 4) {
    result[base] = r;
    result[base + 1] = g;
    result[base + 2] = b;
    result[base + 3] = a;
  }
  return result;
}

function drawSurfaceRaw(
  pixels: Uint8Array,
  width: number,
  height: number,
  node: Exclude<VisualRenderNode, { kind: 'text' }>,
  beforeCrop = false,
): void {
  const fullBox = { x: 0, y: 0, width: node.width, height: node.height };
  const croppedBox = cropNodeBox(fullBox, node.transform.crop);
  const box = beforeCrop ? fullBox : croppedBox;
  rasterizeRaw(
    pixels,
    width,
    height,
    node,
    box,
    (u, v) =>
      u >= box.x &&
      u < box.x + box.width &&
      u >= 0 &&
      u < node.width &&
      v >= box.y &&
      v < box.y + box.height &&
      v >= 0 &&
      v < node.height
        ? node.color
        : undefined,
    croppedBox,
  );
}

function drawTextRaw(
  pixels: Uint8Array,
  width: number,
  height: number,
  node: Extract<VisualRenderNode, { kind: 'text' }>,
  beforeCrop = false,
): void {
  const textWidth = node.text.length * 4;
  const direction = resolveParagraphTextDirections(node.text, node.direction ?? 'auto')[0] ?? 'ltr';
  const textBounds = textPlateBounds(textWidth, 5, node.align, 0, direction);
  const plateBounds = textPlateBounds(textWidth, 5, node.align, 1, direction);
  // The drawn box (rotation origin): the plate when there is one, else the run.
  const fullBox = node.background === undefined ? textBounds : plateBounds;
  const croppedBox = cropNodeBox(fullBox, node.transform.crop);
  const box = beforeCrop ? fullBox : croppedBox;
  rasterizeRaw(
    pixels,
    width,
    height,
    node,
    box,
    (u, v) => {
      if (u < box.x || u >= box.x + box.width || v < box.y || v >= box.y + box.height)
        return undefined;
      const textX = Math.floor(u - textBounds.x);
      const glyphColumn = textX % 4;
      const characterIndex = Math.floor(textX / 4);
      if (bitmap(node.text[characterIndex] ?? ' ', glyphColumn, Math.floor(v)))
        return spanColor(node, characterIndex);
      if (
        node.background !== undefined &&
        u >= plateBounds.x &&
        u < plateBounds.x + plateBounds.width &&
        v >= plateBounds.y &&
        v < plateBounds.y + plateBounds.height
      ) {
        return node.background;
      }
      return undefined;
    },
    croppedBox,
  );
}

function spanColor(
  node: Extract<VisualRenderNode, { kind: 'text' }>,
  characterIndex: number,
): Rgba {
  if (node.spans === undefined || node.spans.length <= 1) return node.color;
  let offset = 0;
  for (const span of node.spans) {
    if (characterIndex < offset + span.text.length) return span.color;
    offset += span.text.length;
  }
  return node.color;
}

function rasterizeRaw(
  pixels: Uint8Array,
  width: number,
  height: number,
  node: VisualRenderNode,
  box: NodeRect,
  lookup: (u: number, v: number) => Rgba | undefined,
  rotationBox: NodeRect = box,
): void {
  if (isRotated(node.transform)) {
    // Rotated about the node's origin (T-M15). Unrotated nodes keep the exact
    // arithmetic below, so frames without rotation stay bit-identical.
    for (let row = 0; row < height; row++) {
      for (let column = 0; column < width; column++) {
        const local = frameToLocalPoint(node.transform, rotationBox, {
          x: column + 0.5,
          y: row + 0.5,
        });
        const color = lookup(local.x, local.y);
        if (color !== undefined) composite(pixels, (row * width + column) * 4, color, 1);
      }
    }
    return;
  }
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const u = (column + 0.5 - node.transform.translateX) / node.transform.scaleX;
      const v = (row + 0.5 - node.transform.translateY) / node.transform.scaleY;
      const color = lookup(u, v);
      if (color !== undefined) composite(pixels, (row * width + column) * 4, color, 1);
    }
  }
}

function compositeRgba(
  buffer: Uint8Array,
  base: number,
  sr: number,
  sg: number,
  sb: number,
  sa: number,
  opacity: number,
): void {
  const sourceAlpha = (sa * opacity) / 255;
  if (sourceAlpha === 0) {
    if (buffer[base + 3] === 0) {
      buffer[base] = 0;
      buffer[base + 1] = 0;
      buffer[base + 2] = 0;
      buffer[base + 3] = 0;
    }
    return;
  }
  if (sourceAlpha === 1) {
    buffer[base] = sr;
    buffer[base + 1] = sg;
    buffer[base + 2] = sb;
    buffer[base + 3] = 255;
    return;
  }
  const destinationAlpha = buffer[base + 3]! / 255;
  const daFactor = destinationAlpha * (1 - sourceAlpha);
  const outputAlpha = sourceAlpha + daFactor;
  if (outputAlpha === 0) {
    buffer[base] = 0;
    buffer[base + 1] = 0;
    buffer[base + 2] = 0;
    buffer[base + 3] = 0;
    return;
  }
  buffer[base] = Math.round((sr * sourceAlpha + buffer[base]! * daFactor) / outputAlpha);
  buffer[base + 1] = Math.round((sg * sourceAlpha + buffer[base + 1]! * daFactor) / outputAlpha);
  buffer[base + 2] = Math.round((sb * sourceAlpha + buffer[base + 2]! * daFactor) / outputAlpha);
  buffer[base + 3] = Math.round(outputAlpha * 255);
}

function composite(buffer: Uint8Array, base: number, source: Rgba, opacity: number): void {
  compositeRgba(buffer, base, source.r, source.g, source.b, source.a, opacity);
}

/** Apply CPU-side effects to pixel data. Returns diagnostics for unsupported effects. */
export function applyHeadlessEffects(
  pixels: Uint8Array,
  width: number,
  height: number,
  effects: readonly EffectInstanceIR[] | undefined,
  origin: PixelOrigin = { x: 0, y: 0 },
  node?: VisualRenderNode,
): EffectDiagnostic[] {
  if (!effects || effects.length === 0) return [];
  const diagnostics: EffectDiagnostic[] = [];

  const input = effects.find((effect) => effect.enabled && effect.kind === 'log100-input');
  if (input !== undefined) applyLog100ToRgba(pixels);
  for (const effect of effects) {
    if (!effect.enabled) {
      diagnostics.push({ instanceId: effect.id, effectId: effect.kind, status: 'bypassed' });
      continue;
    }
    switch (effect.kind) {
      case 'log100-input':
        diagnostics.push({
          instanceId: effect.id,
          effectId: effect.kind,
          status: effect === input ? 'applied' : 'bypassed',
        });
        break;
      case 'chroma-key': {
        const params = chromaKeyParams(effect.params);
        for (let i = 0; i < pixels.length; i += 4) {
          const color = chromaKeyColor(
            pixels[i]!,
            pixels[i + 1]!,
            pixels[i + 2]!,
            pixels[i + 3]!,
            params,
          );
          for (let channel = 0; channel < 4; channel++)
            pixels[i + channel] = Math.round(color[channel]!);
        }
        diagnostics.push({ instanceId: effect.id, effectId: effect.kind, status: 'applied' });
        break;
      }
      case 'rectangle-mask':
      case 'bezier-mask': {
        if (!node || node.kind === 'transition') {
          diagnostics.push({ instanceId: effect.id, effectId: effect.kind, status: 'unsupported' });
          break;
        }
        const direction =
          node.kind === 'text'
            ? (resolveParagraphTextDirections(node.text, node.direction ?? 'auto')[0] ?? 'ltr')
            : 'ltr';
        const fullBox =
          node.kind === 'text'
            ? textPlateBounds(
                node.text.length * 4,
                5,
                node.align,
                node.background === undefined ? 0 : 1,
                direction,
              )
            : { x: 0, y: 0, width: node.width, height: node.height };
        const box = cropNodeBox(fullBox, node.transform.crop);
        const rectangle =
          effect.kind === 'rectangle-mask'
            ? rectangleMaskGeometry(effect.params, fullBox.width, fullBox.height)
            : undefined;
        const bezier =
          effect.kind === 'bezier-mask'
            ? bezierMaskGeometry(effect.params, fullBox.width, fullBox.height)
            : undefined;
        for (let y = 0; y < height; y++)
          for (let x = 0; x < width; x++) {
            const local = frameToLocalPoint(node.transform, box, {
              x: x + origin.x + 0.5,
              y: y + origin.y + 0.5,
            });
            const index = (y * width + x) * 4 + 3;
            const alpha =
              bezier === undefined
                ? rectangleMaskAlpha(rectangle!, local.x - fullBox.x, local.y - fullBox.y)
                : bezierMaskAlpha(bezier, local.x - fullBox.x, local.y - fullBox.y);
            pixels[index] = Math.round(pixels[index]! * alpha);
          }
        diagnostics.push({ instanceId: effect.id, effectId: effect.kind, status: 'applied' });
        break;
      }
      case 'brightness-contrast': {
        const brightness = (effect.params.brightness ?? 0) * 255;
        const contrast = (effect.params.contrast ?? 0) + 1;
        pixelOp(pixels, (r, g, b) => [
          clamp((r - 128) * contrast + 128 + brightness),
          clamp((g - 128) * contrast + 128 + brightness),
          clamp((b - 128) * contrast + 128 + brightness),
        ]);
        diagnostics.push({ instanceId: effect.id, effectId: effect.kind, status: 'applied' });
        break;
      }
      case 'sepia': {
        const amount = effect.params.amount ?? 0.5;
        pixelOp(pixels, (r, g, b) => {
          const tr = clamp(r * (1 - 0.607 * amount) + g * 0.769 * amount + b * 0.189 * amount);
          const tg = clamp(r * 0.349 * amount + g * (1 - 0.314 * amount) + b * 0.168 * amount);
          const tb = clamp(r * 0.272 * amount + g * 0.534 * amount + b * (1 - 0.869 * amount));
          return [tr, tg, tb];
        });
        diagnostics.push({ instanceId: effect.id, effectId: effect.kind, status: 'applied' });
        break;
      }
      case 'gaussian-blur':
      case 'blur': {
        applyGaussianBlur(pixels, width, height, effect.params.amount);
        diagnostics.push({ instanceId: effect.id, effectId: effect.kind, status: 'applied' });
        break;
      }
      case 'noise':
      case 'grain': {
        const amount = effect.params.amount ?? 0.2;
        const n = Math.round(amount * 255);
        const rawSeed = effect.params.seed ?? 0;
        const seed = Number.isFinite(rawSeed) ? Math.trunc(rawSeed) : 0;
        for (let index = 0; index < pixels.length; index += 4) {
          const pixel = index / 4;
          const x = (pixel % width) + origin.x;
          const y = Math.floor(pixel / width) + origin.y;
          const noise = (hashNoise(seed, x, y) - 0.5) * 2 * n;
          pixels[index] = clamp(pixels[index]! + noise);
          pixels[index + 1] = clamp(pixels[index + 1]! + noise);
          pixels[index + 2] = clamp(pixels[index + 2]! + noise);
        }
        diagnostics.push({ instanceId: effect.id, effectId: effect.kind, status: 'applied' });
        break;
      }
      case 'posterize': {
        const levels = Math.max(2, effect.params.levels ?? 8);
        const factor = 255 / (levels - 1);
        pixelOp(pixels, (r, g, b) => [
          Math.round(Math.round(r / factor) * factor),
          Math.round(Math.round(g / factor) * factor),
          Math.round(Math.round(b / factor) * factor),
        ]);
        diagnostics.push({ instanceId: effect.id, effectId: effect.kind, status: 'applied' });
        break;
      }
      case 'vibrance': {
        const amount = effect.params.amount ?? 0;
        const satFactor = 1 + amount * 0.5;
        pixelOp(pixels, (r, g, b) => {
          const gray = 0.299 * r + 0.587 * g + 0.114 * b;
          return [
            clamp(gray + (r - gray) * satFactor),
            clamp(gray + (g - gray) * satFactor),
            clamp(gray + (b - gray) * satFactor),
          ];
        });
        diagnostics.push({ instanceId: effect.id, effectId: effect.kind, status: 'applied' });
        break;
      }
      case 'hue-saturation': {
        const hueShift = effect.params.hue ?? 0;
        const satAmount = (effect.params.saturation ?? 0) + 1;
        pixelOp(pixels, (r, g, b) => {
          if (satAmount !== 1 || hueShift !== 0) {
            return applyHueSaturation(r, g, b, hueShift, satAmount);
          }
          return [r, g, b];
        });
        diagnostics.push({ instanceId: effect.id, effectId: effect.kind, status: 'applied' });
        break;
      }
      default:
        diagnostics.push({
          instanceId: effect.id,
          effectId: effect.kind,
          status: applyCreativeEffect(pixels, width, height, effect.kind, effect.params, origin)
            ? 'applied'
            : 'unsupported',
        });
    }
  }
  return diagnostics;
}

function pixelOp(
  pixels: Uint8Array,
  fn: (r: number, g: number, b: number) => [number, number, number],
): void {
  for (let i = 0; i < pixels.length; i += 4) {
    const [r, g, b] = fn(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!);
    pixels[i] = r;
    pixels[i + 1] = g;
    pixels[i + 2] = b;
  }
}

function applyHueSaturation(
  r: number,
  g: number,
  b: number,
  hue: number,
  sat: number,
): [number, number, number] {
  const len = Math.sqrt(r * r + g * g + b * b);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  if (chroma === 0) return [clamp(r * sat), clamp(g * sat), clamp(b * sat)];

  let h = 0;
  if (max === r) h = ((g - b) / chroma + 6) % 6;
  else if (max === g) h = (b - r) / chroma + 2;
  else h = (r - g) / chroma + 4;
  h = (h * 60 + hue * 180 + 360) % 360;

  const s = sat !== 1 ? Math.min(1, (chroma / max) * sat + (1 - sat)) : chroma / max;
  const c = max * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = (len / 3) * 1.5 - c;

  let r2 = 0,
    g2 = 0,
    b2 = 0;
  if (h < 60) {
    r2 = c;
    g2 = x;
    b2 = 0;
  } else if (h < 120) {
    r2 = x;
    g2 = c;
    b2 = 0;
  } else if (h < 180) {
    r2 = 0;
    g2 = c;
    b2 = x;
  } else if (h < 240) {
    r2 = 0;
    g2 = x;
    b2 = c;
  } else if (h < 300) {
    r2 = x;
    g2 = 0;
    b2 = c;
  } else {
    r2 = c;
    g2 = 0;
    b2 = x;
  }

  return [clamp(r2 + m), clamp(g2 + m), clamp(b2 + m)];
}

function clamp(v: number): number {
  return Math.round(Math.max(0, Math.min(255, v)));
}

/** Stable per-frame-coordinate noise so CPU renders are repeatable across runs. */
function hashNoise(seed: number, x: number, y: number): number {
  let value = (seed ^ Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca6b)) >>> 0;
  value ^= value >>> 16;
  value = Math.imul(value, 0x7feb352d);
  value ^= value >>> 15;
  value = Math.imul(value, 0x846ca68b);
  value ^= value >>> 16;
  return value / 0x1_0000_0000;
}

const BITMAP: Readonly<Record<string, readonly string[]>> = {
  J: ['011', '001', '001', '101', '010'],
  O: ['010', '101', '101', '101', '010'],
  Y: ['101', '101', '010', '010', '010'],
};

function bitmap(character: string, column: number, row: number): boolean {
  return BITMAP[character]?.[row]?.[column] === '1';
}
