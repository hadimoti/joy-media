import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  universalTimelineForProject,
  type AssetRecordV1,
  type VideoClipV1,
} from '@joy-media/project-schema';
import {
  createFolderProject,
  deterministicAssetId,
  packageImportOperationDigest,
  validateFolderProjectInitialOriginals,
  type ProjectHeadCommitRequest,
} from '@joy-media/project-persistence/desktop';
import { importOtioCuts, type OtioCutIssue } from '@joy-media/timeline-engine';
import { readOtiozBundle } from './otioz-preview.js';

const OTIOZ_IMPORT_POLICY_DIGEST = 'folder-otioz-import-v1';
// The cut-only archive carries no project timestamps. A fixed epoch keeps the
// creation request byte-identical between prepare and apply so the existing
// hidden-intent transaction can replay the exact same-key receipt.
const IMPORT_TIMESTAMP = '1970-01-01T00:00:00.000Z';
const MP4_BRANDS = new Set(['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'dash', 'M4V ']);
const VIDEO_CODECS = new Set(['avc1', 'hev1', 'hvc1', 'vp09', 'av01']);

export type ProjectInterchangeImportErrorCode =
  | 'PROJECT_INTERCHANGE_INPUT_INVALID'
  | 'PROJECT_INTERCHANGE_UNSUPPORTED'
  | 'PROJECT_INTERCHANGE_MEDIA_INVALID'
  | 'PROJECT_INTERCHANGE_IMPORT_ID_INVALID'
  | 'PROJECT_INTERCHANGE_IMPORT_REQUEST_INVALID'
  | 'PROJECT_INTERCHANGE_DIGEST_REQUIRED'
  | 'PROJECT_INTERCHANGE_DIGEST_INVALID'
  | 'PROJECT_INTERCHANGE_DIGEST_MISMATCH'
  | 'PROJECT_INTERCHANGE_IMPORT_PROJECT_CONFLICT'
  | 'PROJECT_INTERCHANGE_IMPORT_INVALID'
  | 'PROJECT_INTERCHANGE_IMPORT_STORAGE_FAILED';

export class ProjectInterchangeImportError extends Error {
  constructor(
    readonly code: ProjectInterchangeImportErrorCode,
    message: string,
    readonly losses?: readonly OtioCutIssue[],
    readonly cleanupWarning?: true,
  ) {
    super(message);
    this.name = 'ProjectInterchangeImportError';
  }
}

export interface OtiozImportOptions {
  readonly archivePath: string;
  readonly projectId: string;
  readonly requestKey: string;
  readonly apply: boolean;
  readonly expectedArchiveDigest?: string | undefined;
  readonly projectsRoot: string;
  readonly databasePath: string;
  readonly title?: string | undefined;
}

export interface OtiozVideoProbe {
  readonly container: 'mp4' | 'mov';
  readonly codec: string;
  readonly width: number;
  readonly height: number;
  readonly durationUs: number;
  readonly frameRate?: { readonly num: number; readonly den: number };
}

interface Box {
  readonly type: string;
  readonly body: number;
  readonly end: number;
}

function* boxes(buf: Buffer, start: number, end: number): Generator<Box> {
  let offset = start;
  let count = 0;
  while (offset < end) {
    if (++count > 8192 || offset + 8 > end) throw new Error('Unbounded or truncated box list.');
    let size = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) throw new Error('Truncated largesize box.');
      const large = buf.readBigUInt64BE(offset + 8);
      if (large > BigInt(end - offset)) throw new Error('Oversized box.');
      size = Number(large);
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (type === 'uuid') header += 16;
    if (size < header || offset + size > end) throw new Error('Invalid box extent.');
    yield { type, body: offset + header, end: offset + size };
    offset += size;
  }
}

function children(buf: Buffer, box: Box, depth: number): Box[] {
  if (depth > 8) throw new Error('Box nesting exceeds the supported depth.');
  return [...boxes(buf, box.body, box.end)];
}

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

/** Verify one embedded member is a supported video from its exact bytes.
 * Bounded ISO BMFF structure only; no decode, no disk writes, no ffprobe. */
export function probeOtiozVideoBytes(bytes: Uint8Array): OtiozVideoProbe {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    const top = [...boxes(buf, 0, buf.length)];
    const ftyp = top[0];
    if (!ftyp || ftyp.type !== 'ftyp' || ftyp.end - ftyp.body < 8) throw new Error('Missing ftyp.');
    const brand = buf.toString('ascii', ftyp.body, ftyp.body + 4);
    const container = brand === 'qt  ' ? 'mov' : MP4_BRANDS.has(brand) ? 'mp4' : undefined;
    if (!container) throw new Error('Unsupported container brand.');
    const moov = top.find((box) => box.type === 'moov');
    const mdatRanges = top
      .filter((box) => box.type === 'mdat' && box.end - box.body > 0)
      .map((box) => [box.body, box.end] as const);
    if (!moov || mdatRanges.length === 0) throw new Error('Missing movie or media data.');
    if (top.some((box) => box.type === 'moof'))
      throw new Error('Fragmented media is outside the supported subset.');
    const moovChildren = children(buf, moov, 1);
    if (!moovChildren.some((box) => box.type === 'mvhd')) throw new Error('Missing movie header.');
    const tracks = moovChildren.filter((box) => box.type === 'trak');
    if (!tracks.length) throw new Error('Missing tracks.');
    const videos: OtiozVideoProbe[] = [];
    for (const trak of tracks) {
      const trackChildren = children(buf, trak, 2);
      const tkhd = trackChildren.find((box) => box.type === 'tkhd');
      const mdia = trackChildren.find((box) => box.type === 'mdia');
      if (!tkhd || !mdia) continue;
      const mediaChildren = children(buf, mdia, 3);
      const mdhd = mediaChildren.find((box) => box.type === 'mdhd');
      const hdlr = mediaChildren.find((box) => box.type === 'hdlr');
      const minf = mediaChildren.find((box) => box.type === 'minf');
      if (!mdhd || !hdlr || !minf) continue;
      if (
        hdlr.end - hdlr.body < 12 ||
        buf.toString('ascii', hdlr.body + 8, hdlr.body + 12) !== 'vide'
      )
        continue;
      const tkhdVersion = buf[tkhd.body]!;
      if (tkhdVersion > 1) throw new Error('Unsupported track header version.');
      const dimensions = tkhd.body + (tkhdVersion === 1 ? 88 : 76);
      if (dimensions + 8 > tkhd.end) throw new Error('Truncated track header.');
      const width = buf.readUInt32BE(dimensions) / 65536;
      const height = buf.readUInt32BE(dimensions + 4) / 65536;
      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1)
        throw new Error('Unsupported track dimensions.');
      const mdhdVersion = buf[mdhd.body]!;
      if (mdhdVersion > 1) throw new Error('Unsupported media header version.');
      const timescaleOffset = mdhd.body + (mdhdVersion === 1 ? 20 : 12);
      if (timescaleOffset + 4 > mdhd.end) throw new Error('Truncated media header.');
      const timescale = buf.readUInt32BE(timescaleOffset);
      if (timescale < 1) throw new Error('Invalid media timescale.');
      const durationOffset = timescaleOffset + 4;
      let duration: bigint;
      if (mdhdVersion === 1) {
        if (durationOffset + 8 > mdhd.end) throw new Error('Truncated media duration.');
        duration = buf.readBigUInt64BE(durationOffset);
      } else {
        if (durationOffset + 4 > mdhd.end) throw new Error('Truncated media duration.');
        duration = BigInt(buf.readUInt32BE(durationOffset));
      }
      const stbl = children(buf, minf, 4).find((box) => box.type === 'stbl');
      if (!stbl) throw new Error('Missing sample table.');
      const sampleChildren = children(buf, stbl, 5);
      const stsd = sampleChildren.find((box) => box.type === 'stsd');
      const stts = sampleChildren.find((box) => box.type === 'stts');
      if (!stsd || !stts) throw new Error('Missing sample description or time-to-sample.');
      if (stsd.body + 16 > stsd.end) throw new Error('Truncated sample description.');
      const entries = buf.readUInt32BE(stsd.body + 4);
      if (entries !== 1) throw new Error('Unsupported sample description count.');
      const codec = buf.toString('ascii', stsd.body + 12, stsd.body + 16);
      if (!VIDEO_CODECS.has(codec)) throw new Error('Unsupported video codec.');
      if (stts.body + 8 > stts.end) throw new Error('Truncated time-to-sample.');
      const sttsEntries = buf.readUInt32BE(stts.body + 4);
      if (sttsEntries < 1 || sttsEntries > 1_000_000 || stts.body + 8 + sttsEntries * 8 > stts.end)
        throw new Error('Unsupported time-to-sample table.');
      let delta = 0;
      let uniform = true;
      let samples = 0n;
      let totalSamples = 0;
      for (let i = 0; i < sttsEntries; i++) {
        const count = buf.readUInt32BE(stts.body + 8 + i * 8);
        const step = buf.readUInt32BE(stts.body + 12 + i * 8);
        if (count < 1 || step < 1) throw new Error('Invalid sample cadence.');
        if (i === 0) delta = step;
        else if (step !== delta) uniform = false;
        samples += BigInt(count) * BigInt(step);
        totalSamples += count;
      }
      if (totalSamples > 1_000_000) throw new Error('Unsupported sample count.');
      // Prove every declared sample maps to bytes inside the media data:
      // coherent stsz + stsc + stco/co64 for the non-fragmented subset.
      const stsz = sampleChildren.find((box) => box.type === 'stsz');
      const stsc = sampleChildren.find((box) => box.type === 'stsc');
      const stco = sampleChildren.find((box) => box.type === 'stco');
      const co64 = sampleChildren.find((box) => box.type === 'co64');
      if (!stsz || !stsc || (!stco && !co64)) throw new Error('Missing sample-to-byte mapping.');
      if (stsz.body + 12 > stsz.end) throw new Error('Truncated sample sizes.');
      const uniformSize = buf.readUInt32BE(stsz.body + 4);
      const sampleCount = buf.readUInt32BE(stsz.body + 8);
      if (sampleCount !== totalSamples || sampleCount < 1)
        throw new Error('Sample count disagrees with cadence.');
      let sizes: readonly number[] | undefined;
      if (uniformSize === 0) {
        if (stsz.body + 12 + sampleCount * 4 > stsz.end)
          throw new Error('Truncated sample size table.');
        sizes = Array.from({ length: sampleCount }, (_, i) =>
          buf.readUInt32BE(stsz.body + 12 + i * 4),
        );
        if (sizes.some((size) => size < 1)) throw new Error('Invalid sample size.');
      }
      if (stsc.body + 8 > stsc.end) throw new Error('Truncated sample-to-chunk table.');
      const stscEntries = buf.readUInt32BE(stsc.body + 4);
      if (stscEntries < 1 || stscEntries > 100_000 || stsc.body + 8 + stscEntries * 12 > stsc.end)
        throw new Error('Unsupported sample-to-chunk table.');
      const offsetBox = stco ?? co64!;
      if (offsetBox.body + 8 > offsetBox.end) throw new Error('Truncated chunk offsets.');
      const chunkCount = buf.readUInt32BE(offsetBox.body + 4);
      const offsetWidth = stco ? 4 : 8;
      if (
        chunkCount < 1 ||
        chunkCount > 100_000 ||
        offsetBox.body + 8 + chunkCount * offsetWidth > offsetBox.end
      )
        throw new Error('Unsupported chunk offset table.');
      const perChunk = new Array<number>(chunkCount).fill(0);
      for (let i = 0; i < stscEntries; i++) {
        const first = buf.readUInt32BE(stsc.body + 8 + i * 12);
        const perChunkCount = buf.readUInt32BE(stsc.body + 12 + i * 12);
        const description = buf.readUInt32BE(stsc.body + 16 + i * 12);
        if (first < 1 || perChunkCount < 1 || description !== 1)
          throw new Error('Invalid sample-to-chunk entry.');
        const last =
          i + 1 < stscEntries ? buf.readUInt32BE(stsc.body + 8 + (i + 1) * 12) - 1 : chunkCount;
        if (last < first || last > chunkCount) throw new Error('Sample-to-chunk ranges disagree.');
        for (let chunk = first; chunk <= last; chunk++) perChunk[chunk - 1] = perChunkCount;
      }
      if (perChunk.some((count) => count < 1)) throw new Error('Unmapped chunk.');
      if (perChunk.reduce((total, count) => total + count, 0) !== sampleCount)
        throw new Error('Chunk sample total disagrees with sample sizes.');
      let sampleIndex = 0;
      for (let chunk = 0; chunk < chunkCount; chunk++) {
        const offset = stco
          ? buf.readUInt32BE(offsetBox.body + 8 + chunk * 4)
          : Number(buf.readBigUInt64BE(offsetBox.body + 8 + chunk * 8));
        if (!Number.isSafeInteger(offset)) throw new Error('Unsupported chunk offset.');
        let cursor = offset;
        for (let s = 0; s < perChunk[chunk]!; s++) {
          const size = sizes === undefined ? uniformSize : sizes[sampleIndex]!;
          const end = cursor + size;
          if (
            !Number.isSafeInteger(end) ||
            !mdatRanges.some(([start, stop]) => cursor >= start && end <= stop)
          )
            throw new Error('Sample extent lies outside the media data.');
          cursor = end;
          sampleIndex++;
        }
      }
      if (sampleIndex !== sampleCount) throw new Error('Sample mapping incomplete.');
      const ticks = duration > 0n ? duration : samples;
      const durationUs = Number((ticks * 1_000_000n) / BigInt(timescale));
      if (!Number.isSafeInteger(durationUs) || durationUs < 1)
        throw new Error('Unsupported media duration.');
      let frameRate: OtiozVideoProbe['frameRate'];
      if (uniform) {
        const divisor = gcd(timescale, delta);
        frameRate = { num: timescale / divisor, den: delta / divisor };
      }
      videos.push({
        container,
        codec,
        width,
        height,
        durationUs,
        ...(frameRate === undefined ? {} : { frameRate }),
      });
    }
    const first = videos[0];
    if (!first) throw new Error('No supported video track.');
    return first;
  } catch {
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_MEDIA_INVALID',
      'An embedded member is not a supported MP4 or QuickTime video.',
    );
  }
}

interface OwnedMember {
  readonly member: string;
  readonly assetId: string;
  readonly sha256: string;
  readonly bytes: Buffer;
  readonly probe: OtiozVideoProbe;
}

export interface OtiozImportPlan {
  readonly base: {
    readonly version: 1;
    readonly projectId: string;
    readonly title: string;
    readonly archiveDigest: string;
    readonly cuts: readonly {
      id: string;
      assetId: string;
      startUs: number;
      sourceInUs: number;
      durationUs: number;
    }[];
    readonly media: readonly {
      member: string;
      assetId: string;
      sha256: string;
      bytes: number;
      container: 'mp4' | 'mov';
      codec: string;
      width: number;
      height: number;
      durationUs: number;
      frameRate: { num: number; den: number } | null;
    }[];
    readonly inferredFormat: {
      width: number;
      height: number;
      fps: number;
      durationUs: number;
      basis: 'embedded-media-structure';
    };
    readonly losses: readonly OtioCutIssue[];
  };
  readonly title: string;
  readonly commit: ProjectHeadCommitRequest;
  readonly originals: readonly { assetId: string; bytes: Buffer }[];
}

export type OtiozImportResult = OtiozImportPlan['base'] & {
  readonly kind: 'project-interchange-import-prepared' | 'project-interchange-imported';
  readonly approvalRequired?: true;
  readonly writesFiles?: false;
  readonly baseRevision?: null;
  readonly resultingRevision?: string;
  readonly replayed?: boolean;
  readonly cleanupWarning?: true;
};

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateOptions(options: OtiozImportOptions): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(options.projectId))
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_IMPORT_ID_INVALID',
      'The target project ID must be a safe new catalog ID.',
    );
  if (
    typeof options.requestKey !== 'string' ||
    !options.requestKey.trim() ||
    options.requestKey.length > 256
  )
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_IMPORT_REQUEST_INVALID',
      'A non-empty idempotency key of at most 256 characters is required.',
    );
  if (options.apply && options.expectedArchiveDigest === undefined)
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_DIGEST_REQUIRED',
      'Prepare and review this archive, then pass its digest with --expected-archive-digest.',
    );
  if (
    options.expectedArchiveDigest !== undefined &&
    !/^[a-f0-9]{64}$/u.test(options.expectedArchiveDigest)
  )
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_DIGEST_INVALID',
      'The reviewed archive digest must be a SHA-256 value.',
    );
  if (typeof options.projectsRoot !== 'string' || !options.projectsRoot.trim())
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_IMPORT_STORAGE_FAILED',
      'Choose a destination project directory.',
    );
}

function buildPlan(options: OtiozImportOptions): OtiozImportPlan {
  let archive: ReturnType<typeof readOtiozBundle>;
  try {
    archive = readOtiozBundle(options.archivePath);
  } catch {
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_INPUT_INVALID',
      'The OTIOZ input is invalid or exceeds supported limits.',
    );
  }
  const cuts = importOtioCuts(archive.timeline);
  if (!cuts.ok)
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_UNSUPPORTED',
      'The OTIOZ timeline is outside the supported cut-only import contract.',
      cuts.losses,
    );
  const referenceByGenerated = new Map<string, string>();
  for (const loss of cuts.losses)
    if (
      loss.code === 'reference-identity-unverified' &&
      loss.referenceName !== undefined &&
      loss.assetId !== undefined
    )
      referenceByGenerated.set(loss.assetId, loss.referenceName);

  const fallbackTitle = basename(options.archivePath).replace(/\.otioz$/iu, '');
  const title = (options.title ?? fallbackTitle).trim();
  if (!title || title.length > 255 || hasControlCharacters(title))
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_IMPORT_INVALID',
      'The imported project title is invalid.',
    );

  const owned = new Map<string, OwnedMember>();
  const clips: VideoClipV1[] = [];
  for (const clip of cuts.value) {
    const referenceName = referenceByGenerated.get(clip.assetId);
    const member = referenceName === undefined ? undefined : `media/${referenceName}`;
    const bytes = member === undefined ? undefined : archive.members.get(member);
    if (member === undefined || bytes === undefined)
      throw new ProjectInterchangeImportError(
        'PROJECT_INTERCHANGE_INPUT_INVALID',
        'A cut references media absent from the archive.',
      );
    let entry = owned.get(member);
    if (entry === undefined) {
      const probe = probeOtiozVideoBytes(bytes);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const declared = /^([a-f0-9]{64})\.(?:mp4|mov)$/u.exec(referenceName!);
      if (declared && declared[1] !== sha256)
        throw new ProjectInterchangeImportError(
          'PROJECT_INTERCHANGE_MEDIA_INVALID',
          'An embedded member does not match its declared content identity.',
        );
      entry = {
        member,
        assetId: deterministicAssetId(options.projectId, referenceName!),
        sha256,
        bytes,
        probe,
      };
      owned.set(member, entry);
    }
    if (clip.id.length > 256 || hasControlCharacters(clip.id))
      throw new ProjectInterchangeImportError(
        'PROJECT_INTERCHANGE_UNSUPPORTED',
        'A cut name is unsupported as a native clip ID.',
      );
    clips.push({ ...clip, assetId: entry.assetId });
  }
  for (const name of archive.members.keys())
    if (name.startsWith('media/') && name !== 'media/' && !owned.has(name))
      throw new ProjectInterchangeImportError(
        'PROJECT_INTERCHANGE_UNSUPPORTED',
        'The archive embeds media that no cut references.',
        [
          {
            code: 'unreferenced-media',
            path: '$.media',
            message: 'Every embedded member must be referenced by a cut.',
          },
        ],
      );

  const members = [...owned.values()];
  const primary = members[0]!.probe;
  const { width, height } = primary;
  if (width < 16 || width > 15360 || height < 16 || height > 8640)
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_UNSUPPORTED',
      'The inferred canvas is outside supported project dimensions.',
    );
  const losses: OtioCutIssue[] = [
    ...cuts.losses.filter((loss) => loss.code === 'timeline-information-omitted'),
    {
      code: 'project-format-inferred',
      path: '$',
      message: `Canvas ${width}x${height} is inferred from embedded media structure; the source project format is not carried by the cut-only OTIO.`,
    },
    {
      code: 'cut-only-import',
      path: '$',
      message:
        'Only the contiguous forward video cut list is imported; audio, effects, transitions, markers, color, transforms and animation are not represented.',
    },
    {
      code: 'media-structure-verified',
      path: '$.media',
      message:
        'Embedded originals are verified by container structure, sample-to-byte mapping and SHA-256 of the exact archive bytes; import does not decode them.',
    },
    {
      code: 'source-timestamps-omitted',
      path: '$',
      message:
        'The archive carries no project timestamps; the imported project records the Unix epoch as its creation time.',
    },
  ];
  let fps = 30;
  if (
    primary.frameRate !== undefined &&
    primary.frameRate.den === 1 &&
    primary.frameRate.num >= 1 &&
    primary.frameRate.num <= 240
  ) {
    fps = primary.frameRate.num;
  } else {
    losses.push({
      code: 'frame-rate-defaulted',
      path: '$',
      message: `The embedded media cadence${primary.frameRate === undefined ? ' is not uniform' : ` is ${primary.frameRate.num}/${primary.frameRate.den}`} and is not an integer 1-240 fps; the project frame rate defaults to 30 fps while cut times stay exact.`,
    });
  }
  if (
    members.some(
      ({ probe }) =>
        probe.width !== width ||
        probe.height !== height ||
        probe.frameRate?.num !== primary.frameRate?.num ||
        probe.frameRate?.den !== primary.frameRate?.den,
    )
  )
    losses.push({
      code: 'mixed-media-format',
      path: '$.media',
      message:
        'Embedded originals differ in dimensions or cadence; the first referenced video defines the inferred project format.',
    });
  const durationUs = clips.reduce((total, clip) => total + clip.durationUs, 0);

  const empty = createEmptyEditorProject({
    projectId: options.projectId,
    title,
    now: IMPORT_TIMESTAMP,
    width,
    height,
    fps,
    durationUs,
  });
  const root = empty.timeline.compositions[empty.timeline.rootCompositionId]!;
  const timeline = {
    ...empty.timeline,
    compositions: {
      ...empty.timeline.compositions,
      [root.id]: {
        ...root,
        durationUs,
        tracks: root.tracks.map((track) =>
          track.family === 'visual' ? { ...track, clips } : track,
        ),
      },
    },
  };
  const assets: Record<string, AssetRecordV1> = {};
  for (const entry of members) {
    assets[entry.assetId] = {
      id: entry.assetId,
      kind: 'video',
      displayName: entry.member.slice(6),
      sha256: entry.sha256,
      bytes: entry.bytes.byteLength,
      descriptor: {
        mimeType: entry.probe.container === 'mov' ? 'video/quicktime' : 'video/mp4',
        durationUs: entry.probe.durationUs,
        width: entry.probe.width,
        height: entry.probe.height,
      },
    };
  }
  const visualRoot = empty.visual.compositions[empty.visual.rootCompositionId]!;
  const visual = {
    ...empty.visual,
    assets,
    universalTimeline: universalTimelineForProject(timeline),
    timelineTrackDeck: {
      schemaVersion: 1 as const,
      rows: root.tracks.map((track) => ({
        compositionId: root.id,
        trackId: track.id,
        family: track.family ?? ('visual' as const),
        name: track.name ?? 'Track',
        order: track.order,
        enabled: track.enabled,
        locked: track.locked ?? false,
      })),
    },
    compositions: { ...empty.visual.compositions, [visualRoot.id]: { ...visualRoot, durationUs } },
  };
  const bundle = { timeline, visual, lookInstances: emptyLookInstancesDocument(options.projectId) };
  const assetIds = members.map((entry) => entry.assetId).sort();
  const commit: ProjectHeadCommitRequest = {
    projectId: options.projectId,
    requestKey: options.requestKey,
    expectedRevision: null,
    policyDigest: OTIOZ_IMPORT_POLICY_DIGEST,
    operationDigest: packageImportOperationDigest(archive.archiveSha256, assetIds),
    bundle,
  };
  const originals = members.map((entry) => ({ assetId: entry.assetId, bytes: entry.bytes }));
  const validation = validateFolderProjectInitialOriginals(commit, originals);
  if (!validation.ok)
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_IMPORT_INVALID',
      'The verified archive could not be normalized for folder project storage.',
    );
  return {
    base: {
      version: 1,
      projectId: options.projectId,
      title,
      archiveDigest: archive.archiveSha256,
      cuts: clips.map(({ id, assetId, startUs, sourceInUs, durationUs: duration }) => ({
        id,
        assetId,
        startUs,
        sourceInUs,
        durationUs: duration,
      })),
      media: members.map((entry) => ({
        member: entry.member,
        assetId: entry.assetId,
        sha256: entry.sha256,
        bytes: entry.bytes.byteLength,
        container: entry.probe.container,
        codec: entry.probe.codec,
        width: entry.probe.width,
        height: entry.probe.height,
        durationUs: entry.probe.durationUs,
        frameRate: entry.probe.frameRate ?? null,
      })),
      inferredFormat: { width, height, fps, durationUs, basis: 'embedded-media-structure' },
      losses,
    },
    title,
    commit,
    originals,
  };
}

/** Read-only preparation; publication only on explicit apply through the
 * existing hidden-intent folder creation and owned-original importer. */
export async function importOtiozBundleFile(
  options: OtiozImportOptions,
): Promise<OtiozImportResult> {
  validateOptions(options);
  const plan = buildPlan(options);
  if (!options.apply)
    return {
      ...plan.base,
      kind: 'project-interchange-import-prepared',
      approvalRequired: true,
      writesFiles: false,
    };
  if (options.expectedArchiveDigest !== plan.base.archiveDigest)
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_DIGEST_MISMATCH',
      'The archive bytes changed after preparation. Review the archive again before applying.',
    );
  const catalogPath = resolve(options.databasePath);
  const projectsRoot = resolve(options.projectsRoot);
  try {
    mkdirSync(dirname(catalogPath), { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
    const created = await createFolderProject({
      catalogPath,
      projectsRoot,
      title: plan.title,
      commit: plan.commit,
      originals: plan.originals,
    });
    if (!created.ok)
      throw new ProjectInterchangeImportError(
        created.reservationConflict === true
          ? 'PROJECT_INTERCHANGE_IMPORT_PROJECT_CONFLICT'
          : 'PROJECT_INTERCHANGE_IMPORT_STORAGE_FAILED',
        created.reservationConflict === true
          ? 'The requested project identity conflicts with an existing creation request.'
          : 'The OTIOZ import did not complete. Keep retained data intact and retry the same request or inspect recovery.',
        undefined,
        created.cleanupWarning,
      );
    return {
      ...plan.base,
      kind: 'project-interchange-imported',
      baseRevision: null,
      resultingRevision: created.value.revision,
      replayed: created.value.replayed,
      ...(created.cleanupWarning === true ? { cleanupWarning: true } : {}),
    };
  } catch (error) {
    if (error instanceof ProjectInterchangeImportError) throw error;
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_IMPORT_STORAGE_FAILED',
      'The OTIOZ import outcome could not be confirmed. Keep retained data intact and retry the same request.',
    );
  }
}
