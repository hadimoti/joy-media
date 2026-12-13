import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import {
  readSavedProjectLifecycleFromDatabase,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { encodeDeterministicPng } from '../mcp/headless-project-render.js';
import { commitFolderAgentEdit, selectFolderSnapshot } from '../utils/folder-project-snapshot.js';
import { folderProfile, openLocatedFolder } from '../utils/project-folder-route.js';
import {
  createAgentSandbox,
  deferred,
  fakeKey,
  proposeTimeline,
  startMockLlm,
  text,
  toolCalls,
} from './agent-helpers.js';
import { describeRun } from './harness.js';

it('runs, previews, commits, chats, and exports a real folder project over loopback', async () => {
  const mock = await startMockLlm();
  const env = createAgentSandbox('agent-folder');
  const provider = ['--url', mock.url, '--api-key', fakeKey('folder'), '--model', 'mock/editor'];
  const profile = join(env.sb.cwd, 'profile.sqlite');
  const db = ['--sqlite-path', profile];
  try {
    const root = join(env.sb.cwd, 'projects');
    mkdirSync(root);
    const created = await env.run([
      'project',
      'create',
      'Scratch folder',
      '--projects-root',
      root,
      '--idempotency-key',
      'folder-agent-fixture',
      ...db,
      '--json',
    ]);
    expect(created.code, describeRun(created)).toBe(0);
    const { projectId } = created.json<{ projectId: string }>();
    const opened = await openLocatedFolder(
      folderProfile(profile).catalogPath,
      projectId,
      'read-only',
    );
    if (!opened) throw new Error('Missing fixture folder');
    const path = opened.root;
    await opened.close();

    const imagePath = join(env.sb.cwd, 'sample.png');
    writeFileSync(imagePath, encodeDeterministicPng(4, 4, Buffer.alloc(4 * 4 * 4, 255)));
    const imported = await env.run([
      'assets',
      'import',
      imagePath,
      '--project',
      projectId,
      ...db,
      '--json',
    ]);
    expect(imported.code, describeRun(imported)).toBe(0);
    const { assetId, revision } = imported.json<{ assetId: string; revision: string }>();
    const insert = proposeTimeline({
      kind: 'insert',
      id: 'scratch-insert',
      trackId: 'track-0',
      assetId,
      startUs: 0,
      durationUs: 1_000_000,
      dependsOn: [],
    });

    mock.script(toolCalls(insert), text('Staged.'));
    const preview = await env.run([
      'agent',
      'run',
      'preview the insert',
      '--project-folder',
      path,
      ...db,
      ...provider,
      '--json',
    ]);
    expect(preview.code, describeRun(preview)).toBe(0);
    expect(preview.json()).toMatchObject({ ok: true, applied: false, revision });

    mock.script(toolCalls(insert), text('Staged.'));
    const apply = await env.run([
      'agent',
      'run',
      'insert the asset',
      '--project',
      path,
      '--apply',
      ...db,
      ...provider,
      '--json',
    ]);
    expect(apply.code, describeRun(apply)).toBe(0);
    expect(apply.json()).toMatchObject({ ok: true, applied: true, baseRevision: revision });

    mock.script(
      toolCalls(
        proposeTimeline({
          kind: 'insert',
          id: 'scratch-chat',
          trackId: 'track-0',
          assetId,
          startUs: 2_000_000,
          durationUs: 1_000_000,
          dependsOn: [],
        }),
      ),
      text('Staged.'),
    );
    const chat = await env.run(['agent', 'chat', '--project-folder', path, ...db, ...provider], {
      input: '/timeline\nadd another image\ny\n/exit\n',
    });
    expect(chat.code, describeRun(chat)).toBe(0);
    expect(chat.out, describeRun(chat)).toContain('Saved updated project revision');
    const showRevision = async () => {
      const current = await env.run(['project', 'open', projectId, ...db, '--json']);
      expect(current.code, describeRun(current)).toBe(0);
      return current.json<{ revision: string }>().revision;
    };
    const beforeLook = await showRevision();
    const look = await env.run(['agent', 'chat', '--project-folder', path, ...db, ...provider], {
      input: '/look editorial-clean\n/exit\n',
    });
    expect(look.out).toContain('/look is unavailable for saved folder projects.');
    expect(await showRevision()).toBe(beforeLook);

    mock.script(
      toolCalls({ name: 'stock_search', args: { query: 'beach', kind: 'image' } }),
      toolCalls({ name: 'stock_import', args: { stockId: 'pexels:image:7' } }),
      text('Done.'),
    );
    const stock = await env.run([
      'agent',
      'run',
      'find stock',
      '--project',
      projectId,
      ...db,
      ...provider,
      '--json',
    ]);
    expect(stock.code, describeRun(stock)).toBe(0);
    expect(stock.json()).toMatchObject({ steps: 3, text: 'Done.' });
    const modelTranscript = JSON.stringify(mock.chatRequests.at(-1)?.json?.messages);
    expect(modelTranscript).toContain('configuredProviders');
    expect(modelTranscript).toContain('Select a stock ID returned by stock_search');

    const destination = join(env.sb.cwd, 'export.json');
    const exported = await env.run([
      'project',
      'export',
      '--project',
      path,
      '--output',
      destination,
      ...db,
      '--json',
    ]);
    expect(exported.code, describeRun(exported)).toBe(0);
    const json = JSON.parse(readFileSync(destination, 'utf8'));
    expect(json).toMatchObject({
      format: 'joy-media-project',
      id: projectId,
      title: 'Scratch folder',
    });
    expect(JSON.stringify(json.source)).toContain('scratch-insert');
    expect(JSON.stringify(json.source)).toContain('scratch-chat');
    const show = await env.run(['project', 'show', projectId, ...db, '--json']);
    expect(show.code, describeRun(show)).toBe(0);
    expect(JSON.stringify(show.json())).toContain('scratch-insert');

    // An intervening saved revision must invalidate a long-running proposal.
    const gate = deferred<ReturnType<typeof text>>();
    const nextRequest = mock.chatRequests.length + 2;
    mock.script(
      toolCalls(
        proposeTimeline({ kind: 'remove', id: 'remove', clipId: 'scratch-insert', dependsOn: [] }),
      ),
      { kind: 'deferred', reply: gate.promise },
    );
    const staleRun = env.run([
      'agent',
      'run',
      'remove the clip',
      '--project',
      projectId,
      '--apply',
      ...db,
      ...provider,
      '--json',
    ]);
    await mock.waitForRequests(nextRequest, '/chat/completions');
    const intervening = await env.run(
      ['agent', 'chat', '--project-folder', path, ...db, ...provider],
      { input: '/save\n/exit\n' },
    );
    expect(intervening.code, describeRun(intervening)).toBe(0);
    expect(intervening.out).toContain('Project saved at revision');
    gate.resolve(text('Ready.'));
    const stale = await staleRun;
    expect(stale.code, describeRun(stale)).toBe(1);
    expect(stale.json()).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } });

    const catalogPath = folderProfile(profile).catalogPath;
    const writeHandle = await openLocatedFolder(catalogPath, projectId, 'write');
    if (!writeHandle) throw new Error('Missing fixture folder');
    try {
      const history = await withProjectFolderOperation(writeHandle, projectId, true, (db) => {
        const saved = readSavedProjectLifecycleFromDatabase(db, projectId);
        if (saved.kind !== 'found') throw new Error('Missing fixture head');
        return db
          .prepare(
            `INSERT INTO project_head_command_history
           (project_id,position,command_json,inverse_json,applied,head_revision)
           VALUES (?, 0, '{}', '{}', 0, ?)`,
          )
          .run(projectId, saved.head.revision);
      });
      expect(history).toMatchObject({ ok: true, value: { changes: 1 } });
    } finally {
      await writeHandle.close();
    }
    const target = await selectFolderSnapshot(projectId, undefined, profile);
    if (!target) throw new Error('Missing fixture snapshot');
    await expect(
      commitFolderAgentEdit(target, profile, {
        timelineOps: [
          {
            kind: 'insert',
            id: 'history-conflict-insert',
            assetId,
            trackId: 'track-0',
            startUs: 4_000_000,
            durationUs: 1_000_000,
            dependsOn: [],
          },
        ],
        documentOps: [],
      }),
    ).rejects.toMatchObject({ code: 'EDIT_HISTORY_CONFLICT' });
    expect((await selectFolderSnapshot(projectId, undefined, profile))?.head).toEqual(target.head);
    expect(env.externalCalls()).toEqual([]);
  } finally {
    await mock.close();
    env.cleanup();
  }
}, 90_000);

it('admits a tool-imported stock original with the approved folder CAS', async () => {
  const mock = await startMockLlm();
  const env = createAgentSandbox('agent-stock-folder');
  const pixels = encodeDeterministicPng(8, 8, Buffer.alloc(8 * 8 * 4, 192));
  const digest = createHash('sha256').update(pixels).digest('hex');
  const photo = {
    id: 7,
    alt: 'Synthetic clouds',
    photographer: 'Synthetic author',
    src: { original: 'https://images.pexels.com/stock-fixture.png' },
    width: 8,
    height: 8,
  };
  const stockServer = createServer((req, res) => {
    if (req.url === '/stock-fixture.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': pixels.length });
      res.end(pixels);
      return;
    }
    if (req.url?.startsWith('/v1/search?') || req.url === '/v1/photos/7') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url === '/v1/photos/7' ? photo : { photos: [photo] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    await new Promise<void>((ready) => stockServer.listen(0, '127.0.0.1', ready));
    const port = (stockServer.address() as AddressInfo).port;
    const preload = join(env.sb.cwd, 'stock-transport.mjs');
    writeFileSync(
      preload,
      `
      import dns from 'node:dns/promises';
      import https from 'node:https';
      import http from 'node:http';
      import { syncBuiltinESMExports } from 'node:module';
      const hosts = new Set(['api.pexels.com', 'images.pexels.com']);
      dns.lookup = async (host) => {
        if (!hosts.has(host)) throw new Error('Unexpected DNS lookup');
        return [{ address: '8.8.8.8', family: 4 }];
      };
      https.request = (options, callback) => {
        if (!hosts.has(options.hostname)) throw new Error('Unexpected HTTPS request');
        return http.request({ hostname: '127.0.0.1', port: ${port}, path: options.path }, callback);
      };
      syncBuiltinESMExports();
    `,
    );
    const runOptions = {
      env: {
        NODE_OPTIONS: `${env.guardEnv.NODE_OPTIONS} --import=${pathToFileURL(preload).href}`,
        PEXELS_API_KEY: fakeKey('synthetic-stock'),
        JOY_MEDIA_ASSET_LIBRARY: join(env.sb.cwd, 'stock-library'),
      },
    };
    const projects = join(env.sb.cwd, 'projects');
    mkdirSync(projects);
    const profile = join(env.sb.cwd, 'profile.sqlite');
    const db = ['--sqlite-path', profile];
    const created = await env.run([
      'project',
      'create',
      'Stock fixture',
      '--projects-root',
      projects,
      '--idempotency-key',
      'agent-stock-create',
      ...db,
      '--json',
    ]);
    expect(created.code, describeRun(created)).toBe(0);
    const { projectId, revision } = created.json<{ projectId: string; revision: string }>();
    const opened = await openLocatedFolder(
      folderProfile(profile).catalogPath,
      projectId,
      'read-only',
    );
    if (!opened) throw new Error('Missing stock fixture folder');
    const folder = opened.root;
    await opened.close();
    const original = join(folder, 'assets', digest + '.bin');
    const libraryOriginal = join(
      runOptions.env.JOY_MEDIA_ASSET_LIBRARY,
      'images',
      'joylib-' + digest,
    );

    for (const scenario of ['preview', 'tampered', 'applied'] as const) {
      const apply = scenario !== 'preview';
      const proposed = deferred<ReturnType<typeof toolCalls>>();
      const step = mock.chatRequests.length + 3;
      mock.script(
        toolCalls({
          name: 'stock_search',
          args: { query: 'clouds', kind: 'image', provider: 'pexels' },
        }),
        toolCalls({ name: 'stock_import', args: { stockId: 'pexels:image:7' } }),
        { kind: 'deferred', reply: proposed.promise },
        text('Stock edit staged.'),
      );
      const running = env.run(
        [
          'agent',
          'run',
          'Place a stock image',
          '--project-folder',
          folder,
          ...db,
          '--url',
          mock.url,
          '--api-key',
          fakeKey('stock-model'),
          '--model',
          'mock/editor',
          '--json',
          ...(apply ? ['--apply'] : []),
        ],
        runOptions,
      );
      await Promise.race([
        mock.waitForRequests(step, '/chat/completions'),
        running.then((result) => {
          throw new Error(describeRun(result));
        }),
      ]);
      const transcript = JSON.stringify(mock.chatRequests.at(-1)?.json?.messages);
      const assetId = transcript.match(/folder-import-570caa11[a-f0-9]{24}/u)?.[0];
      expect(assetId, transcript).toBeDefined();
      expect(readFileSync(libraryOriginal)).toEqual(pixels);
      expect(existsSync(original)).toBe(false);
      if (scenario === 'tampered') writeFileSync(libraryOriginal, Buffer.alloc(pixels.length));
      proposed.resolve(
        toolCalls(
          proposeTimeline({
            kind: 'insert',
            id: 'stock-clip',
            trackId: 'track-0',
            assetId,
            startUs: 0,
            durationUs: 1_000_000,
            dependsOn: [],
          }),
        ),
      );

      const result = await running;
      if (scenario === 'tampered') {
        expect(result.code, describeRun(result)).toBe(1);
        expect(result.json()).toMatchObject({ ok: false });
        expect(existsSync(original)).toBe(false);
        const unchanged = await env.run(['project', 'open', projectId, ...db, '--json']);
        expect(unchanged.code, describeRun(unchanged)).toBe(0);
        expect(unchanged.json()).toMatchObject({ revision });
        writeFileSync(libraryOriginal, pixels);
        continue;
      }
      expect(result.code, describeRun(result)).toBe(0);
      expect(result.out).not.toContain(libraryOriginal);
      expect(result.json()).toMatchObject({ ok: true, applied: apply, baseRevision: revision });
      if (!apply) expect(result.err).toContain('Stock media saved in the local Asset Library');
      expect(existsSync(original)).toBe(apply);
      if (apply) {
        expect(readFileSync(original)).toEqual(pixels);
        const inspected = await env.run([
          'assets',
          'inspect',
          '--project',
          projectId,
          assetId!,
          ...db,
          '--json',
        ]);
        expect(inspected.code, describeRun(inspected)).toBe(0);
        expect(inspected.out).toContain(digest);
        const summary = await env.run(['project', 'show', projectId, ...db, '--json']);
        expect(summary.code, describeRun(summary)).toBe(0);
        expect(summary.out).toContain('stock-clip');
      }
    }
    expect(env.externalCalls()).toEqual([]);
  } finally {
    await mock.close();
    await new Promise<void>((closed) => stockServer.close(() => closed()));
    env.cleanup();
  }
}, 90_000);
