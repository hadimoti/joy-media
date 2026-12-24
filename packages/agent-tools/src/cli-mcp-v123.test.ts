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
    const res = compileTextStyleEdit(project, { objectId: 't-xy', yPx: 1320 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.document.visualObjects['t-xy']?.transform.x).toBe(540);
    expect(res.document.visualObjects['t-xy']?.transform.y).toBe(1320);
  });

  it('exposes DATABASE_LOCKED error code and v1.2.3 MCP host version', () => {
    expect(JOY_MCP_ERROR_CODES.DATABASE_LOCKED).toBe('DATABASE_LOCKED');
    expect(JOY_MCP_HOST_VERSION).toBe('1.2.3');
  });
});
