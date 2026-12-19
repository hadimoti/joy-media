import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AcpWriteApprovalPolicy } from '@joy-media/joy-agent-engine';
import {
  DesktopSkillSessionError,
  isVerifiedJoyWindowTitle,
  type DesktopBrowserWindowLike,
  type DesktopSkillCoordinator,
  type DesktopWorkspaceState,
} from '../agent-skill-session.js';
import type { GenerationCreditQuote } from '../providers/generation/adapter-contract.js';
import { computeGenerationApprovalDigest } from '../providers/generation/durable-job-queue.js';
import type { AcpMcpServerDescriptor } from './vendor/openfilm/agents.js';
import { listenLocal } from './vendor/openfilm/listen-local.js';

export const JOY_LIVE_MCP_PROTOCOL_VERSION = '2025-03-26' as const;
export const JOY_LIVE_MCP_MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface LiveEditorStagedProposal {
  readonly proposalId: string;
  readonly toolName: string;
  readonly projectId: string;
  readonly destructive: boolean;
  readonly summary: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface LiveEditorChargeableSubmitRequest {
  readonly providerId: 'runway' | 'kling';
  readonly projectId: string;
  readonly durableJobId: string;
  readonly approvedRootId?: string | undefined;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly modelId: string;
  readonly mediaKind: 'image' | 'video';
  readonly prompt: string;
  readonly opaqueInputAssetRefs?: readonly string[] | undefined;
  readonly quantity?: number | undefined;
  readonly durationSeconds?: number | undefined;
  readonly aspectRatio?: string | undefined;
  readonly quote?: GenerationCreditQuote | undefined;
  readonly approvalDigest?: string | undefined;
}

export interface LiveEditorRpcAdapter {
  inspectProject(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
  discoverTargets(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
  applyEdit(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
  undoEdit(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
  writeHtmlScene?(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
  inspectHtmlSceneFrame?(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
  quotePersonalGeneration?(
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<{
    readonly durableJobId: string;
    readonly quote: GenerationCreditQuote;
    readonly approvalDigest: string;
  }>;
  submitApprovedPersonalGeneration?(
    request: LiveEditorChargeableSubmitRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
}

export interface JoyLiveMcpBridgeOptions {
  readonly coordinator: DesktopSkillCoordinator;
  readonly rpc: LiveEditorRpcAdapter;
  readonly writeApprovalPolicy?: AcpWriteApprovalPolicy | undefined;
  /** Optional explicit user-approved proposal IDs or callback deciding whether a staged proposal was approved. */
  readonly onStageProposal?: ((proposal: LiveEditorStagedProposal) => void) | undefined;
  /** Checks whether a PA-Q approvalDigest has been explicitly approved by the operator. */
  readonly isSpendDigestApproved?:
    ((approvalDigest: string, providerId: 'runway' | 'kling') => boolean) | undefined;
  readonly onSpendBlocked?:
    | ((info: {
        readonly providerId: string;
        readonly code: string;
        readonly reason: string;
      }) => void)
    | undefined;
  readonly nowMs?: (() => number) | undefined;
}

const DESTRUCTIVE_OPERATION_KINDS: ReadonlySet<string> = new Set([
  'delete_clip',
  'remove_clip',
  'delete_track',
  'remove_track',
  'clear_timeline',
  'replace_timeline',
  'ripple_delete',
  'batch_delete',
  'purge_project',
  'delete_scene',
  'delete_asset',
]);

export function isDestructiveTimelineEdit(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): boolean {
  if (args['destructive'] === true) return true;
  if (toolName !== 'joy_edit') return false;
  const op = args['operation'];
  if (op && typeof op === 'object' && !Array.isArray(op)) {
    const kind = String((op as Record<string, unknown>)['kind'] ?? '').toLowerCase();
    if (DESTRUCTIVE_OPERATION_KINDS.has(kind)) return true;
    if (/^(?:delete|remove|clear|purge|ripple_delete|replace_timeline)/i.test(kind)) return true;
  }
  const opKind =
    typeof args['operationKind'] === 'string' ? args['operationKind'].toLowerCase() : '';
  if (
    opKind &&
    (DESTRUCTIVE_OPERATION_KINDS.has(opKind) || /^(?:delete|remove|clear|purge)/i.test(opKind))
  ) {
    return true;
  }
  return false;
}

export interface PaQSpendGateVerdict {
  readonly allowed: boolean;
  readonly code?: 'UNKNOWN_PRICE_BLOCKED' | 'PA_Q_SPEND_APPROVAL_REQUIRED' | undefined;
  readonly reason?: string | undefined;
}

/**
 * PA-Q hard spend gate for Runway / Kling chargeable generation submissions.
 * Blocks any submission lacking a credible, non-expired, account-bound credit quote (`known: true`,
 * `blocksCharge: false`) and a matching, operator-approved `approvalDigest`.
 */
export function evaluatePaQSpendGate(
  request: Partial<LiveEditorChargeableSubmitRequest>,
  options: {
    readonly isSpendDigestApproved?:
      ((digest: string, providerId: 'runway' | 'kling') => boolean) | undefined;
    readonly nowMs?: number | undefined;
  } = {},
): PaQSpendGateVerdict {
  const providerId = request.providerId;
  if (providerId !== 'runway' && providerId !== 'kling') {
    return {
      allowed: false,
      code: 'PA_Q_SPEND_APPROVAL_REQUIRED',
      reason: `Unsupported chargeable personal generation provider "${String(providerId ?? '')}".`,
    };
  }

  const quote = request.quote;
  if (!quote || !quote.known || quote.blocksCharge) {
    return {
      allowed: false,
      code: 'UNKNOWN_PRICE_BLOCKED',
      reason:
        'Chargeable Runway/Kling generation is blocked (PA-Q) until a credible account-bound credit quote is obtained.',
    };
  }

  if (
    typeof request.accountRefId !== 'string' ||
    request.accountRefId.trim().length === 0 ||
    typeof request.connectionGeneration !== 'number' ||
    quote.accountRefId !== request.accountRefId ||
    quote.connectionGeneration !== request.connectionGeneration
  ) {
    return {
      allowed: false,
      code: 'UNKNOWN_PRICE_BLOCKED',
      reason: 'Credit quote does not match the active account binding and connection generation.',
    };
  }

  if (!Number.isFinite(quote.estimatedCredits) || quote.estimatedCredits < 0) {
    return {
      allowed: false,
      code: 'UNKNOWN_PRICE_BLOCKED',
      reason: 'Credit quote lacks a credible numeric estimate.',
    };
  }

  const now = options.nowMs ?? Date.now();
  if (
    quote.expiresAt !== undefined &&
    Number.isFinite(Date.parse(quote.expiresAt)) &&
    Date.parse(quote.expiresAt) <= now
  ) {
    return {
      allowed: false,
      code: 'PA_Q_SPEND_APPROVAL_REQUIRED',
      reason:
        'Credit quote has expired; obtain a fresh quote and operator approval before submitting.',
    };
  }

  if (
    typeof request.approvalDigest !== 'string' ||
    request.approvalDigest.trim().length < 16 ||
    typeof request.durableJobId !== 'string' ||
    request.durableJobId.trim().length === 0 ||
    typeof request.projectId !== 'string' ||
    typeof request.modelId !== 'string' ||
    typeof request.prompt !== 'string' ||
    (request.mediaKind !== 'image' && request.mediaKind !== 'video')
  ) {
    return {
      allowed: false,
      code: 'PA_Q_SPEND_APPROVAL_REQUIRED',
      reason:
        'Chargeable Runway/Kling submission requires an explicit operator-approved PA-Q quote approvalDigest.',
    };
  }

  const expectedDigest = computeGenerationApprovalDigest({
    durableJobId: request.durableJobId,
    projectId: request.projectId,
    approvedRootId: request.approvedRootId ?? 'default',
    providerId,
    accountRefId: request.accountRefId,
    connectionGeneration: request.connectionGeneration,
    modelId: request.modelId,
    mediaKind: request.mediaKind,
    prompt: request.prompt,
    opaqueInputAssetRefs: request.opaqueInputAssetRefs ?? [],
    quantity: request.quantity ?? 1,
    ...(request.durationSeconds === undefined ? {} : { durationSeconds: request.durationSeconds }),
    ...(request.aspectRatio === undefined ? {} : { aspectRatio: request.aspectRatio }),
    ...(quote.quoteId ? { quoteId: quote.quoteId } : {}),
    estimatedCredits: quote.estimatedCredits,
  });

  if (expectedDigest !== request.approvalDigest) {
    return {
      allowed: false,
      code: 'PA_Q_SPEND_APPROVAL_REQUIRED',
      reason: 'PA-Q approvalDigest does not match the quoted Runway/Kling request parameters.',
    };
  }

  if (
    !options.isSpendDigestApproved ||
    !options.isSpendDigestApproved(request.approvalDigest, providerId)
  ) {
    return {
      allowed: false,
      code: 'PA_Q_SPEND_APPROVAL_REQUIRED',
      reason: 'Operator has not explicitly approved this PA-Q credit quote.',
    };
  }

  return { allowed: true };
}

const LIVE_MCP_TOOLS = Object.freeze([
  {
    name: 'joy_project_inspect',
    description: 'Inspect the live open JOY Media Desktop project state (including unsaved edits).',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } } },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'joy_project_targets',
    description:
      'Discover tracks, clips, objects, markers, captions, scenes, and assets in the live project.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        kind: { type: 'string' },
        offset: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'joy_edit',
    description:
      'Apply or stage a transactional, undoable timeline/project edit in the live JOY Media Desktop window.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        expectedRevision: { type: 'string' },
        idempotencyKey: { type: 'string' },
        operation: { type: 'object' },
        approvedProposalId: { type: 'string' },
      },
      required: ['operation'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: 'joy_undo',
    description: 'Undo the latest transactional edit in the live JOY Media Desktop window.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        expectedRevision: { type: 'string' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'joy_scene_write_html',
    description: 'Create or update a freeform HTML scene in the live JOY Media Desktop project.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        sceneId: { type: 'string' },
        title: { type: 'string' },
        html: { type: 'string' },
        width: { type: 'integer' },
        height: { type: 'integer' },
        fps: { type: 'number' },
        durationUs: { type: 'integer' },
      },
      required: ['html'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'joy_scene_inspect_frame',
    description: 'Render and inspect a single frame of an HTML scene at timeUs.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        sceneId: { type: 'string' },
        timeUs: { type: 'integer' },
      },
      required: ['sceneId'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'joy_personal_generation_quote',
    description:
      'Request a PA-Q credit quote for Runway or Kling media generation before asking user approval.',
    inputSchema: {
      type: 'object',
      properties: {
        providerId: { type: 'string', enum: ['runway', 'kling'] },
        projectId: { type: 'string' },
        modelId: { type: 'string' },
        mediaKind: { type: 'string', enum: ['image', 'video'] },
        prompt: { type: 'string' },
        durationSeconds: { type: 'number' },
        aspectRatio: { type: 'string' },
      },
      required: ['providerId', 'modelId', 'mediaKind', 'prompt'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'joy_personal_generation_submit',
    description:
      'Submit a previously quoted and operator-approved Runway or Kling media generation job (enforces PA-Q spend gate).',
    inputSchema: {
      type: 'object',
      properties: {
        providerId: { type: 'string', enum: ['runway', 'kling'] },
        projectId: { type: 'string' },
        durableJobId: { type: 'string' },
        accountRefId: { type: 'string' },
        connectionGeneration: { type: 'integer' },
        modelId: { type: 'string' },
        mediaKind: { type: 'string', enum: ['image', 'video'] },
        prompt: { type: 'string' },
        quote: { type: 'object' },
        approvalDigest: { type: 'string' },
      },
      required: ['providerId', 'modelId', 'mediaKind', 'prompt'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
]);

export interface JoyLiveMcpBridge {
  readonly port: number;
  readonly url: string;
  readonly token: string;
  readonly writeApprovalPolicy: AcpWriteApprovalPolicy;
  getWriteApprovalPolicy(): AcpWriteApprovalPolicy;
  setWriteApprovalPolicy(policy: AcpWriteApprovalPolicy): void;
  approveProposal(proposalId: string): boolean;
  listStagedProposals(): readonly LiveEditorStagedProposal[];
  getMcpServerDescriptor(): AcpMcpServerDescriptor;
  close(): Promise<void>;
}

function constantTimeTokenMatch(header: string | undefined, expectedToken: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false;
  const presented = Buffer.from(header.slice('Bearer '.length), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (presented.byteLength !== expected.byteLength) return false;
  return timingSafeEqual(presented, expected);
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request payload too large.'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8'),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function toolResultPayload(data: unknown, isError = false): Record<string, unknown> {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Starts the 127.0.0.1 loopback HTTP/JSON-RPC MCP Bridge authenticated with a per-session 256-bit
 * bearer token and bound to the active Desktop BrowserWindow coordinator.
 */
export async function startJoyLiveMcpBridge(
  options: JoyLiveMcpBridgeOptions,
): Promise<JoyLiveMcpBridge> {
  const token = randomBytes(32).toString('hex');
  let policy: AcpWriteApprovalPolicy = options.writeApprovalPolicy ?? 'staged-proposal';
  const stagedProposals = new Map<string, LiveEditorStagedProposal>();
  const approvedProposalIds = new Set<string>();
  const nowMs = options.nowMs ?? (() => Date.now());

  const handleToolCall = async (
    name: string,
    rawArgs: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const active = options.coordinator.getActiveWindowBinding();
    if (!active) {
      return toolResultPayload(
        {
          code: 'PROJECT_SESSION_CLOSED',
          message: 'No active JOY Media Desktop project window is open.',
        },
        true,
      );
    }

    const projectId =
      typeof rawArgs['projectId'] === 'string' && rawArgs['projectId'].trim().length > 0
        ? rawArgs['projectId'].trim()
        : active.projectId;
    const requestId = `live-mcp-${randomUUID()}`;

    // PA-Q Spend Gate for Runway / Kling chargeable generation submissions
    if (name === 'joy_personal_generation_submit') {
      const submitReq: Partial<LiveEditorChargeableSubmitRequest> = {
        providerId: rawArgs['providerId'] as 'runway' | 'kling',
        projectId,
        durableJobId:
          typeof rawArgs['durableJobId'] === 'string' ? rawArgs['durableJobId'] : randomUUID(),
        ...(typeof rawArgs['approvedRootId'] === 'string'
          ? { approvedRootId: rawArgs['approvedRootId'] }
          : {}),
        ...(Array.isArray(rawArgs['opaqueInputAssetRefs'])
          ? {
              opaqueInputAssetRefs: rawArgs['opaqueInputAssetRefs'].filter(
                (x): x is string => typeof x === 'string',
              ),
            }
          : {}),
        ...(typeof rawArgs['quantity'] === 'number' ? { quantity: rawArgs['quantity'] } : {}),
        ...(typeof rawArgs['accountRefId'] === 'string'
          ? { accountRefId: rawArgs['accountRefId'] }
          : {}),
        ...(typeof rawArgs['connectionGeneration'] === 'number'
          ? { connectionGeneration: rawArgs['connectionGeneration'] }
          : {}),
        ...(typeof rawArgs['modelId'] === 'string' ? { modelId: rawArgs['modelId'] } : {}),
        ...(rawArgs['mediaKind'] === 'image' || rawArgs['mediaKind'] === 'video'
          ? { mediaKind: rawArgs['mediaKind'] }
          : {}),
        ...(typeof rawArgs['prompt'] === 'string' ? { prompt: rawArgs['prompt'] } : {}),
        ...(typeof rawArgs['durationSeconds'] === 'number'
          ? { durationSeconds: rawArgs['durationSeconds'] }
          : {}),
        ...(typeof rawArgs['aspectRatio'] === 'string'
          ? { aspectRatio: rawArgs['aspectRatio'] }
          : {}),
        ...(rawArgs['quote'] && typeof rawArgs['quote'] === 'object'
          ? { quote: rawArgs['quote'] as GenerationCreditQuote }
          : {}),
        ...(typeof rawArgs['approvalDigest'] === 'string'
          ? { approvalDigest: rawArgs['approvalDigest'] }
          : {}),
      };

      const verdict = evaluatePaQSpendGate(submitReq, {
        isSpendDigestApproved: options.isSpendDigestApproved,
        nowMs: nowMs(),
      });
      if (!verdict.allowed) {
        const code = verdict.code ?? 'PA_Q_SPEND_APPROVAL_REQUIRED';
        const reason = verdict.reason ?? 'PA-Q spend approval required.';
        options.onSpendBlocked?.({
          providerId: String(rawArgs['providerId'] ?? 'unknown'),
          code,
          reason,
        });
        return toolResultPayload(
          {
            code,
            blocked: true,
            providerId: rawArgs['providerId'] ?? null,
            message: reason,
          },
          true,
        );
      }

      if (!options.rpc.submitApprovedPersonalGeneration) {
        return toolResultPayload(
          {
            code: 'MCP_TOOL_ERROR',
            message: 'Personal media generation submission is unavailable in this Desktop session.',
          },
          true,
        );
      }

      try {
        const submitted = await options.coordinator.runWindowBoundOperation({
          windowId: active.windowId,
          projectId,
          requestId,
          requireWritable: true,
          run: (signal) =>
            options.rpc.submitApprovedPersonalGeneration!(
              submitReq as LiveEditorChargeableSubmitRequest,
              signal,
            ),
        });
        return toolResultPayload(submitted, false);
      } catch (error) {
        return formatBridgeError(error);
      }
    }

    if (name === 'joy_personal_generation_quote') {
      if (!options.rpc.quotePersonalGeneration) {
        return toolResultPayload(
          {
            code: 'MCP_TOOL_ERROR',
            message: 'Personal media generation quoting is unavailable in this Desktop session.',
          },
          true,
        );
      }
      try {
        const quoted = await options.coordinator.runWindowBoundOperation({
          windowId: active.windowId,
          projectId,
          requestId,
          requireWritable: false,
          run: (signal) => options.rpc.quotePersonalGeneration!({ ...rawArgs, projectId }, signal),
        });
        return toolResultPayload(quoted, false);
      } catch (error) {
        return formatBridgeError(error);
      }
    }

    if (name === 'joy_project_inspect') {
      try {
        const inspectProjectId = active.projectId;
        const data = await options.coordinator.runWindowBoundOperation({
          windowId: active.windowId,
          projectId: inspectProjectId,
          requestId,
          requireWritable: false,
          run: (signal) =>
            options.rpc.inspectProject(
              {
                ...rawArgs,
                projectId: inspectProjectId,
                ...(typeof rawArgs['projectId'] === 'string'
                  ? { requestedProjectId: rawArgs['projectId'] }
                  : {}),
              },
              signal,
            ),
        });
        return toolResultPayload(data, false);
      } catch (error) {
        return formatBridgeError(error);
      }
    }

    if (name === 'joy_project_targets') {
      try {
        const inspectProjectId = active.projectId;
        const data = await options.coordinator.runWindowBoundOperation({
          windowId: active.windowId,
          projectId: inspectProjectId,
          requestId,
          requireWritable: false,
          run: (signal) =>
            options.rpc.discoverTargets(
              {
                ...rawArgs,
                projectId: inspectProjectId,
                ...(typeof rawArgs['projectId'] === 'string'
                  ? { requestedProjectId: rawArgs['projectId'] }
                  : {}),
              },
              signal,
            ),
        });
        return toolResultPayload(data, false);
      } catch (error) {
        return formatBridgeError(error);
      }
    }

    if (name === 'joy_scene_inspect_frame') {
      if (!options.rpc.inspectHtmlSceneFrame) {
        return toolResultPayload(
          { code: 'MCP_TOOL_ERROR', message: 'HTML scene frame inspection is unavailable.' },
          true,
        );
      }
      try {
        const data = await options.coordinator.runWindowBoundOperation({
          windowId: active.windowId,
          projectId,
          requestId,
          requireWritable: false,
          run: (signal) => options.rpc.inspectHtmlSceneFrame!({ ...rawArgs, projectId }, signal),
        });
        return toolResultPayload(data, false);
      } catch (error) {
        return formatBridgeError(error);
      }
    }

    if (name === 'joy_undo') {
      try {
        const data = await options.coordinator.runWindowBoundOperation({
          windowId: active.windowId,
          projectId,
          requestId,
          requireWritable: true,
          run: (signal) => options.rpc.undoEdit({ ...rawArgs, projectId }, signal),
        });
        return toolResultPayload(data, false);
      } catch (error) {
        return formatBridgeError(error);
      }
    }

    if (name === 'joy_edit' || name === 'joy_scene_write_html') {
      const destructive = isDestructiveTimelineEdit(name, rawArgs);
      const approvedProposalId =
        typeof rawArgs['approvedProposalId'] === 'string'
          ? rawArgs['approvedProposalId']
          : undefined;
      const isPreApproved =
        approvedProposalId !== undefined && approvedProposalIds.has(approvedProposalId);

      const mustStage =
        !isPreApproved &&
        (destructive ||
          ((name === 'joy_edit' || name === 'joy_scene_write_html') &&
            policy === 'staged-proposal'));

      if (mustStage) {
        const proposalId = `prop-${randomUUID().slice(0, 12)}`;
        const opKind =
          rawArgs['operation'] &&
          typeof rawArgs['operation'] === 'object' &&
          typeof (rawArgs['operation'] as Record<string, unknown>)['kind'] === 'string'
            ? String((rawArgs['operation'] as Record<string, unknown>)['kind'])
            : name;
        const proposal: LiveEditorStagedProposal = {
          proposalId,
          toolName: name,
          projectId,
          destructive,
          summary: destructive
            ? `Staged destructive edit (${opKind}) awaiting operator approval`
            : `Staged edit (${opKind}) under staged-proposal policy`,
          arguments: { ...rawArgs, projectId },
          createdAt: new Date(nowMs()).toISOString(),
        };
        stagedProposals.set(proposalId, proposal);
        options.onStageProposal?.(proposal);
        return toolResultPayload(
          {
            staged: true,
            requiresApproval: true,
            proposalId,
            policy,
            destructive,
            summary: proposal.summary,
          },
          false,
        );
      }

      if (isPreApproved && approvedProposalId) {
        const stored = stagedProposals.get(approvedProposalId);
        if (!stored || stored.toolName !== name || stored.projectId !== projectId) {
          return toolResultPayload(
            {
              code: 'PROPOSAL_ARGUMENTS_MISMATCH',
              message: 'Approved proposal does not match the requested tool or project.',
            },
            true,
          );
        }
        const submittedWithoutApproval: Record<string, unknown> = { ...rawArgs, projectId };
        delete submittedWithoutApproval['approvedProposalId'];
        const storedWithoutApproval: Record<string, unknown> = { ...stored.arguments };
        delete storedWithoutApproval['approvedProposalId'];
        if (canonicalJson(submittedWithoutApproval) !== canonicalJson(storedWithoutApproval)) {
          return toolResultPayload(
            {
              code: 'PROPOSAL_ARGUMENTS_MISMATCH',
              message: 'Submitted arguments do not match the operator-approved staged proposal.',
            },
            true,
          );
        }
        approvedProposalIds.delete(approvedProposalId);
        stagedProposals.delete(approvedProposalId);
      }

      const executionArgs =
        isPreApproved && approvedProposalId ? { ...rawArgs, projectId } : { ...rawArgs, projectId };

      try {
        const data = await options.coordinator.runWindowBoundOperation({
          windowId: active.windowId,
          projectId,
          requestId,
          requireWritable: true,
          run: (signal) =>
            name === 'joy_scene_write_html' && options.rpc.writeHtmlScene
              ? options.rpc.writeHtmlScene(executionArgs, signal)
              : options.rpc.applyEdit(executionArgs, signal),
        });
        return toolResultPayload(data, false);
      } catch (error) {
        return formatBridgeError(error);
      }
    }

    return toolResultPayload(
      { code: 'MCP_TOOL_ERROR', message: `Unknown JOY Media live MCP tool "${name}".` },
      true,
    );
  };

  const server = http.createServer(async (req, res) => {
    if (!constantTimeTokenMatch(req.headers.authorization, token)) {
      writeJson(res, 401, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized: missing or invalid bearer token.' },
      });
      return;
    }

    if (req.method === 'GET' && req.url === '/health') {
      writeJson(res, 200, { ok: true, policy });
      return;
    }

    if (req.method !== 'POST' || (req.url !== '/mcp' && req.url !== '/')) {
      writeJson(res, 405, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Method not allowed; use POST /mcp.' },
      });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readRequestBody(req, JOY_LIVE_MCP_MAX_BODY_BYTES);
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode === 413 ? 413 : 400;
      writeJson(res, status, {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32600,
          message: error instanceof Error ? error.message : 'Failed to read request body.',
        },
      });
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      const json: unknown = JSON.parse(rawBody);
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        throw new Error('JSON-RPC payload must be an object.');
      }
      parsed = json as Record<string, unknown>;
    } catch {
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON.' },
      });
      return;
    }

    const id = parsed['id'] ?? null;
    const method = typeof parsed['method'] === 'string' ? parsed['method'] : '';
    const params =
      parsed['params'] && typeof parsed['params'] === 'object' && !Array.isArray(parsed['params'])
        ? (parsed['params'] as Record<string, unknown>)
        : {};

    if (method === 'notifications/initialized') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === 'initialize') {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: JOY_LIVE_MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'joy-media-live', version: '1.2.0' },
        },
      });
      return;
    }

    if (method === 'ping') {
      writeJson(res, 200, { jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: { tools: LIVE_MCP_TOOLS },
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = typeof params['name'] === 'string' ? params['name'] : '';
      const toolArgs =
        params['arguments'] &&
        typeof params['arguments'] === 'object' &&
        !Array.isArray(params['arguments'])
          ? (params['arguments'] as Record<string, unknown>)
          : {};
      const result = await handleToolCall(toolName, toolArgs);
      writeJson(res, 200, { jsonrpc: '2.0', id, result });
      return;
    }

    writeJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  });

  const port = await listenLocal(server, 0);
  const url = `http://127.0.0.1:${port}/mcp`;

  return {
    port,
    url,
    token,
    get writeApprovalPolicy() {
      return policy;
    },
    getWriteApprovalPolicy: () => policy,
    setWriteApprovalPolicy: (next) => {
      policy = next;
    },
    approveProposal: (proposalId) => {
      if (!stagedProposals.has(proposalId)) return false;
      approvedProposalIds.add(proposalId);
      return true;
    },
    listStagedProposals: () => [...stagedProposals.values()],
    getMcpServerDescriptor: () => ({
      type: 'http',
      name: 'joy-media-live',
      url,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
    }),
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      }),
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
}

function formatBridgeError(error: unknown): Record<string, unknown> {
  if (error instanceof DesktopSkillSessionError) {
    return toolResultPayload(
      {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
      true,
    );
  }
  return toolResultPayload(
    {
      code: 'MCP_TOOL_ERROR',
      message: error instanceof Error ? error.message : String(error),
    },
    true,
  );
}

export interface AttachDesktopSkillWindowLifecycleOptions {
  readonly coordinator: DesktopSkillCoordinator;
  readonly windowId: number;
  readonly browserWindow: DesktopBrowserWindowLike & { readonly getTitle?: () => string };
  readonly initialProjectId?: string;
  readonly isAllowedLoadedPage: () => boolean;
}

export interface DesktopSkillWindowLifecycle {
  readonly getActiveProjectId: () => string;
  readonly setActiveProjectId: (nextProjectId: string) => void;
  readonly rebindIfAllowed: () => void;
}

/**
 * Keeps `DesktopSkillCoordinator` bound across Chromium's initial `loadURL` (`did-start-loading`
 * retires any pre-load binding, so `did-finish-load` must re-bind) and updates `projectId`
 * whenever the active editor project changes without cancelling in-flight calls unnecessarily.
 */
export function attachDesktopSkillWindowLifecycle(
  options: AttachDesktopSkillWindowLifecycleOptions,
): DesktopSkillWindowLifecycle {
  let activeProjectId =
    options.initialProjectId && options.initialProjectId.trim().length > 0
      ? options.initialProjectId.trim()
      : 'local-editor-project';

  const resolveSafeJoyTitle = (): string => {
    const raw = options.browserWindow.getTitle?.() ?? '';
    return isVerifiedJoyWindowTitle(raw) ? raw : 'JOY Media';
  };

  const bindNow = (): void => {
    if (options.browserWindow.isDestroyed?.() === true) return;
    options.coordinator.bindWindow({
      windowId: options.windowId,
      title: resolveSafeJoyTitle(),
      projectId: activeProjectId,
      workspaceState: 'Writable',
      browserWindow: options.browserWindow,
    });
  };

  bindNow();

  options.browserWindow.webContents.on('did-finish-load', () => {
    if (options.browserWindow.isDestroyed?.() === true) return;
    if (!options.isAllowedLoadedPage()) return;
    bindNow();
  });

  return {
    getActiveProjectId: () => activeProjectId,
    setActiveProjectId: (nextProjectId: string) => {
      const trimmed = nextProjectId.trim();
      if (trimmed.length === 0) return;
      const current = options.coordinator.getWindowBinding(options.windowId);
      if (trimmed === activeProjectId && current?.active === true) return;
      activeProjectId = trimmed;
      if (options.isAllowedLoadedPage()) {
        bindNow();
      }
    },
    rebindIfAllowed: () => {
      if (options.isAllowedLoadedPage()) {
        bindNow();
      }
    },
  };
}

export interface LiveProjectHeadLike {
  readonly projectId: string;
  readonly revision: string;
  readonly bundle?: {
    readonly timeline?: Record<string, unknown>;
    readonly visual?: Record<string, unknown>;
  };
  readonly document?: string;
}

export async function buildLiveProjectHeadInspection(options: {
  readonly projectId: string;
  readonly title: string;
  readonly workspaceState: DesktopWorkspaceState;
  readonly projectsRoot: string | null;
  readonly readHead?: (projectId: string) => Promise<LiveProjectHeadLike | undefined>;
}): Promise<Record<string, unknown>> {
  const base: Record<string, unknown> = {
    projectId: options.projectId,
    title: options.title,
    workspaceState: options.workspaceState,
    projectsRoot: options.projectsRoot,
  };
  if (!options.readHead) return base;

  let head: LiveProjectHeadLike | undefined;
  try {
    head = await options.readHead(options.projectId);
  } catch {
    return base;
  }
  if (!head) return base;

  let timelineDoc: Record<string, unknown> | undefined = head.bundle?.timeline;
  const visualDoc: Record<string, unknown> | undefined = head.bundle?.visual;
  if (!timelineDoc && typeof head.document === 'string') {
    try {
      timelineDoc = JSON.parse(head.document) as Record<string, unknown>;
    } catch {
      timelineDoc = undefined;
    }
  }

  const assets = (visualDoc?.['assets'] ?? timelineDoc?.['assets'] ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const visualObjects = (visualDoc?.['visualObjects'] ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const pluginData = (visualDoc?.['pluginData'] ?? {}) as Record<string, unknown>;
  const clipObjectMap =
    pluginData['joy-media.clip-objects.v1'] &&
    typeof pluginData['joy-media.clip-objects.v1'] === 'object'
      ? (pluginData['joy-media.clip-objects.v1'] as Record<string, string>)
      : {};

  const rootCompId =
    (typeof timelineDoc?.['rootCompositionId'] === 'string'
      ? timelineDoc['rootCompositionId']
      : undefined) ??
    (typeof visualDoc?.['rootCompositionId'] === 'string'
      ? visualDoc['rootCompositionId']
      : undefined);
  const compositions = (timelineDoc?.['compositions'] ??
    visualDoc?.['compositions'] ??
    {}) as Record<string, Record<string, unknown>>;
  const comp = rootCompId ? compositions[rootCompId] : undefined;
  const rawTracks = Array.isArray(comp?.['tracks'])
    ? (comp['tracks'] as Array<Record<string, unknown>>)
    : [];

  let clipsCount = 0;
  let maxEndUs = typeof comp?.['durationUs'] === 'number' ? comp['durationUs'] : 0;
  const tracks = rawTracks.map((track) => {
    const rawClips = Array.isArray(track['clips'])
      ? (track['clips'] as Array<Record<string, unknown>>)
      : [];
    clipsCount += rawClips.length;
    const clips = rawClips.map((clip) => {
      const clipId = String(clip['id'] ?? '');
      const startUs = typeof clip['startUs'] === 'number' ? clip['startUs'] : 0;
      const durationUs = typeof clip['durationUs'] === 'number' ? clip['durationUs'] : 0;
      if (startUs + durationUs > maxEndUs) maxEndUs = startUs + durationUs;
      const assetId = typeof clip['assetId'] === 'string' ? clip['assetId'] : undefined;
      const assetRecord = assetId ? assets[assetId] : undefined;
      const boundObjId = clipObjectMap[clipId];
      const boundObj = boundObjId ? visualObjects[boundObjId] : undefined;
      return {
        id: clipId,
        kind: boundObj?.['kind'] ?? assetRecord?.['kind'] ?? clip['kind'] ?? 'video',
        startUs,
        durationUs,
        ...(assetId ? { assetId } : {}),
        ...(typeof assetRecord?.['displayName'] === 'string'
          ? { displayName: assetRecord['displayName'] }
          : {}),
        ...(typeof boundObj?.['text'] === 'string' ? { text: boundObj['text'] } : {}),
      };
    });
    return {
      id: track['id'],
      name: track['name'],
      family: track['family'] ?? track['kind'] ?? 'visual',
      order: track['order'],
      muted: track['muted'] === true,
      locked: track['locked'] === true,
      clipsCount: clips.length,
      clips,
    };
  });

  return {
    ...base,
    revision: head.revision,
    projectTitle:
      (typeof visualDoc?.['title'] === 'string' ? visualDoc['title'] : undefined) ??
      (typeof timelineDoc?.['title'] === 'string' ? timelineDoc['title'] : undefined) ??
      options.title,
    ...(rootCompId ? { rootCompositionId: rootCompId } : {}),
    ...(comp
      ? {
          compositionName: comp['name'] ?? 'Sequence',
          width: comp['width'] ?? 1920,
          height: comp['height'] ?? 1080,
          frameRate: comp['frameRate'] ?? { num: 30, den: 1 },
          durationUs: maxEndUs,
        }
      : {}),
    tracksCount: tracks.length,
    clipsCount,
    tracks,
  };
}
