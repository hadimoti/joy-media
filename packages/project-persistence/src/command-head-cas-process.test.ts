import { qualifiedTestRoot } from '../../../tooling/qa/qualified-test-root.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { CommandEnvelope } from '@joy-media/commands';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import { SqliteProjectHeadStore } from './project-head-store.js';
import type { ProjectHeadReceipt } from './project-head-store.js';

const PROJECT_ID = 'synthetic-ops01-cas';

type Observation = {
  pid: number;
  requestId: string;
  revision: string | null;
  expectedRevision: string | null;
  journalMode: string;
};

type Outcome =
  | { kind: 'committed'; pid: number; requestId: string; receipt: ProjectHeadReceipt }
  | { kind: 'stale'; pid: number; requestId: string; currentRevision: string | null };

async function buildFixture(runnerPath: string): Promise<void> {
  const require = createRequire(import.meta.url);
  const esbuildPath = require.resolve('esbuild', {
    paths: [dirname(require.resolve('vitest/node'))],
  });
  const esbuild = require(esbuildPath) as { build(options: object): Promise<unknown> };
  const sourceDirectory = dirname(fileURLToPath(import.meta.url));
  const root = resolve(sourceDirectory, '../../..');
  await esbuild.build({
    entryPoints: [join(sourceDirectory, 'command-head-cas-process.fixture.ts')],
    outfile: runnerPath,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    logLevel: 'silent',
    alias: {
      '@joy-media/commands': join(root, 'packages/commands/src/index.ts'),
      '@joy-media/project-schema': join(root, 'packages/project-schema/src/index.ts'),
      '@joy-media/audio-core': join(root, 'packages/audio-core/src/index.ts'),
    },
  });
}

function startFixture(
  runnerPath: string,
  filePath: string,
  command: CommandEnvelope,
  readyPath: string,
  releasePath: string,
) {
  const child = spawn(
    process.execPath,
    [runnerPath, filePath, JSON.stringify(command), readyPath, releasePath],
    { windowsHide: true },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const finished = new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve) => {
      child.once('error', (error) =>
        resolve({ code: null, stdout, stderr: `${stderr}\n${error.message}` }),
      );
      child.once('close', (code) => resolve({ code, stdout, stderr }));
    },
  );
  return { child, finished };
}

async function waitForReads(paths: readonly string[]): Promise<Observation[]> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const observations = paths.map((path) => {
      try {
        return JSON.parse(readFileSync(path, 'utf8')) as Observation;
      } catch (error) {
        if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') {
          return undefined;
        }
        throw error;
      }
    });
    if (observations.every((value): value is Observation => value !== undefined)) {
      return observations;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for both CAS fixture reads');
}

it.skipIf(process.platform !== 'win32')(
  'accepts one of two distinct process commands that read the same SQLite revision',
  async () => {
    const directory = mkdtempSync(join(qualifiedTestRoot(), 'joy-ops01-cas-'));
    const filePath = join(directory, 'head.sqlite3');
    const runnerPath = join(directory, 'runner.mjs');
    const releasePath = join(directory, 'release');
    const readyPaths = [join(directory, 'ready-a.json'), join(directory, 'ready-b.json')];
    console.info(`Retaining synthetic CAS fixture: ${directory}`);
    await buildFixture(runnerPath);

    // MEMORY avoids SQLite deleting rollback-journal files; this does not exercise WAL.
    const database = new DatabaseSync(filePath);
    const children: ReturnType<typeof startFixture>[] = [];
    try {
      database.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = MEMORY');
      const store = new SqliteProjectHeadStore({ database });
      expect(database.prepare('PRAGMA journal_mode').get()).toMatchObject({
        journal_mode: 'memory',
      });
      const seed = store.commit({
        projectId: PROJECT_ID,
        expectedRevision: null,
        requestKey: 'seed',
        policyDigest: 'synthetic',
        operationDigest: 'synthetic',
        bundle: {
          timeline: emptySpikeProject(),
          visual: createLegacyAnimationFixture(),
          lookInstances: { id: 'looks', schemaVersion: 1, instances: {} },
          graph: { schemaVersion: 1, nodes: [], edges: [] },
          artifacts: { artifacts: {}, versions: {} },
        },
      });
      const initial = store.readHead(PROJECT_ID)!;
      expect(initial.revision).toBe(seed.resultingRevision);
      const commands: CommandEnvelope[] = ['alpha', 'bravo'].map((name) => ({
        projectId: PROJECT_ID,
        expectedRevision: seed.resultingRevision,
        requestId: `request-${name}`,
        actor: { type: 'human', id: name },
        command: {
          type: 'timeline.renameTrack',
          payload: { compositionId: 'root', trackId: 'track-0', newName: name },
        },
      }));
      commands.forEach((command, index) => {
        children.push(startFixture(runnerPath, filePath, command, readyPaths[index]!, releasePath));
      });

      const observations = await waitForReads(readyPaths);
      expect(children[0]!.child.pid).toBeTypeOf('number');
      expect(children[1]!.child.pid).toBeTypeOf('number');
      expect(children[0]!.child.pid).not.toBe(children[1]!.child.pid);
      expect(children.map(({ child }) => child.pid)).not.toContain(process.pid);
      observations.forEach((observation, index) => {
        expect(observation).toEqual({
          pid: children[index]!.child.pid,
          requestId: commands[index]!.requestId,
          revision: seed.resultingRevision,
          expectedRevision: seed.resultingRevision,
          journalMode: 'memory',
        });
      });
      writeFileSync(releasePath, 'go', { flag: 'wx' });

      let timer: ReturnType<typeof setTimeout> | undefined;
      const results = await Promise.race([
        Promise.all(children.map(({ finished }) => finished)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('CAS fixture processes timed out')), 20_000);
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      for (const result of results) expect(result.code, result.stderr).toBe(0);
      const outcomes = results.map(({ stdout }) => JSON.parse(stdout) as Outcome);
      outcomes.forEach((outcome, index) => {
        expect({ pid: outcome.pid, requestId: outcome.requestId }).toEqual({
          pid: children[index]!.child.pid,
          requestId: commands[index]!.requestId,
        });
      });
      expect(outcomes.filter(({ kind }) => kind === 'committed')).toHaveLength(1);
      expect(outcomes.filter(({ kind }) => kind === 'stale')).toHaveLength(1);
      const winner = outcomes.find((outcome) => outcome.kind === 'committed');
      const loser = outcomes.find((outcome) => outcome.kind === 'stale');
      if (winner?.kind !== 'committed' || loser?.kind !== 'stale')
        throw new Error('Missing outcome');
      expect(winner.receipt).toMatchObject({
        projectId: PROJECT_ID,
        baseRevision: seed.resultingRevision,
      });
      expect(winner.receipt.resultingRevision).not.toBe(seed.resultingRevision);
      expect(loser.currentRevision).toBe(winner.receipt.resultingRevision);
      expect(store.readReceipt(PROJECT_ID, winner.requestId)).toEqual(winner.receipt);
      expect(store.readReceipt(PROJECT_ID, loser.requestId)).toBeUndefined();
      expect(
        database
          .prepare('SELECT COUNT(*) AS count FROM project_head_receipts WHERE project_id = ?')
          .get(PROJECT_ID),
      ).toEqual({ count: 2 });
      expect(
        database
          .prepare(
            'SELECT COUNT(*) AS count FROM project_head_command_history WHERE project_id = ?',
          )
          .get(PROJECT_ID),
      ).toEqual({ count: 1 });
      const head = store.readHead(PROJECT_ID)!;
      expect(head.revision).toBe(winner.receipt.resultingRevision);
      expect(head.bundle.timeline.compositions.root!.tracks[0]!.name).toBe(
        commands.find((command) => command.requestId === winner.requestId)!.actor.id,
      );
      expect(store.readUndoHead(PROJECT_ID, head.revision)?.bundle).toEqual(initial.bundle);
    } finally {
      for (const { child } of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }
      await Promise.all(children.map(({ finished }) => finished));
      database.close();
    }
  },
  60_000,
);
