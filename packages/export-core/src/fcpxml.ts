/**
 * FCPXML 1.10 offline-source cut list. This is a deliberately closed input
 * contract, not a projection of a whole JOY project: the caller must account
 * for all project features before constructing it. Unknown fields are refused.
 * One enabled video storyline, contiguous from zero, forward at 1x only.
 * Times use JOY's integer microseconds; rate is frames/second. No media URL,
 * linked audio, effects, transitions, metadata, or frame quantization is added.
 */
export interface FcpxmlCutList {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly clips: readonly {
    readonly id: string;
    readonly assetId: string;
    readonly startUs: number;
    readonly durationUs: number;
    readonly sourceInUs: number;
  }[];
}

export interface FcpxmlIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

/** The caller must verify each original, zero start, exact cadence and media properties before creating this input. */
export interface FcpxmlResolvedCutList extends FcpxmlCutList {
  readonly media: readonly {
    readonly assetId: string;
    readonly relativePath: string;
    readonly width: number;
    readonly height: number;
    readonly frameRate: { readonly numerator: number; readonly denominator: number };
    readonly startUs: 0;
    readonly constantFrameRate: true;
    readonly durationUs: number;
  }[];
}

export type FcpxmlResult =
  | { readonly ok: true; readonly xml: string; readonly losses: readonly FcpxmlIssue[] }
  | { readonly ok: false; readonly losses: readonly FcpxmlIssue[] };

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const validText = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  // XML 1.0 permits these whitespace controls; reject all other invalid code points.
  // eslint-disable-next-line no-control-regex
  !/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(value);
const uint = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const positive = (value: unknown): value is number => uint(value) && value > 0;
const escapeXml = (value: string): string =>
  value.replace(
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

function seconds(microseconds: bigint): string {
  let a = microseconds;
  let b = 1_000_000n;
  while (b !== 0n) [a, b] = [b, a % b];
  return `${microseconds / a}/${1_000_000n / a}s`;
}

/** Returns XML in memory, or refuses the entire input with structured reasons. */
export function exportFcpxmlCutList(input: FcpxmlCutList): FcpxmlResult {
  const losses: FcpxmlIssue[] = [];
  const reject = (code: string, path: string, message: string): void => {
    losses.push({ code, path, message });
  };
  const keys = (value: Record<string, unknown>, allowed: readonly string[], path: string): void => {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key))
        reject(
          'unsupported-field',
          `${path}.${key}`,
          'Field is outside the supported cut-list contract.',
        );
    }
  };
  if (!record(input))
    return {
      ok: false,
      losses: [{ code: 'invalid-input', path: '$', message: 'Expected a cut list.' }],
    };
  keys(input, ['name', 'width', 'height', 'frameRate', 'clips'], '$');
  if (!validText(input.name)) reject('invalid-text', '$.name', 'Expected nonempty XML 1.0 text.');
  if (!positive(input.width) || !positive(input.height))
    reject('invalid-format', '$', 'Dimensions must be positive safe integers.');
  if (!record(input.frameRate))
    reject('invalid-rate', '$.frameRate', 'Expected a rational frame rate.');
  else {
    keys(input.frameRate, ['numerator', 'denominator'], '$.frameRate');
    if (!positive(input.frameRate.numerator) || !positive(input.frameRate.denominator))
      reject('invalid-rate', '$.frameRate', 'Rate terms must be positive safe integers.');
  }
  if (!Array.isArray(input.clips) || input.clips.length === 0)
    reject('invalid-clips', '$.clips', 'Expected at least one cut.');
  else {
    let next = 0n;
    const ids = new Set<string>();
    input.clips.forEach((clip: unknown, index: number) => {
      const path = `$.clips[${index}]`;
      if (!record(clip)) {
        reject('invalid-clip', path, 'Expected a clip.');
        return;
      }
      keys(clip, ['id', 'assetId', 'startUs', 'durationUs', 'sourceInUs'], path);
      if (!validText(clip.id) || !validText(clip.assetId))
        reject('invalid-text', path, 'Clip and asset IDs must be nonempty XML 1.0 text.');
      else if (ids.has(clip.id)) reject('duplicate-clip', `${path}.id`, 'Clip IDs must be unique.');
      else ids.add(clip.id);
      if (!uint(clip.startUs) || !positive(clip.durationUs) || !uint(clip.sourceInUs)) {
        reject(
          'invalid-time',
          path,
          'Times must be safe integer microseconds and duration must be positive.',
        );
      } else {
        if (BigInt(clip.startUs) !== next)
          reject(
            'non-sequential',
            path,
            'Cuts must be contiguous in input order, starting at zero.',
          );
        next = BigInt(clip.startUs) + BigInt(clip.durationUs);
      }
    });
  }
  if (losses.length) return { ok: false, losses };
  const assets = new Map<string, { ref: string; duration: bigint }>();
  for (const clip of input.clips) {
    const end = BigInt(clip.sourceInUs) + BigInt(clip.durationUs);
    const asset = assets.get(clip.assetId);
    if (asset) {
      if (end > asset.duration) asset.duration = end;
    } else assets.set(clip.assetId, { ref: `r${assets.size + 2}`, duration: end });
  }
  const duration = BigInt(input.clips.at(-1)!.startUs) + BigInt(input.clips.at(-1)!.durationUs);
  const resources = [...assets]
    .map(
      ([id, asset]) =>
        `    <asset id="${asset.ref}" name="${escapeXml(id)}" start="0s" duration="${seconds(asset.duration)}" hasVideo="1" format="r1"/>`,
    )
    .join('\n');
  const clips = input.clips
    .map(
      (clip) =>
        `          <asset-clip name="${escapeXml(clip.id)}" ref="${assets.get(clip.assetId)!.ref}" offset="${seconds(BigInt(clip.startUs))}" start="${seconds(BigInt(clip.sourceInUs))}" duration="${seconds(BigInt(clip.durationUs))}"/>`,
    )
    .join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n<fcpxml version="1.10">\n  <resources>\n    <format id="r1" frameDuration="${input.frameRate.denominator}/${input.frameRate.numerator}s" width="${input.width}" height="${input.height}"/>\n${resources}\n  </resources>\n  <library><event name="${escapeXml(input.name)}"><project name="${escapeXml(input.name)}">\n    <sequence format="r1" duration="${seconds(duration)}" tcStart="0s" tcFormat="NDF"><spine>\n${clips}\n    </spine></sequence>\n  </project></event></library>\n</fcpxml>\n`;
  return {
    ok: true,
    xml,
    losses: [
      {
        code: 'media-unresolved',
        path: '$.clips',
        message:
          'Asset references have no media paths; source duration is only the minimum required by the cuts.',
      },
    ],
  };
}

type FcpxmlRate = { readonly numerator: number; readonly denominator: number };
function supportedRate(rate: FcpxmlRate): boolean {
  return (
    positive(rate.numerator) &&
    positive(rate.denominator) &&
    rate.numerator <= 1_000_000 &&
    rate.denominator <= 1_000_000 &&
    rate.numerator <= rate.denominator * 1_000_000
  );
}

/** Match only integer microseconds produced by rounding an exact frame boundary. */
function exactFrame(us: number, rate: FcpxmlRate): bigint | undefined {
  const num = BigInt(rate.numerator);
  const step = 1_000_000n * BigInt(rate.denominator);
  const frame = (BigInt(us) * num + step / 2n) / step;
  return (frame * step + num / 2n) / num === BigInt(us) ? frame : undefined;
}

function frameSeconds(frames: bigint, rate: FcpxmlRate): string {
  const numerator = frames * BigInt(rate.denominator);
  const denominator = BigInt(rate.numerator);
  let a = numerator,
    b = denominator;
  while (b !== 0n) [a, b] = [b, a % b];
  return `${numerator / a}/${denominator / a}s`;
}

export { exportFcpxmlTimeline, importFcpxmlTimeline } from './fcpxml-interchange.js';
export type {
  FcpxmlTimelineExportResult,
  FcpxmlTimelineImportResult,
} from './fcpxml-interchange.js';

/** Serialize the verified, closed video-cut subset as portable FCPXML 1.10. */
export function exportResolvedFcpxmlCutList(input: FcpxmlResolvedCutList): FcpxmlResult {
  const fail = (code: string, path: string, message: string): FcpxmlResult => ({
    ok: false,
    losses: [{ code, path, message }],
  });
  if (!record(input)) return fail('invalid-input', '$', 'Expected a resolved cut list.');
  const unexpected = Object.keys(input).find(
    (key) => !['name', 'width', 'height', 'frameRate', 'clips', 'media'].includes(key),
  );
  if (unexpected)
    return fail(
      'unsupported-field',
      `$.${unexpected}`,
      'Field is outside the supported resolved cut contract.',
    );
  const cuts = exportFcpxmlCutList({
    name: input.name,
    width: input.width,
    height: input.height,
    frameRate: input.frameRate,
    clips: input.clips,
  });
  if (!cuts.ok) return cuts;
  if (!supportedRate(input.frameRate))
    return fail(
      'invalid-rate',
      '$.frameRate',
      'The sequence rate exceeds the supported exact frame grid.',
    );
  if (
    input.clips.length > 10_000 ||
    !Array.isArray(input.media) ||
    input.media.length < 1 ||
    input.media.length > 256
  )
    return fail(
      'invalid-media',
      '$.media',
      'Expected at most 256 verified originals and 10,000 cuts.',
    );
  const assets = new Map<
    string,
    { ref: string; format: string; media: FcpxmlResolvedCutList['media'][number]; frames: bigint }
  >();
  const mediaPaths = new Map<string, string>();
  for (let i = 0; i < input.media.length; i++) {
    const media = input.media[i];
    const path = `$.media[${i}]`;
    if (
      !record(media) ||
      Object.keys(media).some(
        (key) =>
          ![
            'assetId',
            'relativePath',
            'width',
            'height',
            'frameRate',
            'durationUs',
            'startUs',
            'constantFrameRate',
          ].includes(key),
      ) ||
      !validText(media.assetId) ||
      assets.has(media.assetId) ||
      typeof media.relativePath !== 'string' ||
      !/^\.\/media\/[a-f0-9]{64}\.(?:mp4|mov)$/u.test(media.relativePath) ||
      !positive(media.width) ||
      !positive(media.height) ||
      !positive(media.durationUs) ||
      media.startUs !== 0 ||
      media.constantFrameRate !== true ||
      !record(media.frameRate) ||
      Object.keys(media.frameRate).some((key) => !['numerator', 'denominator'].includes(key)) ||
      !positive(media.frameRate.numerator) ||
      !positive(media.frameRate.denominator) ||
      !supportedRate(media.frameRate as FcpxmlRate)
    )
      return fail(
        'invalid-media',
        path,
        'Expected unique verified media metadata and a portable relative media path.',
      );
    const frames = exactFrame(media.durationUs, media.frameRate as FcpxmlRate);
    if (frames === undefined || frames === 0n)
      return fail(
        'unaligned-media',
        `${path}.durationUs`,
        'Media duration must be a rounded source-frame boundary.',
      );
    const pathProperties = JSON.stringify([
      media.width,
      media.height,
      media.frameRate.numerator,
      media.frameRate.denominator,
      media.startUs,
      media.constantFrameRate,
      media.durationUs,
    ]);
    if (mediaPaths.has(media.relativePath) && mediaPaths.get(media.relativePath) !== pathProperties)
      return fail(
        'conflicting-media',
        path,
        'One bundled media path cannot have conflicting verified properties.',
      );
    mediaPaths.set(media.relativePath, pathProperties);
    assets.set(media.assetId, {
      ref: `r${2 * i + 3}`,
      format: `r${2 * i + 2}`,
      media: media as unknown as FcpxmlResolvedCutList['media'][number],
      frames,
    });
  }
  const used = new Set<string>();
  const rendered: string[] = [];
  let sequenceFrames = 0n;
  for (let i = 0; i < input.clips.length; i++) {
    const clip = input.clips[i]!;
    const path = `$.clips[${i}]`;
    const asset = assets.get(clip.assetId);
    if (!asset) return fail('missing-media', path, 'Every cut requires one verified original.');
    const endUs = clip.startUs + clip.durationUs;
    if (!Number.isSafeInteger(endUs))
      return fail('invalid-time', path, 'The cut end exceeds safe integer precision.');
    const start = exactFrame(clip.startUs, input.frameRate),
      end = exactFrame(endUs, input.frameRate);
    const source = exactFrame(clip.sourceInUs, asset.media.frameRate);
    if (
      start === undefined ||
      end === undefined ||
      source === undefined ||
      start !== sequenceFrames ||
      end <= start
    )
      return fail(
        'unaligned-cut',
        path,
        'Cut boundaries and source start must match rounded frame boundaries.',
      );
    const duration = end - start;
    const sourceNum = BigInt(asset.media.frameRate.numerator),
      sourceDen = BigInt(asset.media.frameRate.denominator);
    const sequenceNum = BigInt(input.frameRate.numerator),
      sequenceDen = BigInt(input.frameRate.denominator);
    if (
      source * sourceDen * sequenceNum + duration * sequenceDen * sourceNum >
      asset.frames * sourceDen * sequenceNum
    )
      return fail('source-out-of-range', path, 'The cut exceeds the verified original duration.');
    used.add(clip.assetId);
    rendered.push(
      `          <asset-clip name="${escapeXml(clip.id)}" ref="${asset.ref}" offset="${frameSeconds(start, input.frameRate)}" start="${frameSeconds(source, asset.media.frameRate)}" duration="${frameSeconds(duration, input.frameRate)}"/>`,
    );
    sequenceFrames = end;
  }
  if (used.size !== assets.size)
    return fail('unused-media', '$.media', 'Only originals referenced by cuts may be bundled.');
  const resources = [...assets]
    .map(([id, asset]) => {
      const m = asset.media;
      return `    <format id="${asset.format}" frameDuration="${m.frameRate.denominator}/${m.frameRate.numerator}s" width="${m.width}" height="${m.height}"/>\n    <asset id="${asset.ref}" name="${escapeXml(id)}" start="0s" duration="${frameSeconds(asset.frames, m.frameRate)}" hasVideo="1" hasAudio="0" format="${asset.format}"><media-rep kind="original-media" src="${escapeXml(m.relativePath)}"/></asset>`;
    })
    .join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n<fcpxml version="1.10">\n  <resources>\n    <format id="r1" frameDuration="${input.frameRate.denominator}/${input.frameRate.numerator}s" width="${input.width}" height="${input.height}"/>\n${resources}\n  </resources>\n  <library><event name="${escapeXml(input.name)}"><project name="${escapeXml(input.name)}">\n    <sequence format="r1" duration="${frameSeconds(sequenceFrames, input.frameRate)}" tcStart="0s" tcFormat="NDF"><spine>\n${rendered.join('\n')}\n    </spine></sequence>\n  </project></event></library>\n</fcpxml>\n`;
  return {
    ok: true,
    xml,
    losses: [
      {
        code: 'cut-only',
        path: '$',
        message:
          'Audio, color interpretation, transforms, transitions, effects, markers and other project information are not represented.',
      },
    ],
  };
}
