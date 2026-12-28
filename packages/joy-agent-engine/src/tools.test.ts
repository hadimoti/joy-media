import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_JOY_AGENT_LIMITS } from './limits.js';
import { createJoyAgentPermissionPolicy } from './policy.js';
import {
  JOY_AGENT_TOOL_METADATA,
  createJoyAgentTools,
  parseJoyTimelineOperations,
  validateOperationDependencies,
  type JoyAgentToolBridge,
} from './tools.js';

const insert = (id: string) => ({
  kind: 'insert' as const,
  id,
  assetId: 'asset-1',
  trackId: 'track-1',
  startUs: 0,
  durationUs: 1_000_000,
  dependsOn: [],
});

function bridge(overrides: Partial<JoyAgentToolBridge> = {}): JoyAgentToolBridge {
  return {
    readProjectSummary: async () => ({ ok: true }),
    readSelection: async () => ({ ok: true }),
    readTimelineWindow: async () => ({ ok: true }),
    readAssetMetadata: async () => ({ ok: true }),
    readStyleCatalog: async () => ({ ok: true }),
    proposeTimelineOperations: async () => ({ ok: true }),
    proposeDocumentOperations: async () => ({ ok: true }),
    submitPlan: async () => ({ ok: true }),
    ...overrides,
  };
}

describe('JOY Agent tool catalog', () => {
  it('strictly rejects unknown keys and model-owned UI/network fields', () => {
    expect(() =>
      parseJoyTimelineOperations([{ ...insert('op-1'), panelId: 'timeline' }]),
    ).toThrow();
    expect(() => parseJoyTimelineOperations([{ ...insert('op-1'), selector: '.clip' }])).toThrow();
    expect(() =>
      parseJoyTimelineOperations([{ ...insert('op-1'), endpoint: 'https://provider.invalid' }]),
    ).toThrow();
    expect(() =>
      parseJoyTimelineOperations(Array.from({ length: 33 }, (_, index) => insert(`op-${index}`))),
    ).toThrow();
  });

  it('rejects unsupported operation kinds and dependency cycles', () => {
    expect(() =>
      parseJoyTimelineOperations([{ kind: 'warp', id: 'op-1', dependsOn: [] }]),
    ).toThrow();
    expect(() =>
      validateOperationDependencies([
        { id: 'a', dependsOn: ['b'] },
        { id: 'b', dependsOn: ['a'] },
      ]),
    ).toThrow('JOY_AGENT_INVALID_TOOL');
  });

  it('bounds operation strings and tool results', async () => {
    expect(() =>
      parseJoyTimelineOperations([{ ...insert('op-1'), assetId: 'x'.repeat(129) }]),
    ).toThrow();
    const tools = createJoyAgentTools(
      bridge({
        readProjectSummary: async () => 'x'.repeat(DEFAULT_JOY_AGENT_LIMITS.toolPayloadBytes + 1),
      }),
    );
    await expect(
      (tools.read_project_summary as { execute: () => Promise<unknown> }).execute(),
    ).rejects.toThrow('JOY_AGENT_INVALID_TOOL');
  });

  it('only marks read tools parallel and caps concurrent reads at two', async () => {
    expect(
      Object.values(JOY_AGENT_TOOL_METADATA)
        .filter((metadata) => metadata.parallel)
        .every((metadata) => metadata.access === 'read'),
    ).toBe(true);
    let active = 0;
    let maximum = 0;
    const tools = createJoyAgentTools(
      bridge({
        readProjectSummary: async () => {
          active += 1;
          maximum = Math.max(maximum, active);
          await new Promise((resolve) => setTimeout(resolve, 5));
          active -= 1;
          return { ok: true };
        },
      }),
    );
    const execute = (tools.read_project_summary as { execute: () => Promise<unknown> }).execute;
    await Promise.all([execute(), execute(), execute(), execute()]);
    expect(maximum).toBeLessThanOrEqual(2);
  });

  it('serializes proposal tools and forwards only validated operations', async () => {
    const propose = vi.fn(async () => ({ accepted: true }));
    const tools = createJoyAgentTools(bridge({ proposeTimelineOperations: propose }));
    const execute = (
      tools.propose_timeline_operations as { execute: (input: unknown) => Promise<unknown> }
    ).execute;
    await execute({ operations: [insert('op-1')] });
    expect(propose).toHaveBeenCalledWith({ operations: [insert('op-1')] });
    const inputSchema = (
      tools.propose_timeline_operations as { inputSchema: { parse: (input: unknown) => unknown } }
    ).inputSchema;
    expect(() => inputSchema.parse({ operations: [{ ...insert('op-1'), headers: {} }] })).toThrow();
  });

  it('exposes bounded domain tools without granting them a default executor', async () => {
    const readBrief = vi.fn(async () => ({ request: 'brief' }));
    const tools = createJoyAgentTools(bridge({ readBrief }));
    expect(JOY_AGENT_TOOL_METADATA.read_brief?.surface).toBe('creative-brief');
    expect(JOY_AGENT_TOOL_METADATA.propose_scene_3d?.access).toBe('preview');
    const read = (tools.read_brief as { execute: () => Promise<unknown> }).execute;
    await expect(read()).resolves.toEqual({ request: 'brief' });
    const propose = (
      tools.propose_asset as {
        execute: (input: unknown) => Promise<unknown>;
      }
    ).execute;
    await expect(propose({ assetId: 'asset-1', summary: 'retime' })).rejects.toThrow(
      'JOY_AGENT_UNAVAILABLE',
    );
  });

  it('registers local_visual_* tools under local-generation permission class and allows them in local-only privacy mode', async () => {
    const listModels = vi.fn(async () => ({ models: [{ modelId: 'wan22_i2v_14b' }] }));
    const generateLocal = vi.fn(async () => ({ jobId: 'job-1', phase: 'queued' }));
    const getStatus = vi.fn(async () => ({ jobId: 'job-1', phase: 'completed' }));
    const searchStock = vi.fn(async () => ({ items: [] }));

    expect(JOY_AGENT_TOOL_METADATA.local_visual_models?.permissionClass).toBe('local-generation');
    expect(JOY_AGENT_TOOL_METADATA.local_visual_generate?.permissionClass).toBe('local-generation');
    expect(JOY_AGENT_TOOL_METADATA.local_visual_status?.permissionClass).toBe('local-generation');
    expect(JOY_AGENT_TOOL_METADATA.local_visual_models?.parallel).toBe(true);
    expect(JOY_AGENT_TOOL_METADATA.local_visual_status?.parallel).toBe(true);
    expect(JOY_AGENT_TOOL_METADATA.local_visual_generate?.parallel).toBe(false);

    const localOnlyPolicy = createJoyAgentPermissionPolicy({
      executionMode: 'preview-and-approve',
      privacyMode: 'local-only',
    });

    const tools = createJoyAgentTools(
      bridge({
        listLocalVisualModels: listModels,
        generateLocalVisual: generateLocal,
        getLocalVisualStatus: getStatus,
        searchStock,
      }),
      DEFAULT_JOY_AGENT_LIMITS,
      {
        permissionPolicy: localOnlyPolicy,
        isApproved: ({ permissionClass }) => permissionClass === 'local-generation',
      },
    );

    await expect(
      (tools.local_visual_models as { execute: (input: unknown) => Promise<unknown> }).execute({
        kind: 'video',
      }),
    ).resolves.toEqual({ models: [{ modelId: 'wan22_i2v_14b' }] });

    await expect(
      (tools.local_visual_generate as { execute: (input: unknown) => Promise<unknown> }).execute({
        mediaKind: 'video',
        prompt: 'Golden hour skyline',
        modelId: 'wan22_i2v_14b',
        resolution: '720x1280',
        durationSeconds: 4,
      }),
    ).resolves.toEqual({ jobId: 'job-1', phase: 'queued' });

    await expect(
      (tools.local_visual_status as { execute: (input: unknown) => Promise<unknown> }).execute({
        jobId: 'job-1',
        action: 'status',
      }),
    ).resolves.toEqual({ jobId: 'job-1', phase: 'completed' });

    // Network stock_search stays blocked in local-only privacy mode.
    await expect(
      (tools.stock_search as { execute: (input: unknown) => Promise<unknown> }).execute({
        query: 'skyline',
      }),
    ).rejects.toThrow('JOY_AGENT_PERMISSION_DENIED');

    // Schema strictly rejects malformed resolution and extra keys.
    const genSchema = (
      tools.local_visual_generate as { inputSchema: { parse: (input: unknown) => unknown } }
    ).inputSchema;
    expect(() =>
      genSchema.parse({ mediaKind: 'video', prompt: 'ok', resolution: 'bad-res' }),
    ).toThrow();
    expect(() =>
      genSchema.parse({ mediaKind: 'video', prompt: 'ok', endpoint: 'https://evil.invalid' }),
    ).toThrow();

    // local-only privacy mode rejects LAN local visual targets even when approved.
    const lanTools = createJoyAgentTools(
      bridge({
        listLocalVisualModels: listModels,
        generateLocalVisual: generateLocal,
        getLocalVisualStatus: getStatus,
      }),
      DEFAULT_JOY_AGENT_LIMITS,
      {
        permissionPolicy: localOnlyPolicy,
        isApproved: ({ permissionClass }) => permissionClass === 'local-generation',
        localVisualTarget: { isLanBridge: true, dataLeavesDevice: true },
      },
    );
    await expect(
      (lanTools.local_visual_generate as { execute: (input: unknown) => Promise<unknown> }).execute(
        {
          mediaKind: 'video',
          prompt: 'Golden hour skyline',
        },
      ),
    ).rejects.toThrow('local-only-blocks-lan-generation');

    const dynamicLanTools = createJoyAgentTools(
      bridge({
        generateLocalVisual: generateLocal,
      }),
      DEFAULT_JOY_AGENT_LIMITS,
      {
        permissionPolicy: localOnlyPolicy,
        isApproved: ({ permissionClass }) => permissionClass === 'local-generation',
        resolvePermissionTarget: ({ permissionClass }) =>
          permissionClass === 'local-generation' ? { dataLeavesDevice: true } : undefined,
      },
    );
    await expect(
      (
        dynamicLanTools.local_visual_generate as { execute: (input: unknown) => Promise<unknown> }
      ).execute({
        mediaKind: 'image',
        prompt: 'Portrait',
      }),
    ).rejects.toThrow('local-only-blocks-lan-generation');
  });
});
