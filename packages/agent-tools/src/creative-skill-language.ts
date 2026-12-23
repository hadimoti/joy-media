/**
 * Independent language, direction, alignment, and literal-copy resolution for
 * JoyCode creative skills.
 *
 * Product rules:
 * - English + LTR is ALWAYS the default for new unspecified writing/design,
 *   even when the user's instruction is written in Persian.
 * - Instruction language, output language, base direction, logical alignment,
 *   and literal copy lock are resolved independently per target block/track.
 * - `fa-write` loads ONLY when composing or rewriting Persian prose.
 * - `rtl-layout` loads ONLY when visible text has Persian/RTL script or a
 *   locked Persian quote/run that needs layout/bidi verification.
 * - Original copy (including U+200C ZWNJ, Latin product tokens, and
 *   numbers+units) is never mutated, reversed, or globally normalized.
 */

export type CreativeInstructionLanguage = 'en' | 'fa' | 'other';
export type CreativeOutputLanguage = 'en' | 'fa';
export type CreativeTextDirection = 'ltr' | 'rtl';
export type CreativeLogicalAlignment = 'start' | 'center' | 'end';
export type CreativePhysicalAlignment = 'left' | 'center' | 'right';
export type CreativeLanguageSkillBodyId = 'fa-write' | 'rtl-layout';
export type CreativeLanguageEditMode =
  'compose' | 'rewrite' | 'style' | 'retime' | 'geometry-only' | 'inspect' | 'none';

export interface CreativeLanguageTargetInput {
  readonly id?: string;
  readonly kind?: 'title' | 'caption' | 'lower-third' | 'label' | 'text' | 'track';
  /** Closest-scope explicit target output language. */
  readonly language?: CreativeOutputLanguage;
  /** Existing block/track language when modifying an existing target. */
  readonly trackLanguage?: CreativeOutputLanguage;
  /** Explicit direction override if already declared on the block/track. */
  readonly direction?: CreativeTextDirection;
  readonly logicalAlignment?: CreativeLogicalAlignment;
  readonly content?: string;
  /** True when the copy must be preserved verbatim (quote, transcript, lock). */
  readonly lockedCopy?: boolean;
  /** Explicit hint that an LTR block embeds an inline Persian/RTL run. */
  readonly hasPersianRun?: boolean;
  readonly editMode?: CreativeLanguageEditMode;
}

export interface CreativeLanguageResolutionInput {
  readonly prompt: string;
  readonly targets?: readonly CreativeLanguageTargetInput[];
  readonly projectLanguagePreference?: CreativeOutputLanguage;
  readonly explicitOutputLanguage?: CreativeOutputLanguage;
  readonly editMode?: CreativeLanguageEditMode;
}

export interface ResolvedCreativeTargetLanguage {
  readonly id?: string;
  readonly outputLanguage: CreativeOutputLanguage;
  readonly baseDirection: CreativeTextDirection;
  readonly autoDetectedDirection: CreativeTextDirection;
  readonly directionMismatch: boolean;
  readonly logicalAlignment: CreativeLogicalAlignment;
  readonly physicalAlignment: CreativePhysicalAlignment;
  readonly trackingOverride: 0 | undefined;
  readonly lockedCopy: boolean;
  readonly containsRtlScript: boolean;
  readonly needsPersianWriting: boolean;
  readonly needsRtlLayout: boolean;
  readonly content?: string;
}

export interface CreativeLanguageResolution {
  readonly instructionLanguage: CreativeInstructionLanguage;
  readonly outputLanguage: CreativeOutputLanguage;
  readonly baseDirection: CreativeTextDirection;
  readonly logicalAlignment: CreativeLogicalAlignment;
  readonly physicalAlignment: CreativePhysicalAlignment;
  readonly lockedCopy: boolean;
  readonly negatedTranslation: boolean;
  readonly needsPersianWriting: boolean;
  readonly needsRtlLayout: boolean;
  readonly appShellDirection: 'unchanged';
  readonly requiredSkillBodyIds: readonly CreativeLanguageSkillBodyId[];
  /** Estimated extra UTF-8 guide bytes for Persian/RTL cards (0 on English-only). */
  readonly estimatedExtraGuideBytes: number;
  readonly targets: readonly ResolvedCreativeTargetLanguage[];
}

export interface CopyPreservationReport {
  readonly preserved: boolean;
  readonly issues: readonly string[];
  readonly zwnjCountOriginal: number;
  readonly zwnjCountCandidate: number;
}

/** Matches Astra's measured compact guide sizes in LANGUAGE.md (360B + 142B). */
export const FA_WRITE_ESTIMATED_GUIDE_BYTES = 360;
export const RTL_LAYOUT_ESTIMATED_GUIDE_BYTES = 142;

const RTL_LETTER_RE =
  /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;
const PERSIAN_SPECIFIC_RE = /[\u067e\u0686\u0698\u06af\u06a9\u06cc\u06f0-\u06f9\u200c]/u;
const ARABIC_SCRIPT_RE = /[\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff]/u;
const LATIN_LETTER_RE = /[A-Za-z]/u;
const UNICODE_LETTER_RE = /\p{Letter}/u;
const RTL_DIGIT_RE = /[\u0660-\u0669\u06f0-\u06f9\u{10e60}-\u{10e7f}]/u;
const NON_ASCII_RE = /[^\x20-\x7e]/u;

const QUOTED_SPAN_RE = /"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’|«[^»]*»/gu;
const QUOTED_EXTRACT_RE = /"([^"]*)"|'([^']*)'|“([^”]*)”|‘([^’]*)’|«([^»]*)»/gu;

const NEGATED_TRANSLATION_EN_RE =
  /\b(?:don'?t|do\s+not|never|without|no)\s+(?:translate|rewrite|change|alter|modify)\b/iu;
const NEGATED_TRANSLATION_FA_RE =
  /(?:ترجمه\s*(?:نکن|نش(?:ود|ه)|ننما)|بدون\s*ترجمه|(?:متن|عنوان|تیتر|کپی)(?:ش)?\s*را?\s*(?:عوض|تغییر)\s*نکن|(?:عوض|تغییر)\s*نکن|دست\s*نزن)/u;

const VERBATIM_LOCK_EN_RE =
  /\b(?:keep\s+(?:verbatim|exact|unchanged|as\s+is|the\s+supplied|quotation|quote)|preserve\s+(?:exact|verbatim|copy|text)|do\s+not\s+rewrite|don'?t\s+rewrite)\b/iu;
const VERBATIM_LOCK_FA_RE =
  /(?:عینا|عیناً|بدون\s*تغییر|دست\s*نخورده|همین\s*متن\s*را\s*نگه\s*دار|نقل\s*قول\s*را\s*نگه\s*دار)/u;

const EXPLICIT_EN_OUTPUT_RE =
  /(?:\b(?:in\s+english|english\s+(?:title|headline|caption|subtitle|copy|opening|hook|text|label|lower[\s-]?third|output|version)|write\s+(?:it\s+)?in\s+english)\b|(?:به\s*)?انگلیسی\s*(?:بنویس|باش(?:د|ه)|بذار|بگذار|درست\s*کن|طراحی\s*کن)|به\s*انگلیسی(?:\s|$|[.،؟!])|(?:تیتر|عنوان|زیرنویس|متن)\s*(?:رو|را)?\s*انگلیسی)/iu;

const EXPLICIT_FA_OUTPUT_RE =
  /(?:\b(?:in\s+(?:persian|farsi)|(?:casual|formal|conversational|natural|short|playful)?\s*(?:persian|farsi)\s+(?:title|titles|headline|headlines|opening|hook|caption|captions|subtitle|subtitles|copy|text|lower[\s-]?third|label|narration|voiceover|vo|script|line|card|brief|output|version)|write\s+(?:a\s+|an\s+)?(?:\w+\s+)?(?:persian|farsi)|translate\s+(?:to|into)\s+(?:persian|farsi))\b|به\s*فارسی(?:\s+\S+){0,6}\s*(?:بنویس|ترجمه\s*کن|بگو|بزن|بساز|درست\s*کن|بذار|بگذار|اضافه\s*کن|اصلاح\s*کن|بهبود\s*بده|تغییر\s*بده|ویرایش\s*کن|طراحی\s*کن)|(?:تیتر|عنوان|زیرنویس|متن|شروع|قلاب|کپشن|بریف)(?:\s+\S+){0,4}\s*به\s*فارسی|فارسی\s*(?:بنویس|ترجمه\s*کن|بگو|بزن|بساز|درست\s*کن|بذار|بگذار|اضافه\s*کن|اصلاح\s*کن)|(?:تیتر|عنوان|زیرنویس|متن|شروع|قلاب|کپشن)\s+فارسی(?:\s+\S+){0,6}\s*(?:بنویس|بساز|اضافه\s*کن|درست\s*کن|طراحی\s*کن|بذار|بگذار|اصلاح\s*کن|بهبود\s*بده|تغییر\s*بده|ویرایش\s*کن|بگو)|با\s*لحن\s*فارسی)/iu;

const PERSIAN_EXISTING_REFERENCE_RE =
  /\b(?:retime|move|shift|delay|keep|preserve|inspect|check|style|align)\b[^.!?\n]*\b(?:persian|farsi)\b/iu;

const GEOMETRY_ONLY_EN_RE =
  /\b(?:just\s+move|only\s+move|reposition|nudge|shift\s+position|move\s+(?:it|the\s+title|this))\b/iu;
const TIMING_ONLY_EN_RE =
  /\b(?:retime|delay\s+by|shift\s+(?:timing|earlier|later)|two\s+seconds\s+later|start\s+later)\b/iu;
const TIMING_ONLY_FA_RE =
  /(?:فقط\s*[\d۰-۹]+\s*ثانیه\s*(?:دیرتر|زودتر)|فقط\s*دو\s*ثانیه\s*(?:دیرتر|زودتر)|زمان‌بندی|زمان\s*بندی)/u;
const INSPECT_ONLY_EN_RE =
  /^\s*(?:(?:inspect|examine|describe|check|analyze|analyse|review|summarize|summarise|audit)\s+(?:this|the|my|all)|show(?:\s+me)?\s+(?:the|this|my|all))\b/iu;
const INSPECT_ONLY_FA_RE =
  /(?:^\s*(?:بررسی|بازبینی|چک|نگاه)\s*کن(?=\s|$|[.،؟!])|(?:این\s+)?(?:کلیپ|ویدیو|ویدئو|تایم\s*لاین|پروژه|صحنه|فوتج|فوتیج|صدا|زیرنویس|کپشن|تیتر|عنوان|دوربین(?:ها)?)(?:\s+(?:را|رو))?\s*(?:بررسی|بازبینی|چک|آنالیز|تحلیل|نگاه)\s*کن(?=\s|$|[.،؟!]))/u;
const EDIT_VERB_OVERRIDE_RE =
  /(?:\b(?:add|insert|create|write|make|apply|change|replace|update|edit|set|place|put|trim|split|move|remove|delete|fade|zoom|animate|retime|delay|shift|style|improve|fix|polish|build|assemble|generate)\b|(?:اضافه\s*کن|بنویس|بساز|درست\s*کن|بذار|بگذار|اصلاح\s*کن|تغییر\s*بده|عوض\s*کن|بهبود\s*بده|ویرایش\s*کن|کوتاه\s*کن|حذف\s*کن|جابجا\s*کن|جدا\s*کن|دو\s*تکه\s*کن))/iu;

/** Pure UTF-8 byte length calculation that works identically in Node and browser workers. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Strip quoted literals so intent routing and language detection do not treat
 * quoted copy (e.g. "Title the clip 'Cut to black'" or "In Persian, “کاغذ” means paper.")
 * as imperative user commands.
 */
export function stripQuotedLiterals(text: string): string {
  return text.replace(QUOTED_SPAN_RE, ' ').replace(/\s+/gu, ' ').trim();
}

/** Extract literal strings inside ASCII, typographic, or Persian guillemet quotes. */
export function extractQuotedLiterals(text: string): readonly string[] {
  const results: string[] = [];
  for (const match of text.matchAll(QUOTED_EXTRACT_RE)) {
    const literal = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5];
    if (literal !== undefined && literal.length > 0) results.push(literal);
  }
  return Object.freeze(results);
}

/**
 * Normalize text on a disposable search/routing copy ONLY.
 * Never apply this to user copy, captions, titles, or model outputs.
 */
export function normalizeForIntentSearch(input: string): string {
  return input
    .replace(/\u0643/gu, '\u06a9') // Arabic kaf -> Persian kaf
    .replace(/[\u064a\u0649]/gu, '\u06cc') // Arabic yeh -> Persian yeh
    .replace(/[\u06f0-\u06f9]/gu, (ch) => String(ch.charCodeAt(0) - 0x06f0))
    .replace(/[\u0660-\u0669]/gu, (ch) => String(ch.charCodeAt(0) - 0x0660))
    .replace(/\u200c/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();
}

/** Returns true when the text contains any RTL letter or RTL/Persian digit. */
export function containsRtlScript(text: string): boolean {
  return RTL_LETTER_RE.test(text) || RTL_DIGIT_RE.test(text);
}

/**
 * First-strong direction detector matching `packages/render-ir/src/text-layout.ts`.
 * Note that "JOY Media 1.2.2 را باز کن." auto-detects as 'ltr' because 'J' is the
 * first strong letter, which is why explicit per-block direction is mandatory.
 */
export function detectFirstStrongDirection(
  text: string,
  requested: 'ltr' | 'rtl' | 'auto' = 'auto',
): CreativeTextDirection {
  if (requested !== 'auto') return requested;
  let hasRtlDigit = false;
  for (const character of text) {
    if (UNICODE_LETTER_RE.test(character)) {
      if (RTL_LETTER_RE.test(character)) return 'rtl';
      return 'ltr';
    }
    if (RTL_DIGIT_RE.test(character)) hasRtlDigit = true;
  }
  return hasRtlDigit ? 'rtl' : 'ltr';
}

export function resolveLogicalAlignment(
  align: CreativeLogicalAlignment,
  direction: CreativeTextDirection,
): CreativePhysicalAlignment {
  if (align === 'center') return 'center';
  if (align === 'start') return direction === 'rtl' ? 'right' : 'left';
  return direction === 'rtl' ? 'left' : 'right';
}

/** Detect the language of the user's instruction independently of output language. */
export function detectInstructionLanguage(prompt: string): CreativeInstructionLanguage {
  const unquoted = stripQuotedLiterals(prompt);
  const sample = unquoted.length > 0 ? unquoted : prompt;
  if (PERSIAN_SPECIFIC_RE.test(sample) || ARABIC_SCRIPT_RE.test(sample)) {
    return 'fa';
  }
  if (LATIN_LETTER_RE.test(sample)) {
    return 'en';
  }
  return 'other';
}

/** Detect whether the user explicitly negated translation or copy rewriting. */
export function hasNegatedTranslation(prompt: string): boolean {
  const unquoted = stripQuotedLiterals(prompt);
  const normalized = normalizeForIntentSearch(unquoted);
  return NEGATED_TRANSLATION_EN_RE.test(unquoted) || NEGATED_TRANSLATION_FA_RE.test(normalized);
}

/**
 * Return the original literal string untouched. Exists as an explicit boundary
 * helper so callers signal verbatim preservation of ZWNJ, Latin tokens, and units.
 */
export function preserveLiteralCopy(input: string): string {
  return input;
}

/**
 * Inspect whether candidate copy preserved ZWNJ (\u200c), Latin product tokens
 * (e.g. `JOY Media 1.2.2`), numbers+units (`۱۲٫۵٪`, `4K • 30 fps`), and did not
 * reverse the string.
 */
export function inspectCopyPreservation(
  original: string,
  candidate: string,
): CopyPreservationReport {
  const issues: string[] = [];
  const zwnjCountOriginal = (original.match(/\u200c/gu) ?? []).length;
  const zwnjCountCandidate = (candidate.match(/\u200c/gu) ?? []).length;

  if (zwnjCountOriginal > 0 && zwnjCountCandidate < zwnjCountOriginal) {
    issues.push('zwnj-dropped');
  }

  const originalChars = Array.from(original);
  if (originalChars.length >= 3 && candidate === [...originalChars].reverse().join('')) {
    issues.push('string-reversed');
  }

  const latinTokens = original.match(/[A-Za-z][A-Za-z0-9._-]*(?:\s+[A-Za-z0-9._-]+)*/gu) ?? [];
  for (const token of latinTokens) {
    const trimmed = token.trim();
    if (trimmed.length >= 2 && !candidate.includes(trimmed)) {
      issues.push(`missing-latin-token:${trimmed}`);
    }
  }

  const numericUnitTokens =
    original.match(
      /(?:[\d۰-۹]+(?:[.,٫][\d۰-۹]+)?\s*(?:%|٪|fps|Hz|kHz|dB|LUFS|px|ms|s|K)\b|[\d۰-۹]+(?:[.,٫][\d۰-۹]+)?[%٪])/gu,
    ) ?? [];
  for (const token of numericUnitTokens) {
    if (!candidate.includes(token)) {
      issues.push(`altered-number-unit:${token}`);
    }
  }

  return Object.freeze({
    preserved: issues.length === 0,
    issues: Object.freeze(issues),
    zwnjCountOriginal,
    zwnjCountCandidate,
  });
}

/**
 * Deterministic, collision-resistant slug builder for creative briefs.
 * Never collapses distinct Persian briefs (e.g. "چراغ مطالعه" vs "چاپ دستی")
 * to the same "subject-film" fallback slug: appends a deterministic 8-hex-char
 * FNV-1a hash of the UTF-8 input whenever non-ASCII characters are present.
 */
export function createSafeBriefSlug(input: string): string {
  const normalized = input.normalize('NFC').trim();
  if (normalized.length === 0) return 'brief-00000000';

  const asciiBase = normalized
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40)
    .replace(/-+$/gu, '');

  const hasNonAscii = NON_ASCII_RE.test(normalized);
  if (!hasNonAscii && asciiBase.length > 0) {
    return asciiBase;
  }

  const hashHex = fnv1a32Utf8Hex(normalized);
  if (asciiBase.length > 0) {
    return `${asciiBase}-${hashHex}`;
  }
  return `brief-${hashHex}`;
}

/**
 * Resolve instruction language, per-target output language, base direction,
 * logical alignment, locked copy status, and exact Persian/RTL guide loading.
 */
export function resolveCreativeLanguage(
  input: CreativeLanguageResolutionInput,
): CreativeLanguageResolution {
  const instructionLanguage = detectInstructionLanguage(input.prompt);
  const unquoted = stripQuotedLiterals(input.prompt);
  const normalizedUnquoted = normalizeForIntentSearch(unquoted);
  const quotedLiterals = extractQuotedLiterals(input.prompt);
  const negatedTranslation = hasNegatedTranslation(input.prompt);

  const explicitEnRequested =
    input.explicitOutputLanguage === 'en' || EXPLICIT_EN_OUTPUT_RE.test(unquoted);
  const hasExplicitFaPattern =
    input.explicitOutputLanguage === 'fa' ||
    ((EXPLICIT_FA_OUTPUT_RE.test(unquoted) || EXPLICIT_FA_OUTPUT_RE.test(normalizedUnquoted)) &&
      !PERSIAN_EXISTING_REFERENCE_RE.test(unquoted));
  const isSplitBilingualRequest =
    explicitEnRequested && hasExplicitFaPattern && !negatedTranslation;
  const explicitFaRequested =
    (!explicitEnRequested || isSplitBilingualRequest) &&
    !negatedTranslation &&
    hasExplicitFaPattern;

  const promptLocksCopy =
    negatedTranslation ||
    VERBATIM_LOCK_EN_RE.test(unquoted) ||
    VERBATIM_LOCK_FA_RE.test(normalizedUnquoted) ||
    /\bkeep\b/iu.test(unquoted);

  const inferredEditMode: CreativeLanguageEditMode =
    input.editMode ?? inferEditModeFromPrompt(unquoted, normalizedUnquoted);

  // When targets are explicitly provided (including an empty array for non-text edits like trims),
  // resolve each block/track independently.
  if (input.targets !== undefined) {
    const resolvedTargets = input.targets.map((target) =>
      resolveSingleTarget(target, {
        explicitEnRequested,
        explicitFaRequested,
        ...(input.projectLanguagePreference === undefined
          ? {}
          : { projectLanguagePreference: input.projectLanguagePreference }),
        promptLocksCopy,
        defaultEditMode: inferredEditMode,
      }),
    );

    const needsPersianWriting = resolvedTargets.some((t) => t.needsPersianWriting);
    const needsRtlLayout = resolvedTargets.some((t) => t.needsRtlLayout);
    const primary = resolvedTargets[0];
    const outputLanguage: CreativeOutputLanguage =
      primary?.outputLanguage ??
      (explicitEnRequested
        ? 'en'
        : explicitFaRequested
          ? 'fa'
          : (input.projectLanguagePreference ?? 'en'));
    const baseDirection: CreativeTextDirection =
      primary?.baseDirection ?? (outputLanguage === 'fa' ? 'rtl' : 'ltr');
    const logicalAlignment: CreativeLogicalAlignment = primary?.logicalAlignment ?? 'start';
    const lockedCopy =
      resolvedTargets.length > 0 ? resolvedTargets.every((t) => t.lockedCopy) : promptLocksCopy;

    return buildResolution({
      instructionLanguage,
      outputLanguage,
      baseDirection,
      logicalAlignment,
      lockedCopy,
      negatedTranslation,
      needsPersianWriting,
      needsRtlLayout,
      targets: resolvedTargets,
    });
  }

  // Prompt-only resolution (no target blocks supplied yet).
  const quotedHasRtl = quotedLiterals.some((literal) => containsRtlScript(literal));
  const referencesExistingPersianCue =
    PERSIAN_EXISTING_REFERENCE_RE.test(unquoted) ||
    (quotedHasRtl && /\b(?:retime|caption|cue|subtitle)\b/iu.test(unquoted));

  let outputLanguage: CreativeOutputLanguage;
  if (explicitEnRequested) {
    outputLanguage = 'en';
  } else if (explicitFaRequested) {
    outputLanguage = 'fa';
  } else if (referencesExistingPersianCue && !explicitEnRequested) {
    outputLanguage = 'fa';
  } else if (input.projectLanguagePreference !== undefined && inferredEditMode !== 'inspect') {
    outputLanguage = input.projectLanguagePreference;
  } else {
    // English is ALWAYS the default for new writing/design, even on Persian instructions.
    outputLanguage = 'en';
  }

  const lockedCopy = promptLocksCopy || (quotedHasRtl && !explicitFaRequested);
  const isNonTextOrGeometry =
    inferredEditMode === 'inspect' ||
    inferredEditMode === 'geometry-only' ||
    inferredEditMode === 'none';

  const baseDirection: CreativeTextDirection = outputLanguage === 'fa' ? 'rtl' : 'ltr';

  const needsPersianWriting =
    !isNonTextOrGeometry &&
    inferredEditMode !== 'retime' &&
    inferredEditMode !== 'style' &&
    (outputLanguage === 'fa' || isSplitBilingualRequest) &&
    !lockedCopy;

  const needsRtlLayout =
    !isNonTextOrGeometry &&
    (outputLanguage === 'fa' || isSplitBilingualRequest || quotedHasRtl) &&
    !(inferredEditMode === 'retime' && !quotedHasRtl && negatedTranslation);

  const syntheticContent = quotedLiterals[0];
  const syntheticTargets: readonly ResolvedCreativeTargetLanguage[] =
    syntheticContent !== undefined
      ? [
          {
            outputLanguage,
            baseDirection,
            autoDetectedDirection: detectFirstStrongDirection(syntheticContent),
            directionMismatch: detectFirstStrongDirection(syntheticContent) !== baseDirection,
            logicalAlignment: 'start',
            physicalAlignment: resolveLogicalAlignment('start', baseDirection),
            trackingOverride: outputLanguage === 'fa' || quotedHasRtl ? 0 : undefined,
            lockedCopy,
            containsRtlScript: quotedHasRtl,
            needsPersianWriting,
            needsRtlLayout,
            content: preserveLiteralCopy(syntheticContent),
          },
        ]
      : [];

  return buildResolution({
    instructionLanguage,
    outputLanguage,
    baseDirection,
    logicalAlignment: 'start',
    lockedCopy,
    negatedTranslation,
    needsPersianWriting,
    needsRtlLayout,
    targets: syntheticTargets,
  });
}

function inferEditModeFromPrompt(
  unquoted: string,
  normalizedUnquoted: string,
): CreativeLanguageEditMode {
  if (
    (INSPECT_ONLY_EN_RE.test(unquoted) || INSPECT_ONLY_FA_RE.test(normalizedUnquoted)) &&
    !EDIT_VERB_OVERRIDE_RE.test(unquoted) &&
    !EDIT_VERB_OVERRIDE_RE.test(normalizedUnquoted)
  ) {
    return 'inspect';
  }
  if (GEOMETRY_ONLY_EN_RE.test(unquoted)) {
    return 'geometry-only';
  }
  if (TIMING_ONLY_EN_RE.test(unquoted) || TIMING_ONLY_FA_RE.test(normalizedUnquoted)) {
    return 'retime';
  }
  return 'compose';
}

function resolveSingleTarget(
  target: CreativeLanguageTargetInput,
  context: {
    readonly explicitEnRequested: boolean;
    readonly explicitFaRequested: boolean;
    readonly projectLanguagePreference?: CreativeOutputLanguage;
    readonly promptLocksCopy: boolean;
    readonly defaultEditMode: CreativeLanguageEditMode;
  },
): ResolvedCreativeTargetLanguage {
  const editMode = target.editMode ?? context.defaultEditMode;
  const content = target.content === undefined ? undefined : preserveLiteralCopy(target.content);
  const hasRtlInContent =
    target.hasPersianRun === true || (content !== undefined && containsRtlScript(content));

  // Scope precedence: target.language > explicit prompt request > target.trackLanguage > project preference > 'en'
  const outputLanguage: CreativeOutputLanguage =
    target.language ??
    (context.explicitEnRequested
      ? 'en'
      : context.explicitFaRequested
        ? 'fa'
        : (target.trackLanguage ?? context.projectLanguagePreference ?? 'en'));

  const baseDirection: CreativeTextDirection =
    target.direction ?? (outputLanguage === 'fa' ? 'rtl' : 'ltr');
  const autoDetectedDirection =
    content !== undefined ? detectFirstStrongDirection(content) : baseDirection;
  const logicalAlignment: CreativeLogicalAlignment = target.logicalAlignment ?? 'start';
  const physicalAlignment = resolveLogicalAlignment(logicalAlignment, baseDirection);
  const lockedCopy = target.lockedCopy ?? context.promptLocksCopy;

  const isNonTextOrGeometry =
    editMode === 'inspect' || editMode === 'geometry-only' || editMode === 'none';

  const needsPersianWriting =
    !isNonTextOrGeometry &&
    editMode !== 'retime' &&
    editMode !== 'style' &&
    outputLanguage === 'fa' &&
    !lockedCopy;

  const needsRtlLayout = !isNonTextOrGeometry && (outputLanguage === 'fa' || hasRtlInContent);

  return Object.freeze({
    ...(target.id === undefined ? {} : { id: target.id }),
    outputLanguage,
    baseDirection,
    autoDetectedDirection,
    directionMismatch: autoDetectedDirection !== baseDirection,
    logicalAlignment,
    physicalAlignment,
    trackingOverride: outputLanguage === 'fa' || hasRtlInContent ? 0 : undefined,
    lockedCopy,
    containsRtlScript: hasRtlInContent,
    needsPersianWriting,
    needsRtlLayout,
    ...(content === undefined ? {} : { content }),
  });
}

function buildResolution(input: {
  readonly instructionLanguage: CreativeInstructionLanguage;
  readonly outputLanguage: CreativeOutputLanguage;
  readonly baseDirection: CreativeTextDirection;
  readonly logicalAlignment: CreativeLogicalAlignment;
  readonly lockedCopy: boolean;
  readonly negatedTranslation: boolean;
  readonly needsPersianWriting: boolean;
  readonly needsRtlLayout: boolean;
  readonly targets: readonly ResolvedCreativeTargetLanguage[];
}): CreativeLanguageResolution {
  const requiredSkillBodyIds: CreativeLanguageSkillBodyId[] = [];
  if (input.needsPersianWriting) requiredSkillBodyIds.push('fa-write');
  if (input.needsRtlLayout) requiredSkillBodyIds.push('rtl-layout');

  const estimatedExtraGuideBytes =
    (input.needsPersianWriting ? FA_WRITE_ESTIMATED_GUIDE_BYTES : 0) +
    (input.needsRtlLayout ? RTL_LAYOUT_ESTIMATED_GUIDE_BYTES : 0);

  return Object.freeze({
    instructionLanguage: input.instructionLanguage,
    outputLanguage: input.outputLanguage,
    baseDirection: input.baseDirection,
    logicalAlignment: input.logicalAlignment,
    physicalAlignment: resolveLogicalAlignment(input.logicalAlignment, input.baseDirection),
    lockedCopy: input.lockedCopy,
    negatedTranslation: input.negatedTranslation,
    needsPersianWriting: input.needsPersianWriting,
    needsRtlLayout: input.needsRtlLayout,
    appShellDirection: 'unchanged' as const,
    requiredSkillBodyIds: Object.freeze(requiredSkillBodyIds),
    estimatedExtraGuideBytes,
    targets: Object.freeze(input.targets),
  });
}

/** Pure 32-bit FNV-1a over UTF-8 bytes, formatted as 8 lowercase hex characters. */
function fnv1a32Utf8Hex(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (cp < 0x80) {
      hash = fnv1aStep(hash, cp);
    } else if (cp < 0x800) {
      hash = fnv1aStep(hash, 0xc0 | (cp >> 6));
      hash = fnv1aStep(hash, 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      hash = fnv1aStep(hash, 0xe0 | (cp >> 12));
      hash = fnv1aStep(hash, 0x80 | ((cp >> 6) & 0x3f));
      hash = fnv1aStep(hash, 0x80 | (cp & 0x3f));
    } else {
      hash = fnv1aStep(hash, 0xf0 | (cp >> 18));
      hash = fnv1aStep(hash, 0x80 | ((cp >> 12) & 0x3f));
      hash = fnv1aStep(hash, 0x80 | ((cp >> 6) & 0x3f));
      hash = fnv1aStep(hash, 0x80 | (cp & 0x3f));
    }
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function fnv1aStep(hash: number, byte: number): number {
  return Math.imul(hash ^ byte, 0x01000193) >>> 0;
}
