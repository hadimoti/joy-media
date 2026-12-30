import { describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import { compileTextStyleEdit } from './editor-text-content.js';
import {
  createJoyMcpServer,
  JOY_MCP_ERROR_CODES,
  JOY_MCP_HOST_VERSION,
  validateJoyMcpOperation,
  type JoyMcpHostAdapter,
} from './mcp-server.js';

function createStubAdapter(overrides: Partial<JoyMcpHostAdapter> = {}): JoyMcpHostAdapter {
  return {
    hostVersion: '1.2.3',
    available: true,
    platform: 'win32',
    allowedProjectRoots: ['C:\\projects'],
    allowedOutputRoots: ['C:\\out'],
    openProject: vi.fn(async () => ({
      projectId: 'proj-1',
      title: 'Test',
      revision: 'rev-1',
      sourceKind: 'joyproj-folder' as const,
      summary: {
        width: 1080,
        height: 1920,
        fps: 30,
        durationUs: 6_000_000,
        tracksCount: 2,
        visualTracksCount: 1,
        audioTracksCount: 1,
        clipsCount: 0,
        captionsCount: 0,
        scenesCount: 0,
        assetsCount: 0,
        visualObjectsCount: 0,
      },
    })),
    inspectProject: vi.fn(async () => ({
      projectId: 'proj-1',
      title: 'Test',
      revision: 'rev-1',
      sourceKind: 'joyproj-folder' as const,
      summary: {
        width: 1080,
        height: 1920,
        fps: 30,
        durationUs: 6_000_000,
        tracksCount: 2,
        visualTracksCount: 1,
        audioTracksCount: 1,
        clipsCount: 0,
        captionsCount: 0,
        scenesCount: 0,
        assetsCount: 0,
        visualObjectsCount: 0,
      },
      composition: { id: 'comp-1', width: 1080, height: 1920, fps: 30, durationUs: 6_000_000 },
      tracks: [
        {
          id: 'track-0',
          name: 'V1',
          family: 'visual' as const,
          enabled: true,
          locked: false,
          clipCount: 0,
        },
        {
          id: 'track-1',
          name: 'A1',
          family: 'audio' as const,
          enabled: true,
          locked: false,
          clipCount: 0,
        },
      ],
      clips: [],
      visualObjects: [],
      captions: [],
      scenes: [],
      assets: [],
    })),
    discoverTargets: vi.fn(async () => ({
      projectId: 'proj-1',
      revision: 'rev-1',
      kind: 'all' as const,
      offset: 0,
      limit: 50,
      tracks: [],
      clips: [],
      objects: [],
      markers: [],
      captions: [],
      scenes: [],
    })),
    applyEdit: vi.fn(async ({ projectId, expectedRevision, operation }) => ({
      projectId,
      previousRevision: expectedRevision,
      revision: 'rev-2',
      receiptId: 'rcpt-2',
      operationKind: operation.kind,
      replayed: false,
    })),
    undoEdit: vi.fn(async () => ({
      projectId: 'proj-1',
      previousRevision: 'rev-2',
      revision: 'rev-1',
      undoneRevision: 'rev-2',
      restoredRevision: 'rev-1',
      receiptId: 'undo-1',
      replayed: false,
    })),
    renderProject: vi.fn(async (input) => ({
      jobId: input.jobId ?? 'job-1',
      status: 'completed' as const,
      projectId: input.projectId,
      revision: input.expectedRevision ?? 'rev-1',
      preset: input.preset,
      format: input.format,
      outputPath: input.outputPath || 'C:\\out\\master.mp4',
      replayed: false,
    })),
    cancelJob: vi.fn(async ({ jobId }) => ({
      jobId,
      status: 'canceled' as const,
      partialFilePresent: false as const,
    })),
    ...overrides,
  };
}

async function createReadyServer(adapter: JoyMcpHostAdapter) {
  const server = createJoyMcpServer(adapter);
  await server.handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'v123-test', version: '1.0.0' },
    },
  });
  await server.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return server;
}

describe('BUG-CLIMCP-v123-03: joy_render deliver: true without dummy CAS/idempotency', () => {
  it('allows deliver: true with jobId and no expectedRevision or idempotencyKey', async () => {
    const adapter = createStubAdapter();
    const server = await createReadyServer(adapter);
    const response = await server.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'joy_render',
        arguments: {
          projectId: 'proj-1',
          deliver: true,
          jobId: 'job-master-1',
          maxWaitMs: 30000,
        },
      },
    });
    expect(response?.error).toBeUndefined();
    const text = (response?.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(JSON.parse(text)).toMatchObject({
      ok: true,
      jobId: 'job-master-1',
      status: 'completed',
    });
    expect(adapter.renderProject).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-1',
        deliver: true,
        jobId: 'job-master-1',
        maxWaitMs: 30000,
      }),
    );
    const callArg = vi.mocked(adapter.renderProject).mock.calls[0]![0];
    expect(callArg.expectedRevision).toBeUndefined();
    expect(callArg.idempotencyKey).toBeUndefined();
  });

  it('still rejects new render submissions missing expectedRevision or idempotencyKey', async () => {
    const adapter = createStubAdapter();
    const server = await createReadyServer(adapter);
    const response = await server.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'joy_render',
        arguments: {
          projectId: 'proj-1',
          preset: 'master',
          outputPath: 'C:\\out\\master.mp4',
        },
      },
    });
    expect(response?.error).toMatchObject({
      code: -32602,
      data: { code: JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS },
    });
  });

  it('still accepts deliver: true when callers also pass expectedRevision and idempotencyKey', async () => {
    const adapter = createStubAdapter();
    const server = await createReadyServer(adapter);
    const response = await server.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'joy_render',
        arguments: {
          projectId: 'proj-1',
          expectedRevision: 'rev-1',
          idempotencyKey: 'key-1',
          deliver: true,
          jobId: 'job-master-2',
        },
      },
    });
    expect(response?.error).toBeUndefined();
  });
});

describe('BUG-CLIMCP-v123-07: text.setStyle & extended text.insertTemplate in MCP', () => {
  it('advertises text.setStyle in joy_capabilities and joy_list_operations', async () => {
    const server = await createReadyServer(createStubAdapter());
    const capsRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'joy_capabilities', arguments: {} },
    });
    const caps = JSON.parse(
      (capsRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
    );
    expect(caps.operations.some((op: { id: string }) => op.id === 'text.setStyle')).toBe(true);

    const listRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'joy_list_operations', arguments: {} },
    });
    const list = JSON.parse(
      (listRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
    );
    expect(list.mcpOperations.some((op: { id: string }) => op.id === 'text.setStyle')).toBe(true);
  });

  it('validates text.insertTemplate upper preset + typography + highlights and text.setStyle', () => {
    const inserted = validateJoyMcpOperation({
      kind: 'text.insertTemplate',
      templateId: 'highlight-word',
      content: 'Master stillness\nbefore size.',
      startUs: 0,
      durationUs: 3_000_000,
      placementPreset: 'upper',
      fontFamily: 'Inter Variable',
      fontWeight: 700,
      maxWidthPx: 800,
      textShadow: { color: '#000000', offsetX: 0, offsetY: 4, blurPx: 12, opacity: 0.65 },
      accentWord: 'stillness',
      accentColor: '#16c784',
    });
    expect(inserted).toMatchObject({
      kind: 'text.insertTemplate',
      placementPreset: 'upper',
      fontFamily: 'Inter Variable',
      fontWeight: 700,
      maxWidthPx: 800,
      accentWord: 'stillness',
      accentColor: '#16c784',
    });

    const styled = validateJoyMcpOperation({
      kind: 'text.setStyle',
      objectId: 'title-1',
      fontFamily: 'Inter Variable',
      fontWeight: 800,
      fontSizePx: 72,
      color: '#ffffff',
      maxWidthPx: 820,
      highlightSpans: [{ word: 'rule', color: '#f6c453' }],
    });
    expect(styled.kind).toBe('text.setStyle');
  });

  it('compiles rich fontFamily, fontWeight, shadow, maxWidth, and highlight spans in compileTextStyleEdit', () => {
    const { visual } = createEmptyEditorProject({
      projectId: 'text-v123',
      title: 'Text Style',
      now: '2026-12-23T00:00:00.000Z',
      width: 1080,
      height: 1920,
      fps: 30,
      durationUs: 6_000_000,
    });
    const project = {
      ...visual,
      visualObjects: {
        't-1': {
          id: 't-1',
          kind: 'text' as const,
          text: 'Master stillness before size.',
          transform: {
            x: 540,
            y: 384,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      },
    };
    const res = compileTextStyleEdit(project, {
      objectId: 't-1',
      fontFamily: 'Inter Variable',
      fontWeight: 700,
      fontSizePx: 64,
      color: '#ffffff',
      maxWidthPx: 800,
      shadow: { color: '#000000', offsetX: 0, offsetY: 4, blurPx: 14, opacity: 0.6 },
      accentWord: 'stillness',
      accentColor: '#16c784',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const updated = res.document.visualObjects['t-1']!;
    expect(updated.textStyle).toMatchObject({
      fontFamily: 'Inter Variable',
      fontWeight: 700,
      fontSizePx: 64,
      maxWidth: 800,
      fill: { kind: 'solid', color: '#ffffff' },
      shadow: { color: '#000000', offsetX: 0, offsetY: 4, blurPx: 14, opacity: 0.6 },
    });
    expect(updated.textDocument?.blocks[0]?.runs).toEqual([
      { text: 'Master ' },
      { text: 'stillness', style: { highlightColor: '#16c784' } },
      { text: ' before size.' },
    ]);
  });
});

describe('BUG-CLIMCP-v123-14: motion.setKeyframe shorthand normalization & diagnostics', () => {
  it('normalizes { objectId, property } shorthand to canonical visual-object composition binding', () => {
    const op = validateJoyMcpOperation({
      kind: 'motion.setKeyframe',
      binding: { objectId: 'card-1', property: 'opacity' },
      key: { kind: 'scalar', timeUs: 0, value: 0, interpolation: 'linear' },
    });
    expect(op).toMatchObject({
      kind: 'motion.setKeyframe',
      binding: {
        ownerKind: 'visual-object',
        ownerId: 'card-1',
        propertyId: 'opacity',
        timeDomain: 'composition',
      },
      key: { kind: 'scalar', timeUs: 0, value: 0, interpolation: 'linear' },
    });
  });

  it('includes explicit binding and key schema guidance when validation fails', () => {
    expect(() =>
      validateJoyMcpOperation({
        kind: 'motion.setKeyframe',
        binding: { ownerId: 'card-1' },
        key: { timeUs: 0, value: 0, interpolation: 'linear' },
      }),
    ).toThrow(/ownerKind.*propertyId.*timeDomain.*key:.*kind/u);
  });
});

describe('BUG-P11-CLI-02, 03 & 05: numeric xPx/yPx text placement, DATABASE_LOCKED code, and v1.2.3 version', () => {
  it('validates optional xPx/yPx on text.insertTemplate and text.setStyle and compiles transform updates', () => {
    const inserted = validateJoyMcpOperation({
      kind: 'text.insertTemplate',
      templateId: 'highlight-word',
      content: 'Exact placement',
      startUs: 0,
      durationUs: 2_000_000,
      placementPreset: 'upper',
      xPx: 540,
      yPx: 320,
    });
    expect(inserted).toMatchObject({ kind: 'text.insertTemplate', xPx: 540, yPx: 320 });

    const styled = validateJoyMcpOperation({
      kind: 'text.setStyle',
      objectId: 'title-1',
      xPx: 540,
      yPx: 1320,
    });
    expect(styled).toMatchObject({
      kind: 'text.setStyle',
      objectId: 'title-1',
      xPx: 540,
      yPx: 1320,
    });

    const { visual } = createEmptyEditorProject({
      projectId: 'text-xy-1',
      title: 'Text XY',
      now: '2026-12-24T00:00:00.000Z',
      width: 1080,
      height: 1920,
      fps: 30,
      durationUs: 6_000_000,
    });
    const project = {
      ...visual,
      visualObjects: {
        't-xy': {
          id: 't-xy',
          kind: 'text' as const,
          text: 'Reels card',
          transform: {
            x: 540,
            y: 384,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      },
    };
    const res = compileTextStyleEdit(project, { objectId: 't-xy', yPx: 1320, anchorY: 'top' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.document.visualObjects['t-xy']?.transform.x).toBe(540);
    expect(res.document.visualObjects['t-xy']?.transform.y).toBe(1320);
  });

  it('exposes DATABASE_LOCKED error code and v1.2.5 MCP host version', () => {
    expect(JOY_MCP_ERROR_CODES.DATABASE_LOCKED).toBe('DATABASE_LOCKED');
    expect(JOY_MCP_HOST_VERSION).toBe('1.2.5');
  });
});

describe('S10: Stdio MCP joy_edit atomic operations[] batching (schema & dispatch)', () => {
  async function initServer(adapter: JoyMcpHostAdapter) {
    const server = createJoyMcpServer(adapter);
    await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'batch-test', version: '1.0.0' },
      },
    });
    await server.handleRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    });
    return server;
  }

  async function callJoyEdit(
    server: ReturnType<typeof createJoyMcpServer>,
    id: number,
    args: Record<string, unknown>,
  ): Promise<
    | {
        readonly result?: {
          readonly content?: readonly { readonly type: string; readonly text: string }[];
          readonly isError?: boolean;
        };
        readonly error?: { readonly code?: number; readonly message?: string };
      }
    | undefined
  > {
    return (await server.handleRequest({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'joy_edit', arguments: args },
    })) as
      | {
          readonly result?: {
            readonly content?: readonly { readonly type: string; readonly text: string }[];
            readonly isError?: boolean;
          };
          readonly error?: { readonly code?: number; readonly message?: string };
        }
      | undefined;
  }

  function parseToolJson(res: Awaited<ReturnType<typeof callJoyEdit>>): Record<string, unknown> {
    const text = res?.result?.content?.[0]?.text ?? '{}';
    return JSON.parse(text) as Record<string, unknown>;
  }

  it('advertises operations[] (1..32) alongside single operation in tools/list', async () => {
    const server = await initServer(createStubAdapter());
    const listed = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (
      listed?.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }
    ).tools;
    const joyEdit = tools.find((t) => t.name === 'joy_edit');
    expect(joyEdit).toBeDefined();
    const props = joyEdit?.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(props.operations).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 32,
    });
    expect(joyEdit?.inputSchema.required).toEqual([
      'projectId',
      'expectedRevision',
      'idempotencyKey',
    ]);
    expect(joyEdit?.inputSchema.oneOf).toEqual([
      { required: ['operation'] },
      { required: ['operations'] },
    ]);
  });

  it('keeps single operation backwards-compatible and routes operations[] to applyEditBatch', async () => {
    const applyEditBatch = vi.fn(async ({ projectId, expectedRevision, operations }) => ({
      projectId,
      previousRevision: expectedRevision,
      revision: 'rev-batch-2',
      receiptId: 'rcpt-batch-2',
      operationKind: 'batch',
      replayed: false,
      appliedCount: operations.length,
      results: operations.map((op: { kind: string }, index: number) => ({
        index,
        operationKind: op.kind,
      })),
    }));
    const adapter = createStubAdapter({ applyEditBatch });
    const server = await initServer(adapter);

    const singleRes = await callJoyEdit(server, 2, {
      projectId: 'proj-1',
      expectedRevision: 'rev-1',
      idempotencyKey: 'single-1',
      operation: { kind: 'caption.setBurnIn', enabled: true },
    });
    expect(singleRes?.error).toBeUndefined();
    expect(adapter.applyEdit).toHaveBeenCalledTimes(1);
    expect(applyEditBatch).not.toHaveBeenCalled();

    const batchRes = await callJoyEdit(server, 3, {
      projectId: 'proj-1',
      expectedRevision: 'rev-2',
      idempotencyKey: 'batch-1',
      operations: [
        { kind: 'caption.setBurnIn', enabled: true },
        {
          kind: 'text.insertTemplate',
          templateId: 'headline',
          content: 'Beat 1',
          startUs: 0,
          durationUs: 2_000_000,
          placementPreset: 'center',
        },
      ],
    });
    expect(batchRes?.error).toBeUndefined();
    expect(applyEditBatch).toHaveBeenCalledTimes(1);
    const payload = parseToolJson(batchRes);
    expect(payload).toMatchObject({
      ok: true,
      revision: 'rev-batch-2',
      operationKind: 'batch',
      appliedCount: 2,
      results: [
        { index: 0, operationKind: 'caption.setBurnIn' },
        { index: 1, operationKind: 'text.insertTemplate' },
      ],
    });
  });

  it('rejects 0 ops, >32 ops, both operation+operations, neither, and mid-batch invalid ops before calling host', async () => {
    const applyEditBatch = vi.fn();
    const adapter = createStubAdapter({ applyEditBatch });
    const server = await initServer(adapter);

    const emptyRes = await callJoyEdit(server, 2, {
      projectId: 'proj-1',
      expectedRevision: 'rev-1',
      idempotencyKey: 'empty-1',
      operations: [],
    });
    expect(emptyRes?.error?.code).toBe(-32602);

    const tooManyRes = await callJoyEdit(server, 3, {
      projectId: 'proj-1',
      expectedRevision: 'rev-1',
      idempotencyKey: 'too-many-1',
      operations: Array.from({ length: 33 }, (_, i) => ({
        kind: 'caption.setBurnIn',
        enabled: i % 2 === 0,
      })),
    });
    expect(tooManyRes?.error?.code).toBe(-32602);

    const bothRes = await callJoyEdit(server, 4, {
      projectId: 'proj-1',
      expectedRevision: 'rev-1',
      idempotencyKey: 'both-1',
      operation: { kind: 'caption.setBurnIn', enabled: true },
      operations: [{ kind: 'caption.setBurnIn', enabled: false }],
    });
    expect(bothRes?.error?.code).toBe(-32602);

    const neitherRes = await callJoyEdit(server, 5, {
      projectId: 'proj-1',
      expectedRevision: 'rev-1',
      idempotencyKey: 'neither-1',
    });
    expect(neitherRes?.error?.code).toBe(-32602);

    const midInvalidRes = await callJoyEdit(server, 6, {
      projectId: 'proj-1',
      expectedRevision: 'rev-1',
      idempotencyKey: 'mid-bad-1',
      operations: [
        { kind: 'caption.setBurnIn', enabled: true },
        { kind: 'caption.setBurnIn', enabled: false },
        { kind: 'unknown.bogusOp' },
      ],
    });
    expect(midInvalidRes?.error?.code).toBe(-32602);
    expect(midInvalidRes?.error?.message).toContain('operations[2]');

    expect(adapter.applyEdit).not.toHaveBeenCalled();
    expect(applyEditBatch).not.toHaveBeenCalled();
  });

  it('falls back to applyEdit for 1-op batch and rejects >1 op when adapter lacks applyEditBatch', async () => {
    const adapter = createStubAdapter();
    const server = await initServer(adapter);

    const oneOpRes = await callJoyEdit(server, 2, {
      projectId: 'proj-1',
      expectedRevision: 'rev-1',
      idempotencyKey: 'fallback-one-1',
      operations: [{ kind: 'caption.setBurnIn', enabled: true }],
    });
    expect(oneOpRes?.error).toBeUndefined();
    expect(adapter.applyEdit).toHaveBeenCalledTimes(1);
    expect(parseToolJson(oneOpRes)).toMatchObject({
      ok: true,
      appliedCount: 1,
      results: [{ index: 0, operationKind: 'caption.setBurnIn' }],
    });

    const multiRes = await callJoyEdit(server, 3, {
      projectId: 'proj-1',
      expectedRevision: 'rev-2',
      idempotencyKey: 'fallback-multi-1',
      operations: [
        { kind: 'caption.setBurnIn', enabled: true },
        { kind: 'caption.setBurnIn', enabled: false },
      ],
    });
    expect(multiRes?.result?.isError).toBe(true);
    expect(parseToolJson(multiRes).code).toBe(JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE);
  });
});

describe('BUG-P12-CLI-01, 02, 03 & 06: batch dependsOn DAG, optional placementPreset with xPx/yPx, timeline.addTrack/track.create, and centered yPx', () => {
  it('allows valid DAG dependsOn in operations[] while rejecting forward/unknown refs and non-empty single-op dependsOn', async () => {
    const applyEditBatch = vi.fn(async () => ({
      projectId: 'proj-1',
      previousRevision: 'rev-1',
      revision: 'rev-2',
      receiptId: 'rcpt-dag-1',
      operationKind: 'batch',
      replayed: false,
      appliedCount: 2,
      results: [
        { index: 0, operationKind: 'text.insertTemplate', objectId: 'obj-1' },
        { index: 1, operationKind: 'motion.setKeyframe' },
      ],
    }));
    const adapter = createStubAdapter({ applyEditBatch });
    const server = createJoyMcpServer(adapter);
    await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'p12-dag-test', version: '1.0.0' },
      },
    });
    await server.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

    const validRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId: 'proj-1',
          expectedRevision: 'rev-1',
          idempotencyKey: 'dag-valid-1',
          operations: [
            {
              id: 'ins-b1',
              kind: 'text.insertTemplate',
              templateId: 'clean-title',
              content: 'You already decided.',
              startUs: 0,
              durationUs: 2_400_000,
              xPx: 540,
              yPx: 300,
              outputRef: { kind: 'visual-object', ref: 'b1' },
            },
            {
              id: 'kf-b1',
              dependsOn: ['ins-b1'],
              kind: 'motion.setKeyframe',
              binding: {
                ownerKind: 'visual-object',
                ownerRef: { kind: 'visual-object', ref: 'b1' },
                propertyId: 'opacity',
                timeDomain: 'clip',
              },
              key: { kind: 'scalar', timeUs: 200_000, value: 1, interpolation: 'eased' },
            },
          ],
        },
      },
    });
    expect(validRes?.error).toBeUndefined();
    expect(applyEditBatch).toHaveBeenCalledTimes(1);

    const forwardRefRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId: 'proj-1',
          expectedRevision: 'rev-1',
          idempotencyKey: 'dag-bad-forward',
          operations: [
            { id: 'op-a', dependsOn: ['op-b'], kind: 'caption.setBurnIn', enabled: true },
            { id: 'op-b', kind: 'caption.setBurnIn', enabled: false },
          ],
        },
      },
    });
    expect((forwardRefRes?.error as { code?: number } | undefined)?.code).toBe(-32602);
  });

  it('validates timeline.addTrack and track.create alias and omits required placementPreset when xPx/yPx is provided', () => {
    const added = validateJoyMcpOperation({
      kind: 'timeline.addTrack',
      family: 'audio',
      name: 'A2 Foley',
      trackId: 'track-a2',
    });
    expect(added).toMatchObject({
      kind: 'timeline.addTrack',
      family: 'audio',
      name: 'A2 Foley',
      trackId: 'track-a2',
    });

    const aliasAdded = validateJoyMcpOperation({
      kind: 'track.create',
      family: 'visual',
      name: 'V3',
    });
    expect(aliasAdded).toMatchObject({
      kind: 'timeline.addTrack',
      family: 'visual',
      name: 'V3',
    });

    const xyOnlyText = validateJoyMcpOperation({
      kind: 'text.insertTemplate',
      templateId: 'clean-title',
      content: 'No preset needed',
      startUs: 0,
      durationUs: 2_000_000,
      xPx: 540,
      yPx: 300,
    });
    expect(xyOnlyText).toMatchObject({
      kind: 'text.insertTemplate',
      xPx: 540,
      yPx: 300,
      placementPreset: 'center',
    });
  });

  it('centers numeric yPx vertically by default in compileTextStyleEdit while preserving raw yPx with anchorY:"top"', () => {
    const { visual } = createEmptyEditorProject({
      projectId: 'text-anchor-1',
      title: 'Text Anchor',
      now: '2026-12-24T00:00:00.000Z',
      width: 1080,
      height: 1920,
      fps: 30,
      durationUs: 6_000_000,
    });
    const project = {
      ...visual,
      visualObjects: {
        't-2line': {
          id: 't-2line',
          kind: 'text' as const,
          text: 'The open wants\na new plan.',
          textStyle: {
            fontFamily: 'Inter Variable',
            fontSizePx: 66,
            fontWeight: 650,
            italic: false,
            lineHeight: 1.25,
            tracking: 0,
            direction: 'ltr' as const,
            align: 'center' as const,
            fill: { kind: 'solid' as const, color: '#FFFFFF' },
            blendMode: 'normal' as const,
            opacity: 1,
          },
          transform: {
            x: 540,
            y: 500,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      },
    };
    const centered = compileTextStyleEdit(project, { objectId: 't-2line', yPx: 1350 });
    expect(centered.ok).toBe(true);
    if (!centered.ok) return;
    expect(centered.document.visualObjects['t-2line']?.transform.y).toBeGreaterThanOrEqual(1250);
    expect(centered.document.visualObjects['t-2line']?.transform.y).toBeLessThanOrEqual(1275);

    const topAnchored = compileTextStyleEdit(project, {
      objectId: 't-2line',
      yPx: 1350,
      anchorY: 'top',
    });
    expect(topAnchored.ok).toBe(true);
    if (!topAnchored.ok) return;
    expect(topAnchored.document.visualObjects['t-2line']?.transform.y).toBe(1350);
  });

  it('validates Stdio MCP italic/gradient text highlights and keyframed text.gradientPhase/text.gradientAngleDeg (FEAT-P13-02..03)', () => {
    const emeraldGradient = {
      kind: 'linear-gradient' as const,
      angleDeg: 110,
      stops: [
        { offset: 0, color: '#059669' },
        { offset: 0.5, color: '#34d399' },
        { offset: 1, color: '#a7f3d0' },
      ],
    };

    const insertOp = validateJoyMcpOperation({
      kind: 'text.insertTemplate',
      templateId: 'clean-title',
      content: 'One belief is enough.',
      startUs: 0,
      durationUs: 3_000_000,
      placementPreset: 'center',
      fontFamily: 'Plus Jakarta Sans',
      accentWord: 'belief',
      accentFontFamily: 'Cormorant Garamond',
      accentItalic: true,
      accentFill: emeraldGradient,
    });
    expect(insertOp).toMatchObject({
      kind: 'text.insertTemplate',
      accentWord: 'belief',
      accentFontFamily: 'Cormorant Garamond',
      accentItalic: true,
      accentFill: emeraldGradient,
    });

    const styleOp = validateJoyMcpOperation({
      kind: 'text.setStyle',
      objectId: 'txt-1',
      italic: false,
      highlightSpans: [
        {
          word: 'belief',
          color: '#34d399',
          fontFamily: 'Cormorant Garamond',
          italic: true,
          fill: emeraldGradient,
        },
      ],
    });
    expect(styleOp).toMatchObject({
      kind: 'text.setStyle',
      objectId: 'txt-1',
    });

    const phaseKeyframe = validateJoyMcpOperation({
      kind: 'motion.setKeyframe',
      binding: {
        ownerKind: 'visual-object',
        ownerId: 'txt-1',
        propertyId: 'text.gradientPhase',
        timeDomain: 'composition',
      },
      key: {
        kind: 'scalar',
        timeUs: 1_500_000,
        value: 0.5,
        interpolation: 'linear',
      },
    });
    expect(phaseKeyframe).toMatchObject({
      kind: 'motion.setKeyframe',
      binding: { propertyId: 'text.gradientPhase' },
    });

    const angleKeyframe = validateJoyMcpOperation({
      kind: 'motion.setKeyframe',
      binding: {
        ownerKind: 'visual-object',
        ownerId: 'txt-1',
        propertyId: 'text.gradientAngleDeg',
        timeDomain: 'composition',
      },
      key: {
        kind: 'angle',
        timeUs: 3_000_000,
        value: 165,
        interpolation: 'linear',
      },
    });
    expect(angleKeyframe).toMatchObject({
      kind: 'motion.setKeyframe',
      binding: { propertyId: 'text.gradientAngleDeg' },
    });

    const { visual } = createEmptyEditorProject({
      projectId: 'text-grad-1',
      title: 'Text Gradient',
      now: '2026-12-25T00:00:00.000Z',
      width: 1080,
      height: 1920,
      fps: 30,
      durationUs: 6_000_000,
    });
    const baseProject = {
      ...visual,
      visualObjects: {
        'txt-1': {
          id: 'txt-1',
          kind: 'text' as const,
          text: 'One belief is enough.',
          textStyle: {
            fontFamily: 'Plus Jakarta Sans',
            fontSizePx: 72,
            fontWeight: 700,
            italic: false,
            lineHeight: 1.2,
            tracking: 0,
            direction: 'ltr' as const,
            align: 'center' as const,
            fill: { kind: 'solid' as const, color: '#FFFFFF' },
            blendMode: 'normal' as const,
            opacity: 1,
          },
          transform: {
            x: 540,
            y: 960,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      },
    };
    const styled = compileTextStyleEdit(baseProject, {
      objectId: 'txt-1',
      accentWord: 'belief',
      accentFontFamily: 'Cormorant Garamond',
      accentItalic: true,
      accentFill: emeraldGradient,
    });
    expect(styled.ok).toBe(true);
    if (!styled.ok) return;
    const runs = styled.document.visualObjects['txt-1']?.textDocument?.blocks[0]?.runs ?? [];
    const beliefRun = runs.find((run) => run.text === 'belief');
    expect(beliefRun?.style).toMatchObject({
      fontFamily: 'Cormorant Garamond Variable',
      italic: true,
      fill: emeraldGradient,
    });
  });
});

describe('CLI-V123-01/04/06/07: _meta support, joy_undo schema, visualObject.remove, HTML scene.importAndPlace, and compact inspect', () => {
  it('BUG-P15-JC-02: accepts params._meta on tools/call, tools/list, and ping, and rejects non-object _meta', async () => {
    const server = await createReadyServer(createStubAdapter());

    const capsRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/call',
      params: {
        name: 'joy_capabilities',
        arguments: {},
        _meta: { progressToken: 'tok-1' },
      },
    });
    expect(capsRes?.error).toBeUndefined();
    const caps = JSON.parse(
      (capsRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as Record<string, unknown>;
    expect(caps.ok).toBe(true);
    expect(
      (caps.operations as Array<{ id: string }>).some((op) => op.id === 'visualObject.remove'),
    ).toBe(true);

    const listOpsRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 102,
      method: 'tools/call',
      params: {
        name: 'joy_list_operations',
        arguments: {},
        _meta: { progressToken: 'tok-2' },
      },
    });
    expect(listOpsRes?.error).toBeUndefined();

    const toolsListRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 103,
      method: 'tools/list',
      params: { _meta: { progressToken: 'tok-3' } },
    });
    expect(toolsListRes?.error).toBeUndefined();
    const tools = (
      toolsListRes?.result as {
        tools: Array<{ name: string; inputSchema: Record<string, unknown> }>;
      }
    ).tools;
    const undoTool = tools.find((t) => t.name === 'joy_undo');
    expect(undoTool?.inputSchema.required).toEqual([
      'projectId',
      'expectedRevision',
      'idempotencyKey',
    ]);
    expect(undoTool?.inputSchema.anyOf).toBeUndefined();

    const pingRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 104,
      method: 'ping',
      params: { _meta: { progressToken: 'tok-4' } },
    });
    expect(pingRes).toEqual({ jsonrpc: '2.0', id: 104, result: {} });

    const badMetaRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 105,
      method: 'tools/call',
      params: {
        name: 'joy_capabilities',
        arguments: {},
        _meta: 'not-an-object',
      },
    });
    expect(badMetaRes?.error).toMatchObject({
      code: -32602,
      data: { code: JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS },
    });
  });

  it('validates visualObject.remove and openfilm-0.1 HTML scene.importAndPlace inputs', () => {
    const removeOp = validateJoyMcpOperation({
      kind: 'visualObject.remove',
      objectId: 'obj-html-1',
    });
    expect(removeOp).toMatchObject({ kind: 'visualObject.remove', objectId: 'obj-html-1' });

    const htmlInline = validateJoyMcpOperation({
      kind: 'scene.importAndPlace',
      sceneId: 'hero-html',
      title: 'Hero HTML',
      html: '<!doctype html>\n<html><body><script>window.film={frame(){}}</script></body></html>',
      files: { 'style.css': 'body { margin: 0;\n color: #fff; }' },
      trackId: 'track-0',
      startUs: 0,
      durationUs: 4_000_000,
    });
    expect(htmlInline).toMatchObject({
      kind: 'scene.importAndPlace',
      sceneId: 'hero-html',
      targetTrack: 'track-0',
      startUs: 0,
      durationUs: 4_000_000,
    });

    expect(() =>
      validateJoyMcpOperation({
        kind: 'scene.importAndPlace',
        sceneDir: '..\\outside\\scene',
        targetTrack: 'new-visual-track',
        startUs: 0,
        durationUs: 2_000_000,
      }),
    ).toThrow(/confined path/iu);
  });

  it('attaches bounded compactGrounding on joy_project_inspect({ compact: true, budgetTier: "4k" })', async () => {
    const server = await createReadyServer(createStubAdapter());
    const res = await server.handleRequest({
      jsonrpc: '2.0',
      id: 106,
      method: 'tools/call',
      params: {
        name: 'joy_project_inspect',
        arguments: { projectId: 'proj-1', compact: true, budgetTier: '4k' },
        _meta: { progressToken: 'tok-compact' },
      },
    });
    expect(res?.error).toBeUndefined();
    const payload = JSON.parse(
      (res?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { ok: boolean; compactGrounding?: string };
    expect(payload.ok).toBe(true);
    expect(typeof payload.compactGrounding).toBe('string');
    expect(payload.compactGrounding).toContain('[TIMELINE GROUNDED');
    expect(payload.compactGrounding).toContain('COMP: 1080x1920@30fps');
    expect(new TextEncoder().encode(payload.compactGrounding!).byteLength).toBeLessThanOrEqual(560);
  });
});
