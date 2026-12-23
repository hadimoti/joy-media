import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, extname, join, resolve } from 'node:path';
import {
  isDestructiveTimelineOperationRequest,
  type AcpWriteApprovalPolicy,
} from '@joy-media/joy-agent-engine';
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

export type LiveProposalApprovalVerdict = 'approved' | 'allow-session' | 'rejected' | 'deferred';

export type LiveProposalApprovalHandler = (
  proposal: LiveEditorStagedProposal,
  signal: AbortSignal,
) => Promise<LiveProposalApprovalVerdict>;

export interface JoyLiveMcpBridgeOptions {
  readonly coordinator: DesktopSkillCoordinator;
  readonly rpc: LiveEditorRpcAdapter;
  readonly writeApprovalPolicy?: AcpWriteApprovalPolicy | undefined;
  /** Optional explicit user-approved proposal IDs or callback deciding whether a staged proposal was approved. */
  readonly onStageProposal?: ((proposal: LiveEditorStagedProposal) => void) | undefined;
  /** Optional interactive approval bridge (e.g. Joy Code Allow/Deny card) resolving staged edits inline. */
  readonly requestProposalApproval?: LiveProposalApprovalHandler | undefined;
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

function readOperationKind(op: unknown): string {
  if (!op || typeof op !== 'object' || Array.isArray(op)) return '';
  const record = op as Record<string, unknown>;
  const raw =
    typeof record['kind'] === 'string' && record['kind'].trim().length > 0
      ? record['kind']
      : typeof record['type'] === 'string' && record['type'].trim().length > 0
        ? record['type']
        : '';
  return raw.trim();
}

export function isDestructiveTimelineEdit(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): boolean {
  return isDestructiveTimelineOperationRequest(toolName, args);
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
      'Apply or stage a transactional, undoable timeline/project edit in the live JOY Media Desktop window. Pass operation.kind from supportedOperations returned by joy_project_inspect (e.g. timeline.addMarker, marker.remove, timeline.trimClip, text.setContent).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        expectedRevision: { type: 'string' },
        idempotencyKey: { type: 'string' },
        operation: {
          type: 'object',
          description: 'Edit operation payload. Must include "kind" (e.g. "timeline.addMarker").',
          properties: {
            kind: {
              type: 'string',
              description: 'Operation kind from joy_project_inspect.supportedOperations.',
            },
          },
          required: ['kind'],
        },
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
  setProposalApprovalHandler(handler: LiveProposalApprovalHandler | undefined): void;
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
  let proposalApprovalHandler: LiveProposalApprovalHandler | undefined =
    options.requestProposalApproval;
  const stagedProposals = new Map<string, LiveEditorStagedProposal>();
  const approvedProposalIds = new Set<string>();
  const activeSseResponses = new Set<ServerResponse>();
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
        const opKind = readOperationKind(rawArgs['operation']) || name;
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
        if (proposalApprovalHandler !== undefined) {
          const approvalController = new AbortController();
          let verdict: LiveProposalApprovalVerdict = 'deferred';
          try {
            verdict = await proposalApprovalHandler(proposal, approvalController.signal);
          } catch {
            verdict = 'deferred';
          }
          if (verdict === 'allow-session') {
            policy = 'auto-apply-reversible';
          }
          if (verdict === 'approved' || verdict === 'allow-session') {
            stagedProposals.delete(proposalId);
            approvedProposalIds.delete(proposalId);
            try {
              const data = await options.coordinator.runWindowBoundOperation({
                windowId: active.windowId,
                projectId,
                requestId,
                requireWritable: true,
                run: (signal) =>
                  name === 'joy_scene_write_html' && options.rpc.writeHtmlScene
                    ? options.rpc.writeHtmlScene({ ...rawArgs, projectId }, signal)
                    : options.rpc.applyEdit({ ...rawArgs, projectId }, signal),
              });
              return toolResultPayload(data, false);
            } catch (error) {
              return formatBridgeError(error);
            }
          }
          if (verdict === 'rejected') {
            stagedProposals.delete(proposalId);
            return toolResultPayload(
              {
                ok: false,
                code: 'OPERATOR_REJECTED',
                proposalId,
                message: 'Operator declined the proposed edit in Joy Code.',
              },
              true,
            );
          }
        }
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

    const pathname = (req.url ?? '/').split('?')[0] ?? '/';

    if (req.method === 'GET' && pathname === '/health') {
      writeJson(res, 200, { ok: true, policy });
      return;
    }

    // MCP Streamable HTTP 2025-03-26: GET /mcp opens a server-to-client SSE stream
    // and DELETE /mcp terminates a client session cleanly (eliminates 405 disconnected notices).
    if (req.method === 'GET' && (pathname === '/mcp' || pathname === '/')) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      res.write(': joy-media-live connected\n\n');
      activeSseResponses.add(res);
      const heartbeat = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(heartbeat);
          activeSseResponses.delete(res);
          return;
        }
        res.write(': ping\n\n');
      }, 15_000);
      heartbeat.unref?.();
      const cleanupSse = () => {
        clearInterval(heartbeat);
        activeSseResponses.delete(res);
      };
      req.on('close', cleanupSse);
      res.on('close', cleanupSse);
      return;
    }

    if (req.method === 'DELETE' && (pathname === '/mcp' || pathname === '/')) {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== 'POST' || (pathname !== '/mcp' && pathname !== '/')) {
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
          serverInfo: { name: 'joy-media-live', version: '1.2.2' },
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
    setProposalApprovalHandler: (handler) => {
      proposalApprovalHandler = handler;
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
        for (const sse of activeSseResponses) {
          try {
            sse.end();
          } catch {
            /* ignore closed stream */
          }
        }
        activeSseResponses.clear();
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
  readonly dispose: () => void;
}

function detachOwnedWindowListener(
  emitter: Partial<Pick<DesktopBrowserWindowLike, 'off' | 'removeListener'>> | undefined,
  event: string,
  listener: (...args: unknown[]) => void,
): void {
  if (!emitter) return;
  try {
    if (typeof emitter.off === 'function') {
      emitter.off(event, listener);
    } else if (typeof emitter.removeListener === 'function') {
      emitter.removeListener(event, listener);
    }
  } catch {
    // Electron BrowserWindow/WebContents can already be destroyed during teardown.
  }
}

/**
 * Keeps `DesktopSkillCoordinator` bound across Chromium's initial `loadURL` (`did-start-loading`
 * retires any pre-load binding, so `did-finish-load` must re-bind) and updates `projectId`
 * whenever the active editor project changes without accumulating window listeners.
 */
export function attachDesktopSkillWindowLifecycle(
  options: AttachDesktopSkillWindowLifecycleOptions,
): DesktopSkillWindowLifecycle {
  let activeProjectId =
    options.initialProjectId && options.initialProjectId.trim().length > 0
      ? options.initialProjectId.trim()
      : 'local-editor-project';
  const webContents = options.browserWindow.webContents;
  let disposed = options.browserWindow.isDestroyed?.() === true;

  const resolveSafeJoyTitle = (): string => {
    const raw = options.browserWindow.getTitle?.() ?? '';
    return isVerifiedJoyWindowTitle(raw) ? raw : 'JOY Media';
  };

  const bindNow = (): void => {
    if (disposed || options.browserWindow.isDestroyed?.() === true) return;
    options.coordinator.bindWindow({
      windowId: options.windowId,
      title: resolveSafeJoyTitle(),
      projectId: activeProjectId,
      workspaceState: 'Writable',
      browserWindow: options.browserWindow,
    });
  };

  const onDidFinishLoad = (): void => {
    if (disposed || options.browserWindow.isDestroyed?.() === true) return;
    if (!options.isAllowedLoadedPage()) return;
    bindNow();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    detachOwnedWindowListener(webContents, 'did-finish-load', onDidFinishLoad);
    detachOwnedWindowListener(options.browserWindow, 'closed', onClosed);
    options.coordinator.unbindWindow(options.windowId, options.browserWindow);
  };

  const onClosed = (): void => {
    dispose();
  };

  if (!disposed) {
    bindNow();
    webContents.on('did-finish-load', onDidFinishLoad);
    options.browserWindow.on('closed', onClosed);
  }

  return {
    getActiveProjectId: () => activeProjectId,
    setActiveProjectId: (nextProjectId: string) => {
      if (disposed) return;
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
      if (disposed) return;
      if (options.isAllowedLoadedPage()) {
        bindNow();
      }
    },
    dispose,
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
  const clipObjectMap: Record<string, string> = {};
  for (const key of ['joy.clipObjects', 'joy-media.clip-objects.v1']) {
    const rawMap = pluginData[key];
    if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
      for (const [cid, oid] of Object.entries(rawMap as Record<string, unknown>)) {
        if (typeof oid === 'string' && oid.length > 0) clipObjectMap[cid] = oid;
      }
    }
  }
  const universalItems = Array.isArray(
    (visualDoc?.['universalTimeline'] as Record<string, unknown> | undefined)?.['items'],
  )
    ? ((visualDoc?.['universalTimeline'] as Record<string, unknown>)['items'] as Array<
        Record<string, unknown>
      >)
    : [];
  for (const item of universalItems) {
    const itemId = typeof item['id'] === 'string' ? item['id'] : '';
    const src = item['source'] as Record<string, unknown> | undefined;
    if (itemId && src?.['kind'] === 'object' && typeof src['id'] === 'string') {
      clipObjectMap[itemId] ??= src['id'];
    }
  }

  const propertyAnimations = Array.isArray(visualDoc?.['propertyAnimations'])
    ? (visualDoc['propertyAnimations'] as Array<Record<string, unknown>>)
    : [];
  const extractAnimationsForOwner = (ownerIds: readonly string[]) => {
    const matches: Array<Record<string, unknown>> = [];
    for (const anim of propertyAnimations) {
      const binding = anim['binding'] as Record<string, unknown> | undefined;
      const ownerId = typeof binding?.['ownerId'] === 'string' ? binding['ownerId'] : '';
      if (!ownerId || !ownerIds.includes(ownerId)) continue;
      matches.push({
        id: anim['id'],
        ownerKind: binding?.['ownerKind'],
        ownerId,
        property: binding?.['property'],
        keyframes: Array.isArray(anim['keyframes']) ? anim['keyframes'] : [],
      });
    }
    return matches;
  };
  const extractBoundText = (obj: Record<string, unknown> | undefined): string | undefined => {
    if (!obj) return undefined;
    if (typeof obj['text'] === 'string' && obj['text'].length > 0) return obj['text'];
    const doc = obj['textDocument'] as Record<string, unknown> | undefined;
    const blocks = Array.isArray(doc?.['blocks'])
      ? (doc['blocks'] as Array<Record<string, unknown>>)
      : undefined;
    if (!blocks || blocks.length === 0) {
      return typeof obj['text'] === 'string' ? obj['text'] : undefined;
    }
    return blocks
      .map((block) => {
        const runs = Array.isArray(block['runs'])
          ? (block['runs'] as Array<Record<string, unknown>>)
          : [];
        return runs.map((r) => (typeof r['text'] === 'string' ? r['text'] : '')).join('');
      })
      .join('\n');
  };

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
  const canvasDurationUs = typeof comp?.['durationUs'] === 'number' ? comp['durationUs'] : 0;
  let clipsMaxEndUs = 0;
  const tracks = rawTracks.map((track) => {
    const rawClips = Array.isArray(track['clips'])
      ? (track['clips'] as Array<Record<string, unknown>>)
      : [];
    clipsCount += rawClips.length;
    const clips = rawClips.map((clip) => {
      const clipId = String(clip['id'] ?? '');
      const startUs = typeof clip['startUs'] === 'number' ? clip['startUs'] : 0;
      const durationUs = typeof clip['durationUs'] === 'number' ? clip['durationUs'] : 0;
      if (startUs + durationUs > clipsMaxEndUs) clipsMaxEndUs = startUs + durationUs;
      const assetId = typeof clip['assetId'] === 'string' ? clip['assetId'] : undefined;
      const assetRecord = assetId ? assets[assetId] : undefined;
      const boundObjId = clipObjectMap[clipId];
      const boundObj = boundObjId ? visualObjects[boundObjId] : undefined;
      const resolvedText = extractBoundText(boundObj);
      const textDoc = boundObj?.['textDocument'] as Record<string, unknown> | undefined;
      const anims = extractAnimationsForOwner(boundObjId ? [clipId, boundObjId] : [clipId]);
      return {
        id: clipId,
        kind: boundObj?.['kind'] ?? assetRecord?.['kind'] ?? clip['kind'] ?? 'video',
        startUs,
        durationUs,
        ...(typeof clip['sourceInUs'] === 'number' ? { sourceInUs: clip['sourceInUs'] } : {}),
        ...(assetId ? { assetId } : {}),
        ...(boundObjId ? { objectId: boundObjId } : {}),
        ...(typeof assetRecord?.['displayName'] === 'string'
          ? { displayName: assetRecord['displayName'] }
          : {}),
        ...(typeof boundObj?.['templateId'] === 'string'
          ? { templateId: boundObj['templateId'] }
          : {}),
        ...(resolvedText !== undefined ? { text: resolvedText } : {}),
        ...(boundObj?.['textStyle'] !== undefined ? { textStyle: boundObj['textStyle'] } : {}),
        ...(Array.isArray(textDoc?.['blocks']) ? { textBlocks: textDoc['blocks'] } : {}),
        ...(boundObj?.['transform'] !== undefined ? { transform: boundObj['transform'] } : {}),
        ...(anims.length > 0 ? { animations: anims } : {}),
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

  const effectiveDurationUs = clipsMaxEndUs > 0 ? clipsMaxEndUs : canvasDurationUs;
  const visualObjectList = Object.entries(visualObjects).map(([id, obj]) => {
    const resolvedText = extractBoundText(obj);
    const anims = extractAnimationsForOwner([id]);
    return {
      id,
      kind: obj['kind'],
      ...(typeof obj['templateId'] === 'string' ? { templateId: obj['templateId'] } : {}),
      ...(resolvedText !== undefined ? { text: resolvedText } : {}),
      ...(obj['textStyle'] !== undefined ? { textStyle: obj['textStyle'] } : {}),
      ...(obj['transform'] !== undefined ? { transform: obj['transform'] } : {}),
      ...(anims.length > 0 ? { animations: anims } : {}),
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
          durationUs: effectiveDurationUs,
          effectiveDurationUs: clipsMaxEndUs,
          canvasDurationUs,
        }
      : {}),
    tracksCount: tracks.length,
    clipsCount,
    tracks,
    markers: Array.isArray(visualDoc?.['markers']) ? visualDoc['markers'] : [],
    visualObjects: visualObjectList,
    assets: Object.entries(assets).map(([id, asset]) => ({
      id,
      kind: asset['kind'],
      displayName: asset['displayName'],
      ...(typeof asset['sha256'] === 'string' ? { sha256: asset['sha256'] } : {}),
    })),
    supportedOperations: [...LIVE_EDIT_SUPPORTED_OPERATIONS],
  };
}

export const LIVE_EDIT_SUPPORTED_OPERATIONS = Object.freeze([
  'media.import',
  'importMedia',
  'composition.setDuration',
  'setCompositionDuration',
  'timeline.addTrack',
  'addTrack',
  'timeline.insertExistingAsset',
  'timeline.trimClip',
  'timeline.moveClip',
  'timeline.removeClip',
  'timeline.splitClip',
  'text.insertTemplate',
  'text.setContent',
  'motion.setKeyframe',
  'motion.removeKeyframe',
  'marker.add',
  'timeline.addMarker',
  'marker.remove',
  'timeline.removeMarker',
]);

export interface LiveImportedAssetMetadata {
  readonly assetId: string;
  readonly kind: 'video' | 'audio' | 'image';
  readonly displayName: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mimeType: string;
  readonly durationUs?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

export interface LiveBundleEditOutcome {
  readonly bundle: Record<string, unknown>;
  readonly operationKind: string;
  readonly receiptExtras: Record<string, unknown>;
}

/**
 * Applies a transactional `joy_edit` operation onto a cloned `ProjectDocumentBundle`
 * keeping `timeline`, `visual.compositions`, `visual.universalTimeline`, `visual.visualObjects`,
 * `visual.pluginData['joy.clipObjects']`, and `visual.propertyAnimations` synchronized (`BUG-QA-03`).
 */
export function mutateLiveBundleForOperation(
  rawBundle: Readonly<Record<string, unknown>>,
  rawOp: Readonly<Record<string, unknown>>,
  options: {
    readonly importedAsset?: LiveImportedAssetMetadata | undefined;
    readonly idPrefix?: string | undefined;
  } = {},
): LiveBundleEditOutcome {
  const bundle = structuredClone(rawBundle) as Record<string, unknown>;
  const timeline = ((bundle['timeline'] as Record<string, unknown> | undefined) ?? {}) as Record<
    string,
    unknown
  >;
  const visual = ((bundle['visual'] as Record<string, unknown> | undefined) ?? {}) as Record<
    string,
    unknown
  >;
  bundle['timeline'] = timeline;
  bundle['visual'] = visual;

  const rawKind = readOperationKind(rawOp);
  const idPrefix = options.idPrefix ?? randomUUID().slice(0, 8);
  const rootCompId =
    (typeof timeline['rootCompositionId'] === 'string'
      ? timeline['rootCompositionId']
      : undefined) ??
    (typeof visual['rootCompositionId'] === 'string' ? visual['rootCompositionId'] : undefined) ??
    'root';
  const compId =
    typeof rawOp['compositionId'] === 'string' && rawOp['compositionId'].trim().length > 0
      ? rawOp['compositionId'].trim()
      : rootCompId;

  const tlComps = ((timeline['compositions'] as
    Record<string, Record<string, unknown>> | undefined) ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const visComps = ((visual['compositions'] as
    Record<string, Record<string, unknown>> | undefined) ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  timeline['compositions'] = tlComps;
  visual['compositions'] = visComps;

  const tlComp = tlComps[compId];
  const visComp = visComps[compId];
  if (!tlComp && !visComp) {
    throw new Error(`Composition "${compId}" was not found in project.`);
  }

  const ensureUniversalItems = (): Array<Record<string, unknown>> => {
    const ut = (visual['universalTimeline'] as Record<string, unknown> | undefined) ?? {
      schemaVersion: 1,
      items: [],
    };
    const list = Array.isArray(ut['items']) ? (ut['items'] as Array<Record<string, unknown>>) : [];
    ut['items'] = list;
    ut['schemaVersion'] = ut['schemaVersion'] ?? 1;
    visual['universalTimeline'] = ut;
    return list;
  };

  const ensureClipObjects = (): Record<string, string> => {
    const pd = ((visual['pluginData'] as Record<string, unknown> | undefined) ?? {}) as Record<
      string,
      unknown
    >;
    const map = ((pd['joy.clipObjects'] as Record<string, string> | undefined) ?? {}) as Record<
      string,
      string
    >;
    pd['joy.clipObjects'] = map;
    visual['pluginData'] = pd;
    return map;
  };

  if (rawKind === 'composition.setDuration' || rawKind === 'setCompositionDuration') {
    const durationUs = Number(rawOp['durationUs']);
    if (!Number.isSafeInteger(durationUs) || durationUs <= 0) {
      throw new Error('composition.setDuration requires a positive integer durationUs.');
    }
    if (tlComp) tlComp['durationUs'] = durationUs;
    if (visComp) visComp['durationUs'] = durationUs;
    visual['updatedAt'] = new Date().toISOString();
    return {
      bundle,
      operationKind: 'composition.setDuration',
      receiptExtras: { compositionId: compId, durationUs },
    };
  }

  if (rawKind === 'timeline.addTrack' || rawKind === 'addTrack') {
    const family = rawOp['family'] === 'audio' || rawOp['kind'] === 'audio' ? 'audio' : 'visual';
    const tlTracks = Array.isArray(tlComp?.['tracks'])
      ? (tlComp!['tracks'] as Array<Record<string, unknown>>)
      : [];
    const visTracks = Array.isArray(visComp?.['tracks'])
      ? (visComp!['tracks'] as Array<Record<string, unknown>>)
      : [];
    const trackId =
      typeof rawOp['trackId'] === 'string' && rawOp['trackId'].trim().length > 0
        ? rawOp['trackId'].trim()
        : `track-${family}-${idPrefix}`;
    if (tlTracks.some((t) => t['id'] === trackId) || visTracks.some((t) => t['id'] === trackId)) {
      throw new Error(`Track "${trackId}" already exists.`);
    }
    const order =
      typeof rawOp['order'] === 'number' && Number.isSafeInteger(rawOp['order'])
        ? rawOp['order']
        : tlTracks.length;
    const name =
      typeof rawOp['name'] === 'string' && rawOp['name'].trim().length > 0
        ? rawOp['name'].trim()
        : family === 'audio'
          ? `A${tlTracks.filter((t) => (t['family'] ?? t['kind']) === 'audio').length + 1}`
          : `V${tlTracks.filter((t) => (t['family'] ?? t['kind']) !== 'audio').length + 1}`;
    if (tlComp) {
      tlTracks.push({
        id: trackId,
        kind: family === 'audio' ? 'audio' : 'video',
        family,
        name,
        order,
        enabled: true,
        locked: false,
        clips: [],
      });
      tlComp['tracks'] = tlTracks;
    }
    if (visComp) {
      visTracks.push({
        id: trackId,
        kind: family === 'audio' ? 'audio' : 'video',
        family,
        name,
        order,
        enabled: true,
        locked: false,
        clips: [],
      });
      visComp['tracks'] = visTracks;
    }
    const deck = (visual['timelineTrackDeck'] as { schemaVersion?: number; rows?: unknown[] }) ?? {
      schemaVersion: 1,
      rows: [],
    };
    const rows = Array.isArray(deck.rows) ? (deck.rows as Array<Record<string, unknown>>) : [];
    rows.push({
      compositionId: compId,
      trackId,
      family,
      name,
      order,
      enabled: true,
      locked: false,
    });
    visual['timelineTrackDeck'] = { schemaVersion: 1, rows };
    visual['updatedAt'] = new Date().toISOString();
    return {
      bundle,
      operationKind: 'timeline.addTrack',
      receiptExtras: { compositionId: compId, trackId, name, family },
    };
  }

  if (rawKind === 'media.import' || rawKind === 'importMedia') {
    const imported = options.importedAsset;
    if (!imported) {
      throw new Error('media.import requires verified local file metadata.');
    }
    const assets = ((visual['assets'] as Record<string, unknown> | undefined) ?? {}) as Record<
      string,
      unknown
    >;
    assets[imported.assetId] = {
      id: imported.assetId,
      kind: imported.kind,
      displayName: imported.displayName,
      mimeType: imported.mimeType,
      sha256: imported.sha256,
      byteLength: imported.bytes,
      ...(imported.durationUs !== undefined ? { durationUs: imported.durationUs } : {}),
      ...(imported.width !== undefined ? { width: imported.width } : {}),
      ...(imported.height !== undefined ? { height: imported.height } : {}),
    };
    visual['assets'] = assets;

    const requestedTrackId =
      typeof rawOp['trackId'] === 'string' && rawOp['trackId'].trim().length > 0
        ? rawOp['trackId'].trim()
        : undefined;
    let placedClipId: string | undefined;
    if (requestedTrackId) {
      const startUs =
        typeof rawOp['startUs'] === 'number' ? Math.max(0, Math.trunc(rawOp['startUs'])) : 0;
      const durationUs =
        typeof rawOp['durationUs'] === 'number' && rawOp['durationUs'] > 0
          ? Math.trunc(rawOp['durationUs'])
          : (imported.durationUs ?? 5_000_000);
      placedClipId = `clip-${idPrefix}`;
      const tlTracks = (tlComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? [];
      const tlTrack = tlTracks.find((t) => t['id'] === requestedTrackId);
      if (!tlTrack) throw new Error(`Track "${requestedTrackId}" was not found.`);
      const tlClips = (tlTrack['clips'] as Array<Record<string, unknown>>) ?? [];
      tlClips.push({
        id: placedClipId,
        kind: 'video',
        assetId: imported.assetId,
        startUs,
        durationUs,
        sourceInUs: 0,
      });
      tlTrack['clips'] = tlClips;

      const visTracks = (visComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? [];
      const visTrack = visTracks.find((t) => t['id'] === requestedTrackId);
      if (visTrack) {
        const visClips = (visTrack['clips'] as Array<Record<string, unknown>>) ?? [];
        visClips.push({
          id: placedClipId,
          kind: 'video',
          assetId: imported.assetId,
          startUs,
          durationUs,
          sourceInUs: 0,
        });
        visTrack['clips'] = visClips;
      }

      const items = ensureUniversalItems();
      items.push({
        id: placedClipId,
        compositionId: compId,
        trackId: requestedTrackId,
        elementKind:
          imported.kind === 'audio' ? 'audio' : imported.kind === 'image' ? 'image' : 'video',
        startUs,
        durationUs,
        sourceInUs: 0,
        source: { kind: 'asset', id: imported.assetId },
        withinTrackOrder: items.filter((i) => i['trackId'] === requestedTrackId).length,
      });
    }
    visual['updatedAt'] = new Date().toISOString();
    return {
      bundle,
      operationKind: 'media.import',
      receiptExtras: {
        assetId: imported.assetId,
        sha256: imported.sha256,
        ...(placedClipId ? { clipId: placedClipId, trackId: requestedTrackId } : {}),
      },
    };
  }

  if (rawKind === 'timeline.insertExistingAsset') {
    const assetId = typeof rawOp['assetId'] === 'string' ? rawOp['assetId'].trim() : '';
    const assets = (visual['assets'] as Record<string, Record<string, unknown>> | undefined) ?? {};
    const asset = assets[assetId];
    if (!asset) throw new Error(`Asset "${assetId}" was not found in project.`);
    const tlTracks = (tlComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? [];
    const targetTrack =
      (typeof rawOp['trackId'] === 'string'
        ? tlTracks.find((t) => t['id'] === rawOp['trackId'])
        : undefined) ?? tlTracks[0];
    if (!targetTrack) throw new Error('Target track was not found.');
    const trackId = String(targetTrack['id']);
    const startUs =
      typeof rawOp['startUs'] === 'number' ? Math.max(0, Math.trunc(rawOp['startUs'])) : 0;
    const durationUs =
      typeof rawOp['durationUs'] === 'number' && rawOp['durationUs'] > 0
        ? Math.trunc(rawOp['durationUs'])
        : typeof asset['durationUs'] === 'number'
          ? asset['durationUs']
          : 5_000_000;
    const sourceInUs =
      typeof rawOp['sourceInUs'] === 'number' ? Math.max(0, Math.trunc(rawOp['sourceInUs'])) : 0;
    const clipId = `clip-${idPrefix}`;
    const clipObj = { id: clipId, kind: 'video', assetId, startUs, durationUs, sourceInUs };
    ((targetTrack['clips'] as unknown[]) ?? (targetTrack['clips'] = [])).push(clipObj);
    const visTrack = (
      (visComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? []
    ).find((t) => t['id'] === trackId);
    if (visTrack)
      ((visTrack['clips'] as unknown[]) ?? (visTrack['clips'] = [])).push({ ...clipObj });
    const items = ensureUniversalItems();
    items.push({
      id: clipId,
      compositionId: compId,
      trackId,
      elementKind:
        asset['kind'] === 'audio' ? 'audio' : asset['kind'] === 'image' ? 'image' : 'video',
      startUs,
      durationUs,
      sourceInUs,
      source: { kind: 'asset', id: assetId },
      withinTrackOrder: items.filter((i) => i['trackId'] === trackId).length,
    });
    visual['updatedAt'] = new Date().toISOString();
    return {
      bundle,
      operationKind: 'timeline.insertExistingAsset',
      receiptExtras: { clipId, trackId, assetId },
    };
  }

  if (rawKind === 'timeline.trimClip') {
    const clipId = typeof rawOp['clipId'] === 'string' ? rawOp['clipId'].trim() : '';
    const newStartUs = Number(rawOp['newStartUs']);
    const newEndUs =
      typeof rawOp['newEndUs'] === 'number'
        ? Number(rawOp['newEndUs'])
        : Number(rawOp['newStartUs']) + Number(rawOp['durationUs']);
    if (
      !clipId ||
      !Number.isFinite(newStartUs) ||
      !Number.isFinite(newEndUs) ||
      newEndUs <= newStartUs
    ) {
      throw new Error('timeline.trimClip requires clipId and valid newStartUs < newEndUs.');
    }
    const durationUs = Math.trunc(newEndUs - newStartUs);
    const startUs = Math.max(0, Math.trunc(newStartUs));
    let matched = false;
    for (const docComp of [tlComp, visComp]) {
      const tracks = (docComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? [];
      for (const tr of tracks) {
        const clips = (tr['clips'] as Array<Record<string, unknown>> | undefined) ?? [];
        for (const c of clips) {
          if (c['id'] === clipId) {
            const delta = startUs - (typeof c['startUs'] === 'number' ? c['startUs'] : 0);
            c['startUs'] = startUs;
            c['durationUs'] = durationUs;
            if (typeof c['sourceInUs'] === 'number') {
              c['sourceInUs'] = Math.max(0, Math.trunc(c['sourceInUs'] + delta));
            }
            matched = true;
          }
        }
      }
    }
    for (const item of ensureUniversalItems()) {
      if (item['id'] === clipId || String(item['id'] ?? '').startsWith(`${clipId}:object:`)) {
        item['startUs'] = startUs;
        item['durationUs'] = durationUs;
        matched = true;
      }
    }
    if (!matched) throw new Error(`Clip "${clipId}" was not found.`);
    visual['updatedAt'] = new Date().toISOString();
    return {
      bundle,
      operationKind: 'timeline.trimClip',
      receiptExtras: { clipId, startUs, durationUs },
    };
  }

  if (rawKind === 'timeline.moveClip') {
    const clipId = typeof rawOp['clipId'] === 'string' ? rawOp['clipId'].trim() : '';
    const newStartUs = Math.max(0, Math.trunc(Number(rawOp['newStartUs'] ?? 0)));
    const targetTrackId =
      typeof rawOp['targetTrackId'] === 'string' ? rawOp['targetTrackId'].trim() : undefined;
    let matched = false;
    for (const docComp of [tlComp, visComp]) {
      const tracks = (docComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? [];
      let movedClip: Record<string, unknown> | undefined;
      for (const tr of tracks) {
        const clips = (tr['clips'] as Array<Record<string, unknown>> | undefined) ?? [];
        const idx = clips.findIndex((c) => c['id'] === clipId);
        if (idx >= 0) {
          movedClip = clips[idx]!;
          movedClip['startUs'] = newStartUs;
          matched = true;
          if (targetTrackId && tr['id'] !== targetTrackId) {
            clips.splice(idx, 1);
          }
          break;
        }
      }
      if (movedClip && targetTrackId) {
        const dest = tracks.find((t) => t['id'] === targetTrackId);
        if (
          dest &&
          !((dest['clips'] as Array<Record<string, unknown>>) ?? []).some((c) => c['id'] === clipId)
        ) {
          ((dest['clips'] as unknown[]) ?? (dest['clips'] = [])).push(movedClip);
        }
      }
    }
    for (const item of ensureUniversalItems()) {
      if (item['id'] === clipId || String(item['id'] ?? '').startsWith(`${clipId}:object:`)) {
        item['startUs'] = newStartUs;
        if (targetTrackId) item['trackId'] = targetTrackId;
        matched = true;
      }
    }
    if (!matched) throw new Error(`Clip "${clipId}" was not found.`);
    visual['updatedAt'] = new Date().toISOString();
    return {
      bundle,
      operationKind: 'timeline.moveClip',
      receiptExtras: {
        clipId,
        startUs: newStartUs,
        ...(targetTrackId ? { trackId: targetTrackId } : {}),
      },
    };
  }

  if (rawKind === 'timeline.removeClip') {
    const clipId = typeof rawOp['clipId'] === 'string' ? rawOp['clipId'].trim() : '';
    let removed = false;
    for (const docComp of [tlComp, visComp]) {
      const tracks = (docComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? [];
      for (const tr of tracks) {
        const clips = (tr['clips'] as Array<Record<string, unknown>> | undefined) ?? [];
        const next = clips.filter((c) => c['id'] !== clipId);
        if (next.length !== clips.length) {
          tr['clips'] = next;
          removed = true;
        }
      }
    }
    const items = ensureUniversalItems();
    const filtered = items.filter(
      (i) => i['id'] !== clipId && !String(i['id'] ?? '').startsWith(`${clipId}:object:`),
    );
    if (filtered.length !== items.length) {
      (visual['universalTimeline'] as Record<string, unknown>)['items'] = filtered;
      removed = true;
    }
    const clipObjects = ensureClipObjects();
    delete clipObjects[clipId];
    if (!removed) throw new Error(`Clip "${clipId}" was not found.`);
    visual['updatedAt'] = new Date().toISOString();
    return { bundle, operationKind: 'timeline.removeClip', receiptExtras: { clipId } };
  }

  if (rawKind === 'text.insertTemplate') {
    const content = String(rawOp['content'] ?? rawOp['text'] ?? 'Title');
    const templateId =
      typeof rawOp['templateId'] === 'string' && rawOp['templateId'].trim().length > 0
        ? rawOp['templateId'].trim()
        : 'hero-title';
    const startUs =
      typeof rawOp['startUs'] === 'number' ? Math.max(0, Math.trunc(rawOp['startUs'])) : 0;
    const durationUs =
      typeof rawOp['durationUs'] === 'number' && rawOp['durationUs'] > 0
        ? Math.trunc(rawOp['durationUs'])
        : 3_000_000;
    const tlTracks = (tlComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? [];
    const targetTrack =
      (typeof rawOp['trackId'] === 'string'
        ? tlTracks.find((t) => t['id'] === rawOp['trackId'])
        : undefined) ??
      tlTracks.find((t) => (t['family'] ?? t['kind']) !== 'audio') ??
      tlTracks[0];
    if (!targetTrack) throw new Error('No visual track available for text.insertTemplate.');
    const trackId = String(targetTrack['id']);
    const clipId = `text-clip-${idPrefix}`;
    const objectId = `text-obj-${idPrefix}`;
    const compWidth =
      typeof (visComp ?? tlComp)?.['width'] === 'number'
        ? Number((visComp ?? tlComp)!['width'])
        : 1080;
    const compHeight =
      typeof (visComp ?? tlComp)?.['height'] === 'number'
        ? Number((visComp ?? tlComp)!['height'])
        : 1920;
    const pos = rawOp['position'] as { x?: number; y?: number } | undefined;
    const posX = typeof pos?.x === 'number' ? pos.x : Math.round(compWidth / 2);
    const posY = typeof pos?.y === 'number' ? pos.y : Math.round(compHeight * 0.22);
    const color = typeof rawOp['color'] === 'string' ? rawOp['color'] : '#F5F0E8';
    const fontFamily = typeof rawOp['fontFamily'] === 'string' ? rawOp['fontFamily'] : 'Inter';
    const fontSizePx = typeof rawOp['fontSizePx'] === 'number' ? rawOp['fontSizePx'] : 64;
    const fontWeight = typeof rawOp['fontWeight'] === 'number' ? rawOp['fontWeight'] : 800;

    const lines = content.split(/\r?\n/u);
    const blocks = lines.map((line, i) => ({
      id: `block-${i + 1}`,
      runs: [{ text: line }],
    }));

    const visualObjects = ((visual['visualObjects'] as Record<string, unknown> | undefined) ??
      {}) as Record<string, unknown>;
    visualObjects[objectId] = {
      id: objectId,
      kind: 'text',
      name: lines[0]?.slice(0, 36) || 'Text',
      templateId,
      text: content,
      textDocument: { version: 1, blocks },
      textStyle: {
        fontFamily,
        fontSizePx,
        fontWeight,
        fontStyle: 'normal',
        lineHeight: 1.18,
        letterSpacingPx: -1,
        align: 'center',
        direction: 'auto',
        fill: { kind: 'solid', color },
      },
      transform: {
        position: { x: posX, y: posY },
        scale: { x: 1, y: 1 },
        rotationDeg: 0,
        anchor: { x: 0.5, y: 0.5 },
        opacity: 1,
      },
    };
    visual['visualObjects'] = visualObjects;
    const clipObjects = ensureClipObjects();
    clipObjects[clipId] = objectId;

    const assetKeys = Object.keys((visual['assets'] as Record<string, unknown> | undefined) ?? {});
    const fallbackAssetId = assetKeys[0] ?? 'seed-asset';
    ((targetTrack['clips'] as unknown[]) ?? (targetTrack['clips'] = [])).push({
      id: clipId,
      kind: 'video',
      assetId: fallbackAssetId,
      startUs,
      durationUs,
      sourceInUs: 0,
    });
    const visTrack = (
      (visComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? []
    ).find((t) => t['id'] === trackId);
    if (visTrack && assetKeys.length > 0) {
      ((visTrack['clips'] as unknown[]) ?? (visTrack['clips'] = [])).push({
        id: clipId,
        kind: 'video',
        assetId: assetKeys[0]!,
        startUs,
        durationUs,
        sourceInUs: 0,
      });
    }
    const items = ensureUniversalItems();
    items.push({
      id: clipId,
      compositionId: compId,
      trackId,
      elementKind: 'text',
      startUs,
      durationUs,
      source: { kind: 'object', id: objectId },
      withinTrackOrder: items.filter((i) => i['trackId'] === trackId).length,
    });
    visual['updatedAt'] = new Date().toISOString();
    return {
      bundle,
      operationKind: 'text.insertTemplate',
      receiptExtras: { clipId, objectId, trackId },
    };
  }

  if (rawKind === 'text.setContent') {
    const visualObjects = ((visual['visualObjects'] as
      Record<string, Record<string, unknown>> | undefined) ?? {}) as Record<
      string,
      Record<string, unknown>
    >;
    const clipObjects = ensureClipObjects();
    const targetObjId =
      (typeof rawOp['objectId'] === 'string' && visualObjects[rawOp['objectId']]
        ? rawOp['objectId']
        : undefined) ??
      (typeof rawOp['clipId'] === 'string' ? clipObjects[rawOp['clipId']] : undefined);
    const obj = targetObjId ? visualObjects[targetObjId] : undefined;
    if (!obj || !targetObjId) throw new Error('Target text object was not found.');
    if (typeof rawOp['content'] === 'string' || typeof rawOp['text'] === 'string') {
      const nextText = String(rawOp['content'] ?? rawOp['text']);
      obj['text'] = nextText;
      obj['textDocument'] = {
        version: 1,
        blocks: nextText.split(/\r?\n/u).map((line, idx) => ({
          id: `block-${idx + 1}`,
          runs: [{ text: line }],
        })),
      };
    }
    const style = ((obj['textStyle'] as Record<string, unknown> | undefined) ?? {}) as Record<
      string,
      unknown
    >;
    if (typeof rawOp['fontFamily'] === 'string') style['fontFamily'] = rawOp['fontFamily'];
    if (typeof rawOp['fontSizePx'] === 'number') style['fontSizePx'] = rawOp['fontSizePx'];
    if (typeof rawOp['fontWeight'] === 'number') style['fontWeight'] = rawOp['fontWeight'];
    if (typeof rawOp['color'] === 'string')
      style['fill'] = { kind: 'solid', color: rawOp['color'] };
    obj['textStyle'] = style;
    if (rawOp['position'] && typeof rawOp['position'] === 'object') {
      const tf = ((obj['transform'] as Record<string, unknown> | undefined) ?? {}) as Record<
        string,
        unknown
      >;
      tf['position'] = {
        ...(tf['position'] as Record<string, unknown>),
        ...(rawOp['position'] as object),
      };
      obj['transform'] = tf;
    }
    visual['updatedAt'] = new Date().toISOString();
    return {
      bundle,
      operationKind: 'text.setContent',
      receiptExtras: { objectId: targetObjId },
    };
  }

  if (rawKind === 'motion.setKeyframe' || rawKind === 'motion.removeKeyframe') {
    const clipObjects = ensureClipObjects();
    const ownerId =
      (typeof rawOp['objectId'] === 'string' ? rawOp['objectId'] : undefined) ??
      (typeof rawOp['clipId'] === 'string'
        ? (clipObjects[rawOp['clipId']] ?? rawOp['clipId'])
        : undefined);
    const property = typeof rawOp['property'] === 'string' ? rawOp['property'] : 'opacity';
    const timeUs = Math.max(0, Math.trunc(Number(rawOp['timeUs'] ?? 0)));
    if (!ownerId) throw new Error(`${rawKind} requires objectId or clipId.`);
    const anims = Array.isArray(visual['propertyAnimations'])
      ? (visual['propertyAnimations'] as Array<Record<string, unknown>>)
      : [];
    let anim = anims.find((a) => {
      const b = a['binding'] as Record<string, unknown> | undefined;
      return b?.['ownerId'] === ownerId && b?.['property'] === property;
    });
    if (rawKind === 'motion.setKeyframe') {
      const value = Number(rawOp['value'] ?? 1);
      const interpolation =
        typeof rawOp['interpolation'] === 'string' ? rawOp['interpolation'] : 'ease-out';
      if (!anim) {
        anim = {
          id: `anim-${idPrefix}`,
          binding: { ownerKind: 'visual-object', ownerId, property, timeDomain: 'composition' },
          keyframes: [],
        };
        anims.push(anim);
      }
      const kfs = (anim['keyframes'] as Array<Record<string, unknown>>) ?? [];
      const existingIdx = kfs.findIndex((k) => k['timeUs'] === timeUs);
      const kf = { id: `kf-${idPrefix}-${kfs.length}`, timeUs, value, interpolation };
      if (existingIdx >= 0) kfs[existingIdx] = kf;
      else kfs.push(kf);
      kfs.sort((a, b) => Number(a['timeUs']) - Number(b['timeUs']));
      anim['keyframes'] = kfs;
    } else if (anim) {
      const kfs = (anim['keyframes'] as Array<Record<string, unknown>>) ?? [];
      anim['keyframes'] = kfs.filter((k) => k['timeUs'] !== timeUs);
    }
    visual['propertyAnimations'] = anims;
    visual['updatedAt'] = new Date().toISOString();
    return {
      bundle,
      operationKind: rawKind,
      receiptExtras: { ownerId, property, timeUs },
    };
  }

  if (rawKind === 'marker.add' || rawKind === 'timeline.addMarker') {
    const rawMarker =
      rawOp['marker'] && typeof rawOp['marker'] === 'object' && !Array.isArray(rawOp['marker'])
        ? (rawOp['marker'] as Record<string, unknown>)
        : rawOp;
    const rawTimeUs =
      typeof rawMarker['timeUs'] === 'number' && Number.isFinite(rawMarker['timeUs'])
        ? Math.max(0, Math.round(rawMarker['timeUs']))
        : typeof rawMarker['timeSec'] === 'number' && Number.isFinite(rawMarker['timeSec'])
          ? Math.max(0, Math.round(rawMarker['timeSec'] * 1_000_000))
          : typeof rawMarker['timeSeconds'] === 'number' &&
              Number.isFinite(rawMarker['timeSeconds'])
            ? Math.max(0, Math.round(rawMarker['timeSeconds'] * 1_000_000))
            : undefined;
    if (rawTimeUs === undefined) {
      throw new Error('marker.add requires a non-negative timeUs (or timeSec) value.');
    }
    const existingMarkers = Array.isArray(visual['markers'])
      ? ([...(visual['markers'] as Record<string, unknown>[])] as Record<string, unknown>[])
      : [];
    const markerId =
      typeof rawMarker['id'] === 'string' && rawMarker['id'].trim().length > 0
        ? rawMarker['id'].trim()
        : `marker-${idPrefix}-${existingMarkers.length + 1}`;
    if (existingMarkers.some((m) => m?.['id'] === markerId)) {
      throw new Error(`Marker "${markerId}" already exists.`);
    }
    const label =
      typeof rawMarker['label'] === 'string' && rawMarker['label'].trim().length > 0
        ? rawMarker['label'].trim().slice(0, 160)
        : `Marker ${existingMarkers.length + 1}`;
    const kind = rawMarker['kind'] === 'chapter' ? 'chapter' : 'marker';
    const color =
      typeof rawMarker['color'] === 'string' &&
      /^#[0-9a-fA-F]{3,8}$/.test(rawMarker['color'].trim())
        ? rawMarker['color'].trim()
        : '#f2c94c';
    const marker: Record<string, unknown> = {
      id: markerId,
      timeUs: rawTimeUs,
      label,
      kind,
      color,
    };
    visual['markers'] = [...existingMarkers, marker];
    return {
      bundle,
      operationKind: 'marker.add',
      receiptExtras: { markerId, marker },
    };
  }

  if (rawKind === 'marker.remove' || rawKind === 'timeline.removeMarker') {
    const markerId =
      typeof rawOp['markerId'] === 'string' && rawOp['markerId'].trim().length > 0
        ? rawOp['markerId'].trim()
        : typeof rawOp['id'] === 'string' && rawOp['id'].trim().length > 0
          ? rawOp['id'].trim()
          : '';
    if (!markerId) {
      throw new Error('marker.remove requires a markerId.');
    }
    const existingMarkers = Array.isArray(visual['markers'])
      ? (visual['markers'] as Record<string, unknown>[])
      : [];
    const nextMarkers = existingMarkers.filter((m) => m?.['id'] !== markerId);
    if (nextMarkers.length === existingMarkers.length) {
      throw new Error(`Marker "${markerId}" was not found.`);
    }
    visual['markers'] = nextMarkers;
    return {
      bundle,
      operationKind: 'marker.remove',
      receiptExtras: { markerId },
    };
  }

  throw new Error(
    `Unsupported live joy_edit operation "${rawKind}". Supported: ${LIVE_EDIT_SUPPORTED_OPERATIONS.join(', ')}`,
  );
}

export interface LiveProjectHeadPortLike {
  readHead(projectId: string): Promise<LiveProjectHeadLike | undefined>;
  commit(request: {
    readonly projectId: string;
    readonly requestKey: string;
    readonly expectedRevision: string | null;
    readonly bundle: unknown;
    readonly policyDigest?: string;
    readonly operationDigest?: string;
  }): Promise<{ readonly resultingRevision: string }>;
}

export function createLiveProjectHeadRpcExecutor(deps: {
  readonly coordinator: DesktopSkillCoordinator;
  readonly projectsRoot: string | null;
  readonly heads: LiveProjectHeadPortLike;
  readonly resolveProjectFolderRoot?: ((projectId: string) => string | undefined) | undefined;
  readonly registerLocalAsset?:
    | ((
        asset: {
          readonly id: string;
          readonly kind: 'video' | 'audio' | 'image';
          readonly displayName: string;
          readonly sha256: string;
          readonly bytes: number;
          readonly descriptor: Record<string, unknown>;
        },
        filePath: string,
      ) => void)
    | undefined;
  readonly onHeadCommitted?:
    ((info: { readonly projectId: string; readonly revision: string }) => void) | undefined;
}): Pick<LiveEditorRpcAdapter, 'inspectProject' | 'discoverTargets' | 'applyEdit' | 'undoEdit'> {
  const undoStacks = new Map<
    string,
    Array<{
      readonly baseRevision: string;
      readonly appliedRevision: string;
      readonly baseBundle: Record<string, unknown>;
    }>
  >();

  const inspectActiveProject = async () => {
    const active = deps.coordinator.getActiveWindowBinding();
    return buildLiveProjectHeadInspection({
      projectId: active?.projectId ?? 'local-editor-project',
      title: active?.title ?? 'JOY Media',
      workspaceState: active?.workspaceState ?? 'Writable',
      projectsRoot: deps.projectsRoot,
      readHead: (projectId) => deps.heads.readHead(projectId),
    });
  };

  return {
    inspectProject: inspectActiveProject,
    discoverTargets: inspectActiveProject,
    applyEdit: async (args) => {
      const active = deps.coordinator.getActiveWindowBinding();
      const projectId =
        typeof args['projectId'] === 'string' && args['projectId'].trim().length > 0
          ? args['projectId'].trim()
          : (active?.projectId ?? 'local-editor-project');
      const head = await deps.heads.readHead(projectId);
      if (!head || !head.bundle) {
        return {
          ok: false,
          code: 'PROJECT_NOT_FOUND',
          message: `Project "${projectId}" has no saved head.`,
        };
      }
      const expectedRevision =
        typeof args['expectedRevision'] === 'string' && args['expectedRevision'].trim().length > 0
          ? args['expectedRevision'].trim()
          : head.revision;
      if (expectedRevision !== head.revision) {
        throw new DesktopSkillSessionError(
          'REVISION_CONFLICT',
          `Expected revision "${expectedRevision}", current revision is "${head.revision}".`,
          { expectedRevision, actualRevision: head.revision },
        );
      }
      const rawOp =
        args['operation'] &&
        typeof args['operation'] === 'object' &&
        !Array.isArray(args['operation'])
          ? (args['operation'] as Record<string, unknown>)
          : {};
      const rawKind = readOperationKind(rawOp);

      let importedAsset: LiveImportedAssetMetadata | undefined;
      if (rawKind === 'media.import' || rawKind === 'importMedia') {
        const rawFile = typeof rawOp['filePath'] === 'string' ? rawOp['filePath'].trim() : '';
        if (!rawFile) {
          throw new Error('media.import requires filePath.');
        }
        const resolvedFile = resolve(rawFile);
        if (!existsSync(resolvedFile)) {
          throw new Error(`Media file does not exist: "${resolvedFile}".`);
        }
        const lst = lstatSync(resolvedFile);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          throw new Error('media.import rejects symlinks and non-regular files.');
        }
        const bytesBuf = readFileSync(resolvedFile);
        const sha256 = createHash('sha256').update(bytesBuf).digest('hex');
        const ext = extname(resolvedFile).toLowerCase();
        const inferredKind: 'video' | 'audio' | 'image' =
          rawOp['mediaKind'] === 'audio' || /\.(?:wav|mp3|aac|flac|m4a|ogg)$/i.test(ext)
            ? 'audio'
            : rawOp['mediaKind'] === 'image' || /\.(?:png|jpe?g|webp|gif)$/i.test(ext)
              ? 'image'
              : 'video';
        const mimeType =
          inferredKind === 'audio'
            ? ext === '.mp3'
              ? 'audio/mpeg'
              : 'audio/wav'
            : inferredKind === 'image'
              ? ext === '.png'
                ? 'image/png'
                : 'image/jpeg'
              : 'video/mp4';
        const assetId = `asset-${sha256.slice(0, 16)}`;
        const displayName =
          typeof rawOp['displayName'] === 'string' && rawOp['displayName'].trim().length > 0
            ? rawOp['displayName'].trim()
            : basename(resolvedFile);
        let stagedPath = resolvedFile;
        const folderRoot = deps.resolveProjectFolderRoot?.(projectId);
        if (folderRoot && existsSync(folderRoot)) {
          const originalsDir = join(folderRoot, 'originals');
          mkdirSync(originalsDir, { recursive: true });
          const dest = join(originalsDir, `${assetId}${ext || '.bin'}`);
          if (!existsSync(dest)) {
            copyFileSync(resolvedFile, dest);
          }
          stagedPath = dest;
        }
        const byteCount = statSync(stagedPath).size;
        deps.registerLocalAsset?.(
          {
            id: assetId,
            kind: inferredKind,
            displayName,
            sha256,
            bytes: byteCount,
            descriptor: { mimeType, source: 'joy-live-mcp' },
          },
          stagedPath,
        );
        importedAsset = {
          assetId,
          kind: inferredKind,
          displayName,
          sha256,
          bytes: byteCount,
          mimeType,
          ...(typeof rawOp['durationUs'] === 'number'
            ? { durationUs: Math.trunc(rawOp['durationUs']) }
            : {}),
          ...(typeof rawOp['width'] === 'number' ? { width: Math.trunc(rawOp['width']) } : {}),
          ...(typeof rawOp['height'] === 'number' ? { height: Math.trunc(rawOp['height']) } : {}),
        };
      }

      const idKey =
        typeof args['idempotencyKey'] === 'string' && args['idempotencyKey'].trim().length > 0
          ? args['idempotencyKey'].trim()
          : `live-edit-${randomUUID().slice(0, 10)}`;
      const baseBundle = structuredClone(head.bundle) as Record<string, unknown>;
      const mutated = mutateLiveBundleForOperation(baseBundle, rawOp, {
        importedAsset,
        idPrefix: idKey.replace(/[^A-Za-z0-9_-]/g, '').slice(-8) || randomUUID().slice(0, 8),
      });
      const opDigest = createHash('sha256').update(canonicalJson(rawOp)).digest('hex');
      const committed = await deps.heads.commit({
        projectId,
        requestKey: `live-mcp:${idKey}`,
        expectedRevision: head.revision,
        bundle: mutated.bundle,
        policyDigest: 'joy-live-mcp-v1',
        operationDigest: opDigest,
      });

      const stack = undoStacks.get(projectId) ?? [];
      stack.push({
        baseRevision: head.revision,
        appliedRevision: committed.resultingRevision,
        baseBundle,
      });
      if (stack.length > 32) stack.shift();
      undoStacks.set(projectId, stack);

      deps.onHeadCommitted?.({ projectId, revision: committed.resultingRevision });
      return {
        ok: true,
        projectId,
        previousRevision: head.revision,
        revision: committed.resultingRevision,
        operationKind: mutated.operationKind,
        ...mutated.receiptExtras,
      };
    },
    undoEdit: async (args) => {
      const active = deps.coordinator.getActiveWindowBinding();
      const projectId =
        typeof args['projectId'] === 'string' && args['projectId'].trim().length > 0
          ? args['projectId'].trim()
          : (active?.projectId ?? 'local-editor-project');
      const head = await deps.heads.readHead(projectId);
      if (!head) {
        return {
          ok: false,
          code: 'PROJECT_NOT_FOUND',
          message: `Project "${projectId}" not found.`,
        };
      }
      if (
        typeof args['expectedRevision'] === 'string' &&
        args['expectedRevision'].trim().length > 0 &&
        args['expectedRevision'].trim() !== head.revision
      ) {
        throw new DesktopSkillSessionError(
          'REVISION_CONFLICT',
          `Expected revision "${args['expectedRevision']}", current revision is "${head.revision}".`,
        );
      }
      const stack = undoStacks.get(projectId) ?? [];
      const top = stack[stack.length - 1];
      if (!top || top.appliedRevision !== head.revision) {
        return {
          ok: false,
          code: 'NOTHING_TO_UNDO',
          message: 'No live MCP edit is eligible for undo at the current project revision.',
        };
      }
      stack.pop();
      const restored = await deps.heads.commit({
        projectId,
        requestKey: `live-mcp-undo:${randomUUID().slice(0, 10)}`,
        expectedRevision: head.revision,
        bundle: top.baseBundle,
        policyDigest: 'joy-live-mcp-undo-v1',
        operationDigest: createHash('sha256').update(`undo:${head.revision}`).digest('hex'),
      });
      deps.onHeadCommitted?.({ projectId, revision: restored.resultingRevision });
      return {
        ok: true,
        projectId,
        undoneRevision: head.revision,
        restoredBaseRevision: top.baseRevision,
        revision: restored.resultingRevision,
      };
    },
  };
}
