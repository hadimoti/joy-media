import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseStudioEditArguments, runCli } from '../cli.js';
import { withStructuredCliOutput } from '../utils/logger.js';
import { handleSpeechCommand } from './speech-command.js';
import { createDefaultProject } from '../utils/project-loader.js';
import { bindSpeechSource } from './speech-source.js';

function resolveTestPython(): string | undefined {
  if (process.env.JOY_MEDIA_TEST_PYTHON) return process.env.JOY_MEDIA_TEST_PYTHON;
  const launchers = process.platform === 'win32' ? [['py', '-3'], ['python']] : [['python3']];
  for (const [command, ...prefix] of launchers) {
    try {
      const candidate = execFileSync(
        command!,
        [...prefix, '-I', '-S', '-c', 'import sys;print(sys.executable)'],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      ).trim();
      if (candidate && existsSync(candidate)) return candidate;
    } catch {
      /* Try the next local interpreter. */
    }
  }
  return undefined;
}
const testPython = resolveTestPython();

let root = '';
afterEach(() => {
  vi.restoreAllMocks();
  if (root) rmSync(root, { recursive: true, force: true });
  root = '';
});

function wav(): Buffer {
  const bytes = Buffer.alloc(16044);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(16000, 40);
  return bytes;
}

describe('speech source saved-head binding', () => {
  it('does not create a database for a missing project', () => {
    root = mkdtempSync(join(tmpdir(), 'joy-speech-source-'));
    const database = join(root, 'missing.sqlite');
    expect(() => bindSpeechSource(database, 'missing', 'missing', false)).toThrow();
    expect(existsSync(database)).toBe(false);
  });

  it('binds a registered original, checks placement and revision, and detects changed bytes', async () => {
    root = mkdtempSync(join(tmpdir(), 'joy-speech-source-'));
    const database = join(root, 'joy-media.sqlite3');
    const library = join(root, 'library');
    const projectId = 'speech-source-fixture';
    const store = new SqliteProjectHeadStore(database);
    const initial = store.commit({
      projectId,
      requestKey: 'initial',
      expectedRevision: null,
      policyDigest: 'fixture-policy',
      operationDigest: 'initial',
      bundle: {
        timeline: {
          schemaVersion: 0,
          id: 'timeline-fixture',
          rootCompositionId: 'root',
          compositions: {
            root: {
              id: 'root',
              name: 'Root',
              width: 640,
              height: 360,
              frameRate: { num: 30, den: 1 },
              durationUs: 1000000,
              tracks: [],
            },
          },
        },
        visual: { ...createDefaultProject('Synthetic speech'), id: 'visual-fixture' },
        lookInstances: { id: 'looks-fixture', schemaVersion: 1, instances: {} },
      },
    });
    store.close();
    const db = new DatabaseSync(database);
    db.exec(
      'CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)',
    );
    db.prepare('INSERT INTO app_settings VALUES (?, ?, ?)').run(
      'asset_library_directory',
      library,
      new Date().toISOString(),
    );
    db.close();
    const bytes = wav();
    const input = join(root, 'input.wav');
    writeFileSync(input, bytes);
    const assetId = 'joylib-' + createHash('sha256').update(bytes).digest('hex');
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(
      await runCli([
        'assets',
        'import',
        input,
        '--project',
        projectId,
        '--sqlite-path',
        database,
        '--json',
      ]),
    ).toBe(0);
    const importedStore = new SqliteProjectHeadStore(database);
    const head = importedStore.readHead(projectId)!;
    expect(bindSpeechSource(database, projectId, assetId, false).source.bytes).toBe(bytes.length);
    expect(() => bindSpeechSource(database, projectId, assetId, true)).toThrow();
    const libraryReference = bindSpeechSource(database, projectId, assetId, true, head.revision, {
      allowUnplacedReference: true,
    });
    expect(libraryReference.source.bytes).toBe(bytes.length);
    libraryReference.revalidate();
    expect(() =>
      bindSpeechSource(database, projectId, assetId, false, initial.resultingRevision),
    ).toThrow();
    const composition = head.bundle.timeline.compositions.root!;
    const timeline = {
      ...head.bundle.timeline,
      compositions: {
        ...head.bundle.timeline.compositions,
        root: {
          ...composition,
          tracks: [
            {
              id: 'audio-0',
              kind: 'video' as const,
              family: 'audio' as const,
              order: 0,
              enabled: true,
              clips: [
                {
                  id: 'clip-0',
                  kind: 'video' as const,
                  assetId,
                  startUs: 0,
                  durationUs: 1000000,
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    };
    const placed = importedStore.commit({
      projectId,
      requestKey: 'placed',
      expectedRevision: head.revision,
      policyDigest: 'fixture-policy',
      operationDigest: 'placed',
      bundle: { ...head.bundle, timeline },
    });
    importedStore.close();
    expect(() => libraryReference.revalidate()).toThrow();
    const binding = bindSpeechSource(database, projectId, assetId, true, placed.resultingRevision);
    expect(readFileSync(binding.source.path)).toEqual(bytes);
    const marker = join(root, 'runner.json');
    const runnerScript = [
      "const fs=require('node:fs'),crypto=require('node:crypto'),a=process.argv;",
      "const r=JSON.parse(fs.readFileSync(a[a.indexOf('--request')+1],'utf8')),o=a[a.indexOf('--output-dir')+1];",
      'const original=' +
        JSON.stringify(binding.source.path) +
        ', expected=' +
        JSON.stringify(binding.source.sha256) +
        ';',
      "const source=r.sourcePath||r.referencePath;if(!source||source===original||crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex')!==expected)process.exit(8);",
      'fs.writeFileSync(' +
        JSON.stringify(marker) +
        ',JSON.stringify({type:r.type,nonCommercial:r.nonCommercial}));',
      "if(r.type==='speech.transcribe')fs.writeFileSync(o+'/transcript.json',JSON.stringify({language:r.language,words:[{text:'Hello',startUs:0,endUs:50000}],speakers:[],provenance:{providerId:'local',modelId:r.modelId,createdAt:new Date().toISOString()}}));",
      "else {if(r.nonCommercial!==true)process.exit(9);fs.writeFileSync(o+'/voice.wav',Buffer.from(" +
        JSON.stringify(bytes.toString('base64')) +
        ",'base64'));fs.writeFileSync(o+'/timings.json',JSON.stringify({durationUs:1000000,timingSource:'native',words:[]}));}",
    ].join('');
    const model = {
      runner: {
        command: process.execPath,
        prefixArgs: ['-e', runnerScript, '--'],
        ...(testPython ? { supervisorPython: testPython } : {}),
      },
      modelPath: join(root, 'synthetic-model'),
      scriptPath: 'synthetic-runner',
    };
    const availability = { transcribe: model, synthesis: { 'chatterbox-fa': model } };
    const flags = {
      ...parseStudioEditArguments([], []).flags,
      json: true,
      project: projectId,
      asset: assetId,
      sqlitePath: database,
      expectedRevision: placed.resultingRevision,
    };
    const run = async (action: 'transcribe' | 'synthesize', extra: Record<string, unknown>) =>
      withStructuredCliOutput({ diagnostics: false, emit: () => undefined }, () =>
        handleSpeechCommand([action], { ...flags, ...extra }, { availability: () => availability }),
      );
    expect(
      await run('transcribe', { language: 'en-US', output: join(root, 'transcript.json') }),
    ).toBe(0);
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ type: 'speech.transcribe' });
    const text = join(root, 'text.txt');
    writeFileSync(text, 'Synthetic Persian reference');
    expect(
      await run('synthesize', {
        language: 'fa-IR',
        textFile: text,
        consent: true,
        purpose: 'personal-noncommercial',
        output: join(root, 'voice.wav'),
      }),
    ).toBe(0);
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({
      type: 'speech.synthesize',
      nonCommercial: true,
    });
    expect(readFileSync(binding.source.path)).toEqual(bytes);
    const unchangedStore = new SqliteProjectHeadStore(database);
    expect(unchangedStore.readHead(projectId)?.revision).toBe(placed.resultingRevision);
    const noPlacement = unchangedStore.commit({
      projectId,
      requestKey: 'remove-audio-placement',
      expectedRevision: placed.resultingRevision,
      policyDigest: 'fixture-policy',
      operationDigest: 'remove-audio-placement',
      bundle: { ...unchangedStore.readHead(projectId)!.bundle, timeline: head.bundle.timeline },
    });
    unchangedStore.close();
    const unplacedArgs = {
      language: 'fa-IR',
      textFile: text,
      purpose: 'personal-noncommercial',
      expectedRevision: noPlacement.resultingRevision,
    };
    expect(
      await run('synthesize', {
        ...unplacedArgs,
        consent: true,
        output: join(root, 'must-refuse.wav'),
      }),
    ).toBe(1);
    expect(
      await run('synthesize', {
        ...unplacedArgs,
        libraryReference: true,
        output: join(root, 'no-consent.wav'),
      }),
    ).toBe(1);
    expect(
      parseStudioEditArguments(['--library-reference'], ['library-reference']).flags
        .libraryReference,
    ).toBe(true);
    expect(
      await run('synthesize', {
        ...unplacedArgs,
        libraryReference: true,
        consent: true,
        output: join(root, 'library-voice.wav'),
      }),
    ).toBe(0);
    const finalStore = new SqliteProjectHeadStore(database);
    expect(finalStore.readHead(projectId)?.revision).toBe(noPlacement.resultingRevision);
    finalStore.close();
    const catalog = new DatabaseSync(database);
    const hasInternal = catalog
      .prepare('PRAGMA table_info(local_assets)')
      .all()
      .some((column) => column.name === 'internal');
    if (!hasInternal)
      catalog.exec('ALTER TABLE local_assets ADD COLUMN internal INTEGER NOT NULL DEFAULT 0');
    catalog.prepare('UPDATE local_assets SET internal = 1 WHERE asset_id = ?').run(assetId);
    expect(() => bindSpeechSource(database, projectId, assetId, true)).toThrow();
    catalog.prepare('UPDATE local_assets SET internal = 0 WHERE asset_id = ?').run(assetId);
    catalog.prepare('UPDATE local_assets SET bytes = bytes + 1 WHERE asset_id = ?').run(assetId);
    expect(() => bindSpeechSource(database, projectId, assetId, false)).toThrow();
    catalog.prepare('UPDATE local_assets SET bytes = bytes - 1 WHERE asset_id = ?').run(assetId);
    catalog.close();
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
    writeFileSync(binding.source.path, changed);
    expect(() => binding.revalidate()).toThrow();
  });
});
