import { tool, type ToolSet } from 'ai';
import type { ToolCapability } from '@joy-media/agent-tools';
import { z } from 'zod';
import { DEFAULT_JOY_AGENT_LIMITS, type JoyAgentLimits } from './limits.js';
import type { JoyAgentSurface } from './contracts.js';
import {
  CEILING_JOY_AGENT_POLICY,
  assertJoyAgentPermission,
  classifyPermissionClassByName,
  type JoyAgentBudgetLedger,
  type JoyAgentPermissionClass,
  type JoyAgentPermissionPolicy,
} from './policy.js';

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const boundedText = z.string().max(4096);

const timelineOperation = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('insert'),
      id,
      assetId: id,
      trackId: id,
      startUs: z.number().int().nonnegative(),
      durationUs: z.number().int().positive().max(86_400_000_000),
      dependsOn: z.array(id).max(32).default([]),
    })
    .strict(),
  z
    .object({
      kind: z.literal('remove'),
      id,
      clipId: id,
      dependsOn: z.array(id).max(32).default([]),
    })
    .strict(),
  z
    .object({
      kind: z.literal('move'),
      id,
      clipId: id,
      trackId: id,
      startUs: z.number().int().nonnegative(),
      dependsOn: z.array(id).max(32).default([]),
    })
    .strict(),
  z
    .object({
      kind: z.literal('trim'),
      id,
      clipId: id,
      startUs: z.number().int().nonnegative(),
      endUs: z.number().int().positive(),
      dependsOn: z.array(id).max(32).default([]),
    })
    .strict(),
  z
    .object({
      kind: z.literal('split'),
      id,
      clipId: id,
      atUs: z.number().int().positive(),
      dependsOn: z.array(id).max(32).default([]),
    })
    .strict(),
]);

const documentOperation = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('set-text'),
      id,
      objectId: id,
      text: boundedText,
      dependsOn: z.array(id).max(32).default([]),
    })
    .strict(),
  z
    .object({
      kind: z.literal('set-property'),
      id,
      objectId: id,
      property: id,
      value: z.union([z.string().max(1024), z.number(), z.boolean()]),
      dependsOn: z.array(id).max(32).default([]),
    })
    .strict(),
  z
    .object({
      kind: z.literal('add-effect'),
      id,
      objectId: id,
      effectId: id,
      dependsOn: z.array(id).max(32).default([]),
    })
    .strict(),
]);

export type JoyTimelineOperation = z.infer<typeof timelineOperation>;
export type JoyDocumentOperation = z.infer<typeof documentOperation>;

export interface JoyAgentToolBridge {
  readonly readProjectSummary: () => Promise<unknown>;
  readonly readSelection: () => Promise<unknown>;
  readonly readTimelineWindow: (input: {
    readonly startUs: number;
    readonly endUs: number;
  }) => Promise<unknown>;
  readonly readAssetMetadata: (input: { readonly assetIds: readonly string[] }) => Promise<unknown>;
  readonly readStyleCatalog: () => Promise<unknown>;
  readonly proposeTimelineOperations: (input: {
    readonly operations: readonly JoyTimelineOperation[];
  }) => Promise<unknown>;
  readonly proposeDocumentOperations: (input: {
    readonly operations: readonly JoyDocumentOperation[];
  }) => Promise<unknown>;
  readonly submitPlan: () => Promise<unknown>;
  /** Optional domain readers/proposers keep media surfaces on the same bridge. */
  readonly readBrief?: () => Promise<unknown>;
  readonly readScene3d?: () => Promise<unknown>;
  readonly proposeAsset?: (input: {
    readonly assetId: string;
    readonly summary: string;
  }) => Promise<unknown>;
  readonly proposeBrief?: (input: { readonly summary: string }) => Promise<unknown>;
  readonly proposeScene3d?: (input: {
    readonly sceneId: string;
    readonly summary: string;
  }) => Promise<unknown>;
  readonly searchStock?: (
    input: {
      readonly query: string;
      readonly kind?: 'all' | 'image' | 'video' | undefined;
      readonly provider?: 'all' | 'pexels' | 'pixabay' | 'unsplash' | 'coverr' | undefined;
      readonly limit?: number | undefined;
    },
    signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly importStock?: (
    input: { readonly stockId: string },
    signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly listLocalVisualModels?: (
    input: {
      readonly kind?: 'all' | 'image' | 'video' | undefined;
      readonly query?: string | undefined;
    },
    signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly generateLocalVisual?: (
    input: {
      readonly mediaKind: 'image' | 'video';
      readonly prompt: string;
      readonly modelId?: string | undefined;
      readonly templateId?: string | undefined;
      readonly aspectRatio?: string | undefined;
      readonly resolution?: string | undefined;
      readonly durationSeconds?: number | undefined;
      readonly fps?: number | undefined;
      readonly seed?: number | undefined;
      readonly negativePrompt?: string | undefined;
      readonly steps?: number | undefined;
      readonly startAssetId?: string | undefined;
      readonly endAssetId?: string | undefined;
      readonly referenceAssetIds?: readonly string[] | undefined;
    },
    signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly getLocalVisualStatus?: (
    input: {
      readonly jobId?: string | undefined;
      readonly action?: 'status' | 'list' | 'cancel' | undefined;
    },
    signal?: AbortSignal,
  ) => Promise<unknown>;
}

export interface JoyAgentToolMetadata {
  readonly access: 'read' | 'preview' | 'submit';
  readonly permissionClass: JoyAgentPermissionClass;
  readonly capability: ToolCapability;
  readonly activityCode: string;
  readonly surface: JoyAgentSurface;
  readonly parallel: boolean;
}

export const JOY_AGENT_TOOL_METADATA: Readonly<Record<string, JoyAgentToolMetadata>> =
  Object.freeze({
    read_project_summary: {
      access: 'read',
      permissionClass: 'local-read',
      capability: 'timeline.read',
      activityCode: 'read.project-summary',
      surface: 'joy-code',
      parallel: true,
    },
    read_selection: {
      access: 'read',
      permissionClass: 'local-read',
      capability: 'timeline.read',
      activityCode: 'read.selection',
      surface: 'joy-code',
      parallel: true,
    },
    read_timeline_window: {
      access: 'read',
      permissionClass: 'local-read',
      capability: 'timeline.read',
      activityCode: 'read.timeline-window',
      surface: 'timeline',
      parallel: true,
    },
    read_asset_metadata: {
      access: 'read',
      permissionClass: 'local-read',
      capability: 'assets.read',
      activityCode: 'read.asset-metadata',
      surface: 'asset-library',
      parallel: true,
    },
    read_style_catalog: {
      access: 'read',
      permissionClass: 'local-read',
      capability: 'assets.read',
      activityCode: 'read.style-catalog',
      surface: 'creative-brief',
      parallel: true,
    },
    propose_timeline_operations: {
      access: 'preview',
      permissionClass: 'edit',
      capability: 'timeline.write',
      activityCode: 'preview.timeline',
      surface: 'timeline',
      parallel: false,
    },
    propose_document_operations: {
      access: 'preview',
      permissionClass: 'edit',
      capability: 'timeline.write',
      activityCode: 'preview.document',
      surface: 'inspector',
      parallel: false,
    },
    submit_plan: {
      access: 'submit',
      permissionClass: 'edit',
      capability: 'timeline.write',
      activityCode: 'approval.requested',
      surface: 'joy-code',
      parallel: false,
    },
    read_brief: {
      access: 'read',
      permissionClass: 'local-read',
      capability: 'timeline.read',
      activityCode: 'read.brief',
      surface: 'creative-brief',
      parallel: true,
    },
    read_scene_3d: {
      access: 'read',
      permissionClass: 'local-read',
      capability: 'render.preview',
      activityCode: 'read.scene-3d',
      surface: 'scene-3d',
      parallel: true,
    },
    propose_asset: {
      access: 'preview',
      permissionClass: 'edit',
      capability: 'assets.import',
      activityCode: 'preview.asset',
      surface: 'asset-library',
      parallel: false,
    },
    propose_brief: {
      access: 'preview',
      permissionClass: 'edit',
      capability: 'timeline.write',
      activityCode: 'preview.brief',
      surface: 'creative-brief',
      parallel: false,
    },
    propose_scene_3d: {
      access: 'preview',
      permissionClass: 'edit',
      capability: 'render.preview',
      activityCode: 'preview.scene-3d',
      surface: 'scene-3d',
      parallel: false,
    },
    stock_search: {
      access: 'read',
      permissionClass: 'network',
      capability: 'assets.read',
      activityCode: 'read.stock-search',
      surface: 'asset-library',
      parallel: true,
    },
    stock_import: {
      access: 'preview',
      permissionClass: 'network',
      capability: 'assets.import',
      activityCode: 'import.stock-asset',
      surface: 'asset-library',
      parallel: false,
    },
    local_visual_models: {
      access: 'read',
      permissionClass: 'local-generation',
      capability: 'assets.read',
      activityCode: 'read.local-visual-models',
      surface: 'asset-library',
      parallel: true,
    },
    local_visual_generate: {
      access: 'preview',
      permissionClass: 'local-generation',
      capability: 'assets.import',
      activityCode: 'generate.local-visual',
      surface: 'asset-library',
      parallel: false,
    },
    local_visual_status: {
      access: 'read',
      permissionClass: 'local-generation',
      capability: 'assets.read',
      activityCode: 'read.local-visual-status',
      surface: 'asset-library',
      parallel: true,
    },
  });

export type JoyAgentToolName = keyof typeof JOY_AGENT_TOOL_METADATA;

export function parseJoyTimelineOperations(value: unknown): readonly JoyTimelineOperation[] {
  return parseOperations(timelineOperation, value);
}

export function parseJoyDocumentOperations(value: unknown): readonly JoyDocumentOperation[] {
  return parseOperations(documentOperation, value);
}

function parseOperations<T extends z.ZodTypeAny>(schema: T, value: unknown): readonly z.infer<T>[] {
  const parsed = z
    .array(schema)
    .max(DEFAULT_JOY_AGENT_LIMITS.maxOperations)
    .parse(value) as readonly { readonly id: string; readonly dependsOn: readonly string[] }[];
  validateOperationDependencies(parsed);
  return parsed as readonly z.infer<T>[];
}

export function validateOperationDependencies(
  operations: readonly { readonly id: string; readonly dependsOn: readonly string[] }[],
): void {
  const ids = new Set(operations.map((operation) => operation.id));
  const graph = new Map(operations.map((operation) => [operation.id, operation.dependsOn]));
  for (const operation of operations) {
    if (
      operation.dependsOn.some((dependency) => !ids.has(dependency) || dependency === operation.id)
    )
      throw new Error('JOY_AGENT_INVALID_TOOL');
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (operationId: string): void => {
    if (visiting.has(operationId)) throw new Error('JOY_AGENT_INVALID_TOOL');
    if (visited.has(operationId)) return;
    visiting.add(operationId);
    for (const dependency of graph.get(operationId) ?? []) visit(dependency);
    visiting.delete(operationId);
    visited.add(operationId);
  };
  for (const operation of operations) visit(operation.id);
}

export class ReadConcurrencyGate {
  private active = 0;
  private readonly pending: Array<() => void> = [];
  private readonly maxConcurrent: number;

  constructor(maxConcurrent: number) {
    this.maxConcurrent =
      typeof maxConcurrent === 'number' && Number.isFinite(maxConcurrent) && maxConcurrent >= 1
        ? Math.floor(maxConcurrent)
        : DEFAULT_JOY_AGENT_LIMITS.maxConcurrentReads;
  }

  get limit(): number {
    return this.maxConcurrent;
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    while (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.pending.push(resolve));
    }
    this.active += 1;
    try {
      return await operation();
    } finally {
      this.active -= 1;
      this.pending.shift()?.();
    }
  }
}

function boundedResult(
  value: unknown,
  maxBytes: number,
): { readonly value: unknown; readonly bytes: number } {
  let encoded: string;
  try {
    encoded = JSON.stringify(value) ?? 'null';
  } catch {
    throw new Error('JOY_AGENT_INVALID_TOOL');
  }
  const bytes = new TextEncoder().encode(encoded).byteLength;
  if (bytes > maxBytes) throw new Error('JOY_AGENT_INVALID_TOOL');
  return { value, bytes };
}

export interface JoyAgentLocalVisualTargetMetadata {
  readonly isLanBridge?: boolean | undefined;
  readonly dataLeavesDevice?: boolean | undefined;
}

export interface CreateJoyAgentToolsOptions {
  readonly guard?: JoyAgentRunBudgetGuard;
  readonly ledger?: JoyAgentBudgetLedger;
  readonly permissionPolicy?: JoyAgentPermissionPolicy;
  readonly isApproved?: (info: {
    readonly toolId: JoyAgentToolName;
    readonly permissionClass: JoyAgentPermissionClass;
  }) => boolean;
  /** Optional local visual bridge egress metadata forwarded to `local-generation` permission checks. */
  readonly localVisualTarget?: JoyAgentLocalVisualTargetMetadata;
  /** Optional per-tool target resolver for `local-generation` permission checks. */
  readonly resolvePermissionTarget?: (info: {
    readonly toolId: JoyAgentToolName;
    readonly permissionClass: JoyAgentPermissionClass;
  }) => JoyAgentLocalVisualTargetMetadata | undefined;
  readonly abortSignal?: AbortSignal;
  readonly stageLimitMs?: number;
  readonly isFenced?: () => boolean;
  readonly onToolDispatch?: (info: {
    readonly toolId: JoyAgentToolName;
    readonly reservedToolCalls: number;
    readonly remainingRunMs: number;
    readonly stageDeadlineMs: number;
    readonly signal: AbortSignal;
  }) => void;
}

export class JoyAgentBudgetError extends Error {
  readonly code: 'BUDGET_EXHAUSTED' | 'TOOL_CALL_LIMIT_EXCEEDED' | 'JOY_AGENT_TIMEOUT';
  readonly reason: string;
  readonly remainingRunMs: number;

  constructor(
    code: 'BUDGET_EXHAUSTED' | 'TOOL_CALL_LIMIT_EXCEEDED' | 'JOY_AGENT_TIMEOUT',
    reason: string,
    remainingRunMs: number,
  ) {
    super(`${code}: ${reason}`);
    this.name = 'JoyAgentBudgetError';
    this.code = code;
    this.reason = reason;
    this.remainingRunMs = remainingRunMs;
  }
}

export interface JoyAgentRunBudgetGuard {
  readonly startedAtMs: number;
  readonly deadlineAtMs: number;
  readonly maxToolCalls: number;
  remainingRunMs(atMs?: number): number;
  effectiveStageDeadlineMs(stageLimitMs?: number, atMs?: number): number;
  reserveToolSlot(stageLimitMs?: number): {
    readonly slotNumber: number;
    readonly remainingRunMs: number;
    readonly stageDeadlineMs: number;
  };
  snapshot(): {
    readonly reservedToolCalls: number;
    readonly maxToolCalls: number;
    readonly startedAtMs: number;
    readonly deadlineAtMs: number;
    readonly remainingRunMs: number;
  };
}

export function createJoyAgentRunBudgetGuard(options: {
  readonly limits?: Partial<JoyAgentLimits>;
  readonly startedAtMs?: number;
  readonly now?: () => number;
}): JoyAgentRunBudgetGuard {
  const maxToolCalls = Math.min(
    options.limits?.maxToolCalls ?? DEFAULT_JOY_AGENT_LIMITS.maxToolCalls,
    CEILING_JOY_AGENT_POLICY.maxToolCalls,
  );
  const wallTimeMs = Math.min(
    options.limits?.wallTimeMs ?? DEFAULT_JOY_AGENT_LIMITS.wallTimeMs,
    CEILING_JOY_AGENT_POLICY.activeTimeMs,
  );
  const now = options.now ?? (() => Date.now());
  const startedAtMs = options.startedAtMs ?? now();
  const deadlineAtMs = startedAtMs + wallTimeMs;
  let lastNowMs = startedAtMs;
  let reservedToolCalls = 0;

  const monotonicNow = (atMs?: number): number => {
    const candidate = atMs ?? now();
    if (candidate > lastNowMs) lastNowMs = candidate;
    return lastNowMs;
  };

  return {
    startedAtMs,
    deadlineAtMs,
    maxToolCalls,
    remainingRunMs(atMs?: number): number {
      return Math.max(0, deadlineAtMs - monotonicNow(atMs));
    },
    effectiveStageDeadlineMs(stageLimitMs?: number, atMs?: number): number {
      const rem = Math.max(0, deadlineAtMs - monotonicNow(atMs));
      if (stageLimitMs === undefined || !Number.isFinite(stageLimitMs) || stageLimitMs <= 0) {
        return rem;
      }
      return Math.max(0, Math.min(stageLimitMs, rem));
    },
    reserveToolSlot(stageLimitMs?: number) {
      const rem = Math.max(0, deadlineAtMs - monotonicNow());
      if (rem <= 0) {
        throw new JoyAgentBudgetError('BUDGET_EXHAUSTED', 'wall-time-exhausted', 0);
      }
      if (reservedToolCalls >= maxToolCalls) {
        throw new JoyAgentBudgetError('TOOL_CALL_LIMIT_EXCEEDED', 'tool-call-limit-exceeded', rem);
      }
      reservedToolCalls += 1;
      const stageDeadlineMs =
        stageLimitMs === undefined || !Number.isFinite(stageLimitMs) || stageLimitMs <= 0
          ? rem
          : Math.max(1, Math.min(stageLimitMs, rem));
      return {
        slotNumber: reservedToolCalls,
        remainingRunMs: rem,
        stageDeadlineMs,
      };
    },
    snapshot() {
      return {
        reservedToolCalls,
        maxToolCalls,
        startedAtMs,
        deadlineAtMs,
        remainingRunMs: Math.max(0, deadlineAtMs - monotonicNow()),
      };
    },
  };
}

function runWithStageDeadline<T>(
  operation: () => Promise<T>,
  deadlineMs: number,
  parentSignal?: AbortSignal,
  isFenced?: () => boolean,
): Promise<T> {
  if (parentSignal?.aborted === true) {
    return Promise.reject(new JoyAgentBudgetError('JOY_AGENT_TIMEOUT', 'aborted', 0));
  }
  if (isFenced?.() === true) {
    return Promise.reject(new JoyAgentBudgetError('BUDGET_EXHAUSTED', 'run-fenced', 0));
  }
  if (deadlineMs <= 0) {
    return Promise.reject(new JoyAgentBudgetError('BUDGET_EXHAUSTED', 'wall-time-exhausted', 0));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new JoyAgentBudgetError('JOY_AGENT_TIMEOUT', 'aborted', 0));
    };
    const timer = setTimeout(
      () => {
        if (settled) return;
        settled = true;
        parentSignal?.removeEventListener('abort', onAbort);
        reject(new JoyAgentBudgetError('JOY_AGENT_TIMEOUT', 'stage-deadline-exceeded', 0));
      },
      Math.max(1, deadlineMs),
    );
    parentSignal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(operation)
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          parentSignal?.removeEventListener('abort', onAbort);
          if (isFenced?.() === true) {
            reject(new JoyAgentBudgetError('BUDGET_EXHAUSTED', 'late-completion-fenced', 0));
            return;
          }
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          parentSignal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
  });
}

export function createJoyAgentTools(
  bridge: JoyAgentToolBridge,
  limits: JoyAgentLimits = DEFAULT_JOY_AGENT_LIMITS,
  execution: CreateJoyAgentToolsOptions = {},
): ToolSet {
  const reads = new ReadConcurrencyGate(
    Math.max(1, Math.min(limits.maxConcurrentReads, CEILING_JOY_AGENT_POLICY.maxConcurrentReads)),
  );
  const maxPayloadBytes = Math.min(
    limits.toolPayloadBytes,
    CEILING_JOY_AGENT_POLICY.toolPayloadBytes,
  );
  const guard = execution.guard ?? createJoyAgentRunBudgetGuard({ limits });
  const runTool = async <T>(
    toolId: JoyAgentToolName,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    if (execution.abortSignal?.aborted === true) {
      throw new JoyAgentBudgetError('JOY_AGENT_TIMEOUT', 'aborted', 0);
    }
    if (execution.isFenced?.() === true) {
      throw new JoyAgentBudgetError('BUDGET_EXHAUSTED', 'run-fenced', 0);
    }
    if (execution.permissionPolicy !== undefined) {
      const permissionClass =
        JOY_AGENT_TOOL_METADATA[toolId]?.permissionClass ??
        classifyPermissionClassByName(toolId) ??
        'edit';
      const target =
        permissionClass === 'local-generation'
          ? (execution.resolvePermissionTarget?.({ toolId, permissionClass }) ??
            execution.localVisualTarget)
          : undefined;
      assertJoyAgentPermission(execution.permissionPolicy, permissionClass, {
        approved: execution.isApproved?.({ toolId, permissionClass }) === true,
        ...(target?.isLanBridge === undefined ? {} : { isLanBridge: target.isLanBridge }),
        ...(target?.dataLeavesDevice === undefined
          ? {}
          : { dataLeavesDevice: target.dataLeavesDevice }),
      });
    }
    const reserved = guard.reserveToolSlot(execution.stageLimitMs);
    const stageController = new AbortController();
    const forward = () => stageController.abort();
    execution.abortSignal?.addEventListener('abort', forward, { once: true });
    execution.onToolDispatch?.({
      toolId,
      reservedToolCalls: reserved.slotNumber,
      remainingRunMs: reserved.remainingRunMs,
      stageDeadlineMs: reserved.stageDeadlineMs,
      signal: stageController.signal,
    });
    try {
      const result = await runWithStageDeadline(
        () => operation(stageController.signal),
        reserved.stageDeadlineMs,
        stageController.signal,
        execution.isFenced,
      );
      const bounded = boundedResult(result, maxPayloadBytes);
      execution.ledger?.recordToolCall({ bytes: bounded.bytes });
      return bounded.value as T;
    } finally {
      execution.abortSignal?.removeEventListener('abort', forward);
    }
  };
  const runRead = <T>(
    toolId: JoyAgentToolName,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => runTool(toolId, (signal) => reads.run(() => operation(signal)));
  const operationLimit = Math.min(limits.maxOperations, DEFAULT_JOY_AGENT_LIMITS.maxOperations);
  return {
    read_project_summary: tool({
      description: 'Read a bounded project summary.',
      inputSchema: z.object({}).strict(),
      execute: async () => runRead('read_project_summary', bridge.readProjectSummary),
    }),
    read_selection: tool({
      description: 'Read the current bounded selection.',
      inputSchema: z.object({}).strict(),
      execute: async () => runRead('read_selection', bridge.readSelection),
    }),
    read_timeline_window: tool({
      description: 'Read a bounded timeline window.',
      inputSchema: z
        .object({ startUs: z.number().int().nonnegative(), endUs: z.number().int().positive() })
        .strict(),
      execute: async (input) =>
        runRead('read_timeline_window', () => bridge.readTimelineWindow(input)),
    }),
    read_asset_metadata: tool({
      description: 'Read bounded metadata for selected assets.',
      inputSchema: z.object({ assetIds: z.array(id).max(32) }).strict(),
      execute: async (input) =>
        runRead('read_asset_metadata', () => bridge.readAssetMetadata(input)),
    }),
    read_style_catalog: tool({
      description: 'Read the bounded style catalog.',
      inputSchema: z.object({}).strict(),
      execute: async () => runRead('read_style_catalog', bridge.readStyleCatalog),
    }),
    propose_timeline_operations: tool({
      description: 'Stage validated timeline operations for preview.',
      inputSchema: z
        .object({ operations: z.array(timelineOperation).max(operationLimit) })
        .strict(),
      execute: async (input) =>
        runTool('propose_timeline_operations', () => {
          validateOperationDependencies(input.operations);
          return bridge.proposeTimelineOperations(input);
        }),
    }),
    propose_document_operations: tool({
      description: 'Stage validated document operations for preview.',
      inputSchema: z
        .object({ operations: z.array(documentOperation).max(operationLimit) })
        .strict(),
      execute: async (input) =>
        runTool('propose_document_operations', () => {
          validateOperationDependencies(input.operations);
          return bridge.proposeDocumentOperations(input);
        }),
    }),
    read_brief: tool({
      description: 'Read the current bounded Creative Brief state.',
      inputSchema: z.object({}).strict(),
      execute: async () =>
        runRead('read_brief', () => {
          if (bridge.readBrief === undefined) throw new Error('JOY_AGENT_UNAVAILABLE');
          return bridge.readBrief();
        }),
    }),
    read_scene_3d: tool({
      description: 'Read the current bounded 3D scene state.',
      inputSchema: z.object({}).strict(),
      execute: async () =>
        runRead('read_scene_3d', () => {
          if (bridge.readScene3d === undefined) throw new Error('JOY_AGENT_UNAVAILABLE');
          return bridge.readScene3d();
        }),
    }),
    propose_asset: tool({
      description: 'Stage a bounded asset edit for explicit approval.',
      inputSchema: z.object({ assetId: id, summary: boundedText }).strict(),
      execute: async (input) =>
        runTool('propose_asset', () => {
          if (bridge.proposeAsset === undefined) throw new Error('JOY_AGENT_UNAVAILABLE');
          return bridge.proposeAsset(input);
        }),
    }),
    propose_brief: tool({
      description: 'Stage a bounded Creative Brief hand-off for review.',
      inputSchema: z.object({ summary: boundedText }).strict(),
      execute: async (input) =>
        runTool('propose_brief', () => {
          if (bridge.proposeBrief === undefined) throw new Error('JOY_AGENT_UNAVAILABLE');
          return bridge.proposeBrief(input);
        }),
    }),
    propose_scene_3d: tool({
      description: 'Stage a bounded 3D scene operation for explicit approval.',
      inputSchema: z.object({ sceneId: id, summary: boundedText }).strict(),
      execute: async (input) =>
        runTool('propose_scene_3d', () => {
          if (bridge.proposeScene3d === undefined) throw new Error('JOY_AGENT_UNAVAILABLE');
          return bridge.proposeScene3d(input);
        }),
    }),
    ...(bridge.searchStock === undefined
      ? {}
      : {
          stock_search: tool({
            description:
              'Search configured cloud stock media providers (Pexels, Pixabay, Unsplash, Coverr).',
            inputSchema: z
              .object({
                query: z.string().trim().min(1).max(200),
                kind: z.enum(['all', 'image', 'video']).optional(),
                provider: z.enum(['all', 'pexels', 'pixabay', 'unsplash', 'coverr']).optional(),
                limit: z.number().int().min(1).max(30).optional(),
              })
              .strict(),
            execute: async (input) =>
              runRead('stock_search', (signal) => bridge.searchStock!(input, signal)),
          }),
        }),
    ...(bridge.importStock === undefined
      ? {}
      : {
          stock_import: tool({
            description:
              'Download a cloud stock asset into the local Asset Library; propose timeline placement separately via standard approved edit proposals.',
            inputSchema: z
              .object({
                stockId: z
                  .string()
                  .regex(/^(pexels|pixabay|unsplash|coverr):(image|video):[A-Za-z0-9_-]{1,128}$/),
              })
              .strict(),
            execute: async (input) =>
              runTool('stock_import', (signal) => bridge.importStock!(input, signal)),
          }),
        }),
    ...(bridge.listLocalVisualModels === undefined
      ? {}
      : {
          local_visual_models: tool({
            description:
              'Discover installed local visual generation models and templates from the local WanGP bridge (0 credits, works in local-only privacy mode).',
            inputSchema: z
              .object({
                kind: z.enum(['all', 'image', 'video']).optional(),
                query: z.string().trim().max(200).optional(),
              })
              .strict(),
            execute: async (input) =>
              runRead('local_visual_models', (signal) =>
                bridge.listLocalVisualModels!(input, signal),
              ),
          }),
        }),
    ...(bridge.generateLocalVisual === undefined
      ? {}
      : {
          local_visual_generate: tool({
            description:
              'Generate a local video clip or image (T2V, I2V, or T2I) using the local WanGP bridge (0 credits, imports into Asset Library; propose timeline placement separately).',
            inputSchema: z
              .object({
                mediaKind: z.enum(['image', 'video']),
                prompt: z.string().trim().min(1).max(4096),
                modelId: z.string().trim().min(1).max(160).optional(),
                templateId: z.string().trim().min(1).max(160).optional(),
                aspectRatio: z.string().trim().min(1).max(32).optional(),
                resolution: z
                  .string()
                  .regex(/^\d{2,5}x\d{2,5}$/)
                  .optional(),
                durationSeconds: z.number().finite().positive().max(120).optional(),
                fps: z.number().int().min(1).max(120).optional(),
                seed: z.number().int().nonnegative().max(4_294_967_295).optional(),
                negativePrompt: z.string().max(2048).optional(),
                steps: z.number().int().min(1).max(200).optional(),
                startAssetId: id.optional(),
                endAssetId: id.optional(),
                referenceAssetIds: z.array(id).max(8).optional(),
              })
              .strict(),
            execute: async (input) =>
              runTool('local_visual_generate', (signal) =>
                bridge.generateLocalVisual!(input, signal),
              ),
          }),
        }),
    ...(bridge.getLocalVisualStatus === undefined
      ? {}
      : {
          local_visual_status: tool({
            description:
              'Check status, list, or cancel local WanGP visual generation jobs (0 credits, works in local-only privacy mode).',
            inputSchema: z
              .object({
                jobId: id.optional(),
                action: z.enum(['status', 'list', 'cancel']).optional(),
              })
              .strict(),
            execute: async (input) =>
              runRead('local_visual_status', (signal) =>
                bridge.getLocalVisualStatus!(input, signal),
              ),
          }),
        }),
    submit_plan: tool({
      description: 'Finalize the staged plan for JOY approval.',
      inputSchema: z.object({}).strict(),
      execute: async () => runTool('submit_plan', bridge.submitPlan),
    }),
  };
}
