import { PassThrough, Writable } from 'node:stream';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SqliteProjectHeadStore,
  readSavedProjectHead,
} from '@joy-media/project-persistence/desktop';
import * as desktopPersistence from '@joy-media/project-persistence/desktop';
import {
  parseProjectPackage,
  serializeProjectPackage,
  type PortableProjectPackageV1,
  type ProjectDocumentBundle,
} from '@joy-media/project-persistence';
import { parseSrt } from '@joy-media/captions-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseStudioEditArguments, printCommandHelp, printHelp, type CliFlags } from '../cli.js';
import { createDefaultProject } from '../utils/project-loader.js';
import * as monitor from './monitor-frame.js';
import * as editCommand from './edit-cmd.js';
import { handleStudioCommand as runStudio, type StudioIo } from './studio.js';
import * as render from './render-encode.js';

const projectId = 'tty-studio-fixture';
let profile = '';
afterEach(() => {
  if (profile) rmSync(profile, { recursive: true, force: true });
  profile = '';
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function bundle(): ProjectDocumentBundle {
  const visual = createDefaultProject('Studio test');
  const root = visual.compositions[visual.rootCompositionId]!;
  return {
    visual,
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
          durationUs: 10_000_000,
          tracks: [
            {
              id: 'audio-track',
              kind: 'video',
              family: 'audio',
              name: 'Audio',
              order: 0,
              enabled: true,
              locked: false,
              clips: [],
            },
            {
              id: 'visual-track',
              kind: 'video',
              family: 'visual',
              name: 'Video',
              order: 1,
              enabled: true,
              locked: false,
              clips: [],
            },
            {
              id: 'visual-track-2',
              kind: 'video',
              family: 'visual',
              name: 'Overlay',
              order: 2,
              enabled: true,
              locked: false,
              clips: [],
            },
          ],
        },
      },
    },
    lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
  };
}

function studioPackage(sourceId: string, title: string): PortableProjectPackageV1 {
  const source = bundle();
  const timestamp = '2026-11-25T00:00:00.000Z';
  return {
    format: 'joy-media-project',
    schemaVersion: 1,
    app: 'JOY Media',
    exportedAt: timestamp,
    source: { id: sourceId, title, createdAt: timestamp, updatedAt: timestamp },
    documents: {
      visual: { ...source.visual, id: sourceId, title, createdAt: timestamp, updatedAt: timestamp },
      timeline: { ...source.timeline, id: sourceId },
      lookInstances: { ...source.lookInstances, id: sourceId },
    },
    media: [],
  };
}

function flags(sqlitePath: string): CliFlags {
  return {
    project: projectId,
    apply: false,
    json: false,
    name: undefined,
    provider: undefined,
    model: undefined,
    apiKey: undefined,
    baseUrl: undefined,
    output: undefined,
    width: undefined,
    height: undefined,
    fps: undefined,
    track: undefined,
    clip: undefined,
    asset: undefined,
    start: undefined,
    duration: undefined,
    end: undefined,
    at: undefined,
    scale: undefined,
    sqlitePath,
    preset: undefined,
    out: undefined,
    concurrency: undefined,
    system: false,
    'media-engine': false,
    oauth: false,
  };
}

function pcmWave(): Buffer {
  const samples = 1600;
  const dataBytes = samples * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataBytes, 40);
  return wav;
}

function streams(lines: string | undefined, tty: boolean) {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  const chunks: string[] = [];
  const output = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  }) as Writable & { isTTY?: boolean; columns?: number };
  input.isTTY = tty;
  output.isTTY = tty;
  Object.defineProperty(output, 'columns', { value: 40, writable: true, configurable: true });
  if (lines !== undefined) input.end(lines);
  return { input, output, text: () => chunks.join('') };
}

function handleStudioCommand(args: string[], flags: CliFlags, io: StudioIo): Promise<number> {
  return runStudio(args, flags, parseStudioEditArguments, io);
}

describe('joy-media studio', () => {
  it('lists registry-supported edits and refuses unlisted edits before dispatch', async () => {
    const head = { projectId, revision: 'synthetic-revision', bundle: bundle() };
    const readHead = vi.spyOn(desktopPersistence, 'readSavedProjectHead').mockReturnValue(head);
    const dispatch = vi.spyOn(editCommand, 'handleEditCommand').mockResolvedValue(0);
    const listing = streams('edit\nedit text.setContent\nquit\n', true);

    expect(await handleStudioCommand([], flags('unused-synthetic-path'), listing)).toBe(0);
    expect(listing.text()).toContain('text.setContent');
    expect(listing.text()).not.toContain('timeline.setTrackLabelColor');
    expect(listing.text()).not.toContain('caption.setTemplate');

    const rejected = streams(
      'edit timeline.setTrackLabelColor track-1 forest\n' +
        'edit caption.setTemplate example\n' +
        'edit future.unsupported value\nquit\n',
      true,
    );
    expect(await handleStudioCommand([], flags('unused-synthetic-path'), rejected)).toBe(0);
    expect(rejected.text().match(/Unknown native operation\./gu)).toHaveLength(3);
    expect(dispatch).not.toHaveBeenCalled();
    expect(readHead).toHaveBeenCalledTimes(2);
  });

  it('routes interactive speech synthesis and requires consent before reading text or changing the project', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-speech-interactive-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'voice.wav');
    const store = new SqliteProjectHeadStore(database);
    const seeded = store.commit({
      projectId,
      requestKey: 'speech-interactive',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'speech-interactive',
      bundle: bundle(),
    });
    store.close();
    const io = streams(
      'speech synthesize --language en-US --text-file "' +
        join(profile, 'missing.txt') +
        '" --output "' +
        output +
        '"\nquit\n',
      true,
    );
    expect(await handleStudioCommand([], flags(database), io)).toBe(0);
    expect(io.text()).toContain('Acknowledge the generation');
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(seeded.resultingRevision);
  });

  it('answers direct and interactive speech status without touching project state', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-speech-status-'));
    const database = join(profile, 'projects.sqlite3');
    vi.stubEnv('JOY_MEDIA_SPEECH_STT_PYTHON', '');
    vi.stubEnv('JOY_MEDIA_SPEECH_TTS_PYTHON', '');
    vi.stubEnv('JOY_MEDIA_SPEECH_MODEL_DIR', '');
    const direct = streams(undefined, false);
    const directLines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values) =>
      directLines.push(values.map(String).join(' ')),
    );
    const directCode = await handleStudioCommand(
      ['speech', 'status'],
      { ...flags(database), json: true, project: undefined, sqlitePath: undefined },
      direct,
    );
    expect(directCode).toBe(0);
    expect(JSON.parse(directLines.join('\n'))).toMatchObject({
      schemaVersion: 1,
      kind: 'speech-capability-status',
      scope: 'this-process-only',
    });

    const saved = bundle();
    const store = new SqliteProjectHeadStore(database);
    store.commit({
      projectId,
      requestKey: 'seed-studio-speech-status',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-studio-speech-status',
      bundle: saved,
    });
    store.close();
    const interactive = streams('help\nspeech status\nquit\n', true);
    const interactiveCode = await handleStudioCommand([], flags(database), {
      ...interactive,
      input: interactive.input,
      output: interactive.output,
    });
    expect(interactiveCode).toBe(0);
    const interactiveText = interactive.text().replace(/\s+/gu, ' ');
    expect(interactiveText).toContain(
      'speech status — report local speech preflight without dispatch',
    );
    expect(interactiveText).toContain('Local speech preflight');
    expect(interactiveText).toContain('reachability not probed');
    expect(interactiveText).toContain('no job dispatched');
  });

  it('creates a Desktop-editable package for the selected saved revision', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-package-'));
    const database = join(profile, 'projects.sqlite3');
    const saved = bundle();
    const store = new SqliteProjectHeadStore(database);
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-studio-package',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-studio-package',
      bundle: saved,
    });
    store.close();
    const output = join(profile, 'studio.joyproject.json');
    const io = streams(`package "${output}"\nquit\n`, true);
    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(output, 'utf8')));
    expect(pkg.documents).toEqual(saved);
    expect(pkg.source.id).toBe(projectId);
    expect(pkg.source.title).toBe('Studio test');
    expect(io.text()).toContain('Created editable project package');
    expect(seeded.resultingRevision).toBe(readSavedProjectHead(database, projectId)?.revision);
  });

  it('validates a package read only without changing the selected project revision', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-validate-package-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-studio-validate-package',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-studio-validate-package',
      bundle: bundle(),
    });
    store.close();
    const source = join(profile, 'valid.joyproject.json');
    const saved = readSavedProjectHead(database, projectId)!;
    writeFileSync(
      source,
      serializeProjectPackage({
        format: 'joy-media-project',
        schemaVersion: 1,
        app: 'JOY Media',
        exportedAt: saved.bundle.visual.updatedAt,
        source: {
          id: projectId,
          title: saved.bundle.visual.title,
          createdAt: saved.bundle.visual.createdAt,
          updatedAt: saved.bundle.visual.updatedAt,
        },
        documents: saved.bundle,
        media: [],
      }),
    );

    const io = streams(`validate-package "${source}"\nquit\n`, true);
    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    expect(io.text()).toContain('Package valid (read only)');
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(seeded.resultingRevision);
  });

  it('imports a prepared package only after explicit Studio approval and reads back the new head', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-unpack-package-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const saved = bundle();
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-studio-unpack-package',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-studio-unpack-package',
      bundle: saved,
    });
    store.close();
    const sourceId = 'studio-package-source';
    const packagePath = join(profile, 'source.joyproject.json');
    const packageValue = studioPackage(sourceId, 'Imported by Studio');
    writeFileSync(packagePath, serializeProjectPackage(packageValue));
    const targetId = 'studio-imported-copy';
    const io = streams(
      `unpack-package "${packagePath}"\n${targetId}\nstudio-import-request\napply\nquit\n`,
      true,
    );

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    const output = io.text().replace(/\s+/gu, ' ');
    expect(output).toContain('Package import ready');
    expect(output).toContain('Apply this exact package import?');
    expect(output).toContain('Imported editable package');
    expect(output.replace(/\s+/gu, '')).toMatch(/Reviewedpackagedigest[a-f0-9]{64}/u);
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(seeded.resultingRevision);
    expect(readSavedProjectHead(database, targetId)?.bundle.visual.title).toBe(
      'Imported by Studio',
    );
  });

  it('treats an exact replay receipt as success when its target has since advanced', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-unpack-replay-'));
    const database = join(profile, 'projects.sqlite3');
    const original = bundle();
    const store = new SqliteProjectHeadStore(database);
    store.commit({
      projectId,
      requestKey: 'seed-studio-unpack-replay',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-studio-unpack-replay',
      bundle: original,
    });
    store.close();
    const packagePath = join(profile, 'replay.joyproject.json');
    writeFileSync(
      packagePath,
      serializeProjectPackage(studioPackage('replay-source', 'Replay fixture')),
    );
    const targetId = 'replay-copy';
    const first = streams(
      `unpack-package "${packagePath}"\n${targetId}\nreplay-request\napply\nquit\n`,
      true,
    );
    expect(await handleStudioCommand([], flags(database), first), first.text()).toBe(0);
    const initialHead = readSavedProjectHead(database, targetId)!;

    const editStore = new SqliteProjectHeadStore(database);
    editStore.commit({
      projectId: targetId,
      requestKey: 'later-target-edit',
      expectedRevision: initialHead.revision,
      policyDigest: 'fixture',
      operationDigest: 'later-target-edit',
      bundle: {
        ...initialHead.bundle,
        visual: {
          ...initialHead.bundle.visual,
          title: 'Later target edit',
          updatedAt: '2026-11-25T00:00:01.000Z',
        },
      },
    });
    editStore.close();
    const advancedHead = readSavedProjectHead(database, targetId)!;
    const retry = streams(
      `title\nUndo local title\n0\n2\napply\nunpack-package "${packagePath}"\n${targetId}\nreplay-request\napply\nundo\nundo\nquit\n`,
      true,
    );

    expect(await handleStudioCommand([], flags(database), retry), retry.text()).toBe(0);
    const output = retry.text().replace(/\s+/gu, ' ');
    const compactOutput = retry.text().replace(/\s+/gu, '');
    expect(output).toContain(`Import receipt confirmed for ${targetId}`);
    expect(compactOutput).toContain(initialHead.revision);
    expect(compactOutput).toContain(advancedHead.revision);
    expect(output).not.toContain('could not be verified');
    expect(output).toContain('Undo saved at revision');
    expect(readSavedProjectHead(database, projectId)?.bundle).toEqual(original);
    expect(readSavedProjectHead(database, targetId)?.revision).toBe(advancedHead.revision);
    expect(readSavedProjectHead(database, targetId)?.bundle.visual.title).toBe('Later target edit');
  });

  it('keeps a committed import successful when the supplementary target readback throws', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-unpack-readback-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-studio-unpack-readback',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-studio-unpack-readback',
      bundle: bundle(),
    });
    store.close();
    const packagePath = join(profile, 'readback.joyproject.json');
    writeFileSync(
      packagePath,
      serializeProjectPackage(studioPackage('readback-source', 'Readback fixture')),
    );
    const targetId = 'readback-copy';
    const realRead = readSavedProjectHead;
    const readSpy = vi
      .spyOn(desktopPersistence, 'readSavedProjectHead')
      .mockImplementation((path, id) => {
        if (id === targetId) throw new Error('readback unavailable');
        return realRead(path, id);
      });
    const io = streams(
      `unpack-package "${packagePath}"\n${targetId}\nreadback-request\napply\nquit\n`,
      true,
    );

    try {
      expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    } finally {
      readSpy.mockRestore();
    }
    const output = io.text().replace(/\s+/gu, ' ');
    expect(output).toContain(`Import receipt confirmed for ${targetId}`);
    expect(output).toContain('current target revision could not be read back');
    expect(output).not.toContain('Package import failed safely');
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(seeded.resultingRevision);
    expect(readSavedProjectHead(database, targetId)?.bundle.visual.title).toBe('Readback fixture');
  });

  it('declines a prepared package without creating its target project', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-unpack-decline-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-studio-unpack-decline',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-studio-unpack-decline',
      bundle: bundle(),
    });
    store.close();
    const packagePath = join(profile, 'declined.joyproject.json');
    writeFileSync(
      packagePath,
      serializeProjectPackage(studioPackage('declined-source', 'Declined')),
    );
    const targetId = 'declined-copy';
    const io = streams(
      `unpack-package "${packagePath}"\n${targetId}\ndeclined-request\ndiscard\nquit\n`,
      true,
    );

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    expect(io.text().replace(/\s+/gu, ' ')).toContain(
      'Package import discarded; project unchanged.',
    );
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(seeded.resultingRevision);
    expect(readSavedProjectHead(database, targetId)).toBeUndefined();
  });

  it('rejects a changed package after Studio approval without creating its target project', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-unpack-stale-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-studio-unpack-stale',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-studio-unpack-stale',
      bundle: bundle(),
    });
    store.close();
    const packagePath = join(profile, 'stale.joyproject.json');
    const pkg = studioPackage('stale-source', 'Stale fixture');
    writeFileSync(packagePath, serializeProjectPackage(pkg));
    const input = new PassThrough() as PassThrough & { isTTY?: boolean };
    input.isTTY = true;
    const outputParts: string[] = [];
    let commandSent = false;
    let packageChanged = false;
    const output = new Writable({
      write(chunk, _encoding, callback) {
        const text = String(chunk);
        outputParts.push(text);
        const outputText = outputParts.join('');
        if (!commandSent && text.includes('studio> ')) {
          commandSent = true;
          input.write(`unpack-package "${packagePath}"\nstale-copy\nstale-request\n`);
        }
        if (!packageChanged && outputText.includes('Apply this exact package import?')) {
          packageChanged = true;
          writeFileSync(
            packagePath,
            serializeProjectPackage({ ...pkg, exportedAt: '2026-11-25T00:00:01.000Z' }),
          );
          input.write('apply\nquit\n');
        }
        callback();
      },
    }) as Writable & { isTTY?: boolean; columns?: number };
    output.isTTY = true;
    Object.defineProperty(output, 'columns', { value: 80, writable: true, configurable: true });

    expect(await handleStudioCommand([], flags(database), { input, output })).toBe(0);
    const text = outputParts.join('').replace(/\s+/gu, ' ');
    expect(text).toContain('Package import failed safely');
    expect(text).toContain('package bytes changed after preparation');
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(seeded.resultingRevision);
    expect(readSavedProjectHead(database, 'stale-copy')).toBeUndefined();
  });

  it('reports malformed package input during preparation without writing a target project', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-unpack-invalid-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-studio-unpack-invalid',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-studio-unpack-invalid',
      bundle: bundle(),
    });
    store.close();
    const packagePath = join(profile, 'invalid.joyproject.json');
    writeFileSync(packagePath, '{"format":"unsupported"}');
    const io = streams(
      `unpack-package "${packagePath}"\ninvalid-copy\ninvalid-request\nquit\n`,
      true,
    );

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    expect(io.text()).toContain('Package preparation failed safely');
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(seeded.resultingRevision);
    expect(readSavedProjectHead(database, 'invalid-copy')).toBeUndefined();
  });

  it('does not treat CLI approval flags as Studio package import confirmation', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-unpack-flags-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-studio-unpack-flags',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-studio-unpack-flags',
      bundle: bundle(),
    });
    store.close();
    const targetId = 'flag-import-copy';
    const io = streams('quit\n', true);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(
      await handleStudioCommand(
        [],
        { ...flags(database), apply: true, expectedPackageDigest: 'a'.repeat(64) },
        io,
      ),
    ).toBe(2);
    expect(consoleError).toHaveBeenCalledOnce();
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(seeded.resultingRevision);
    expect(readSavedProjectHead(database, targetId)).toBeUndefined();
  });

  it('preserves a pending Studio edit and its Undo across a package import', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-unpack-pending-'));
    const database = join(profile, 'projects.sqlite3');
    const original = bundle();
    const store = new SqliteProjectHeadStore(database);
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-studio-unpack-pending',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-studio-unpack-pending',
      bundle: original,
    });
    store.close();
    const packagePath = join(profile, 'pending.joyproject.json');
    writeFileSync(
      packagePath,
      serializeProjectPackage(studioPackage('pending-source', 'Imported while pending')),
    );
    const targetId = 'pending-import-copy';
    const io = streams(
      `title\nPending local title\n0\n2\nkeep-pending\nunpack-package "${packagePath}"\n${targetId}\npending-import-key\napply\napply\napply\nundo\nundo\nquit\n`,
      true,
    );

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    const output = io.text().replace(/\s+/gu, ' ');
    expect(output).toContain('Plan remains pending.');
    expect(output).toContain('Package import ready');
    expect(output).toContain('Undo saved at revision');
    expect(readSavedProjectHead(database, projectId)?.bundle).toEqual(original);
    expect(readSavedProjectHead(database, projectId)?.revision).not.toBe(seeded.resultingRevision);
    expect(readSavedProjectHead(database, targetId)?.bundle.visual.title).toBe(
      'Imported while pending',
    );
  });

  it('inspects only the requested saved Look instance in Studio without changing native state', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-look-instance-'));
    const database = join(profile, 'projects.sqlite3');
    const saved = bundle();
    const instance = {
      definitionId: 'editorial-clean',
      definitionVersion: 1,
      compositionId: saved.visual.rootCompositionId,
      entityBindings: {},
      controlValues: { energy: 0.4 },
      overriddenBindingIds: [],
      createdEntityIds: [],
    };
    const store = new SqliteProjectHeadStore(database);
    store.commit({
      projectId,
      requestKey: 'seed-studio-look-instance',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-studio-look-instance',
      bundle: {
        ...saved,
        lookInstances: {
          ...saved.lookInstances,
          instances: {
            'look-one': { ...instance, id: 'look-one' },
            'look-two': { ...instance, id: 'look-two' },
          },
        },
      },
    });
    store.close();
    const before = readSavedProjectHead(database, projectId);
    const databaseBefore = readFileSync(database);
    const io = streams('looks look-one\nquit\n', true);

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    expect(readSavedProjectHead(database, projectId)).toEqual(before);
    expect(readFileSync(database)).toEqual(databaseBefore);
    const output = io.text().replace(/\s+/gu, ' ');
    expect(output).toContain('look-one · editorial-clean');
    expect(output).not.toContain('look-two');
  });

  it('lists saved opacity keys and reviews, applies and undoes an exact key removal', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-keyframes-'));
    const database = join(profile, 'projects.sqlite3');
    const saved = bundle();
    const root = saved.visual.compositions.root!;
    const curve = {
      keyframes: [
        { timeUs: 0, value: 1, interpolation: 'linear' as const },
        { timeUs: 1_000_000, value: 0.4, interpolation: 'hold' as const },
        { timeUs: 2_000_000, value: 0.2, interpolation: 'linear' as const },
      ],
    };
    const store = new SqliteProjectHeadStore(database);
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-studio-opacity-keys',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-studio-opacity-keys',
      bundle: {
        ...saved,
        visual: {
          ...saved.visual,
          visualObjects: {
            ...saved.visual.visualObjects,
            title: {
              id: 'title',
              kind: 'text',
              text: 'Opacity test',
              transform: {
                x: 0,
                y: 0,
                scaleX: 1,
                scaleY: 1,
                rotationDeg: 0,
                opacity: 1,
                crop: { left: 0, top: 0, right: 0, bottom: 0 },
              },
              animations: { opacity: curve },
            },
          },
        },
      },
    });
    const before = readSavedProjectHead(database, projectId)!;
    store.close();
    const io = streams(
      'keyframes title\nedit motion.removeKeyframe --object title --property opacity --at 1\napply\napply\nundo\nundo\nquit\n',
      true,
    );
    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    const output = io.text().replace(/\s+/gu, ' ');
    expect(output).toContain(`opacity@1000000 · 1000000 μs · 0.4 · hold`);
    expect(output).toContain('motion.removeKeyframe');
    expect(output).toContain('Undo saved at revision');
    expect(readSavedProjectHead(database, projectId)?.bundle).toEqual(before.bundle);
    expect(before.revision).toBe(seeded.resultingRevision);
  });

  it.each([
    { property: 'x', value: 42 },
    { property: 'y', value: -24 },
    { property: 'scaleX', value: 1.6 },
    { property: 'scaleY', value: 0.75 },
    { property: 'rotationDeg', value: 30 },
  ])(
    'lists, reviews, applies, and exactly undoes the $property key in Studio',
    async ({ property, value }) => {
      profile = mkdtempSync(join(tmpdir(), `joy-studio-transform-${property}-`));
      const database = join(profile, 'projects.sqlite3');
      const store = new SqliteProjectHeadStore(database);
      store.commit({
        projectId,
        requestKey: 'seed-studio-transform',
        expectedRevision: null,
        policyDigest: 'fixture',
        operationDigest: 'seed-studio-transform',
        bundle: bundle(),
      });
      store.close();
      const titleIo = streams('title\nTransform fixture\n0\n2\napply\nquit\n', true);
      expect(await handleStudioCommand([], flags(database), titleIo), titleIo.text()).toBe(0);
      const before = readSavedProjectHead(database, projectId)!;
      const object = Object.values(before.bundle.visual.visualObjects).find(
        (candidate) => candidate.kind === 'text' && candidate.text === 'Transform fixture',
      )!;
      expect(object).toBeDefined();
      const listIo = streams(`keyframes ${object.id} ${property}\nquit\n`, true);
      expect(await handleStudioCommand([], flags(database), listIo), listIo.text()).toBe(0);
      expect(listIo.text()).toContain(`No ${property} keyframes are set.`);
      expect(readSavedProjectHead(database, projectId)).toEqual(before);

      const io = streams(
        `edit motion.setKeyframe --object ${object.id} --property ${property} --at 1 --value ${value}\napply\napply\nkeyframes ${object.id} ${property}\nundo\nundo\nquit\n`,
        true,
      );
      expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
      const output = io.text().replace(/\s+/gu, ' ');
      expect(output).toContain('Apply the retained reviewed plan?');
      expect(output).toContain(`Saved ${property} keys`);
      expect(output).toContain(`${property}@1000000 · 1000000 μs · ${value} · linear`);
      expect(output).toContain('Undo saved at revision');
      const restored = readSavedProjectHead(database, projectId)!;
      expect(restored.revision).not.toBe(before.revision);
      expect(restored.bundle).toEqual(before.bundle);
    },
  );

  it('lists and inspects bundled first-party workflows directly without editing the project', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-workflows-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const initial = store.commit({
      projectId,
      requestKey: 'seed-workflows',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-workflows',
      bundle: bundle(),
    });
    store.close();
    const io = streams(
      'workflow list\nworkflow inspect joy.first-party.multilingual-promo\nquit\n',
      true,
    );

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    expect(io.text()).toContain('joy.first-party.long-video-draft-reels');
    expect(io.text()).toContain('joy.first-party.multilingual-promo');
    expect(io.text()).toContain('Definition version 1.0.0');
    expect(io.text()).toContain('approve-copy');
    expect(io.text()).toContain('Inspection only');
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(initial.resultingRevision);
  });

  it('lists stable caption cue IDs and relative timing through the cues query', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-cues-'));
    const database = join(profile, 'projects.sqlite3');
    const saved = bundle();
    const document = parseSrt('1\n00:00:00,250 --> 00:00:00,900\nسلام 🙂\n', {
      documentId: 'studio-cues-doc',
      language: 'fa-IR',
    }).document;
    const visual = saved.visual;
    const root = visual.compositions[visual.rootCompositionId]!;
    const seedStore = new SqliteProjectHeadStore(database);
    const receipt = seedStore.commit({
      projectId,
      requestKey: 'seed-cues',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-cues',
      bundle: {
        ...saved,
        visual: {
          ...visual,
          captionDocuments: { [document.id]: document },
          compositions: {
            ...visual.compositions,
            [root.id]: {
              ...root,
              tracks: [
                ...root.tracks,
                {
                  id: 'studio-caption-track',
                  kind: 'caption',
                  name: 'Captions',
                  order: root.tracks.length,
                  enabled: true,
                  locked: false,
                  clips: [
                    {
                      kind: 'caption',
                      id: 'cue-clip',
                      startUs: 2_000_000,
                      durationUs: 1_000_000,
                      captionDocumentId: document.id,
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    });
    seedStore.close();
    const io = streams('cues cue-clip\nquit\n', true);

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    const output = io.text().replace(/\s+/gu, '');
    expect(output).toContain(`Savedcaptioncues·cue-clip·revision${receipt.resultingRevision}`);
    expect(output).toContain(`${document.segments[0]!.id}250000–900000μsسلام🙂`);
    expect(output).toContain('1cues·clip-relativemicroseconds');
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(receipt.resultingRevision);
  });

  it('inspects the saved timeline and track statuses through the interactive local query', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-inspect-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const receipt = store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: bundle(),
    });
    store.close();
    const io = streams('timeline\n\n\n\ntracks\nquit\n', true);

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    const output = io.text().replace(/\s+/gu, ' ');
    expect(output).toContain('Saved timeline · revision ');
    expect(io.text()).toContain('No saved timeline items match.');
    expect(output).toContain('Saved tracks · revision ');
    expect(output).toContain('Video 1 (track-v1; visual; enabled · unlocked · unmuted)');
    expect(output).toContain('Audio 1 (track-a1; audio; enabled · unlocked · unmuted)');
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(receipt.resultingRevision);
  });

  it('discovers prepared Sepia amount and exact removal routes in Studio edit help', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-effects-discovery-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const receipt = store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: bundle(),
    });
    store.close();
    const io = streams('edit\nquit\n', true);

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    expect(io.text()).toContain('effect.setClipAmount');
    expect(io.text()).toContain('effect.removeClip');
    expect(io.text()).toContain('effect.reorderClip');
    expect(io.text()).toContain('effect.setClipEnabled');
    expect(io.text()).toContain('timeline.setClipRate');
    expect(io.text()).toContain('timeline.toggleClipReverse');
    expect(io.text()).toContain('timeline.freezeFrame');
    expect(io.text()).toContain('timeline.duplicateClip');
    expect(io.text()).toContain('scene.setCamera');
    expect(io.text()).toMatch(/effect\.reorderClip[\s\S]{0,220}--index/u);
    expect(io.text()).toMatch(/effect\.setClipAmount[\s\S]{0,180}--effect-instance/u);
    expect(io.text()).toMatch(/effect\.removeClip[\s\S]{0,180}--effect-instance/u);
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(receipt.resultingRevision);
  });

  it('offers exact saved transition removal in Studio edit help', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-transition-remove-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const receipt = store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: bundle(),
    });
    store.close();
    const io = streams('edit\nquit\n', true);

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    expect(io.text()).toContain('transition.remove');
    expect(io.text()).toContain('<transition-id>');
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(receipt.resultingRevision);
  });

  it('reviews, applies, and undoes an exact saved transition removal in Studio', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-transition-remove-apply-'));
    const database = join(profile, 'projects.sqlite3');
    const base = bundle();
    const clips = [
      {
        id: 'transition-out',
        kind: 'video' as const,
        assetId: 'transition-out-asset',
        startUs: 0,
        durationUs: 2_000_000,
        sourceInUs: 0,
      },
      {
        id: 'transition-in',
        kind: 'video' as const,
        assetId: 'transition-in-asset',
        startUs: 2_000_000,
        durationUs: 2_000_000,
        sourceInUs: 0,
      },
    ];
    const transition = {
      id: 'saved-transition',
      trackId: 'visual-track',
      leftClipId: 'transition-out',
      rightClipId: 'transition-in',
      type: 'gl:fade',
      durationUs: 400_000,
    };
    const rootTimeline = base.timeline.compositions.root!;
    const rootVisual = base.visual.compositions.root!;
    const saved = {
      ...base,
      timeline: {
        ...base.timeline,
        compositions: {
          ...base.timeline.compositions,
          root: {
            ...rootTimeline,
            tracks: rootTimeline.tracks.map((track) =>
              track.id === 'visual-track' ? { ...track, clips } : track,
            ),
          },
        },
      },
      visual: {
        ...base.visual,
        compositions: {
          ...base.visual.compositions,
          root: {
            ...rootVisual,
            width: rootTimeline.width,
            height: rootTimeline.height,
            tracks: rootTimeline.tracks.map((track) => ({
              id: track.id,
              kind: track.kind,
              ...(track.family === undefined ? {} : { family: track.family }),
              name: track.name ?? track.id,
              order: track.order,
              enabled: track.enabled,
              locked: track.locked ?? false,
              clips: track.id === 'visual-track' ? clips : track.clips,
            })),
          },
        },
        assets: Object.fromEntries(
          clips.map((clip) => [
            clip.assetId,
            {
              id: clip.assetId,
              kind: 'video' as const,
              displayName: clip.assetId,
              descriptor: { mimeType: 'video/mp4', durationUs: 4_000_000 },
            },
          ]),
        ),
        universalTimeline: {
          schemaVersion: 1 as const,
          items: clips.map((clip, index) => ({
            id: clip.id,
            compositionId: 'root',
            trackId: transition.trackId,
            elementKind: 'video' as const,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            sourceInUs: clip.sourceInUs,
            source: { kind: 'asset' as const, id: clip.assetId },
            withinTrackOrder: index,
          })),
        },
        transitions: [transition],
      },
    };
    const store = new SqliteProjectHeadStore(database);
    const receipt = store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: saved,
    });
    store.close();
    const io = streams(
      'transitions\nedit transition.remove saved-transition\napply\napply\nundo\nundo\nquit\n',
      true,
    );

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    expect(io.text()).toContain('transition.remove');
    expect(io.text()).toContain('saved-transition');
    expect(io.text()).toContain('Saved revision:');
    expect(io.text()).toContain('Undo saved at revision');
    expect(readSavedProjectHead(database, projectId)?.bundle).toEqual(saved);
    expect(readSavedProjectHead(database, projectId)?.revision).not.toBe(receipt.resultingRevision);
  });

  it('redacts unsafe transition fields and shows locked prepare eligibility in Studio', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-transition-list-redaction-'));
    const database = join(profile, 'projects.sqlite3');
    const base = bundle();
    const transitions = [
      {
        id: 'studio-locked-transition',
        trackId: 'visual-track',
        leftClipId: 'left',
        rightClipId: 'right',
        type: 'gl:fade',
        durationUs: 400_000,
      },
      {
        id: 'studio-unknown-backend',
        trackId: 'visual-track',
        leftClipId: 'left',
        rightClipId: 'right',
        type: 'STUDIO_CONTROL_CANARY/transition-secret',
        durationUs: 400_000,
      },
      {
        id: 'STUDIO_IMPOSSIBLE/ID_CANARY',
        trackId: 'visual-track',
        leftClipId: 'left',
        rightClipId: 'right',
        type: 'gl:fade',
        durationUs: 400_000,
      },
    ];
    const store = new SqliteProjectHeadStore(database);
    store.commit({
      projectId,
      requestKey: 'seed-studio-transition-list-redaction',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-studio-transition-list-redaction',
      bundle: {
        ...base,
        visual: {
          ...base.visual,
          timelineTrackDeck: {
            schemaVersion: 1,
            rows: [
              {
                compositionId: 'root',
                trackId: 'visual-track',
                family: 'visual',
                name: 'Video',
                order: 1,
                enabled: true,
                locked: true,
              },
            ],
          },
          transitions,
        },
      },
    });
    store.close();
    const io = streams('transitions\nquit\n', true);

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    expect(io.text()).toContain('studio-locked-transition');
    expect(io.text()).toMatch(/blocked ·\s+locked/u);
    expect(io.text()).toContain('studio-unknown-backend · unknown');
    expect(io.text()).toMatch(/transition entries omitted as\s+unaddressable/u);
    expect(io.text()).not.toContain('STUDIO_CONTROL_CANARY');
    expect(io.text()).not.toContain('STUDIO_IMPOSSIBLE/ID_CANARY');
  });

  it('reviews and applies one exact overlapping visual-layer step through Studio', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-layer-order-'));
    const database = join(profile, 'projects.sqlite3');
    const saved = bundle();
    const clipA = {
      id: 'layer-clip-a',
      kind: 'video' as const,
      assetId: 'a',
      startUs: 0,
      durationUs: 3_000_000,
      sourceInUs: 0,
      playbackRate: 1,
    };
    const clipB = {
      id: 'layer-clip-b',
      kind: 'video' as const,
      assetId: 'b',
      startUs: 2_000_000,
      durationUs: 3_000_000,
      sourceInUs: 0,
      playbackRate: 1,
    };
    const rootTrack = saved.timeline.compositions.root!.tracks.find(
      (track) => track.id === 'visual-track',
    )!;
    const visualRoot = saved.visual.compositions.root!;
    const object = (id: string, text: string) => ({
      id,
      kind: 'text' as const,
      text,
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    });
    const store = new SqliteProjectHeadStore(database);
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-layer-order',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-layer-order',
      bundle: {
        ...saved,
        timeline: {
          ...saved.timeline,
          compositions: {
            ...saved.timeline.compositions,
            root: {
              ...saved.timeline.compositions.root!,
              tracks: saved.timeline.compositions.root!.tracks.map((track) =>
                track.id === 'visual-track' ? { ...track, clips: [clipA, clipB] } : track,
              ),
            },
          },
        },
        visual: {
          ...saved.visual,
          universalTimeline: {
            ...saved.visual.universalTimeline!,
            schemaVersion: 1,
            items: [
              {
                id: 'layer-clip-a',
                compositionId: 'root',
                trackId: 'visual-track',
                elementKind: 'text' as const,
                startUs: clipA.startUs,
                durationUs: clipA.durationUs,
                source: { kind: 'object' as const, id: 'layer-a' },
                withinTrackOrder: 0,
              },
              {
                id: 'layer-clip-b',
                compositionId: 'root',
                trackId: 'visual-track',
                elementKind: 'text' as const,
                startUs: clipB.startUs,
                durationUs: clipB.durationUs,
                source: { kind: 'object' as const, id: 'layer-b' },
                withinTrackOrder: 1,
              },
            ],
          },
          compositions: {
            ...saved.visual.compositions,
            root: {
              ...visualRoot,
              tracks: [
                ...visualRoot.tracks.filter((track) => track.id !== 'visual-track'),
                {
                  ...rootTrack,
                  name: rootTrack.name ?? 'Video',
                  locked: rootTrack.locked ?? false,
                  family: 'visual' as const,
                  clips: [clipA, clipB],
                },
              ],
            },
          },
          visualObjects: {
            ...saved.visual.visualObjects,
            'layer-a': object('layer-a', 'A'),
            'layer-b': object('layer-b', 'B'),
          },
          pluginData: {
            ...saved.visual.pluginData,
            'joy.clipObjects': { 'layer-clip-a': 'layer-a', 'layer-clip-b': 'layer-b' },
            'joy.monitor.layerOrder': {
              version: 1,
              tracks: { 'visual-track': ['layer-a', 'layer-b'], unrelated: ['preserve'] },
            },
          },
        },
      },
    });
    const before = readSavedProjectHead(database, projectId)!;
    store.close();
    const io = streams(
      'edit monitor.moveVisualLayer forward --clip layer-clip-a --object layer-a --track visual-track\napply\napply\nundo\nundo\nquit\n',
      true,
    );
    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    const after = readSavedProjectHead(database, projectId)!;
    expect(after.bundle).toEqual(before.bundle);
    expect(io.text()).toContain('monitor.moveVisualLayer');
    expect(io.text()).toContain('Undo saved at revision');
    expect(readSavedProjectHead(database, projectId)?.bundle).toEqual(before.bundle);
    expect(before.revision).toBe(seeded.resultingRevision);
  });

  it('reports a saved timeline query failure interactively without changing the project', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-inspect-failure-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const receipt = store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: bundle(),
    });
    store.close();
    const io = streams('timeline\nmissing-track\n\n\nquit\n', true);

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    expect(io.text()).toMatch(/Could not inspect saved timeline: No\s+track matches the query\./u);
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(receipt.resultingRevision);
  });

  it('inspects a saved graph and reviews, applies and undoes one compatible connection', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-graph-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: {
        ...bundle(),
        graph: {
          schemaVersion: 1,
          nodes: ['source', 'target'].map((id) => ({
            id,
            type: 'transform.trim',
            schemaVersion: 1,
            label: id,
            inputs: [{ id: 'in', label: 'Input', dataType: 'VideoArtifact', required: true }],
            outputs: [{ id: 'out', label: 'Output', dataType: 'VideoArtifact', required: true }],
            config: { text: 'private-query-sentinel' },
            executionPolicy: { requiredCapabilities: ['timeline.write'], requiresApproval: false },
          })),
          edges: [],
        },
      },
    });
    const before = store.readHead(projectId)!;
    store.close();
    const io = streams(
      'graph\nedit graph.edge.connect source out target in\napply\napply\ngraph\nundo\nundo\nquit\n',
      true,
    );
    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    const output = io.text().replace(/\s+/gu, ' ');
    expect(output).toContain('Node "source" "transform.trim"');
    expect(output).toContain('"source" "out" → "target" "in"');
    expect(output).toContain('Undo saved at revision');
    expect(output).not.toContain('private-query-sentinel');
    expect(readSavedProjectHead(database, projectId)?.bundle).toEqual(before.bundle);
  });

  it('inspects the selected project 3D scene in Studio without changing its saved revision', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-scene-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const baseVisual = bundle().visual;
    const baseRoot = baseVisual.compositions[baseVisual.rootCompositionId]!;
    const unsafeRootId = 'C:\\private\\studio-root-id-canary';
    const unsafeCameraId = 'C:\\private\\studio-camera-id-canary';
    const unsafeLayerId = 'scene3d-C:\\private\\studio-layer-id-canary';
    const initial = store.commit({
      projectId,
      requestKey: 'seed-scene',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-scene',
      bundle: {
        ...bundle(),
        visual: {
          ...baseVisual,
          rootCompositionId: unsafeRootId,
          compositions: {
            ...baseVisual.compositions,
            [unsafeRootId]: {
              ...baseRoot,
              id: unsafeRootId,
              pixelAspectRatio: {
                ...baseRoot.pixelAspectRatio,
                path: 'C:\\private\\studio-pixel-aspect-canary',
              } as typeof baseRoot.pixelAspectRatio,
              activeCameraId: unsafeCameraId,
            },
          },
          visualObjects: {
            ...baseVisual.visualObjects,
            [unsafeCameraId]: {
              id: unsafeCameraId,
              kind: 'camera',
              camera: { fieldOfViewDeg: 52 },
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
            'scene3d-safe-layer': {
              id: 'scene3d-safe-layer',
              kind: 'image',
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
            [unsafeLayerId]: {
              id: unsafeLayerId,
              kind: 'image',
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
          pluginData: {
            ...baseVisual.pluginData,
            'joy.3d.v1': {
              'scene-studio': {
                version: 1,
                sceneId: 'scene-studio',
                sourceRefs: ['C:\\private\\scene-input.glb'],
                camera: { position: [3, 2, 5], target: [0, 0, 0] },
                model: { position: [0, 0, 0], rotation: [0, 0.5, 0], scale: [1, 1, 1] },
                light: {
                  intensity: 1,
                  color: '#ffffff',
                  path: 'C:\\private\\studio-scene-light-canary',
                },
                material: { colors: ['#112233'] },
              },
            },
          },
        },
      },
    });
    store.close();
    const io = streams('scene inspect scene-studio\nquit\n', true);

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    expect(io.text()).toContain('Scene scene-studio');
    expect(io.text()).toContain(initial.resultingRevision.slice(0, 12));
    expect(io.text()).toContain('Three.js WebGL');
    expect(io.text()).toContain('DPR');
    expect(io.text()).toContain('no render performed');
    expect(io.text()).toContain('offscreen MP4 3D');
    expect(io.text()).toContain('window.devicePixelRatio');
    expect(io.text()).toContain('no physical unit is saved');
    expect(io.text()).toContain('Composition [redacted]');
    expect(io.text().replace(/\s+/gu, ' ')).toContain(
      'project-wide 3D render layers 2; showing 2, redacted IDs 1, omitted by cap 0',
    );
    for (const canary of [
      'studio-root-id-canary',
      'studio-camera-id-canary',
      'studio-layer-id-canary',
      'studio-pixel-aspect-canary',
      'studio-scene-light-canary',
      'C:\\private\\scene-input.glb',
    ]) {
      expect(io.text()).not.toContain(canary);
    }
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(initial.resultingRevision);
  });

  it('discovers a prepared native edit, shows the quoted Unicode intent and uses exact Apply and Undo', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-prepared-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const initial = store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: bundle(),
    });
    const original = store.readHead(projectId)!;
    store.close();
    const io = streams(undefined, true);
    const running = handleStudioCommand([], flags(database), io);
    io.input.write('edit\nedit timeline.addTrack audio "Voz سلام" --track comments\n');
    await vi.waitFor(() => expect(io.text()).toContain('Reviewed plan'));
    const printed = io.text().replace(/\s+/gu, ' ');
    expect(printed).toContain('timeline.addTrack <visual|audio> <name> --track <new-track-id>');
    expect(printed).toContain('name "Voz سلام"');
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(initial.resultingRevision);
    io.input.write('apply\napply\n');
    await vi.waitFor(() => {
      expect(
        readSavedProjectHead(database, projectId)?.bundle.timeline.compositions.root?.tracks.at(-1),
      ).toMatchObject({ id: 'comments', family: 'audio', name: 'Voz سلام' });
    });
    io.input.end(
      'edit timeline.addTrack visual "Discard me" --track discarded\ndiscard\nundo\nundo\nquit\n',
    );
    expect(await running, io.text()).toBe(0);
    expect(io.text()).toContain('Plan discarded; project unchanged.');
    expect(io.text()).toContain('Undo saved at revision');
    expect(readSavedProjectHead(database, projectId)?.bundle).toEqual(original.bundle);
  });

  it('rejects project and approval flags and malformed quotes from the Studio edit line', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-edit-scope-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const original = store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: bundle(),
    });
    store.close();
    const io = streams(
      'edit timeline.addTrack audio Narration --track comments --project another\n' +
        'edit timeline.addTrack audio Narration --track comments --apply\n' +
        'edit timeline.addTrack audio "Unfinished\napply\nquit\n',
      true,
    );
    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    const output = io.text().replace(/\s+/gu, ' ');
    expect(output).toContain('Unknown option --project');
    expect(output).toContain('Unknown option --apply');
    expect(output).toContain('Close the quote');
    expect(output).toContain('There is no pending Studio plan to apply.');
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(original.resultingRevision);
  });

  it('refuses piped execution without changing the local project', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-test-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const receipt = store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: bundle(),
    });
    store.close();
    const io = streams('title\nShould not run\nquit\n', false);
    expect(await handleStudioCommand([], flags(database), io)).toBe(2);
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(receipt.resultingRevision);
  });

  it('opens the selected native project from the interactive picker', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-picker-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: bundle(),
    });
    store.close();
    const io = streams('9\n1\nquit\n', true);
    const result = await handleStudioCommand([], { ...flags(database), project: undefined }, io);
    expect(result, io.text()).toBe(0);
    expect(io.text()).toContain('Saved Desktop projects');
    expect(io.text()).toContain('Choose one of the displayed');
    expect(io.text()).toContain('Project: Studio test');
    expect(io.text()).toContain('Studio closed.');
  });

  it('forwards keyboard cancellation to a running encode before exiting', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-cancel-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: bundle(),
    });
    store.close();
    const io = streams(undefined, true);
    let signal: AbortSignal | undefined;
    let started!: () => void;
    const rendererStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(render, 'handleRenderEncodeCommand').mockImplementation(async (_args, renderFlags) => {
      signal = renderFlags.machine?.signal;
      started();
      return new Promise<number>((resolve) =>
        signal?.addEventListener('abort', () => resolve(130), { once: true }),
      );
    });
    const running = handleStudioCommand([], flags(database), io);
    io.input.write('encode\nfixture.mp4\n');
    await rendererStarted;
    io.input.write(String.fromCharCode(3));
    expect(await running).toBe(130);
    expect(signal?.aborted).toBe(true);
    expect(io.text()).toContain('Studio cancelled.');
    expect(io.text()).not.toContain('Verified MP4 encode completed.');
  });

  it('treats terminal EOF as a clean exit without a write', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-eof-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const initial = store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: bundle(),
    });
    store.close();
    const io = streams('', true);
    expect(await handleStudioCommand([], flags(database), io)).toBe(0);
    expect(io.text()).toContain('Session ended.');
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(initial.resultingRevision);
  });

  it('samples the selected saved revision into a new PNG without changing the project', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-frame-'));
    const database = join(profile, 'projects.sqlite3');
    const destination = join(profile, 'frame at 1.25s.png');
    const store = new SqliteProjectHeadStore(database);
    const initial = store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: bundle(),
    });
    store.close();
    const sample = vi.spyOn(monitor, 'handleMonitorFrameCommand').mockResolvedValue(0);
    const io = streams(`frame\n1.25\n"${destination}"\nquit\n`, true);
    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);
    expect(sample).toHaveBeenCalledExactlyOnceWith(
      ['frame'],
      expect.objectContaining({
        project: projectId,
        sqlitePath: database,
        expectedRevision: initial.resultingRevision,
        start: 1.25,
        output: destination,
        apply: false,
        machine: { signal: expect.any(AbortSignal) },
      }),
    );
    expect(io.text()).toContain('Verified PNG saved.');
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(initial.resultingRevision);
  });

  it('reviews, applies, and stores a Unicode title through the native edit authority', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-test-'));
    const database = join(profile, 'projects.sqlite3');
    const store = new SqliteProjectHeadStore(database);
    const initial = store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: bundle(),
    });
    store.close();
    const io = streams('/search title\ntitle\nسلام JOY\n0\n2\napply\nundo\nundo\nquit\n', true);
    const result = await handleStudioCommand([], flags(database), io);
    expect(result, io.text()).toBe(0);
    expect(io.text()).toContain('Apply this exact plan?');
    const saved = readSavedProjectHead(database, projectId);
    expect(saved?.revision).not.toBe(initial.resultingRevision);
    expect(
      Object.values(saved!.bundle.visual.visualObjects).some(
        (object) => object.kind === 'text' && object.text === 'سلام JOY',
      ),
    ).toBe(false);
    expect(io.text()).toContain('Matches: title');
    expect(io.text()).toContain('Undo saved at revision');
    expect(io.text()).toContain('Studio closed.');
  });

  it('imports a spaced PCM WAV, reviews an existing-asset placement, applies and undoes it', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-audio-'));
    const database = join(profile, 'projects.sqlite3');
    const source = join(profile, 'voice memo with spaces.wav');
    writeFileSync(source, pcmWave());
    const store = new SqliteProjectHeadStore(database);
    const initial = store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: bundle(),
    });
    store.close();
    const io = streams(
      `import\n"${source}"\nplace\n1\n0\n\napply\napply\nundo\nundo\nquit\n`,
      true,
    );

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);

    const saved = readSavedProjectHead(database, projectId)!;
    expect(saved.revision).not.toBe(initial.resultingRevision);
    expect(Object.values(saved.bundle.visual.assets)).toEqual([
      expect.objectContaining({ kind: 'audio', displayName: 'voice memo with spaces.wav' }),
    ]);
    expect(saved.bundle.timeline.compositions.root?.tracks[0]?.clips).toHaveLength(0);
    expect(io.text()).toContain('Imported PCM WAV');
    expect(io.text()).toMatch(/voice memo with\s+spaces\.wav/u);
    expect(io.text()).toContain('Reviewed plan');
    expect(io.text()).toMatch(/place audio voice memo with spaces\.wav\s+on Audio at 0s/u);
    expect(io.text()).toMatch(/Use apply to save this reviewed\s+placement/u);
    expect(io.text()).toContain('Undo saved at revision');
  });

  it('selects a static PNG and matching visual track from mixed imported assets', async () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-studio-image-'));
    const database = join(profile, 'projects.sqlite3');
    const audio = join(profile, 'voice.wav');
    const image = join(profile, 'poster art.png');
    writeFileSync(audio, pcmWave());
    copyFileSync(
      new URL('../../../../packages/test-fixtures/media/image.png', import.meta.url),
      image,
    );
    const store = new SqliteProjectHeadStore(database);
    store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: bundle(),
    });
    store.close();
    const io = streams(
      `import\n${audio}\nimport\n"${image}"\nplace\n2\n2\n0\n1\napply\napply\nundo\nundo\nquit\n`,
      true,
    );

    expect(await handleStudioCommand([], flags(database), io), io.text()).toBe(0);

    const saved = readSavedProjectHead(database, projectId)!;
    expect(Object.values(saved.bundle.visual.assets)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'audio', displayName: 'voice.wav' }),
        expect.objectContaining({ kind: 'image', displayName: 'poster art.png' }),
      ]),
    );
    expect(io.text()).toContain('Imported assets');
    expect(io.text()).toMatch(/Asset number 1-2/u);
    expect(io.text()).toContain('static PNG image poster art.png');
    expect(io.text()).toContain('Image asset: poster art.png');
    expect(io.text()).toContain('2. Overlay (visual-track-2)');
    expect(io.text()).toContain('place image poster art.png on Overlay');
    expect(saved.bundle.timeline.compositions.root?.tracks[2]?.clips).toHaveLength(0);
  });

  it.each([40, 80, 120])(
    'keeps the project header within %i terminal columns without ANSI color',
    async (columns) => {
      profile = mkdtempSync(join(tmpdir(), 'joy-studio-width-'));
      const database = join(profile, 'projects.sqlite3');
      const store = new SqliteProjectHeadStore(database);
      store.commit({
        projectId,
        requestKey: 'seed',
        expectedRevision: null,
        policyDigest: 'fixture',
        operationDigest: 'seed',
        bundle: bundle(),
      });
      store.close();
      const io = streams('/help\nquit\n', true);
      io.output.columns = columns;
      expect(io.output.columns).toBe(columns);
      expect(await handleStudioCommand([], flags(database), io)).toBe(0);
      const help = io.text().replace(/\s+/gu, ' ');
      expect(help).toContain('import — import PCM WAV, static PNG, or H.264 MP4');
      expect(help).toContain('place — review an imported media placement');
      expect(help).toContain('timeline — inspect saved items');
      expect(help).toContain('tracks — inspect native track rows and statuses');
      const borderLines = io
        .text()
        .split(/\r?\n/u)
        .filter((line) => line.includes('│'));
      expect(borderLines.length).toBeGreaterThan(2);
      for (const line of borderLines) expect(Array.from(line).length, line).toBe(columns);
      expect(io.text()).not.toContain(String.fromCharCode(27));
    },
  );

  it('keeps --help, Studio terminal boundary, and skills/joy-media-cli docs in parity (KIT-03-T3)', async () => {
    const skillText = readFileSync(
      new URL('../../../../skills/joy-media-cli/SKILL.md', import.meta.url),
      'utf8',
    );
    const recipesText = readFileSync(
      new URL('../../../../skills/joy-media-cli/RECIPES.md', import.meta.url),
      'utf8',
    );
    const captured: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...values) => {
      captured.push(values.map(String).join(' '));
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      printHelp();
      const topHelp = captured.join('\n');
      expect(topHelp).toContain('render [plan|headless|encode');
      expect(topHelp).toContain('verify export <file.mp4|file.mov>');
      expect(topHelp).toContain('skills install --local | list');
      expect(topHelp).toContain('mcp [--projects-root <dir>]');

      for (const cmd of [
        'studio',
        'render',
        'verify',
        'scene',
        'caption',
        'skills',
        'mcp',
        'edit',
      ]) {
        captured.length = 0;
        expect(printCommandHelp(cmd)).toBe(true);
        const cmdHelp = captured.join('\n');
        if (cmd === 'studio') {
          expect(cmdHelp).toContain('joy-media studio [--project <catalog-id>]');
          expect(cmdHelp).toContain('speech status');
          expect(cmdHelp).toContain('speech transcribe');
          expect(cmdHelp).toContain('speech synthesize');
        } else if (cmd === 'render') {
          expect(cmdHelp).toContain('render headless');
          expect(cmdHelp).toContain('render encode');
        } else if (cmd === 'verify') {
          expect(cmdHelp).toContain('verify export <file.mp4|file.mov>');
        } else if (cmd === 'scene') {
          expect(cmdHelp).toContain('Offscreen MP4 encoding currently refuses 3D scene objects');
        }
      }

      // Non-TTY Studio refusal while direct speech status remains scriptable ahead of TTY check
      const nonTty = streams(undefined, false);
      expect(await handleStudioCommand([], flags('unused-non-tty.sqlite3'), nonTty)).toBe(2);
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining('studio requires an interactive terminal'),
      );
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }

    expect(skillText).toContain('joy-media studio [--project <catalog-id>]');
    expect(skillText).toContain('joy-media studio speech status');
    expect(skillText).toContain('joy-media render headless');
    expect(skillText).toContain('joy-media verify export PATH_TO_EXISTING_FILE.mp4 --json');
    expect(skillText).toContain('joy-media skills install --local --dir <workspace> --json');
    expect(recipesText).toContain('joy-media edit undo');
  });
});
