import type { TrackV1, VideoClipV1 } from '@joy-media/project-schema';

/** A deliberately closed, in-memory OTIO-shaped cut subset. No media is resolved. */
export interface OtioCutIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
  /** Untrusted OTIO name, retained only as a hint for an explicit relink. */
  readonly referenceName?: string;
  readonly assetId?: string;
}
export type OtioCutResult<T> =
  | { readonly ok: true; readonly value: T; readonly losses: readonly OtioCutIssue[] }
  | { readonly ok: false; readonly losses: readonly OtioCutIssue[] };

type Obj = Record<string, unknown>;
class Refusal extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(message);
  }
}
function fail(path: string, message: string): never {
  throw new Refusal(path, message);
}
function object(value: unknown, path: string, keys: readonly string[]): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return fail(path, 'Expected an object.');
  const result = value as Obj;
  for (const key of Object.keys(result))
    if (!keys.includes(key)) fail(`${path}.${key}`, 'Unsupported field.');
  return result;
}
function text(value: unknown, path: string): string {
  return typeof value === 'string' && value.length > 0
    ? value
    : fail(path, 'Expected a nonempty string.');
}
function uint(value: unknown, path: string, positive = false): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= (positive ? 1 : 0)
    ? value
    : fail(path, 'Expected a safe integer microsecond value.');
}
function schema(o: Obj, expected: string, path: string): void {
  if (o.OTIO_SCHEMA !== expected) fail(`${path}.OTIO_SCHEMA`, `Expected ${expected}.`);
}
const neutralKeys = [
  'metadata',
  'name',
  'source_range',
  'effects',
  'markers',
  'enabled',
  'color',
] as const;
function neutral(o: Obj, path: string): void {
  if (
    o.metadata !== undefined &&
    (!o.metadata ||
      typeof o.metadata !== 'object' ||
      Array.isArray(o.metadata) ||
      Object.keys(o.metadata).length !== 0)
  )
    fail(`${path}.metadata`, 'Nonempty metadata is unsupported.');
  if (o.name !== undefined && typeof o.name !== 'string') fail(`${path}.name`, 'Expected a name.');
  if (o.source_range !== undefined && o.source_range !== null)
    fail(`${path}.source_range`, 'A container source range is unsupported.');
  for (const key of ['effects', 'markers'] as const)
    if (o[key] !== undefined && (!Array.isArray(o[key]) || o[key].length !== 0))
      fail(`${path}.${key}`, 'Nonempty effects or markers are unsupported.');
  if (o.enabled !== undefined && o.enabled !== true)
    fail(`${path}.enabled`, 'Disabled items are unsupported.');
  if (o.color !== undefined && o.color !== null)
    fail(`${path}.color`, 'Color metadata is unsupported.');
}
function time(value: number): Obj {
  return { OTIO_SCHEMA: 'RationalTime.1', value, rate: 1_000_000 };
}
function readTime(value: unknown, path: string, positive = false): number {
  const o = object(value, path, ['OTIO_SCHEMA', 'value', 'rate']);
  schema(o, 'RationalTime.1', path);
  if (o.rate !== 1_000_000) fail(`${path}.rate`, 'Only integer microsecond time is supported.');
  return uint(o.value, `${path}.value`, positive);
}
function wrap<T>(fn: () => T, losses: readonly OtioCutIssue[]): OtioCutResult<T> {
  try {
    return { ok: true, value: fn(), losses };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return { ok: false, losses: [{ code: 'refused', path: error.path, message: error.message }] };
  }
}
const exportLosses: readonly OtioCutIssue[] = [
  {
    code: 'media-unresolved',
    path: '$.clips',
    message:
      'Asset IDs are names of missing references; media locations and availability are not exported.',
  },
  {
    code: 'track-information-omitted',
    path: '$',
    message: 'Track ID, name, order, lock and presentation state are not exported.',
  },
  {
    code: 'project-information-omitted',
    path: '$',
    message:
      'Only the supplied track is exported; composition and project information are outside this adapter.',
  },
];

/** Export a single TrackV1; clip IDs and asset IDs become OTIO names, not media URLs. */
export function exportOtioCuts(track: TrackV1): OtioCutResult<Obj> {
  return wrap(() => {
    const t = object(track, '$', [
      'id',
      'kind',
      'family',
      'name',
      'order',
      'enabled',
      'locked',
      'solo',
      'clips',
    ]);
    if (
      t.kind !== 'video' ||
      t.enabled !== true ||
      (t.family !== undefined && t.family !== 'visual') ||
      (t.solo !== undefined && t.solo !== false)
    )
      fail('$', 'Only an enabled, non-solo video track is supported.');
    if (!Array.isArray(t.clips) || t.clips.length === 0)
      fail('$.clips', 'Expected at least one clip.');
    let cursor = 0;
    const ids = new Set<string>();
    const children = t.clips.map((item: unknown, i: number) => {
      const path = `$.clips[${i}]`;
      const c = object(item, path, [
        'id',
        'kind',
        'assetId',
        'startUs',
        'durationUs',
        'sourceInUs',
        'playbackRate',
        'reversed',
      ]);
      if (
        c.kind !== 'video' ||
        (c.playbackRate !== undefined && c.playbackRate !== 1) ||
        (c.reversed !== undefined && c.reversed !== false)
      )
        fail(path, 'Only forward 1x video cuts are supported.');
      const id = text(c.id, `${path}.id`);
      if (ids.has(id)) fail(`${path}.id`, 'Duplicate clip ID.');
      ids.add(id);
      const asset = text(c.assetId, `${path}.assetId`);
      if (asset.includes('://') || asset.includes('\\') || asset.includes('/'))
        fail(`${path}.assetId`, 'Use an asset ID, not a media path or URL.');
      if (uint(c.startUs, `${path}.startUs`) !== cursor)
        fail(path, 'Cuts must be contiguous in order from zero.');
      const duration = uint(c.durationUs, `${path}.durationUs`, true);
      const source = uint(c.sourceInUs, `${path}.sourceInUs`);
      if (!Number.isSafeInteger(cursor + duration) || !Number.isSafeInteger(source + duration))
        fail(path, 'Time range exceeds safe integer precision.');
      cursor += duration;
      return {
        OTIO_SCHEMA: 'Clip.2',
        name: id,
        media_references: { DEFAULT_MEDIA: { OTIO_SCHEMA: 'MissingReference.1', name: asset } },
        active_media_reference_key: 'DEFAULT_MEDIA',
        source_range: {
          OTIO_SCHEMA: 'TimeRange.1',
          start_time: time(source),
          duration: time(duration),
        },
      };
    });
    return {
      OTIO_SCHEMA: 'Timeline.1',
      tracks: {
        OTIO_SCHEMA: 'Stack.1',
        children: [{ OTIO_SCHEMA: 'Track.1', kind: 'Video', children }],
      },
    };
  }, exportLosses);
}

/** Import only the exact subset produced above; returns real JOY v1 clip records. */
export function importOtioCuts(input: unknown): OtioCutResult<readonly VideoClipV1[]> {
  const losses: OtioCutIssue[] = [
    {
      code: 'media-unresolved',
      path: '$',
      message:
        'Media identity and availability are not established; create unresolved asset records and explicitly relink them.',
    },
    {
      code: 'timeline-information-omitted',
      path: '$',
      message: 'Timeline, stack, and track names are omitted from this cut-only preview.',
    },
  ];
  return wrap(() => {
    const root = object(input, '$', [
      'OTIO_SCHEMA',
      'tracks',
      'metadata',
      'name',
      'global_start_time',
    ]);
    schema(root, 'Timeline.1', '$');
    neutral(root, '$');
    if (root.global_start_time !== undefined && root.global_start_time !== null)
      fail('$.global_start_time', 'A global start time is unsupported.');
    const stack = object(root.tracks, '$.tracks', ['OTIO_SCHEMA', 'children', ...neutralKeys]);
    schema(stack, 'Stack.1', '$.tracks');
    neutral(stack, '$.tracks');
    if (!Array.isArray(stack.children) || stack.children.length !== 1)
      fail('$.tracks.children', 'Expected exactly one track.');
    const track = object(stack.children[0], '$.tracks.children[0]', [
      'OTIO_SCHEMA',
      'kind',
      'children',
      ...neutralKeys,
    ]);
    schema(track, 'Track.1', '$.tracks.children[0]');
    neutral(track, '$.tracks.children[0]');
    if (track.kind !== 'Video' || !Array.isArray(track.children) || track.children.length === 0)
      fail('$.tracks.children[0]', 'Expected a nonempty video track.');
    let cursor = 0;
    const ids = new Set<string>();
    const references = new Map<string, string>();
    return track.children.map((item: unknown, i: number): VideoClipV1 => {
      const path = `$.tracks.children[0].children[${i}]`;
      const c = object(item, path, [
        'OTIO_SCHEMA',
        'name',
        'media_reference',
        'media_references',
        'active_media_reference_key',
        'source_range',
        'metadata',
        'effects',
        'markers',
        'enabled',
        'color',
      ]);
      schema(c, 'Clip.2', path);
      neutral({ ...c, source_range: null }, path);
      const id = text(c.name, `${path}.name`);
      if (ids.has(id)) fail(`${path}.name`, 'Duplicate clip ID.');
      ids.add(id);
      let reference: unknown = c.media_reference;
      if (c.media_references !== undefined) {
        if (reference !== undefined) fail(path, 'Conflicting media references.');
        const refs = c.media_references;
        if (!refs || typeof refs !== 'object' || Array.isArray(refs))
          fail(`${path}.media_references`, 'Expected media references.');
        const keys = Object.keys(refs);
        if (keys.length !== 1 || c.active_media_reference_key !== keys[0])
          fail(`${path}.media_references`, 'Exactly one active media reference is supported.');
        reference = (refs as Obj)[keys[0]!];
      } else if (c.active_media_reference_key !== undefined)
        fail(path, 'Unexpected active media reference key.');
      const ref = object(reference, `${path}.media_reference`, [
        'OTIO_SCHEMA',
        'name',
        'metadata',
        'available_range',
        'available_image_bounds',
      ]);
      schema(ref, 'MissingReference.1', `${path}.media_reference`);
      neutral(ref, `${path}.media_reference`);
      if (
        (ref.available_range !== undefined && ref.available_range !== null) ||
        (ref.available_image_bounds !== undefined && ref.available_image_bounds !== null)
      )
        fail(`${path}.media_reference`, 'Media availability data is unsupported.');
      const referenceName = text(ref.name, `${path}.media_reference.name`);
      if (
        referenceName.includes('://') ||
        referenceName.includes('\\') ||
        referenceName.includes('/')
      )
        fail(
          `${path}.media_reference.name`,
          'Media paths and URLs are not accepted as relink hints.',
        );
      let assetId = references.get(referenceName);
      if (assetId === undefined) {
        assetId = `unresolved-import-${globalThis.crypto.randomUUID()}`;
        references.set(referenceName, assetId);
        losses.push({
          code: 'reference-identity-unverified',
          path: `${path}.media_reference.name`,
          message: 'The reference name is an untrusted relink hint, not a verified asset identity.',
          referenceName,
          assetId,
        });
      }
      const range = object(c.source_range, `${path}.source_range`, [
        'OTIO_SCHEMA',
        'start_time',
        'duration',
      ]);
      schema(range, 'TimeRange.1', `${path}.source_range`);
      const sourceInUs = readTime(range.start_time, `${path}.source_range.start_time`);
      const durationUs = readTime(range.duration, `${path}.source_range.duration`, true);
      if (
        !Number.isSafeInteger(cursor + durationUs) ||
        !Number.isSafeInteger(sourceInUs + durationUs)
      )
        fail(path, 'Time range exceeds safe integer precision.');
      const clip: VideoClipV1 = {
        id,
        kind: 'video',
        assetId,
        startUs: cursor,
        durationUs,
        sourceInUs,
      };
      cursor += durationUs;
      return clip;
    });
  }, losses);
}
