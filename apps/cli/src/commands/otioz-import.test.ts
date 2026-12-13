import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { exportOtioCuts } from '@joy-media/timeline-engine';
import {
  openProjectFolder,
  readSavedProjectHeadFromDatabase,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { runCli } from '../cli.js';
import { probeOtiozVideoBytes } from './otioz-import.js';

const roots: string[] = [];
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function box(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, 'ascii');
  return Buffer.concat([head, body]);
}
const u32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value, 0);
  return bytes;
};

/** A structurally real 64x64 30 fps three-frame AVC MP4, small enough for fixtures. */
function mp4Bytes(seed = 7, brand = 'isom', codec = 'avc1'): Buffer {
  const width = 64,
    height = 64,
    timescale = 15360,
    delta = 512,
    frames = 3;
  const ftyp = box(
    'ftyp',
    Buffer.concat([Buffer.from(brand, 'ascii'), u32(0), Buffer.from('isomiso2avc1mp41', 'ascii')]),
  );
  const mdat = box('mdat', Buffer.alloc(64, seed));
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(100, 16);
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(1, 12);
  tkhd.writeUInt32BE(width * 65536, 76);
  tkhd.writeUInt32BE(height * 65536, 80);
  const mdhd = Buffer.alloc(24);
  mdhd.writeUInt32BE(timescale, 12);
  mdhd.writeUInt32BE(frames * delta, 16);
  const hdlr = Buffer.alloc(25);
  hdlr.write('vide', 8, 'ascii');
  const sampleEntry = Buffer.alloc(86);
  sampleEntry.writeUInt32BE(86, 0);
  sampleEntry.write(codec, 4, 'ascii');
  sampleEntry.writeUInt16BE(1, 14);
  sampleEntry.writeUInt16BE(width, 32);
  sampleEntry.writeUInt16BE(height, 34);
  const stsd = box('stsd', Buffer.concat([u32(0), u32(1), sampleEntry]));
  const stts = box('stts', Buffer.concat([u32(0), u32(1), u32(frames), u32(delta)]));
  // Three samples tile the 64-byte mdat payload exactly, one chunk at its start.
  const stsz = box('stsz', Buffer.concat([u32(0), u32(0), u32(frames), u32(20), u32(20), u32(24)]));
  const stsc = box('stsc', Buffer.concat([u32(0), u32(1), u32(1), u32(frames), u32(1)]));
  const stco = box('stco', Buffer.concat([u32(0), u32(1), u32(ftyp.length + 8)]));
  const stbl = box('stbl', Buffer.concat([stsd, stts, stsz, stsc, stco]));
  const minf = box('minf', Buffer.concat([box('vmhd', Buffer.alloc(12)), stbl]));
  const mdia = box('mdia', Buffer.concat([box('mdhd', mdhd), box('hdlr', hdlr), minf]));
  const trak = box('trak', Buffer.concat([box('tkhd', tkhd), mdia]));
  const moov = box('moov', Buffer.concat([box('mvhd', mvhd), trak]));
  return Buffer.concat([ftyp, mdat, moov]);
}

interface FixtureMedia {
  readonly name: string;
  readonly bytes: Buffer;
}

function timelineFixture(
  clips: { id: string; assetId: string; startUs: number; sourceInUs: number; durationUs: number }[],
  media: FixtureMedia[],
) {
  const exported = exportOtioCuts({
    id: 't',
    kind: 'video',
    name: 'Video',
    order: 0,
    enabled: true,
    locked: false,
    clips: clips.map((clip) => ({ ...clip, kind: 'video' as const })),
  });
  if (!exported.ok) throw new Error('fixture refused');
  const timeline = exported.value as any;
  const byAsset = new Map(
    media.map((item) => [item.name.replace(/^media\//u, '').replace(/\.(mp4|mov)$/u, ''), item]),
  );
  for (const clip of timeline.tracks.children[0].children) {
    const assetId = clip.media_references.DEFAULT_MEDIA.name as string;
    const item = byAsset.get(assetId)!;
    clip.media_references.DEFAULT_MEDIA = {
      OTIO_SCHEMA: 'ExternalReference.1',
      name: assetId,
      target_url: item.name,
    };
  }
  return timeline;
}

function archiveBytes(timeline: unknown, media: FixtureMedia[]): Buffer {
  const entries: Record<string, Uint8Array> = {
    'version.txt': strToU8('1.0.0'),
    'content.otio': strToU8(JSON.stringify(timeline)),
  };
  for (const item of media) entries[item.name] = new Uint8Array(item.bytes);
  return Buffer.from(zipSync(entries, { level: 0 }));
}

function fixture(options?: {
  media?: FixtureMedia[];
  clips?: {
    id: string;
    assetId: string;
    startUs: number;
    sourceInUs: number;
    durationUs: number;
  }[];
}) {
  const root = mkdtempSync(join(tmpdir(), 'joy-otioz-import-test-'));
  roots.push(root);
  const first = mp4Bytes(7);
  const second = mp4Bytes(9);
  const media = options?.media ?? [
    { name: `media/${sha(first)}.mp4`, bytes: first },
    { name: `media/${sha(second)}.mp4`, bytes: second },
  ];
  const clips =
    options?.clips ??
    media.map((item, index) => ({
      id: `clip-${index}`,
      assetId: item.name.slice(6, -4),
      startUs: index === 0 ? 0 : 98023,
      sourceInUs: index === 0 ? 1977 : 445,
      durationUs: index === 0 ? 98023 : 99555,
    }));
  const archive = archiveBytes(timelineFixture(clips, media), media);
  const archivePath = join(root, 'input.otioz');
  writeFileSync(archivePath, archive, { flag: 'wx' });
  return {
    root,
    archivePath,
    archive,
    digest: sha(archive),
    media,
    first,
    second,
    target: 'otioz-import-target',
    database: join(root, 'profile', 'joy-media.sqlite3'),
    projectsRoot: join(root, 'projects'),
  };
}

function args(f: ReturnType<typeof fixture>) {
  return [
    'project',
    'interchange',
    'otio-import',
    f.archivePath,
    '--project',
    f.target,
    '--idempotency-key',
    'otioz-import-request',
    '--projects-root',
    f.projectsRoot,
    '--sqlite-path',
    f.database,
    '--json',
  ];
}

function response(stdout: { mock: { calls: readonly (readonly unknown[])[] } }) {
  return JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
}

function inventory(root: string) {
  const found: { path: string; sha256: string }[] = [];
  function visit(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) visit(p);
      else if (entry.isFile())
        found.push({ path: relative(root, p), sha256: sha(readFileSync(p)) });
    }
  }
  visit(root);
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

function catalogFolder(f: ReturnType<typeof fixture>) {
  const catalog = new SqliteProjectFolderCatalog(f.database, { readOnly: true });
  try {
    const rows = catalog.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.projectId).toBe(f.target);
    expect(rows[0]?.binding).toBeDefined();
    return rows[0]!;
  } finally {
    catalog.close();
  }
}

describe('owned OTIOZ import', () => {
  it('prepares read-only with exact cuts, owned media identities and an inferred format', async () => {
    const f = fixture();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(await runCli(args(f))).toBe(0);
    const prepared = response(stdout);
    expect(prepared).toMatchObject({
      kind: 'project-interchange-import-prepared',
      projectId: f.target,
      archiveDigest: f.digest,
      approvalRequired: true,
      writesFiles: false,
      inferredFormat: {
        width: 64,
        height: 64,
        fps: 30,
        durationUs: 197578,
        basis: 'embedded-media-structure',
      },
    });
    expect(prepared.cuts.map((c: any) => [c.startUs, c.sourceInUs, c.durationUs])).toEqual([
      [0, 1977, 98023],
      [98023, 445, 99555],
    ]);
    expect(prepared.media.map((m: any) => m.sha256)).toEqual([sha(f.first), sha(f.second)]);
    expect(
      prepared.media.every(
        (m: any) =>
          m.container === 'mp4' &&
          m.codec === 'avc1' &&
          m.frameRate.num === 30 &&
          m.frameRate.den === 1,
      ),
    ).toBe(true);
    expect(prepared.losses.map((l: any) => l.code)).toEqual(
      expect.arrayContaining([
        'project-format-inferred',
        'cut-only-import',
        'media-structure-verified',
      ]),
    );
    expect(prepared.cuts[0].assetId).toMatch(/^asset-[a-f0-9]{64}$/u);
    expect(existsSync(f.database)).toBe(false);
    expect(existsSync(f.projectsRoot)).toBe(false);
    expect(sha(readFileSync(f.archivePath))).toBe(f.digest);
  });

  it('applies through the folder transaction, owns the exact bytes, and replays the same-key receipt after a later edit', async () => {
    const f = fixture();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const apply = [...args(f), '--apply', '--expected-archive-digest', f.digest];
    expect(await runCli(apply)).toBe(0);
    const imported = response(stdout);
    expect(imported).toMatchObject({
      kind: 'project-interchange-imported',
      projectId: f.target,
      baseRevision: null,
      resultingRevision: expect.any(String),
      replayed: false,
      archiveDigest: f.digest,
    });
    const record = catalogFolder(f);
    for (const bytes of [f.first, f.second])
      expect(readFileSync(join(record.root, 'assets', sha(bytes) + '.bin'))).toEqual(bytes);
    const opened = await openProjectFolder(
      record.root,
      f.target,
      'write',
      undefined,
      record.binding,
    );
    if (!opened.ok) throw new Error(opened.message);
    let laterRevision: string;
    try {
      const verified = await withProjectFolderOperation(opened.value, f.target, true, (db) => {
        const head = readSavedProjectHeadFromDatabase(db, f.target)!;
        expect(head.revision).toBe(imported.resultingRevision);
        const track = head.bundle.timeline.compositions.root!.tracks.find(
          (t) => t.family === 'visual',
        )!;
        expect(track.clips.map((c: any) => [c.startUs, c.sourceInUs, c.durationUs])).toEqual([
          [0, 1977, 98023],
          [98023, 445, 99555],
        ]);
        const assets = Object.values(head.bundle.visual.assets);
        expect(assets.map((a) => a.sha256).sort()).toEqual([sha(f.first), sha(f.second)].sort());
        expect(assets.every((a) => a.kind === 'video' && !a.originalIdentity)).toBe(true);
        expect(head.bundle.visual.universalTimeline!.items).toHaveLength(2);
        expect(head.bundle.visual.timelineTrackDeck!.rows.map((r) => r.trackId).sort()).toEqual([
          'track-0',
          'track-1',
        ]);
        expect(track.clips.every((c: any) => assets.some((a) => a.id === c.assetId))).toBe(true);
        expect(head.bundle.lookInstances.id).toBe(f.target);
        const store = new SqliteProjectHeadStore({ database: db });
        try {
          return store.commit({
            projectId: f.target,
            requestKey: 'later-title',
            expectedRevision: head.revision,
            policyDigest: 'test',
            operationDigest: 'later-edit',
            bundle: { ...head.bundle, visual: { ...head.bundle.visual, title: 'Later title' } },
          });
        } finally {
          store.close();
        }
      });
      if (!verified.ok) throw new Error(verified.message);
      laterRevision = verified.value.resultingRevision;
    } finally {
      await opened.value.close();
    }
    const before = inventory(record.root);
    expect(await runCli(apply)).toBe(0);
    const replayed = response(stdout);
    expect(replayed).toMatchObject({
      kind: 'project-interchange-imported',
      resultingRevision: imported.resultingRevision,
      replayed: true,
    });
    expect(inventory(record.root)).toEqual(before);
    expect(await runCli(['project', 'show', f.target, '--sqlite-path', f.database, '--json'])).toBe(
      0,
    );
    expect(response(stdout)).toMatchObject({
      source: 'folder',
      revision: laterRevision,
      title: 'Later title',
    });
    expect(sha(readFileSync(f.archivePath))).toBe(f.digest);
  });

  it('refuses apply without the reviewed digest or with changed bytes, before any write', async () => {
    const f = fixture();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await runCli([...args(f), '--apply'])).toBe(1);
    expect(response(stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_DIGEST_REQUIRED',
    });
    expect(await runCli([...args(f), '--apply', '--expected-archive-digest', '0'.repeat(64)])).toBe(
      1,
    );
    expect(response(stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_DIGEST_MISMATCH',
    });
    expect(await runCli([...args(f), '--apply', '--expected-archive-digest', 'not-a-digest'])).toBe(
      1,
    );
    expect(response(stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_DIGEST_INVALID',
    });
    expect(existsSync(f.database)).toBe(false);
    expect(existsSync(f.projectsRoot)).toBe(false);
  });

  it('refuses a different request for a completed project ID, preserving its content', async () => {
    const f = fixture();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const apply = [...args(f), '--apply', '--expected-archive-digest', f.digest];
    expect(await runCli(apply)).toBe(0);
    const record = catalogFolder(f);
    const before = inventory(record.root);
    expect(
      await runCli(apply.map((x) => (x === 'otioz-import-request' ? 'different-request' : x))),
    ).toBe(1);
    expect(response(stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_IMPORT_PROJECT_CONFLICT',
    });
    expect(inventory(record.root)).toEqual(before);
    expect(catalogFolder(f).root).toBe(record.root);
  });

  it('rejects a damaged archive on prepare and apply without writing', async () => {
    const f = fixture();
    const corrupted = Buffer.from(f.archive);
    const firstData = 30 + corrupted.readUInt16LE(26) + corrupted.readUInt16LE(28);
    corrupted[firstData] = corrupted[firstData]! ^ 1;
    writeFileSync(f.archivePath, corrupted);
    const digest = sha(corrupted);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await runCli(args(f))).toBe(1);
    expect(response(stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_INPUT_INVALID',
    });
    expect(await runCli([...args(f), '--apply', '--expected-archive-digest', digest])).toBe(1);
    expect(response(stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_INPUT_INVALID',
    });
    expect(existsSync(f.database)).toBe(false);
    expect(existsSync(f.projectsRoot)).toBe(false);
  });

  it('rejects unsupported media bytes and a declared-identity mismatch before publication', async () => {
    const text = fixture({
      media: [{ name: 'media/a.mp4', bytes: Buffer.from('owned synthetic media') }],
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await runCli(args(text))).toBe(1);
    expect(response(stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_MEDIA_INVALID',
    });
    expect(existsSync(text.database)).toBe(false);
    expect(existsSync(text.projectsRoot)).toBe(false);
    const bytes = mp4Bytes();
    const mismatch = fixture({ media: [{ name: `media/${'0'.repeat(64)}.mp4`, bytes }] });
    expect(await runCli(args(mismatch))).toBe(1);
    expect(response(stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_MEDIA_INVALID',
    });
    expect(existsSync(mismatch.projectsRoot)).toBe(false);
  });

  it('rejects unreferenced embedded media and unsupported timeline fields with explicit losses', async () => {
    const f = fixture();
    const extra = mp4Bytes(11);
    const timeline = timelineFixture(
      [
        {
          id: 'clip-0',
          assetId: f.media[0]!.name.slice(6, -4),
          startUs: 0,
          sourceInUs: 0,
          durationUs: 100000,
        },
      ],
      [f.media[0]!],
    );
    const withExtra = archiveBytes(timeline, [
      f.media[0]!,
      { name: `media/${sha(extra)}.mp4`, bytes: extra },
    ]);
    writeFileSync(f.archivePath, withExtra);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await runCli(args(f))).toBe(1);
    expect(response(stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_UNSUPPORTED',
      losses: [expect.objectContaining({ code: 'unreferenced-media' })],
    });
    const effected = timelineFixture(
      [
        {
          id: 'clip-0',
          assetId: f.media[0]!.name.slice(6, -4),
          startUs: 0,
          sourceInUs: 0,
          durationUs: 100000,
        },
      ],
      [f.media[0]!],
    );
    (effected as any).tracks.children[0].children[0].effects = [
      { OTIO_SCHEMA: 'Effect.1', name: 'blur' },
    ];
    writeFileSync(f.archivePath, archiveBytes(effected, [f.media[0]!]));
    expect(await runCli(args(f))).toBe(1);
    expect(response(stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_UNSUPPORTED',
    });
    expect(existsSync(f.projectsRoot)).toBe(false);
  });

  it('probes container structure from bytes only', () => {
    expect(probeOtiozVideoBytes(mp4Bytes())).toMatchObject({
      container: 'mp4',
      codec: 'avc1',
      width: 64,
      height: 64,
      durationUs: 100000,
      frameRate: { num: 30, den: 1 },
    });
    expect(probeOtiozVideoBytes(mp4Bytes(7, 'qt  ')).container).toBe('mov');
    expect(probeOtiozVideoBytes(mp4Bytes(7, 'isom', 'hvc1')).codec).toBe('hvc1');
    expect(() => probeOtiozVideoBytes(mp4Bytes(7, 'isom', 'mp4v'))).toThrow();
    expect(() => probeOtiozVideoBytes(Buffer.from('not media'))).toThrow();
    const truncated = mp4Bytes();
    expect(() => probeOtiozVideoBytes(truncated.subarray(0, truncated.length - 10))).toThrow();
    const intact = mp4Bytes();
    const ftypEnd = intact.readUInt32BE(0);
    const mdatEnd = ftypEnd + intact.readUInt32BE(ftypEnd);
    const noMdat = Buffer.concat([intact.subarray(0, ftypEnd), intact.subarray(mdatEnd)]);
    expect(() => probeOtiozVideoBytes(noMdat)).toThrow();
  });

  it('refuses media whose declared samples do not map into the media data', () => {
    const at = (buf: Buffer, type: string) => buf.indexOf(type, 0, 'ascii');
    const outside = mp4Bytes();
    outside.writeUInt32BE(0, at(outside, 'stco') + 12);
    expect(() => probeOtiozVideoBytes(outside)).toThrow();
    const countMismatch = mp4Bytes();
    countMismatch.writeUInt32BE(0, at(countMismatch, 'stsz') + 12);
    expect(() => probeOtiozVideoBytes(countMismatch)).toThrow();
    const wrongDescription = mp4Bytes();
    wrongDescription.writeUInt32BE(2, at(wrongDescription, 'stsc') + 20);
    expect(() => probeOtiozVideoBytes(wrongDescription)).toThrow();
    const oversized = mp4Bytes();
    oversized.writeUInt32BE(1000, at(oversized, 'stsz') + 16);
    expect(() => probeOtiozVideoBytes(oversized)).toThrow();
    const noMapping = mp4Bytes();
    const stszAt = at(noMapping, 'stsz') - 4;
    const stszSize = noMapping.readUInt32BE(stszAt);
    const stripped = Buffer.concat([
      noMapping.subarray(0, stszAt),
      noMapping.subarray(stszAt + stszSize),
    ]);
    expect(() => probeOtiozVideoBytes(stripped)).toThrow();
  });

  const qualifiedFixture =
    process.env.JOY_MEDIA_TEST_FIXTURE_ROOT === undefined
      ? 'C:/jgp/v114-overnight-20261205/xchg01-otioz-native-final-20261206/saved-native-bundle.otioz'
      : join(qualifiedTestRoot(), 'inputs', 'saved-native-bundle.otioz');
  it.skipIf(!existsSync(qualifiedFixture))(
    'imports the genuine saved-project bundle with exact cuts and independently hashed owned originals',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'joy-otioz-import-qualified-'));
      roots.push(root);
      const data = readFileSync(qualifiedFixture);
      const archivePath = join(root, 'saved-native-bundle.otioz');
      writeFileSync(archivePath, data);
      const database = join(root, 'profile', 'joy-media.sqlite3');
      const projectsRoot = join(root, 'projects');
      const base = [
        'project',
        'interchange',
        'otio-import',
        archivePath,
        '--project',
        'qualified-otioz-import',
        '--idempotency-key',
        'qualified-request',
        '--projects-root',
        projectsRoot,
        '--sqlite-path',
        database,
        '--json',
      ];
      const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      expect(await runCli(base)).toBe(0);
      const prepared = response(stdout);
      expect(prepared.cuts.map((c: any) => [c.startUs, c.sourceInUs, c.durationUs])).toEqual([
        [0, 1977, 98023],
        [98023, 445, 99555],
      ]);
      expect(prepared.media.map((m: any) => m.sha256).sort()).toEqual([
        '56dfc23b34b66434708119efa46b86f8cde40d9349f056877fc08c335606e566',
        '7b07f1384a4ad186f6b1538662988d3833a7e2b92c0875f5c3122905f91bc771',
      ]);
      expect(
        await runCli([...base, '--apply', '--expected-archive-digest', prepared.archiveDigest]),
      ).toBe(0);
      expect(response(stdout)).toMatchObject({
        kind: 'project-interchange-imported',
        resultingRevision: expect.any(String),
      });
      const catalog = new SqliteProjectFolderCatalog(database, { readOnly: true });
      const record = catalog.list()[0]!;
      catalog.close();
      for (const expected of prepared.media) {
        const owned = readFileSync(join(record.root, 'assets', expected.sha256 + '.bin'));
        expect(sha(owned)).toBe(expected.sha256);
        expect(owned.length).toBe(expected.bytes);
      }
      expect(sha(readFileSync(qualifiedFixture))).toBe(sha(data));
    },
  );
});
