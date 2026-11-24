import { PassThrough, Writable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SqliteProjectHeadStore,
  readSavedProjectHead,
} from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliFlags } from '../cli.js';
import { createDefaultProject } from '../utils/project-loader.js';
import { handleStudioCommand } from './studio.js';
import * as render from './render-encode.js';

const projectId = 'tty-studio-fixture';
let profile = '';
afterEach(() => {
  if (profile) rmSync(profile, { recursive: true, force: true });
  profile = '';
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
          tracks: [],
        },
      },
    },
    lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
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

describe('joy-media studio', () => {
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
      const borderLines = io
        .text()
        .split(/\r?\n/u)
        .filter((line) => line.includes('│'));
      expect(borderLines.length).toBeGreaterThan(2);
      for (const line of borderLines) expect(Array.from(line).length, line).toBe(columns);
      expect(io.text()).not.toContain(String.fromCharCode(27));
    },
  );
});
