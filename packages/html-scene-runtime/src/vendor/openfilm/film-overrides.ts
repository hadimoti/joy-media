/*
 * MIT License
 *
 * Copyright (c) 2026 OpenFilm contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/**
 * Adapted from OpenFilm commit da6c2f0 (`plugins/cut/src/lib/film-overrides.ts`).
 * Pure functional helpers (`tidy`, `mergeStyle`, `overrideOf`, `nextOverrides`) for updating
 * non-destructive per-layer overrides cleanly without leaving no-op entries behind.
 * 100% browser-safe (zero `node:*` imports).
 */

import type { HtmlSceneDomOverrideV1 } from '@joy-media/project-schema';
import type { FilmOverride } from './overrides.js';

export type OverrideGeometry = Pick<FilmOverride, 't' | 's' | 'r'> & {
  /** Style keys merged in; `null` removes a key. */
  readonly style?: Readonly<Record<string, string | number | null>> | undefined;
  /** Lock / unlock (`false` unlocks). */
  readonly lock?: boolean | undefined;
  /** Replacement text; `null` goes back to the page's own. */
  readonly text?: string | null | undefined;
};

/** Which layer: the CSS selector in the page and which match (none = every match). */
export interface OverrideTarget {
  readonly at: string;
  readonly n?: number | undefined;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10000) / 10000;

/** Normalizes an override entry; returns `null` when it represents a no-op. */
export function tidy(o: FilmOverride): FilmOverride | null {
  const t: readonly [number, number] | undefined =
    o.t && (round2(o.t[0]) !== 0 || round2(o.t[1]) !== 0)
      ? [round2(o.t[0]), round2(o.t[1])]
      : undefined;
  const [sx, sy] = Array.isArray(o.s) ? o.s : [o.s ?? 1, o.s ?? 1];
  const s: number | readonly [number, number] | undefined =
    Math.abs(sx - 1) <= 0.0005 && Math.abs(sy - 1) <= 0.0005
      ? undefined
      : round4(sx) === round4(sy)
        ? round4(sx)
        : [round4(sx), round4(sy)];
  const r = o.r != null && round2(o.r) !== 0 ? round2(o.r) : undefined;
  const style = o.style && Object.keys(o.style).length ? o.style : undefined;
  const lock = o.lock === true;
  const text = typeof o.text === 'string' ? o.text : undefined;
  const runs = o.runs && o.runs.length > 0 ? o.runs : undefined;
  if (!t && s == null && r == null && !style && !lock && text == null && !runs) return null;
  return {
    ...(o.at !== undefined ? { at: o.at } : {}),
    ...(o.n != null ? { n: o.n } : {}),
    ...(t ? { t } : {}),
    ...(s != null ? { s } : {}),
    ...(r != null ? { r } : {}),
    ...(style ? { style } : {}),
    ...(lock ? { lock: true as const } : {}),
    ...(text != null ? { text } : {}),
    ...(runs ? { runs } : {}),
  };
}

/** Merges style patches without dropping previously overridden keys; `null` or `''` removes a key. */
export function mergeStyle(
  prev: FilmOverride['style'],
  patch: OverrideGeometry['style'],
): FilmOverride['style'] {
  if (patch === undefined) return prev;
  const out: Record<string, string | number> = { ...(prev ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value == null || value === '') delete out[key];
    else out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

const sameTarget = (o: FilmOverride, target: OverrideTarget): boolean =>
  (o.n ?? null) === (target.n ?? null) && o.at === target.at;

/** Finds this layer's current override entry (or `null` when absent). */
export function overrideOf(
  all: readonly FilmOverride[] | undefined,
  target: OverrideTarget,
): FilmOverride | null {
  return all?.find((o) => sameTarget(o, target)) ?? null;
}

/**
 * Computes the next overrides array after applying `patch` to `target` (`null` resets target).
 * Returns `null` when no override entries remain.
 */
export function nextOverrides(
  all: readonly FilmOverride[] | undefined,
  target: OverrideTarget,
  patch: OverrideGeometry | null,
): FilmOverride[] | null {
  const rest = (all ?? []).filter((o) => !sameTarget(o, target));
  if (patch) {
    const prev = overrideOf(all, target);
    const { style: stylePatch, lock: lockPatch, text: textPatch, ...geometry } = patch;
    const merged = tidy({
      ...(prev ?? {}),
      ...(lockPatch === undefined ? {} : lockPatch ? { lock: true } : { lock: undefined }),
      ...(textPatch === undefined ? {} : { text: textPatch ?? undefined }),
      at: target.at,
      ...(target.n != null ? { n: target.n } : {}),
      ...geometry,
      style: mergeStyle(prev?.style, stylePatch),
    });
    if (merged) {
      const at = (all ?? []).findIndex((o) => sameTarget(o, target));
      if (at >= 0) rest.splice(Math.min(at, rest.length), 0, merged);
      else rest.push(merged);
    }
  }
  return rest.length ? rest : null;
}

/** Converts a JOY schema `HtmlSceneDomOverrideV1` (0-based `n`) to an OpenFilm `FilmOverride` (1-based `n`). */
export function fromHtmlSceneDomOverride(entry: HtmlSceneDomOverrideV1): FilmOverride {
  const mergedStyle: Record<string, string> = { ...(entry.style ?? {}) };
  if (entry.hidden === true) mergedStyle.display = 'none';
  return {
    at: entry.at,
    ...(entry.n !== undefined ? { n: entry.n + 1 } : {}),
    ...(entry.translatePx !== undefined ? { t: entry.translatePx } : {}),
    ...(entry.scale !== undefined ? { s: entry.scale } : {}),
    ...(entry.rotateDeg !== undefined ? { r: entry.rotateDeg } : {}),
    ...(Object.keys(mergedStyle).length > 0 ? { style: mergedStyle } : {}),
    ...(entry.text !== undefined ? { text: entry.text } : {}),
    ...(entry.runs !== undefined ? { runs: entry.runs } : {}),
    ...(entry.locked === true ? { lock: true } : {}),
  };
}

/** Converts a list of JOY schema `HtmlSceneDomOverrideV1` items to `FilmOverride[]`. */
export function fromHtmlSceneDomOverrides(
  entries: readonly HtmlSceneDomOverrideV1[] | undefined,
): FilmOverride[] {
  if (!entries || entries.length === 0) return [];
  return entries.map(fromHtmlSceneDomOverride);
}
