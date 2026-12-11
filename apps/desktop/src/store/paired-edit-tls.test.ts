import { spawn } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { connect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import type { Worker } from 'node:worker_threads';
import {
  runPairedTitleAction,
  type PairedTitleActionRequest,
} from '../main/paired-title-action.js';
import {
  openProjectFolder,
  connectPairedEdit,
  createPreparedEditPlan,
  PREPARED_EDIT_POLICY,
  readPairedEditHandoff,
  SqliteProjectFolderCatalog,
  type ProjectHeadCommitRequest,
  type PairedEditHandoff,
} from '@joy-media/project-persistence/desktop';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { describe, expect, it, vi } from 'vitest';
import { createPairedEditCertificate as certificate } from './paired-edit-certificate.js';
import { ProjectFolderWorkerClient } from './project-folder-service.js';
import { PairedEditGrantStore } from './paired-edit-guard.js';
import { listenPairedEdit } from './paired-edit-tls.js';
import { createProjectFolderWorkerRuntime } from './project-folder-worker.js';
import type { ProjectFolderWorkerResponse } from './project-folder-worker-protocol.js';

const scope = { projectId: 'project-1', bindingId: 'binding-1', sessionId: 'session-1' };
const request = JSON.stringify({
  version: 1,
  projectId: scope.projectId,
  verb: 'prepare',
  operation: { kind: 'text.setContent', objectId: 'text-1', content: 'synthetic' },
});

const titleRequest = {
  verb: 'prepare',
  operation: {
    kind: 'text.insertTemplate',
    templateId: 'clean-title',
    content: 'Synthetic opening title',
    startUs: 0,
    durationUs: 1_000_000,
    placementPreset: 'center',
  },
} as const satisfies PairedTitleActionRequest;

async function withCli<T>(
  run: (cli: { command: string; entry: string }) => Promise<T>,
): Promise<T> {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'joy-paired-cli-'));
  try {
    const require = createRequire(import.meta.url);
    const esbuild = require(
      require.resolve('esbuild', { paths: [dirname(require.resolve('vitest/node'))] }),
    ) as {
      build(options: object): Promise<unknown>;
    };
    await esbuild.build({
      entryPoints: [fileURLToPath(new URL('../../../cli/src/bin.ts', import.meta.url))],
      alias: {
        '@joy-media/export-core': fileURLToPath(
          new URL('../../../../packages/export-core/src/index.ts', import.meta.url),
        ),
        '@joy-media/project-persistence/desktop': fileURLToPath(
          new URL('../../../../packages/project-persistence/src/desktop.ts', import.meta.url),
        ),
      },
      outfile: join(root, 'cli.mjs'),
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
      banner: {
        js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
      },
    });
    const entry = join(root, 'launch.mjs');
    await writeFile(
      entry,
      `
      if (process.argv.length !== 4 || process.argv[2] !== 'paired-title' ||
          process.argv[3] !== ${JSON.stringify(scope.projectId)} ||
          Object.keys(process.env).some(key => !${JSON.stringify(
            process.platform === 'win32'
              ? [
                  'homedrive',
                  'homepath',
                  'logonserver',
                  'path',
                  'systemdrive',
                  'systemroot',
                  'temp',
                  'userdomain',
                  'username',
                  'userprofile',
                  'windir',
                ]
              : [],
          )}.includes(key.toLowerCase()))) process.exit(87);
      await import('./cli.mjs');
    `,
    );
    return await run({ command: process.execPath, entry });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function connectFromChild(
  pairing: PairedEditHandoff & { request: string },
  line?: string,
): Promise<string> {
  const { request, ...handoff } = pairing;
  const require = createRequire(import.meta.url);
  const esbuildPath = require.resolve('esbuild', {
    paths: [dirname(require.resolve('vitest/node'))],
  });
  const esbuild = require(esbuildPath) as {
    build(options: object): Promise<{ outputFiles: Array<{ text: string }> }>;
  };
  const entry = fileURLToPath(
    new URL('../../../cli/src/utils/paired-title-stdin.ts', import.meta.url),
  );
  const { outputFiles } = await esbuild.build({
    alias: {
      '@joy-media/project-persistence/desktop': fileURLToPath(
        new URL(
          '../../../../packages/project-persistence/src/paired-edit-wire.ts',
          import.meta.url,
        ),
      ),
    },
    stdin: {
      contents: `import { requestPairedTitleFromStdin } from './paired-title-stdin.ts';
        try {
          process.stdout.write(await requestPairedTitleFromStdin(${JSON.stringify(handoff.projectId)}, ${JSON.stringify(request)}));
        } catch { process.exitCode = 1; }`,
      resolveDir: dirname(entry),
    },
    platform: 'node',
    format: 'esm',
    bundle: true,
    write: false,
    logLevel: 'silent',
  });
  const script = outputFiles[0]?.text;
  if (!script) throw new Error('Synthetic TLS peer build failed');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      env: { SystemRoot: process.env['SystemRoot'] },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const refuse = () => reject(new Error('Synthetic TLS peer refused'));
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
    });
    child.stdin.once('error', refuse);
    child.once('error', refuse);
    child.once('close', (code) => {
      if (code === 0) resolve(output);
      else refuse();
    });
    child.stdin.end(line ?? JSON.stringify(handoff) + '\n');
  });
}

describe('paired TLS transport', () => {
  it('keeps a wrong pin and foreign handoff off the wire in the actual CLI subprocess', async () => {
    await withCli(async (cli) => {
      const grants = new PairedEditGrantStore();
      const dispatch = vi.fn(async () => '{"kind":"synthetic-reply"}');
      const server = await listenPairedEdit({ ...certificate(), scope, grants, dispatch });
      const grant = grants.issue(scope);
      const handoff: PairedEditHandoff = {
        version: 1,
        port: server.port,
        fingerprint: server.fingerprint,
        sessionId: randomUUID(),
        projectId: scope.projectId,
        grant,
      };
      const send = async (pairing: PairedEditHandoff) => {
        const child = spawn(cli.command, [cli.entry, 'paired-title', scope.projectId], {
          env: process.platform === 'win32' ? { SystemRoot: process.env['SystemRoot'] } : {},
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let output = '';
        let error = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => {
          output += chunk;
        });
        child.stderr.setEncoding('utf8').on('data', (chunk) => {
          error += chunk;
        });
        const exited = new Promise<number | null>((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
          child.stdin.on('error', reject);
        });
        child.stdin.end(
          JSON.stringify(pairing) +
            '\n' +
            JSON.stringify({ version: 1, projectId: scope.projectId, ...titleRequest }),
        );
        const code = await exited;
        expect(
          [output, error].every(
            (value) => !value.includes(grant) && !value.includes(server.fingerprint),
          ),
        ).toBe(true);
        return { code, output, error };
      };
      try {
        for (const invalid of [{ projectId: 'foreign' }, { fingerprint: '0'.repeat(64) }]) {
          await expect(send({ ...handoff, ...invalid })).resolves.toEqual({
            code: 1,
            output: '',
            error: 'Paired transport refused\n',
          });
        }
        expect(dispatch).not.toHaveBeenCalled();
        await expect(send(handoff)).resolves.toEqual({
          code: 0,
          output: '{"kind":"synthetic-reply"}\n',
          error: '',
        });
        expect(dispatch).toHaveBeenCalledOnce();
      } finally {
        await server.close();
      }
    });
  });

  it.each(['prepare', 'apply'] as const)(
    'cancels and drains a launched CLI %s without retrying',
    async (verb) => {
      await withCli(async (cli) => {
        const grants = new PairedEditGrantStore();
        const controller = new AbortController();
        let disconnected = false;
        const dispatch = vi.fn(async (_request: string, signal: AbortSignal) => {
          controller.abort();
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          );
          disconnected = true;
          return '{}';
        });
        const server = await listenPairedEdit({ ...certificate(), scope, grants, dispatch });
        const grant = grants.issue(scope);
        const revoke = vi.fn(server.close);
        const takeStdinLine = vi.fn(
          () =>
            JSON.stringify({
              version: 1,
              projectId: scope.projectId,
              sessionId: randomUUID(),
              port: server.port,
              fingerprint: server.fingerprint,
              grant,
            }) + '\n',
        );
        const offerPairedTitle = vi.fn(async () => ({ revoke, takeStdinLine }));
        const revision = 'revision-1';
        const action =
          verb === 'prepare'
            ? titleRequest
            : {
                verb,
                plan: createPreparedEditPlan(
                  scope.projectId,
                  revision,
                  randomUUID(),
                  titleRequest.operation,
                  PREPARED_EDIT_POLICY,
                ),
              };
        try {
          await expect(
            runPairedTitleAction(
              { offerPairedTitle },
              cli,
              scope.projectId,
              revision,
              action,
              controller.signal,
            ),
          ).rejects.toMatchObject({
            code: verb === 'prepare' ? 'PAIRED_EDIT_UNAVAILABLE' : 'PAIRED_TITLE_OUTCOME_UNKNOWN',
          });
          expect(offerPairedTitle).toHaveBeenCalledOnce();
          expect(takeStdinLine).toHaveBeenCalledOnce();
          expect(dispatch).toHaveBeenCalledOnce();
          expect(revoke).toHaveBeenCalledOnce();
          expect(disconnected).toBe(true);
          await expect(connectPairedEdit({ ...server, grant, request })).rejects.toThrow(
            'Paired transport refused',
          );
        } finally {
          await server.close();
        }
      });
    },
  );

  it('issues a fresh, short-lived loopback leaf and key in memory', () => {
    const first = certificate();
    const second = certificate();
    try {
      const leaf = new X509Certificate(first.cert);
      const other = new X509Certificate(second.cert);
      expect(leaf.checkIP('127.0.0.1')).toBe('127.0.0.1');
      expect(leaf.checkIP('192.0.2.1')).toBeUndefined();
      expect(leaf.ca).toBe(false);
      expect(leaf.verify(leaf.publicKey)).toBe(true);
      expect(leaf.verify(other.publicKey)).toBe(false);
      expect(leaf.fingerprint256).not.toBe(other.fingerprint256);
      expect(leaf.serialNumber).not.toBe(other.serialNumber);
      expect(Date.parse(leaf.validFrom)).toBeLessThanOrEqual(Date.now());
      expect(Date.parse(leaf.validTo) - Date.now()).toBeLessThanOrEqual(120_000);
    } finally {
      first.key.fill(0);
      second.key.fill(0);
    }
  });

  it('rejects unsafe stdin and aborts a partial handoff without keeping its listeners', async () => {
    const projectId = scope.projectId;
    const controller = new AbortController();
    const input = new PassThrough();
    const pending = readPairedEditHandoff(input, projectId, controller.signal);
    input.write('{"version":1,');
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'PAIRED_EDIT_UNAVAILABLE' });
    for (const event of ['data', 'end', 'close', 'error'])
      expect(input.listenerCount(event)).toBe(0);
    await expect(
      readPairedEditHandoff(Readable.from([Buffer.alloc(513)]), projectId),
    ).rejects.toThrow('Paired transport refused');
    await expect(
      readPairedEditHandoff(Readable.from([Buffer.from('{}')]), projectId),
    ).rejects.toThrow('Paired transport refused');
    const tty = Object.assign(new PassThrough(), { isTTY: true });
    await expect(readPairedEditHandoff(tty, projectId)).rejects.toThrow('Paired transport refused');
    expect(tty.listenerCount('data')).toBe(0);
  });

  it('pins before sending, consumes a scoped grant once and validates before dispatch', async () => {
    const grants = new PairedEditGrantStore();
    const dispatch = vi.fn(async () => 'synthetic response');
    const server = await listenPairedEdit({ ...certificate(), scope, grants, dispatch });
    try {
      const grant = grants.issue(scope);
      await expect(
        connectPairedEdit({ port: server.port, fingerprint: '0'.repeat(64), grant, request }),
      ).rejects.toThrow('Paired transport refused');
      expect(dispatch).not.toHaveBeenCalled();
      await expect(
        connectPairedEdit({ port: server.port, fingerprint: server.fingerprint, grant, request }),
      ).resolves.toBe('synthetic response');
      await expect(
        connectPairedEdit({ port: server.port, fingerprint: server.fingerprint, grant, request }),
      ).rejects.toThrow('Paired transport refused');
      const foreign = grants.issue({ ...scope, bindingId: 'foreign' });
      await expect(
        connectPairedEdit({
          port: server.port,
          fingerprint: server.fingerprint,
          grant: foreign,
          request,
        }),
      ).rejects.toThrow('Paired transport refused');
      const bad = grants.issue(scope);
      await expect(
        connectPairedEdit({
          port: server.port,
          fingerprint: server.fingerprint,
          grant: bad,
          request: '{}',
        }),
      ).rejects.toThrow('Paired transport refused');
      const oversized = grants.issue(scope);
      await expect(
        connectPairedEdit({
          port: server.port,
          fingerprint: server.fingerprint,
          grant: oversized,
          request: 'x'.repeat(70_000),
        }),
      ).rejects.toThrow('Paired transport refused');
      await expect(
        connectPairedEdit({
          port: server.port,
          fingerprint: server.fingerprint,
          grant: oversized,
          request,
        }),
      ).resolves.toBe('synthetic response');
      expect(dispatch).toHaveBeenCalledTimes(2);
    } finally {
      await server.close();
    }
  }, 20000);

  it('refuses mismatched key material before opening a listener', async () => {
    const first = certificate();
    const second = certificate();
    const grants = new PairedEditGrantStore();
    await expect(
      listenPairedEdit({
        cert: first.cert,
        key: second.key,
        scope,
        grants,
        dispatch: async () => '',
      }),
    ).rejects.toThrow('Paired transport refused');
  }, 20000);

  it('refuses an oversized raw frame without dispatching it', async () => {
    const grants = new PairedEditGrantStore();
    const dispatch = vi.fn(async () => 'unexpected');
    const server = await listenPairedEdit({ ...certificate(), scope, grants, dispatch });
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = connect({ host: '127.0.0.1', port: server.port, rejectUnauthorized: false });
        socket.on('error', reject);
        socket.on('secureConnect', () => {
          const header = Buffer.alloc(4);
          header.writeUInt32BE(65537);
          socket.write(header);
        });
        socket.on('data', () => socket.destroy());
        socket.on('close', () => resolve());
      });
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  }, 20000);

  it('revokes grants and signals admitted work before close drains it', async () => {
    const grants = new PairedEditGrantStore();
    let started!: () => void;
    let finish!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const finishedPromise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let signal: AbortSignal | undefined;
    const server = await listenPairedEdit({
      ...certificate(),
      scope,
      grants,
      dispatch: async (_request, receivedSignal) => {
        signal = receivedSignal;
        started();
        await finishedPromise;
        return 'done';
      },
    });
    const unused = grants.issue(scope);
    const pending = connectPairedEdit({
      port: server.port,
      fingerprint: server.fingerprint,
      grant: grants.issue(scope),
      request,
    }).catch(() => 'refused');
    await startedPromise;
    let drained = false;
    const closing = server.close().then(() => {
      drained = true;
    });
    expect(signal?.aborted).toBe(true);
    expect(grants.consume(unused, scope)).toBe(false);
    await Promise.resolve();
    expect(drained).toBe(false);
    finish();
    await closing;
    expect(await pending).toBe('refused');
    await server.close();
  }, 20000);

  it('signals dispatched work when the peer cancels its connection', async () => {
    const grants = new PairedEditGrantStore();
    const controller = new AbortController();
    let onStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      onStarted = resolve;
    });
    let onDisconnected!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      onDisconnected = resolve;
    });
    const server = await listenPairedEdit({
      ...certificate(),
      scope,
      grants,
      dispatch: async (_request, signal) => {
        signal.addEventListener('abort', onDisconnected, { once: true });
        onStarted();
        await disconnected;
        return 'cancelled';
      },
    });
    try {
      const peer = connectPairedEdit({
        port: server.port,
        fingerprint: server.fingerprint,
        request,
        grant: grants.issue(scope),
        signal: controller.signal,
      }).catch(() => 'refused');
      await started;
      controller.abort();
      expect(await peer).toBe('refused');
      await disconnected;
    } finally {
      await server.close();
    }
  }, 10_000);
});

async function pairedFolderFixture(
  run: (fixture: {
    dispatch: (
      operation: string,
      payload?: unknown,
      id?: string,
    ) => Promise<ProjectFolderWorkerResponse | undefined>;
    root: string;
    catalogPath: string;
    commit: ProjectHeadCommitRequest;
    client: ProjectFolderWorkerClient;
    offer: (expectedRevision: string, mode?: 'prepared-title') => Promise<PairedEditHandoff>;
    currentRevision: () => Promise<string>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'joy-paired-worker-'));
  const catalogPath = join(root, 'catalog.sqlite');
  const runtime = createProjectFolderWorkerRuntime({
    catalogPath,
    projectsRoot: join(root, 'projects'),
  });
  const projectId = scope.projectId;
  const parentChannel = Object.assign(new EventEmitter(), {
    postMessage(message: unknown) {
      void runtime.dispatch(message).then((reply) => parentChannel.emit('message', reply));
    },
  });
  const client = new ProjectFolderWorkerClient(parentChannel as unknown as Worker);
  let requestNumber = 0;
  let shutDown = false;
  const dispatch = async (operation: string, payload: unknown = {}, id = projectId) => {
    const reply = await runtime.dispatch({
      version: 1,
      requestId: `test-${++requestNumber}`,
      projectId: id,
      operation,
      payload,
    });
    if (operation === 'shutdown') shutDown = true;
    return reply;
  };
  const title = 'Synthetic title';
  const { timeline, visual } = createEmptyEditorProject({
    projectId,
    title,
    now: '2026-01-01T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
    exportPreset: 'custom',
  });
  const bundle = { timeline, visual, lookInstances: emptyLookInstancesDocument(projectId) };
  const commit = {
    projectId,
    expectedRevision: null,
    requestKey: 'seed',
    policyDigest: 'fixture',
    operationDigest: 'fixture',
    bundle,
  };
  const currentRevision = async () => {
    const result = await dispatch('head.inspect');
    expect(result).toMatchObject({ ok: true, value: { kind: 'bound', value: { kind: 'found' } } });
    if (!result?.ok) throw new Error('Synthetic head unavailable');
    return (result.value as { value: { revision: string } }).value.revision;
  };
  try {
    const offer = async (expectedRevision: string, mode?: 'prepared-title') => {
      if (mode === 'prepared-title') {
        const delivery = await client.offerPairedTitle(projectId, expectedRevision);
        return JSON.parse(delivery.takeStdinLine()) as PairedEditHandoff;
      }
      const sessionId = randomUUID();
      const result = await dispatch('paired-edit.offer', { offerId: sessionId, expectedRevision });
      if (!result?.ok) throw new Error('Synthetic offer unavailable');
      const value = result.value as { kind: 'offer'; handoff: PairedEditHandoff };
      expect(value).toMatchObject({ kind: 'offer', handoff: { version: 1, projectId, sessionId } });
      expect(Object.keys(value.handoff).sort()).toEqual([
        'fingerprint',
        'grant',
        'port',
        'projectId',
        'sessionId',
        'version',
      ]);
      return value.handoff;
    };
    await expect(dispatch('create', { title, commit })).resolves.toMatchObject({
      ok: true,
      value: { kind: 'created' },
    });
    await run({ dispatch, root, catalogPath, commit, client, offer, currentRevision });
  } finally {
    if (!shutDown) await dispatch('shutdown', {}, 'worker-control');
    await rm(root, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform !== 'win32')('paired TLS folder worker admission', () => {
  it('binds each one-use color grant to the complete approved frame and session', async () => {
    await pairedFolderFixture(async ({ client, currentRevision, dispatch }) => {
      const revision = await currentRevision();
      const approved = {
        version: 1,
        projectId: scope.projectId,
        verb: 'track-color',
        expectedRevision: revision,
        requestId: randomUUID(),
        compositionId: 'root',
        trackId: 'track-0',
        color: 'forest',
      };
      const frame = JSON.stringify(approved);
      for (const change of [
        { requestId: randomUUID() },
        { trackId: 'track-1' },
        { color: 'rose' },
      ]) {
        const offer = await client.offerPairedTitle(
          scope.projectId,
          revision,
          undefined,
          { retainPlans: true },
          'human-color',
          frame,
        );
        const handoff = JSON.parse(offer.takeStdinLine()) as PairedEditHandoff;
        await expect(
          connectFromChild({ ...handoff, request: JSON.stringify({ ...approved, ...change }) }),
        ).rejects.toThrow('Synthetic TLS peer refused');
        await offer.revoke();
        expect(await currentRevision()).toBe(revision);
      }
      const old = await client.offerPairedTitle(
        scope.projectId,
        revision,
        undefined,
        { retainPlans: true },
        'human-color',
        frame,
      );
      const oldHandoff = JSON.parse(old.takeStdinLine()) as PairedEditHandoff;
      const nextFrame = JSON.stringify({ ...approved, requestId: randomUUID() });
      const next = await client.offerPairedTitle(
        scope.projectId,
        revision,
        undefined,
        { retainPlans: true },
        'human-color',
        nextFrame,
      );
      const nextHandoff = JSON.parse(next.takeStdinLine()) as PairedEditHandoff;
      await expect(connectFromChild({ ...oldHandoff, request: frame })).rejects.toThrow(
        'Synthetic TLS peer refused',
      );
      await expect(connectFromChild({ ...nextHandoff, request: frame })).rejects.toThrow(
        'Synthetic TLS peer refused',
      );
      await old.revoke();
      await next.revoke();
      expect(await currentRevision()).toBe(revision);
      expect(await dispatch('head.read')).toMatchObject({ ok: true, value: { kind: 'bound' } });
    });
  });

  it('runs an approved track color through a real CLI child and the held worker lease', async () => {
    await pairedFolderFixture(async ({ dispatch, client, currentRevision }) => {
      // Read-only open matches a clean project reopened in Desktop.
      const revision = await currentRevision();
      await withCli(async (cli) => {
        const input = {
          verb: 'track-color' as const,
          expectedRevision: revision,
          requestId: randomUUID(),
          compositionId: 'root',
          trackId: 'track-0',
          color: 'forest',
        };
        const result = await runPairedTitleAction(client, cli, scope.projectId, revision, input);
        expect(result).toMatchObject({
          ok: true,
          value: { kind: 'bound', value: { projectId: scope.projectId, baseRevision: revision } },
        });
        const changed = await currentRevision();
        expect(changed).not.toBe(revision);
        expect(await dispatch('head.read')).toMatchObject({
          ok: true,
          value: {
            kind: 'bound',
            value: {
              bundle: {
                timeline: {
                  compositions: {
                    root: {
                      tracks: expect.arrayContaining([
                        expect.objectContaining({ id: 'track-0', labelColor: 'forest' }),
                      ]),
                    },
                  },
                },
              },
            },
          },
        });
        // A fresh offer is revision-bound; it cannot silently retry an uncertain old action.
        await expect(
          runPairedTitleAction(client, cli, scope.projectId, revision, input),
        ).rejects.toMatchObject({ currentRevision: changed });
      });
    });
  });

  it('returns typed stale when the head changes after the color offer but before CLI dispatch', async () => {
    await pairedFolderFixture(async ({ dispatch, client, commit, currentRevision }) => {
      const revision = await currentRevision();
      await withCli(async (cli) => {
        const issue = client.offerPairedTitle.bind(client);
        let advancedRevision = '';
        vi.spyOn(client, 'offerPairedTitle').mockImplementationOnce(async (...args) => {
          const offer = await issue(...args);
          const changed = await dispatch('head.commit', {
            ...commit,
            expectedRevision: revision,
            requestKey: 'after-color-offer',
          });
          expect(changed).toMatchObject({ ok: true });
          advancedRevision = await currentRevision();
          return offer;
        });
        const input = {
          verb: 'track-color' as const,
          expectedRevision: revision,
          requestId: randomUUID(),
          compositionId: 'root',
          trackId: 'track-0',
          color: 'forest',
        };
        const result = await runPairedTitleAction(client, cli, scope.projectId, revision, input);
        expect(result).toEqual({ ok: false, code: 'stale', currentRevision: advancedRevision });
        expect(await currentRevision()).toBe(advancedRevision);
        expect(await dispatch('head.read')).toMatchObject({
          ok: true,
          value: { kind: 'bound', value: { bundle: commit.bundle } },
        });
      });
    });
  });

  it('launches the CLI to prepare, apply and undo with fresh grants and refuses stale or foreign requests', async () => {
    await pairedFolderFixture(async ({ dispatch, root, client, commit, currentRevision }) => {
      const projectId = scope.projectId;
      const initial = await currentRevision();
      await expect(
        dispatch('head.commit', {
          ...commit,
          expectedRevision: initial,
          requestKey: 'open-writer',
        }),
      ).resolves.toMatchObject({ ok: true });
      const revision = await currentRevision();
      await withCli(async (cli) => {
        const handoffs: PairedEditHandoff[] = [];
        const issue = client.offerPairedTitle.bind(client);
        vi.spyOn(client, 'offerPairedTitle').mockImplementation(async (...args) => {
          const offer = await issue(...args);
          return {
            ...offer,
            takeStdinLine: () => {
              const line = offer.takeStdinLine();
              handoffs.push(JSON.parse(line) as PairedEditHandoff);
              return line;
            },
          };
        });
        const run = (expectedRevision: string, request: PairedTitleActionRequest) =>
          runPairedTitleAction(client, cli, projectId, expectedRevision, request);
        await expect(run(initial, titleRequest)).rejects.toMatchObject({
          currentRevision: revision,
        });
        const prepared = await run(revision, titleRequest);
        expect(prepared).toMatchObject({
          kind: 'prepared-edit',
          baseRevision: revision,
          operation: titleRequest.operation,
        });
        const plan = prepared as Extract<PairedTitleActionRequest, { plan: object }>['plan'];
        await expect(
          run(revision, { verb: 'apply', plan: { ...plan, projectId: 'foreign' } }),
        ).rejects.toMatchObject({ code: 'PAIRED_EDIT_UNAVAILABLE' });
        expect(await currentRevision()).toBe(revision);
        const applied = await run(revision, { verb: 'apply', plan });
        expect(applied).toMatchObject({ kind: 'edit-receipt' });
        const changed = await currentRevision();
        expect(changed).not.toBe(revision);
        await expect(run(changed, { verb: 'apply', plan })).resolves.toEqual(applied);
        const undone = await run(changed, { verb: 'undo', plan });
        expect(undone).toMatchObject({ kind: 'edit-receipt' });
        const restored = await currentRevision();
        await expect(run(restored, { verb: 'undo', plan })).resolves.toEqual(undone);
        await expect(dispatch('head.read')).resolves.toMatchObject({
          ok: true,
          value: { kind: 'bound', value: { bundle: commit.bundle } },
        });
        const nextPlan = (await run(restored, titleRequest)) as typeof plan;
        await expect(
          dispatch('head.commit', {
            ...commit,
            expectedRevision: restored,
            requestKey: 'desktop-save',
          }),
        ).resolves.toMatchObject({ ok: true });
        const desktopRevision = await currentRevision();
        await expect(run(desktopRevision, { verb: 'apply', plan: nextPlan })).resolves.toEqual({
          kind: 'stale',
          currentRevision: desktopRevision,
        });
        expect(await currentRevision()).toBe(desktopRevision);
        expect(handoffs).toHaveLength(7);
        expect(new Set(handoffs.map((handoff) => handoff.sessionId)).size).toBe(handoffs.length);
        for (const { port } of handoffs) {
          await new Promise<void>((resolve, reject) => {
            const socket = createConnection({ host: '127.0.0.1', port });
            socket.once('error', (error) => {
              if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') resolve();
              else reject(error);
            });
            socket.once('connect', () => {
              socket.destroy();
              reject(new Error('Paired listener remained open'));
            });
          });
        }
        await expect(dispatch('shutdown', {}, 'worker-control')).resolves.toMatchObject({
          ok: true,
        });
        const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter(
          (entry) => entry.isFile(),
        );
        const stored = await Promise.all(
          files.map((entry) => readFile(join(entry.parentPath, entry.name))),
        );
        const returned = Buffer.from(JSON.stringify({ prepared, applied, undone, nextPlan }));
        for (const { grant, fingerprint } of handoffs) {
          expect(
            [returned, ...stored].some(
              (bytes) => bytes.includes(grant) || bytes.includes(fingerprint),
            ),
          ).toBe(false);
        }
      });
    });
  });

  it('hands off only to stdin and scopes cancellation to the matching offer', async () => {
    await pairedFolderFixture(async ({ dispatch, client, commit, currentRevision }) => {
      const projectId = scope.projectId;
      await expect(
        dispatch('head.commit', {
          ...commit,
          expectedRevision: await currentRevision(),
          requestKey: 'open-writer',
        }),
      ).resolves.toMatchObject({ ok: true });
      const revision = await currentRevision();
      const old = await client.offerPairedTitle(projectId, revision);
      const oldPairing = JSON.parse(old.takeStdinLine()) as PairedEditHandoff;
      const current = await client.offerPairedTitle(projectId, revision);
      expect(JSON.stringify(current)).toBe('{}');
      const line = current.takeStdinLine();
      const pairing = JSON.parse(line) as PairedEditHandoff;
      expect(pairing.sessionId).not.toBe(oldPairing.sessionId);
      expect(pairing.fingerprint).not.toBe(oldPairing.fingerprint);
      expect(() => current.takeStdinLine()).toThrow('paired-edit-unavailable');
      await old.revoke();
      await expect(
        connectFromChild({ ...pairing, projectId: 'foreign', request }, line),
      ).rejects.toThrow('Synthetic TLS peer refused');
      // The refused client never sent the grant. The correct client can still use it.
      await expect(connectFromChild({ ...pairing, request }, line)).resolves.toBe(
        '{"kind":"unsupported-operation"}',
      );
      const controller = new AbortController();
      const cancelled = await client.offerPairedTitle(projectId, revision, controller.signal);
      const cancelledPairing = JSON.parse(cancelled.takeStdinLine()) as PairedEditHandoff;
      controller.abort();
      await cancelled.revoke();
      await expect(connectPairedEdit({ ...cancelledPairing, request })).rejects.toThrow(
        'Paired transport refused',
      );
    });
  });

  it('applies and undoes one compound title through separate peers on the held writer lease', async () => {
    await pairedFolderFixture(async ({ dispatch, commit, offer, currentRevision }) => {
      const projectId = scope.projectId;
      const base = await currentRevision();
      const mode = 'prepared-title';
      await expect(
        dispatch('paired-edit.offer', { offerId: randomUUID(), expectedRevision: base, mode }),
      ).resolves.toMatchObject({ ok: false, code: 'paired-edit-unavailable' });
      await expect(
        dispatch('head.commit', {
          ...commit,
          expectedRevision: base,
          requestKey: 'open-writer',
        }),
      ).resolves.toMatchObject({ ok: true });
      const revision = await currentRevision();
      const readHead = async () => {
        const result = await dispatch('head.read');
        if (!result?.ok) throw new Error('Could not read synthetic head');
        return (result.value as { value: { bundle: typeof commit.bundle } }).value.bundle;
      };
      const before = await readHead();
      const send = async (payload: object, pairing = offer(revision, mode)) =>
        JSON.parse(
          await connectFromChild({
            ...(await pairing),
            request: JSON.stringify({ version: 1, projectId, ...payload }),
          }),
        );
      await expect(
        send({
          verb: 'prepare',
          operation: (JSON.parse(request) as { operation: unknown }).operation,
        }),
      ).resolves.toEqual({ kind: 'unsupported-operation' });
      const operation = {
        kind: 'text.insertTemplate',
        templateId: 'clean-title',
        content: 'JOY Media / رسانهٔ جوی',
        startUs: 5_000_000,
        durationUs: 2_000_000,
        placementPreset: 'center',
      };
      const prepared = await send({ verb: 'prepare', operation });
      expect(prepared).toMatchObject({ kind: 'prepared-edit', baseRevision: revision, operation });
      const { operationDigest, ...intent } = prepared;
      const hash = (value: object) =>
        createHash('sha256').update(JSON.stringify(value)).digest('hex');
      expect(operationDigest).toBe(hash(intent));
      const unissued = { ...intent, requestKey: randomUUID() };
      await expect(
        send({ verb: 'apply', plan: { ...unissued, operationDigest: hash(unissued) } }),
      ).resolves.toEqual({ kind: 'invalid-plan' });
      await expect(
        send({ verb: 'apply', plan: { ...prepared, operationDigest: '0'.repeat(64) } }),
      ).resolves.toEqual({ kind: 'invalid-plan' });
      const altered = { ...intent, operation: { ...operation, content: 'Unreviewed title' } };
      await expect(
        send({ verb: 'apply', plan: { ...altered, operationDigest: hash(altered) } }),
      ).resolves.toEqual({ kind: 'request-conflict' });
      expect(await currentRevision()).toBe(revision);

      const stalePlan = await send({ verb: 'prepare', operation });
      const receipt = await send({ verb: 'apply', plan: prepared });
      expect(receipt).toMatchObject({ kind: 'edit-receipt', receipt: { baseRevision: revision } });
      const appliedRevision = await currentRevision();
      const objectId = `text-clean-title-${prepared.requestKey}-0`;
      const applied = await readHead();
      expect(applied.visual.visualObjects[objectId]).toMatchObject({
        text: 'JOY Media / رسانهٔ جوی',
      });
      expect(
        applied.timeline.compositions.root?.tracks.flatMap((track) => track.clips),
      ).toContainEqual(
        expect.objectContaining({
          id: `clip-${objectId}`,
          startUs: 5_000_000,
          durationUs: 2_000_000,
        }),
      );
      expect(applied.lookInstances).toEqual(before.lookInstances);
      await expect(
        send({ verb: 'apply', plan: prepared }, offer(appliedRevision, mode)),
      ).resolves.toEqual(receipt);
      expect(await currentRevision()).toBe(appliedRevision);
      expect(await readHead()).toEqual(applied);
      await expect(
        send({ verb: 'apply', plan: stalePlan }, offer(appliedRevision, mode)),
      ).resolves.toEqual({ kind: 'stale', currentRevision: appliedRevision });
      await expect(
        dispatch('head.commit', {
          ...commit,
          expectedRevision: revision,
          requestKey: 'stale-human',
        }),
      ).resolves.toMatchObject({ ok: false, code: 'stale', currentRevision: appliedRevision });

      const undone = await send({ verb: 'undo', plan: prepared }, offer(appliedRevision, mode));
      expect(undone).toMatchObject({
        kind: 'edit-receipt',
        receipt: { baseRevision: appliedRevision },
      });
      expect(await readHead()).toEqual(before);
      const undoRevision = await currentRevision();
      await expect(
        send({ verb: 'undo', plan: prepared }, offer(undoRevision, mode)),
      ).resolves.toEqual(undone);

      const laterPlan = await send({ verb: 'prepare', operation }, offer(undoRevision, mode));
      await send({ verb: 'apply', plan: laterPlan }, offer(undoRevision, mode));
      const laterRevision = await currentRevision();
      const losesToHuman = await send({ verb: 'prepare', operation }, offer(laterRevision, mode));
      await expect(
        dispatch('head.commit', {
          ...commit,
          expectedRevision: laterRevision,
          requestKey: 'human-after-apply',
          bundle: { ...before, visual: { ...before.visual, title: 'Human revision' } },
        }),
      ).resolves.toMatchObject({ ok: true });
      const humanRevision = await currentRevision();
      await expect(
        send({ verb: 'apply', plan: losesToHuman }, offer(humanRevision, mode)),
      ).resolves.toEqual({ kind: 'stale', currentRevision: humanRevision });
      await expect(
        send({ verb: 'undo', plan: laterPlan }, offer(humanRevision, mode)),
      ).resolves.toEqual({ kind: 'stale', currentRevision: humanRevision });
      expect((await readHead()).visual.title).toBe('Human revision');

      const revokedHandoff = await offer(humanRevision, mode);
      const revokedPlan = await send(
        { verb: 'prepare', operation },
        Promise.resolve(revokedHandoff),
      );
      await expect(
        dispatch('paired-edit.revoke', { offerId: revokedHandoff.sessionId }),
      ).resolves.toMatchObject({ ok: true });
      await expect(
        send({ verb: 'apply', plan: revokedPlan }, offer(humanRevision, mode)),
      ).resolves.toEqual({ kind: 'invalid-plan' });
      expect(await currentRevision()).toBe(humanRevision);
    });
  }, 30000);

  it('checks the saved revision under the existing lease and revokes offers across close', async () => {
    await pairedFolderFixture(async ({ dispatch, catalogPath, commit, offer, currentRevision }) => {
      const projectId = scope.projectId;
      await expect(
        dispatch('paired-edit.offer', { offerId: randomUUID(), expectedRevision: 'unopened' }),
      ).resolves.toMatchObject({ ok: false, code: 'paired-edit-unavailable' });
      const base = await currentRevision();
      await expect(
        dispatch('head.commit', { ...commit, expectedRevision: base, requestKey: 'open-writer' }),
      ).resolves.toMatchObject({ ok: true });
      const revision = await currentRevision();
      await expect(
        dispatch('paired-edit.offer', { offerId: randomUUID(), expectedRevision: 'old' }),
      ).resolves.toMatchObject({ ok: false, code: 'stale', currentRevision: revision });
      const usable = await offer(revision);
      await expect(connectFromChild({ ...usable, request })).resolves.toBe(
        JSON.stringify({ kind: 'revision-verified', revision }),
      );
      expect(await currentRevision()).toBe(revision);
      await expect(connectPairedEdit({ ...usable, request })).rejects.toThrow(
        'Paired transport refused',
      );

      const catalog = new SqliteProjectFolderCatalog(catalogPath);
      try {
        const binding = catalog.projectDisposition(projectId);
        if (binding.kind !== 'bound' || !binding.record.binding)
          throw new Error('Synthetic binding unavailable');
        const contender = await openProjectFolder(
          binding.record.root,
          projectId,
          'write',
          undefined,
          binding.record.binding,
        );
        if (contender.ok) await contender.value.close();
        expect(contender).toMatchObject({ ok: false, code: 'busy' });
      } finally {
        catalog.close();
      }

      const stale = await offer(revision);
      await expect(
        dispatch('head.commit', {
          ...commit,
          expectedRevision: revision,
          requestKey: 'human-save',
        }),
      ).resolves.toMatchObject({ ok: true });
      const next = await currentRevision();
      expect(next).not.toBe(revision);
      await expect(connectPairedEdit({ ...stale, request })).resolves.toBe(
        JSON.stringify({ kind: 'stale', currentRevision: next }),
      );

      const lifecycleOffer = await offer(next);
      const trash = {
        projectId,
        expectedRevision: next,
        expectedGeneration: 0,
        requestKey: 'trash',
        policyDigest: 'fixture',
        operationDigest: 'trash',
        action: 'trash',
      };
      await expect(dispatch('lifecycle.transition', trash)).resolves.toMatchObject({ ok: true });
      await expect(connectPairedEdit({ ...lifecycleOffer, request })).rejects.toThrow(
        'Paired transport refused',
      );
      await expect(
        dispatch('paired-edit.offer', { offerId: randomUUID(), expectedRevision: next }),
      ).resolves.toMatchObject({ ok: false, code: 'paired-edit-unavailable' });
      await expect(
        dispatch('lifecycle.transition', {
          ...trash,
          expectedGeneration: 1,
          requestKey: 'restore',
          operationDigest: 'restore',
          action: 'restore',
        }),
      ).resolves.toMatchObject({ ok: true });
      expect(await currentRevision()).toBe(next);

      const revoked = await offer(next);
      await expect(
        dispatch('paired-edit.revoke', { offerId: revoked.sessionId }),
      ).resolves.toMatchObject({ ok: true });
      await expect(connectPairedEdit({ ...revoked, request })).rejects.toThrow(
        'Paired transport refused',
      );
      const replaced = await offer(next);
      const closed = await offer(next);
      await expect(connectPairedEdit({ ...replaced, request })).rejects.toThrow(
        'Paired transport refused',
      );
      await expect(dispatch('close')).resolves.toMatchObject({
        ok: true,
        value: { kind: 'closed' },
      });
      expect(await currentRevision()).toBe(next);
      await expect(connectPairedEdit({ ...closed, request })).rejects.toThrow(
        'Paired transport refused',
      );
      const shutdown = await offer(next);
      await expect(dispatch('shutdown', {}, 'worker-control')).resolves.toMatchObject({
        ok: true,
        value: { kind: 'closed' },
      });
      await expect(connectPairedEdit({ ...shutdown, request })).rejects.toThrow(
        'Paired transport refused',
      );
    });
  }, 20000);

  it('refuses a foreign project, write verbs and a folder whose catalog entry became pending', async () => {
    await pairedFolderFixture(async ({ dispatch, catalogPath, offer, currentRevision }) => {
      const baseRevision = await currentRevision();
      const prepare = JSON.parse(request) as { operation: unknown };
      const foreign = await offer(baseRevision);
      await expect(
        connectPairedEdit({
          ...foreign,
          request: JSON.stringify({ ...prepare, projectId: 'other' }),
        }),
      ).rejects.toThrow('Paired transport refused');
      const plan = {
        version: 1,
        kind: 'prepared-edit',
        projectId: scope.projectId,
        baseRevision,
        requestKey: 'request-1',
        operation: prepare.operation,
        policyDigest: 'joy-media-cli-deterministic-edit-v1',
        operationDigest: 'a'.repeat(64),
      };
      for (const verb of ['apply', 'undo']) {
        const pairing = await offer(baseRevision);
        const write = JSON.stringify({ version: 1, projectId: scope.projectId, verb, plan });
        await expect(connectPairedEdit({ ...pairing, request: write })).rejects.toThrow(
          'Paired transport refused',
        );
      }
      expect(await currentRevision()).toBe(baseRevision);
      const pending = await offer(baseRevision);
      const catalog = new SqliteProjectFolderCatalog(catalogPath);
      try {
        expect(catalog.unregister(scope.projectId).kind).toBe('unregistered');
        expect(catalog.projectDisposition(scope.projectId).kind).toBe('pending');
      } finally {
        catalog.close();
      }
      await expect(connectPairedEdit({ ...pending, request })).rejects.toThrow(
        'Paired transport refused',
      );
      await expect(dispatch('head.inspect')).resolves.toMatchObject({
        ok: false,
        code: 'recovery',
      });
    });
  }, 20000);
});
