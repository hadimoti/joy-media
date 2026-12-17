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
 *
 * Adapted from OpenFilm commit da6c2f0 (packages/shared/src/prompt-reference.ts)
 * for strict TypeScript (exactOptionalPropertyTypes, verbatimModuleSyntax) with
 * zero runtime dependencies.
 */

/**
 * The things a message points at (its "pills"), as they are sent and stored.
 *
 * Two things here cross process boundaries:
 *
 *   1. The token. A pill in the text is an invisible token (`\u2063<id>\u2063`), and that string is stored with the
 *      turn, so its shape is a format, not a component's private detail.
 *   2. What a pill keeps so it can be drawn again. See `PromptReference` / `validatePromptReference`.
 *
 * The text sent to the model is not this: the client expands pills into plain words (file paths, "[1: beat 2 0:04]").
 * This is what the person saw in the composer; both are kept.
 */

/** The token mark: `U+2063 INVISIBLE SEPARATOR` on both sides of the id. Nobody types it, and a stray one is invisible. */
export const PROMPT_REFERENCE_MARK = '\u2063';

export function promptReferenceToken(id: string): string {
  return `${PROMPT_REFERENCE_MARK}${id}${PROMPT_REFERENCE_MARK}`;
}

/* A new one each time: a `g` regex remembers where it stopped. */
function tokenPattern(): RegExp {
  return new RegExp(
    `${PROMPT_REFERENCE_MARK}([^${PROMPT_REFERENCE_MARK}]+)${PROMPT_REFERENCE_MARK}`,
    'g',
  );
}

export type PromptTextSegment =
  | { kind: 'text'; value: string }
  | { kind: 'reference'; id: string };

/** Splits tokenized text into alternating text and reference segments (the composer and the chat use the same split). */
export function splitPromptReferenceText(text: string): PromptTextSegment[] {
  const segments: PromptTextSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(tokenPattern())) {
    const at = match.index ?? 0;
    if (at > cursor) segments.push({ kind: 'text', value: text.slice(cursor, at) });
    const refId = match[1];
    if (refId !== undefined) {
      segments.push({ kind: 'reference', id: refId });
    }
    cursor = at + match[0].length;
  }
  if (cursor < text.length) segments.push({ kind: 'text', value: text.slice(cursor) });
  return segments;
}

/** The text without its tokens: what the person actually typed. */
export function stripPromptReferenceTokens(text: string): string {
  return text.replace(tokenPattern(), '');
}

export interface PromptReferenceImageCrop {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PromptReferenceImageStage {
  w: number;
  h: number;
}

/**
 * A thumbnail: `src` is the host's own address; `crop` is the part it points at, in pixels of `stage` (the image
 * shows the whole stage).
 */
export interface PromptReferenceImage {
  src: string;
  crop?: PromptReferenceImageCrop | undefined;
  stage?: PromptReferenceImageStage | undefined;
}

/**
 * What a pill keeps: enough to draw it and to go back to what it points at.
 *
 * `kind` is any string, not an enum: a kind the reader does not know falls back to a generic icon instead of failing.
 */
export interface PromptReference {
  /** The same id as in the text's token. */
  id: string;
  kind: string;
  /** The pill's label (a file name, a beat, a skill's title). */
  label: string;
  /** A short suffix, e.g. a time like 0:12. */
  detail?: string | undefined;
  /**
   * Its mark: a name from the app's marks (`clock`, `video`, `palette`...), or the address of a picture of its plugin's
   * own (`data:` SVG or PNG). None: its kind's mark, else a generic one.
   */
  icon?: string | undefined;
  /** The colour its mark sits on: a CSS colour, or one of the app's colour variables (`var(--clip-video)`). */
  tone?: string | undefined;
  image?: PromptReferenceImage | undefined;
  /** What it points at, in the host's own shape. Stored and returned as is. */
  target?: Record<string, unknown> | undefined;
}

/** Limits for a field kept only for display (the product's own limit is on the expanded text). */
export const PROMPT_DISPLAY_MAX_CHARS = 50_000;
export const PROMPT_DISPLAY_MAX_REFERENCES = 64;

/** A message as it looked in the composer. */
export interface PromptDisplay {
  /** The text with its tokens. */
  text: string;
  /** The pills its tokens point at, in order. A token with no pill is dropped when drawn. */
  references: PromptReference[];
}

export type PromptValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Validates an unknown value against the PromptReference contract (zero-dependency equivalent of promptReferenceSchema). */
export function validatePromptReference(value: unknown): PromptValidationResult<PromptReference> {
  if (!isPlainRecord(value)) {
    return { ok: false, error: 'PromptReference must be an object' };
  }
  const { id, kind, label, detail, icon, tone, image, target } = value;
  if (typeof id !== 'string' || id.length < 1 || id.length > 512) {
    return { ok: false, error: 'PromptReference.id must be a string of length 1..512' };
  }
  if (typeof kind !== 'string' || kind.length < 1 || kind.length > 32) {
    return { ok: false, error: 'PromptReference.kind must be a string of length 1..32' };
  }
  if (typeof label !== 'string' || label.length < 1 || label.length > 200) {
    return { ok: false, error: 'PromptReference.label must be a string of length 1..200' };
  }
  if (detail !== undefined && (typeof detail !== 'string' || detail.length > 64)) {
    return { ok: false, error: 'PromptReference.detail must be a string of length <= 64' };
  }
  if (icon !== undefined && (typeof icon !== 'string' || icon.length < 1 || icon.length > 8192)) {
    return { ok: false, error: 'PromptReference.icon must be a string of length 1..8192' };
  }
  if (tone !== undefined && (typeof tone !== 'string' || tone.length < 1 || tone.length > 64)) {
    return { ok: false, error: 'PromptReference.tone must be a string of length 1..64' };
  }

  let validatedImage: PromptReferenceImage | undefined;
  if (image !== undefined) {
    if (!isPlainRecord(image)) {
      return { ok: false, error: 'PromptReference.image must be an object' };
    }
    const { src, crop, stage } = image;
    if (typeof src !== 'string' || src.length < 1 || src.length > 2048) {
      return { ok: false, error: 'PromptReference.image.src must be a string of length 1..2048' };
    }
    let validatedCrop: PromptReferenceImageCrop | undefined;
    if (crop !== undefined) {
      if (
        !isPlainRecord(crop) ||
        !isFiniteNumber(crop.x) ||
        !isFiniteNumber(crop.y) ||
        !isFiniteNumber(crop.w) ||
        !isFiniteNumber(crop.h)
      ) {
        return { ok: false, error: 'PromptReference.image.crop must have finite x, y, w, h' };
      }
      validatedCrop = { x: crop.x, y: crop.y, w: crop.w, h: crop.h };
    }
    let validatedStage: PromptReferenceImageStage | undefined;
    if (stage !== undefined) {
      if (!isPlainRecord(stage) || !isFiniteNumber(stage.w) || !isFiniteNumber(stage.h)) {
        return { ok: false, error: 'PromptReference.image.stage must have finite w, h' };
      }
      validatedStage = { w: stage.w, h: stage.h };
    }
    validatedImage = {
      src,
      ...(validatedCrop !== undefined ? { crop: validatedCrop } : {}),
      ...(validatedStage !== undefined ? { stage: validatedStage } : {}),
    };
  }

  if (target !== undefined && !isPlainRecord(target)) {
    return { ok: false, error: 'PromptReference.target must be a plain object' };
  }

  return {
    ok: true,
    value: {
      id,
      kind,
      label,
      ...(detail !== undefined ? { detail } : {}),
      ...(icon !== undefined ? { icon } : {}),
      ...(tone !== undefined ? { tone } : {}),
      ...(validatedImage !== undefined ? { image: validatedImage } : {}),
      ...(target !== undefined ? { target } : {}),
    },
  };
}

export function isPromptReference(value: unknown): value is PromptReference {
  return validatePromptReference(value).ok;
}

/** Validates an unknown value against the PromptDisplay contract. */
export function validatePromptDisplay(value: unknown): PromptValidationResult<PromptDisplay> {
  if (!isPlainRecord(value)) {
    return { ok: false, error: 'PromptDisplay must be an object' };
  }
  const { text, references } = value;
  if (typeof text !== 'string' || text.length < 1 || text.length > PROMPT_DISPLAY_MAX_CHARS) {
    return {
      ok: false,
      error: `PromptDisplay.text must be a string of length 1..${PROMPT_DISPLAY_MAX_CHARS}`,
    };
  }
  if (!Array.isArray(references) || references.length > PROMPT_DISPLAY_MAX_REFERENCES) {
    return {
      ok: false,
      error: `PromptDisplay.references must be an array of at most ${PROMPT_DISPLAY_MAX_REFERENCES} items`,
    };
  }
  const validatedRefs: PromptReference[] = [];
  for (let i = 0; i < references.length; i += 1) {
    const check = validatePromptReference(references[i]);
    if (!check.ok) {
      return { ok: false, error: `PromptDisplay.references[${i}]: ${check.error}` };
    }
    validatedRefs.push(check.value);
  }
  return { ok: true, value: { text, references: validatedRefs } };
}

export function isPromptDisplay(value: unknown): value is PromptDisplay {
  return validatePromptDisplay(value).ok;
}

/**
 * The composer view of a message, or undefined when it has no pills (then it equals the sent text).
 *
 * `references` is the sender's whole pool; only the ones still in the text are kept (an undo may have removed one).
 * Over a limit, nothing is kept rather than a partial list: the expanded text still reads whole.
 */
export function buildPromptDisplay(
  text: string,
  references: readonly PromptReference[],
): PromptDisplay | undefined {
  const byId = new Map(references.map((item) => [item.id, item]));
  const used: PromptReference[] = [];
  const seen = new Set<string>();
  for (const segment of splitPromptReferenceText(text)) {
    if (segment.kind === 'text' || seen.has(segment.id)) continue;
    seen.add(segment.id);
    const reference = byId.get(segment.id);
    if (reference) used.push(reference);
  }
  if (!used.length) return undefined;
  if (text.length > PROMPT_DISPLAY_MAX_CHARS) return undefined;
  if (used.length > PROMPT_DISPLAY_MAX_REFERENCES) return undefined;
  return { text, references: used };
}
