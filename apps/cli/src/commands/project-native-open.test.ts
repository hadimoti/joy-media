import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  readSavedProjectHead,
  SqliteProjectHeadStore,
} from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli.js';
import { createDefaultProject, saveProject } from '../utils/project-loader.js';

function studioBundle(projectId: string): ProjectDocumentBundle {
  return {
    timeline: {
      schemaVersion: 0,
      id: projectId,
      rootCompositionId: 'root',
      compositions: {
        root: {
          id: 'root',
          name: 'Root',
          width: 1920,
          height: 1080,
          frameRate: { num: 30, den: 1 },
          durationUs: 1_000_000,
          tracks: [],
        },
      },
    },
    visual: { ...createDefaultProject('Studio fixture'), id: projectId },
    lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
  };
}

describe('project open', () => {
  let profile: string;
  let databasePath: string;

  beforeEach(() => {
    profile = mkdtempSync(join(tmpdir(), 'joy-cli-native-head-'));
    databasePath = join(profile, 'escaped database.sqlite3');
    vi.stubEnv('JOY_MEDIA_HOME', profile);
    vi.stubEnv('JOY_MEDIA_SQLITE_PATH', databasePath);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(profile, { recursive: true, force: true });
  });

  it('creates a Desktop-compatible project with an opaque revision and its editable track IDs', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(
      await runCli([
        'project',
        'create',
        'سلام JOY',
        '--native',
        '--width',
        '640',
        '--height',
        '360',
        '--fps',
        '30',
        '--json',
      ]),
    ).toBe(0);
    expect(output).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(String(output.mock.calls[0]?.[0])) as {
      projectId: string;
      revision: string;
    };
    expect(saved).toMatchObject({
      version: 1,
      kind: 'project-created',
      title: 'سلام JOY',
      width: 640,
      height: 360,
      projectId: expect.any(String),
      revision: expect.stringMatching(/^revision-/),
      tracks: [
        { id: 'track-0', family: 'visual' },
        { id: 'track-1', family: 'audio' },
      ],
    });
    const head = readSavedProjectHead(databasePath, saved.projectId);
    expect(head).toMatchObject({
      revision: saved.revision,
      bundle: {
        timeline: { id: saved.projectId, compositions: { root: { width: 640, height: 360 } } },
        visual: { id: saved.projectId, title: 'سلام JOY' },
        lookInstances: { id: saved.projectId, instances: {} },
      },
    });
  });

  it('returns a bounded versioned summary and the exact native revision', async () => {
    const projectId = 'current-project';
    const store = new SqliteProjectHeadStore(databasePath);
    const { resultingRevision } = store.commit({
      projectId,
      requestKey: 'initial',
      expectedRevision: null,
      policyDigest: 'test-policy',
      operationDigest: 'test-native-open',
      bundle: studioBundle(projectId),
    });
    store.close();

    const before = readFileSync(databasePath);
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(await runCli(['project', 'open', projectId, '--json'])).toBe(0);
    expect(output).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
      version: 1,
      kind: 'project-head',
      projectId,
      revision: resultingRevision,
      title: 'Studio fixture',
      counts: { assets: 0, lookInstances: 0 },
    });
    expect(output.mock.calls[0]?.[0]).not.toContain(databasePath);
    expect(readFileSync(databasePath)).toEqual(before);
  });

  it('keeps legacy databases and missing paths untouched', async () => {
    const legacy = createDefaultProject('Legacy fixture');
    saveProject(legacy, { source: 'sqlite', path: databasePath, revision: 0 });
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await runCli(['project', 'open', legacy.id, '--json'])).toBe(1);
    const missing = join(profile, 'new-native.sqlite3');
    expect(await runCli(['project', 'open', legacy.id, '--sqlite-path', missing, '--json'])).toBe(
      1,
    );
    expect(existsSync(missing)).toBe(false);
    expect(output.mock.calls.map(([line]) => JSON.parse(String(line)))).toMatchObject([
      { type: 'error', code: 'PROJECT_HEAD_NOT_FOUND' },
      { type: 'error', code: 'PROJECT_HEAD_NOT_FOUND' },
    ]);
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(
        db.prepare("SELECT name FROM sqlite_schema WHERE name = 'project_heads'").get(),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('does not create the default home when no profile exists', async () => {
    const missingHome = join(profile, 'missing profile');
    vi.stubEnv('JOY_MEDIA_HOME', missingHome);
    vi.stubEnv('JOY_MEDIA_SQLITE_PATH', undefined);
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(await runCli(['project', 'open', 'unknown', '--json'])).toBe(1);
    expect(output).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
      type: 'error',
      code: 'PROJECT_HEAD_NOT_FOUND',
    });
    expect(existsSync(missingHome)).toBe(false);
  });

  it('rejects malformed stored revisions as data errors', async () => {
    const projectId = 'current-project';
    const db = new DatabaseSync(databasePath);
    try {
      db.exec(`CREATE TABLE project_heads (project_id TEXT, revision INTEGER, bundle_json TEXT)`);
      db.prepare('INSERT INTO project_heads VALUES (?, ?, ?)').run(
        projectId,
        42,
        JSON.stringify(studioBundle(projectId)),
      );
    } finally {
      db.close();
    }
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(await runCli(['project', 'open', projectId, '--json'])).toBe(1);
    expect(output).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
      type: 'error',
      code: 'PROJECT_HEAD_UNREADABLE',
    });
    expect(output.mock.calls[0]?.[0]).not.toContain(databasePath);
  });
});
