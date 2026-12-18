import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseProjectPackage } from '@joy-media/project-persistence';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import {
  createEmptyEditorProject,
  validateJoyProjectV1,
  validateSpikeProject,
} from '@joy-media/project-schema';
import * as persistenceDesktop from '@joy-media/project-persistence/desktop';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { packSavedProjectPackage, readVerifiedManagedOriginal } from './project-package-pack.js';
import { runCli } from '../cli.js';
import type { CliFlags } from '../cli.js';
import { handleProjectCommand } from './project-cmd.js';
import { withStructuredCliOutput } from '../utils/logger.js';

const projectId = 'portable-pack-fixture';
type FixtureAsset = {
  id: string;
  kind: 'audio' | 'video' | 'image';
  bytes?: number;
  sha256?: string;
  displayName: string;
};
let profile = '';
afterEach(() => {
  if (profile) rmSync(profile, { recursive: true, force: true });
  profile = '';
  vi.restoreAllMocks();
});

function seedProject(databasePath: string, assets: readonly FixtureAsset[] = []) {
  const { visual: baseVisual, timeline } = createEmptyEditorProject({
    projectId,
    title: 'Portable pack fixture',
    now: '2026-11-25T00:00:00Z',
    width: 640,
    height: 360,
    fps: 30,
  });
  const visual = {
    ...baseVisual,
    assets: Object.fromEntries(assets.map((asset) => [asset.id, asset])),
  };
  const store = new SqliteProjectHeadStore(databasePath);
  try {
    store.commit({
      projectId,
      requestKey: 'seed-project-package',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-project-package',
      bundle: {
        visual,
        timeline,
        lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
      },
    });
  } finally {
    store.close();
  }
}

function registerOriginal(
  databasePath: string,
  asset: FixtureAsset & { bytes: number; sha256: string },
  content?: Buffer,
) {
  const originals = join(profile, 'media', 'originals');
  mkdirSync(originals, { recursive: true });
  const mediaPath = join(originals, `${asset.sha256}.bin`);
  if (content === undefined) {
    const fd = openSync(mediaPath, 'w');
    try {
      ftruncateSync(fd, asset.bytes);
    } finally {
      closeSync(fd);
    }
  } else writeFileSync(mediaPath, content);
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS local_assets (
      asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL,
      sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, stored_path TEXT, created_at TEXT NOT NULL,
      descriptor_json TEXT, internal INTEGER NOT NULL DEFAULT 0
    )`);
    db.prepare(
      `INSERT INTO local_assets
      (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, internal)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
    ).run(
      asset.id,
      asset.kind,
      asset.displayName,
      asset.sha256,
      asset.bytes,
      mediaPath,
      new Date().toISOString(),
    );
  } finally {
    db.close();
  }
}

describe('saved native project package pack', () => {
  it('exports one saved universal track and refuses stale or changed-speed heads', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-saved-otio-'));
    const database = join(profile, 'projects.sqlite3');
    const initial = createEmptyEditorProject({
      projectId,
      title: 'OTIO fixture',
      now: '2026-12-06T00:00:00Z',
      width: 640,
      height: 360,
      fps: 30,
    });
    const clips = [
      {
        id: 'clip-a',
        kind: 'video' as const,
        assetId: 'asset-a',
        startUs: 0,
        durationUs: 500000,
        sourceInUs: 123456,
      },
      {
        id: 'clip-b',
        kind: 'video' as const,
        assetId: 'asset-b',
        startUs: 500000,
        durationUs: 700000,
        sourceInUs: 654321,
      },
    ];
    const timeline = {
      ...initial.timeline,
      compositions: {
        ...initial.timeline.compositions,
        root: {
          ...initial.timeline.compositions.root!,
          tracks: [{ ...initial.timeline.compositions.root!.tracks[0]!, clips }],
        },
      },
    };
    const visual = {
      ...initial.visual,
      assets: {
        'asset-a': {
          id: 'asset-a',
          kind: 'video' as const,
          displayName: 'a',
          descriptor: { mimeType: 'video/mp4', durationUs: 10_000_000 },
        },
        'asset-b': {
          id: 'asset-b',
          kind: 'video' as const,
          displayName: 'b',
          descriptor: { mimeType: 'video/mp4', durationUs: 10_000_000 },
        },
      },
      timelineTrackDeck: { schemaVersion: 1 as const, rows: [] },
      universalTimeline: {
        schemaVersion: 1 as const,
        items: clips.map((clip, index) => ({
          id: clip.id,
          compositionId: 'root',
          trackId: 'track-0',
          elementKind: 'video' as const,
          startUs: clip.startUs,
          durationUs: clip.durationUs,
          sourceInUs: clip.sourceInUs,
          source: { kind: 'asset' as const, id: clip.assetId },
          withinTrackOrder: index,
        })),
      },
    };
    const store = new SqliteProjectHeadStore(database);
    const commit = (
      requestKey: string,
      expectedRevision: string | null,
      savedTimeline: typeof timeline,
      savedVisual: typeof initial.visual = visual,
    ) =>
      store.commit({
        projectId,
        requestKey,
        expectedRevision,
        policyDigest: 'fixture',
        operationDigest: requestKey,
        bundle: {
          visual: savedVisual,
          timeline: savedTimeline,
          lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
        },
      });
    try {
      const first = commit('saved-otio-fixture', null, timeline);
      let result: unknown;
      const run = (extra: string[]) =>
        withStructuredCliOutput(
          {
            emit: (value) => {
              result = value;
            },
            diagnostics: false,
          },
          () =>
            runCli([
              'project',
              'interchange',
              'otio-export',
              '--project',
              projectId,
              '--track',
              'track-0',
              '--sqlite-path',
              database,
              '--json',
              ...extra,
            ]),
        );
      const output = join(profile, 'saved.otio');
      expect(await run(['--output', output])).toBe(0);
      expect(result).toMatchObject({
        inputKind: 'saved-project-track',
        revision: first.resultingRevision,
        trackId: 'track-0',
      });
      const exported = JSON.parse(readFileSync(output, 'utf8'));
      expect(
        exported.tracks.children[0].children.map(
          (clip: { source_range: { start_time: { value: number } } }) =>
            clip.source_range.start_time.value,
        ),
      ).toEqual([123456, 654321]);
      expect(await run(['--output', output])).toBe(1);
      const controller = new AbortController();
      const stopped = new Error('synthetic machine cancellation');
      controller.abort(stopped);
      const cancelled = join(profile, 'cancelled.otio');
      await expect(
        handleProjectCommand(['interchange', 'otio-export'], {
          json: true,
          project: projectId,
          track: 'track-0',
          sqlitePath: database,
          output: cancelled,
          machine: { signal: controller.signal },
        } as CliFlags),
      ).rejects.toBe(stopped);
      expect(existsSync(cancelled)).toBe(false);
      const captured = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const expectedOutput = join(profile, 'expected.otio');
      expect(
        await run(['--output', expectedOutput, '--expected-revision', first.resultingRevision]),
      ).toBe(0);
      expect(captured).toHaveBeenCalledWith(expect.stringContaining('"ok":true'));
      captured.mockRestore();
      const changedTimeline = {
        ...timeline,
        compositions: {
          ...timeline.compositions,
          root: {
            ...timeline.compositions.root,
            tracks: [
              {
                ...timeline.compositions.root.tracks[0]!,
                clips: [{ ...clips[0]!, playbackRate: 2 }, clips[1]!],
              },
            ],
          },
        },
      };
      const speed = commit('saved-otio-speed', first.resultingRevision, changedTimeline);
      const refused = join(profile, 'refused.otio');
      expect(await run(['--output', refused])).toBe(1);
      expect(existsSync(refused)).toBe(false);
      expect(await run(['--output', refused, '--expected-revision', first.resultingRevision])).toBe(
        1,
      );
      expect(existsSync(refused)).toBe(false);
      const contradictory = {
        ...visual,
        timelineTrackDeck: {
          schemaVersion: 1 as const,
          rows: [
            {
              compositionId: 'root',
              trackId: 'track-0',
              family: 'visual' as const,
              name: 'Visual',
              order: 0,
              enabled: false,
              locked: false,
            },
          ],
        },
      };
      commit('saved-otio-deck', speed.resultingRevision, timeline, contradictory);
      expect(await run(['--output', refused])).toBe(1);
      expect(existsSync(refused)).toBe(false);
    } finally {
      store.close();
    }
  });
  it('publishes an OTIO cut file once and previews unresolved cuts without writing a project', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-otio-'));
    const input = join(profile, 'track.json');
    const output = join(profile, 'cuts.otio');
    writeFileSync(
      input,
      JSON.stringify({
        id: 'v',
        kind: 'video',
        name: 'V',
        order: 0,
        enabled: true,
        locked: false,
        clips: [
          {
            id: 'a',
            kind: 'video',
            assetId: 'asset-a',
            startUs: 0,
            durationUs: 1001001,
            sourceInUs: 123456,
          },
        ],
      }),
    );
    let result: unknown;
    const run = (args: string[]) =>
      withStructuredCliOutput(
        {
          emit: (v) => {
            result = v;
          },
          diagnostics: false,
        },
        () => runCli(args),
      );
    expect(
      await run(['project', 'interchange', 'otio-export', input, '--output', output, '--json']),
    ).toBe(0);
    const bytes = readFileSync(output, 'utf8');
    expect(
      JSON.parse(bytes).tracks.children[0].children[0].media_references.DEFAULT_MEDIA.name,
    ).toBe('asset-a');
    expect(
      await run(['project', 'interchange', 'otio-export', input, '--output', output, '--json']),
    ).toBe(1);
    expect(readFileSync(output, 'utf8')).toBe(bytes);
    expect(await run(['project', 'interchange', 'otio-preview', output, '--json'])).toBe(0);
    expect(result).toMatchObject({
      writesFiles: false,
      clips: [{ startUs: 0, durationUs: 1001001, sourceInUs: 123456 }],
      losses: expect.arrayContaining([
        expect.objectContaining({ code: 'reference-identity-unverified' }),
      ]),
    });
    expect(readdirSync(profile).sort()).toEqual(['cuts.otio', 'track.json']);
  });
  it('prints a bounded FCPXML cut-list preview and loss report without writing output files', async () => {
    const previewDirectory = mkdtempSync(join(tmpdir(), 'joy-interchange-preview-'));
    const input = join(previewDirectory, 'cuts.json');
    writeFileSync(
      input,
      JSON.stringify({
        name: 'Synthetic cut list',
        width: 640,
        height: 360,
        frameRate: { numerator: 30000, denominator: 1001 },
        clips: [
          {
            id: 'cut-1',
            assetId: 'unresolved-asset',
            startUs: 0,
            durationUs: 1000000,
            sourceInUs: 0,
          },
        ],
      }),
    );
    let captured: unknown;
    const exitCode = await withStructuredCliOutput(
      {
        emit: (value) => {
          captured = value;
        },
        diagnostics: false,
      },
      () => runCli(['project', 'interchange', 'fcpxml-cut-list', input, '--json']),
    );
    const report = captured as {
      readonly xml?: string;
      readonly fidelityReport?: { readonly losses?: readonly { readonly code: string }[] };
    };

    expect(exitCode).toBe(0);
    expect(report).toMatchObject({
      kind: 'project-interchange-preview',
      format: 'fcpxml-1.10',
      inputKind: 'explicit-cut-list',
      projectFidelity: 'not-assessed',
      writesFiles: false,
      ok: true,
      fidelityReport: {
        losses: [expect.objectContaining({ code: 'media-unresolved' })],
        knownOmissions: expect.arrayContaining([expect.stringContaining('Linked audio')]),
      },
    });
    expect(report.xml).toContain('<fcpxml version="1.10">');
    expect(readdirSync(previewDirectory).sort()).toEqual(['cuts.json']);
  });

  it('writes one exact saved head and embeds only hash-verified managed originals', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const bytes = Buffer.from('verified local original');
    const asset = {
      id: 'managed-audio',
      kind: 'audio' as const,
      displayName: 'voice.wav',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    seedProject(database, [asset]);
    registerOriginal(database, asset, bytes);

    const result = packSavedProjectPackage(database, projectId, output);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(output, 'utf8')));
    expect(result).toMatchObject({
      kind: 'project-package-created',
      projectId,
      revision: expect.any(String),
      warnings: [],
    });
    expect(pkg.source).toMatchObject({ id: projectId, title: 'Portable pack fixture' });
    expect(pkg.documents.visual.assets).toEqual({ [asset.id]: asset });
    expect(pkg.media).toEqual([
      { asset, status: 'embedded', dataBase64: bytes.toString('base64') },
    ]);
    expect(validateJoyProjectV1(pkg.documents.visual)).toEqual([]);
    expect(validateSpikeProject(pkg.documents.timeline)).toEqual([]);
  });

  it('reports typed missing-media reasons, rejects stale revisions and never overwrites', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-refusal-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const bytes = Buffer.from('missing managed original');
    const asset = {
      id: 'unregistered-audio',
      kind: 'audio' as const,
      displayName: 'missing.wav',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    seedProject(database, [asset]);
    expect(() => packSavedProjectPackage(database, projectId, output, 'stale-revision')).toThrow(
      expect.objectContaining({ code: 'PROJECT_PACKAGE_STALE' }),
    );
    const result = packSavedProjectPackage(database, projectId, output);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(output, 'utf8')));
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_UNREGISTERED', assetId: asset.id }),
    ]);
    expect(pkg.media).toEqual([{ asset, status: 'missing', missingReason: 'unavailable' }]);
    const existing = readFileSync(output);
    expect(() => packSavedProjectPackage(database, projectId, output)).toThrow(
      expect.objectContaining({ code: 'PROJECT_PACKAGE_OUTPUT_EXISTS' }),
    );
    expect(readFileSync(output)).toEqual(existing);
    expect(readdirSync(profile).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('distinguishes unavailable files from changed managed originals without following stored paths', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-media-status-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const source = Buffer.from('managed media bytes');
    const hash = createHash('sha256').update(source).digest('hex');
    const unregistered = {
      id: 'unregistered',
      kind: 'audio' as const,
      displayName: 'u.wav',
      bytes: source.length,
      sha256: hash,
    };
    const missingHash = createHash('sha256').update('missing source').digest('hex');
    const missing = {
      id: 'missing',
      kind: 'video' as const,
      displayName: 'm.mp4',
      bytes: source.length,
      sha256: missingHash,
    };
    const changed = {
      id: 'changed',
      kind: 'image' as const,
      displayName: 'c.png',
      bytes: source.length,
      sha256: hash,
    };
    const outside = {
      id: 'outside-path',
      kind: 'audio' as const,
      displayName: 'outside.wav',
      bytes: source.length,
      sha256: hash,
    };
    seedProject(database, [unregistered, missing, changed, outside]);
    registerOriginal(database, changed, source);
    const changedPath = join(profile, 'media', 'originals', `${hash}.bin`);
    writeFileSync(changedPath, Buffer.from('xanaged media bytes'));
    const missingPath = join(profile, 'media', 'originals', `${missingHash}.bin`);
    const externalMedia = join(profile, 'outside.bin');
    writeFileSync(externalMedia, source);
    const db = new DatabaseSync(database);
    try {
      db.prepare(
        'INSERT INTO local_assets (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, internal) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
      ).run(
        missing.id,
        missing.kind,
        missing.displayName,
        missing.sha256,
        missing.bytes,
        missingPath,
        new Date().toISOString(),
      );
      db.prepare(
        'INSERT INTO local_assets (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, internal) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
      ).run(
        outside.id,
        outside.kind,
        outside.displayName,
        outside.sha256,
        outside.bytes,
        externalMedia,
        new Date().toISOString(),
      );
    } finally {
      db.close();
    }

    const result = packSavedProjectPackage(database, projectId, output);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(output, 'utf8')));
    expect(result.warnings).toEqual([
      expect.objectContaining({
        code: 'PROJECT_PACKAGE_MEDIA_UNREGISTERED',
        assetId: unregistered.id,
      }),
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_MISSING', assetId: missing.id }),
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_CHANGED', assetId: changed.id }),
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_CHANGED', assetId: outside.id }),
    ]);
    expect(pkg.media).toEqual([
      { asset: unregistered, status: 'missing', missingReason: 'unavailable' },
      { asset: missing, status: 'missing', missingReason: 'unavailable' },
      { asset: changed, status: 'missing', missingReason: 'integrity-mismatch' },
      { asset: outside, status: 'missing', missingReason: 'integrity-mismatch' },
    ]);
  });

  it('rejects managed-original roots redirected by a directory junction', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-junction-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const bytes = Buffer.from('managed under expected root');
    const asset = {
      id: 'junction-asset',
      kind: 'audio' as const,
      displayName: 'managed.wav',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    seedProject(database, [asset]);
    registerOriginal(database, asset, bytes);
    const originals = join(profile, 'media', 'originals');
    const external = join(profile, 'external-originals');
    mkdirSync(external);
    writeFileSync(join(external, `${asset.sha256}.bin`), bytes);
    rmSync(originals, { recursive: true });
    symlinkSync(external, originals, process.platform === 'win32' ? 'junction' : 'dir');

    const result = packSavedProjectPackage(database, projectId, output);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(output, 'utf8')));
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_CHANGED', assetId: asset.id }),
    ]);
    expect(pkg.media).toEqual([{ asset, status: 'missing', missingReason: 'integrity-mismatch' }]);
  });

  it('keeps warnings bounded and redacts path-like asset IDs before publishing', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-warning-bound-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const assets: FixtureAsset[] = [
      { id: 'C:\\private\\customer.wav', kind: 'audio', displayName: 'private.wav' },
      ...Array.from({ length: 79 }, (_, index) => ({
        id: `missing-${index}`,
        kind: 'audio' as const,
        displayName: 'missing.wav',
      })),
    ];
    seedProject(database, assets);

    const result = packSavedProjectPackage(database, projectId, output);
    const serializedResult = JSON.stringify(result);
    expect(result.warnings).toHaveLength(32);
    expect(result.warningsOmitted).toBe(48);
    expect(result.warnings[0]).toMatchObject({ assetId: 'redacted-asset-id' });
    expect(serializedResult).not.toContain('customer.wav');
    expect(serializedResult.length).toBeLessThan(8000);
  });

  it('fills legacy media manifest integrity from verified originals without changing saved documents', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-legacy-asset-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const bytes = Buffer.from('legacy managed audio');
    const legacyAsset = { id: 'legacy-audio', kind: 'audio' as const, displayName: 'legacy.wav' };
    seedProject(database, [legacyAsset]);
    const originals = join(profile, 'media', 'originals');
    mkdirSync(originals, { recursive: true });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const mediaPath = join(originals, `${sha256}.bin`);
    writeFileSync(mediaPath, bytes);
    const db = new DatabaseSync(database);
    try {
      db.exec(`CREATE TABLE local_assets (
        asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL,
        sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, stored_path TEXT,
        created_at TEXT NOT NULL, descriptor_json TEXT, internal INTEGER NOT NULL DEFAULT 0
      )`);
      db.prepare(
        'INSERT INTO local_assets (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, internal) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
      ).run(
        legacyAsset.id,
        legacyAsset.kind,
        legacyAsset.displayName,
        sha256,
        bytes.length,
        mediaPath,
        new Date().toISOString(),
      );
    } finally {
      db.close();
    }

    const result = packSavedProjectPackage(database, projectId, output);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(output, 'utf8')));
    expect(result.warnings).toEqual([]);
    expect(pkg.documents.visual.assets).toEqual({ [legacyAsset.id]: legacyAsset });
    expect(pkg.media).toEqual([
      {
        asset: { ...legacyAsset, sha256, bytes: bytes.length },
        status: 'embedded',
        dataBase64: bytes.toString('base64'),
      },
    ]);
  });

  it('does not read a file whose opened size exceeds the resolver-approved media size', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-bounded-read-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const expected = Buffer.from('x');
    const asset = {
      id: 'raced-media',
      kind: 'audio' as const,
      displayName: 'raced.wav',
      bytes: expected.length,
      sha256: createHash('sha256').update(expected).digest('hex'),
    };
    seedProject(database, [asset]);
    const originals = join(profile, 'media', 'originals');
    mkdirSync(originals, { recursive: true });
    const mediaPath = join(originals, `${asset.sha256}.bin`);
    const fd = openSync(mediaPath, 'w');
    try {
      ftruncateSync(fd, 32 * 1024 * 1024);
    } finally {
      closeSync(fd);
    }
    vi.spyOn(persistenceDesktop, 'resolveNativeProjectOriginal').mockReturnValue({
      status: 'ready',
      path: mediaPath,
      sha256: asset.sha256,
      bytes: expected.length,
    });
    const result = packSavedProjectPackage(database, projectId, output);

    expect(result.warnings).toEqual([
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_CHANGED', assetId: asset.id }),
    ]);
  });

  it('rejects a managed pathname replaced after the approved descriptor is opened', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-opened-path-race-'));
    const database = join(profile, 'projects.sqlite3');
    seedProject(database);
    const originals = join(profile, 'media', 'originals');
    mkdirSync(originals, { recursive: true });
    const expected = Buffer.from('approved original bytes');
    const sha256 = createHash('sha256').update(expected).digest('hex');
    const mediaPath = join(originals, `${sha256}.bin`);
    const detachedPath = join(originals, 'detached-original.bin');
    writeFileSync(mediaPath, expected);

    const result = readVerifiedManagedOriginal(database, mediaPath, sha256, expected.length, () => {
      renameSync(mediaPath, detachedPath);
      writeFileSync(mediaPath, Buffer.from('replacement media bytes'));
    });

    expect(result).toEqual({ status: 'changed' });
  });

  it('marks media above the Desktop aggregate cap missing without reading or publishing it', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-cap-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const asset = {
      id: 'oversized-audio',
      kind: 'audio' as const,
      displayName: 'large.wav',
      bytes: 128 * 1024 * 1024 + 1,
      sha256: 'a'.repeat(64),
    };
    seedProject(database, [asset]);
    registerOriginal(database, asset);
    const result = packSavedProjectPackage(database, projectId, output);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(output, 'utf8')));
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_OVER_CAP', assetId: asset.id }),
    ]);
    expect(pkg.media).toEqual([{ asset, status: 'missing', missingReason: 'size-limit' }]);
  });

  it('refuses a trashed native head with a typed scope error and no stage file', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-trashed-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    seedProject(database);
    const store = new SqliteProjectHeadStore(database);
    const expectedRevision = store.readHead(projectId)!.revision;
    const policyDigest = createHash('sha256')
      .update('joy-media-cli-native-project-lifecycle-v1', 'utf8')
      .digest('hex');
    const operationDigest = createHash('sha256')
      .update(
        JSON.stringify({
          version: 1,
          operation: 'project.trash',
          projectId,
          expectedRevision,
          expectedGeneration: 0,
          approval: 'explicit-cli-apply',
        }),
        'utf8',
      )
      .digest('hex');
    store.transitionProjectLifecycle({
      action: 'trash',
      projectId,
      requestKey: 'trash-project-package-test',
      expectedRevision,
      expectedGeneration: 0,
      policyDigest,
      operationDigest,
    });
    store.close();

    expect(() => packSavedProjectPackage(database, projectId, output)).toThrow(
      expect.objectContaining({ code: 'PROJECT_PACKAGE_SCOPE_INVALID' }),
    );
    expect(existsSync(output)).toBe(false);
    expect(readdirSync(profile).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('exports XMEML and CapCut/Jianying drafts with fidelity sidecars, refuses overwrite, and previews/imports Clip.1/Clip.2 plain OTIO', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-xchg-cli-pack-'));
    const database = join(profile, 'projects.sqlite3');
    const projectsRoot = join(profile, 'projects');
    const inputDoc = join(profile, 'interchange-input.json');
    writeFileSync(
      inputDoc,
      JSON.stringify({
        name: 'پروژهٔ_CLI_测试',
        width: 1920,
        height: 1080,
        frameRate: { numerator: 30000, denominator: 1001 },
        durationUs: 1_001_000,
        assets: [
          {
            id: 'a-1',
            kind: 'video',
            name: 'ویدیو_می‌خواهم_测试.mp4',
            relinkHint: 'E:\\مدیا\\خام\\测试.mp4',
            width: 1920,
            height: 1080,
            durationUs: 2_002_000,
            frameRate: { numerator: 30000, denominator: 1001 },
            hasVideo: true,
            hasAudio: true,
          },
        ],
        tracks: [
          {
            id: 'v1',
            kind: 'video',
            name: 'V1',
            order: 0,
            lane: 0,
            enabled: true,
            locked: false,
            clips: [
              {
                id: 'c1',
                kind: 'video',
                name: 'Cut 1',
                assetId: 'a-1',
                startUs: 0,
                durationUs: 1_001_000,
                sourceInUs: 0,
                transform: { x: 100, y: -50, scaleX: 1, scaleY: 1, rotationDeg: 5 },
              },
            ],
          },
        ],
        markers: [{ id: 'm1', timeUs: 333_667, label: 'نشانگر_۱' }],
      }),
    );

    let captured: unknown;
    const run = (args: string[]) =>
      withStructuredCliOutput(
        {
          emit: (v) => {
            captured = v;
          },
          diagnostics: false,
        },
        () => runCli(args),
      );

    const xmemlOut = join(profile, 'timeline.xml');
    expect(
      await run([
        'project',
        'interchange',
        'xmeml-export',
        inputDoc,
        '--output',
        xmemlOut,
        '--json',
      ]),
    ).toBe(0);
    expect(existsSync(xmemlOut)).toBe(true);
    expect(existsSync(`${xmemlOut}.fidelity.json`)).toBe(true);
    expect(JSON.parse(readFileSync(`${xmemlOut}.fidelity.json`, 'utf8'))).toMatchObject({
      format: 'xmeml-5',
      direction: 'export',
      counts: { tracks: 1, clips: 1, markers: 1 },
    });
    const originalXmeml = readFileSync(xmemlOut, 'utf8');
    expect(
      await run([
        'project',
        'interchange',
        'xmeml-export',
        inputDoc,
        '--output',
        xmemlOut,
        '--json',
      ]),
    ).toBe(1);
    expect(captured).toMatchObject({ type: 'error', code: 'PROJECT_INTERCHANGE_OUTPUT_EXISTS' });
    expect(readFileSync(xmemlOut, 'utf8')).toBe(originalXmeml);

    const jianyingDir = join(profile, 'jy-draft');
    expect(
      await run([
        'project',
        'interchange',
        'jianying-export',
        inputDoc,
        '--output',
        jianyingDir,
        '--json',
      ]),
    ).toBe(0);
    expect(existsSync(join(jianyingDir, 'draft_content.json'))).toBe(true);
    expect(existsSync(join(jianyingDir, 'draft_meta_info.json'))).toBe(true);
    expect(existsSync(`${jianyingDir}.fidelity.json`)).toBe(true);

    expect(
      await run([
        'project',
        'interchange',
        'jianying-import',
        jianyingDir,
        '--project',
        'jy-cli-imported',
        '--idempotency-key',
        'jy-req-1',
        '--projects-root',
        projectsRoot,
        '--sqlite-path',
        database,
        '--json',
      ]),
    ).toBe(0);
    const prepared = captured as { readonly archiveDigest: string; readonly writesFiles: boolean };
    expect(prepared.writesFiles).toBe(false);
    expect(
      await run([
        'project',
        'interchange',
        'jianying-import',
        jianyingDir,
        '--project',
        'jy-cli-imported',
        '--idempotency-key',
        'jy-req-1',
        '--projects-root',
        projectsRoot,
        '--sqlite-path',
        database,
        '--apply',
        '--expected-archive-digest',
        prepared.archiveDigest,
        '--json',
      ]),
    ).toBe(0);
    expect(captured).toMatchObject({
      kind: 'project-interchange-imported',
      projectId: 'jy-cli-imported',
    });

    const clip1Otio = join(profile, 'clip1.otio');
    writeFileSync(
      clip1Otio,
      JSON.stringify({
        OTIO_SCHEMA: 'Timeline.1',
        name: 'Clip1 Preview',
        tracks: {
          OTIO_SCHEMA: 'Stack.1',
          children: [
            {
              OTIO_SCHEMA: 'Track.1',
              name: 'V1',
              kind: 'Video',
              children: [
                {
                  OTIO_SCHEMA: 'Clip.1',
                  name: 'C1',
                  media_reference: {
                    OTIO_SCHEMA: 'ExternalReference.1',
                    name: 'src.mov',
                    target_url: 'file:///ext/src.mov',
                  },
                  source_range: {
                    OTIO_SCHEMA: 'TimeRange.1',
                    start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 24, rate: 24 },
                    duration: { OTIO_SCHEMA: 'RationalTime.1', value: 48, rate: 24 },
                  },
                },
              ],
            },
          ],
          markers: [],
        },
      }),
    );
    expect(await run(['project', 'interchange', 'otio-preview', clip1Otio, '--json'])).toBe(0);
    expect(captured).toMatchObject({
      kind: 'project-interchange-preview',
      format: 'otio',
      ok: true,
      writesFiles: false,
      clips: [{ startUs: 0, durationUs: 2_000_000, sourceInUs: 1_000_000 }],
    });
  });
});
