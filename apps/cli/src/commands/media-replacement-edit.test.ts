import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import { SqliteProjectHeadStore, type ProjectHead } from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { createJoyEditorOperationDescriptor } from '@joy-media/agent-tools';
import { runCli, type CliFlags } from '../cli.js';
import { handleEditCommand } from './edit-cmd.js';
import { compileMediaReplacement, prepareMediaReplacement } from './media-replacement-edit.js';

const projectId = 'media-recovery-test';
const missing = 'unresolved-import-' + 'a'.repeat(64);
const bytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9sAAAAASUVORK5CYII=',
  'base64',
);
const sha = createHash('sha256').update(bytes).digest('hex');
const replacement = 'joylib-' + sha;

function fixture(): ProjectDocumentBundle {
  const { timeline, visual } = createEmptyEditorProject({
    projectId,
    title: 'Missing image recovery',
    now: '2026-11-28T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
    durationUs: 1_000_000,
  });
  const clip = {
    id: 'clip',
    kind: 'video' as const,
    assetId: missing,
    startUs: 0,
    durationUs: 1_000_000,
    sourceInUs: 0,
    playbackRate: 1,
  };
  const root = timeline.compositions.root!;
  const visualRoot = visual.compositions.root!;
  const track = { ...root.tracks[0]!, clips: [clip] };
  const universalSource = {
    kind: 'asset' as const,
    id: missing,
    decoderHints: { orientation: 6, preserved: ['extension', 'metadata'] },
  };
  return {
    timeline: { ...timeline, compositions: { root: { ...root, tracks: [track] } } },
    visual: {
      ...visual,
      assets: {
        [missing]: {
          id: missing,
          kind: 'image',
          displayName: 'Missing picture',
          originalIdentity: { state: 'unresolved-import' },
        },
        [replacement]: {
          id: replacement,
          kind: 'image',
          displayName: 'Chosen picture',
          sha256: sha,
          bytes: bytes.length,
          descriptor: { mimeType: 'image/png', width: 1, height: 1 },
        },
      },
      compositions: {
        root: {
          ...visualRoot,
          tracks: [{ ...track, name: 'Picture', order: 1, enabled: true, locked: false }],
        },
      },
      visualObjects: {
        image: {
          id: 'image',
          kind: 'image',
          assetId: missing,
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      },
      pluginData: { 'joy.clipObjects': { clip: 'image' } },
      universalTimeline: {
        schemaVersion: 1,
        items: [
          {
            id: 'clip',
            compositionId: 'root',
            trackId: track.id,
            elementKind: 'image',
            startUs: 0,
            durationUs: 1_000_000,
            source: universalSource,
            sourceInUs: 0,
            withinTrackOrder: 0,
          },
        ],
      },
    },
    lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
    graph: {
      schemaVersion: 1,
      nodes: [
        {
          id: 'history-node',
          type: 'input.asset',
          schemaVersion: 1,
          label: 'Retained reference',
          inputs: [],
          outputs: [],
          config: { assetId: missing },
          executionPolicy: { requiredCapabilities: [], requiresApproval: false },
        },
      ],
      edges: [],
    },
  };
}

describe('native media replacement preview, apply and undo', () => {
  let profile: string;
  let database: string;
  let originalPath: string;
  let planFile: string;
  let store: SqliteProjectHeadStore;
  beforeEach(() => {
    // Retain evidence instead of recursively deleting a dynamically generated directory.
    profile = mkdtempSync(join(tmpdir(), 'joy-media-replacement-evidence-'));
    database = join(profile, 'project.sqlite3');
    originalPath = join(profile, 'media', 'originals', sha + '.bin');
    planFile = join(profile, 'replacement-plan.json');
    mkdirSync(join(profile, 'media', 'originals'), { recursive: true });
    writeFileSync(originalPath, bytes);
    vi.stubEnv('HOME', profile);
    vi.stubEnv('USERPROFILE', profile);
    vi.stubEnv('JOY_MEDIA_HOME', profile);
    vi.stubEnv('JOY_MEDIA_SQLITE_PATH', database);
    store = new SqliteProjectHeadStore(database);
    store.commit({
      projectId,
      expectedRevision: null,
      requestKey: 'seed',
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: fixture(),
    });
    const db = new DatabaseSync(database);
    try {
      db.exec(
        'CREATE TABLE IF NOT EXISTS local_assets (asset_id TEXT PRIMARY KEY, kind TEXT, sha256 TEXT, bytes INTEGER, stored_path TEXT)',
      );
      db.prepare(
        'INSERT INTO local_assets(asset_id,kind,sha256,bytes,stored_path) VALUES(?,?,?,?,?)',
      ).run(replacement, 'image', sha, bytes.length, originalPath);
    } finally {
      db.close();
    }
  });
  afterEach(() => {
    store?.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  function invoke(args: string[], sqlitePath = database) {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      const code = handleEditCommand(args, {
        project: projectId,
        sqlitePath,
        json: true,
        apply: args[0] === 'apply' || args[0] === 'undo',
        dryRun: false,
      } as CliFlags);
      return { code, value: JSON.parse(String(stdout.mock.calls[0]?.[0])) };
    } finally {
      stdout.mockRestore();
    }
  }
  function prepare() {
    const result = invoke(['prepare', 'media.replaceAsset', missing, replacement]);
    expect(result.code, JSON.stringify(result.value)).toBe(0);
    writeFileSync(planFile, JSON.stringify(result.value));
    return result.value;
  }
  function replaceHead(bundle: ProjectDocumentBundle, key: string) {
    const head = store.readHead(projectId)!;
    store.commit({
      projectId,
      expectedRevision: head.revision,
      requestKey: key,
      policyDigest: 'fixture',
      operationDigest: key,
      bundle,
    });
  }

  it('exposes the prepare result and typed recovery failure through the JSON machine contract', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      const options = [
        '--project',
        projectId,
        '--sqlite-path',
        database,
        '--format',
        'json',
        '--non-interactive',
      ];
      expect(
        await runCli([
          'edit',
          'prepare',
          'media.replaceAsset',
          missing,
          'not-imported',
          ...options,
        ]),
      ).toBe(1);
      expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
        ok: false,
        error: { code: 'EDIT_REPLACEMENT_UNVERIFIED' },
      });
      expect(
        await runCli(['edit', 'prepare', 'media.replaceAsset', missing, replacement, ...options]),
      ).toBe(0);
      expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
        ok: true,
        result: {
          operation: { kind: 'media.replaceAsset', fromAssetId: missing, toAssetId: replacement },
        },
      });
    } finally {
      stdout.mockRestore();
    }
  });

  it('previews without a write, applies once, preserves source metadata and history, and undoes exactly', () => {
    const before = store.readHead(projectId)!;
    const plan = prepare();
    expect(plan.operation).toMatchObject({
      fromAssetId: missing,
      toAssetId: replacement,
      replacementSha256: sha,
      replacementBytes: bytes.length,
      repointedCount: 4,
      retainedCount: 2,
      retainedScopes: ['asset-record', 'graph'],
    });
    expect(store.readHead(projectId)).toEqual(before);
    const applied = invoke(['apply', planFile]);
    expect(applied.code, JSON.stringify(applied.value)).toBe(0);
    const after = store.readHead(projectId)!;
    expect(after.bundle.timeline.compositions.root!.tracks[0]!.clips[0]).toHaveProperty(
      'assetId',
      replacement,
    );
    expect(after.bundle.visual.compositions.root!.tracks[0]!.clips[0]).toHaveProperty(
      'assetId',
      replacement,
    );
    expect(after.bundle.visual.visualObjects.image).toHaveProperty('assetId', replacement);
    expect(after.bundle.visual.universalTimeline!.items[0]!.source).toEqual({
      ...before.bundle.visual.universalTimeline!.items[0]!.source,
      id: replacement,
    });
    expect(after.bundle.visual.universalTimeline!.items[0]!.source).toHaveProperty('decoderHints', {
      orientation: 6,
      preserved: ['extension', 'metadata'],
    });
    expect(after.bundle.visual.assets[missing]).toEqual(before.bundle.visual.assets[missing]);
    expect(after.bundle.graph).toEqual(before.bundle.graph);
    expect(invoke(['apply', planFile])).toEqual(applied);
    expect(store.readHead(projectId)).toEqual(after);
    expect(invoke(['undo', planFile]).code).toBe(0);
    expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
    expect(readFileSync(originalPath)).toEqual(bytes);
  });

  it('rejects changed replacement bytes between review and apply without a new project revision', () => {
    prepare();
    const before = store.readHead(projectId)!;
    writeFileSync(originalPath, Buffer.alloc(bytes.length, 7));
    expect(invoke(['apply', planFile])).toMatchObject({
      code: 1,
      value: { code: 'EDIT_REPLACEMENT_ORIGINAL_CHANGED' },
    });
    expect(store.readHead(projectId)).toEqual(before);
  });

  it.each(['changed original', 'stale revision'] as const)(
    'refuses %s without upgrading or rewriting an older SQLite catalog',
    (reason) => {
      prepare();
      if (reason === 'stale revision') {
        const head = store.readHead(projectId)!;
        replaceHead(
          { ...head.bundle, visual: { ...head.bundle.visual, title: 'Concurrent title' } },
          'concurrent',
        );
      } else {
        writeFileSync(originalPath, Buffer.alloc(bytes.length, 7));
      }
      const head = store.readHead(projectId)!;
      const olderDatabase = join(profile, 'older.sqlite3');
      const db = new DatabaseSync(olderDatabase);
      try {
        db.exec('PRAGMA journal_mode = DELETE');
        db.exec(
          'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT, bundle_json TEXT)',
        );
        db.prepare('INSERT INTO project_heads VALUES (?, ?, ?)').run(
          projectId,
          head.revision,
          JSON.stringify(head.bundle),
        );
        db.exec(
          'CREATE TABLE local_assets (asset_id TEXT PRIMARY KEY, kind TEXT, sha256 TEXT, bytes INTEGER, stored_path TEXT)',
        );
        db.prepare('INSERT INTO local_assets VALUES (?, ?, ?, ?, ?)').run(
          replacement,
          'image',
          sha,
          bytes.length,
          originalPath,
        );
      } finally {
        db.close();
      }
      const inspect = () => {
        const reader = new DatabaseSync(olderDatabase, { readOnly: true });
        try {
          return {
            schema: reader
              .prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name')
              .all(),
            journal: reader.prepare('PRAGMA journal_mode').get(),
            head: reader.prepare('SELECT * FROM project_heads').all(),
          };
        } finally {
          reader.close();
        }
      };
      const before = inspect();
      const beforeBytes = readFileSync(olderDatabase);
      expect(before.journal).toMatchObject({ journal_mode: 'delete' });
      expect(invoke(['apply', planFile], olderDatabase)).toMatchObject({
        code: 1,
        value: {
          code:
            reason === 'changed original'
              ? 'EDIT_REPLACEMENT_ORIGINAL_CHANGED'
              : 'PROJECT_HEAD_STALE',
        },
      });
      expect(inspect()).toEqual(before);
      expect(readFileSync(olderDatabase)).toEqual(beforeBytes);
    },
  );

  it.each(['file length', 'catalog identity'] as const)(
    'reports changed %s through the versioned machine contract without committing',
    async (change) => {
      prepare();
      const before = store.readHead(projectId)!;
      if (change === 'file length') {
        writeFileSync(originalPath, Buffer.concat([bytes, Buffer.from([0])]));
      } else {
        const db = new DatabaseSync(database);
        try {
          db.prepare('UPDATE local_assets SET sha256 = ? WHERE asset_id = ?').run(
            'b'.repeat(64),
            replacement,
          );
        } finally {
          db.close();
        }
      }
      const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        expect(
          await runCli([
            'edit',
            'apply',
            planFile,
            '--apply',
            '--project',
            projectId,
            '--sqlite-path',
            database,
            '--format',
            'json',
            '--non-interactive',
          ]),
        ).toBe(1);
        expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
          ok: false,
          error: { code: 'EDIT_REPLACEMENT_ORIGINAL_CHANGED' },
        });
      } finally {
        stdout.mockRestore();
      }
      expect(store.readHead(projectId)).toEqual(before);
    },
  );

  it.each(['classic', 'creative', 'deck'] as const)(
    'refuses a universal-only item owned by a locked %s track',
    (owner) => {
      const before = store.readHead(projectId)!;
      const timelineRoot = before.bundle.timeline.compositions.root!;
      const visualRoot = before.bundle.visual.compositions.root!;
      const trackId = timelineRoot.tracks[0]!.id;
      replaceHead(
        {
          ...before.bundle,
          timeline: {
            ...before.bundle.timeline,
            compositions: {
              root: {
                ...timelineRoot,
                tracks: [{ ...timelineRoot.tracks[0]!, clips: [], locked: owner === 'classic' }],
              },
            },
          },
          visual: {
            ...before.bundle.visual,
            visualObjects: {},
            pluginData: {},
            compositions: {
              root: {
                ...visualRoot,
                tracks: [{ ...visualRoot.tracks[0]!, clips: [], locked: owner === 'creative' }],
              },
            },
            timelineTrackDeck: {
              schemaVersion: 1,
              rows:
                owner === 'deck'
                  ? [
                      {
                        compositionId: 'root',
                        trackId,
                        family: 'visual',
                        name: 'Picture',
                        order: 0,
                        enabled: true,
                        locked: true,
                      },
                    ]
                  : [],
            },
          },
        },
        'universal-owner-lock',
      );
      const locked = store.readHead(projectId)!;
      expect(locked.bundle.timeline.compositions.root!.tracks[0]!.clips).toEqual([]);
      expect(locked.bundle.visual.compositions.root!.tracks[0]!.clips).toEqual([]);
      expect(invoke(['prepare', 'media.replaceAsset', missing, replacement])).toMatchObject({
        code: 1,
        value: { code: 'EDIT_TRACK_LOCKED' },
      });
      expect(store.readHead(projectId)).toEqual(locked);
    },
  );

  it('rejects stale approval and preserves the concurrent edit', () => {
    prepare();
    const before = store.readHead(projectId)!;
    replaceHead(
      { ...before.bundle, visual: { ...before.bundle.visual, title: 'Concurrent owner edit' } },
      'peer',
    );
    const peer = store.readHead(projectId)!;
    expect(invoke(['apply', planFile]).code).toBe(1);
    expect(store.readHead(projectId)).toEqual(peer);
  });

  it('replays a committed receipt even if replacement media later becomes unavailable', () => {
    prepare();
    const applied = invoke(['apply', planFile]);
    expect(applied.code).toBe(0);
    writeFileSync(originalPath, Buffer.alloc(bytes.length, 9));
    expect(invoke(['apply', planFile])).toEqual(applied);
    expect(invoke(['undo', planFile]).code).toBe(0);
  });

  it('refuses unsupported-only graph references and keeps every document unchanged', () => {
    const before = store.readHead(projectId)!;
    const empty = createEmptyEditorProject({
      projectId,
      title: 'Only history',
      now: '2026-11-28T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
    });
    replaceHead(
      {
        ...before.bundle,
        timeline: empty.timeline,
        visual: { ...empty.visual, assets: before.bundle.visual.assets },
      },
      'no-supported-use',
    );
    const unchanged = store.readHead(projectId)!;
    expect(invoke(['prepare', 'media.replaceAsset', missing, replacement])).toMatchObject({
      code: 1,
      value: { code: 'EDIT_REPLACEMENT_UNSUPPORTED_ONLY' },
    });
    expect(store.readHead(projectId)).toEqual(unchanged);
  });

  it('refuses a locked affected track', () => {
    const before = store.readHead(projectId)!;
    const root = before.bundle.timeline.compositions.root!;
    replaceHead(
      {
        ...before.bundle,
        timeline: {
          ...before.bundle.timeline,
          compositions: {
            root: { ...root, tracks: root.tracks.map((t) => ({ ...t, locked: true })) },
          },
        },
      },
      'lock',
    );
    expect(invoke(['prepare', 'media.replaceAsset', missing, replacement])).toMatchObject({
      code: 1,
      value: { code: 'EDIT_TRACK_LOCKED' },
    });
  });

  it('refuses an unresolved replacement identity even when bytes exist', () => {
    const before = store.readHead(projectId)!;
    const asset = before.bundle.visual.assets[replacement]!;
    const marked = { ...asset, originalIdentity: { state: 'unresolved-import' as const } };
    // Pure compiler check: a malformed reference cannot acquire trust from a native registration.
    const head = {
      ...before,
      bundle: {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          assets: { ...before.bundle.visual.assets, [replacement]: marked },
        },
      },
    };
    expect(() => prepareMediaReplacement(head, missing, replacement)).toThrowError(
      expect.objectContaining({ code: 'EDIT_REPLACEMENT_UNVERIFIED' }),
    );
  });

  it('binds scope and checksum into a validated plan and rejects tampering', () => {
    const plan = prepare();
    plan.operation.repointedCount += 1;
    writeFileSync(planFile, JSON.stringify(plan));
    const before = store.readHead(projectId)!;
    expect(invoke(['apply', planFile])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_PLAN_INVALID' },
    });
    expect(store.readHead(projectId)).toEqual(before);
  });

  it('replaces embedded audio source references while keeping original records', () => {
    const before = store.readHead(projectId)!;
    const source = before.bundle.visual.assets[missing]!;
    const target = before.bundle.visual.assets[replacement]!;
    const head = {
      ...before,
      bundle: {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          visualObjects: {},
          assets: {
            [missing]: { ...source, kind: 'audio' },
            [replacement]: { ...target, kind: 'audio' },
          },
          universalTimeline: undefined,
          audio: { version: 1, clips: { clip: { sourceAssetId: missing } }, buses: [] },
        },
      },
    } as unknown as ProjectHead;
    const op = prepareMediaReplacement(head, missing, replacement);
    const next = compileMediaReplacement(head, op);
    expect(next.visual.audio?.clips.clip).toHaveProperty('sourceAssetId', replacement);
    expect(next.visual.assets[missing]).toEqual(head.bundle.visual.assets[missing]);
  });

  it('keeps a thousand-clip plan bounded and exposes the same prepared route to Studio', () => {
    const before = store.readHead(projectId)!;
    const root = before.bundle.timeline.compositions.root!;
    const first = root.tracks[0]!;
    const clip = first.clips[0]!;
    const head = {
      ...before,
      bundle: {
        ...before.bundle,
        timeline: {
          ...before.bundle.timeline,
          compositions: {
            root: {
              ...root,
              tracks: [
                {
                  ...first,
                  clips: Array.from({ length: 1000 }, (_, i) => ({ ...clip, id: 'c' + i })),
                },
              ],
            },
          },
        },
      },
    };
    const operation = prepareMediaReplacement(head, missing, replacement);
    expect(operation.repointedCount).toBe(1003);
    expect(JSON.stringify(operation).length).toBeLessThan(1000);
    const route = createJoyEditorOperationDescriptor().nativeOnlyCli.find(
      (x) => x.id === 'media.replaceAsset',
    );
    expect(route?.preparedCli.prepare).toContain('<old-asset-id> <imported-replacement-id>');
    expect(route?.preparedCli.undo).toContain('edit undo');
  });
});
