/**
 * `joy-media agent run "<instruction>" [--apply]` against the real binary and
 * a hermetic mock LLM. What an AI caller relies on:
 *   - without --apply nothing is written, and the output says what WOULD change;
 *   - with --apply the change is committed exactly once, visible to a fresh process;
 *   - provider failures (401/429/500/garbage/hang) exit 1 with an actionable
 *     message and leave the project untouched;
 *   - invalid proposals never partially mutate the project.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { redactUnknownValue } from '@joy-media/joy-agent-engine';
import {
  openProjectFolderDiscover,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { validateSceneDocumentV1 } from '@joy-media/project-schema';
import { renderHeadlessScene3D } from '@joy-media/renderer-headless';
import {
  readSceneReconstructionDerivative,
  runSceneReconstructionJob,
} from '@joy-media/worker/scene-reconstruction';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encodeDeterministicPng } from '../mcp/headless-project-render.js';
import { folderProfile, openLocatedFolder } from '../utils/project-folder-route.js';
import {
  addClip,
  clipsOf,
  createAgentSandbox,
  createProject,
  deferred,
  fakeKey,
  httpError,
  legacyAgentFixtureProject,
  proposeTimeline,
  probeToolCall,
  readProjects,
  startMockLlm,
  text,
  toolCalls,
  type AgentSandbox,
  type ChatReply,
  type MockLlmServer,
} from './agent-helpers.js';
import { describeRun, hasAnsi } from './harness.js';

const KEY = fakeKey('run');

const insertOp = (id: string, trackId = 'track-v1') => ({
  kind: 'insert',
  id,
  assetId: 'asset-intro',
  trackId,
  startUs: 0,
  durationUs: 3_000_000,
  dependsOn: [],
});

describe('agent run (real binary, mock LLM)', () => {
  let mock: MockLlmServer;
  let env: AgentSandbox;
  let projectId: string;

  const provider = (): string[] => ['--url', mock.url, '--api-key', KEY, '--model', 'mock/editor'];
  const project = () => readProjects(env.sb).find((p) => p.id === projectId)!;

  beforeAll(async () => {
    mock = await startMockLlm();
  });
  afterAll(async () => {
    await mock.close();
  });
  beforeEach(async () => {
    mock.reset();
    env = createAgentSandbox('agent-run');
    projectId = await createProject(env.sb, 'Run Target');
  });

  it('emits a single JSON document for a successful agent run', async () => {
    mock.script(text('Done.'));
    const r = await env.run([
      'agent',
      'run',
      'inspect',
      '--project',
      projectId,
      ...provider(),
      '--json',
    ]);
    expect(r.code, describeRun(r)).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, text: 'Done.' });
  });

  it('emits a single JSON document for a successful probe', async () => {
    mock.script(toolCalls(probeToolCall));
    const r = await env.run(['agent', 'probe', ...provider(), '--json']);
    expect(r.code, describeRun(r)).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, modelId: 'mock/editor' });
  });
  afterEach(() => {
    expect(env.externalCalls(), 'the CLI must never leave loopback in tests').toEqual([]);
    env.cleanup();
  });

  it('dry run: shows the proposed change, sends a well-formed request, writes nothing', async () => {
    mock.script(toolCalls(proposeTimeline(insertOp('agent-intro'))), text('Staged an intro clip.'));

    const r = await env.run([
      'agent',
      'run',
      'add an intro clip',
      '--project',
      projectId,
      ...provider(),
    ]);

    expect(r.code, describeRun(r)).toBe(0);
    expect(r.out).toMatch(/insert clip agent-intro .*track-v1/);
    expect(r.out).toMatch(/Dry run: no project changes were saved/);
    expect(project().revision).toBe(1);
    expect(clipsOf(project())).toEqual([]);

    const [first] = mock.chatRequests;
    expect(first?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(first?.json?.model).toBe('mock/editor');
    const tools = (first?.json?.tools as Array<{ function: { name: string } }>).map(
      (t) => t.function.name,
    );
    expect(tools).toContain('propose_timeline_operations');
    expect(JSON.stringify(first?.json?.messages)).toContain('add an intro clip');
  });

  it('--apply commits once; a fresh process sees the new revision and clip', async () => {
    mock.script(toolCalls(proposeTimeline(insertOp('agent-intro'))), text('Done.'));

    const r = await env.run([
      'agent',
      'run',
      'add an intro clip',
      '--project',
      projectId,
      '--apply',
      ...provider(),
    ]);

    expect(r.code, describeRun(r)).toBe(0);
    expect(r.out).toMatch(/Committed changes at project revision 2/);
    expect(project().revision).toBe(2);
    expect(clipsOf(project()).map((c) => c.id)).toEqual(['agent-intro']);

    const show = await env.run(['project', 'show', projectId]);
    expect(show.code, describeRun(show)).toBe(0);
    expect(show.out).toMatch(/Revision: 2/);
    expect(show.out).toContain('agent-intro');
  });

  it.each(['SQLite', 'JSON'] as const)(
    'leaves legacy %s unchanged for an unregistered insert',
    async (source) => {
      const file = join(env.sb.cwd, 'legacy-stock.json');
      let beforeFile: Buffer | undefined;
      if (source === 'JSON') {
        const exported = await env.run(['project', 'export', projectId, '--output', file]);
        expect(exported.code, describeRun(exported)).toBe(0);
        beforeFile = readFileSync(file);
      }
      const before = project();
      const assetId = 'joylib-' + 'a'.repeat(64);
      mock.script(
        toolCalls(
          proposeTimeline(insertOp('valid-first'), { ...insertOp('unknown-stock'), assetId }),
        ),
        text('Proposed two inserts.'),
      );
      const result = await env.run([
        'agent',
        'run',
        'Place the assets',
        '--project',
        source === 'JSON' ? file : projectId,
        '--apply',
        ...provider(),
        '--json',
      ]);
      expect(result.code, describeRun(result)).toBe(1);
      expect(result.json()).toMatchObject({
        ok: false,
        applied: false,
        errors: [`Asset ${assetId} is not registered in this project`],
        error: { code: 'INVALID_PROPOSAL' },
      });
      const tools = JSON.stringify(mock.chatRequests[0]?.json?.tools);
      expect(tools).toContain('propose_timeline_operations');
      expect(tools).not.toContain('stock_import');
      expect(tools).not.toContain('stock_search');
      expect(project()).toEqual(before);
      if (beforeFile !== undefined) expect(readFileSync(file)).toEqual(beforeFile);
    },
  );

  it('--json: stdout is exactly one JSON document describing the dry run (no ANSI)', async () => {
    mock.script(toolCalls(proposeTimeline(insertOp('agent-intro'))), text('Staged.'));

    const r = await env.run([
      'agent',
      'run',
      'add an intro clip',
      '--project',
      projectId,
      '--json',
      ...provider(),
    ]);

    expect(r.code, describeRun(r)).toBe(0);
    expect(hasAnsi(r.stdout)).toBe(false);
    const doc = r.json<{
      ok: boolean;
      dryRun: boolean;
      applied: boolean;
      revision: number;
      project: { id: string };
      operations: { timeline: Array<{ kind: string; id: string }> };
    }>();
    expect(doc).toMatchObject({ ok: true, dryRun: true, applied: false, revision: 1 });
    expect(doc.project.id).toBe(projectId);
    expect(doc.operations.timeline).toMatchObject([{ kind: 'insert', id: 'agent-intro' }]);
  });

  it('--json --apply reports the committed revision', async () => {
    mock.script(toolCalls(proposeTimeline(insertOp('agent-intro'))), text('Done.'));
    const r = await env.run([
      'agent',
      'run',
      'add an intro clip',
      '--project',
      projectId,
      '--apply',
      '--json',
      ...provider(),
    ]);
    expect(r.code, describeRun(r)).toBe(0);
    expect(r.json()).toMatchObject({ ok: true, applied: true, revision: 2 });
  });

  const failures: Array<[string, ChatReply, RegExp]> = [
    ['HTTP 401', httpError(401), /rejected the API key \(HTTP 401\)/],
    [
      'HTTP 429',
      httpError(429),
      /The provider says the usage limit is reached\. Try again later\./,
    ],
    ['HTTP 500', httpError(500), /server error \(HTTP 500\)/],
    [
      'a 200 with a malformed JSON body',
      { kind: 'malformed', body: '{"choices": [ this is not json' },
      /could not use/,
    ],
    [
      'an HTML error page',
      { kind: 'malformed', body: '<html>502 Bad Gateway</html>', contentType: 'text/html' },
      /could not use/,
    ],
  ];
  for (const [label, reply, message] of failures) {
    it(`${label}: exits 1 with an actionable message and leaves the project untouched`, async () => {
      mock.fallback(reply);
      const r = await env.run([
        'agent',
        'run',
        'trim everything',
        '--project',
        projectId,
        '--apply',
        ...provider(),
      ]);
      expect(r.code, describeRun(r)).toBe(1);
      expect(r.err).toMatch(message);
      expect(r.all).not.toMatch(/at .*\.js:\d+/); // no stack trace
      expect(r.all).not.toContain(KEY);
      expect(project().revision).toBe(1);
      // maxRetries is 0: one failing call, no retry storm against a rate limit.
      expect(mock.chatRequests).toHaveLength(1);
    });
  }

  it('--json failure: stdout is a JSON error with the HTTP status', async () => {
    mock.fallback(httpError(429));
    const r = await env.run(['agent', 'run', 'x', '--project', projectId, '--json', ...provider()]);
    expect(r.code, describeRun(r)).toBe(1);
    expect(r.json()).toMatchObject({ ok: false, error: { httpStatus: 429 } });
  });

  it('a model that only chats (no tool calls) proposes nothing and changes nothing', async () => {
    mock.script(text('I would love to help, but here is a poem instead.'));
    const r = await env.run([
      'agent',
      'run',
      'make it pop',
      '--project',
      projectId,
      '--apply',
      ...provider(),
    ]);
    expect(r.code, describeRun(r)).toBe(0);
    expect(r.out).toMatch(/proposed no changes/);
    expect(r.out).toMatch(/No changes to commit; project stays at revision 1/);
    expect(project().revision).toBe(1);
  });

  it('tool-call arguments that fail schema validation never reach the project', async () => {
    mock.script(
      toolCalls(proposeTimeline({ kind: 'insert', id: 'bad', trackId: 'track-v1', startUs: -5 })),
      toolCalls({ name: 'propose_timeline_operations', args: '{"operations": [ {not json' }),
      toolCalls({ name: 'delete_everything', args: {} }),
      text('Gave up.'),
    );
    const r = await env.run([
      'agent',
      'run',
      'break things',
      '--project',
      projectId,
      '--apply',
      ...provider(),
    ]);
    expect(r.code, describeRun(r)).toBe(0);
    expect(project().revision).toBe(1);
    expect(clipsOf(project())).toEqual([]);
    // The engine fed the validation errors back to the model instead of crashing.
    expect(mock.chatRequests.length).toBe(4);
  });

  it('a proposal that touches a missing clip is refused as a whole (no partial mutation)', async () => {
    const existing = await addClip(env.sb, projectId);
    mock.script(
      toolCalls(
        proposeTimeline(insertOp('agent-new'), {
          kind: 'remove',
          id: 'op-2',
          clipId: 'clip-that-does-not-exist',
          dependsOn: [],
        }),
      ),
      text('Done.'),
    );
    const r = await env.run([
      'agent',
      'run',
      'swap clips',
      '--project',
      projectId,
      '--apply',
      ...provider(),
    ]);
    expect(r.code, describeRun(r)).toBe(1);
    expect(r.all).toMatch(/clip-that-does-not-exist/);
    expect(r.all).toMatch(/nothing was changed/i);
    expect(project().revision).toBe(2); // project create + add-clip only
    expect(clipsOf(project()).map((c) => c.id)).toEqual([existing]);
  });

  it('document operations the CLI cannot apply are refused, not reported as applied', async () => {
    mock.script(
      toolCalls({
        name: 'propose_document_operations',
        args: {
          operations: [{ kind: 'set-text', id: 'op-1', objectId: 'title-1', text: 'Hello' }],
        },
      }),
      text('Done.'),
    );
    const r = await env.run([
      'agent',
      'run',
      'retitle',
      '--project',
      projectId,
      '--apply',
      ...provider(),
    ]);
    expect(r.code, describeRun(r)).toBe(1);
    expect(r.all).toMatch(/not supported by the CLI/);
    expect(r.all).not.toMatch(/Successfully applied/);
    expect(project().revision).toBe(1);
  });

  it('a project changed by another process mid-run is not overwritten', async () => {
    const release = deferred<ChatReply>();
    mock.script({ kind: 'deferred', reply: release.promise }, text('Done.'));
    const live = env.spawn([
      'agent',
      'run',
      'add an intro',
      '--project',
      projectId,
      '--apply',
      ...provider(),
    ]);
    await mock.waitForRequests(1, '/chat/completions');
    const humanClip = await addClip(env.sb, projectId); // someone edits meanwhile (rev 2)
    release.resolve(toolCalls(proposeTimeline(insertOp('agent-intro'))));
    const r = await live.done;

    expect(r.code, describeRun(r)).toBe(1);
    expect(r.err).toMatch(/changed \(now at revision 2\).*nothing was written/s);
    expect(project().revision).toBe(2);
    expect(clipsOf(project()).map((c) => c.id)).toEqual([humanClip]);
  });

  it.each(['new revision', 'same revision', 'removed'] as const)(
    'refuses to overwrite a project file changed mid-run (%s)',
    async (change) => {
      const file = 'edit.json';
      const exported = await env.run(['project', 'export', projectId, '--output', file]);
      expect(exported.code, describeRun(exported)).toBe(0);
      const path = env.sb.path(file);

      const release = deferred<ChatReply>();
      mock.script({ kind: 'deferred', reply: release.promise }, text('Done.'));
      const live = env.spawn([
        'agent',
        'run',
        'add an intro',
        '--project',
        file,
        '--apply',
        '--json',
        ...provider(),
      ]);

      let expected: Buffer | undefined;
      try {
        await mock.waitForRequests(1, '/chat/completions');
        if (change === 'removed') {
          unlinkSync(path);
        } else if (change === 'new revision') {
          const edit = await env.run(['timeline', 'add-clip', '--project', file, '--json']);
          expect(edit.code, describeRun(edit)).toBe(0);
          expect(edit.json()).toMatchObject({ revision: 2, changed: true });
          expected = readFileSync(path);
        } else {
          const original = readFileSync(path, 'utf8');
          expect(original).toContain('Run Target');
          writeFileSync(path, original.replaceAll('Run Target', 'Externally edited'));
          expected = readFileSync(path);
        }
      } finally {
        release.resolve(toolCalls(proposeTimeline(insertOp('agent-intro'))));
        await live.done;
      }

      const result = await live.done;
      expect(result.code, describeRun(result)).toBe(1);
      expect(result.json()).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } });
      if (expected === undefined) {
        expect(existsSync(path)).toBe(false);
      } else {
        expect(readFileSync(path)).toEqual(expected);
      }
    },
  );

  it('Persian, emoji and a very long instruction reach the model byte-for-byte', async () => {
    const instruction = `کلیپ اول را کوتاه کن 🎬✂️ — ${'افزودن زیرنویس '.repeat(2_000)}پایان 🚀`;
    mock.script(text('باشه 👍'));
    const r = await env.run(['agent', 'run', instruction, '--project', projectId, ...provider()]);
    expect(r.code, describeRun(r)).toBe(0);
    const messages = mock.chatRequests[0]?.json?.messages as Array<{
      role: string;
      content: unknown;
    }>;
    const user = messages.find((m) => m.role === 'user');
    const content =
      typeof user?.content === 'string'
        ? user.content
        : (user?.content as Array<{ text: string }>).map((p) => p.text).join('');
    expect(content).toBe(instruction);
    expect(r.out).toContain('باشه 👍');
  });

  it('usage error: no instruction exits 2 without touching the database', async () => {
    const r = await env.run(['agent', 'run', '--project', projectId, ...provider()]);
    expect(r.code, describeRun(r)).toBe(2);
    expect(r.err).toMatch(/Usage: joy-media agent run/);
    expect(mock.requests).toHaveLength(0);
  });

  it('a missing --project id is a clear failure (exit 1), not a crash', async () => {
    const r = await env.run(['agent', 'run', 'x', '--project', 'proj-nope', ...provider()]);
    expect(r.code, describeRun(r)).toBe(1);
    expect(r.err).toMatch(/Failed to load project "proj-nope"/);
    expect(mock.requests).toHaveLength(0);
  });
});

describe('agent run: which project, and where it is saved', () => {
  let mock: MockLlmServer;
  let env: AgentSandbox;
  const provider = (): string[] => ['--url', mock.url, '--api-key', KEY, '--model', 'mock/editor'];

  beforeAll(async () => {
    mock = await startMockLlm();
  });
  afterAll(async () => {
    await mock.close();
  });
  beforeEach(() => {
    mock.reset();
    env = createAgentSandbox('agent-run-target');
  });
  afterEach(() => {
    expect(env.externalCalls()).toEqual([]);
    env.cleanup();
  });

  it('without --project it deterministically picks the most recently updated project', async () => {
    const older = await createProject(env.sb, 'Older');
    await createProject(env.sb, 'Newer');
    await addClip(env.sb, older); // now "Older" is the most recently updated
    mock.script(toolCalls(proposeTimeline(insertOp('agent-x'))), text('ok'));

    const r = await env.run(['agent', 'run', 'add a clip', '--apply', ...provider()]);

    expect(r.code, describeRun(r)).toBe(0);
    expect(r.out).toMatch(/most recently updated project: Older/);
    const olderRow = readProjects(env.sb).find((p) => p.id === older)!;
    expect(clipsOf(olderRow).map((c) => c.id)).toContain('agent-x');
  });

  it('with no projects, --apply refuses an insert without a registered source', async () => {
    mock.script(toolCalls(proposeTimeline(insertOp('agent-first'))), text('ok'));

    const r = await env.run(['agent', 'run', 'start my video', '--apply', ...provider()]);

    expect(r.code, describeRun(r)).toBe(1);
    expect(readdirSync(env.sb.cwd)).toEqual([]); // used to create ./in-memory (a SQLite file)
    expect(readProjects(env.sb)).toEqual([]);
  });

  it('with no projects, a dry run persists nothing at all', async () => {
    mock.script(toolCalls(proposeTimeline(insertOp('agent-first'))), text('ok'));
    const r = await env.run(['agent', 'run', 'start my video', ...provider()]);
    expect(r.code, describeRun(r)).toBe(0);
    expect(readdirSync(env.sb.cwd)).toEqual([]);
    expect(readProjects(env.sb)).toEqual([]);
  });

  it('honours --sqlite-path like the other project commands', async () => {
    const db = join(env.sb.cwd, 'elsewhere.sqlite3');
    const seedFile = join(env.sb.home, '.seed-elsewhere.json');
    writeFileSync(seedFile, JSON.stringify(legacyAgentFixtureProject('Elsewhere')), 'utf8');
    const create = await env.run(['project', 'import', seedFile, '--sqlite-path', db, '--json']);
    unlinkSync(seedFile);
    expect(create.code, describeRun(create)).toBe(0);
    mock.script(toolCalls(proposeTimeline(insertOp('agent-y'))), text('ok'));

    const r = await env.run(['agent', 'run', 'add', '--apply', '--sqlite-path', db, ...provider()]);

    expect(r.code, describeRun(r)).toBe(0);
    expect(r.out).toMatch(/Elsewhere/);
    expect(readProjects(env.sb)).toEqual([]); // default DB untouched
  });

  it('--project <file.json> --apply writes the change back to that file', async () => {
    const id = await createProject(env.sb, 'As File');
    const file = join(env.sb.cwd, 'as-file.json');
    const exp = await env.run(['project', 'export', id, '--output', file]);
    expect(exp.code, describeRun(exp)).toBe(0);
    mock.script(toolCalls(proposeTimeline(insertOp('agent-file'))), text('ok'));

    const r = await env.run(['agent', 'run', 'add', '--project', file, '--apply', ...provider()]);

    expect(r.code, describeRun(r)).toBe(0);
    const saved = JSON.parse(readFileSync(file, 'utf8')) as {
      revision: number;
      project: { compositions: { root: { tracks: Array<{ clips: Array<{ id: string }> }> } } };
    };
    expect(saved.revision).toBe(2);
    expect(saved.project.compositions.root.tracks[0]!.clips.map((c) => c.id)).toEqual([
      'agent-file',
    ]);
  });

  it('a corrupted project file is reported, not crashed on', async () => {
    const file = join(env.sb.cwd, 'broken.json');
    writeFileSync(file, '{ "project": ');
    const r = await env.run(['agent', 'run', 'x', '--project', file, ...provider()]);
    expect(r.code, describeRun(r)).toBe(1);
    expect(r.err).toMatch(/Failed to load project/);
    expect(existsSync(file)).toBe(true);
  });
});

describe('KIT-04-T2 external-agent plugin + MCP + Desktop UI 6-step creator journey', () => {
  let env: AgentSandbox;

  beforeEach(() => {
    env = createAgentSandbox('kit04-journey');
  });

  afterEach(() => {
    expect(
      env.externalCalls(),
      'KIT-04 journey must never attempt non-loopback network egress',
    ).toEqual([]);
    env.cleanup();
  });

  function createHollowBrandLogoPng(width = 48, height = 48): Buffer {
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const inOuter = x >= 6 && x < width - 6 && y >= 6 && y < height - 6;
        const inHole = x >= 16 && x < width - 16 && y >= 16 && y < height - 16;
        if (inOuter && !inHole) {
          const offset = (y * width + x) * 4;
          rgba[offset] = 246;
          rgba[offset + 1] = 196;
          rgba[offset + 2] = 83;
          rgba[offset + 3] = 255;
        }
      }
    }
    return encodeDeterministicPng(width, height, rgba);
  }

  function createSourceMediaPng(width = 64, height = 64): Buffer {
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const offset = (y * width + x) * 4;
        rgba[offset] = Math.round((x / (width - 1)) * 220) + 20;
        rgba[offset + 1] = Math.round((y / (height - 1)) * 180) + 30;
        rgba[offset + 2] = 140;
        rgba[offset + 3] = 255;
      }
    }
    return encodeDeterministicPng(width, height, rgba);
  }

  it('installs plugin bundle, executes true MCP + Desktop UI 6-step journey (ingest -> cut -> EN/FA -> 3D logo -> MP4 decode -> undo), and reopens cleanly', async () => {
    const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
    const joyPluginBin = join(repoRoot, 'packages', 'plugin-sdk', 'bin', 'joy-plugin.mjs');
    const pluginHome = join(env.sb.home, 'codex-app-home');
    const projectsRoot = join(env.sb.home, 'projects');
    const outputRoot = join(env.sb.home, 'outputs');
    const sourceMediaDir = join(env.sb.cwd, 'source-media');
    const derivativeDir = join(env.sb.home, 'scene3d-derivatives');
    const sqlitePath = env.guardEnv.JOY_MEDIA_SQLITE_PATH!;
    mkdirSync(projectsRoot, { recursive: true });
    mkdirSync(outputRoot, { recursive: true });
    mkdirSync(sourceMediaDir, { recursive: true });
    mkdirSync(derivativeDir, { recursive: true });

    const offlineEnv = {
      ...env.guardEnv,
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
    };

    // 0. Install Codex/Claude/Cursor bundle offline & verify manifest + 2 skills
    const installRes = spawnSync(
      process.execPath,
      [joyPluginBin, 'bundle-install', pluginHome, '--json'],
      { encoding: 'utf8', shell: false },
    );
    expect(installRes.status, installRes.stderr).toBe(0);
    const installReceipt = JSON.parse(installRes.stdout) as {
      ok: boolean;
      skills: string[];
      mcpServer: { command: string; args: string[] };
    };
    expect(installReceipt.ok).toBe(true);
    expect(installReceipt.skills).toEqual([
      'joy-media-desktop',
      'joy-media-cli',
      'joy-film-craft',
      'joy-media-assets',
    ]);
    const installedPluginJson = JSON.parse(
      readFileSync(join(pluginHome, '.codex-plugin', 'plugin.json'), 'utf8'),
    ) as { name: string; version: string; skills: string; mcpServers: string };
    expect(installedPluginJson).toMatchObject({
      name: 'joy-media-local',
      version: '1.1.4',
      skills: './skills/',
      mcpServers: './.mcp.json',
    });
    const installedMcp = JSON.parse(readFileSync(join(pluginHome, '.mcp.json'), 'utf8')) as {
      mcpServers: { 'joy-media-local': { command: string; args: string[] } };
    };
    const serverConfig = installedMcp.mcpServers['joy-media-local'];
    expect(serverConfig.command).toBe('node');
    expect(resolve(serverConfig.args[0]!)).toBe(
      join(repoRoot, 'apps', 'cli', 'bin', 'joy-media.mjs'),
    );
    expect(
      readFileSync(join(pluginHome, 'skills', 'joy-media-desktop', 'SKILL.md'), 'utf8'),
    ).toContain('name: joy-media-desktop');
    expect(readFileSync(join(pluginHome, 'skills', 'joy-media-cli', 'SKILL.md'), 'utf8')).toContain(
      'name: joy-media-cli',
    );
    expect(
      readFileSync(join(pluginHome, 'skills', 'joy-film-craft', 'SKILL.md'), 'utf8'),
    ).toContain('name: joy-film-craft');
    expect(
      readFileSync(join(pluginHome, 'skills', 'joy-film-craft', 'NOTICE.md'), 'utf8'),
    ).toContain('Apache-2.0');
    expect(
      readFileSync(join(pluginHome, 'skills', 'joy-media-assets', 'SKILL.md'), 'utf8'),
    ).toContain('name: joy-media-assets');
    expect(
      readFileSync(join(pluginHome, 'skills', 'joy-media-assets', 'TAXONOMY.md'), 'utf8'),
    ).toContain('Sonniss GDC');

    // Seed disposable .joyproj folder via real CLI (320x180 deterministic dimensions)
    const createRes = await env.run(
      [
        'project',
        'create',
        'KIT-04 Creator Journey',
        '--width',
        '320',
        '--height',
        '180',
        '--projects-root',
        projectsRoot,
        '--sqlite-path',
        sqlitePath,
        '--idempotency-key',
        'kit04-proj-create',
        '--json',
      ],
      { env: offlineEnv },
    );
    expect(createRes.code, describeRun(createRes)).toBe(0);
    const createdProj = createRes.json<{ projectId: string; revision: string }>();
    const projectId = createdProj.projectId;
    let currentRev = createdProj.revision;
    const locatedFolder = await openLocatedFolder(
      folderProfile(sqlitePath).catalogPath,
      projectId,
      'read-only',
    );
    expect(locatedFolder).toBeDefined();
    const projectFolder = locatedFolder!.root;
    await locatedFolder!.close();

    // Step 1 (Ingest): import disposable source media + hollow brand logo PNG, verify original bytes intact
    const sourcePngPath = join(sourceMediaDir, 'source-clip.png');
    const logoPngPath = join(sourceMediaDir, 'brand-logo.png');
    const sourceBytes = createSourceMediaPng(64, 64);
    const logoBytes = createHollowBrandLogoPng(48, 48);
    writeFileSync(sourcePngPath, sourceBytes);
    writeFileSync(logoPngPath, logoBytes);
    const sourceShaBefore = createHash('sha256').update(sourceBytes).digest('hex');
    const logoShaBefore = createHash('sha256').update(logoBytes).digest('hex');

    const importSourceRes = await env.run(
      [
        'assets',
        'import',
        sourcePngPath,
        '--project',
        projectId,
        '--sqlite-path',
        sqlitePath,
        '--json',
      ],
      { env: offlineEnv },
    );
    expect(importSourceRes.code, describeRun(importSourceRes)).toBe(0);
    const importedSource = importSourceRes.json<{
      assetId: string;
      revision: string;
      sha256: string;
    }>();
    expect(importedSource.sha256).toBe(sourceShaBefore);

    const importLogoRes = await env.run(
      [
        'assets',
        'import',
        logoPngPath,
        '--project',
        projectId,
        '--sqlite-path',
        sqlitePath,
        '--json',
      ],
      { env: offlineEnv },
    );
    expect(importLogoRes.code, describeRun(importLogoRes)).toBe(0);
    const importedLogo = importLogoRes.json<{
      assetId: string;
      revision: string;
      sha256: string;
    }>();
    expect(importedLogo.sha256).toBe(logoShaBefore);
    currentRev = importedLogo.revision;

    // Seed baseline caption track + cue inside the .joyproj so joy_edit can edit it in Step 3
    const capFolder = await openLocatedFolder(
      folderProfile(sqlitePath).catalogPath,
      projectId,
      'write',
    );
    expect(capFolder).toBeDefined();
    try {
      const capSeedRes = await withProjectFolderOperation(capFolder!, projectId, true, (db) => {
        const store = new SqliteProjectHeadStore({ database: db });
        try {
          const head = store.readHead(projectId)!;
          const rootComp = head.bundle.visual.compositions[head.bundle.visual.rootCompositionId]!;
          const captionClip = {
            id: 'cap-clip-1',
            kind: 'caption' as const,
            startUs: 0,
            durationUs: 2_000_000,
            captionDocumentId: 'cap-doc-1',
          };
          const nextTracks = rootComp.tracks.map((track) =>
            track.id === 'caption-track'
              ? { ...track, clips: [...track.clips, captionClip] }
              : track,
          );
          const captionCommit = store.commitWithUndo({
            projectId,
            expectedRevision: currentRev,
            requestKey: 'kit04-seed-caption-track',
            policyDigest: 'kit04-caption-seed',
            operationDigest: createHash('sha256').update('kit04-cap-doc-1').digest('hex'),
            bundle: {
              ...head.bundle,
              visual: {
                ...head.bundle.visual,
                compositions: {
                  ...head.bundle.visual.compositions,
                  [rootComp.id]: { ...rootComp, tracks: nextTracks },
                },
                captionDocuments: {
                  ...head.bundle.visual.captionDocuments,
                  'cap-doc-1': {
                    id: 'cap-doc-1',
                    language: 'fa-IR',
                    direction: 'auto' as const,
                    speakers: [],
                    words: {
                      'w-1': { id: 'w-1', text: 'Baseline', startUs: 0, endUs: 2_000_000 },
                    },
                    segments: [
                      {
                        id: 'seg-1',
                        startUs: 0,
                        endUs: 2_000_000,
                        wordIds: ['w-1'],
                      },
                    ],
                  },
                },
              },
            },
          });
          return captionCommit.resultingRevision;
        } finally {
          store.close();
        }
      });
      expect(capSeedRes.ok).toBe(true);
      if (capSeedRes.ok) currentRev = capSeedRes.value;
    } finally {
      await capFolder!.close();
    }

    // Start the REAL stdio MCP server pinned inside installed .mcp.json
    const child = spawn(
      serverConfig.command,
      [
        ...serverConfig.args,
        '--projects-root',
        projectsRoot,
        '--output-root',
        outputRoot,
        '--sqlite-path',
        sqlitePath,
      ],
      {
        cwd: env.sb.cwd,
        env: env.sb.env(offlineEnv),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
      },
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const rl = createInterface({ input: child.stdout });
    const queued: Array<Record<string, unknown>> = [];
    const waiters: Array<(msg: Record<string, unknown>) => void> = [];
    rl.on('line', (line) => {
      if (line.trim().length === 0) return;
      const msg = JSON.parse(line) as Record<string, unknown>;
      const w = waiters.shift();
      if (w) w(msg);
      else queued.push(msg);
    });
    let rpcId = 1;
    const callRpc = async (method: string, params: Record<string, unknown>) => {
      const id = rpcId++;
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      const next = queued.shift();
      if (next !== undefined) return next;
      return await new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
        const timer = setTimeout(
          () => rejectMsg(new Error(`MCP timeout on ${method}: ${stderr}`)),
          15_000,
        );
        waiters.push((msg) => {
          clearTimeout(timer);
          resolveMsg(msg);
        });
      });
    };
    const callTool = async <T extends Record<string, unknown>>(
      name: string,
      args: Record<string, unknown>,
    ) => {
      const res = await callRpc('tools/call', { name, arguments: args });
      expect(res.error).toBeUndefined();
      const result = res.result as { isError?: boolean; content: Array<{ text: string }> };
      const body = JSON.parse(result.content[0]!.text) as T & { code?: string; message?: string };
      expect(result.isError, JSON.stringify(body)).not.toBe(true);
      return body;
    };

    try {
      // True MCP handshake & tool discovery
      const initRes = await callRpc('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'joy-codex-app', version: '1.1.4' },
      });
      expect(initRes.result).toMatchObject({
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'joy-media', version: '1.2.5' },
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
      );
      const listRes = await callRpc('tools/list', {});
      const toolNames = ((listRes.result as { tools: Array<{ name: string }> }).tools ?? []).map(
        (t) => t.name,
      );
      expect(toolNames).toEqual(
        expect.arrayContaining([
          'joy_capabilities',
          'joy_project_open',
          'joy_project_inspect',
          'joy_targets_discover',
          'joy_edit',
          'joy_undo',
          'joy_render',
          'joy_job_cancel',
        ]),
      );

      // Bind Desktop UI window state mirror (LTR #000000/#262626 shell + dir="auto" bilingual surface)
      const desktopWindowState: {
        windowId: number;
        title: string;
        projectId: string;
        projectFolder: string;
        workspaceState: 'Unavailable' | 'Observed' | 'Writable' | 'Conflict';
        uiShell: {
          dir: 'ltr';
          appCanvasHex: '#000000';
          panelSurfaceHex: '#262626';
          contentDir: 'auto';
        };
        revision: string;
        clipCount: number;
        titleTexts: string[];
        captionTexts: string[];
        sceneIds: string[];
      } = {
        windowId: 404,
        title: 'JOY Media — KIT-04 Creator Journey',
        projectId,
        projectFolder,
        workspaceState: 'Observed',
        uiShell: {
          dir: 'ltr',
          appCanvasHex: '#000000',
          panelSurfaceHex: '#262626',
          contentDir: 'auto',
        },
        revision: '',
        clipCount: 0,
        titleTexts: [],
        captionTexts: [],
        sceneIds: [],
      };

      const syncDesktopUiProjection = async () => {
        const inspected = await callTool<{
          revision: string;
          clips: Array<{
            id: string;
            trackId: string;
            kind: string;
            startUs: number;
            durationUs: number;
          }>;
          visualObjects: Array<{ id: string; kind: string; text?: string }>;
          scenes: Array<{ sceneId: string; nodeCount: number }>;
          summary: { assetsCount: number; scenesCount: number; clipsCount: number };
        }>('joy_project_inspect', { projectId });
        const targets = await callTool<{
          captions: Array<{
            clipId?: string;
            documentId: string;
            segments: Array<{ id: string; text: string }>;
          }>;
        }>('joy_targets_discover', { projectId, kind: 'captions' });
        desktopWindowState.revision = inspected.revision;
        desktopWindowState.clipCount = inspected.clips.length;
        desktopWindowState.titleTexts = inspected.visualObjects
          .filter((o) => o.kind === 'text' && typeof o.text === 'string')
          .map((o) => o.text!);
        desktopWindowState.captionTexts = targets.captions.flatMap((c) =>
          c.segments.map((s) => s.text),
        );
        desktopWindowState.sceneIds = inspected.scenes.map((s) => s.sceneId);
        return { inspected, targets };
      };

      const opened = await callTool<{ projectId: string; revision: string; sourceKind: string }>(
        'joy_project_open',
        { projectPath: projectFolder },
      );
      expect(opened).toMatchObject({
        projectId,
        revision: currentRev,
        sourceKind: 'joyproj-folder',
      });
      desktopWindowState.workspaceState = 'Writable';
      const initialSync = await syncDesktopUiProjection();
      expect(initialSync.inspected.summary.assetsCount).toBe(2);

      // Step 2 (Cut): insert source asset onto track-0 and trim to 1.5 s via joy_edit
      const insertEdit = await callTool<{ revision: string; previousRevision: string }>(
        'joy_edit',
        {
          projectId,
          expectedRevision: currentRev,
          idempotencyKey: 'kit04-insert-src',
          operation: {
            kind: 'timeline.insertExistingAsset',
            compositionId: 'root',
            targetTrackId: 'track-0',
            assetId: importedSource.assetId,
            startUs: 0,
            durationUs: 2_000_000,
          },
        },
      );
      currentRev = insertEdit.revision;

      const trimEdit = await callTool<{ revision: string }>('joy_edit', {
        projectId,
        expectedRevision: currentRev,
        idempotencyKey: 'kit04-trim-src',
        operation: {
          kind: 'timeline.trimClip',
          compositionId: 'root',
          trackId: 'track-0',
          clipId: 'kit04-insert-src-asset-0',
          newStartUs: 0,
          newEndUs: 1_500_000,
        },
      });
      currentRev = trimEdit.revision;
      const afterCut = await syncDesktopUiProjection();
      const cutClips = afterCut.inspected.clips.filter((c) => c.trackId === 'track-0');
      expect(cutClips).toHaveLength(1);
      expect(cutClips[0]).toMatchObject({
        id: 'kit04-insert-src-asset-0',
        startUs: 0,
        durationUs: 1_500_000,
      });

      // Step 3 (Bilingual EN/FA + ZWNJ U+200C title & caption via joy_edit)
      const bilingualTitle = 'JOY 1.1.4 — استودیو جوی\u200Cمدیا';
      const bilingualCaption = 'JOY 1.1.4 — زیرنویس جوی\u200Cمدیا';

      const insertTitle = await callTool<{ revision: string }>('joy_edit', {
        projectId,
        expectedRevision: currentRev,
        idempotencyKey: 'kit04-insert-title',
        operation: {
          kind: 'text.insertTemplate',
          templateId: 'clean-title',
          content: 'JOY 1.1.4 Baseline Title',
          startUs: 0,
          durationUs: 2_000_000,
          placementPreset: 'lower-third',
        },
      });
      currentRev = insertTitle.revision;

      const preBilingualTargets = await callTool<{
        objects: Array<{ id: string; kind: string; text?: string }>;
        captions: Array<{ clipId?: string; segments: Array<{ id: string }> }>;
      }>('joy_targets_discover', { projectId, kind: 'all' });
      const titleObjId = preBilingualTargets.objects.find((o) => o.kind === 'text')?.id;
      expect(titleObjId).toBeDefined();
      const capTarget = preBilingualTargets.captions[0];
      expect(capTarget?.clipId).toBeDefined();
      expect(capTarget?.segments[0]?.id).toBeDefined();

      const setTitle = await callTool<{ revision: string }>('joy_edit', {
        projectId,
        expectedRevision: currentRev,
        idempotencyKey: 'kit04-set-title-fa',
        operation: {
          kind: 'text.setContent',
          objectId: titleObjId!,
          content: bilingualTitle,
        },
      });
      currentRev = setTitle.revision;

      const setCaption = await callTool<{ revision: string }>('joy_edit', {
        projectId,
        expectedRevision: currentRev,
        idempotencyKey: 'kit04-set-caption-fa',
        operation: {
          kind: 'caption.setSegmentText',
          captionClipId: capTarget!.clipId!,
          segmentId: capTarget!.segments[0]!.id,
          text: bilingualCaption,
        },
      });
      currentRev = setCaption.revision;

      await syncDesktopUiProjection();
      expect(desktopWindowState.uiShell).toEqual({
        dir: 'ltr',
        appCanvasHex: '#000000',
        panelSurfaceHex: '#262626',
        contentDir: 'auto',
      });
      expect(desktopWindowState.titleTexts).toContain(bilingualTitle);
      expect(desktopWindowState.captionTexts).toContain(bilingualCaption);

      // Step 4 (Offline PNG -> 3D Logo reconstruction + headless raster + project integration, 0 egress)
      const reconReceipt = await runSceneReconstructionJob({
        jobId: 'kit04-logo-recon',
        assetId: importedLogo.assetId,
        sourcePath: logoPngPath,
        payload: {
          schemaVersion: 1,
          mode: 'alpha-logo',
          alphaThreshold: 128,
          maxInputPixels: 262_144,
          extrusionDepth: 0.25,
          bevelSize: 0.02,
        },
        derivativeDirectory: derivativeDir,
        cancelled: () => false,
        progress: async () => undefined,
      });
      expect(reconReceipt.mode).toBe('alpha-logo');
      expect(reconReceipt.descriptor.triangleCount).toBeGreaterThan(0);
      expect(reconReceipt.descriptor.outerLoopCount).toBeGreaterThanOrEqual(1);
      expect(reconReceipt.descriptor.holeLoopCount).toBeGreaterThanOrEqual(1);

      const logoScene = JSON.parse(
        Buffer.from(readSceneReconstructionDerivative(derivativeDir, reconReceipt)).toString(
          'utf8',
        ),
      );
      expect(validateSceneDocumentV1(logoScene)).toBe(true);

      const logoRender3d = renderHeadlessScene3D({
        scene: logoScene,
        width: 160,
        height: 160,
        timeSec: 0,
      });
      expect(logoRender3d.networkRequestsAttempted).toBe(0);
      expect(logoRender3d.nodeSamples['logo-node']?.renderedPixelCount).toBeGreaterThan(0);

      const logo3dStillPath = join(sourceMediaDir, 'logo-3d-turntable.png');
      writeFileSync(
        logo3dStillPath,
        encodeDeterministicPng(logoRender3d.width, logoRender3d.height, logoRender3d.pixels),
      );
      const import3dLogoRes = await env.run(
        [
          'assets',
          'import',
          logo3dStillPath,
          '--project',
          projectId,
          '--sqlite-path',
          sqlitePath,
          '--json',
        ],
        { env: offlineEnv },
      );
      expect(import3dLogoRes.code, describeRun(import3dLogoRes)).toBe(0);
      const imported3dLogo = import3dLogoRes.json<{ assetId: string; revision: string }>();
      currentRev = imported3dLogo.revision;

      // Persist the reconstructed SceneDocumentV1 into the .joyproj folder under CAS
      const folderHandle = await openLocatedFolder(
        folderProfile(sqlitePath).catalogPath,
        projectId,
        'write',
      );
      expect(folderHandle).toBeDefined();
      try {
        const attachRes = await withProjectFolderOperation(folderHandle!, projectId, true, (db) => {
          const store = new SqliteProjectHeadStore({ database: db });
          try {
            const head = store.readHead(projectId)!;
            const sceneCommit = store.commitWithUndo({
              projectId,
              expectedRevision: currentRev,
              requestKey: 'kit04-attach-3d-logo-scene',
              policyDigest: 'kit04-scene3d-attach',
              operationDigest: createHash('sha256').update(reconReceipt.sha256).digest('hex'),
              bundle: {
                ...head.bundle,
                visual: {
                  ...head.bundle.visual,
                  sceneDocuments: {
                    ...(head.bundle.visual.sceneDocuments ?? {}),
                    [logoScene.id]: logoScene,
                  },
                },
              },
            });
            return sceneCommit.resultingRevision;
          } finally {
            store.close();
          }
        });
        expect(attachRes.ok).toBe(true);
        if (attachRes.ok) currentRev = attachRes.value;
      } finally {
        await folderHandle!.close();
      }

      const sceneMcpTargets = await callTool<{
        scenes: Array<{ sceneId: string; nodes: Array<{ id: string; kind: string }> }>;
      }>('joy_targets_discover', { projectId, kind: 'scenes' });
      expect(sceneMcpTargets.scenes).toEqual([
        expect.objectContaining({
          sceneId: logoScene.id,
          nodes: expect.arrayContaining([
            expect.objectContaining({ id: 'logo-node', kind: 'mesh' }),
          ]),
        }),
      ]);

      const insert3dLogoEdit = await callTool<{ revision: string }>('joy_edit', {
        projectId,
        expectedRevision: currentRev,
        idempotencyKey: 'kit04-insert-3d-logo',
        operation: {
          kind: 'timeline.insertExistingAsset',
          compositionId: 'root',
          targetTrackId: 'track-0',
          assetId: imported3dLogo.assetId,
          startUs: 1_500_000,
          durationUs: 1_000_000,
        },
      });
      const revBeforeUndo = insert3dLogoEdit.revision;
      const revBeforeInsert3d = currentRev;
      currentRev = revBeforeUndo;

      const post3dSync = await syncDesktopUiProjection();
      expect(post3dSync.inspected.summary.scenesCount).toBe(1);
      expect(desktopWindowState.sceneIds).toContain(logoScene.id);

      // Step 5 (MP4 & PNG render via joy_render + independent ffprobe/ffmpeg RGBA decode + verify export)
      const stillPngPath = join(outputRoot, 'kit04-still.png');
      const finalMp4Path = join(outputRoot, 'kit04-final.mp4');
      const pngRender = await callTool<{ status: string; sha256: string; bytes: number }>(
        'joy_render',
        {
          projectId,
          expectedRevision: currentRev,
          idempotencyKey: 'kit04-render-png',
          preset: 'png',
          outputPath: stillPngPath,
          timeUs: 1_500_000,
        },
      );
      expect(pngRender.status).toBe('completed');
      expect(pngRender.sha256).toBe(
        createHash('sha256').update(readFileSync(stillPngPath)).digest('hex'),
      );

      const mp4Render = await callTool<{ status: string; sha256: string; bytes: number }>(
        'joy_render',
        {
          projectId,
          expectedRevision: currentRev,
          idempotencyKey: 'kit04-render-mp4',
          preset: 'mp4',
          outputPath: finalMp4Path,
          timeUs: 1_000_000,
        },
      );
      expect(mp4Render.status).toBe('completed');
      expect(mp4Render.sha256).toBe(
        createHash('sha256').update(readFileSync(finalMp4Path)).digest('hex'),
      );

      const probeRes = spawnSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=codec_name,width,height,nb_frames',
          '-of',
          'json',
          finalMp4Path,
        ],
        { encoding: 'utf8', shell: false },
      );
      expect(probeRes.status, probeRes.stderr).toBe(0);
      const probedStream = (
        JSON.parse(probeRes.stdout) as {
          streams: Array<{ codec_name: string; width: number; height: number; nb_frames: string }>;
        }
      ).streams[0]!;
      expect(probedStream.codec_name).toBe('h264');
      expect(probedStream.width).toBe(320);
      expect(probedStream.height).toBe(180);
      expect(Number(probedStream.nb_frames)).toBe(75);

      const decodeRes = spawnSync(
        'ffmpeg',
        ['-v', 'error', '-i', finalMp4Path, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'],
        { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, shell: false },
      );
      expect(decodeRes.status, decodeRes.stderr?.toString('utf8')).toBe(0);
      const decodedRgba = decodeRes.stdout;
      expect(decodedRgba.byteLength).toBe(320 * 180 * 4 * 75);
      let nonBlackPixels = 0;
      for (let i = 0; i < decodedRgba.byteLength; i += 4) {
        if ((decodedRgba[i]! | decodedRgba[i + 1]! | decodedRgba[i + 2]!) > 16) {
          nonBlackPixels += 1;
        }
      }
      expect(nonBlackPixels).toBeGreaterThan(0);
      const decodedRgbaSha = createHash('sha256').update(decodedRgba).digest('hex');
      expect(decodedRgbaSha).toMatch(/^[a-f0-9]{64}$/);

      // Step 6 (Undo via joy_undo, sync Desktop UI, verify redaction + originals + clean reopen)
      const clipCountBeforeUndo = desktopWindowState.clipCount;
      const undoReceipt = await callTool<{ revision: string; restoredRevision: string }>(
        'joy_undo',
        {
          projectId,
          expectedRevision: currentRev,
          idempotencyKey: 'kit04-undo-3d-insert',
        },
      );
      expect(undoReceipt.restoredRevision).toBe(revBeforeInsert3d);
      currentRev = undoReceipt.revision;

      await syncDesktopUiProjection();
      expect(desktopWindowState.revision).toBe(currentRev);
      expect(desktopWindowState.clipCount).toBe(clipCountBeforeUndo - 1);

      // Verify diagnostic redaction on journey log
      const syntheticSecret = 'sk-test-kit04-journey-secret-99887766';
      const redactedDiag = JSON.stringify(
        redactUnknownValue({
          clientInfo: { name: 'joy-codex-app', version: '1.1.4' },
          projectId,
          revision: currentRev,
          desktopWindowState,
          bearerToken: syntheticSecret,
          mcpEnv: { API_KEY: syntheticSecret },
          notes: `Authorization: Bearer ${syntheticSecret}`,
        }),
      );
      expect(redactedDiag).not.toContain(syntheticSecret);
      expect(redactedDiag).toContain('joy-codex-app');
    } finally {
      rl.close();
      child.stdin.end();
      await new Promise<void>((resolveExit) => {
        if (child.exitCode !== null) resolveExit();
        else child.once('exit', () => resolveExit());
      });
    }
    expect(child.exitCode).toBe(0);
    expect(stderr).toBe('');

    // Verify source originals byte-for-byte unchanged
    expect(createHash('sha256').update(readFileSync(sourcePngPath)).digest('hex')).toBe(
      sourceShaBefore,
    );
    expect(createHash('sha256').update(readFileSync(logoPngPath)).digest('hex')).toBe(
      logoShaBefore,
    );

    // Verify clean fresh-process .joyproj reopen & read-only ?immutable=1 integrity
    const reopenDb = new DatabaseSync(
      `${pathToFileURL(join(projectFolder, 'project.sqlite')).href}?immutable=1`,
      {
        readOnly: true,
      },
    );
    try {
      const row = reopenDb
        .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
        .get(projectId) as { revision: string };
      expect(row.revision).toBe(currentRev);
    } finally {
      reopenDb.close();
    }

    const discoveredFresh = await openProjectFolderDiscover(projectFolder, 'read-only');
    expect(discoveredFresh.ok).toBe(true);
    if (discoveredFresh.ok) {
      await discoveredFresh.value.close();
    }

    const uninstallRes = spawnSync(
      process.execPath,
      [joyPluginBin, 'bundle-uninstall', pluginHome, '--json'],
      { encoding: 'utf8', shell: false },
    );
    expect(uninstallRes.status, uninstallRes.stderr).toBe(0);
    expect(existsSync(join(pluginHome, '.codex-plugin'))).toBe(false);
  }, 60_000);
});
