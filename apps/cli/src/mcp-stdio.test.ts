import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createJoyEditorOperationDescriptor,
  listJoyEditorOperations,
  listJoyPreparedCliOperations,
  type JoyEditorOperationDescriptor,
  type JoyEditorOperationDescriptorContract,
} from '@joy-media/agent-tools';
import { EMPTY_ARTIFACT_STORE } from '@joy-media/commands';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import * as stockProviders from '@joy-media/project-persistence/stock-providers';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  EMPTY_WORKFLOW_GRAPH,
} from '@joy-media/project-schema';
import type { CliFlags } from './cli.js';
import { handleOperationsCommand } from './commands/operations-cmd.js';
import { handleStockCommand } from './commands/stock-cmd.js';
import * as stockProjectImport from './commands/stock-project-import.js';
import {
  createNodeJoyMcpAdapter,
  MCP_MAX_LINE_BYTES,
  MCP_PROTOCOL_VERSION,
  serveMcp,
} from './mcp-stdio.js';
import { withStructuredCliOutput } from './utils/logger.js';

const frame = (value: unknown): string => `${JSON.stringify(value)}\n`;
const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  },
};
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir() {
  const root = mkdtempSync(join(tmpdir(), 'joy-mcp-stdio-unit-'));
  tempDirs.push(root);
  return root;
}

function session(root = makeTempDir()) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (chunk: Buffer) => {
    text += chunk.toString('utf8');
  });
  const done = serveMcp(input, output, {
    sqlitePath: join(root, 'profile.sqlite'),
    allowedProjectRoots: [join(root, 'projects')],
    allowedOutputRoots: [join(root, 'outputs')],
  });
  return {
    input,
    done,
    rawText: () => text,
    responses: () =>
      text
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  };
}

describe('local MCP stdio handshake', () => {
  it('handles fragmented and coalesced frames and lists typed JOY MCP tools', async () => {
    const s = session();
    const wire =
      frame(initialize) +
      frame(initialized) +
      frame({ jsonrpc: '2.0', id: 'ping', method: 'ping' }) +
      frame({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) +
      frame({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'shell' } });
    s.input.write(Buffer.from(wire).subarray(0, 13));
    s.input.end(Buffer.from(wire).subarray(13));
    await s.done;
    const responses = s.responses();
    expect(responses[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'joy-media', version: '1.2.5' },
      },
    });
    expect(responses[1]).toEqual({ jsonrpc: '2.0', id: 'ping', result: {} });
    expect(responses[2].result.tools.map((t: { name: string }) => t.name)).toEqual([
      'joy_capabilities',
      'joy_project_open',
      'joy_project_inspect',
      'joy_targets_discover',
      'joy_edit',
      'joy_undo',
      'joy_render',
      'joy_job_cancel',
      'joy_list_operations',
      'joy_scene_write_html',
      'joy_scene_inspect_frame',
      'joy_bridges_status',
      'joy_generation_models',
      'joy_generation_submit',
      'joy_generation_status',
    ]);
    expect(responses[3]).toEqual({
      jsonrpc: '2.0',
      id: 4,
      error: { code: -32602, message: 'Unknown tool', data: { code: 'MCP_INVALID_ARGUMENTS' } },
    });
  });

  it('enforces initialization state and rejects unsupported protocolVersion fail-closed', async () => {
    const s = session();
    s.input.end(
      frame({ jsonrpc: '2.0', id: 0, method: 'tools/list' }) +
        frame({
          ...initialize,
          id: 10,
          params: { ...initialize.params, protocolVersion: 'unknown' },
        }) +
        frame({ jsonrpc: '2.0', id: 2, method: 'ping' }) +
        frame({
          ...initialize,
          id: 1,
          params: { ...initialize.params, protocolVersion: '2024-11-05' },
        }) +
        frame(initialized) +
        frame({ ...initialize, id: 3 }) +
        frame({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
    );
    await s.done;
    const responses = s.responses();
    expect(responses.map((r) => r.error?.code ?? r.result?.protocolVersion ?? 'ok')).toEqual([
      -32002,
      -32602,
      -32002,
      '2024-11-05',
      -32600,
      'ok',
    ]);
    expect(responses[5].result.tools.map((tool: { name: string }) => tool.name)).toContain(
      'joy_list_operations',
    );
  });

  it('supports Content-Length framing matching request framing on reply', async () => {
    const s = session();
    const cl = (obj: unknown) => {
      const body = JSON.stringify(obj);
      return `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
    };
    s.input.end(cl(initialize) + cl(initialized) + cl({ jsonrpc: '2.0', id: 9, method: 'ping' }));
    await s.done;
    const raw = s.rawText();
    expect(raw).toContain('Content-Length:');
    expect(raw).toContain('"protocolVersion":"2025-03-26"');
    expect(raw).toContain('"id":9,"result":{}');
  });

  it('returns only static registry metadata and refuses project or execution inputs', async () => {
    const s = session();
    const call = (id: number, params: unknown) =>
      frame({ jsonrpc: '2.0', id, method: 'tools/call', params });
    s.input.end(
      frame(initialize) +
        frame(initialized) +
        call(2, { name: 'joy_list_operations', arguments: {} }) +
        call(3, { name: 'joy_list_operations' }) +
        call(4, { name: 'joy_list_operations', arguments: { project: 'synthetic' } }) +
        call(5, { name: 'joy_list_operations', arguments: [] }) +
        call(6, { name: 'joy_list_operations', arguments: null }) +
        call(7, { name: 'joy_list_operations', arguments: {}, extra: true }) +
        call(8, { name: 'timeline.trimClip', arguments: {} }) +
        call(9, { name: 'timeline.setTrackLabelColor', arguments: {} }),
    );
    await s.done;
    const responses = s.responses();
    const result = JSON.parse(responses[1].result.content[0].text);
    expect(result).toMatchObject({
      authority: 'static-editor-operation-registry',
      mcpExecution: 'not-supported',
      operations: listJoyEditorOperations().map(({ kind, domain, description, evidence }) => ({
        id: kind,
        domain,
        description,
        registryEvidenceStatus: evidence.status,
        mcpExecution: 'not-supported',
      })),
    });
    expect(result.operations.length).toBeGreaterThan(0);
    expect(responses[2].result).toEqual(responses[1].result);
    expect(responses.slice(3).map((response) => response.error.code)).toEqual([
      -32602, -32602, -32602, -32602, -32602, -32602,
    ]);
  });

  it('reports shared CLI and Studio discovery metadata without offering MCP execution', async () => {
    const s = session();
    s.input.end(
      frame(initialize) +
        frame(initialized) +
        frame({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'joy_list_operations', arguments: {} },
        }),
    );
    await s.done;

    const result = JSON.parse(s.responses()[1].result.content[0].text) as {
      descriptorSchemaVersion: number;
      availabilityScope: string;
      mcpExecution: string;
      operations: Array<
        Pick<JoyEditorOperationDescriptor, 'id' | 'availability' | 'preparedCli'> & {
          mcpExecution: string;
        }
      >;
      nativeOnlyCli: Array<
        JoyEditorOperationDescriptorContract['nativeOnlyCli'][number] & { mcpExecution: string }
      >;
    };
    const descriptor = createJoyEditorOperationDescriptor();
    let cliOutput: unknown;
    const cliCode = await withStructuredCliOutput(
      {
        emit: (value) => {
          cliOutput = value;
        },
        diagnostics: false,
      },
      () => handleOperationsCommand([], { json: true } as CliFlags),
    );
    expect(cliCode).toBe(0);
    expect(cliOutput).toEqual(descriptor);
    expect(result.descriptorSchemaVersion).toBe(descriptor.schemaVersion);
    expect(result.availabilityScope).toBe('static-descriptor');
    expect(result.mcpExecution).toBe('not-supported');
    expect(result.operations).toHaveLength(descriptor.operations.length);
    for (const operation of descriptor.operations) {
      const discovered = result.operations.find(({ id }) => id === operation.id);
      expect(discovered?.availability).toEqual(operation.availability);
      expect(discovered?.preparedCli).toEqual(operation.preparedCli);
      expect(discovered?.mcpExecution).toBe('not-supported');
    }
    expect(result.nativeOnlyCli).toEqual(
      descriptor.nativeOnlyCli.map((route) => ({ ...route, mcpExecution: 'not-supported' })),
    );

    const routes = [...result.operations, ...result.nativeOnlyCli];
    const studioIds = routes
      .filter(({ preparedCli }) => preparedCli?.terminalStudio === 'listed')
      .map(({ id }) => id)
      .sort();
    expect(studioIds).toEqual(
      listJoyPreparedCliOperations()
        .map(({ id }) => id)
        .sort(),
    );
    expect(result.operations.find(({ id }) => id === 'text.setContent')).toMatchObject({
      availability: { deterministicCli: 'prepared-native' },
      preparedCli: { terminalStudio: 'listed' },
      mcpExecution: 'not-supported',
    });
    expect(result.operations.find(({ id }) => id === 'caption.setTemplate')).toMatchObject({
      availability: { deterministicCli: 'not-supported' },
      mcpExecution: 'not-supported',
    });
    expect(
      result.operations.find(({ id }) => id === 'caption.setTemplate')?.preparedCli,
    ).toBeUndefined();
    expect(
      result.nativeOnlyCli.find(({ id }) => id === 'timeline.setTrackLabelColor'),
    ).toMatchObject({
      preparedCli: { terminalStudio: 'not-listed' },
      mcpExecution: 'not-supported',
    });
  });

  it('rejects malformed messages and never answers valid unknown notifications', async () => {
    const s = session();
    s.input.end(
      'not-json\n[]\n' +
        frame({ jsonrpc: '2.0', method: 'unknown' }) +
        frame({ jsonrpc: '2.0', id: null, method: 'ping' }) +
        '{',
    );
    await s.done;
    expect(s.responses().map((r) => r.error.code)).toEqual([-32700, -32600, -32600, -32700]);
  });

  it('bounds message bytes across chunks with MCP_MESSAGE_TOO_LARGE error', async () => {
    const s = session();
    s.input.write(Buffer.alloc(MCP_MAX_LINE_BYTES, 32));
    s.input.end(Buffer.concat([Buffer.from('x\n'), Buffer.from(frame(initialize))]));
    await s.done;
    expect(s.responses()[0]).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32600, data: { code: 'MCP_MESSAGE_TOO_LARGE' } },
    });
  });

  it('rejects invalid UTF-8 without echoing input', async () => {
    const s = session();
    s.input.end(Buffer.from([0xff, 10]));
    await s.done;
    expect(s.responses()).toEqual([
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
    ]);
  });
});

const STOCK_ID = 'pexels:image:10930';
const STOCK_JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const STOCK_MEDIA_URL = 'https://images.pexels.com/photos/10930/fixture.jpg';
const STOCK_PHOTO = {
  id: 10930,
  alt: 'Test landscape',
  photographer: 'Test photographer',
  width: 640,
  height: 480,
  src: { large2x: STOCK_MEDIA_URL, medium: STOCK_MEDIA_URL },
};

function stockFixture() {
  const root = makeTempDir();
  const sqlitePath = join(root, 'profile.sqlite');
  const projectId = 'mcp-stock-fixture';
  const base = createEmptyEditorProject({
    projectId,
    title: 'Stock fixture',
    now: '2026-01-01T00:00:00Z',
    width: 640,
    height: 480,
    fps: 30,
  });
  const bundle = {
    ...base,
    graph: EMPTY_WORKFLOW_GRAPH,
    artifacts: EMPTY_ARTIFACT_STORE,
    lookInstances: emptyLookInstancesDocument(projectId),
  };
  const store = new SqliteProjectHeadStore(sqlitePath);
  const revision = store.commit({
    projectId,
    expectedRevision: null,
    requestKey: 'seed-stock-fixture',
    policyDigest: 'fixture',
    operationDigest: 'seed',
    bundle,
  }).resultingRevision;
  store.close();

  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.href === STOCK_MEDIA_URL) {
      return new Response(STOCK_JPEG, { headers: { 'content-type': 'image/jpeg' } });
    }
    if (url.origin === 'https://api.pexels.com' && url.pathname === '/v1/search') {
      return Response.json({ photos: [STOCK_PHOTO] });
    }
    if (url.href === 'https://api.pexels.com/v1/photos/10930') {
      return Response.json(STOCK_PHOTO);
    }
    throw new Error('Unexpected request in the offline stock fixture.');
  });
  const fetchOptions = {
    fetchImpl,
    env: { PEXELS_API_KEY: 'offline-fixture-key' },
    storePath: join(root, 'stock-providers.json'),
  };
  const { downloadStockAssetToLibrary, searchStockAssets } = stockProviders;
  const download = vi
    .spyOn(stockProviders, 'downloadStockAssetToLibrary')
    .mockImplementation((input) => downloadStockAssetToLibrary(input, fetchOptions));
  vi.spyOn(stockProviders, 'searchStockAssets').mockImplementation((input) =>
    searchStockAssets(input, fetchOptions),
  );
  vi.stubEnv('JOY_MEDIA_ASSET_LIBRARY', join(root, 'library'));

  function readHead() {
    const reader = new SqliteProjectHeadStore(sqlitePath);
    try {
      return reader.readHead(projectId)!;
    } finally {
      reader.close();
    }
  }

  return {
    root,
    sqlitePath,
    projectId,
    revision,
    bundle,
    readHead,
    download,
    fetchImpl,
    edit: {
      projectId,
      expectedRevision: revision,
      idempotencyKey: 'place-stock',
      operation: {
        kind: 'stock.importAndPlace',
        stockId: STOCK_ID,
        trackId: 'track-0',
        startUs: 1_000_000,
        durationUs: 2_000_000,
      },
    },
  };
}

async function callTools(
  root: string,
  ...calls: ReadonlyArray<readonly [name: string, args: object]>
) {
  const s = session(root);
  s.input.end(
    frame(initialize) +
      frame(initialized) +
      calls
        .map(([name, args], index) =>
          frame({
            jsonrpc: '2.0',
            id: index + 2,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        )
        .join(''),
  );
  await s.done;
  const replies = s.responses();
  return calls.map((_, index) => {
    const reply = replies.find((response) => response.id === index + 2);
    return reply.error ?? JSON.parse(reply.result.content[0].text);
  });
}

describe('MCP stock discovery and placement', () => {
  it('validates stock and project discovery as separate schema branches before provider access', async () => {
    const f = stockFixture();
    const stockProps = [
      { query: 'landscape' },
      { mediaKind: 'image' },
      { provider: 'pexels' },
      { page: 1 },
    ];
    const [stock, project, ...invalid] = await callTools(
      f.root,
      [
        'joy_targets_discover',
        { kind: 'stock', query: 'landscape', mediaKind: 'image', provider: 'pexels' },
      ],
      ['joy_targets_discover', { kind: 'tracks', projectId: f.projectId, offset: 0 }],
      ['joy_targets_discover', { kind: 'stock', query: 'landscape', offset: 0 }],
      ['joy_targets_discover', { kind: 'stock' }],
      ...stockProps.map(
        (props) =>
          ['joy_targets_discover', { kind: 'tracks', projectId: f.projectId, ...props }] as const,
      ),
    );
    for (const result of invalid) {
      expect(result).toMatchObject({ code: -32602, data: { code: 'MCP_INVALID_ARGUMENTS' } });
    }
    expect(stock).toMatchObject({ ok: true, kind: 'stock', items: [{ id: STOCK_ID }] });
    expect(project).toMatchObject({ ok: true, kind: 'tracks' });
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid stock edit arguments before accessing the provider', async () => {
    const f = stockFixture();
    const [invalidDuration, invalidId, missingStockId] = await callTools(
      f.root,
      ['joy_edit', { ...f.edit, operation: { ...f.edit.operation, durationUs: 0 } }],
      ['joy_edit', { ...f.edit, operation: { ...f.edit.operation, stockId: 'invalid' } }],
      ['joy_edit', { ...f.edit, operation: { kind: 'stock.importAndPlace' } }],
    );
    for (const invalid of [invalidDuration, missingStockId, invalidId]) {
      expect(invalid).toMatchObject({
        code: -32602,
        data: { code: 'OPERATION_VALIDATION_FAILED' },
      });
    }
    expect(f.download).not.toHaveBeenCalled();
    expect(f.readHead().revision).toBe(f.revision);
  });

  it('stages the original, places one clip, and persists the receipt for replay and conflicts', async () => {
    const f = stockFixture();
    const [receipt] = await callTools(f.root, ['joy_edit', f.edit]);
    expect(receipt).toMatchObject({
      ok: true,
      projectId: f.projectId,
      previousRevision: f.revision,
      operationKind: 'stock.importAndPlace',
      assetId: expect.stringMatching(/^joylib-[a-f0-9]{64}$/),
      clipId: expect.any(String),
      trackId: 'track-0',
      replayed: false,
    });
    expect(receipt.revision).not.toBe(f.revision);
    expect(readFileSync(join(f.root, 'media', 'originals', `${receipt.sourceSha256}.bin`))).toEqual(
      STOCK_JPEG,
    );
    const db = new DatabaseSync(f.sqlitePath, { readOnly: true });
    try {
      const row = db
        .prepare(
          "SELECT receipt_json FROM mcp_operation_receipts WHERE tool_name = 'joy_edit' AND idempotency_key = ?",
        )
        .get(f.edit.idempotencyKey);
      const { ok, ...persisted } = receipt;
      expect(JSON.parse(String(row?.receipt_json))).toEqual(persisted);
      expect(db.prepare('SELECT asset_id FROM local_assets').all()).toEqual([
        { asset_id: receipt.assetId },
      ]);
    } finally {
      db.close();
    }
    const [replay, conflict, stale] = await callTools(
      f.root,
      ['joy_edit', f.edit],
      ['joy_edit', { ...f.edit, operation: { ...f.edit.operation, startUs: 3_000_000 } }],
      ['joy_edit', { ...f.edit, idempotencyKey: 'stale-place-stock' }],
    );
    expect(replay).toEqual({ ...receipt, replayed: true });
    expect(conflict).toMatchObject({ ok: false, code: 'IDEMPOTENCY_CONFLICT' });
    expect(stale).toMatchObject({
      ok: false,
      code: 'REVISION_CONFLICT',
      expectedRevision: f.revision,
      actualRevision: receipt.revision,
    });
    expect(f.download).toHaveBeenCalledTimes(1);
    const head = f.readHead();
    expect(head.revision).toBe(receipt.revision);
    expect(head.bundle.visual.assets[receipt.assetId]).toMatchObject({
      id: receipt.assetId,
      sha256: receipt.sourceSha256,
    });
    expect(head.bundle.timeline.compositions.root?.tracks[0]?.clips).toEqual([
      expect.objectContaining({ id: receipt.clipId, startUs: 1_000_000, durationUs: 2_000_000 }),
    ]);
  });

  it.each(['media', 'originals'])(
    'rejects a linked %s directory during project staging',
    async (leaf) => {
      const f = stockFixture();
      const outside = makeTempDir();
      const media = join(f.root, 'media');
      if (leaf === 'originals') mkdirSync(media);
      symlinkSync(outside, leaf === 'media' ? media : join(media, 'originals'), 'junction');
      const [result] = await callTools(f.root, ['joy_edit', f.edit]);
      expect(result).toEqual({
        ok: false,
        code: 'OPERATION_VALIDATION_FAILED',
        message: 'Failed to stage verified stock asset into project storage.',
        reasonCode: 'ASSET_UNSAFE_SOURCE',
      });
      expect(readdirSync(outside)).toEqual([]);
      expect(f.readHead().revision).toBe(f.revision);
    },
  );

  it('rejects placement if a competing edit advances the revision while downloading', async () => {
    const f = stockFixture();
    const download = f.download.getMockImplementation()!;
    let competingRevision: string | undefined;
    f.download.mockImplementationOnce(async (input) => {
      const downloaded = await download(input);
      const store = new SqliteProjectHeadStore(f.sqlitePath);
      try {
        competingRevision = store.commit({
          projectId: f.projectId,
          expectedRevision: f.revision,
          requestKey: 'competing-edit',
          policyDigest: 'fixture',
          operationDigest: 'retitle',
          bundle: { ...f.bundle, visual: { ...f.bundle.visual, title: 'Updated fixture' } },
        }).resultingRevision;
      } finally {
        store.close();
      }
      return downloaded;
    });

    const [result] = await callTools(f.root, ['joy_edit', f.edit]);
    expect(competingRevision).toEqual(expect.any(String));
    expect(result).toMatchObject({
      ok: false,
      code: 'REVISION_CONFLICT',
      expectedRevision: f.revision,
      actualRevision: competingRevision,
    });
    expect(f.readHead().revision).toBe(competingRevision);
    expect(f.readHead().bundle.timeline).toEqual(f.bundle.timeline);
  });

  it.each(['identical', 'conflicting'])(
    'resolves %s stock placements that both reach staging for the same key',
    async (kind) => {
      const f = stockFixture();
      const legacy = new DatabaseSync(f.sqlitePath);
      try {
        legacy.exec(`CREATE TABLE local_assets (
          asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL,
          sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, stored_path TEXT, created_at TEXT NOT NULL
        )`);
      } finally {
        legacy.close();
      }
      const stage = stockProjectImport.stageStockAssetInSqliteStorage;
      let stagedCount = 0;
      let release!: () => void;
      const bothStaged = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(stockProjectImport, 'stageStockAssetInSqliteStorage').mockImplementation(
        async (...args) => {
          const staged = await stage(...args);
          if (++stagedCount === 2) release();
          await bothStaged;
          return staged;
        },
      );
      const other =
        kind === 'identical'
          ? f.edit
          : { ...f.edit, operation: { ...f.edit.operation, startUs: 3_000_000 } };

      const replies = (
        await Promise.all([
          callTools(f.root, ['joy_edit', f.edit]),
          callTools(f.root, ['joy_edit', other]),
        ])
      ).flat();
      expect(stagedCount).toBe(2);
      const committed = replies.find((reply) => reply.ok && !reply.replayed);
      expect(committed).toMatchObject({ ok: true, replayed: false });
      const contender = replies.find((reply) => reply !== committed);
      if (kind === 'identical') {
        expect(contender).toEqual({ ...committed, replayed: true });
      } else {
        expect(contender).toMatchObject({ ok: false, code: 'IDEMPOTENCY_CONFLICT' });
      }
      expect(f.readHead().bundle.timeline.compositions.root?.tracks[0]?.clips).toHaveLength(1);
    },
  );

  it('uses a fixed public message for unknown download errors', async () => {
    const f = stockFixture();
    f.download.mockRejectedValueOnce(new Error("EACCES: mkdir '/data/private/stock library'"));
    const [result] = await callTools(f.root, ['joy_edit', f.edit]);
    expect(result).toEqual({
      ok: false,
      code: 'OPERATION_VALIDATION_FAILED',
      message: 'Stock asset download failed.',
    });
    expect(f.readHead().revision).toBe(f.revision);
  });

  it('uses the same fixed download error in CLI stock pull', async () => {
    const f = stockFixture();
    f.download.mockRejectedValueOnce(new Error("EACCES: mkdir '/data/private/stock library'"));
    const emit = vi.fn<(value: unknown) => void>();
    const exit = await withStructuredCliOutput({ emit, diagnostics: false }, () =>
      handleStockCommand(['pull', STOCK_ID], { json: true } as CliFlags),
    );
    expect(exit).toBe(1);
    expect(emit).toHaveBeenCalledExactlyOnceWith({
      type: 'error',
      code: 'STOCK_DOWNLOAD_FAILED',
      message: 'Stock asset download failed.',
    });
  });

  it('returns the persisted undo receipt when an identical request wins after the replay precheck', async () => {
    const f = stockFixture();
    const [edit] = await callTools(f.root, ['joy_edit', f.edit]);
    const input = {
      projectId: f.projectId,
      expectedRevision: edit.revision,
      idempotencyKey: 'undo-stock',
    };
    const competingAdapter = createNodeJoyMcpAdapter({
      sqlitePath: f.sqlitePath,
      allowedProjectRoots: [join(f.root, 'projects')],
      allowedOutputRoots: [join(f.root, 'outputs')],
    });
    let winner: ReturnType<typeof competingAdapter.undoEdit> | undefined;
    const commit = SqliteProjectHeadStore.prototype.commitWithUndo;
    vi.spyOn(SqliteProjectHeadStore.prototype, 'commitWithUndo').mockImplementationOnce(function (
      this: SqliteProjectHeadStore,
      ...args: Parameters<typeof commit>
    ) {
      // The competing adapter commits synchronously on its own connection before returning its promise.
      winner = competingAdapter.undoEdit(input);
      return commit.apply(this, args);
    });

    const [concurrentReplay, duplicate, conflict] = await callTools(
      f.root,
      ['joy_undo', input],
      ['joy_undo', input],
      ['joy_undo', { ...input, expectedRevision: f.revision }],
    );
    const persisted = await winner;
    expect(persisted).toMatchObject({ replayed: false, restoredRevision: f.revision });
    expect(concurrentReplay).toEqual({ ...persisted, ok: true, replayed: true });
    expect(duplicate).toEqual(concurrentReplay);
    expect(conflict).toMatchObject({ ok: false, code: 'IDEMPOTENCY_CONFLICT' });
    expect(f.readHead().revision).toBe(concurrentReplay.revision);
    expect(f.readHead().bundle.timeline).toEqual(f.bundle.timeline);
  });

  it('allows joy_project_open for catalog-registered .joyproj folders outside default roots while blocking unregistered paths (BUG-QA-15)', async () => {
    const { captureProjectFolderBinding, createProjectFolder, SqliteProjectFolderCatalog } =
      await import('@joy-media/project-persistence/desktop');
    const root = makeTempDir();
    const sqlitePath = join(root, 'profile.sqlite');
    const customDir = join(root, 'custom-social', 'joy-projects');
    mkdirSync(customDir, { recursive: true });

    const projectId = 'hadii-custom-p4';
    const base = createEmptyEditorProject({
      projectId,
      title: 'Custom Folder Reel',
      now: '2026-01-01T00:00:00Z',
      width: 1080,
      height: 1920,
      fps: 30,
    });
    const bundle = {
      ...base,
      graph: EMPTY_WORKFLOW_GRAPH,
      artifacts: EMPTY_ARTIFACT_STORE,
      lookInstances: emptyLookInstancesDocument(projectId),
    };
    const created = await createProjectFolder(customDir, 'Custom Folder Reel', projectId);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const folderHandle = created.value;
    const folderRoot = folderHandle.root;
    const fStore = new SqliteProjectHeadStore(folderHandle.databasePath);
    try {
      fStore.commit({
        projectId,
        requestKey: 'init-custom',
        expectedRevision: null,
        policyDigest: 'fixture',
        operationDigest: 'seed',
        bundle,
      });
    } finally {
      fStore.close();
    }
    const binding = captureProjectFolderBinding(folderHandle);
    expect(binding.ok).toBe(true);
    await folderHandle.close();
    if (!binding.ok) return;

    // Register in Desktop's SqliteProjectFolderCatalog just as JOY Media Desktop does
    const catalog = new SqliteProjectFolderCatalog(sqlitePath);
    catalog.register({
      projectId,
      root: folderRoot,
      binding: binding.value,
    });
    catalog.close();

    const s = session(root);
    const unregisteredOutside = join(root, 'unregistered-outside', 'rogue.joyproj');
    mkdirSync(unregisteredOutside, { recursive: true });
    s.input.end(
      frame(initialize) +
        frame(initialized) +
        frame({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'joy_project_open', arguments: { projectPath: folderRoot } },
        }) +
        frame({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'joy_project_inspect', arguments: { projectId } },
        }) +
        frame({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: { name: 'joy_project_open', arguments: { projectPath: unregisteredOutside } },
        }),
    );
    await s.done;
    const replies = s.responses();
    const openCustom = JSON.parse(
      replies.find((r) => r.id === 10)?.result?.content?.[0]?.text ?? '{}',
    );
    const inspectCustom = JSON.parse(
      replies.find((r) => r.id === 11)?.result?.content?.[0]?.text ?? '{}',
    );
    const rogueReply = replies.find((r) => r.id === 12);

    expect(openCustom.projectId).toBe(projectId);
    expect(inspectCustom.projectId).toBe(projectId);
    expect(rogueReply?.error?.data?.code).toBe('MCP_PATH_CONFINEMENT_VIOLATION');
  });
});

describe('stdio MCP local bridges & WanGP generation parity (v1.2.3)', () => {
  it('serves joy_bridges_status, joy_generation_models, joy_generation_submit, and joy_generation_status', async () => {
    const root = makeTempDir();
    const bridgeConfigPath = join(root, 'local-bridges.json');
    const mockFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === 'http://127.0.0.1:8080/health') {
        return new Response(JSON.stringify({ status: 'ok', loaded: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'http://127.0.0.1:8080/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'muse-1.5', context_length: 32768 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'http://127.0.0.1:8080/props') {
        return new Response(JSON.stringify({ chat_template_caps: { supports_tools: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'http://127.0.0.1:8000/mcp') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === 'initialize') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2025-03-26' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
        const name = body.params?.name;
        const args = body.params?.arguments ?? {};
        const wrap = (payload: unknown) =>
          new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        if (name === 'wangp_models') {
          return wrap({ models: [{ id: 'wan2.2-t2v', display_name: 'Wan 2.2', kind: 'video' }] });
        }
        if (name === 'wangp_templates') return wrap({ gen_image: [] });
        if (name === 'wangp_validate') return wrap({ valid: true });
        if (name === 'wangp_generate') return wrap({ job_id: 'stdio-job-7' });
        if (name === 'wangp_session' && args.action === 'get_job') {
          return wrap({
            status: 'running',
            progress: { current_step: 3, total_steps: 10, phase: 'sampling' },
          });
        }
        if (name === 'wangp_session' && args.action === 'cancel_job') {
          return wrap({ cancelled: true });
        }
      }
      return new Response('not found', { status: 404 });
    };

    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    output.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
    });
    const done = serveMcp(input, output, {
      sqlitePath: join(root, 'profile.sqlite'),
      allowedProjectRoots: [join(root, 'projects')],
      allowedOutputRoots: [join(root, 'outputs')],
      bridgeConfigPath,
      bridgeFetch: mockFetch,
    });

    input.end(
      frame(initialize) +
        frame(initialized) +
        frame({
          jsonrpc: '2.0',
          id: 20,
          method: 'tools/call',
          params: { name: 'joy_bridges_status', arguments: { probe: true } },
        }) +
        frame({
          jsonrpc: '2.0',
          id: 21,
          method: 'tools/call',
          params: { name: 'joy_generation_models', arguments: { kind: 'video' } },
        }) +
        frame({
          jsonrpc: '2.0',
          id: 22,
          method: 'tools/call',
          params: {
            name: 'joy_generation_submit',
            arguments: { kind: 'video', prompt: 'Ocean cliff at dusk', modelId: 'wan2.2-t2v' },
          },
        }) +
        frame({
          jsonrpc: '2.0',
          id: 23,
          method: 'tools/call',
          params: {
            name: 'joy_generation_status',
            arguments: { jobId: 'stdio-job-7', action: 'get' },
          },
        }) +
        frame({
          jsonrpc: '2.0',
          id: 24,
          method: 'tools/call',
          params: {
            name: 'joy_generation_status',
            arguments: { jobId: 'stdio-job-7', action: 'cancel' },
          },
        }),
    );
    await done;
    const replies = text
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const parsePayload = (id: number) =>
      JSON.parse(replies.find((r) => r.id === id)?.result?.content?.[0]?.text ?? '{}');

    expect(parsePayload(20).probes.strata.loaded).toBe(true);
    expect(parsePayload(20).probes.wangp.modelCount).toBe(1);
    expect(parsePayload(21).models).toHaveLength(1);
    expect(parsePayload(21).pricingSource).toBe('free-local');
    expect(parsePayload(22).jobId).toBe('stdio-job-7');
    expect(parsePayload(22).status).toBe('running');
    expect(parsePayload(23).progressPercent).toBe(30);
    expect(parsePayload(24).status).toBe('cancelled');
  });

  it('enforces strict path confinement on joy_generation_submit (P0-3)', async () => {
    const root = makeTempDir();
    const projectsDir = join(root, 'projects');
    const outputsDir = join(root, 'outputs');
    const outsideDir = join(root, 'outside');
    mkdirSync(projectsDir, { recursive: true });
    mkdirSync(outputsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const outsideImg = join(outsideDir, 'img.png');
    writeFileSync(outsideImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    const linkedParent = join(outputsDir, 'linked');
    symlinkSync(outsideDir, linkedParent, 'junction');

    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    output.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
    });
    const done = serveMcp(input, output, {
      sqlitePath: join(root, 'profile.sqlite'),
      allowedProjectRoots: [projectsDir],
      allowedOutputRoots: [outputsDir],
      bridgeConfigPath: join(root, 'local-bridges.json'),
      bridgeFetch: async () => {
        throw new Error('WanGP must never be called for rejected paths.');
      },
    });

    const badCalls = [
      { id: 30, args: { kind: 'image', prompt: 'x', outputPath: join(outsideDir, 'esc.png') } },
      {
        id: 31,
        args: { kind: 'image', prompt: 'x', outputPath: join(outputsDir, 'p.joyproj', 'a.png') },
      },
      { id: 32, args: { kind: 'image', prompt: 'x', startImagePath: outsideImg } },
      {
        id: 33,
        args: { kind: 'image', prompt: 'x', startImagePath: '\\\\attacker\\share\\a.png' },
      },
      { id: 34, args: { kind: 'image', prompt: 'x', startImagePath: '//attacker/share/a.png' } },
      {
        id: 35,
        args: { kind: 'image', prompt: 'x', startImagePath: join(linkedParent, 'img.png') },
      },
      { id: 36, args: { kind: 'image', prompt: 'x', outputPath: join(linkedParent, 'out.png') } },
      { id: 37, args: { kind: 'image', prompt: 'x', outputPath: join(outputsDir, 'CON.png') } },
      { id: 38, args: { kind: 'image', prompt: 'x', projectPath: outsideDir } },
    ];
    input.end(
      frame(initialize) +
        frame(initialized) +
        badCalls
          .map((c) =>
            frame({
              jsonrpc: '2.0',
              id: c.id,
              method: 'tools/call',
              params: { name: 'joy_generation_submit', arguments: c.args },
            }),
          )
          .join('') +
        frame({
          jsonrpc: '2.0',
          id: 39,
          method: 'tools/call',
          params: {
            name: 'joy_generation_submit',
            arguments: { kind: 'image', prompt: 'x', projectId: 'unknown-proj-xyz' },
          },
        }),
    );
    await done;
    const replies = text
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    for (const c of badCalls) {
      const reply = replies.find((r) => r.id === c.id);
      expect(reply?.error?.data?.code, `call ${c.id} should fail confinement`).toBe(
        'MCP_PATH_CONFINEMENT_VIOLATION',
      );
    }
    const unknownProjReply = replies.find((r) => r.id === 39);
    const unknownProjText = JSON.parse(unknownProjReply?.result?.content?.[0]?.text ?? '{}');
    expect(unknownProjText.code).toBe('PROJECT_NOT_FOUND');
  });

  it('defers Strata VRAM reload until terminal status and materializes SHA-256 verified output on done (P1-2 & P2-1)', async () => {
    const root = makeTempDir();
    const outputsDir = join(root, 'outputs');
    mkdirSync(outputsDir, { recursive: true });
    const bridgeConfigPath = join(root, 'local-bridges.json');
    const plannedOut = join(outputsDir, 'clip.mp4');
    const mediaBytes = Buffer.from('STDIO-VERIFIED-MP4-BYTES');
    const mediaSha256 = createHash('sha256').update(mediaBytes).digest('hex');

    writeFileSync(
      bridgeConfigPath,
      JSON.stringify({
        version: 1,
        strata: {
          enabled: true,
          baseUrl: 'http://127.0.0.1:8080/v1',
          gpuCoexistenceMode: 'unload-during-visual',
        },
        wangp: {
          enabled: true,
          mcpUrl: 'http://127.0.0.1:8000/mcp',
        },
      }),
      'utf8',
    );

    const strataEvents: string[] = [];
    let pollCount = 0;
    const mockFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === 'http://127.0.0.1:8080/v1/unload?wait=1') {
        strataEvents.push('unload');
        return new Response('{}', { status: 200 });
      }
      if (url === 'http://127.0.0.1:8080/v1/load') {
        strataEvents.push('load');
        return new Response('{}', { status: 200 });
      }
      if (url === 'http://127.0.0.1:8000/download/final.mp4') {
        return new Response(mediaBytes, {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        });
      }
      if (url === 'http://127.0.0.1:8000/mcp') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === 'initialize') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2025-03-26' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
        const wrap = (payload: unknown) =>
          new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        const name = body.params?.name;
        const args = body.params?.arguments ?? {};
        if (name === 'wangp_validate') return wrap({ valid: true });
        if (name === 'wangp_generate') return wrap({ job_id: 'defer-job-1' });
        if (name === 'wangp_session' && args.action === 'get_job') {
          pollCount += 1;
          if (pollCount === 1) {
            return wrap({ status: 'running', progress: { current_step: 2, total_steps: 4 } });
          }
          return wrap({
            status: 'done',
            gallery_items: [{ role: 'final', media_id: 'final-9', filename: 'final.mp4' }],
          });
        }
        if (name === 'wangp_session' && args.action === 'create_file_download') {
          return wrap({ download_url: '/download/final.mp4', sha256: mediaSha256 });
        }
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = createNodeJoyMcpAdapter({
      sqlitePath: join(root, 'profile.sqlite'),
      allowedProjectRoots: [join(root, 'projects')],
      allowedOutputRoots: [outputsDir],
      bridgeConfigPath,
      bridgeFetch: mockFetch,
    });

    const submitted = await adapter.generationSubmit!({
      kind: 'video',
      prompt: 'Neon ocean',
      outputPath: plannedOut,
      seed: 4_294_967_295,
      awaitCompletion: false,
    });
    expect(submitted.status).toBe('running');
    expect(submitted.strataYielded).toBe(true);
    expect(strataEvents).toEqual(['unload']);

    const runningPoll = await adapter.generationStatus!({
      jobId: 'defer-job-1',
      action: 'get',
    });
    expect(runningPoll.status).toBe('running');
    expect(strataEvents).toEqual(['unload']);

    const donePoll = await adapter.generationStatus!({
      jobId: 'defer-job-1',
      action: 'get',
    });
    expect(donePoll.status).toBe('done');
    expect(donePoll.outputPath).toBe(plannedOut);
    expect(donePoll.sha256).toBe(mediaSha256);
    expect(donePoll.bytes).toBe(mediaBytes.byteLength);
    expect(donePoll.strataRestored).toBe(true);
    expect(readFileSync(plannedOut).equals(mediaBytes)).toBe(true);
    expect(strataEvents).toEqual(['unload', 'load']);

    // Polling done again must NOT double-reload Strata.
    const repeatPoll = await adapter.generationStatus!({
      jobId: 'defer-job-1',
      action: 'get',
      downloadOnComplete: false,
    });
    expect(repeatPoll.status).toBe('done');
    expect(repeatPoll.strataRestored).toBeUndefined();
    expect(strataEvents).toEqual(['unload', 'load']);
  });
});
