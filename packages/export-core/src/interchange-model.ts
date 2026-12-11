/**
 * Canonical rational timeline interchange model, strict bounded XML parser,
 * exact BigInt rational timebase conversions, and structured fidelity/loss reports.
 *
 * Shared across FCPXML 1.10+ (`OF-105`), Premiere/Resolve XMEML (`OF-106`),
 * OpenTimelineIO (`.otio`/`.otioz`), and CapCut/Jianying Pro drafts (`OF-108`/`OF-109`).
 */

export type InterchangeFormatId =
  'fcpxml-1.10' | 'xmeml-4' | 'xmeml-5' | 'otio' | 'otioz' | 'capcut' | 'jianying';

export interface InterchangeRational {
  readonly numerator: number;
  readonly denominator: number;
}

export type InterchangeIssueSeverity = 'info' | 'loss' | 'error';

export interface InterchangeIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly severity?: InterchangeIssueSeverity;
  readonly effectName?: string;
  readonly assetId?: string;
  readonly referenceName?: string;
  readonly relinkHint?: string;
}

export interface InterchangeFidelityCounts {
  readonly tracks: number;
  readonly clips: number;
  readonly titles: number;
  readonly markers: number;
  readonly unsupportedEffects: number;
  readonly unresolvedMedia: number;
}

export interface InterchangeFidelityReport {
  readonly format: InterchangeFormatId;
  readonly direction: 'export' | 'import';
  readonly lossless: boolean;
  readonly counts: InterchangeFidelityCounts;
  readonly losses: readonly InterchangeIssue[];
  readonly knownOmissions: readonly string[];
}

export interface InterchangeTransform {
  /** Pixel offset from canvas center (+x right). */
  readonly x: number;
  /** Pixel offset from canvas center (+y down). */
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotationDeg: number;
  readonly anchorX?: number;
  readonly anchorY?: number;
  readonly opacity?: number;
}

export interface InterchangeMarker {
  readonly id: string;
  readonly timeUs: number;
  readonly durationUs?: number;
  readonly label: string;
  readonly note?: string;
  readonly color?: string;
  readonly kind?: 'marker' | 'chapter';
}

export interface InterchangeMediaAsset {
  readonly id: string;
  readonly kind: 'video' | 'audio' | 'image';
  readonly name: string;
  readonly relativePath?: string;
  /** Untrusted external path or URL retained strictly as a relink hint. */
  readonly relinkHint?: string;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly width?: number;
  readonly height?: number;
  readonly durationUs?: number;
  readonly frameRate?: InterchangeRational;
  readonly hasVideo?: boolean;
  readonly hasAudio?: boolean;
}

export interface InterchangeTitleStyle {
  readonly text: string;
  readonly fontFamily?: string;
  readonly fontSizePx?: number;
  readonly color?: string;
  readonly direction?: 'ltr' | 'rtl' | 'auto';
  readonly align?: 'start' | 'center' | 'end';
  readonly bold?: boolean;
  readonly italic?: boolean;
}

export interface InterchangeUnsupportedEffect {
  readonly name: string;
  readonly effectId?: string;
  readonly category: string;
}

export interface InterchangeTimelineClip {
  readonly id: string;
  readonly kind: 'video' | 'audio' | 'image' | 'title';
  readonly name: string;
  readonly assetId?: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly sourceInUs: number;
  readonly lane?: number;
  readonly role?: string;
  /** Linear amplitude gain (`1` = 0 dB, `0` = muted, `0.25` = -12.04 dB, `2` = +6.02 dB). */
  readonly gain?: number;
  /** Decibel gain representation when explicitly authored. */
  readonly gainDb?: number;
  readonly pan?: number;
  readonly mute?: boolean;
  readonly enabled?: boolean;
  readonly playbackRate?: number;
  readonly reversed?: boolean;
  readonly transform?: InterchangeTransform;
  readonly title?: InterchangeTitleStyle;
  /** Clip-local markers measured in microseconds [0, clip.durationUs] relative to the clip's trimmed start. */
  readonly markers?: readonly InterchangeMarker[];
  readonly unsupportedEffects?: readonly InterchangeUnsupportedEffect[];
}

export interface InterchangeTimelineTrack {
  readonly id: string;
  readonly kind: 'video' | 'audio' | 'title';
  readonly name: string;
  readonly order: number;
  readonly lane?: number;
  readonly role?: string;
  readonly enabled: boolean;
  readonly locked: boolean;
  readonly muted?: boolean;
  readonly clips: readonly InterchangeTimelineClip[];
}

export interface InterchangeTimelineDocument {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly frameRate: InterchangeRational;
  readonly durationUs: number;
  readonly tcStartUs?: number;
  readonly dropFrame?: boolean;
  readonly assets: readonly InterchangeMediaAsset[];
  readonly tracks: readonly InterchangeTimelineTrack[];
  /** Timeline-global markers measured in microseconds [0, durationUs] relative to timeline start 0. */
  readonly markers: readonly InterchangeMarker[];
  readonly unsupportedEffects?: readonly {
    readonly name: string;
    readonly path: string;
    readonly reason: string;
  }[];
}

export interface XmlElement {
  readonly tag: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly XmlElement[];
  readonly text: string;
}

const US_PER_SEC = 1_000_000n;
const MAX_XML_BYTES = 16 * 1024 * 1024;
const MAX_XML_DEPTH = 64;
const MAX_XML_NODES = 200_000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validate and normalize a bundled draft media path strictly inside `./media/...` with no traversal segments. */
export function normalizeBundledMediaPath(rawPath: string): string | undefined {
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) return undefined;
  const trimmed = rawPath.startsWith('./') ? rawPath.slice(2) : rawPath;
  if (!trimmed.startsWith('media/')) return undefined;
  const sub = trimmed.slice('media/'.length);
  if (!sub || sub.endsWith('/')) return undefined;
  const segments = sub.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes(':'))) {
    return undefined;
  }
  return `./media/${segments.join('/')}`;
}

export function isValidXmlText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    // XML 1.0 legal scalar characters.
    // eslint-disable-next-line no-control-regex
    !/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(value)
  );
}

export function escapeXml(value: string): string {
  return value.replace(
    /[&<>"'\t\n\r]/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&apos;',
        '\t': '&#9;',
        '\n': '&#10;',
        '\r': '&#13;',
      })[char]!,
  );
}

export function escapeXmlBody(value: string): string {
  return value.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]!);
}

export function gcdBig(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const r = x % y;
    x = y;
    y = r;
  }
  return x === 0n ? 1n : x;
}

export function isValidRationalRate(rate: unknown): rate is InterchangeRational {
  if (!isRecord(rate)) return false;
  const num = rate.numerator;
  const den = rate.denominator;
  return (
    typeof num === 'number' &&
    typeof den === 'number' &&
    Number.isSafeInteger(num) &&
    Number.isSafeInteger(den) &&
    num > 0 &&
    den > 0 &&
    num <= 1_000_000_000 &&
    den <= 1_000_000_000
  );
}

export function reduceRational(numerator: bigint, denominator: bigint): InterchangeRational {
  if (denominator <= 0n || numerator <= 0n) {
    throw new RangeError('Rational frame rate terms must be positive.');
  }
  const g = gcdBig(numerator, denominator);
  const n = numerator / g;
  const d = denominator / g;
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || d > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Rational rate exceeds safe integer range.');
  }
  return { numerator: Number(n), denominator: Number(d) };
}

export function exactFrameIndex(us: number, rate: InterchangeRational): bigint | undefined {
  if (!Number.isSafeInteger(us) || us < 0) return undefined;
  const num = BigInt(rate.numerator);
  const step = US_PER_SEC * BigInt(rate.denominator);
  const frame = (BigInt(us) * num + step / 2n) / step;
  return (frame * step + num / 2n) / num === BigInt(us) ? frame : undefined;
}

export function rationalToUs(
  numerator: bigint,
  denominator: bigint,
): {
  readonly us: number;
  readonly rounded: boolean;
} {
  if (denominator <= 0n) throw new RangeError('Rational time denominator must be positive.');
  const negative = numerator < 0n;
  const absNum = negative ? -numerator : numerator;
  const scaled = absNum * US_PER_SEC;
  const rounded = scaled % denominator !== 0n;
  const absUs = (scaled + denominator / 2n) / denominator;
  if (absUs > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Time exceeds safe integer microseconds.');
  }
  const signed = negative ? -Number(absUs) : Number(absUs);
  return { us: signed, rounded };
}

export function usToFcpxmlTime(us: number, rate?: InterchangeRational): string {
  if (!Number.isSafeInteger(us)) throw new RangeError('Microsecond time must be a safe integer.');
  if (us === 0) return '0s';
  if (rate !== undefined && us >= 0) {
    const frame = exactFrameIndex(us, rate);
    if (frame !== undefined) {
      const n = frame * BigInt(rate.denominator);
      const d = BigInt(rate.numerator);
      const g = gcdBig(n, d);
      return `${n / g}/${d / g}s`;
    }
  }
  const bigUs = BigInt(us);
  const g = gcdBig(bigUs < 0n ? -bigUs : bigUs, US_PER_SEC);
  return `${bigUs / g}/${US_PER_SEC / g}s`;
}

export function parseFcpxmlTime(raw: string): {
  readonly numerator: bigint;
  readonly denominator: bigint;
  readonly us: number;
  readonly rounded: boolean;
} {
  const trimmed = raw.trim();
  const fracMatch = /^(-?\d+)\/(\d+)s$/u.exec(trimmed);
  if (fracMatch !== null) {
    const num = BigInt(fracMatch[1]!);
    const den = BigInt(fracMatch[2]!);
    if (den <= 0n) throw new RangeError(`Invalid FCPXML time denominator in "${raw}".`);
    const { us, rounded } = rationalToUs(num, den);
    return { numerator: num, denominator: den, us, rounded };
  }
  const decMatch = /^(-?\d+(?:\.\d+)?)s$/u.exec(trimmed);
  if (decMatch !== null) {
    const body = decMatch[1]!;
    const negative = body.startsWith('-');
    const unsigned = negative ? body.slice(1) : body;
    const [wholePart, fracPart = ''] = unsigned.split('.');
    if (fracPart.length > 12) {
      const parsed = Number(body);
      if (!Number.isFinite(parsed)) throw new RangeError(`Invalid FCPXML time "${raw}".`);
      const us = Math.round(parsed * 1_000_000);
      return { numerator: BigInt(us), denominator: US_PER_SEC, us, rounded: true };
    }
    const scale = 10n ** BigInt(fracPart.length);
    const digits = BigInt((wholePart || '0') + fracPart);
    const num = negative ? -digits : digits;
    const g = gcdBig(num < 0n ? -num : num, scale);
    const reducedNum = num / g;
    const reducedDen = scale / g;
    const { us, rounded } = rationalToUs(reducedNum, reducedDen);
    return { numerator: reducedNum, denominator: reducedDen, us, rounded };
  }
  throw new RangeError(`Unsupported FCPXML time string "${raw}".`);
}

export function usToFrames(
  us: number,
  rate: InterchangeRational,
): {
  readonly frames: number;
  readonly rounded: boolean;
} {
  if (!Number.isSafeInteger(us) || us < 0) {
    throw new RangeError(`Microsecond value must be a non-negative safe integer, got ${us}`);
  }
  const num = BigInt(rate.numerator);
  const step = US_PER_SEC * BigInt(rate.denominator);
  const framesBig = (BigInt(us) * num + step / 2n) / step;
  if (framesBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Frame count exceeds safe integer precision.');
  }
  const roundTripUs = (framesBig * step + num / 2n) / num;
  return {
    frames: Number(framesBig),
    rounded: roundTripUs !== BigInt(us),
  };
}

export function framesToUs(
  frames: number,
  rate: InterchangeRational,
): {
  readonly us: number;
  readonly rounded: boolean;
} {
  if (!Number.isSafeInteger(frames) || frames < 0) {
    throw new RangeError(`Frame count must be a non-negative safe integer, got ${frames}`);
  }
  return rationalToUs(BigInt(frames) * BigInt(rate.denominator), BigInt(rate.numerator));
}

export function linearGainToDb(gain: number): number {
  if (!Number.isFinite(gain) || gain <= 0) return -96;
  const db = 20 * Math.log10(gain);
  return Math.max(-96, Math.round(db * 1000) / 1000);
}

export function dbToLinearGain(db: number): number {
  if (!Number.isFinite(db) || db <= -96) return 0;
  const linear = 10 ** (db / 20);
  return Math.round(linear * 1_000_000) / 1_000_000;
}

export function resolveEffectiveGain(
  clip: Pick<InterchangeTimelineClip, 'gain' | 'gainDb' | 'mute'>,
): {
  readonly linear: number;
  readonly db: number;
} {
  if (clip.mute === true) return { linear: 0, db: -96 };
  if (clip.gainDb !== undefined && Number.isFinite(clip.gainDb)) {
    return { linear: dbToLinearGain(clip.gainDb), db: clip.gainDb };
  }
  if (clip.gain !== undefined && Number.isFinite(clip.gain)) {
    const clamped = Math.max(0, clip.gain);
    return { linear: clamped, db: linearGainToDb(clamped) };
  }
  return { linear: 1, db: 0 };
}

export function buildFidelityReport(
  format: InterchangeFormatId,
  direction: 'export' | 'import',
  doc: InterchangeTimelineDocument,
  losses: readonly InterchangeIssue[],
  knownOmissions: readonly string[] = [],
): InterchangeFidelityReport {
  let clips = 0;
  let titles = 0;
  let clipMarkers = 0;
  let unsupportedEffects = doc.unsupportedEffects?.length ?? 0;
  for (const track of doc.tracks) {
    for (const clip of track.clips) {
      clips += 1;
      if (clip.kind === 'title') titles += 1;
      clipMarkers += clip.markers?.length ?? 0;
      unsupportedEffects += clip.unsupportedEffects?.length ?? 0;
    }
  }
  const unresolvedMedia = losses.filter(
    (issue) => issue.code === 'media-unresolved' || issue.code === 'reference-identity-unverified',
  ).length;
  return {
    format,
    direction,
    lossless: losses.length === 0,
    counts: {
      tracks: doc.tracks.length,
      clips,
      titles,
      markers: doc.markers.length + clipMarkers,
      unsupportedEffects,
      unresolvedMedia,
    },
    losses,
    knownOmissions,
  };
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_full, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        const codePoint = entity.startsWith('#x')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        if (
          !Number.isSafeInteger(codePoint) ||
          codePoint <= 0 ||
          codePoint > 0x10ffff ||
          (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          throw new Error(`Invalid XML numeric character reference "&${entity};".`);
        }
        return String.fromCodePoint(codePoint);
      }
    }
  });
}

/** Strict bounded XML 1.0 parser with zero external dependencies and XXE rejection. */
export function parseXmlDocument(xml: string, maxBytes = MAX_XML_BYTES): XmlElement {
  if (typeof xml !== 'string' || xml.length === 0) {
    throw new Error('Expected non-empty XML input.');
  }
  if (Buffer.byteLength(xml, 'utf8') > maxBytes) {
    throw new Error('XML input exceeds maximum supported byte size.');
  }
  // eslint-disable-next-line no-control-regex
  if (/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(xml)) {
    throw new Error('XML input contains illegal XML 1.0 control or surrogate characters.');
  }
  // Strip UTF-8 BOM if present.
  const src = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  const len = src.length;
  let pos = 0;
  let nodes = 0;
  const stack: Array<{
    tag: string;
    attributes: Record<string, string>;
    children: XmlElement[];
    textParts: string[];
  }> = [];
  let root: XmlElement | undefined;

  const skipWs = (): void => {
    while (
      pos < len &&
      (src[pos] === ' ' || src[pos] === '\t' || src[pos] === '\n' || src[pos] === '\r')
    ) {
      pos += 1;
    }
  };

  const isNameChar = (ch: string): boolean => /[A-Za-z0-9_.:-]/u.test(ch);

  const readName = (): string => {
    const start = pos;
    if (pos >= len || !/[A-Za-z_:]/u.test(src[pos]!)) {
      throw new Error(`Invalid XML name at offset ${pos}.`);
    }
    pos += 1;
    while (pos < len && isNameChar(src[pos]!)) pos += 1;
    return src.slice(start, pos);
  };

  while (pos < len) {
    const lt = src.indexOf('<', pos);
    if (lt === -1) {
      const trailing = src.slice(pos).trim();
      if (trailing.length > 0)
        throw new Error('Unexpected trailing text outside root XML element.');
      break;
    }
    if (lt > pos) {
      const textChunk = src.slice(pos, lt);
      if (stack.length === 0) {
        if (textChunk.trim().length > 0) {
          throw new Error('Unexpected character data outside root XML element.');
        }
      } else {
        stack.at(-1)!.textParts.push(decodeXmlEntities(textChunk));
      }
      pos = lt;
    }

    if (src.startsWith('<!--', pos)) {
      const end = src.indexOf('-->', pos + 4);
      if (end === -1) throw new Error('Unterminated XML comment.');
      pos = end + 3;
      continue;
    }

    if (src.startsWith('<?', pos)) {
      const end = src.indexOf('?>', pos + 2);
      if (end === -1) throw new Error('Unterminated XML processing instruction.');
      pos = end + 2;
      continue;
    }

    if (src.startsWith('<![CDATA[', pos)) {
      if (stack.length === 0) throw new Error('CDATA outside root element.');
      const end = src.indexOf(']]>', pos + 9);
      if (end === -1) throw new Error('Unterminated CDATA section.');
      stack.at(-1)!.textParts.push(src.slice(pos + 9, end));
      pos = end + 3;
      continue;
    }

    if (src.startsWith('<!DOCTYPE', pos)) {
      if (stack.length > 0 || root !== undefined) {
        throw new Error('DOCTYPE declaration is only valid in the XML prolog.');
      }
      const closeBracket = src.indexOf('>', pos + 9);
      const internalSubset = src.indexOf('[', pos + 9);
      if (closeBracket === -1) throw new Error('Unterminated DOCTYPE declaration.');
      if (internalSubset !== -1 && internalSubset < closeBracket) {
        throw new Error('XML internal DTD subsets and ENTITY declarations are rejected.');
      }
      pos = closeBracket + 1;
      continue;
    }

    if (src.startsWith('<!', pos)) {
      throw new Error('Unsupported or unsafe XML declaration (<!ENTITY / <!ELEMENT rejected).');
    }

    if (src.startsWith('</', pos)) {
      pos += 2;
      const closeTag = readName();
      skipWs();
      if (src[pos] !== '>') throw new Error(`Expected '>' after closing tag </${closeTag}>.`);
      pos += 1;
      const current = stack.pop();
      if (!current || current.tag !== closeTag) {
        throw new Error(`Mismatched closing XML tag </${closeTag}>.`);
      }
      const element: XmlElement = {
        tag: current.tag,
        attributes: current.attributes,
        children: current.children,
        text: current.textParts.join(''),
      };
      if (stack.length === 0) root = element;
      else stack.at(-1)!.children.push(element);
      continue;
    }

    pos += 1;
    if (root !== undefined && stack.length === 0) {
      throw new Error('Multiple root XML elements are not permitted.');
    }
    const tag = readName();
    const attributes: Record<string, string> = {};
    let selfClosing = false;

    while (pos < len) {
      const beforeWs = pos;
      skipWs();
      if (src.startsWith('/>', pos)) {
        selfClosing = true;
        pos += 2;
        break;
      }
      if (src[pos] === '>') {
        pos += 1;
        break;
      }
      if (pos === beforeWs) {
        throw new Error(`Expected whitespace before attribute in <${tag}>.`);
      }
      const attrName = readName();
      skipWs();
      if (src[pos] !== '=')
        throw new Error(`Expected '=' after attribute ${attrName} in <${tag}>.`);
      pos += 1;
      skipWs();
      const quote = src[pos];
      if (quote !== '"' && quote !== "'") {
        throw new Error(`Expected quoted value for attribute ${attrName} in <${tag}>.`);
      }
      pos += 1;
      const valueEnd = src.indexOf(quote, pos);
      if (valueEnd === -1) throw new Error(`Unterminated attribute ${attrName} in <${tag}>.`);
      const rawValue = src.slice(pos, valueEnd);
      if (rawValue.includes('<')) {
        throw new Error(`Unescaped '<' inside attribute ${attrName} in <${tag}>.`);
      }
      attributes[attrName] = decodeXmlEntities(rawValue);
      pos = valueEnd + 1;
    }

    if (pos > len) throw new Error(`Unexpected end of XML inside <${tag}>.`);
    nodes += 1;
    if (nodes > MAX_XML_NODES) throw new Error('XML node count exceeds supported limit.');

    if (selfClosing) {
      const element: XmlElement = { tag, attributes, children: [], text: '' };
      if (stack.length === 0) root = element;
      else stack.at(-1)!.children.push(element);
    } else {
      if (stack.length + 1 > MAX_XML_DEPTH) {
        throw new Error('XML nesting depth exceeds supported limit.');
      }
      stack.push({ tag, attributes, children: [], textParts: [] });
    }
  }

  if (stack.length > 0) {
    throw new Error(`Unclosed XML tag <${stack.at(-1)!.tag}>.`);
  }
  if (root === undefined) {
    throw new Error('Missing root XML element.');
  }
  return root;
}

export function xmlChildren(element: XmlElement, tag?: string): readonly XmlElement[] {
  return tag === undefined
    ? element.children
    : element.children.filter((child) => child.tag === tag);
}

export function xmlChild(element: XmlElement, tag: string): XmlElement | undefined {
  return element.children.find((child) => child.tag === tag);
}
