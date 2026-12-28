import { execFileSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as ChildProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { emptyLookInstancesDocument, frameStartUs, rational } from '@joy-media/project-schema';
import {
  ProjectHeadRequestConflictError,
  readSavedProjectHead,
  resolveNativeProjectOriginal,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
} from '@joy-media/project-persistence/desktop';
import { describe, expect, it, vi } from 'vitest';
import { WorkerRuntime } from './runtime.js';
import {
  inspectWavPcmFraming,
  isPersianSpeechLanguage,
  normalizeSpeechInputText,
  readSpeechDerivative,
  resolveSpeechRunnerRoot,
  runConfiguredSpeechTts,
  runSpeechJob,
  selectTranscribeRunner,
  speechAvailabilityFromEnvironment,
  type SpeechAvailability,
  type SpeechModelRunner,
} from './local-speech.js';
import { commitSynthesizedSpeechToProject } from './speech-project-placement.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawnSync: (command: string, args: readonly string[], options: unknown) =>
      args[0] === '-c'
        ? { status: 0 }
        : actual.spawnSync(command, args, options as Parameters<typeof actual.spawnSync>[2]),
  };
});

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

const noCancel = () => false;
const noProgress = async () => undefined;

function fixtureRunner(script: string) {
  return {
    command: process.execPath,
    prefixArgs: ['-e', script, '--'],
    ...(testPython ? { supervisorPython: testPython } : {}),
  };
}

function wavBytes(durationMs = 100) {
  const sampleRate = 24_000;
  const frames = (sampleRate * durationMs) / 1000;
  const dataBytes = frames * 2;
  const header = Buffer.alloc(44 + dataBytes);
  header.write('RIFF', 0);
  header.writeUInt32LE(header.length - 8, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

function modelRunner(
  runner: SpeechModelRunner['runner'],
  modelPath: string,
  scriptPath = 'fixture.py',
): SpeechModelRunner {
  return { runner, modelPath, scriptPath };
}

function availability(value: SpeechAvailability): SpeechAvailability {
  return value;
}

describe('local speech worker runner', () => {
  it.each([
    { sourceBytes: 12 },
    { sourceSha256: 'a'.repeat(64) },
    { sourceBytes: 12, sourceSha256: 'a'.repeat(64) },
    { sourceFd: 4, sourceBytes: 12 },
    { sourceFd: 4, sourceSha256: 'a'.repeat(64) },
    { sourceFd: -1, sourceBytes: 12, sourceSha256: 'a'.repeat(64) },
    { sourceFd: 4, sourceBytes: 0, sourceSha256: 'a'.repeat(64) },
    { sourceFd: 4, sourceBytes: 12, sourceSha256: 'invalid' },
  ])('rejects partial or invalid held-source claims without falling back: %o', async (claim) => {
    const downloadJobAsset = vi.fn(async () => undefined);
    const progress = vi.fn(async () => undefined);
    await expect(
      runSpeechJob({
        jobId: 'synthetic-source-claim',
        jobType: 'speech.transcribe',
        payload: { schemaVersion: 1, language: 'en-US', modelId: 'faster-whisper-large-v3-turbo' },
        availability: { transcribe: modelRunner(fixtureRunner(''), 'synthetic'), synthesis: {} },
        derivativeDirectory: 'unused',
        assetId: 'synthetic-asset',
        sourcePath: 'unused',
        downloadJobAsset,
        cancelled: noCancel,
        progress,
        ...claim,
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_UNAVAILABLE' });
    expect(downloadJobAsset).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
  });

  it('reports unverified cleanup when an owned runner never closes after cancellation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-cancel-stuck-'));
    const source = join(root, 'source.wav');
    writeFileSync(source, wavBytes());
    const jobId = 'unverified-' + randomUUID();
    const prefix = '.joy-speech-';
    const before = new Set(readdirSync(tmpdir()).filter((entry) => entry.startsWith(prefix)));
    const fake = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: undefined,
      kill: vi.fn(),
      unref: vi.fn(),
    });
    let started = false;
    const actualSpawn = ChildProcess.spawn;
    const spy = vi.spyOn(ChildProcess, 'spawn').mockImplementation((...args) => {
      if (
        Array.isArray(args[1]) &&
        args[1].some((arg) => String(arg).endsWith('owned_speech_scratch.py'))
      )
        return actualSpawn(...args);
      started = true;
      return fake as unknown as ReturnType<typeof ChildProcess.spawn>;
    });
    const fallback = setTimeout(() => fake.emit('close', null), 4500);
    try {
      const began = Date.now();
      await expect(
        runSpeechJob({
          jobId,
          jobType: 'speech.transcribe',
          payload: {
            schemaVersion: 1,
            language: 'en-US',
            modelId: 'faster-whisper-large-v3-turbo',
          },
          sourcePath: source,
          availability: { transcribe: modelRunner(fixtureRunner(''), root), synthesis: {} },
          derivativeDirectory: join(root, 'derivatives'),
          cancelled: () => started,
          progress: noProgress,
        }),
      ).rejects.toMatchObject({ code: 'CLEANUP_UNVERIFIED' });
      expect(Date.now() - began).toBeLessThan(4000);
      expect(fake.unref).toHaveBeenCalled();
      expect(
        readdirSync(tmpdir()).some((entry) => entry.startsWith(prefix) && !before.has(entry)),
      ).toBe(true);
    } finally {
      clearTimeout(fallback);
      fake.emit('close', null);
      fake.stdin.destroy();
      fake.stdout.destroy();
      fake.stderr.destroy();
      spy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  }, 8000);

  it('finds Worker scripts beside a portable CLI bundle or in the source workspace', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-root-layout-'));
    const portableBundle = join(root, 'resources', 'app', 'cli', 'joy-media-bundle.mjs');
    const portableSpeech = join(root, 'resources', 'app', 'speech');
    const sourceBundle = join(root, 'apps', 'cli', 'dist', 'joy-media-bundle.mjs');
    const sourceSpeech = join(root, 'apps', 'worker', 'speech');
    for (const directory of [portableSpeech, sourceSpeech])
      mkdirSync(directory, { recursive: true });
    for (const directory of [portableSpeech, sourceSpeech]) {
      for (const name of ['transcribe.py', 'synthesize_kokoro.py', 'synthesize_chatterbox.py'])
        writeFileSync(join(directory, name), 'fixture');
    }
    try {
      expect(resolveSpeechRunnerRoot(pathToFileURL(portableBundle).href)).toBe(portableSpeech);
      expect(resolveSpeechRunnerRoot(pathToFileURL(sourceBundle).href)).toBe(sourceSpeech);
      expect(
        resolveSpeechRunnerRoot(
          pathToFileURL(join(root, 'relocated', 'joy-media-bundle.mjs')).href,
        ),
      ).toBe(join(root, 'relocated', '..', 'speech'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('treats absent speech configuration as unavailable', () => {
    expect(speechAvailabilityFromEnvironment({})).toMatchObject({
      synthesis: {},
      runnerScripts: { transcribe: true, kokoro: true, chatterbox: true },
    });
  });

  it('reports an unavailable local runner root explicitly for standalone status guidance', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-no-runners-'));
    try {
      const availability = speechAvailabilityFromEnvironment({ JOY_MEDIA_SPEECH_SCRIPT_DIR: root });
      expect(availability.runnerScripts).toEqual({
        transcribe: false,
        kokoro: false,
        chatterbox: false,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { name: 'only STT configured', stt: true, tts: false },
    { name: 'only TTS configured', stt: false, tts: true },
    { name: 'both configured', stt: true, tts: true },
    { name: 'neither configured', stt: false, tts: false },
  ])('reports independent availability and capabilities when $name', ({ stt, tts }) => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-availability-'));
    const runnerDir = join(root, 'runners');
    const modelDir = join(root, 'models');
    mkdirSync(runnerDir);
    for (const name of ['transcribe.py', 'synthesize_kokoro.py', 'synthesize_chatterbox.py'])
      writeFileSync(join(runnerDir, name), 'fixture');
    for (const name of [
      'faster-whisper-large-v3-turbo',
      'kokoro-82m',
      'chatterbox-en',
      'chatterbox-fa',
    ])
      mkdirSync(join(modelDir, name), { recursive: true });
    for (const name of [
      'conds.pt',
      's3gen.safetensors',
      't3_cfg.safetensors',
      'tokenizer.json',
      've.safetensors',
    ])
      writeFileSync(join(modelDir, 'chatterbox-en', name), 'fixture');
    for (const name of [
      't3_fa_expressive.safetensors',
      'persian_tts_engine.py',
      'grapheme_mtl_merged_expanded_v1.json',
    ])
      writeFileSync(join(modelDir, 'chatterbox-fa', name), 'fixture');
    mkdirSync(join(modelDir, 'chatterbox-en-base'));
    writeFileSync(join(modelDir, 'chatterbox-en-base', 've.safetensors'), 'fixture');
    writeFileSync(join(modelDir, 'chatterbox-en-base', 's3gen.safetensors'), 'fixture');
    const sttPython = join(root, 'stt-python.exe');
    const ttsPython = join(root, 'tts-python.exe');
    writeFileSync(sttPython, 'fixture STT executable');
    writeFileSync(ttsPython, 'fixture TTS executable');
    try {
      const result = speechAvailabilityFromEnvironment({
        JOY_MEDIA_SPEECH_STT_PYTHON: stt ? sttPython : undefined,
        JOY_MEDIA_SPEECH_TTS_PYTHON: tts ? ttsPython : undefined,
        JOY_MEDIA_SPEECH_RUNNER_DIR: runnerDir,
        JOY_MEDIA_SPEECH_MODEL_DIR: modelDir,
      });
      expect(result.transcribe?.runner.command).toBe(stt ? sttPython : undefined);
      expect(result.synthesis).toEqual(
        tts
          ? {
              'kokoro-82m': expect.objectContaining({
                runner: {
                  command: ttsPython,
                  prefixArgs: [join(runnerDir, 'synthesize_kokoro.py')],
                },
              }),
              'chatterbox-en': expect.objectContaining({
                runner: {
                  command: ttsPython,
                  prefixArgs: [join(runnerDir, 'synthesize_chatterbox.py')],
                },
              }),
              'chatterbox-fa': expect.objectContaining({
                runner: {
                  command: ttsPython,
                  prefixArgs: [join(runnerDir, 'synthesize_chatterbox.py')],
                },
              }),
            }
          : {},
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses an explicit local supervisor interpreter without replacing the model runner', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-supervisor-'));
    const runnerDir = join(root, 'runners');
    const modelDir = join(root, 'kokoro');
    const ttsPython = join(root, 'venv-python.exe');
    const supervisorPython = join(root, 'base-python.exe');
    mkdirSync(runnerDir);
    mkdirSync(modelDir);
    writeFileSync(join(runnerDir, 'synthesize_kokoro.py'), 'fixture');
    writeFileSync(ttsPython, 'model runner');
    writeFileSync(supervisorPython, 'process supervisor');
    try {
      const result = speechAvailabilityFromEnvironment({
        JOY_MEDIA_SPEECH_TTS_PYTHON: ttsPython,
        JOY_MEDIA_SPEECH_SUPERVISOR_PYTHON: supervisorPython,
        JOY_MEDIA_SPEECH_RUNNER_DIR: runnerDir,
        JOY_MEDIA_SPEECH_KOKORO_MODEL_PATH: modelDir,
      });
      expect(result.synthesis['kokoro-82m']?.runner).toEqual({
        command: ttsPython,
        prefixArgs: [join(runnerDir, 'synthesize_kokoro.py')],
        supervisorPython,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('checks the real Chatterbox files and gives Persian a setup reason when its base is absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-chatterbox-layout-'));
    const runnerDir = join(root, 'runners');
    const models = join(root, 'models');
    const python = join(root, 'python.exe');
    mkdirSync(runnerDir);
    mkdirSync(join(models, 'chatterbox-en'), { recursive: true });
    const isolatedFa = join(root, 'isolated', 'persian-only');
    mkdirSync(isolatedFa, { recursive: true });
    writeFileSync(join(runnerDir, 'synthesize_chatterbox.py'), 'fixture');
    writeFileSync(python, 'fixture');
    for (const name of [
      'conds.pt',
      's3gen.safetensors',
      't3_cfg.safetensors',
      'tokenizer.json',
      've.safetensors',
    ])
      writeFileSync(join(models, 'chatterbox-en', name), 'fixture');
    for (const name of [
      't3_fa_expressive.safetensors',
      'persian_tts_engine.py',
      'grapheme_mtl_merged_expanded_v1.json',
    ])
      writeFileSync(join(isolatedFa, name), 'fixture');
    try {
      const result = speechAvailabilityFromEnvironment({
        JOY_MEDIA_SPEECH_TTS_PYTHON: python,
        JOY_MEDIA_SPEECH_RUNNER_DIR: runnerDir,
        JOY_MEDIA_SPEECH_MODEL_DIR: models,
        JOY_MEDIA_SPEECH_CHATTERBOX_FA_MODEL_PATH: isolatedFa,
      });
      expect(result.synthesis['chatterbox-en']?.modelPath).toBe(join(models, 'chatterbox-en'));
      expect(result.synthesis['chatterbox-fa']).toBeUndefined();
      expect(result.setupRequired?.['chatterbox-fa']).toBe('CHATTERBOX_FA_BASE_FILES_MISSING');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not use the retired single-interpreter variable as a fallback', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-legacy-env-'));
    const runnerDir = join(root, 'runners');
    const modelDir = join(root, 'models');
    const legacyPython = join(root, 'legacy-python.exe');
    mkdirSync(runnerDir);
    for (const name of ['transcribe.py', 'synthesize_kokoro.py', 'synthesize_chatterbox.py'])
      writeFileSync(join(runnerDir, name), 'fixture');
    for (const name of [
      'faster-whisper-large-v3-turbo',
      'kokoro-82m',
      'chatterbox-en',
      'chatterbox-fa',
    ])
      mkdirSync(join(modelDir, name), { recursive: true });
    writeFileSync(legacyPython, 'fixture legacy executable');
    try {
      expect(
        speechAvailabilityFromEnvironment({
          JOY_MEDIA_SPEECH_PYTHON: legacyPython,
          JOY_MEDIA_SPEECH_RUNNER_DIR: runnerDir,
          JOY_MEDIA_SPEECH_MODEL_DIR: modelDir,
        }),
      ).toEqual({
        synthesis: {},
        runnerScripts: { transcribe: true, kokoro: true, chatterbox: true },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs transcription and synthesis with their separately configured executables', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-executable-routing-'));
    const derivatives = join(root, 'derivatives');
    const sttPython = join(root, 'stt-python.exe');
    const ttsPython = join(root, 'tts-python.exe');
    const sttArgv0 = join(root, 'stt-argv0.txt');
    const ttsArgv0 = join(root, 'tts-argv0.txt');
    copyFileSync(process.execPath, sttPython);
    copyFileSync(process.execPath, ttsPython);
    const sttScript = [
      "const fs=require('node:fs');const a=process.argv;",
      `fs.writeFileSync(${JSON.stringify(sttArgv0)},process.argv[0]);`,
      "const r=JSON.parse(fs.readFileSync(a[a.indexOf('--request')+1],'utf8'));const o=a[a.indexOf('--output-dir')+1];",
      "fs.writeFileSync(o+'/transcript.json',JSON.stringify({language:r.language,words:[{text:'Hello',startUs:0,endUs:50000}],speakers:[],sourceInput:{sha256:'forged',bytes:1},provenance:{providerId:'local',modelId:r.modelId,createdAt:new Date().toISOString()}}));",
    ].join('');
    const ttsScript = [
      "const fs=require('node:fs');const a=process.argv;",
      `fs.writeFileSync(${JSON.stringify(ttsArgv0)},process.argv[0]);`,
      "const o=a[a.indexOf('--output-dir')+1];",
      `fs.writeFileSync(o+'/voice.wav',Buffer.from(${JSON.stringify(wavBytes().toString('base64'))},'base64'));`,
      "fs.writeFileSync(o+'/timings.json',JSON.stringify({durationUs:100000,timingSource:'native',words:[]}));",
    ].join('');
    const config = availability({
      transcribe: modelRunner(
        {
          command: sttPython,
          prefixArgs: ['-e', sttScript, '--'],
          ...(testPython ? { supervisorPython: testPython } : {}),
        },
        root,
      ),
      synthesis: {
        'kokoro-82m': modelRunner(
          {
            command: ttsPython,
            prefixArgs: ['-e', ttsScript, '--'],
            ...(testPython ? { supervisorPython: testPython } : {}),
          },
          root,
        ),
      },
    });
    const source = join(root, 'source.wav');
    writeFileSync(source, wavBytes());
    try {
      await runSpeechJob({
        jobId: 'routed-stt',
        jobType: 'speech.transcribe',
        payload: { schemaVersion: 1, language: 'en-US', modelId: 'faster-whisper-large-v3-turbo' },
        sourcePath: source,
        availability: config,
        derivativeDirectory: derivatives,
        cancelled: noCancel,
        progress: noProgress,
      });
      await runSpeechJob({
        jobId: 'routed-tts',
        jobType: 'speech.synthesize',
        payload: { schemaVersion: 1, language: 'en-US', modelId: 'kokoro-82m', text: 'Hello' },
        availability: config,
        derivativeDirectory: derivatives,
        consent: { acknowledged: true, purpose: 'general' },
        cancelled: noCancel,
        progress: noProgress,
      });
      expect(readFileSync(sttArgv0, 'utf8')).toBe(sttPython);
      expect(readFileSync(ttsArgv0, 'utf8')).toBe(ttsPython);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('stages the held source descriptor even when its original pathname is replaced', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-held-source-'));
    const original = join(root, 'source.wav');
    const bytes = Buffer.from('verified source bytes');
    writeFileSync(original, bytes);
    const fd = openSync(original, 'r');
    renameSync(original, join(root, 'moved-original'));
    writeFileSync(original, 'foreign replacement');
    const script = [
      "const fs=require('node:fs');const a=process.argv;const r=JSON.parse(fs.readFileSync(a[a.indexOf('--request')+1],'utf8'));const o=a[a.indexOf('--output-dir')+1];",
      "if(fs.readFileSync(r.sourcePath,'utf8')!=='verified source bytes')process.exit(7);",
      "fs.writeFileSync(o+'/transcript.json',JSON.stringify({language:r.language,words:[],speakers:[],provenance:{providerId:'local',modelId:r.modelId,createdAt:new Date().toISOString()}}));",
    ].join('');
    try {
      const result = await runSpeechJob({
        jobId: 'held-source',
        jobType: 'speech.transcribe',
        payload: { schemaVersion: 1, language: 'en-US', modelId: 'faster-whisper-large-v3-turbo' },
        sourcePath: original,
        sourceFd: fd,
        sourceBytes: bytes.length,
        sourceSha256: createHash('sha256').update(bytes).digest('hex'),
        availability: { transcribe: modelRunner(fixtureRunner(script), root), synthesis: {} },
        derivativeDirectory: join(root, 'derivatives'),
        cancelled: noCancel,
        progress: noProgress,
      });
      expect(result.kind).toBe('speech.transcribe');
      expect(readFileSync(original, 'utf8')).toBe('foreign replacement');
      expect(readFileSync(join(root, 'moved-original'))).toEqual(bytes);
    } finally {
      closeSync(fd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects changed held source bytes before invoking the speech runner', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-held-tamper-'));
    const path = join(root, 'source.wav');
    const original = Buffer.from('verified source bytes');
    writeFileSync(path, original);
    const fd = openSync(path, 'r+');
    const changed = Buffer.from('modified source bytes');
    writeSync(fd, changed, 0, changed.length, 0);
    const marker = join(root, 'runner-started');
    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`;
    try {
      await expect(
        runSpeechJob({
          jobId: 'held-tamper',
          jobType: 'speech.transcribe',
          payload: {
            schemaVersion: 1,
            language: 'en-US',
            modelId: 'faster-whisper-large-v3-turbo',
          },
          sourceFd: fd,
          sourceBytes: original.length,
          sourceSha256: createHash('sha256').update(original).digest('hex'),
          availability: { transcribe: modelRunner(fixtureRunner(script), root), synthesis: {} },
          derivativeDirectory: join(root, 'derivatives'),
          cancelled: noCancel,
          progress: noProgress,
        }),
      ).rejects.toMatchObject({ code: 'SOURCE_UNAVAILABLE' });
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(path)).toEqual(changed);
    } finally {
      closeSync(fd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns checked speech bytes in memory without creating a derivative directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-memory-output-'));
    const expected = wavBytes();
    const runner = fixtureRunner(
      [
        "const fs=require('node:fs');const a=process.argv;const o=a[a.indexOf('--output-dir')+1];",
        `fs.writeFileSync(o+'/voice.wav',Buffer.from(${JSON.stringify(expected.toString('base64'))},'base64'));`,
        "fs.writeFileSync(o+'/timings.json',JSON.stringify({durationUs:100000,timingSource:'native',words:[]}));",
      ].join(''),
    );
    try {
      const result = await runSpeechJob({
        jobId: 'memory-output',
        jobType: 'speech.synthesize',
        payload: { schemaVersion: 1, language: 'en-US', modelId: 'kokoro-82m', text: 'Hello' },
        availability: { synthesis: { 'kokoro-82m': modelRunner(runner, root) } },
        derivativeDirectory: join(root, 'must-not-exist'),
        returnBytes: true,
        consent: { acknowledged: true, purpose: 'general' },
        cancelled: noCancel,
        progress: noProgress,
      });
      expect(result.data).toEqual(expected);
      expect(existsSync(join(root, 'must-not-exist'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes a staged transcription request, validates its JSON, and retains a checked derivative', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-stt-'));
    const derivatives = join(root, 'derivatives');
    const runner = fixtureRunner(
      [
        "const fs=require('node:fs');",
        "const a=process.argv;const r=JSON.parse(fs.readFileSync(a[a.indexOf('--request')+1],'utf8'));const o=a[a.indexOf('--output-dir')+1];",
        "if(r.protocol!=='joy.speech.v1'||!r.sourcePath||!o)process.exit(3);",
        "fs.writeFileSync(o+'/transcript.json',JSON.stringify({language:r.language,words:[{text:'Hello',startUs:0,endUs:50000}],speakers:[],provenance:{providerId:'local',modelId:r.modelId,createdAt:new Date().toISOString()}}));",
      ].join(''),
    );
    const staged = join(root, 'staged.wav');
    writeFileSync(staged, wavBytes());
    const config = availability({
      transcribe: modelRunner(runner, join(root, 'whisper')),
      synthesis: {},
    });
    try {
      const runtime = new WorkerRuntime(
        { workerId: 'stt-worker', createdAt: '2026-11-22T00:00:00.000Z' },
        {
          ffmpeg: false,
          ffprobe: false,
          comfy: false,
          mlDenoise: false,
          aiBroker: false,
          speech: config,
        },
        {
          derivativeDirectory: derivatives,
          downloadJobAsset: async (id, lease, path) => {
            expect(id).toBe('stt-job');
            expect(lease).toBe('test-lease');
            writeFileSync(path, readFileSync(staged));
          },
        },
      );
      const completed = await runtime.run(
        {
          id: 'stt-job',
          type: 'speech.transcribe',
          assetId: 'audio-1',
          leaseToken: 'test-lease',
          payload: {
            schemaVersion: 1,
            language: 'en-US',
            modelId: 'faster-whisper-large-v3-turbo',
          },
        },
        { cancelled: noCancel, progress: noProgress },
      );
      expect(completed.state).toBe('completed');
      if (completed.state !== 'completed' || completed.result.kind !== 'speech.transcribe')
        throw new Error('unexpected result');
      const result = completed.result;
      expect(result.descriptor).toEqual({ mimeType: 'application/json' });
      const published = runtime.readDerivative(result);
      expect(published.byteLength).toBe(result.bytes);
      expect(JSON.parse(Buffer.from(published).toString('utf8')).sourceInput).toEqual({
        version: 1,
        jobId: 'stt-job',
        assetId: 'audio-1',
        sha256: createHash('sha256').update(readFileSync(staged)).digest('hex'),
        bytes: readFileSync(staged).byteLength,
      });
      const inventory = readdirSync(derivatives);
      expect(inventory.filter((name) => name === `${result.localRef}.json`)).toHaveLength(1);
      expect(inventory.filter((name) => !name.startsWith('.joy-speech-stage-'))).toEqual([
        `${result.localRef}.json`,
      ]);
      expect(JSON.stringify(result)).not.toContain(staged);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not publish forged source metadata when a near-limit transcript cannot fit the receipt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-boundary-'));
    const runner = fixtureRunner(
      [
        "const fs=require('node:fs');const a=process.argv;",
        "const r=JSON.parse(fs.readFileSync(a[a.indexOf('--request')+1],'utf8'));const o=a[a.indexOf('--output-dir')+1];",
        "const obj={language:r.language,words:[],speakers:[],provenance:{providerId:'local',modelId:r.modelId,createdAt:'2026-01-01T00:00:00.000Z'}};",
        "for(let i=0;i<100000;i++) obj.words.push({text:'xxxxxxxxxx',startUs:i,endUs:i+1});",
        'let n=obj.words.length;let base=Buffer.byteLength(JSON.stringify(obj));',
        "while(base<8388500){const w={text:'x',startUs:n,endUs:n+1};const size=Buffer.byteLength(JSON.stringify(w))+1;if(base+size>8388500)break;obj.words.push(w);base+=size;n++;}",
        "obj.words[obj.words.length-1].text+='x'.repeat(8388500-base);",
        "obj.sourceInput={sha256:'forged',bytes:1};fs.writeFileSync(o+'/transcript.json',JSON.stringify(obj));",
      ].join(''),
    );
    const runtime = new WorkerRuntime(
      { workerId: 'stt-worker', createdAt: '2026-11-22T00:00:00.000Z' },
      {
        ffmpeg: false,
        ffprobe: false,
        comfy: false,
        mlDenoise: false,
        aiBroker: false,
        speech: availability({ transcribe: modelRunner(runner, root), synthesis: {} }),
      },
      {
        derivativeDirectory: join(root, 'derivatives'),
        downloadJobAsset: async (_id, _lease, path) => writeFileSync(path, wavBytes()),
      },
    );
    try {
      const completed = await runtime.run(
        {
          id: 'boundary-job',
          type: 'speech.transcribe',
          assetId: 'audio-1',
          leaseToken: 'lease',
          payload: {
            schemaVersion: 1,
            language: 'en-US',
            modelId: 'faster-whisper-large-v3-turbo',
          },
        },
        { cancelled: noCancel, progress: noProgress },
      );
      if (completed.state !== 'completed' || completed.result.kind !== 'speech.transcribe')
        throw new Error('unexpected result');
      const output = runtime.readDerivative(completed.result);
      expect(output.byteLength).toBeGreaterThan(8 * 1024 * 1024 - 200);
      expect(JSON.parse(Buffer.from(output).toString('utf8'))).not.toHaveProperty('sourceInput');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it.each(['change', 'delete'])(
    'refuses publication when the transcription runner does %s to its staged input',
    async (mode) => {
      const root = mkdtempSync(join(tmpdir(), 'joy-speech-input-change-'));
      const runner = fixtureRunner(
        [
          "const fs=require('node:fs');const a=process.argv;",
          "const r=JSON.parse(fs.readFileSync(a[a.indexOf('--request')+1],'utf8'));const o=a[a.indexOf('--output-dir')+1];",
          mode === 'change'
            ? "fs.writeFileSync(r.sourcePath,Buffer.from('changed'));"
            : 'fs.unlinkSync(r.sourcePath);',
          "fs.writeFileSync(o+'/transcript.json',JSON.stringify({language:r.language,words:[],speakers:[],provenance:{providerId:'local',modelId:r.modelId,createdAt:new Date().toISOString()}}));",
        ].join(''),
      );
      const runtime = new WorkerRuntime(
        { workerId: 'stt-worker', createdAt: '2026-11-22T00:00:00.000Z' },
        {
          ffmpeg: false,
          ffprobe: false,
          comfy: false,
          mlDenoise: false,
          aiBroker: false,
          speech: availability({ transcribe: modelRunner(runner, root), synthesis: {} }),
        },
        {
          derivativeDirectory: join(root, 'derivatives'),
          downloadJobAsset: async (_id, _lease, path) => writeFileSync(path, wavBytes()),
        },
      );
      try {
        await expect(
          runtime.run(
            {
              id: 'stt-change',
              type: 'speech.transcribe',
              assetId: 'audio-1',
              leaseToken: 'lease',
              payload: {
                schemaVersion: 1,
                language: 'en-US',
                modelId: 'faster-whisper-large-v3-turbo',
              },
            },
            { cancelled: noCancel, progress: noProgress },
          ),
        ).rejects.toMatchObject({
          code: 'SOURCE_UNAVAILABLE',
          message: expect.not.stringContaining(root),
        });
        expect(existsSync(join(root, 'derivatives'))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('synthesizes built-in voice without staging or reading a source', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-tts-'));
    const derivatives = join(root, 'derivatives');
    const runner = fixtureRunner(
      [
        "const fs=require('node:fs');const a=process.argv;const r=JSON.parse(fs.readFileSync(a[a.indexOf('--request')+1],'utf8'));const o=a[a.indexOf('--output-dir')+1];",
        "if(r.sourcePath||r.referencePath||r.type!=='speech.synthesize')process.exit(4);",
        "fs.writeFileSync(o+'/voice.wav',Buffer.from(process.env.FIXTURE_WAV,'base64'));",
        "fs.writeFileSync(o+'/timings.json',JSON.stringify({durationUs:100000,timingSource:'native',words:[{text:'Hello',startUs:0,endUs:50000}]}));",
      ].join(''),
    );
    const previous = process.env.FIXTURE_WAV;
    process.env.FIXTURE_WAV = wavBytes().toString('base64');
    const config = availability({
      synthesis: {
        'kokoro-82m': modelRunner(runner, join(root, 'kokoro')),
      },
    });
    try {
      const result = await runSpeechJob({
        jobId: 'tts-job',
        jobType: 'speech.synthesize',
        payload: {
          schemaVersion: 1,
          language: 'en-US',
          modelId: 'kokoro-82m',
          text: 'Hello',
        },
        availability: config,
        derivativeDirectory: derivatives,
        consent: { acknowledged: true, purpose: 'general' },
        cancelled: noCancel,
        progress: noProgress,
      });
      expect(result.kind).toBe('speech.synthesize');
      expect(result.speech).toEqual({
        durationUs: 100000,
        timingSource: 'native',
        words: [{ text: 'Hello', startUs: 0, endUs: 50000 }],
      });
      expect(readSpeechDerivative(derivatives, result).byteLength).toBe(result.bytes);
    } finally {
      if (previous === undefined) delete process.env.FIXTURE_WAV;
      else process.env.FIXTURE_WAV = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('stages a Chatterbox reference and sets nonCommercial only for validated personal purpose', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-reference-'));
    const derivatives = join(root, 'derivatives');
    const runner = fixtureRunner(
      [
        "const fs=require('node:fs');const a=process.argv;const r=JSON.parse(fs.readFileSync(a[a.indexOf('--request')+1],'utf8'));const o=a[a.indexOf('--output-dir')+1];",
        'if(!r.referencePath)process.exit(5);',
        "fs.writeFileSync(o+'/voice.wav',Buffer.from(process.env.FIXTURE_WAV,'base64'));",
        "fs.writeFileSync(o+'/timings.json',JSON.stringify({durationUs:100000,timingSource:'unavailable',words:[]}));",
      ].join(''),
    );
    const staged = join(root, 'reference.wav');
    writeFileSync(staged, wavBytes());
    const previous = process.env.FIXTURE_WAV;
    process.env.FIXTURE_WAV = wavBytes().toString('base64');
    const config = availability({
      synthesis: {
        'chatterbox-fa': modelRunner(runner, join(root, 'chatterbox'), 'synthesize_chatterbox.py'),
      },
    });
    try {
      const result = await runSpeechJob({
        jobId: 'tts-ref',
        jobType: 'speech.synthesize',
        assetId: 'voice-ref',
        payload: {
          schemaVersion: 1,
          language: 'fa-IR',
          modelId: 'chatterbox-fa',
          text: 'سلام',
          purpose: 'personal-noncommercial',
        },
        consent: { acknowledged: true, purpose: 'personal-noncommercial' },
        availability: config,
        derivativeDirectory: derivatives,
        downloadJobAsset: async (_id, _lease, path) => writeFileSync(path, readFileSync(staged)),
        cancelled: noCancel,
        progress: noProgress,
      });
      expect(result.kind).toBe('speech.synthesize');
      expect(result.speech?.timingSource).toBe('unavailable');
      expect(result.speech?.words).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.FIXTURE_WAV;
      else process.env.FIXTURE_WAV = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects malformed outputs and removes cold-failure files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-invalid-'));
    writeFileSync(join(root, 'source.wav'), wavBytes());
    const runner = fixtureRunner(
      "const fs=require('node:fs');const a=process.argv;const o=a[a.indexOf('--output-dir')+1];fs.writeFileSync(o+'/transcript.json','{}');",
    );
    const config = availability({ transcribe: modelRunner(runner, root), synthesis: {} });
    try {
      await expect(
        runSpeechJob({
          jobId: 'bad-json',
          jobType: 'speech.transcribe',
          payload: {
            schemaVersion: 1,
            language: 'en-US',
            modelId: 'faster-whisper-large-v3-turbo',
          },
          sourcePath: join(root, 'source.wav'),
          availability: config,
          derivativeDirectory: join(root, 'derivatives'),
          cancelled: noCancel,
          progress: noProgress,
        }),
      ).rejects.toThrow('speech runner returned an invalid transcript');
      expect(existsSync(join(root, 'derivatives'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!['win32', 'linux'].includes(process.platform) || !testPython)(
    'preserves private work when optional alignment cannot verify its process tree',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'joy-speech-align-unverified-'));
      const jobId = 'alignment-unverified-' + randomUUID();
      const existingScratch = new Set(
        readdirSync(tmpdir()).filter((entry) => entry.startsWith('.joy-speech-')),
      );
      const runner = fixtureRunner(
        [
          "const fs=require('node:fs');const a=process.argv;const o=a[a.indexOf('--output-dir')+1];",
          `fs.writeFileSync(o+'/voice.wav',Buffer.from(${JSON.stringify(wavBytes().toString('base64'))},'base64'));`,
          "fs.writeFileSync(o+'/timings.json',JSON.stringify({durationUs:100000,timingSource:'unavailable',words:[]}));",
        ].join(''),
      );
      const badAlignment = {
        command: process.execPath,
        prefixArgs: ['-e', 'process.exit(0)'],
        supervisorPython: join(root, 'missing-python.exe'),
      };
      try {
        await expect(
          runSpeechJob({
            jobId,
            jobType: 'speech.synthesize',
            payload: { schemaVersion: 1, language: 'en-US', modelId: 'kokoro-82m', text: 'Hello' },
            availability: {
              transcribe: modelRunner(badAlignment, root),
              synthesis: { 'kokoro-82m': modelRunner(runner, root) },
            },
            derivativeDirectory: join(root, 'derivatives'),
            consent: { acknowledged: true, purpose: 'general' },
            cancelled: noCancel,
            progress: noProgress,
          }),
        ).rejects.toMatchObject({ code: 'CLEANUP_UNVERIFIED' });
        expect(existsSync(join(root, 'derivatives'))).toBe(false);
        expect(
          readdirSync(tmpdir()).some(
            (entry) => entry.startsWith('.joy-speech-') && !existingScratch.has(entry),
          ),
        ).toBe(true);
      } finally {
        // Preserve the synthetic root when the failure outcome is unverified.
      }
    },
    10000,
  );

  it('returns unavailable alignment when no local STT model is ready', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-align-'));
    const runner = fixtureRunner(
      [
        "const fs=require('node:fs');const a=process.argv;const o=a[a.indexOf('--output-dir')+1];",
        "fs.writeFileSync(o+'/voice.wav',Buffer.from(process.env.FIXTURE_WAV,'base64'));",
        "fs.writeFileSync(o+'/timings.json',JSON.stringify({durationUs:100000,timingSource:'unavailable',words:[]}));",
      ].join(''),
    );
    const previous = process.env.FIXTURE_WAV;
    process.env.FIXTURE_WAV = wavBytes().toString('base64');
    try {
      const result = await runSpeechJob({
        jobId: 'unaligned',
        jobType: 'speech.synthesize',
        payload: {
          schemaVersion: 1,
          language: 'en-US',
          modelId: 'kokoro-82m',
          text: 'Hello',
        },
        availability: availability({
          synthesis: {
            'kokoro-82m': modelRunner(runner, root),
          },
        }),
        derivativeDirectory: join(root, 'derivatives'),
        consent: { acknowledged: true, purpose: 'general' },
        cancelled: noCancel,
        progress: noProgress,
      });
      expect(result.speech).toEqual({ durationUs: 100000, timingSource: 'unavailable', words: [] });
    } finally {
      if (previous === undefined) delete process.env.FIXTURE_WAV;
      else process.env.FIXTURE_WAV = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('cancels a runner process tree and removes job-private files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-cancel-'));
    const derivatives = join(root, 'derivatives');
    const pidFile = join(root, 'child.pid');
    const source = join(root, 'source.wav');
    writeFileSync(source, wavBytes());
    const script = [
      "const fs=require('node:fs');const {spawn}=require('node:child_process');",
      "const a=process.argv;const r=JSON.parse(fs.readFileSync(a[a.indexOf('--request')+1],'utf8'));",
      `const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));`,
      "c.on('exit',()=>process.exit(0));setInterval(()=>{},1000);",
    ].join('');
    const runner = fixtureRunner(script);
    const config = availability({ transcribe: modelRunner(runner, root), synthesis: {} });
    let childPid: number | undefined;
    try {
      await expect(
        runSpeechJob({
          jobId: 'cancel-tree',
          jobType: 'speech.transcribe',
          payload: {
            schemaVersion: 1,
            language: 'en-US',
            modelId: 'faster-whisper-large-v3-turbo',
          },
          sourcePath: source,
          availability: config,
          derivativeDirectory: derivatives,
          cancelled: () => {
            if (!existsSync(pidFile)) return false;
            childPid = Number(readFileSync(pidFile, 'utf8'));
            return Number.isInteger(childPid) && childPid > 0;
          },
          progress: noProgress,
        }),
      ).rejects.toMatchObject({ code: 'CANCELED' });
      expect(childPid).toBeGreaterThan(0);
      expect(existsSync(derivatives)).toBe(false);
      await new Promise((done) => setTimeout(done, 100));
      expect(() => process.kill(childPid ?? 0, 0)).toThrow();
    } finally {
      if (childPid !== undefined) {
        try {
          process.kill(childPid);
        } catch {
          /* already exited */
        }
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
  it('reports an externally terminated runner without waiting for cancellation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-signal-'));
    const source = join(root, 'source.wav');
    const derivatives = join(root, 'derivatives');
    writeFileSync(source, wavBytes());
    const actualSpawn = ChildProcess.spawn;
    let ownedChild: ChildProcess.ChildProcess | undefined;
    let observedClose: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let fallbackCancellation = false;
    const spawnSpy = vi.spyOn(ChildProcess, 'spawn').mockImplementation((...args) => {
      const child = actualSpawn(...args);
      if (
        Array.isArray(args[1]) &&
        args[1].some((arg) => String(arg).endsWith('owned_speech_scratch.py'))
      )
        return child;
      ownedChild = child;
      child.once('spawn', () => child.kill('SIGTERM'));
      child.once('close', (code, signal) => {
        observedClose = { code, signal };
      });
      return child;
    });
    const fallback = setTimeout(() => {
      fallbackCancellation = true;
    }, 1500);
    try {
      await expect(
        runSpeechJob({
          jobId: 'signal-termination',
          jobType: 'speech.transcribe',
          payload: {
            schemaVersion: 1,
            language: 'en-US',
            modelId: 'faster-whisper-large-v3-turbo',
          },
          sourcePath: source,
          availability: availability({
            transcribe: modelRunner(fixtureRunner('setInterval(() => {}, 1000)'), root),
            synthesis: {},
          }),
          derivativeDirectory: derivatives,
          cancelled: () => fallbackCancellation,
          progress: noProgress,
        }),
      ).rejects.toMatchObject(
        ['win32', 'linux'].includes(process.platform)
          ? { code: 'CLEANUP_UNVERIFIED' }
          : { message: expect.stringContaining('speech runner failed') },
      );
      expect(observedClose).toEqual({ code: null, signal: 'SIGTERM' });
      expect(fallbackCancellation).toBe(false);
      expect(existsSync(derivatives)).toBe(false);
    } finally {
      clearTimeout(fallback);
      ownedChild?.kill('SIGKILL');
      spawnSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  }, 5000);

  it('reports a missing runner executable without an unhandled rejection or cancellation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-spawn-error-'));
    const source = join(root, 'source.wav');
    const derivatives = join(root, 'derivatives');
    writeFileSync(source, wavBytes());
    let fallbackCancellation = false;
    const fallback = setTimeout(() => {
      fallbackCancellation = true;
    }, 1500);
    try {
      await expect(
        runSpeechJob({
          jobId: 'missing-runner',
          jobType: 'speech.transcribe',
          payload: {
            schemaVersion: 1,
            language: 'en-US',
            modelId: 'faster-whisper-large-v3-turbo',
          },
          sourcePath: source,
          availability: availability({
            transcribe: modelRunner(
              {
                command: join(root, 'missing-runner.exe'),
                prefixArgs: [],
                ...(testPython ? { supervisorPython: testPython } : {}),
              },
              root,
            ),
            synthesis: {},
          }),
          derivativeDirectory: derivatives,
          cancelled: () => fallbackCancellation,
          progress: noProgress,
        }),
      ).rejects.toMatchObject(
        ['win32', 'linux'].includes(process.platform)
          ? { message: expect.stringContaining('speech runner failed') }
          : { code: 'ENOENT' },
      );
      expect(fallbackCancellation).toBe(false);
      expect(existsSync(derivatives)).toBe(false);
    } finally {
      clearTimeout(fallback);
      rmSync(root, { recursive: true, force: true });
    }
  }, 5000);
});

function createInitialSpeechProject(databasePath: string, projectId: string) {
  const now = new Date('2026-12-09T10:00:00.000Z').toISOString();
  const frameRate = rational(30000, 1001);
  const store = new SqliteProjectHeadStore(databasePath);
  try {
    return store.commit({
      projectId,
      requestKey: `init-${projectId}`,
      expectedRevision: null,
      policyDigest: 'test-init-policy',
      operationDigest: `init-${projectId}`,
      bundle: {
        timeline: {
          schemaVersion: 0,
          id: projectId,
          rootCompositionId: 'comp-main',
          compositions: {
            'comp-main': {
              id: 'comp-main',
              name: 'Main',
              width: 1920,
              height: 1080,
              frameRate,
              durationUs: 20_000_000,
              tracks: [],
            },
          },
        },
        visual: {
          schemaVersion: 1,
          id: projectId,
          title: 'Speech Project',
          createdAt: now,
          updatedAt: now,
          rootCompositionId: 'comp-main',
          settings: { defaultLocale: 'en-US' },
          compositions: {
            'comp-main': {
              id: 'comp-main',
              name: 'Main',
              width: 1920,
              height: 1080,
              pixelAspectRatio: { num: 1, den: 1 },
              frameRate,
              durationUs: 20_000_000,
              background: '#000000',
              tracks: [],
            },
          },
          assets: {},
          variables: {},
          markers: [],
          visualObjects: {},
          captionDocuments: {},
          pluginData: {},
        },
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    });
  } finally {
    store.close();
  }
}

describe('SOUND-02-T2 configured API TTS, WAV validation, cloning consent & rational placement', () => {
  it('preserves Persian ZWNJ and enforces voice-cloning reference binding and mid-flight revocation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-zwnj-clone-'));
    const derivatives = join(root, 'derivatives');
    const refAudio = join(root, 'ref-fa.wav');
    const refBytes = wavBytes(100);
    const refSha256 = createHash('sha256').update(refBytes).digest('hex');
    writeFileSync(refAudio, refBytes);
    const persianText = 'سلام، من امروز می‌روم و نرم‌افزار می‌سازم.';

    const runner = fixtureRunner(
      [
        "const fs=require('node:fs');const a=process.argv;const r=JSON.parse(fs.readFileSync(a[a.indexOf('--request')+1],'utf8'));const o=a[a.indexOf('--output-dir')+1];",
        "fs.writeFileSync(o+'/received-request.json',JSON.stringify(r));",
        "fs.writeFileSync(o+'/voice.wav',Buffer.from(process.env.FIXTURE_WAV,'base64'));",
        "fs.writeFileSync(o+'/timings.json',JSON.stringify({durationUs:100000,timingSource:'native',words:[{text:'می‌روم',startUs:0,endUs:50000}]}));",
      ].join(''),
    );
    const kokoroNoRun = fixtureRunner('process.exit(99);');
    const previous = process.env.FIXTURE_WAV;
    process.env.FIXTURE_WAV = wavBytes(100).toString('base64');
    const config = availability({
      synthesis: {
        'kokoro-82m': modelRunner(kokoroNoRun, join(root, 'kokoro'), 'synthesize_kokoro.py'),
        'chatterbox-fa': modelRunner(
          runner,
          join(root, 'chatterbox-fa'),
          'synthesize_chatterbox.py',
        ),
      },
    });
    try {
      // Reject Kokoro + reference audio before spawning runner (OF-076)
      await expect(
        runSpeechJob({
          jobId: 'kokoro-ref-reject',
          jobType: 'speech.synthesize',
          sourcePath: refAudio,
          payload: {
            schemaVersion: 1,
            language: 'en-US',
            modelId: 'kokoro-82m',
            text: 'Should reject cloning reference.',
            purpose: 'general',
          },
          consent: { acknowledged: true, purpose: 'general' },
          availability: config,
          derivativeDirectory: derivatives,
          cancelled: noCancel,
          progress: noProgress,
        }),
      ).rejects.toMatchObject({ code: 'INCOMPATIBLE_REQUEST' });

      // Reject mismatched reference SHA-256 cloning consent binding
      await expect(
        runSpeechJob({
          jobId: 'clone-bad-digest',
          jobType: 'speech.synthesize',
          sourcePath: refAudio,
          payload: {
            schemaVersion: 1,
            language: 'fa-IR',
            modelId: 'chatterbox-fa',
            text: persianText,
            purpose: 'personal-noncommercial',
            voiceId: 'speaker-hana',
          },
          consent: { acknowledged: true, purpose: 'personal-noncommercial' },
          cloningConsent: {
            acknowledged: true,
            speakerId: 'speaker-hana',
            referenceSha256: '0'.repeat(64),
            scope: 'single-synthesis',
          },
          availability: config,
          derivativeDirectory: derivatives,
          cancelled: noCancel,
          progress: noProgress,
        }),
      ).rejects.toMatchObject({ code: 'CONSENT_DENIED' });

      // Revoke consent mid-flight (pre-runner allowed, post-runner revoked at synthesis time)
      let probeCount = 0;
      await expect(
        runSpeechJob({
          jobId: 'clone-midflight-revoke',
          jobType: 'speech.synthesize',
          sourcePath: refAudio,
          payload: {
            schemaVersion: 1,
            language: 'fa-IR',
            modelId: 'chatterbox-fa',
            text: persianText,
            purpose: 'personal-noncommercial',
            voiceId: 'speaker-hana',
          },
          consent: { acknowledged: true, purpose: 'personal-noncommercial' },
          cloningConsent: {
            acknowledged: true,
            speakerId: 'speaker-hana',
            referenceSha256: refSha256,
            scope: 'single-synthesis',
          },
          isConsentRevoked: () => {
            probeCount += 1;
            return probeCount >= 4;
          },
          availability: config,
          derivativeDirectory: derivatives,
          cancelled: noCancel,
          progress: noProgress,
        }),
      ).rejects.toMatchObject({ code: 'CONSENT_DENIED' });
      expect(existsSync(derivatives)).toBe(false);

      // Succeed with valid bound reference consent + verify ZWNJ preservation
      const okResult = await runSpeechJob({
        jobId: 'fa-zwnj-ok',
        jobType: 'speech.synthesize',
        sourcePath: refAudio,
        payload: {
          schemaVersion: 1,
          language: 'fa-IR',
          modelId: 'chatterbox-fa',
          text: persianText,
          purpose: 'personal-noncommercial',
          voiceId: 'speaker-hana',
        },
        consent: { acknowledged: true, purpose: 'personal-noncommercial' },
        cloningConsent: {
          acknowledged: true,
          speakerId: 'speaker-hana',
          referenceSha256: refSha256,
          scope: 'single-synthesis',
        },
        availability: config,
        derivativeDirectory: derivatives,
        returnBytes: true,
        cancelled: noCancel,
        progress: noProgress,
      });
      expect(okResult.speech?.words[0]?.text).toBe('می‌روم');
      expect(okResult.speech?.words[0]?.text.includes('\u200C')).toBe(true);
      expect(okResult.data).toBeDefined();
      expect(inspectWavPcmFraming(Buffer.from(okResult.data!)).durationUs).toBe(100000);
    } finally {
      if (previous === undefined) delete process.env.FIXTURE_WAV;
      else process.env.FIXTURE_WAV = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs OpenAI-compatible EN + FA (ZWNJ) loopback TTS, rejects bad WAV framing/mismatches, with zero silent fallback', async () => {
    const requests: Array<{
      url: string | undefined;
      auth: string | undefined;
      body: Record<string, unknown>;
    }> = [];
    let responseMode: 'valid-wav' | 'trailing-garbage' | 'bad-fmt' | 'http-503' = 'valid-wav';
    const validAudio = wavBytes(200);
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        requests.push({
          url: req.url,
          auth: req.headers.authorization,
          body,
        });
        if (responseMode === 'http-503') {
          res.statusCode = 503;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ error: { message: 'upstream unavailable' } }));
          return;
        }
        if (responseMode === 'trailing-garbage') {
          res.statusCode = 200;
          res.setHeader('content-type', 'audio/wav');
          res.end(Buffer.concat([validAudio, Buffer.from('EXTRA_GARBAGE')]));
          return;
        }
        if (responseMode === 'bad-fmt') {
          const broken = Buffer.from(validAudio);
          broken.writeUInt16LE(3, 20); // IEEE float instead of PCM16
          res.statusCode = 200;
          res.setHeader('content-type', 'audio/wav');
          res.end(broken);
          return;
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'audio/wav');
        res.end(validAudio);
      });
    });

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP port');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const endpointOrigin = `http://127.0.0.1:${address.port}`;

    try {
      // EN TTS success
      const enText = 'Hello from JOY Studio English TTS.';
      const enNorm = normalizeSpeechInputText(enText);
      const enResult = await runConfiguredSpeechTts({
        text: enText,
        language: 'en-US',
        endpointUrl: baseUrl,
        apiKey: 'secret-loopback-key',
        modelId: 'tts-1',
        voiceId: 'alloy',
        transferConsent: {
          acknowledged: true,
          endpointOrigin,
          textSha256: enNorm.sha256,
        },
      });
      expect(enResult.executionMode).toBe('configured-api');
      expect(enResult.durationUs).toBe(200000);
      expect(enResult.wavFormat.sampleRate).toBe(24000);
      expect(enResult.zwnjCount).toBe(0);
      expect(requests[0]?.url).toBe('/v1/audio/speech');
      expect(requests[0]?.auth).toBe('Bearer secret-loopback-key');

      // FA ZWNJ TTS success
      const faText = 'من امروز می‌روم و نرم‌افزار می‌نویسم.';
      const faNorm = normalizeSpeechInputText(faText);
      const faResult = await runConfiguredSpeechTts({
        text: faText,
        language: 'fa-IR',
        endpointUrl: baseUrl,
        modelId: 'custom-persian-tts',
        voiceId: 'fa_expressive',
        transferConsent: {
          acknowledged: true,
          endpointOrigin,
          textSha256: faNorm.sha256,
        },
      });
      expect(faResult.zwnjCount).toBe(3);
      expect(requests[1]?.body['input']).toBe(faText);
      expect((requests[1]?.body['input'] as string).includes('\u200C')).toBe(true);

      // Incompatible combinations (OF-076)
      await expect(
        runConfiguredSpeechTts({
          text: 'Mismatch test',
          language: 'fa-IR',
          endpointUrl: baseUrl,
          modelId: 'tts-1',
          voiceId: 'af_heart',
          transferConsent: { acknowledged: true, endpointOrigin },
        }),
      ).rejects.toMatchObject({ code: 'INCOMPATIBLE_REQUEST' });
      await expect(
        runConfiguredSpeechTts({
          text: 'Mismatch voice lang',
          language: 'en-US',
          endpointUrl: baseUrl,
          modelId: 'custom-model',
          voiceId: 'fa_expressive',
          transferConsent: { acknowledged: true, endpointOrigin },
        }),
      ).rejects.toMatchObject({ code: 'INCOMPATIBLE_REQUEST' });
      await expect(
        runConfiguredSpeechTts({
          text: 'Cloning unsupported on standard tts-1',
          language: 'en-US',
          endpointUrl: baseUrl,
          modelId: 'tts-1',
          voiceId: 'alloy',
          referenceAudioSha256: 'a'.repeat(64),
          transferConsent: { acknowledged: true, endpointOrigin },
          cloningConsent: { acknowledged: true, referenceSha256: 'a'.repeat(64) },
        }),
      ).rejects.toMatchObject({ code: 'INCOMPATIBLE_REQUEST' });

      // Consent / security rejections
      await expect(
        runConfiguredSpeechTts({
          text: enText,
          language: 'en-US',
          endpointUrl: baseUrl,
          modelId: 'tts-1',
          voiceId: 'alloy',
          transferConsent: {
            acknowledged: true,
            endpointOrigin: 'https://different-provider.example',
          },
        }),
      ).rejects.toMatchObject({ code: 'CONSENT_DENIED' });
      await expect(
        runConfiguredSpeechTts({
          text: enText,
          language: 'en-US',
          endpointUrl: 'http://remote.example.com/v1',
          modelId: 'tts-1',
          voiceId: 'alloy',
          transferConsent: { acknowledged: true, endpointOrigin: 'http://remote.example.com' },
        }),
      ).rejects.toMatchObject({ code: 'INCOMPATIBLE_REQUEST' });

      // Bad WAV framing rejections
      responseMode = 'trailing-garbage';
      await expect(
        runConfiguredSpeechTts({
          text: enText,
          language: 'en-US',
          endpointUrl: baseUrl,
          modelId: 'tts-1',
          voiceId: 'alloy',
          transferConsent: { acknowledged: true, endpointOrigin },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_OUTPUT' });

      responseMode = 'bad-fmt';
      await expect(
        runConfiguredSpeechTts({
          text: enText,
          language: 'en-US',
          endpointUrl: baseUrl,
          modelId: 'tts-1',
          voiceId: 'alloy',
          transferConsent: { acknowledged: true, endpointOrigin },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_OUTPUT' });

      // Zero silent fallback: single attempt fails with NETWORK_ERROR and never falls back
      const beforeFailRequests = requests.length;
      responseMode = 'http-503';
      await expect(
        runConfiguredSpeechTts({
          text: enText,
          language: 'en-US',
          endpointUrl: baseUrl,
          apiKey: 'sk-do-not-leak-me-123456',
          modelId: 'tts-1',
          voiceId: 'alloy',
          transferConsent: { acknowledged: true, endpointOrigin },
        }),
      ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
      expect(requests.length).toBe(beforeFailRequests + 1);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('commits project-owned WAV and rational timeline audio clip surviving save/reopen', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-placement-'));
    const databasePath = join(root, 'projects.sqlite3');
    const projectId = 'proj-speech-placement';
    try {
      const initialReceipt = createInitialSpeechProject(databasePath, projectId);
      const wavEn = wavBytes(100); // 100ms = 100_000us
      const wavFa = wavBytes(200); // 200ms = 200_000us

      // Commit EN clip at exact frame 30 under 30000/1001
      const commit1 = commitSynthesizedSpeechToProject({
        databasePath,
        projectId,
        wavBytes: wavEn,
        language: 'en-US',
        modelId: 'kokoro-82m',
        voiceId: 'af_heart',
        executionMode: 'local',
        text: 'Frame exact speech take.',
        expectedRevision: initialReceipt.resultingRevision,
        startFrameIndex: 30,
        requestKey: 'place-en-1',
      });
      const expectedStart30 = frameStartUs(30, rational(30000, 1001));
      expect(commit1.startUs).toBe(expectedStart30);
      expect(commit1.frameIndex).toBe(30);
      expect(commit1.trackId).toBe('Audio-1');
      expect(existsSync(commit1.originalPath)).toBe(true);

      // Overlapping Persian ZWNJ take at frame 30 allocates a second free audio track Audio-2
      const commit2 = commitSynthesizedSpeechToProject({
        databasePath,
        projectId,
        wavBytes: wavFa,
        language: 'fa-IR',
        modelId: 'chatterbox-fa',
        voiceId: 'fa_expressive',
        executionMode: 'configured-api',
        endpointOrigin: 'http://127.0.0.1:8080',
        text: 'من می‌روم',
        expectedRevision: commit1.resultingRevision,
        startFrameIndex: 30,
        requestKey: 'place-fa-2',
      });
      expect(commit2.trackId).toBe('Audio-2');
      expect(commit2.startUs).toBe(expectedStart30);

      // Reopen fresh project head & verify project-owned original + local_assets + takes provenance
      const reopened = readSavedProjectHead(databasePath, projectId);
      expect(reopened).toBeDefined();
      expect(reopened!.revision).toBe(commit2.resultingRevision);
      const asset1 = reopened!.bundle.visual.assets[commit1.assetId];
      const asset2 = reopened!.bundle.visual.assets[commit2.assetId];
      expect(asset1?.sha256).toBe(commit1.sha256);
      expect(asset2?.generationProvenance?.prompt).toBe('من می‌روم');
      expect(resolveNativeProjectOriginal(databasePath, asset1!)).toMatchObject({
        status: 'ready',
        path: commit1.originalPath,
      });
      expect(resolveNativeProjectOriginal(databasePath, asset2!)).toMatchObject({
        status: 'ready',
        path: commit2.originalPath,
      });
      const takes = reopened!.bundle.visual.pluginData['joy.speech.takes'] as Record<
        string,
        Record<string, unknown>
      >;
      expect(takes[commit1.takeId]).toMatchObject({
        sha256: commit1.sha256,
        clipId: commit1.clipId,
        trackId: 'Audio-1',
        rationalStart: { frameIndex: 30, startUs: expectedStart30 },
      });
      expect(takes[commit2.takeId]).toMatchObject({
        sha256: commit2.sha256,
        clipId: commit2.clipId,
        trackId: 'Audio-2',
      });

      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        const rows = db
          .prepare('SELECT asset_id, sha256, internal FROM local_assets')
          .all() as Array<{
          asset_id: string;
          sha256: string;
          internal: number;
        }>;
        expect(rows).toEqual(
          expect.arrayContaining([
            { asset_id: commit1.assetId, sha256: commit1.sha256, internal: 0 },
            { asset_id: commit2.assetId, sha256: commit2.sha256, internal: 0 },
          ]),
        );
      } finally {
        db.close();
      }

      // Stale revision fails cleanly
      expect(() =>
        commitSynthesizedSpeechToProject({
          databasePath,
          projectId,
          wavBytes: wavEn,
          language: 'en-US',
          modelId: 'kokoro-82m',
          voiceId: 'af_heart',
          executionMode: 'local',
          text: 'Stale revision check',
          expectedRevision: initialReceipt.resultingRevision,
          startFrameIndex: 90,
        }),
      ).toThrow(StaleProjectHeadError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('prevents orphan files/rows on stale/missing/trashed commits, replays idempotent keys, handles gapped withinTrackOrder, and seeds undefined timelineTrackDeck', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-cas-hardening-'));
    const databasePath = join(root, 'projects.sqlite3');
    const projectId = 'proj-speech-cas-hardening';
    try {
      // Seed project with existing Visual track + Audio track with gapped universalTimeline order (3),
      // while leaving visual.timelineTrackDeck initially undefined.
      const now = new Date('2026-12-09T12:00:00.000Z').toISOString();
      const frameRate = rational(30000, 1001);
      const store = new SqliteProjectHeadStore(databasePath);
      let baseRev = '';
      try {
        const init = store.commit({
          projectId,
          requestKey: `init-${projectId}`,
          expectedRevision: null,
          policyDigest: 'test-init-policy',
          operationDigest: `init-${projectId}`,
          bundle: {
            timeline: {
              schemaVersion: 0,
              id: projectId,
              rootCompositionId: 'comp-main',
              compositions: {
                'comp-main': {
                  id: 'comp-main',
                  name: 'Main',
                  width: 1920,
                  height: 1080,
                  frameRate,
                  durationUs: 20_000_000,
                  tracks: [
                    {
                      id: 'Visual-1',
                      kind: 'video',
                      family: 'visual',
                      name: 'Visual 1',
                      order: 0,
                      enabled: true,
                      clips: [],
                    },
                    {
                      id: 'Audio-1',
                      kind: 'video',
                      family: 'audio',
                      name: 'Audio 1',
                      order: 1,
                      enabled: true,
                      clips: [
                        {
                          id: 'existing-audio-clip',
                          kind: 'video',
                          assetId: 'existing-audio-asset',
                          startUs: 0,
                          durationUs: 50_000,
                          sourceInUs: 0,
                        },
                      ],
                    },
                  ],
                },
              },
            },
            visual: {
              schemaVersion: 1,
              id: projectId,
              title: 'CAS Hardening Project',
              createdAt: now,
              updatedAt: now,
              rootCompositionId: 'comp-main',
              settings: { defaultLocale: 'en-US' },
              compositions: {
                'comp-main': {
                  id: 'comp-main',
                  name: 'Main',
                  width: 1920,
                  height: 1080,
                  pixelAspectRatio: { num: 1, den: 1 },
                  frameRate,
                  durationUs: 20_000_000,
                  background: '#000000',
                  tracks: [
                    {
                      id: 'Visual-1',
                      kind: 'video',
                      family: 'visual',
                      name: 'Visual 1',
                      order: 0,
                      enabled: true,
                      locked: false,
                      clips: [],
                    },
                    {
                      id: 'Audio-1',
                      kind: 'audio',
                      family: 'audio',
                      name: 'Audio 1',
                      order: 1,
                      enabled: true,
                      locked: false,
                      clips: [
                        {
                          id: 'existing-audio-clip',
                          kind: 'video',
                          assetId: 'existing-audio-asset',
                          startUs: 0,
                          durationUs: 50_000,
                          sourceInUs: 0,
                        },
                      ],
                    },
                  ],
                },
              },
              assets: {
                'existing-audio-asset': {
                  id: 'existing-audio-asset',
                  kind: 'audio',
                  displayName: 'existing.wav',
                },
              },
              variables: {},
              markers: [],
              visualObjects: {},
              captionDocuments: {},
              universalTimeline: {
                schemaVersion: 2,
                items: [
                  {
                    id: 'existing-audio-clip',
                    compositionId: 'comp-main',
                    trackId: 'Audio-1',
                    elementKind: 'audio',
                    startUs: 0,
                    durationUs: 50_000,
                    source: { kind: 'asset', id: 'existing-audio-asset' },
                    sourceInUs: 0,
                    withinTrackOrder: 3, // Gapped order (> clips.length === 1)
                  },
                ],
              },
              pluginData: {},
            },
            lookInstances: emptyLookInstancesDocument(projectId),
          },
        });
        baseRev = init.resultingRevision;
      } finally {
        store.close();
      }

      // 1. Stale non-replay attempt must reject BEFORE staging any .bin or local_assets row
      const staleWav = wavBytes(100);
      const staleSha = createHash('sha256').update(staleWav).digest('hex');
      expect(() =>
        commitSynthesizedSpeechToProject({
          databasePath,
          projectId,
          wavBytes: staleWav,
          language: 'en-US',
          modelId: 'kokoro-82m',
          voiceId: 'af_heart',
          executionMode: 'local',
          text: 'Should not leak on stale revision',
          expectedRevision: 'revision-does-not-match',
          startFrameIndex: 30,
          requestKey: 'stale-attempt-1',
        }),
      ).toThrow(StaleProjectHeadError);
      expect(existsSync(join(root, 'media', 'originals', `${staleSha}.bin`))).toBe(false);

      // 2. Non-existent project must not create database or write any .bin
      const ghostDb = join(root, 'ghost-dir', 'missing.sqlite3');
      mkdirSync(join(root, 'ghost-dir'), { recursive: true });
      expect(() =>
        commitSynthesizedSpeechToProject({
          databasePath: ghostDb,
          projectId: 'missing-proj',
          wavBytes: staleWav,
          language: 'en-US',
          modelId: 'kokoro-82m',
          voiceId: 'af_heart',
          executionMode: 'local',
          text: 'Missing project',
        }),
      ).toThrow();
      expect(existsSync(ghostDb)).toBe(false);
      expect(existsSync(join(root, 'ghost-dir', 'media'))).toBe(false);

      // 3. Disjoint placement on Audio-1 respects gapped withinTrackOrder (max 3 -> 4) + idempotent replay
      const commitDisjoint = commitSynthesizedSpeechToProject({
        databasePath,
        projectId,
        wavBytes: wavBytes(100),
        language: 'en-US',
        modelId: 'kokoro-82m',
        voiceId: 'af_heart',
        executionMode: 'local',
        text: 'Gapped order clip',
        expectedRevision: baseRev,
        startFrameIndex: 30,
        requestKey: 'idempotent-speech-key-1',
      });
      expect(commitDisjoint.replayed).toBe(false);
      expect(commitDisjoint.trackId).toBe('Audio-1');

      const afterDisjoint = readSavedProjectHead(databasePath, projectId);
      const placedItem = afterDisjoint?.bundle.visual.universalTimeline?.items.find(
        (item) => item.id === commitDisjoint.clipId,
      );
      expect(placedItem?.withinTrackOrder).toBe(4);

      // Same-key replay WITH original expectedRevision returns replayed receipt without StaleProjectHeadError
      const replayWithOldRev = commitSynthesizedSpeechToProject({
        databasePath,
        projectId,
        wavBytes: wavBytes(100),
        language: 'en-US',
        modelId: 'kokoro-82m',
        voiceId: 'af_heart',
        executionMode: 'local',
        text: 'Gapped order clip',
        expectedRevision: baseRev,
        startFrameIndex: 30,
        requestKey: 'idempotent-speech-key-1',
      });
      expect(replayWithOldRev).toMatchObject({
        replayed: true,
        resultingRevision: commitDisjoint.resultingRevision,
        trackId: 'Audio-1',
        clipId: commitDisjoint.clipId,
        takeId: commitDisjoint.takeId,
      });

      // Same-key replay WITHOUT expectedRevision also replays cleanly
      const replayWithoutRev = commitSynthesizedSpeechToProject({
        databasePath,
        projectId,
        wavBytes: wavBytes(100),
        language: 'en-US',
        modelId: 'kokoro-82m',
        voiceId: 'af_heart',
        executionMode: 'local',
        text: 'Gapped order clip',
        startFrameIndex: 30,
        requestKey: 'idempotent-speech-key-1',
      });
      expect(replayWithoutRev.replayed).toBe(true);
      expect(replayWithoutRev.resultingRevision).toBe(commitDisjoint.resultingRevision);

      // Reusing same requestKey with different text/audio fails with ProjectHeadRequestConflictError
      expect(() =>
        commitSynthesizedSpeechToProject({
          databasePath,
          projectId,
          wavBytes: wavBytes(100),
          language: 'en-US',
          modelId: 'kokoro-82m',
          voiceId: 'af_heart',
          executionMode: 'local',
          text: 'CONFLICTING PAYLOAD',
          expectedRevision: baseRev,
          startFrameIndex: 30,
          requestKey: 'idempotent-speech-key-1',
        }),
      ).toThrow(ProjectHeadRequestConflictError);

      // 4. Overlapping clip forces Audio-2 track creation when timelineTrackDeck started undefined -> seeds ALL tracks
      const commitOverlap = commitSynthesizedSpeechToProject({
        databasePath,
        projectId,
        wavBytes: wavBytes(150),
        language: 'fa-IR',
        modelId: 'chatterbox-fa',
        voiceId: 'fa_expressive',
        executionMode: 'configured-api',
        text: 'تست ترک جدید',
        expectedRevision: commitDisjoint.resultingRevision,
        startFrameIndex: 0,
        requestKey: 'create-audio-2-deck',
      });
      expect(commitOverlap.trackId).toBe('Audio-2');
      const afterOverlap = readSavedProjectHead(databasePath, projectId);
      const deckTrackIds = afterOverlap?.bundle.visual.timelineTrackDeck?.rows.map(
        (r) => r.trackId,
      );
      expect(deckTrackIds).toEqual(expect.arrayContaining(['Visual-1', 'Audio-1', 'Audio-2']));

      // 5. Trashed project trigger rejects commitWithUndo -> compensating cleanup leaves zero orphan .bin / local_assets
      const trashedWav = wavBytes(120);
      const trashedSha = createHash('sha256').update(trashedWav).digest('hex');
      const trashStore = new SqliteProjectHeadStore(databasePath);
      try {
        trashStore.transitionProjectLifecycle({
          projectId,
          action: 'trash',
          expectedRevision: commitOverlap.resultingRevision,
          expectedGeneration: 0,
          requestKey: 'trash-proj-for-cleanup-test',
          policyDigest: 'test-trash-policy',
          operationDigest: 'test-trash-op',
        });
      } finally {
        trashStore.close();
      }
      expect(() =>
        commitSynthesizedSpeechToProject({
          databasePath,
          projectId,
          wavBytes: trashedWav,
          language: 'en-US',
          modelId: 'kokoro-82m',
          voiceId: 'af_heart',
          executionMode: 'local',
          text: 'Should compensate on trashed commit',
          startFrameIndex: 90,
          requestKey: 'trashed-commit-attempt',
        }),
      ).toThrow();
      expect(existsSync(join(root, 'media', 'originals', `${trashedSha}.bin`))).toBe(false);
      const roDb = new DatabaseSync(databasePath, { readOnly: true });
      try {
        const orphanRow = roDb
          .prepare('SELECT 1 FROM local_assets WHERE sha256 = ?')
          .get(trashedSha);
        expect(orphanRow).toBeUndefined();
      } finally {
        roDb.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('scrubs secrets from fetch exceptions and enforces mandatory cloning consent tuple in configured TTS', async () => {
    const secret = 'custom-secret-token-xyz123';
    const refSha = 'a'.repeat(64);
    await expect(
      runConfiguredSpeechTts({
        text: 'Network exception redaction test',
        language: 'en-US',
        endpointUrl: 'https://api.example.com/v1',
        apiKey: secret,
        modelId: 'tts-1',
        voiceId: 'alloy',
        transferConsent: { acknowledged: true, endpointOrigin: 'https://api.example.com' },
        fetchImpl: async () => {
          throw new Error(`connect failed using Bearer ${secret} and sk-abcdefghijklmnop`);
        },
      }),
    ).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      message: expect.not.stringContaining(secret),
    });

    // Missing speakerId, referenceSha256, or scope in cloningConsent must fail with CONSENT_DENIED
    await expect(
      runConfiguredSpeechTts({
        text: 'Missing cloning fields',
        language: 'fa-IR',
        endpointUrl: 'http://127.0.0.1:8080/v1',
        modelId: 'custom-clone-tts',
        voiceId: 'speaker-hana',
        referenceAudioSha256: refSha,
        transferConsent: { acknowledged: true, endpointOrigin: 'http://127.0.0.1:8080' },
        cloningConsent: { acknowledged: true, speakerId: 'speaker-hana', referenceSha256: refSha },
      }),
    ).rejects.toMatchObject({ code: 'CONSENT_DENIED' });

    await expect(
      runConfiguredSpeechTts({
        text: 'Missing cloning speakerId',
        language: 'fa-IR',
        endpointUrl: 'http://127.0.0.1:8080/v1',
        modelId: 'custom-clone-tts',
        voiceId: 'speaker-hana',
        referenceAudioSha256: refSha,
        transferConsent: { acknowledged: true, endpointOrigin: 'http://127.0.0.1:8080' },
        cloningConsent: { acknowledged: true, referenceSha256: refSha, scope: 'single-synthesis' },
      }),
    ).rejects.toMatchObject({ code: 'CONSENT_DENIED' });
  });

  it('selects Persian fine-tuned Whisper via JOY_MEDIA_SPEECH_STT_FA_MODEL_PATH or sibling and falls back cleanly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-stt-fa-'));
    const runnerDir = join(root, 'runners');
    const modelsDir = join(root, 'models');
    const baseModel = join(modelsDir, 'faster-whisper-large-v3-turbo');
    const siblingFaModel = join(modelsDir, 'faster-whisper-large-v3-turbo-fa-joy');
    const explicitFaModel = join(root, 'custom-fa-whisper');
    const sttPython = join(root, 'stt-python.exe');
    mkdirSync(runnerDir, { recursive: true });
    mkdirSync(baseModel, { recursive: true });
    mkdirSync(explicitFaModel, { recursive: true });
    writeFileSync(join(runnerDir, 'transcribe.py'), 'fixture');
    writeFileSync(sttPython, 'fixture');

    try {
      expect(isPersianSpeechLanguage('fa')).toBe(true);
      expect(isPersianSpeechLanguage('fa-IR')).toBe(true);
      expect(isPersianSpeechLanguage('persian')).toBe(true);
      expect(isPersianSpeechLanguage('en-US')).toBe(false);
      expect(isPersianSpeechLanguage('auto')).toBe(false);

      // 1. Neither explicit env nor sibling exists -> falls back cleanly to base model
      const baseOnly = speechAvailabilityFromEnvironment({
        JOY_MEDIA_SPEECH_STT_PYTHON: sttPython,
        JOY_MEDIA_SPEECH_RUNNER_DIR: runnerDir,
        JOY_MEDIA_SPEECH_STT_MODEL_PATH: baseModel,
      });
      expect(baseOnly.transcribe?.modelPath).toBe(baseModel);
      expect(baseOnly.transcribeFa).toBeUndefined();
      expect(selectTranscribeRunner(baseOnly, 'fa-IR')?.modelPath).toBe(baseModel);
      expect(selectTranscribeRunner(baseOnly, 'en-US')?.modelPath).toBe(baseModel);

      // 2. Explicit JOY_MEDIA_SPEECH_STT_FA_MODEL_PATH configured -> Persian uses explicit FA, English stays base
      const withExplicit = speechAvailabilityFromEnvironment({
        JOY_MEDIA_SPEECH_STT_PYTHON: sttPython,
        JOY_MEDIA_SPEECH_RUNNER_DIR: runnerDir,
        JOY_MEDIA_SPEECH_STT_MODEL_PATH: baseModel,
        JOY_MEDIA_SPEECH_STT_FA_MODEL_PATH: explicitFaModel,
      });
      expect(withExplicit.transcribe?.modelPath).toBe(baseModel);
      expect(withExplicit.transcribeFa?.modelPath).toBe(explicitFaModel);
      expect(selectTranscribeRunner(withExplicit, 'fa-IR')?.modelPath).toBe(explicitFaModel);
      expect(selectTranscribeRunner(withExplicit, 'fa')?.modelPath).toBe(explicitFaModel);
      expect(selectTranscribeRunner(withExplicit, 'persian')?.modelPath).toBe(explicitFaModel);
      expect(selectTranscribeRunner(withExplicit, 'en-US')?.modelPath).toBe(baseModel);

      // 3. Invalid explicit JOY_MEDIA_SPEECH_STT_FA_MODEL_PATH -> falls back cleanly to base model
      const withMissingExplicit = speechAvailabilityFromEnvironment({
        JOY_MEDIA_SPEECH_STT_PYTHON: sttPython,
        JOY_MEDIA_SPEECH_RUNNER_DIR: runnerDir,
        JOY_MEDIA_SPEECH_STT_MODEL_PATH: baseModel,
        JOY_MEDIA_SPEECH_STT_FA_MODEL_PATH: join(root, 'does-not-exist'),
      });
      expect(withMissingExplicit.transcribeFa).toBeUndefined();
      expect(selectTranscribeRunner(withMissingExplicit, 'fa-IR')?.modelPath).toBe(baseModel);

      // 4. Automatic sibling fallback faster-whisper-large-v3-turbo-fa-joy when env var unset
      mkdirSync(siblingFaModel, { recursive: true });
      const withSibling = speechAvailabilityFromEnvironment({
        JOY_MEDIA_SPEECH_STT_PYTHON: sttPython,
        JOY_MEDIA_SPEECH_RUNNER_DIR: runnerDir,
        JOY_MEDIA_SPEECH_STT_MODEL_PATH: baseModel,
      });
      expect(withSibling.transcribe?.modelPath).toBe(baseModel);
      expect(withSibling.transcribeFa?.modelPath).toBe(siblingFaModel);
      expect(selectTranscribeRunner(withSibling, 'fa-IR')?.modelPath).toBe(siblingFaModel);
      expect(selectTranscribeRunner(withSibling, 'en-US')?.modelPath).toBe(baseModel);

      // 5. End-to-end runSpeechJob routes fa-IR to transcribeFa and en-US to default transcribe
      const capturedModels: string[] = [];
      const capturePath = join(root, 'captured-models.jsonl');
      const runner = fixtureRunner(
        [
          "const fs=require('node:fs');const a=process.argv;",
          "const r=JSON.parse(fs.readFileSync(a[a.indexOf('--request')+1],'utf8'));const o=a[a.indexOf('--output-dir')+1];",
          `fs.appendFileSync(${JSON.stringify(capturePath)},JSON.stringify({language:r.language,modelPath:r.modelPath})+'\\n');`,
          "fs.writeFileSync(o+'/transcript.json',JSON.stringify({language:r.language,words:[{text:'ok',startUs:0,endUs:50000}],speakers:[],provenance:{providerId:'local',modelId:r.modelId,createdAt:new Date().toISOString()}}));",
        ].join(''),
      );
      const source = join(root, 'source.wav');
      writeFileSync(source, wavBytes());
      const routedAvailability = availability({
        transcribe: modelRunner(runner, baseModel),
        transcribeFa: modelRunner(runner, explicitFaModel),
        synthesis: {},
      });
      await runSpeechJob({
        jobId: 'stt-fa-route',
        jobType: 'speech.transcribe',
        payload: { schemaVersion: 1, language: 'fa-IR', modelId: 'faster-whisper-large-v3-turbo' },
        sourcePath: source,
        availability: routedAvailability,
        derivativeDirectory: join(root, 'derivatives'),
        cancelled: noCancel,
        progress: noProgress,
      });
      await runSpeechJob({
        jobId: 'stt-en-route',
        jobType: 'speech.transcribe',
        payload: { schemaVersion: 1, language: 'en-US', modelId: 'faster-whisper-large-v3-turbo' },
        sourcePath: source,
        availability: routedAvailability,
        derivativeDirectory: join(root, 'derivatives'),
        cancelled: noCancel,
        progress: noProgress,
      });
      for (const line of readFileSync(capturePath, 'utf8').trim().split('\n')) {
        capturedModels.push(line);
      }
      expect(capturedModels.map((line) => JSON.parse(line))).toEqual([
        { language: 'fa-IR', modelPath: explicitFaModel },
        { language: 'en-US', modelPath: baseModel },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
