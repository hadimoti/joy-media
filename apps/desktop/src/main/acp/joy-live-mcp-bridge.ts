import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  promises as fsp,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, delimiter, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { validateAndPrepareLiveRenderOutputPath } from '../live-headless-render.js';
import { isSafeLocalPathSyntax } from '../../file-boundary.js';
import {
  isDestructiveTimelineOperationRequest,
  type AcpWriteApprovalPolicy,
} from '@joy-media/joy-agent-engine';
import {
  buildTextDocumentWithHighlights,
  canonicalBindingKey,
  estimateCenteredTextTopY,
  isContentFontFamily,
  PROPERTY_OWNER_KINDS,
  PROPERTY_TIME_DOMAINS,
  resolveContentFontFamily,
  textTemplateById,
  type BezierHandlesV1,
  type KeyframeV1,
  type PropertyBindingV2,
  type TextDocumentV1,
  type TextFillV1,
  type TextHighlightSpanV1,
} from '@joy-media/project-schema';
import {
  MAX_RECOVERY_CHUNK_BYTES,
  RECOVERY_TOKEN,
  type FolderRecoveryRequest,
} from '../../store/project-folder-recovery.js';
import {
  DesktopSkillSessionError,
  isVerifiedJoyWindowTitle,
  type DesktopBrowserWindowLike,
  type DesktopSkillCoordinator,
  type DesktopWorkspaceState,
} from '../agent-skill-session.js';
import type { GenerationCreditQuote } from '../providers/generation/adapter-contract.js';
import {
  collectOpaqueInputRefs,
  computeGenerationApprovalDigest,
} from '../providers/generation/durable-job-queue.js';
import type { AcpMcpServerDescriptor } from './vendor/openfilm/agents.js';
import { listenLocal } from './vendor/openfilm/listen-local.js';

export const JOY_LIVE_MCP_PROTOCOL_VERSION = '2025-03-26' as const;
export const JOY_LIVE_MCP_MAX_BODY_BYTES = 4 * 1024 * 1024;
const execFileAsync = promisify(execFile);

function resolvePathToolExecutable(command: 'ffmpeg' | 'ffprobe'): string | undefined {
  const pathEnv = process.env['PATH'] ?? process.env['Path'] ?? '';
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"+|"+$/gu, '');
    if (!dir || dir === '.' || dir === '.\\') continue;
    for (const suffix of suffixes) {
      const candidate = join(dir, `${command}${suffix}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

const PRORES_FOURCC_SIGNATURES = ['ap4h', 'ap4x', 'apch', 'apcn', 'apcs', 'apco'] as const;

/** Lightweight QuickTime ProRes 4CC header/trailer sniff so missing ffprobe never imports raw ProRes. */
function sniffMovContainsProRes(filePath: string): boolean {
  let fd: number | undefined;
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.size < 32) return false;
    fd = openSync(filePath, 'r');
    const headLen = Math.min(stat.size, 65_536);
    const headBuf = Buffer.alloc(headLen);
    readSync(fd, headBuf, 0, headLen, 0);
    const headLatin = headBuf.toString('latin1');
    if (PRORES_FOURCC_SIGNATURES.some((tag) => headLatin.includes(tag))) return true;
    if (stat.size > headLen) {
      const tailLen = Math.min(stat.size - headLen, 262_144);
      const tailBuf = Buffer.alloc(tailLen);
      readSync(fd, tailBuf, 0, tailLen, stat.size - tailLen);
      const tailLatin = tailBuf.toString('latin1');
      if (PRORES_FOURCC_SIGNATURES.some((tag) => tailLatin.includes(tag))) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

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
  readonly providerId: 'wangp' | 'runway' | 'kling';
  readonly projectId: string;
  readonly durableJobId: string;
  readonly approvedRootId?: string | undefined;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly modelId: string;
  readonly mediaKind: 'image' | 'video';
  readonly prompt: string;
  readonly opaqueInputAssetRefs?: readonly string[] | undefined;
  readonly startAssetId?: string | undefined;
  readonly referenceAssetIds?: readonly string[] | undefined;
  readonly seed?: number | undefined;
  readonly templateId?: string | undefined;
  readonly steps?: number | undefined;
  readonly negativePrompt?: string | undefined;
  readonly loraPreset?: string | undefined;
  readonly resolution?: string | undefined;
  readonly fps?: number | undefined;
  readonly quantity?: number | undefined;
  readonly durationSeconds?: number | undefined;
  readonly aspectRatio?: string | undefined;
  readonly awaitCompletion?: boolean | undefined;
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
  renderProject?(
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
    readonly approvedRootId?: string | undefined;
    readonly accountRefId?: string | undefined;
    readonly connectionGeneration?: number | undefined;
    readonly quote: GenerationCreditQuote;
    readonly approvalDigest: string;
  }>;
  submitApprovedPersonalGeneration?(
    request: LiveEditorChargeableSubmitRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
  getPersonalGenerationStatus?(
    args: Readonly<Record<string, unknown>>,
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
  /** Resolves omitted `approvedRootId` to match the orchestrator's `defaultLibraryRoot()`. */
  readonly defaultApprovedRootId?: (() => string) | undefined;
  readonly onSpendBlocked?:
    | ((info: {
        readonly providerId: string;
        readonly code: string;
        readonly reason: string;
      }) => void)
    | undefined;
  readonly nowMs?: (() => number) | undefined;
  /** Optional fallback matcher allowing title/slug aliases for the active bound projectId (`BUG-P11-JC-09`). */
  readonly resolveActiveProjectAlias?:
    ((requestedProjectId: string, activeProjectId: string) => boolean) | undefined;
}

const FOLDER_HASH_SUFFIX_RE = /-[0-9a-f]{16}(?:\.joyproj)?$/i;

function stripJoyWindowTitleChrome(title: string): string {
  return title
    .replace(/^JOY Media\s*[—–-]\s*/i, '')
    .replace(/\s*[—–-]\s*JOY Media$/i, '')
    .replace(/\.joyproj$/i, '')
    .replace(/-[0-9a-f]{16}$/i, '')
    .trim();
}

function stripJoyWindowTitleChromeKeepHash(title: string): string {
  return title
    .replace(/^JOY Media\s*[—–-]\s*/i, '')
    .replace(/\s*[—–-]\s*JOY Media$/i, '')
    .replace(/\.joyproj$/i, '')
    .trim();
}

function slugifyProjectLabel(value: string): string {
  return stripJoyWindowTitleChrome(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Matches a caller-supplied project title or slug against the active bound project's title/folder
 * labels (`BUG-P11-JC-09`) without weakening cross-project isolation for unrelated IDs.
 * When `requestedProjectId` carries an explicit 16-hex folder-hash suffix, the hash is preserved
 * and must match exactly (never stripped to bare stem).
 */
export function matchesActiveProjectAlias(
  requestedProjectId: string,
  candidates: readonly (string | undefined)[],
): boolean {
  const reqTrimmed = requestedProjectId.trim();
  if (!reqTrimmed) return false;
  if (FOLDER_HASH_SUFFIX_RE.test(reqTrimmed)) {
    const reqExact = stripJoyWindowTitleChromeKeepHash(reqTrimmed).toLowerCase();
    for (const rawCandidate of candidates) {
      if (typeof rawCandidate !== 'string' || rawCandidate.trim().length === 0) continue;
      const candExact = stripJoyWindowTitleChromeKeepHash(rawCandidate).toLowerCase();
      if (candExact === reqExact) {
        return true;
      }
    }
    return false;
  }
  const reqLower = reqTrimmed.toLowerCase();
  const reqSlug = slugifyProjectLabel(reqTrimmed);
  for (const rawCandidate of candidates) {
    if (typeof rawCandidate !== 'string' || rawCandidate.trim().length === 0) continue;
    const stripped = stripJoyWindowTitleChrome(rawCandidate);
    if (!stripped) continue;
    if (stripped.toLowerCase() === reqLower || rawCandidate.trim().toLowerCase() === reqLower) {
      return true;
    }
    const candSlug = slugifyProjectLabel(stripped);
    if (reqSlug.length > 0 && candSlug.length > 0 && candSlug === reqSlug) {
      return true;
    }
  }
  return false;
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
  if (toolName === 'joy_edit' && Array.isArray(args['operations'])) {
    return (args['operations'] as unknown[]).some((op) =>
      isDestructiveTimelineOperationRequest(toolName, { ...args, operation: op }),
    );
  }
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
    readonly defaultApprovedRootId?: string | undefined;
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
    approvedRootId: request.approvedRootId ?? options.defaultApprovedRootId ?? 'default',
    providerId,
    accountRefId: request.accountRefId,
    connectionGeneration: request.connectionGeneration,
    modelId: request.modelId,
    mediaKind: request.mediaKind,
    prompt: request.prompt,
    opaqueInputAssetRefs: collectOpaqueInputRefs({
      opaqueInputAssetRefs: request.opaqueInputAssetRefs,
      startImageRef: request.startAssetId,
      referenceAssetRefs: request.referenceAssetIds,
    }),
    quantity: request.quantity ?? 1,
    ...(request.durationSeconds === undefined ? {} : { durationSeconds: request.durationSeconds }),
    ...(request.aspectRatio === undefined ? {} : { aspectRatio: request.aspectRatio }),
    ...(request.resolution === undefined ? {} : { resolution: request.resolution }),
    ...(request.fps === undefined ? {} : { fps: request.fps }),
    ...(request.seed === undefined ? {} : { seed: request.seed }),
    ...(request.templateId === undefined ? {} : { templateId: request.templateId }),
    ...(request.steps === undefined ? {} : { steps: request.steps }),
    ...(request.negativePrompt === undefined ? {} : { negativePrompt: request.negativePrompt }),
    ...(request.loraPreset === undefined ? {} : { loraPreset: request.loraPreset }),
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
    name: 'joy_capabilities',
    description:
      'List JOY Media Desktop live host version, MCP protocol support, active window/project binding, supported edit operations, and render profiles.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'joy_project_inspect',
    description:
      'Inspect the live open JOY Media Desktop project state (including unsaved edits and optional bounded compact grounding).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        compact: { type: 'boolean' },
        budgetTier: { type: 'string', enum: ['4k', 'standard'] },
      },
    },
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
      'Apply or stage transactional, undoable timeline/project edits in the live JOY Media Desktop window. Prefer batching multi-step edits into ONE call via operations: [op1, op2, ...] (1..32 ops, atomic single commit + single undo). Compact op specs: media.import({filePath,trackId?,startUs?,durationUs?,displayName?,mediaKind?}), timeline.addTrack({family:"visual"|"audio",name?,trackId?,order?}), composition.setDuration({durationUs}), text.insertTemplate({trackId?,templateId?,content,startUs,durationUs,placementPreset?|"top"|"upper"|"center"|"lower-third"|"bottom",xPx?,yPx?,fontFamily?,fontSizePx?,fontWeight?,color?,maxWidthPx?,accentWord?,accentColor?,highlightSpans?}), text.setContent|text.setStyle({objectId|clipId,content?,fontFamily?,fontSizePx?,fontWeight?,color?,maxWidthPx?,xPx?,yPx?,accentWord?,accentColor?,highlightSpans?}), motion.setKeyframe({binding:{ownerKind,ownerId,propertyId,timeDomain},key:{timeUs,value,interpolation,bezier?}} or {objectId|clipId,propertyId|property,timeUs,value,interpolation?}), motion.removeKeyframe({binding|objectId|clipId,propertyId|property,timeUs}), timeline.trimClip({clipId,newStartUs,newEndUs|durationUs}), timeline.splitClip({clipId,atUs|splitTimeUs,newClipId?}), timeline.moveClip({clipId,newStartUs,targetTrackId?}), timeline.removeClip({clipId}), marker.add({timeUs|timeSec,label?,color?,kind?}).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        expectedRevision: { type: 'string' },
        idempotencyKey: { type: 'string' },
        operation: {
          type: 'object',
          description:
            'Single edit operation payload (backwards-compatible). Must include "kind". For 2+ edits, prefer "operations" array to apply atomically in one commit.',
          properties: {
            kind: {
              type: 'string',
              description: 'Operation kind from joy_project_inspect.supportedOperations.',
            },
          },
          required: ['kind'],
        },
        operations: {
          type: 'array',
          minItems: 1,
          maxItems: 32,
          description:
            'Atomic batch of 1..32 edit operations applied sequentially on one head commit and one undo entry.',
          items: {
            type: 'object',
            properties: {
              kind: {
                type: 'string',
                description: 'Operation kind from joy_project_inspect.supportedOperations.',
              },
            },
            required: ['kind'],
          },
        },
        approvedProposalId: { type: 'string' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: 'joy_render',
    description:
      'Render/export the committed live JOY Media project to an MP4 file on disk in one call, returning {outputPath, durationSec, bytes, width, height, fps}.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        outputPath: {
          type: 'string',
          description: 'Absolute destination path ending in .mp4.',
        },
        profile: {
          type: 'string',
          enum: ['encode', 'master', 'draft'],
          description: 'Render profile (default: encode).',
        },
        width: { type: 'integer' },
        height: { type: 'integer' },
        fps: { type: 'number' },
      },
      required: ['outputPath'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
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
        files: {
          type: 'object',
          additionalProperties: { type: 'string' },
        },
        trackId: { type: 'string' },
        startUs: { type: 'integer' },
        width: { type: 'integer' },
        height: { type: 'integer' },
        fps: { type: 'number' },
        durationUs: { type: 'integer' },
        transparentBackground: { type: 'boolean' },
        placeOnTimeline: { type: 'boolean' },
        expectedRevision: { type: 'string' },
        idempotencyKey: { type: 'string' },
        approvedProposalId: { type: 'string' },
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
      'Request a preflight quote for local WanGP (0 credits) or a PA-Q credit quote for Runway or Kling media generation before asking user approval.',
    inputSchema: {
      type: 'object',
      properties: {
        providerId: { type: 'string', enum: ['wangp', 'runway', 'kling'] },
        projectId: { type: 'string' },
        approvedRootId: { type: 'string' },
        modelId: { type: 'string' },
        templateId: { type: 'string' },
        mediaKind: { type: 'string', enum: ['image', 'video'] },
        prompt: { type: 'string' },
        negativePrompt: { type: 'string' },
        loraPreset: { type: 'string' },
        startAssetId: { type: 'string' },
        referenceAssetIds: { type: 'array', items: { type: 'string' } },
        seed: { type: 'integer' },
        steps: { type: 'integer', minimum: 1 },
        resolution: { type: 'string' },
        fps: { type: 'number' },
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
      'Submit a media generation job. Local 0-credit WanGP jobs follow normal JoyCode write-approval policy (never blocked on paid-credit spend approval). Chargeable Runway/Kling jobs strictly enforce the PA-Q spend gate.',
    inputSchema: {
      type: 'object',
      properties: {
        providerId: { type: 'string', enum: ['wangp', 'runway', 'kling'] },
        projectId: { type: 'string' },
        approvedRootId: { type: 'string' },
        durableJobId: { type: 'string' },
        accountRefId: { type: 'string' },
        connectionGeneration: { type: 'integer' },
        modelId: { type: 'string' },
        templateId: { type: 'string' },
        mediaKind: { type: 'string', enum: ['image', 'video'] },
        prompt: { type: 'string' },
        negativePrompt: { type: 'string' },
        loraPreset: { type: 'string' },
        startAssetId: { type: 'string' },
        referenceAssetIds: { type: 'array', items: { type: 'string' } },
        seed: { type: 'integer' },
        steps: { type: 'integer', minimum: 1 },
        resolution: { type: 'string' },
        fps: { type: 'number' },
        durationSeconds: { type: 'number' },
        aspectRatio: { type: 'string' },
        awaitCompletion: {
          type: 'boolean',
          description: 'When true, waits for completion up to the host bounded timeout.',
        },
        quote: { type: 'object' },
        approvalDigest: { type: 'string' },
        approvedProposalId: { type: 'string' },
      },
      required: ['providerId', 'modelId', 'mediaKind', 'prompt'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'joy_personal_generation_status',
    description:
      'Poll a personal or local generation job by jobId, list active and recent jobs, or cancel by jobId when requested. Returns progress/phase and imported libraryAssetId once complete so clips can be placed on V1/V2 via joy_edit.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        jobId: { type: 'string' },
        action: { type: 'string', enum: ['get', 'list', 'cancel'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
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
  getCompactProjectHeader?(): Promise<
    { readonly key: string; readonly header: string } | undefined
  >;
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
    requestSignal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    const createApprovalAbortScope = (windowId: number) => {
      const approvalController = new AbortController();
      const abortNow = (): void => {
        if (!approvalController.signal.aborted) {
          approvalController.abort();
        }
      };
      const windowSignal = options.coordinator.getWindowAbortSignal?.(windowId);
      const signals: AbortSignal[] = [];
      if (windowSignal) signals.push(windowSignal);
      if (requestSignal) signals.push(requestSignal);
      for (const sig of signals) {
        if (sig.aborted) {
          abortNow();
          break;
        }
        sig.addEventListener('abort', abortNow, { once: true });
      }
      return {
        signal: approvalController.signal,
        cleanup: () => {
          for (const sig of signals) {
            sig.removeEventListener('abort', abortNow);
          }
        },
      };
    };
    const active = options.coordinator.getActiveWindowBinding();

    if (name === 'joy_capabilities') {
      return toolResultPayload(
        {
          ok: true,
          joyVersion: '1.2.3',
          mcpProtocolVersions: [JOY_LIVE_MCP_PROTOCOL_VERSION],
          ...(active
            ? {
                activeWindow: {
                  windowId: active.windowId,
                  projectId: active.projectId,
                  title: active.title,
                  workspaceState: active.workspaceState,
                },
              }
            : { activeWindow: null }),
          supportedOperations: [...LIVE_EDIT_SUPPORTED_OPERATIONS],
          renderProfiles: ['encode', 'master', 'draft'],
          capabilities: {
            supports3dScenes: true,
            supportsHtmlScenes: true,
            maxBatchOperations: MAX_LIVE_EDIT_BATCH_OPS,
            maxUndoDepth: 32,
          },
        },
        false,
      );
    }

    if (!active) {
      return toolResultPayload(
        {
          code: 'PROJECT_SESSION_CLOSED',
          message: 'No active JOY Media Desktop project window is open.',
        },
        true,
      );
    }

    const requestedProjectId =
      typeof rawArgs['projectId'] === 'string' && rawArgs['projectId'].trim().length > 0
        ? rawArgs['projectId'].trim()
        : undefined;
    const projectId =
      requestedProjectId === undefined ||
      requestedProjectId === active.projectId ||
      matchesActiveProjectAlias(requestedProjectId, [active.title]) ||
      options.resolveActiveProjectAlias?.(requestedProjectId, active.projectId) === true
        ? active.projectId
        : requestedProjectId;
    const requestId = `live-mcp-${randomUUID()}`;

    // Generation submission: 0-credit local WanGP uses normal write-approval policy;
    // chargeable Runway / Kling strictly enforce the fail-closed PA-Q spend gate.
    if (name === 'joy_personal_generation_submit') {
      const providerId = rawArgs['providerId'];
      const isLocalWanGp = providerId === 'wangp';
      const submitReq: Partial<LiveEditorChargeableSubmitRequest> = {
        providerId: providerId as 'wangp' | 'runway' | 'kling',
        projectId,
        durableJobId:
          typeof rawArgs['durableJobId'] === 'string' && rawArgs['durableJobId'].trim().length > 0
            ? rawArgs['durableJobId'].trim()
            : randomUUID(),
        ...(typeof rawArgs['approvedRootId'] === 'string' &&
        rawArgs['approvedRootId'].trim().length > 0
          ? { approvedRootId: rawArgs['approvedRootId'].trim() }
          : {}),
        ...(Array.isArray(rawArgs['opaqueInputAssetRefs'])
          ? {
              opaqueInputAssetRefs: rawArgs['opaqueInputAssetRefs'].filter(
                (x): x is string => typeof x === 'string',
              ),
            }
          : {}),
        ...(typeof rawArgs['startAssetId'] === 'string' && rawArgs['startAssetId'].trim().length > 0
          ? { startAssetId: rawArgs['startAssetId'].trim() }
          : {}),
        ...(Array.isArray(rawArgs['referenceAssetIds'])
          ? {
              referenceAssetIds: rawArgs['referenceAssetIds'].filter(
                (x): x is string => typeof x === 'string' && x.trim().length > 0,
              ),
            }
          : {}),
        ...(typeof rawArgs['seed'] === 'number' && Number.isInteger(rawArgs['seed'])
          ? { seed: rawArgs['seed'] }
          : {}),
        ...(typeof rawArgs['templateId'] === 'string' && rawArgs['templateId'].trim().length > 0
          ? { templateId: rawArgs['templateId'].trim() }
          : {}),
        ...(typeof rawArgs['steps'] === 'number' &&
        Number.isInteger(rawArgs['steps']) &&
        rawArgs['steps'] > 0
          ? { steps: rawArgs['steps'] }
          : {}),
        ...(typeof rawArgs['negativePrompt'] === 'string'
          ? { negativePrompt: rawArgs['negativePrompt'] }
          : {}),
        ...(typeof rawArgs['loraPreset'] === 'string' && rawArgs['loraPreset'].trim().length > 0
          ? { loraPreset: rawArgs['loraPreset'].trim() }
          : {}),
        ...(typeof rawArgs['resolution'] === 'string' && rawArgs['resolution'].trim().length > 0
          ? { resolution: rawArgs['resolution'].trim() }
          : {}),
        ...(typeof rawArgs['fps'] === 'number' && Number.isFinite(rawArgs['fps'])
          ? { fps: rawArgs['fps'] }
          : {}),
        ...(typeof rawArgs['awaitCompletion'] === 'boolean'
          ? { awaitCompletion: rawArgs['awaitCompletion'] }
          : {}),
        ...(typeof rawArgs['quantity'] === 'number' ? { quantity: rawArgs['quantity'] } : {}),
        ...(typeof rawArgs['accountRefId'] === 'string'
          ? { accountRefId: rawArgs['accountRefId'] }
          : isLocalWanGp
            ? { accountRefId: 'local_wangp' }
            : {}),
        ...(typeof rawArgs['connectionGeneration'] === 'number'
          ? { connectionGeneration: rawArgs['connectionGeneration'] }
          : isLocalWanGp
            ? { connectionGeneration: 1 }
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

      if (isLocalWanGp) {
        const approvedProposalId =
          typeof rawArgs['approvedProposalId'] === 'string'
            ? rawArgs['approvedProposalId']
            : undefined;
        const isPreApproved =
          approvedProposalId !== undefined && approvedProposalIds.has(approvedProposalId);
        if (!isPreApproved && policy === 'staged-proposal') {
          const proposalId = `prop-${randomUUID().slice(0, 12)}`;
          const proposal: LiveEditorStagedProposal = {
            proposalId,
            toolName: name,
            projectId,
            destructive: false,
            summary: `Staged local WanGP ${submitReq.mediaKind ?? 'media'} generation (${submitReq.modelId ?? 'default'}) under staged-proposal policy (0 credits)`,
            arguments: { ...rawArgs, projectId },
            createdAt: new Date(nowMs()).toISOString(),
          };
          stagedProposals.set(proposalId, proposal);
          options.onStageProposal?.(proposal);
          if (proposalApprovalHandler !== undefined) {
            const approvalScope = createApprovalAbortScope(active.windowId);
            let verdict: LiveProposalApprovalVerdict = 'deferred';
            try {
              verdict = await proposalApprovalHandler(proposal, approvalScope.signal);
            } catch {
              verdict = 'deferred';
            } finally {
              approvalScope.cleanup();
            }
            if (verdict === 'allow-session') {
              policy = 'auto-apply-reversible';
            }
            if (verdict === 'approved' || verdict === 'allow-session') {
              stagedProposals.delete(proposalId);
              approvedProposalIds.add(proposalId);
            } else if (verdict === 'rejected') {
              stagedProposals.delete(proposalId);
              return toolResultPayload(
                {
                  staged: false,
                  rejected: true,
                  proposalId,
                  code: 'PROPOSAL_REJECTED',
                  message: 'Operator rejected the local WanGP generation proposal.',
                },
                true,
              );
            } else {
              return toolResultPayload(
                {
                  staged: true,
                  proposalId,
                  destructive: false,
                  summary: proposal.summary,
                  message:
                    'Local WanGP generation staged awaiting operator approval in JOY Media Desktop.',
                },
                false,
              );
            }
          } else {
            return toolResultPayload(
              {
                staged: true,
                proposalId,
                destructive: false,
                summary: proposal.summary,
                message:
                  'Local WanGP generation staged awaiting operator approval in JOY Media Desktop.',
              },
              false,
            );
          }
        }
      } else {
        const verdict = evaluatePaQSpendGate(submitReq, {
          isSpendDigestApproved: options.isSpendDigestApproved,
          defaultApprovedRootId: options.defaultApprovedRootId?.(),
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

    if (name === 'joy_personal_generation_status') {
      if (!options.rpc.getPersonalGenerationStatus) {
        return toolResultPayload(
          {
            code: 'MCP_TOOL_ERROR',
            message: 'Personal/local generation status is unavailable in this Desktop session.',
          },
          true,
        );
      }
      const jobId =
        typeof rawArgs['jobId'] === 'string' && rawArgs['jobId'].trim().length > 0
          ? rawArgs['jobId'].trim()
          : undefined;
      const rawAction = rawArgs['action'];
      if (
        rawAction !== undefined &&
        rawAction !== 'get' &&
        rawAction !== 'list' &&
        rawAction !== 'cancel'
      ) {
        return toolResultPayload(
          {
            code: 'MCP_INVALID_ARGUMENTS',
            message: 'action must be one of "get", "list", or "cancel".',
          },
          true,
        );
      }
      const action: 'get' | 'list' | 'cancel' = rawAction ?? (jobId ? 'get' : 'list');
      if ((action === 'get' || action === 'cancel') && !jobId) {
        return toolResultPayload(
          {
            code: 'MCP_INVALID_ARGUMENTS',
            message: `jobId is required when action is "${action}".`,
          },
          true,
        );
      }
      const limit =
        typeof rawArgs['limit'] === 'number' &&
        Number.isInteger(rawArgs['limit']) &&
        rawArgs['limit'] >= 1 &&
        rawArgs['limit'] <= 100
          ? rawArgs['limit']
          : undefined;
      try {
        const status = await options.coordinator.runWindowBoundOperation({
          windowId: active.windowId,
          projectId,
          requestId,
          requireWritable: action === 'cancel',
          run: (signal) =>
            options.rpc.getPersonalGenerationStatus!(
              {
                ...rawArgs,
                projectId,
                action,
                ...(jobId === undefined ? {} : { jobId }),
                ...(limit === undefined ? {} : { limit }),
              },
              signal,
            ),
        });
        return toolResultPayload(status, false);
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
        if (rawArgs['compact'] === true && typeof data['compactGrounding'] !== 'string') {
          const budgetTier = rawArgs['budgetTier'] === '4k' ? '4k' : 'standard';
          const compactGrounding = buildLiveCompactTimelineGrounding(data, budgetTier);
          if (
            data['ok'] !== false &&
            typeof data['revision'] === 'string' &&
            data['revision'].trim().length > 0
          ) {
            options.coordinator.recoverConflictToWritable(active.windowId, inspectProjectId);
          }
          return toolResultPayload({ ...data, compactGrounding }, false);
        }
        if (
          data['ok'] !== false &&
          typeof data['revision'] === 'string' &&
          data['revision'].trim().length > 0
        ) {
          options.coordinator.recoverConflictToWritable(active.windowId, inspectProjectId);
        }
        return toolResultPayload(data, false);
      } catch (error) {
        return formatBridgeError(error, active.projectId);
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
        return formatBridgeError(error, active.projectId);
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
        return formatBridgeError(error, active.projectId);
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
        return formatBridgeError(error, active.projectId);
      }
    }

    if (name === 'joy_render') {
      if (!options.rpc.renderProject) {
        return toolResultPayload(
          {
            code: 'MCP_TOOL_ERROR',
            message: 'Headless live project rendering is unavailable in this Desktop session.',
          },
          true,
        );
      }
      try {
        const data = await options.coordinator.runWindowBoundOperation({
          windowId: active.windowId,
          projectId,
          requestId,
          requireWritable: false,
          run: (signal) => options.rpc.renderProject!({ ...rawArgs, projectId }, signal),
        });
        return toolResultPayload(data, false);
      } catch (error) {
        return formatBridgeError(error, active.projectId);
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
          Array.isArray(rawArgs['operations']) && rawArgs['operations'].length > 0
            ? `batch(${rawArgs['operations'].length} ops: ${(rawArgs['operations'] as unknown[])
                .slice(0, 4)
                .map((op) => readOperationKind(op) || 'op')
                .join(', ')}${rawArgs['operations'].length > 4 ? ', ...' : ''})`
            : readOperationKind(rawArgs['operation']) || name;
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
          const approvalScope = createApprovalAbortScope(active.windowId);
          let verdict: LiveProposalApprovalVerdict = 'deferred';
          try {
            verdict = await proposalApprovalHandler(proposal, approvalScope.signal);
          } catch {
            verdict = 'deferred';
          } finally {
            approvalScope.cleanup();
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
                run: (signal) => {
                  if (name === 'joy_scene_write_html') {
                    if (!options.rpc.writeHtmlScene) {
                      throw new Error(
                        'joy_scene_write_html is unavailable in this Desktop session.',
                      );
                    }
                    return options.rpc.writeHtmlScene({ ...rawArgs, projectId }, signal);
                  }
                  return options.rpc.applyEdit({ ...rawArgs, projectId }, signal);
                },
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
          run: (signal) => {
            if (name === 'joy_scene_write_html') {
              if (!options.rpc.writeHtmlScene) {
                throw new Error('joy_scene_write_html is unavailable in this Desktop session.');
              }
              return options.rpc.writeHtmlScene(executionArgs, signal);
            }
            return options.rpc.applyEdit(executionArgs, signal);
          },
        });
        return toolResultPayload(data, false);
      } catch (error) {
        return formatBridgeError(error, active.projectId);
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
          serverInfo: { name: 'joy-media-live', version: '1.2.3' },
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
      const requestAbortController = new AbortController();
      const onReqClose = (): void => {
        if (!res.writableEnded && !requestAbortController.signal.aborted) {
          requestAbortController.abort();
        }
      };
      res.on('close', onReqClose);
      if (res.destroyed || res.closed) {
        requestAbortController.abort();
      }
      try {
        const result = await handleToolCall(toolName, toolArgs, requestAbortController.signal);
        if (!res.writableEnded) {
          writeJson(res, 200, { jsonrpc: '2.0', id, result });
        }
      } finally {
        res.off('close', onReqClose);
      }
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
    getCompactProjectHeader: async () => {
      const active = options.coordinator.getActiveWindowBinding();
      if (!active) return undefined;
      try {
        const controller = new AbortController();
        const snapshot = await options.rpc.inspectProject(
          { projectId: active.projectId },
          controller.signal,
        );
        const rev = typeof snapshot['revision'] === 'string' ? snapshot['revision'] : '';
        if (!rev) return undefined;
        const w = typeof snapshot['width'] === 'number' ? snapshot['width'] : 1920;
        const h = typeof snapshot['height'] === 'number' ? snapshot['height'] : 1080;
        const fr = snapshot['frameRate'] as { num?: number; den?: number } | undefined;
        const fps =
          typeof fr?.num === 'number' && typeof fr?.den === 'number' && fr.den > 0
            ? Math.round((fr.num / fr.den) * 100) / 100
            : 30;
        const durUs = typeof snapshot['durationUs'] === 'number' ? snapshot['durationUs'] : 0;
        const durSec = Math.round((durUs / 1_000_000) * 100) / 100;
        const tracks = Array.isArray(snapshot['tracks'])
          ? (snapshot['tracks'] as Array<Record<string, unknown>>)
              .slice(0, 16)
              .map(
                (t) =>
                  `${String(t['id'] ?? '?')}(${String(t['family'] ?? 'visual')},${Number(t['clipsCount'] ?? 0)})`,
              )
              .join(', ')
          : 'none';
        const header = `[JOY Live Project Header]\nprojectId=${active.projectId} revision=${rev} canvas=${w}x${h}@${fps}fps duration=${durSec}s tracks=[${tracks}]\nBatch multi-step edits into ONE joy_edit call using operations:[...] (1..32 ops). Use joy_render({outputPath}) to export MP4 directly.`;
        return { key: `${active.projectId}:${rev}`, header };
      } catch {
        return undefined;
      }
    },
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

const LIVE_COMPACT_HEADER =
  '[TIMELINE GROUNDED — ground cuts, motion cues, and openfilm-0.1 beat sync in these exact IDs and measured timestamps; do not invent unmeasured beats]' as const;

function sanitizeLiveGroundingLabel(raw: string, maxChars = 48): string {
  let cleaned = '';
  let lastWasSpace = false;
  for (const ch of raw) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp === 0x200c || cp === 0x200d) {
      cleaned += ch;
      lastWasSpace = false;
      continue;
    }
    if (
      cp === 0x09 ||
      cp === 0x0a ||
      cp === 0x0b ||
      cp === 0x0c ||
      cp === 0x0d ||
      cp === 0x20 ||
      cp === 0x2028 ||
      cp === 0x2029
    ) {
      if (!lastWasSpace && cleaned.length > 0) {
        cleaned += ' ';
        lastWasSpace = true;
      }
      continue;
    }
    if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) continue;
    cleaned += ch;
    lastWasSpace = false;
  }
  if (lastWasSpace && cleaned.endsWith(' ')) cleaned = cleaned.slice(0, -1);
  let out = '';
  let count = 0;
  for (const ch of cleaned) {
    if (count >= maxChars) break;
    out += ch;
    count += 1;
  }
  return out.trim();
}

function truncateLiveUtf8CodePoints(text: string, maxBytes: number, suffix = '...'): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const useSuffix = suffix.length > 0 && suffixBytes < maxBytes;
  const bodyBudget = useSuffix ? maxBytes - suffixBytes : maxBytes;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > bodyBudget) break;
    out += ch;
    used += b;
  }
  return useSuffix ? `${out}${suffix}` : out;
}

function buildLiveCompactTimelineGrounding(
  inspection: Readonly<Record<string, unknown>>,
  budgetTier: '4k' | 'standard',
): string {
  const maxBytes = budgetTier === '4k' ? 560 : 1100;
  const lines: string[] = [];
  let usedBytes = 0;
  const pushLine = (line: string): boolean => {
    const nl = lines.length > 0 ? 1 : 0;
    const len = Buffer.byteLength(line, 'utf8');
    if (usedBytes + nl + len > maxBytes) return false;
    lines.push(line);
    usedBytes += nl + len;
    return true;
  };
  if (!pushLine(LIVE_COMPACT_HEADER)) {
    return truncateLiveUtf8CodePoints(LIVE_COMPACT_HEADER, maxBytes);
  }
  const width = typeof inspection['width'] === 'number' ? Math.round(inspection['width']) : 1920;
  const height = typeof inspection['height'] === 'number' ? Math.round(inspection['height']) : 1080;
  const fr = isPlainRecord(inspection['frameRate']) ? inspection['frameRate'] : undefined;
  const fpsNum = typeof fr?.['num'] === 'number' ? fr['num'] : 30;
  const fpsDen = typeof fr?.['den'] === 'number' && fr['den'] > 0 ? fr['den'] : 1;
  const fpsVal = fpsNum / fpsDen;
  const fpsText =
    Math.abs(fpsVal - Math.round(fpsVal)) < 1e-6
      ? `${Math.round(fpsVal)}fps`
      : `${fpsVal.toFixed(2).replace(/\.?0+$/, '')}fps`;
  const durationUs =
    typeof inspection['durationUs'] === 'number' && Number.isFinite(inspection['durationUs'])
      ? Math.max(0, inspection['durationUs'])
      : 0;
  const compParts = [
    `COMP: ${width}x${height}@${fpsText}`,
    `dur=${(durationUs / 1_000_000).toFixed(2)}s`,
  ];
  if (typeof inspection['projectId'] === 'string') {
    const cleanId = sanitizeLiveGroundingLabel(inspection['projectId'], 32);
    if (cleanId) compParts.push(`id=${cleanId}`);
  }
  if (typeof inspection['revision'] === 'string') {
    const cleanRev = sanitizeLiveGroundingLabel(inspection['revision'], 24);
    if (cleanRev) compParts.push(`rev=${cleanRev}`);
  }
  pushLine(truncateLiveUtf8CodePoints(compParts.join(' '), Math.max(0, maxBytes - usedBytes - 1)));

  const rawTracks = Array.isArray(inspection['tracks'])
    ? (inspection['tracks'] as Array<Record<string, unknown>>)
    : [];
  let tracksShown = 0;
  for (let i = 0; i < rawTracks.length; i += 1) {
    const track = rawTracks[i]!;
    const trackId = sanitizeLiveGroundingLabel(String(track['id'] ?? 'T'), 24) || 'T';
    const clips = Array.isArray(track['clips'])
      ? (track['clips'] as Array<Record<string, unknown>>)
      : [];
    const avail = maxBytes - usedBytes - 1;
    if (avail <= 8) break;
    let line = `${trackId}:`;
    if (clips.length === 0) {
      line = `${trackId}:(empty)`;
    } else {
      let shown = 0;
      for (const clip of clips) {
        const cid = sanitizeLiveGroundingLabel(String(clip['id'] ?? 'clip'), 32) || 'clip';
        const s = typeof clip['startUs'] === 'number' ? Math.max(0, clip['startUs']) : 0;
        const d = typeof clip['durationUs'] === 'number' ? Math.max(0, clip['durationUs']) : 0;
        const rawLabel =
          typeof clip['text'] === 'string'
            ? clip['text']
            : typeof clip['displayName'] === 'string'
              ? clip['displayName']
              : '';
        const cleanLabel = rawLabel
          ? sanitizeLiveGroundingLabel(rawLabel, 36).replace(/"/g, "'")
          : '';
        const token = cleanLabel
          ? `${cid}@${(s / 1_000_000).toFixed(2)}..${((s + d) / 1_000_000).toFixed(2)}s "${cleanLabel}"`
          : `${cid}@${(s / 1_000_000).toFixed(2)}..${((s + d) / 1_000_000).toFixed(2)}s`;
        const sepStr = shown > 0 ? '; ' : '';
        const rem = clips.length - (shown + 1);
        const tail = rem > 0 ? ` (+${rem})` : '';
        if (Buffer.byteLength(`${line}${sepStr}${token}${tail}`, 'utf8') > avail) break;
        line = `${line}${sepStr}${token}`;
        shown += 1;
      }
      if (shown === 0) {
        line = `${trackId}:(+${clips.length})`;
      } else if (clips.length > shown) {
        line = `${line} (+${clips.length - shown})`;
      }
    }
    if (pushLine(line)) tracksShown += 1;
    else break;
  }
  if (rawTracks.length > tracksShown) {
    pushLine(`TRACKS: +${rawTracks.length - tracksShown} more`);
  }

  const rawMarkers = Array.isArray(inspection['markers'])
    ? (inspection['markers'] as Array<Record<string, unknown>>)
    : [];
  if (rawMarkers.length > 0 && usedBytes + 16 < maxBytes) {
    const avail = maxBytes - usedBytes - 1;
    let mLine = 'MARKERS: ';
    let shown = 0;
    for (const marker of rawMarkers) {
      const t = typeof marker['timeUs'] === 'number' ? Math.max(0, marker['timeUs']) : 0;
      const lbl =
        typeof marker['label'] === 'string'
          ? sanitizeLiveGroundingLabel(marker['label'], 28).replace(/"/g, "'")
          : '';
      const token = lbl
        ? `${(t / 1_000_000).toFixed(2)}s "${lbl}"`
        : `${(t / 1_000_000).toFixed(2)}s`;
      const sepStr = shown > 0 ? ', ' : '';
      const rem = rawMarkers.length - (shown + 1);
      const tail = rem > 0 ? `, +${rem}` : '';
      if (Buffer.byteLength(`${mLine}${sepStr}${token}${tail}`, 'utf8') > avail) break;
      mLine = `${mLine}${sepStr}${token}`;
      shown += 1;
    }
    if (shown > 0) {
      if (rawMarkers.length > shown) mLine = `${mLine}, +${rawMarkers.length - shown}`;
      pushLine(mLine);
    }
  }
  return truncateLiveUtf8CodePoints(lines.join('\n'), maxBytes);
}

function formatBridgeError(error: unknown, activeProjectId?: string): Record<string, unknown> {
  if (error instanceof DesktopSkillSessionError) {
    const activeHint =
      error.code === 'PROJECT_MISMATCH' && activeProjectId
        ? ` Active bound projectId is "${activeProjectId}" (or omit projectId).`
        : '';
    return toolResultPayload(
      {
        code: error.code,
        message: `${error.message}${activeHint}`,
        ...(error.code === 'PROJECT_MISMATCH' && activeProjectId ? { activeProjectId } : {}),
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
  for (const key of [
    'joy.clipObjects',
    'joy-media.clip-objects.v1',
    'joy.timeline.clipObjects.v1',
  ]) {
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

  const rawPropertyAnimations = visualDoc?.['propertyAnimations'];
  const normalizedPropertyAnimationEntries: Array<{
    readonly key?: string | undefined;
    readonly anim: Record<string, unknown>;
  }> = [];
  if (Array.isArray(rawPropertyAnimations)) {
    for (const entry of rawPropertyAnimations) {
      if (isPlainRecord(entry)) {
        normalizedPropertyAnimationEntries.push({ anim: entry });
      }
    }
  } else if (isPlainRecord(rawPropertyAnimations)) {
    for (const [key, entry] of Object.entries(rawPropertyAnimations)) {
      if (isPlainRecord(entry)) {
        normalizedPropertyAnimationEntries.push({ key, anim: entry });
      }
    }
  }
  const extractAnimationsForOwner = (ownerIds: readonly string[]) => {
    const matches: Array<Record<string, unknown>> = [];
    for (const { key, anim } of normalizedPropertyAnimationEntries) {
      const binding = isPlainRecord(anim['binding']) ? anim['binding'] : undefined;
      const ownerId = typeof binding?.['ownerId'] === 'string' ? binding['ownerId'] : '';
      if (!ownerId || !ownerIds.includes(ownerId)) continue;
      const propertyId =
        typeof binding?.['propertyId'] === 'string' && binding['propertyId'].length > 0
          ? binding['propertyId']
          : typeof binding?.['property'] === 'string'
            ? binding['property']
            : undefined;
      const animValue = isPlainRecord(anim['value']) ? anim['value'] : undefined;
      const animCurve = isPlainRecord(animValue?.['curve']) ? animValue['curve'] : undefined;
      const keyframes = Array.isArray(animCurve?.['keyframes'])
        ? animCurve['keyframes']
        : Array.isArray(anim['keyframes'])
          ? anim['keyframes']
          : [];
      matches.push({
        id: anim['id'] ?? key,
        ...(key !== undefined ? { bindingKey: key } : {}),
        ownerKind: binding?.['ownerKind'],
        ownerId,
        ...(propertyId !== undefined ? { propertyId, property: propertyId } : {}),
        ...(typeof binding?.['timeDomain'] === 'string'
          ? { timeDomain: binding['timeDomain'] }
          : {}),
        keyframes,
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
  const objectToClipBinding = new Map<
    string,
    {
      readonly clipId: string;
      readonly trackId: string;
      readonly startUs: number;
      readonly durationUs: number;
    }
  >();
  const tracks = rawTracks.map((track) => {
    const trackId = String(track['id'] ?? '');
    const trackFamily =
      track['family'] === 'audio' || track['kind'] === 'audio'
        ? 'audio'
        : (track['family'] ?? track['kind'] ?? 'visual');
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
      const mediaControllerObjId = `media-controller-${clipId}`;
      const boundObjId =
        clipObjectMap[clipId] ??
        (Object.hasOwn(visualObjects, mediaControllerObjId) ? mediaControllerObjId : undefined);
      const boundObj = boundObjId ? visualObjects[boundObjId] : undefined;
      if (boundObjId && !objectToClipBinding.has(boundObjId)) {
        objectToClipBinding.set(boundObjId, { clipId, trackId, startUs, durationUs });
      }
      const resolvedText = extractBoundText(boundObj);
      const textDoc = boundObj?.['textDocument'] as Record<string, unknown> | undefined;
      const anims = extractAnimationsForOwner(boundObjId ? [clipId, boundObjId] : [clipId]);
      const clipKind =
        boundObj?.['kind'] ??
        assetRecord?.['kind'] ??
        (trackFamily === 'audio' ? 'audio' : (clip['kind'] ?? 'video'));
      return {
        id: clipId,
        kind: clipKind,
        startUs,
        durationUs,
        ...(typeof clip['sourceInUs'] === 'number' ? { sourceInUs: clip['sourceInUs'] } : {}),
        ...(assetId ? { assetId } : {}),
        ...(boundObjId ? { objectId: boundObjId, visualObjectId: boundObjId } : {}),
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
      family: trackFamily,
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
    const clipBinding = objectToClipBinding.get(id);
    return {
      id,
      kind: obj['kind'],
      ...(clipBinding
        ? {
            clipId: clipBinding.clipId,
            trackId: clipBinding.trackId,
            startUs: clipBinding.startUs,
            durationUs: clipBinding.durationUs,
          }
        : {}),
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
  'text.setStyle',
  'motion.setKeyframe',
  'motion.removeKeyframe',
  'marker.add',
  'timeline.addMarker',
  'marker.remove',
  'timeline.removeMarker',
  'scene.importAndPlace',
  'scene.placeScene',
  'scene.placePreset',
  'visualObject.remove',
]);

export interface LiveImportedAssetMetadata {
  readonly assetId: string;
  readonly kind: 'video' | 'audio' | 'image';
  readonly displayName: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mimeType: string;
  readonly stagedPath?: string | undefined;
  readonly durationUs?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

const MAX_LIVE_TEXT_COORD_PX = 100_000;

function clampLiveTextCoord(value: number): number {
  return Math.max(-MAX_LIVE_TEXT_COORD_PX, Math.min(MAX_LIVE_TEXT_COORD_PX, Math.round(value)));
}

function resolveLiveTextFontFamily(
  rawFont: unknown,
  visual: Readonly<Record<string, unknown>>,
): string {
  const projectFonts = visual['projectFonts'];
  const declaredProjectFonts = new Set<string>();
  const projectFontAliases = new Map<string, string>();
  const registerProjectFont = (entry: unknown, key?: string): void => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    const rec = entry as Record<string, unknown>;
    const sha256 =
      typeof rec['sha256'] === 'string' && /^[a-f0-9]{64}$/iu.test(rec['sha256'])
        ? rec['sha256'].toLowerCase()
        : undefined;
    if (sha256 !== undefined) {
      const canonical = `joy-project-${sha256}`;
      declaredProjectFonts.add(canonical);
      if (key) projectFontAliases.set(key.toLowerCase(), canonical);
      if (typeof rec['family'] === 'string' && rec['family'].trim().length > 0) {
        projectFontAliases.set(rec['family'].trim().toLowerCase(), canonical);
      }
      if (typeof rec['displayName'] === 'string' && rec['displayName'].trim().length > 0) {
        projectFontAliases.set(rec['displayName'].trim().toLowerCase(), canonical);
      }
    }
  };
  if (Array.isArray(projectFonts)) {
    for (const entry of projectFonts) {
      registerProjectFont(entry);
    }
  } else if (projectFonts && typeof projectFonts === 'object') {
    for (const [key, entry] of Object.entries(projectFonts as Record<string, unknown>)) {
      registerProjectFont(entry, key);
    }
  }
  if (typeof rawFont !== 'string' || rawFont.trim().length === 0) {
    return 'Inter Variable';
  }
  const trimmed = rawFont.trim();
  if (declaredProjectFonts.has(trimmed)) return trimmed;
  const aliasedProjectFont = projectFontAliases.get(trimmed.toLowerCase());
  if (aliasedProjectFont !== undefined) return aliasedProjectFont;
  if (/^inter$/i.test(trimmed)) return 'Inter Variable';
  if (/^vazirmatn$/i.test(trimmed)) return 'Vazirmatn Variable';
  if (/^(?:system|system-ui|sans-serif)$/i.test(trimmed)) return 'system-ui';
  if (isContentFontFamily(trimmed)) return trimmed;
  return resolveContentFontFamily(trimmed);
}

const HEX_HIGHLIGHT_COLOR_RE = /^#(?:[\da-f]{3}|[\da-f]{6})$/iu;

function parseLiveTextGradientFill(raw: unknown): TextFillV1 | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const rawStops = Array.isArray(raw['stops']) ? raw['stops'] : undefined;
  if (!rawStops || rawStops.length < 2) return undefined;
  const stops: { readonly offset: number; readonly color: string }[] = [];
  for (let i = 0; i < rawStops.length; i += 1) {
    const item = rawStops[i];
    if (!isPlainRecord(item)) continue;
    const color = typeof item['color'] === 'string' ? item['color'].trim() : '';
    if (!HEX_HIGHLIGHT_COLOR_RE.test(color)) continue;
    const offset =
      typeof item['offset'] === 'number' && Number.isFinite(item['offset'])
        ? Math.max(0, Math.min(1, item['offset']))
        : rawStops.length > 1
          ? i / (rawStops.length - 1)
          : 0;
    stops.push({ offset, color });
  }
  if (stops.length < 2) return undefined;
  const angleDeg =
    typeof raw['angleDeg'] === 'number' && Number.isFinite(raw['angleDeg']) ? raw['angleDeg'] : 90;
  return { kind: 'linear-gradient', angleDeg, stops };
}

function parseLiveHighlightSpans(
  rawSpans: unknown,
  visual: Readonly<Record<string, unknown>>,
): TextHighlightSpanV1[] {
  if (!Array.isArray(rawSpans)) return [];
  const valid: TextHighlightSpanV1[] = [];
  for (const entry of rawSpans) {
    if (!isPlainRecord(entry)) continue;
    const fill = parseLiveTextGradientFill(entry['gradient'] ?? entry['fill']);
    const rawColor =
      typeof entry['color'] === 'string' && HEX_HIGHLIGHT_COLOR_RE.test(entry['color'].trim())
        ? entry['color'].trim()
        : fill?.kind === 'linear-gradient'
          ? (fill.stops[0]?.color ?? '')
          : '';
    if (!HEX_HIGHLIGHT_COLOR_RE.test(rawColor)) continue;
    const extras = {
      ...(typeof entry['fontFamily'] === 'string' && entry['fontFamily'].trim().length > 0
        ? { fontFamily: resolveLiveTextFontFamily(entry['fontFamily'], visual) }
        : {}),
      ...(typeof entry['italic'] === 'boolean' ? { italic: entry['italic'] } : {}),
      ...(typeof entry['fontWeight'] === 'number' && Number.isFinite(entry['fontWeight'])
        ? { fontWeight: Math.min(1000, Math.max(100, Math.round(entry['fontWeight']))) }
        : {}),
      ...(typeof entry['fontSizePx'] === 'number' &&
      Number.isFinite(entry['fontSizePx']) &&
      entry['fontSizePx'] > 0
        ? { fontSizePx: entry['fontSizePx'] }
        : {}),
      ...(fill !== undefined ? { fill } : {}),
    };
    if (typeof entry['word'] === 'string' && entry['word'].trim().length > 0) {
      valid.push({ word: entry['word'].trim(), color: rawColor, ...extras });
    } else if (
      typeof entry['start'] === 'number' &&
      typeof entry['end'] === 'number' &&
      Number.isInteger(entry['start']) &&
      Number.isInteger(entry['end']) &&
      entry['start'] >= 0 &&
      entry['end'] > entry['start']
    ) {
      valid.push({ start: entry['start'], end: entry['end'], color: rawColor, ...extras });
    }
  }
  return valid;
}

function buildLiveTextDocument(
  content: string,
  accentWord?: string,
  accentColor?: string,
  rawHighlightSpans?: unknown,
  rawOp?: Readonly<Record<string, unknown>>,
  visual: Readonly<Record<string, unknown>> = {},
): TextDocumentV1 {
  const safeAccentWord =
    typeof accentWord === 'string' && accentWord.trim().length > 0 ? accentWord.trim() : undefined;
  const safeAccentColor =
    typeof accentColor === 'string' && HEX_HIGHLIGHT_COLOR_RE.test(accentColor.trim())
      ? accentColor.trim()
      : undefined;
  const accentFill = parseLiveTextGradientFill(rawOp?.['accentGradient'] ?? rawOp?.['accentFill']);
  const accentFontFamily =
    typeof rawOp?.['accentFontFamily'] === 'string' && rawOp['accentFontFamily'].trim().length > 0
      ? resolveLiveTextFontFamily(rawOp['accentFontFamily'], visual)
      : undefined;
  const accentItalic =
    typeof rawOp?.['accentItalic'] === 'boolean' ? rawOp['accentItalic'] : undefined;
  const accentFontWeight =
    typeof rawOp?.['accentFontWeight'] === 'number' && Number.isFinite(rawOp['accentFontWeight'])
      ? Math.min(1000, Math.max(100, Math.round(rawOp['accentFontWeight'])))
      : undefined;
  const accentFontSizePx =
    typeof rawOp?.['accentFontSizePx'] === 'number' &&
    Number.isFinite(rawOp['accentFontSizePx']) &&
    rawOp['accentFontSizePx'] > 0
      ? rawOp['accentFontSizePx']
      : undefined;
  const highlightSpans = parseLiveHighlightSpans(rawHighlightSpans, visual);
  if (safeAccentWord !== undefined || highlightSpans.length > 0) {
    return buildTextDocumentWithHighlights(content, 'block-1', {
      ...(safeAccentWord !== undefined ? { accentWord: safeAccentWord } : {}),
      ...(safeAccentColor !== undefined ? { accentColor: safeAccentColor } : {}),
      ...(accentFontFamily !== undefined ? { accentFontFamily } : {}),
      ...(accentItalic !== undefined ? { accentItalic } : {}),
      ...(accentFontWeight !== undefined ? { accentFontWeight } : {}),
      ...(accentFontSizePx !== undefined ? { accentFontSizePx } : {}),
      ...(accentFill !== undefined ? { accentFill } : {}),
      ...(highlightSpans.length > 0 ? { highlightSpans } : {}),
    });
  }
  const lines = content.split(/\r?\n/u);
  return {
    version: 1,
    blocks: lines.map((line, i) => ({
      id: `block-${i + 1}`,
      runs: [{ text: line }],
    })),
  };
}

function resolveLiveTextAlign(rawAlign: unknown): 'start' | 'center' | 'end' {
  if (rawAlign === 'start' || rawAlign === 'left') return 'start';
  if (rawAlign === 'end' || rawAlign === 'right') return 'end';
  return 'center';
}

function resolveLiveTextDirection(rawDir: unknown): 'ltr' | 'rtl' | 'auto' {
  if (rawDir === 'ltr' || rawDir === 'rtl' || rawDir === 'auto') return rawDir;
  return 'auto';
}

function resolveLiveTextPlacementY(
  rawOp: Readonly<Record<string, unknown>>,
  compWidth: number,
  compHeight: number,
  metrics?: {
    readonly content: string;
    readonly fontSizePx: number;
    readonly lineHeight: number;
    readonly maxWidthPx?: number;
  },
): number {
  const anchorY = rawOp['anchorY'] === 'top' ? 'top' : 'center';
  if (typeof rawOp['yPx'] === 'number' && Number.isFinite(rawOp['yPx'])) {
    const targetY =
      anchorY === 'center' && metrics !== undefined
        ? estimateCenteredTextTopY(
            rawOp['yPx'],
            metrics.content,
            metrics.fontSizePx,
            metrics.lineHeight,
            metrics.maxWidthPx,
          )
        : rawOp['yPx'];
    return clampLiveTextCoord(targetY);
  }
  const pos = rawOp['position'] as { x?: unknown; y?: unknown } | undefined;
  if (typeof pos?.y === 'number' && Number.isFinite(pos.y)) {
    return clampLiveTextCoord(pos.y);
  }
  const isVerticalCanvas = compHeight > compWidth;
  switch (rawOp['placementPreset']) {
    case 'top':
      return Math.round(compHeight * (isVerticalCanvas ? 240 / 1920 : 0.12));
    case 'upper':
      return Math.round(compHeight * (isVerticalCanvas ? 320 / 1920 : 0.2));
    case 'center':
      return Math.round(compHeight / 2);
    case 'lower-third':
      return Math.round(compHeight * (isVerticalCanvas ? 1320 / 1920 : 0.72));
    case 'bottom':
      return Math.round(compHeight * (isVerticalCanvas ? 1360 / 1920 : 0.8));
    default:
      return Math.round(compHeight / 2);
  }
}

function resolveLiveTextPlacementX(
  rawOp: Readonly<Record<string, unknown>>,
  compWidth: number,
): number {
  if (typeof rawOp['xPx'] === 'number' && Number.isFinite(rawOp['xPx'])) {
    return clampLiveTextCoord(rawOp['xPx']);
  }
  const pos = rawOp['position'] as { x?: unknown; y?: unknown } | undefined;
  if (typeof pos?.x === 'number' && Number.isFinite(pos.x)) {
    return clampLiveTextCoord(pos.x);
  }
  return Math.round(compWidth / 2);
}

function isAudioTrackRecord(track: Readonly<Record<string, unknown>>): boolean {
  return track['family'] === 'audio' || track['kind'] === 'audio';
}

/** v0 `SpikeProject` (`bundle.timeline`) requires `track.kind === 'video'` even for `family: 'audio'` (`@joy-media/commands` `isTrackPayload`). */
function normalizeV0AudioTrack(track: Record<string, unknown>): void {
  if (isAudioTrackRecord(track)) {
    track['kind'] = 'video';
    track['family'] = 'audio';
  }
}

/** v1 `JoyProjectV1` (`bundle.visual`) carries `track.kind === 'audio'` alongside `family: 'audio'`. */
function normalizeV1AudioTrack(track: Record<string, unknown>): void {
  if (isAudioTrackRecord(track)) {
    track['kind'] = 'audio';
    track['family'] = 'audio';
  }
}

function normalizeLiveKeyframeInterpolation(
  rawInterp: unknown,
  rawBezier: unknown,
): {
  readonly interpolation: KeyframeV1['interpolation'];
  readonly bezier?: BezierHandlesV1 | undefined;
} {
  let bezier: BezierHandlesV1 | undefined;
  if (isPlainRecord(rawBezier)) {
    const x1 = rawBezier['x1'];
    const y1 = rawBezier['y1'];
    const x2 = rawBezier['x2'];
    const y2 = rawBezier['y2'];
    if (
      typeof x1 === 'number' &&
      typeof y1 === 'number' &&
      typeof x2 === 'number' &&
      typeof y2 === 'number' &&
      Number.isFinite(x1) &&
      Number.isFinite(y1) &&
      Number.isFinite(x2) &&
      Number.isFinite(y2) &&
      x1 >= 0 &&
      x1 <= 1 &&
      x2 >= 0 &&
      x2 <= 1
    ) {
      bezier = { x1, y1, x2, y2 };
    }
  }
  const interpStr = typeof rawInterp === 'string' ? rawInterp.trim().toLowerCase() : '';
  if (interpStr === 'hold') {
    return { interpolation: 'hold' };
  }
  if (interpStr === 'bezier' && bezier !== undefined) {
    return { interpolation: 'bezier', bezier };
  }
  if (
    interpStr === 'ease' ||
    interpStr === 'ease-in' ||
    interpStr === 'ease-out' ||
    interpStr === 'ease-in-out' ||
    interpStr === 'eased'
  ) {
    return { interpolation: 'eased' };
  }
  return { interpolation: 'linear' };
}

function sanitizeLiveCurveKeyframes(rawKeyframes: unknown): KeyframeV1[] {
  if (!Array.isArray(rawKeyframes)) return [];
  const byTime = new Map<number, KeyframeV1>();
  for (const raw of rawKeyframes) {
    if (!isPlainRecord(raw)) continue;
    const rawTime = raw['timeUs'];
    const rawVal = raw['value'];
    if (
      typeof rawTime !== 'number' ||
      !Number.isFinite(rawTime) ||
      typeof rawVal !== 'number' ||
      !Number.isFinite(rawVal)
    ) {
      continue;
    }
    const timeUs = Math.max(0, Math.trunc(rawTime));
    const { interpolation, bezier } = normalizeLiveKeyframeInterpolation(
      raw['interpolation'],
      raw['bezier'],
    );
    byTime.set(
      timeUs,
      bezier !== undefined
        ? { timeUs, value: rawVal, interpolation, bezier }
        : { timeUs, value: rawVal, interpolation },
    );
  }
  return [...byTime.values()].sort((a, b) => a.timeUs - b.timeUs);
}

function normalizePropertyAnimationsMap(
  rawAnims: unknown,
): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  if (isPlainRecord(rawAnims)) {
    for (const [key, entry] of Object.entries(rawAnims)) {
      if (isPlainRecord(entry)) {
        result[key] = entry;
      }
    }
    return result;
  }
  if (Array.isArray(rawAnims)) {
    for (const entry of rawAnims) {
      if (!isPlainRecord(entry) || !isPlainRecord(entry['binding'])) continue;
      const rawBinding = entry['binding'];
      const ownerId = typeof rawBinding['ownerId'] === 'string' ? rawBinding['ownerId'].trim() : '';
      const propertyId =
        typeof rawBinding['propertyId'] === 'string' && rawBinding['propertyId'].trim().length > 0
          ? rawBinding['propertyId'].trim()
          : typeof rawBinding['property'] === 'string'
            ? rawBinding['property'].trim()
            : '';
      if (!ownerId || !propertyId) continue;
      const ownerKind = (PROPERTY_OWNER_KINDS as readonly string[]).includes(
        String(rawBinding['ownerKind']),
      )
        ? (rawBinding['ownerKind'] as PropertyBindingV2['ownerKind'])
        : 'visual-object';
      const timeDomain = (PROPERTY_TIME_DOMAINS as readonly string[]).includes(
        String(rawBinding['timeDomain']),
      )
        ? (rawBinding['timeDomain'] as PropertyBindingV2['timeDomain'])
        : 'composition';
      const keyframes = sanitizeLiveCurveKeyframes(entry['keyframes']);
      if (keyframes.length === 0) continue;
      const binding: PropertyBindingV2 = { ownerKind, ownerId, propertyId, timeDomain };
      const key = canonicalBindingKey(binding);
      result[key] = {
        binding,
        value: {
          kind: propertyId === 'rotationDeg' ? 'angle' : 'scalar',
          curve: { keyframes },
        },
      };
    }
  }
  return result;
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
    /** When true, mutates `rawBundle` directly (caller already performed the single clone). */
    readonly inPlace?: boolean | undefined;
  } = {},
): LiveBundleEditOutcome {
  const bundle = options.inPlace
    ? (rawBundle as Record<string, unknown>)
    : (structuredClone(rawBundle) as Record<string, unknown>);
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

  const ensureTimelineElementKinds = (): Record<string, string> => {
    const pd = ((visual['pluginData'] as Record<string, unknown> | undefined) ?? {}) as Record<
      string,
      unknown
    >;
    const map = ((pd['joy.timelineElementKinds'] as Record<string, string> | undefined) ??
      {}) as Record<string, string>;
    pd['joy.timelineElementKinds'] = map;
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

  if (rawKind === 'timeline.addTrack' || rawKind === 'addTrack' || rawKind === 'track.create') {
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
    const deck = (visual['timelineTrackDeck'] as { schemaVersion?: number; rows?: unknown[] }) ?? {
      schemaVersion: 1,
      rows: [],
    };
    const rows = Array.isArray(deck.rows) ? (deck.rows as Array<Record<string, unknown>>) : [];
    const explicitOrder =
      typeof rawOp['order'] === 'number' &&
      Number.isSafeInteger(rawOp['order']) &&
      rawOp['order'] >= 0
        ? rawOp['order']
        : undefined;
    let order: number;
    if (explicitOrder !== undefined) {
      order = explicitOrder;
    } else if (family === 'audio') {
      // BUG-P14-JC-08: Audio tracks use ascending NLE order (A1 = 0, A2 = 1, A3 = 2, ...).
      // Detect existing audio tracks across all projections (tlTracks, visTracks, and
      // timelineTrackDeck rows), normalize family/kind metadata, and append at
      // maxAudioOrder + 1 without ever mutating or bumping Audio 1's order.
      const knownAudioIds = new Set<string>();
      for (const t of tlTracks) {
        if (isAudioTrackRecord(t) && typeof t['id'] === 'string') knownAudioIds.add(t['id']);
      }
      for (const t of visTracks) {
        if (isAudioTrackRecord(t) && typeof t['id'] === 'string') knownAudioIds.add(t['id']);
      }
      for (const row of rows) {
        if (
          row['compositionId'] === compId &&
          row['family'] === 'audio' &&
          typeof row['trackId'] === 'string'
        ) {
          knownAudioIds.add(row['trackId']);
        }
      }
      const isKnownAudio = (t: Record<string, unknown>): boolean =>
        isAudioTrackRecord(t) || (typeof t['id'] === 'string' && knownAudioIds.has(t['id']));
      let maxAudioOrder = -1;
      for (const t of tlTracks) {
        if (isKnownAudio(t)) {
          t['family'] = 'audio';
          normalizeV0AudioTrack(t);
          const ord =
            typeof t['order'] === 'number' && Number.isSafeInteger(t['order']) ? t['order'] : 0;
          maxAudioOrder = Math.max(maxAudioOrder, ord);
        }
      }
      for (const t of visTracks) {
        if (isKnownAudio(t)) {
          t['family'] = 'audio';
          normalizeV1AudioTrack(t);
          const ord =
            typeof t['order'] === 'number' && Number.isSafeInteger(t['order']) ? t['order'] : 0;
          maxAudioOrder = Math.max(maxAudioOrder, ord);
        }
      }
      for (const row of rows) {
        if (
          row['compositionId'] === compId &&
          (row['family'] === 'audio' ||
            (typeof row['trackId'] === 'string' && knownAudioIds.has(row['trackId'])))
        ) {
          const ord =
            typeof row['order'] === 'number' && Number.isSafeInteger(row['order'])
              ? row['order']
              : 0;
          maxAudioOrder = Math.max(maxAudioOrder, ord);
        }
      }
      order = maxAudioOrder + 1;
    } else {
      const maxVisualOrder = tlTracks.reduce((max, t) => {
        if (isAudioTrackRecord(t)) return max;
        const ord =
          typeof t['order'] === 'number' && Number.isSafeInteger(t['order']) ? t['order'] : -1;
        return Math.max(max, ord);
      }, -1);
      order = maxVisualOrder + 1;
    }
    const name =
      typeof rawOp['name'] === 'string' && rawOp['name'].trim().length > 0
        ? rawOp['name'].trim()
        : family === 'audio'
          ? `A${tlTracks.filter((t) => isAudioTrackRecord(t)).length + 1}`
          : `V${tlTracks.filter((t) => !isAudioTrackRecord(t)).length + 1}`;
    if (tlComp) {
      tlTracks.push({
        id: trackId,
        kind: 'video',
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
      receiptExtras: { compositionId: compId, trackId, name, family, order },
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
    const existingAsset = Object.hasOwn(assets, imported.assetId)
      ? (assets[imported.assetId] as Record<string, unknown> | undefined)
      : undefined;
    if (existingAsset && typeof existingAsset === 'object' && !Array.isArray(existingAsset)) {
      const existingDesc =
        existingAsset['descriptor'] &&
        typeof existingAsset['descriptor'] === 'object' &&
        !Array.isArray(existingAsset['descriptor'])
          ? (existingAsset['descriptor'] as Record<string, unknown>)
          : {};
      existingAsset['descriptor'] = {
        ...existingDesc,
        ...(existingDesc['mimeType'] === undefined ? { mimeType: imported.mimeType } : {}),
        ...(existingDesc['durationUs'] === undefined && imported.durationUs !== undefined
          ? { durationUs: imported.durationUs }
          : {}),
        ...(existingDesc['width'] === undefined && imported.width !== undefined
          ? { width: imported.width }
          : {}),
        ...(existingDesc['height'] === undefined && imported.height !== undefined
          ? { height: imported.height }
          : {}),
      };
    } else {
      assets[imported.assetId] = {
        id: imported.assetId,
        kind: imported.kind,
        displayName: imported.displayName,
        sha256: imported.sha256,
        bytes: imported.bytes,
        descriptor: {
          mimeType: imported.mimeType,
          ...(imported.durationUs !== undefined ? { durationUs: imported.durationUs } : {}),
          ...(imported.width !== undefined ? { width: imported.width } : {}),
          ...(imported.height !== undefined ? { height: imported.height } : {}),
        },
      };
    }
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
      normalizeV0AudioTrack(tlTrack);
      // Persisted v0/v1 asset-backed clips keep `kind: 'video'` as the media-clip discriminant
      // (audio vs image vs video is carried on `assets[assetId].kind`, `track.family`, and
      // `universalTimeline.items[].elementKind`) so audio playback, relink, and export never skip them.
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
        normalizeV1AudioTrack(visTrack);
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
        bytes: imported.bytes,
        kind: imported.kind,
        displayName: imported.displayName,
        stagedPath: imported.stagedPath ?? null,
        clipId: placedClipId ?? null,
        trackId: requestedTrackId ?? null,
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
    normalizeV0AudioTrack(targetTrack);
    const clipObj = { id: clipId, kind: 'video', assetId, startUs, durationUs, sourceInUs };
    ((targetTrack['clips'] as unknown[]) ?? (targetTrack['clips'] = [])).push(clipObj);
    const visTrack = (
      (visComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? []
    ).find((t) => t['id'] === trackId);
    if (visTrack) {
      normalizeV1AudioTrack(visTrack);
      ((visTrack['clips'] as unknown[]) ?? (visTrack['clips'] = [])).push({ ...clipObj });
    }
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
    const candidateObjectIds = new Set<string>();
    const filtered: Array<Record<string, unknown>> = [];
    for (const item of items) {
      const isTarget =
        item['id'] === clipId || String(item['id'] ?? '').startsWith(`${clipId}:object:`);
      if (isTarget) {
        const src = isPlainRecord(item['source']) ? item['source'] : undefined;
        if (
          (src?.['kind'] === 'object' || src?.['kind'] === 'controller') &&
          typeof src['id'] === 'string' &&
          src['id'].length > 0
        ) {
          candidateObjectIds.add(src['id']);
        }
        removed = true;
      } else {
        filtered.push(item);
      }
    }
    if (filtered.length !== items.length) {
      (visual['universalTimeline'] as Record<string, unknown>)['items'] = filtered;
    }
    const clipObjects = ensureClipObjects();
    if (typeof clipObjects[clipId] === 'string' && clipObjects[clipId].length > 0) {
      candidateObjectIds.add(clipObjects[clipId]);
    }
    delete clipObjects[clipId];
    const elementKinds = ensureTimelineElementKinds();
    delete elementKinds[clipId];
    if (!removed) throw new Error(`Clip "${clipId}" was not found.`);

    // BUG-P14-JC-05: Clean up clip-owned visualObjects (e.g. html-scene, text, media-controller)
    // whenever the last clip referencing that visual object is removed, preventing orphaned
    // visualObjects from poisoning joy_render.
    const visualObjects = isPlainRecord(visual['visualObjects'])
      ? (visual['visualObjects'] as Record<string, unknown>)
      : undefined;
    const mediaControllerId = `media-controller-${clipId}`;
    if (visualObjects && Object.hasOwn(visualObjects, mediaControllerId)) {
      candidateObjectIds.add(mediaControllerId);
    }
    const removedObjectIds: string[] = [];
    if (visualObjects && candidateObjectIds.size > 0) {
      const stillReferenced = new Set<string>();
      for (const oid of Object.values(clipObjects)) {
        if (typeof oid === 'string' && oid.length > 0) stillReferenced.add(oid);
      }
      for (const item of filtered) {
        const src = isPlainRecord(item['source']) ? item['source'] : undefined;
        if (
          (src?.['kind'] === 'object' || src?.['kind'] === 'controller') &&
          typeof src['id'] === 'string' &&
          src['id'].length > 0
        ) {
          stillReferenced.add(src['id']);
        }
      }
      for (const objectId of candidateObjectIds) {
        if (!stillReferenced.has(objectId) && Object.hasOwn(visualObjects, objectId)) {
          delete visualObjects[objectId];
          removedObjectIds.push(objectId);
        }
      }
      if (removedObjectIds.length > 0 && visual['propertyAnimations'] !== undefined) {
        const removedSet = new Set(removedObjectIds);
        const animMap = normalizePropertyAnimationsMap(visual['propertyAnimations']);
        let animChanged = false;
        for (const [key, entry] of Object.entries(animMap)) {
          const binding = isPlainRecord(entry['binding']) ? entry['binding'] : undefined;
          const ownerId = typeof binding?.['ownerId'] === 'string' ? binding['ownerId'] : '';
          if (ownerId && removedSet.has(ownerId)) {
            delete animMap[key];
            animChanged = true;
          }
        }
        if (animChanged) {
          visual['propertyAnimations'] = animMap;
        }
      }
    }

    visual['updatedAt'] = new Date().toISOString();
    return {
      bundle,
      operationKind: 'timeline.removeClip',
      receiptExtras: {
        clipId,
        ...(removedObjectIds.length > 0 ? { removedObjectIds } : {}),
      },
    };
  }

  if (rawKind === 'visualObject.remove') {
    const objectId =
      typeof rawOp['objectId'] === 'string' && rawOp['objectId'].trim().length > 0
        ? rawOp['objectId'].trim()
        : typeof rawOp['id'] === 'string' && rawOp['id'].trim().length > 0
          ? rawOp['id'].trim()
          : '';
    if (!objectId) {
      throw new Error('visualObject.remove requires a non-empty objectId.');
    }
    const visualObjects = isPlainRecord(visual['visualObjects'])
      ? (visual['visualObjects'] as Record<string, unknown>)
      : undefined;
    if (!visualObjects || !Object.hasOwn(visualObjects, objectId)) {
      throw new Error(`Visual object "${objectId}" was not found.`);
    }
    delete visualObjects[objectId];
    const clipObjects = ensureClipObjects();
    const elementKinds = ensureTimelineElementKinds();
    const detachedClipIds: string[] = [];
    const objectBackedClipIdsToRemove = new Set<string>();
    for (const [cid, oid] of Object.entries(clipObjects)) {
      if (oid === objectId) {
        delete clipObjects[cid];
        detachedClipIds.push(cid);
        const kind = elementKinds[cid];
        if (kind === 'html-scene' || kind === 'text') {
          objectBackedClipIdsToRemove.add(cid);
          delete elementKinds[cid];
        }
      }
    }
    const items = ensureUniversalItems();
    const keptItems = items.filter((item) => {
      const src = isPlainRecord(item['source']) ? item['source'] : undefined;
      const matchesObject =
        (src?.['kind'] === 'object' || src?.['kind'] === 'controller') && src['id'] === objectId;
      const baseClipId = String(item['id'] ?? '').split(':object:')[0] ?? '';
      return !matchesObject && !objectBackedClipIdsToRemove.has(baseClipId);
    });
    if (keptItems.length !== items.length) {
      (visual['universalTimeline'] as Record<string, unknown>)['items'] = keptItems;
    }
    if (objectBackedClipIdsToRemove.size > 0) {
      for (const comp of [tlComp, visComp]) {
        const tracks = Array.isArray(comp?.['tracks'])
          ? (comp['tracks'] as Array<Record<string, unknown>>)
          : [];
        for (const tr of tracks) {
          const clips = Array.isArray(tr['clips'])
            ? (tr['clips'] as Array<Record<string, unknown>>)
            : [];
          const next = clips.filter((c) => !objectBackedClipIdsToRemove.has(String(c['id'] ?? '')));
          if (next.length !== clips.length) tr['clips'] = next;
        }
      }
    }
    if (visual['propertyAnimations'] !== undefined) {
      const animMap = normalizePropertyAnimationsMap(visual['propertyAnimations']);
      let animChanged = false;
      for (const [key, entry] of Object.entries(animMap)) {
        const binding = isPlainRecord(entry['binding']) ? entry['binding'] : undefined;
        if (binding?.['ownerId'] === objectId) {
          delete animMap[key];
          animChanged = true;
        }
      }
      if (animChanged) visual['propertyAnimations'] = animMap;
    }
    visual['updatedAt'] = new Date().toISOString();
    return {
      bundle,
      operationKind: 'visualObject.remove',
      receiptExtras: {
        objectId,
        ...(detachedClipIds.length > 0 ? { detachedClipIds } : {}),
      },
    };
  }

  if (rawKind === 'timeline.splitClip') {
    const clipId = typeof rawOp['clipId'] === 'string' ? rawOp['clipId'].trim() : '';
    const rawAtUs =
      typeof rawOp['atUs'] === 'number'
        ? rawOp['atUs']
        : typeof rawOp['splitTimeUs'] === 'number'
          ? rawOp['splitTimeUs']
          : Number.NaN;
    if (!clipId || !Number.isFinite(rawAtUs)) {
      throw new Error('timeline.splitClip requires clipId and numeric atUs (or splitTimeUs).');
    }
    const splitAtUs = Math.trunc(rawAtUs);
    const searchComp = tlComp ?? visComp;
    const searchTracks =
      (searchComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? [];
    let sourceClip: Record<string, unknown> | undefined;
    let sourceTrackId: string | undefined;
    for (const tr of searchTracks) {
      const clips = (tr['clips'] as Array<Record<string, unknown>> | undefined) ?? [];
      const found = clips.find((c) => c['id'] === clipId);
      if (found) {
        sourceClip = found;
        sourceTrackId = String(tr['id'] ?? '');
        break;
      }
    }
    if (!sourceClip || !sourceTrackId) {
      throw new Error(`Clip "${clipId}" was not found.`);
    }
    const oldStartUs = typeof sourceClip['startUs'] === 'number' ? sourceClip['startUs'] : 0;
    const oldDurationUs =
      typeof sourceClip['durationUs'] === 'number' ? sourceClip['durationUs'] : 0;
    const oldEndUs = oldStartUs + oldDurationUs;
    if (splitAtUs <= oldStartUs || splitAtUs >= oldEndUs) {
      throw new Error(
        `timeline.splitClip requires atUs strictly inside clip range (${oldStartUs} < ${splitAtUs} < ${oldEndUs}).`,
      );
    }
    const rightClipId =
      typeof rawOp['newClipId'] === 'string' && rawOp['newClipId'].trim().length > 0
        ? rawOp['newClipId'].trim()
        : `${clipId}-split-${idPrefix}`;
    for (const docComp of [tlComp, visComp]) {
      const tracks = (docComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? [];
      for (const tr of tracks) {
        const clips = (tr['clips'] as Array<Record<string, unknown>> | undefined) ?? [];
        if (clips.some((c) => c['id'] === rightClipId)) {
          throw new Error(`Clip "${rightClipId}" already exists.`);
        }
      }
    }
    const leftDurationUs = splitAtUs - oldStartUs;
    const rightDurationUs = oldEndUs - splitAtUs;
    const rate =
      typeof sourceClip['playbackRate'] === 'number' &&
      Number.isFinite(sourceClip['playbackRate']) &&
      sourceClip['playbackRate'] > 0
        ? sourceClip['playbackRate']
        : 1;
    const oldSourceInUs =
      typeof sourceClip['sourceInUs'] === 'number' && Number.isFinite(sourceClip['sourceInUs'])
        ? sourceClip['sourceInUs']
        : 0;
    const rightSourceInUs = oldSourceInUs + Math.round((splitAtUs - oldStartUs) * rate);

    for (const docComp of [tlComp, visComp]) {
      const tracks = (docComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? [];
      for (const tr of tracks) {
        const clips = (tr['clips'] as Array<Record<string, unknown>> | undefined) ?? [];
        const idx = clips.findIndex((c) => c['id'] === clipId);
        if (idx >= 0) {
          const leftClip = clips[idx]!;
          const rightClip = structuredClone(leftClip);
          leftClip['durationUs'] = leftDurationUs;
          rightClip['id'] = rightClipId;
          rightClip['startUs'] = splitAtUs;
          rightClip['durationUs'] = rightDurationUs;
          if (typeof leftClip['sourceInUs'] === 'number') {
            rightClip['sourceInUs'] = rightSourceInUs;
          }
          clips.splice(idx + 1, 0, rightClip);
          break;
        }
      }
    }

    const items = ensureUniversalItems();
    const itemIdx = items.findIndex((i) => i['id'] === clipId);
    if (itemIdx >= 0) {
      const leftItem = items[itemIdx]!;
      const rightItem = structuredClone(leftItem);
      leftItem['durationUs'] = leftDurationUs;
      rightItem['id'] = rightClipId;
      rightItem['startUs'] = splitAtUs;
      rightItem['durationUs'] = rightDurationUs;
      if (typeof leftItem['sourceInUs'] === 'number') {
        rightItem['sourceInUs'] = rightSourceInUs;
      }
      rightItem['withinTrackOrder'] = items.filter(
        (i) => i['trackId'] === leftItem['trackId'],
      ).length;
      items.push(rightItem);
    }

    const clipObjects = ensureClipObjects();
    if (clipObjects[clipId]) {
      clipObjects[rightClipId] = clipObjects[clipId];
    }

    visual['updatedAt'] = new Date().toISOString();
    return {
      bundle,
      operationKind: 'timeline.splitClip',
      receiptExtras: {
        clipId,
        newClipId: rightClipId,
        trackId: sourceTrackId,
        atUs: splitAtUs,
        leftDurationUs,
        rightDurationUs,
      },
    };
  }

  if (rawKind === 'text.insertTemplate') {
    const content = String(rawOp['content'] ?? rawOp['text'] ?? 'Title');
    const accentWord = typeof rawOp['accentWord'] === 'string' ? rawOp['accentWord'] : undefined;
    const accentColor = typeof rawOp['accentColor'] === 'string' ? rawOp['accentColor'] : undefined;
    const hasHighlightSpans =
      Array.isArray(rawOp['highlightSpans']) && rawOp['highlightSpans'].length > 0;
    const rawTemplateId = typeof rawOp['templateId'] === 'string' ? rawOp['templateId'].trim() : '';
    const defaultTemplateId =
      accentWord !== undefined || hasHighlightSpans ? 'highlight-word' : 'clean-title';
    const templateId =
      rawTemplateId.length > 0 && textTemplateById(rawTemplateId) !== undefined
        ? rawTemplateId
        : defaultTemplateId;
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
    const color =
      typeof rawOp['color'] === 'string' && rawOp['color'].trim().length > 0
        ? rawOp['color'].trim()
        : '#F5F0E8';
    const fontFamily = resolveLiveTextFontFamily(rawOp['fontFamily'], visual);
    const fontSizePx =
      typeof rawOp['fontSizePx'] === 'number' &&
      Number.isFinite(rawOp['fontSizePx']) &&
      rawOp['fontSizePx'] > 0
        ? rawOp['fontSizePx']
        : 64;
    const rawWeight =
      typeof rawOp['fontWeight'] === 'number' && Number.isFinite(rawOp['fontWeight'])
        ? Math.round(rawOp['fontWeight'])
        : 800;
    const fontWeight = Math.min(1000, Math.max(100, rawWeight));
    const rawMaxWidth =
      typeof rawOp['maxWidthPx'] === 'number'
        ? rawOp['maxWidthPx']
        : typeof rawOp['maxWidth'] === 'number'
          ? rawOp['maxWidth']
          : undefined;
    const maxWidth =
      rawMaxWidth !== undefined && Number.isFinite(rawMaxWidth) && rawMaxWidth > 0
        ? rawMaxWidth
        : undefined;
    const lineHeight =
      typeof rawOp['lineHeight'] === 'number' &&
      Number.isFinite(rawOp['lineHeight']) &&
      rawOp['lineHeight'] > 0
        ? rawOp['lineHeight']
        : 1.18;
    const posX = resolveLiveTextPlacementX(rawOp, compWidth);
    const posY = resolveLiveTextPlacementY(rawOp, compWidth, compHeight, {
      content,
      fontSizePx,
      lineHeight,
      ...(maxWidth !== undefined ? { maxWidthPx: maxWidth } : {}),
    });
    const tracking =
      typeof rawOp['tracking'] === 'number' && Number.isFinite(rawOp['tracking'])
        ? rawOp['tracking']
        : typeof rawOp['letterSpacingPx'] === 'number' && Number.isFinite(rawOp['letterSpacingPx'])
          ? rawOp['letterSpacingPx']
          : 0;
    const italic = rawOp['italic'] === true || rawOp['fontStyle'] === 'italic';
    const align = resolveLiveTextAlign(rawOp['align']);
    const direction = resolveLiveTextDirection(rawOp['direction']);
    const textDocument = buildLiveTextDocument(
      content,
      accentWord,
      accentColor,
      rawOp['highlightSpans'],
      rawOp,
      visual,
    );
    const firstLine = content.split(/\r?\n/u)[0] ?? 'Text';

    const visualObjects = ((visual['visualObjects'] as Record<string, unknown> | undefined) ??
      {}) as Record<string, unknown>;
    visualObjects[objectId] = {
      id: objectId,
      kind: 'text',
      name: firstLine.slice(0, 36) || 'Text',
      templateId,
      text: content,
      textDocument,
      textStyle: {
        fontFamily,
        fontSizePx,
        ...(maxWidth !== undefined ? { maxWidth } : {}),
        fontWeight,
        italic,
        lineHeight,
        tracking,
        align,
        direction,
        fill: { kind: 'solid', color },
        blendMode: 'normal',
        opacity: 1,
      },
      transform: {
        x: posX,
        y: posY,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        anchorX: 0.5,
        anchorY: 0.5,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    };
    visual['visualObjects'] = visualObjects;
    const clipObjects = ensureClipObjects();
    clipObjects[clipId] = objectId;
    const elementKinds = ensureTimelineElementKinds();
    elementKinds[clipId] = 'text';

    const textClipAssetId = `joy.text:${templateId}`;
    ((targetTrack['clips'] as unknown[]) ?? (targetTrack['clips'] = [])).push({
      id: clipId,
      kind: 'video',
      assetId: textClipAssetId,
      startUs,
      durationUs,
      sourceInUs: 0,
    });
    const visTrack = (
      (visComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? []
    ).find((t) => t['id'] === trackId);
    if (visTrack) {
      ((visTrack['clips'] as unknown[]) ?? (visTrack['clips'] = [])).push({
        id: clipId,
        kind: 'video',
        assetId: textClipAssetId,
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

  if (rawKind === 'text.setContent' || rawKind === 'text.setStyle') {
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
    const accentWord = typeof rawOp['accentWord'] === 'string' ? rawOp['accentWord'] : undefined;
    const accentColor = typeof rawOp['accentColor'] === 'string' ? rawOp['accentColor'] : undefined;
    const hasHighlightSpans = Array.isArray(rawOp['highlightSpans']);
    if (typeof rawOp['content'] === 'string' || typeof rawOp['text'] === 'string') {
      const nextText = String(rawOp['content'] ?? rawOp['text']);
      obj['text'] = nextText;
      obj['textDocument'] = buildLiveTextDocument(
        nextText,
        accentWord,
        accentColor,
        rawOp['highlightSpans'],
        rawOp,
        visual,
      );
    } else if ((accentWord !== undefined || hasHighlightSpans) && typeof obj['text'] === 'string') {
      obj['textDocument'] = buildLiveTextDocument(
        obj['text'],
        accentWord,
        accentColor,
        rawOp['highlightSpans'],
        rawOp,
        visual,
      );
    }
    const style = ((obj['textStyle'] as Record<string, unknown> | undefined) ?? {}) as Record<
      string,
      unknown
    >;
    if (typeof rawOp['fontFamily'] === 'string') {
      style['fontFamily'] = resolveLiveTextFontFamily(rawOp['fontFamily'], visual);
    }
    if (
      typeof rawOp['fontSizePx'] === 'number' &&
      Number.isFinite(rawOp['fontSizePx']) &&
      rawOp['fontSizePx'] > 0
    ) {
      style['fontSizePx'] = rawOp['fontSizePx'];
    }
    if (typeof rawOp['fontWeight'] === 'number' && Number.isFinite(rawOp['fontWeight'])) {
      style['fontWeight'] = Math.min(1000, Math.max(100, Math.round(rawOp['fontWeight'])));
    }
    if (
      typeof rawOp['lineHeight'] === 'number' &&
      Number.isFinite(rawOp['lineHeight']) &&
      rawOp['lineHeight'] > 0
    ) {
      style['lineHeight'] = rawOp['lineHeight'];
    }
    if (typeof rawOp['tracking'] === 'number' && Number.isFinite(rawOp['tracking'])) {
      style['tracking'] = rawOp['tracking'];
    } else if (
      typeof rawOp['letterSpacingPx'] === 'number' &&
      Number.isFinite(rawOp['letterSpacingPx'])
    ) {
      style['tracking'] = rawOp['letterSpacingPx'];
    }
    if (typeof rawOp['italic'] === 'boolean') {
      style['italic'] = rawOp['italic'];
    } else if (rawOp['fontStyle'] === 'italic' || rawOp['fontStyle'] === 'normal') {
      style['italic'] = rawOp['fontStyle'] === 'italic';
    }
    if (typeof rawOp['align'] === 'string') {
      style['align'] = resolveLiveTextAlign(rawOp['align']);
    }
    if (typeof rawOp['direction'] === 'string') {
      style['direction'] = resolveLiveTextDirection(rawOp['direction']);
    }
    const rawMaxWidth =
      typeof rawOp['maxWidthPx'] === 'number'
        ? rawOp['maxWidthPx']
        : typeof rawOp['maxWidth'] === 'number'
          ? rawOp['maxWidth']
          : undefined;
    if (rawMaxWidth !== undefined && Number.isFinite(rawMaxWidth) && rawMaxWidth > 0) {
      style['maxWidth'] = rawMaxWidth;
    }
    if (typeof rawOp['color'] === 'string' && rawOp['color'].trim().length > 0) {
      style['fill'] = { kind: 'solid', color: rawOp['color'].trim() };
    }
    if (typeof rawOp['opacity'] === 'number' && Number.isFinite(rawOp['opacity'])) {
      style['opacity'] = Math.min(1, Math.max(0, rawOp['opacity']));
    }
    if (typeof style['italic'] !== 'boolean') style['italic'] = false;
    if (typeof style['tracking'] !== 'number' || !Number.isFinite(style['tracking'])) {
      style['tracking'] = 0;
    }
    if (typeof style['blendMode'] !== 'string') style['blendMode'] = 'normal';
    if (typeof style['opacity'] !== 'number' || !Number.isFinite(style['opacity'])) {
      style['opacity'] = 1;
    }
    obj['textStyle'] = style;
    const pos =
      rawOp['position'] && typeof rawOp['position'] === 'object'
        ? (rawOp['position'] as { x?: unknown; y?: unknown })
        : undefined;
    const nextX =
      typeof rawOp['xPx'] === 'number' && Number.isFinite(rawOp['xPx'])
        ? clampLiveTextCoord(rawOp['xPx'])
        : typeof pos?.x === 'number' && Number.isFinite(pos.x)
          ? clampLiveTextCoord(pos.x)
          : undefined;
    const styleText = typeof obj['text'] === 'string' ? obj['text'] : '';
    const styleFontSize =
      typeof style['fontSizePx'] === 'number' && Number.isFinite(style['fontSizePx'])
        ? style['fontSizePx']
        : 64;
    const styleLineHeight =
      typeof style['lineHeight'] === 'number' && Number.isFinite(style['lineHeight'])
        ? style['lineHeight']
        : 1.18;
    const styleMaxWidth =
      typeof style['maxWidth'] === 'number' && Number.isFinite(style['maxWidth'])
        ? style['maxWidth']
        : undefined;
    const anchorY = rawOp['anchorY'] === 'top' ? 'top' : 'center';
    const nextY =
      typeof rawOp['yPx'] === 'number' && Number.isFinite(rawOp['yPx'])
        ? clampLiveTextCoord(
            anchorY === 'center'
              ? estimateCenteredTextTopY(
                  rawOp['yPx'],
                  styleText,
                  styleFontSize,
                  styleLineHeight,
                  styleMaxWidth,
                )
              : rawOp['yPx'],
          )
        : typeof pos?.y === 'number' && Number.isFinite(pos.y)
          ? clampLiveTextCoord(pos.y)
          : undefined;
    if (nextX !== undefined || nextY !== undefined) {
      const tf = ((obj['transform'] as Record<string, unknown> | undefined) ?? {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      }) as Record<string, unknown>;
      if (nextX !== undefined) tf['x'] = nextX;
      if (nextY !== undefined) tf['y'] = nextY;
      delete tf['position'];
      obj['transform'] = tf;
    }
    visual['updatedAt'] = new Date().toISOString();
    return {
      bundle,
      operationKind: rawKind,
      receiptExtras: { objectId: targetObjId },
    };
  }

  if (rawKind === 'motion.setKeyframe' || rawKind === 'motion.removeKeyframe') {
    const clipObjects = ensureClipObjects();
    const visualObjects = isPlainRecord(visual['visualObjects']) ? visual['visualObjects'] : {};
    const rawBinding = isPlainRecord(rawOp['binding']) ? rawOp['binding'] : undefined;
    const rawKey = isPlainRecord(rawOp['key']) ? rawOp['key'] : undefined;

    const rawOwnerKind = rawBinding?.['ownerKind'] ?? rawOp['ownerKind'];
    const ownerKind: PropertyBindingV2['ownerKind'] = (
      PROPERTY_OWNER_KINDS as readonly string[]
    ).includes(String(rawOwnerKind))
      ? (rawOwnerKind as PropertyBindingV2['ownerKind'])
      : 'visual-object';

    const rawTimeDomain = rawBinding?.['timeDomain'] ?? rawOp['timeDomain'];
    const isClipLocalDomain = rawTimeDomain === 'clip' || rawTimeDomain === 'clip-local';
    let timeDomain: PropertyBindingV2['timeDomain'] = isClipLocalDomain
      ? 'composition'
      : (PROPERTY_TIME_DOMAINS as readonly string[]).includes(String(rawTimeDomain))
        ? (rawTimeDomain as PropertyBindingV2['timeDomain'])
        : 'composition';

    const resolveClipToOwner = (rawClipId: unknown): string | undefined => {
      if (typeof rawClipId !== 'string' || rawClipId.trim().length === 0) return undefined;
      const cid = rawClipId.trim();
      if (clipObjects[cid]) return clipObjects[cid];
      const mediaControllerId = `media-controller-${cid}`;
      return Object.hasOwn(visualObjects, mediaControllerId) ? mediaControllerId : cid;
    };

    const nonEmptyStr = (v: unknown): string | undefined =>
      typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

    const ownerId =
      nonEmptyStr(rawBinding?.['ownerId']) ??
      nonEmptyStr(rawBinding?.['objectId']) ??
      nonEmptyStr(rawOp['objectId']) ??
      nonEmptyStr(rawOp['ownerId']) ??
      resolveClipToOwner(rawBinding?.['clipId'] ?? rawOp['clipId']);
    if (!ownerId) {
      throw new Error(`${rawKind} requires binding.ownerId, objectId, or clipId.`);
    }

    const resolveBoundClipStartUs = (targetOwnerId: string): number | undefined => {
      const utItems =
        (visual['universalTimeline'] as { items?: Array<Record<string, unknown>> } | undefined)
          ?.items ?? [];
      const utMatch = utItems.find(
        (item) =>
          isPlainRecord(item['source']) &&
          item['source']['kind'] === 'object' &&
          item['source']['id'] === targetOwnerId &&
          typeof item['startUs'] === 'number',
      );
      if (utMatch && typeof utMatch['startUs'] === 'number') {
        return Math.max(0, Math.trunc(utMatch['startUs']));
      }
      const boundClipIds = new Set<string>();
      for (const [cid, oid] of Object.entries(clipObjects)) {
        if (oid === targetOwnerId) boundClipIds.add(cid);
      }
      if (targetOwnerId.startsWith('media-controller-')) {
        boundClipIds.add(targetOwnerId.slice('media-controller-'.length));
      }
      const tracks = (tlComp?.['tracks'] as Array<Record<string, unknown>> | undefined) ?? [];
      for (const tr of tracks) {
        const clips = (tr['clips'] as Array<Record<string, unknown>> | undefined) ?? [];
        for (const c of clips) {
          if (
            typeof c['id'] === 'string' &&
            (boundClipIds.has(c['id']) || c['id'] === targetOwnerId) &&
            typeof c['startUs'] === 'number'
          ) {
            return Math.max(0, Math.trunc(c['startUs']));
          }
        }
      }
      return undefined;
    };

    const propertyId =
      nonEmptyStr(rawBinding?.['propertyId']) ??
      nonEmptyStr(rawBinding?.['property']) ??
      nonEmptyStr(rawOp['propertyId']) ??
      nonEmptyStr(rawOp['property']) ??
      'opacity';

    const rawTimeUs = rawKey?.['timeUs'] ?? rawOp['timeUs'] ?? 0;
    const baseTimeUs =
      typeof rawTimeUs === 'number' && Number.isFinite(rawTimeUs)
        ? Math.max(0, Math.trunc(rawTimeUs))
        : 0;
    let timeUs = baseTimeUs;
    if (isClipLocalDomain) {
      const clipStartUs = resolveBoundClipStartUs(ownerId);
      if (clipStartUs === undefined) {
        throw new Error(
          `${rawKind} with timeDomain "${String(rawTimeDomain)}" could not find a bound timeline clip for "${ownerId}".`,
        );
      }
      timeUs = clipStartUs + baseTimeUs;
      timeDomain = 'composition';
    }

    const binding: PropertyBindingV2 = { ownerKind, ownerId, propertyId, timeDomain };
    const bindingKey = canonicalBindingKey(binding);
    const animMap = normalizePropertyAnimationsMap(visual['propertyAnimations']);
    const existingEntry = animMap[bindingKey];
    const existingValue = isPlainRecord(existingEntry?.['value'])
      ? existingEntry['value']
      : undefined;
    const existingCurve = isPlainRecord(existingValue?.['curve'])
      ? existingValue['curve']
      : undefined;
    const currentKeyframes = sanitizeLiveCurveKeyframes(existingCurve?.['keyframes']);

    if (rawKind === 'motion.setKeyframe') {
      const rawVal = rawKey?.['value'] ?? rawOp['value'];
      const numericValue =
        typeof rawVal === 'number' && Number.isFinite(rawVal) ? rawVal : Number(rawVal ?? 1);
      if (!Number.isFinite(numericValue)) {
        throw new Error('motion.setKeyframe requires a finite numeric value.');
      }
      const { interpolation, bezier } = normalizeLiveKeyframeInterpolation(
        rawKey?.['interpolation'] ?? rawOp['interpolation'],
        rawKey?.['bezier'] ?? rawOp['bezier'],
      );
      const nextKeyframe: KeyframeV1 =
        bezier !== undefined
          ? { timeUs, value: numericValue, interpolation, bezier }
          : { timeUs, value: numericValue, interpolation };
      const nextKeyframes = currentKeyframes
        .filter((k) => k.timeUs !== timeUs)
        .concat(nextKeyframe)
        .sort((a, b) => a.timeUs - b.timeUs);
      const rawValueKind = rawKey?.['kind'] ?? existingValue?.['kind'];
      const valueKind: 'scalar' | 'angle' | 'hue' =
        rawValueKind === 'angle' || rawValueKind === 'hue' || rawValueKind === 'scalar'
          ? rawValueKind
          : propertyId === 'rotationDeg'
            ? 'angle'
            : 'scalar';
      animMap[bindingKey] = {
        binding,
        value: {
          kind: valueKind,
          curve: { keyframes: nextKeyframes },
        },
      };
    } else if (existingEntry !== undefined) {
      const remainingKeyframes = currentKeyframes.filter((k) => k.timeUs !== timeUs);
      if (remainingKeyframes.length === 0) {
        delete animMap[bindingKey];
      } else {
        const valueKind =
          existingValue?.['kind'] === 'angle' || existingValue?.['kind'] === 'hue'
            ? existingValue['kind']
            : propertyId === 'rotationDeg'
              ? 'angle'
              : 'scalar';
        animMap[bindingKey] = {
          binding,
          value: {
            kind: valueKind,
            curve: { keyframes: remainingKeyframes },
          },
        };
      }
    }

    visual['propertyAnimations'] = animMap;
    visual['updatedAt'] = new Date().toISOString();
    return {
      bundle,
      operationKind: rawKind,
      receiptExtras: { bindingKey, ownerId, propertyId, property: propertyId, timeUs },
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

  if (
    rawKind === 'scene.importAndPlace' ||
    rawKind === 'scene.placeScene' ||
    rawKind === 'scene.placePreset'
  ) {
    const startUs =
      typeof rawOp['startUs'] === 'number' &&
      Number.isSafeInteger(rawOp['startUs']) &&
      rawOp['startUs'] >= 0
        ? rawOp['startUs']
        : 0;
    const compDurationUs =
      typeof tlComp?.['durationUs'] === 'number' && tlComp['durationUs'] > 0
        ? (tlComp['durationUs'] as number)
        : 5_000_000;
    const durationUs =
      typeof rawOp['durationUs'] === 'number' &&
      Number.isSafeInteger(rawOp['durationUs']) &&
      rawOp['durationUs'] > 0
        ? rawOp['durationUs']
        : compDurationUs;
    const compWidth =
      typeof visComp?.['width'] === 'number' && visComp['width'] > 0
        ? (visComp['width'] as number)
        : 1920;
    const compHeight =
      typeof visComp?.['height'] === 'number' && visComp['height'] > 0
        ? (visComp['height'] as number)
        : 1080;

    let htmlContent =
      typeof rawOp['html'] === 'string' && rawOp['html'].trim().length > 0
        ? rawOp['html']
        : undefined;
    let entryRelPath = 'index.html';
    const inlineFiles: Record<string, string> = {};
    let sceneTitle =
      typeof rawOp['title'] === 'string' && rawOp['title'].trim().length > 0
        ? rawOp['title'].trim()
        : typeof rawOp['name'] === 'string' && rawOp['name'].trim().length > 0
          ? rawOp['name'].trim()
          : undefined;
    const rawPresetId =
      typeof rawOp['presetId'] === 'string' && rawOp['presetId'].trim().length > 0
        ? rawOp['presetId'].trim()
        : undefined;
    let sceneId =
      typeof rawOp['sceneId'] === 'string' && rawOp['sceneId'].trim().length > 0
        ? rawOp['sceneId'].trim()
        : (rawPresetId ?? `scene-${idPrefix}`);
    let sceneFps =
      typeof visComp?.['frameRate'] === 'object' &&
      visComp['frameRate'] !== null &&
      typeof (visComp['frameRate'] as Record<string, unknown>)['num'] === 'number' &&
      typeof (visComp['frameRate'] as Record<string, unknown>)['den'] === 'number' &&
      Number((visComp['frameRate'] as Record<string, unknown>)['den']) > 0
        ? Number((visComp['frameRate'] as Record<string, unknown>)['num']) /
          Number((visComp['frameRate'] as Record<string, unknown>)['den'])
        : 30;
    let transparentBackground = rawOp['transparentBackground'] !== false;

    const rawSceneSourcePath =
      typeof rawOp['sceneDir'] === 'string' && rawOp['sceneDir'].trim().length > 0
        ? rawOp['sceneDir'].trim()
        : typeof rawOp['htmlPath'] === 'string' && rawOp['htmlPath'].trim().length > 0
          ? rawOp['htmlPath'].trim()
          : typeof rawOp['filePath'] === 'string' && rawOp['filePath'].trim().length > 0
            ? rawOp['filePath'].trim()
            : typeof rawOp['scenePath'] === 'string' && rawOp['scenePath'].trim().length > 0
              ? rawOp['scenePath'].trim()
              : typeof rawOp['folderPath'] === 'string' && rawOp['folderPath'].trim().length > 0
                ? rawOp['folderPath'].trim()
                : typeof rawOp['sourcePath'] === 'string' && rawOp['sourcePath'].trim().length > 0
                  ? rawOp['sourcePath'].trim()
                  : typeof rawOp['dir'] === 'string' && rawOp['dir'].trim().length > 0
                    ? rawOp['dir'].trim()
                    : typeof rawOp['path'] === 'string' && rawOp['path'].trim().length > 0
                      ? rawOp['path'].trim()
                      : undefined;

    const MAX_SCENE_FILE_BYTES = 4 * 1024 * 1024;
    const MAX_SCENE_TOTAL_BYTES = 12 * 1024 * 1024;
    const isInsideCanonicalRoot = (candidateRealPath: string, rootRealPath: string): boolean => {
      const a = process.platform === 'win32' ? candidateRealPath.toLowerCase() : candidateRealPath;
      const b = process.platform === 'win32' ? rootRealPath.toLowerCase() : rootRealPath;
      const rel = relative(b, a);
      return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
    };
    const assertRegularNonSymlinkBounded = (
      targetPath: string,
      label: string,
      canonicalRoot?: string,
    ): number => {
      const st = lstatSync(targetPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`scene.importAndPlace rejects symlinks and non-regular ${label} files.`);
      }
      if (st.size > MAX_SCENE_FILE_BYTES) {
        throw new Error(
          `scene.importAndPlace ${label} file exceeds ${MAX_SCENE_FILE_BYTES} byte limit.`,
        );
      }
      if (canonicalRoot !== undefined) {
        const realFile = realpathSync(targetPath);
        if (!isInsideCanonicalRoot(realFile, canonicalRoot)) {
          throw new Error(`scene.importAndPlace ${label} path escapes scene directory.`);
        }
      }
      return st.size;
    };

    if (rawKind === 'scene.importAndPlace' && htmlContent === undefined && rawSceneSourcePath) {
      const resolvedSrc = resolve(rawSceneSourcePath);
      if (!existsSync(resolvedSrc)) {
        throw new Error(`scene.importAndPlace path does not exist: "${resolvedSrc}".`);
      }
      const srcStat = lstatSync(resolvedSrc);
      if (srcStat.isSymbolicLink()) {
        throw new Error('scene.importAndPlace rejects symlinks.');
      }
      const canonicalSrc = realpathSync(resolvedSrc);
      let entryHtmlPath: string | undefined;
      if (srcStat.isDirectory()) {
        const indexHtml = join(resolvedSrc, 'index.html');
        if (existsSync(indexHtml)) {
          assertRegularNonSymlinkBounded(indexHtml, 'entry', canonicalSrc);
          entryHtmlPath = indexHtml;
        }
        const manifestPath = join(resolvedSrc, 'scene.json');
        if (existsSync(manifestPath)) {
          assertRegularNonSymlinkBounded(manifestPath, 'manifest', canonicalSrc);
          try {
            const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
              string,
              unknown
            >;
            const manifestTitle =
              typeof manifest['title'] === 'string' ? manifest['title'].trim() : '';
            if (manifestTitle.length > 0 && !sceneTitle) {
              sceneTitle = manifestTitle;
            }
            const manifestId = typeof manifest['id'] === 'string' ? manifest['id'].trim() : '';
            if (manifestId.length > 0 && !rawOp['sceneId']) {
              sceneId = manifestId;
            }
            if (
              typeof manifest['fps'] === 'number' &&
              Number.isFinite(manifest['fps']) &&
              manifest['fps'] > 0
            ) {
              sceneFps = manifest['fps'];
            }
            if (typeof manifest['transparentBackground'] === 'boolean') {
              transparentBackground = manifest['transparentBackground'];
            }
            if (typeof manifest['entry'] === 'string' && manifest['entry'].trim().length > 0) {
              const relEntry = manifest['entry'].trim().replace(/\\/gu, '/').replace(/^\/+/u, '');
              if (
                relEntry.includes('\0') ||
                relEntry.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
              ) {
                throw new Error('scene.importAndPlace entry path must be a safe relative path.');
              }
              const candidate = resolve(resolvedSrc, relEntry);
              if (existsSync(candidate)) {
                assertRegularNonSymlinkBounded(candidate, 'entry', canonicalSrc);
                entryHtmlPath = candidate;
                entryRelPath = relEntry;
              }
            }
          } catch (err) {
            if (
              err instanceof Error &&
              /escapes|symlink|safe relative|byte limit/iu.test(err.message)
            ) {
              throw err;
            }
            // Fall back to index.html if scene.json is malformed.
          }
        }
        // Collect bounded relative .html/.css/.js/.json/.svg sidecars recursively (depth <= 3, sorted, non-symlink).
        let sidecarCount = 0;
        let sidecarTotalBytes = 0;
        const collectSidecars = (dirPath: string, relPrefix: string, depth: number): void => {
          if (depth > 3 || sidecarCount >= 32) return;
          const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
            a.name.localeCompare(b.name),
          );
          for (const item of entries) {
            if (sidecarCount >= 32) break;
            if (item.isSymbolicLink()) continue;
            const full = join(dirPath, item.name);
            const relPath = relPrefix.length > 0 ? `${relPrefix}/${item.name}` : item.name;
            if (item.isDirectory()) {
              const realDir = realpathSync(full);
              if (!isInsideCanonicalRoot(realDir, canonicalSrc)) continue;
              collectSidecars(full, relPath, depth + 1);
              continue;
            }
            if (!item.isFile() || !/\.(?:html?|css|m?js|json|svg)$/iu.test(item.name)) continue;
            const st = lstatSync(full);
            if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SCENE_FILE_BYTES) continue;
            if (sidecarTotalBytes + st.size > MAX_SCENE_TOTAL_BYTES) continue;
            const realFile = realpathSync(full);
            if (!isInsideCanonicalRoot(realFile, canonicalSrc)) continue;
            inlineFiles[relPath] = readFileSync(full, 'utf8');
            sidecarTotalBytes += st.size;
            sidecarCount += 1;
          }
        };
        collectSidecars(resolvedSrc, '', 0);
      } else if (srcStat.isFile() && /\.(?:html?|htm)$/iu.test(resolvedSrc)) {
        entryHtmlPath = resolvedSrc;
      }
      if (entryHtmlPath === undefined) {
        throw new Error(
          `scene.importAndPlace requires an HTML scene file or openfilm-0.1 directory with index.html ("${resolvedSrc}").`,
        );
      }
      assertRegularNonSymlinkBounded(
        entryHtmlPath,
        'entry',
        srcStat.isDirectory() ? canonicalSrc : undefined,
      );
      htmlContent = readFileSync(entryHtmlPath, 'utf8');
      inlineFiles[entryRelPath] = htmlContent;
      if (!sceneTitle) sceneTitle = basename(resolvedSrc);
    } else if (htmlContent !== undefined) {
      inlineFiles[entryRelPath] = htmlContent;
    } else if (rawKind === 'scene.importAndPlace') {
      throw new Error(
        'scene.importAndPlace requires non-empty inline "html" or a valid "sceneDir" / "htmlPath" / "filePath" pointing to an openfilm-0.1 scene.',
      );
    }

    if (isPlainRecord(rawOp['files'])) {
      for (const [relPath, fileBody] of Object.entries(rawOp['files'])) {
        if (typeof fileBody !== 'string') continue;
        const normalizedRel = relPath.trim().replace(/\\/gu, '/').replace(/^\/+/u, '');
        if (
          normalizedRel.length === 0 ||
          normalizedRel.includes('\0') ||
          normalizedRel.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
        ) {
          throw new Error(`Invalid relative sidecar path "${relPath}" in ${rawKind}.`);
        }
        inlineFiles[normalizedRel] = fileBody;
      }
    }

    const existingAgentHtmlScenes = isPlainRecord(visual['agentHtmlScenes'])
      ? (visual['agentHtmlScenes'] as Record<string, Record<string, unknown>>)
      : undefined;
    if (
      rawKind === 'scene.placeScene' &&
      Object.keys(inlineFiles).length === 0 &&
      !existingAgentHtmlScenes?.[sceneId]
    ) {
      throw new Error(
        `scene.placeScene could not find registered openfilm-0.1 scene "${sceneId}" in agentHtmlScenes.`,
      );
    }

    const tlTracks = Array.isArray(tlComp?.['tracks'])
      ? (tlComp!['tracks'] as Array<Record<string, unknown>>)
      : [];
    const visTracks = Array.isArray(visComp?.['tracks'])
      ? (visComp!['tracks'] as Array<Record<string, unknown>>)
      : [];
    const requestedTrackId =
      typeof rawOp['trackId'] === 'string' && rawOp['trackId'].trim().length > 0
        ? rawOp['trackId'].trim()
        : undefined;
    let targetTlTrack = requestedTrackId
      ? tlTracks.find((t) => t['id'] === requestedTrackId)
      : tlTracks.find((t) => !isAudioTrackRecord(t));
    if (!targetTlTrack) {
      const nextTrackId = requestedTrackId ?? `track-scene-${idPrefix}`;
      const maxVisualOrder = tlTracks.reduce((max, t) => {
        if (isAudioTrackRecord(t)) return max;
        const ord =
          typeof t['order'] === 'number' && Number.isSafeInteger(t['order']) ? t['order'] : -1;
        return Math.max(max, ord);
      }, -1);
      targetTlTrack = {
        id: nextTrackId,
        kind: 'video',
        family: 'visual',
        name: `V${tlTracks.filter((t) => !isAudioTrackRecord(t)).length + 1}`,
        order: maxVisualOrder + 1,
        enabled: true,
        locked: false,
        clips: [],
      };
      tlTracks.push(targetTlTrack);
      if (tlComp) tlComp['tracks'] = tlTracks;
      if (visComp) {
        visTracks.push({
          ...targetTlTrack,
          clips: [],
        });
        visComp['tracks'] = visTracks;
      }
    }
    const targetTrackId = String(targetTlTrack['id']);
    const targetVisTrack = visTracks.find((t) => t['id'] === targetTrackId);

    const clipId = `clip-scene-${idPrefix}`;
    const objectId = `obj-scene-${idPrefix}`;
    const assetId = `scene-asset-${sceneId.replace(/[^A-Za-z0-9._-]/gu, '-')}`;
    const resolvedTitle = sceneTitle ?? sceneId;
    const nowIso = new Date().toISOString();
    const visualObjects = ((visual['visualObjects'] as Record<string, unknown> | undefined) ??
      {}) as Record<string, unknown>;
    const assets = ((visual['assets'] as Record<string, unknown> | undefined) ?? {}) as Record<
      string,
      unknown
    >;

    const isPresetPlacement = rawKind === 'scene.placePreset' && rawPresetId !== undefined;
    if (!isPresetPlacement && Object.keys(inlineFiles).length > 0) {
      const agentHtmlScenes = ((visual['agentHtmlScenes'] as
        Record<string, Record<string, unknown>> | undefined) ?? {}) as Record<
        string,
        Record<string, unknown>
      >;
      const priorRev = Number(agentHtmlScenes[sceneId]?.['contentRevision'] ?? 0);
      agentHtmlScenes[sceneId] = {
        id: sceneId,
        title: resolvedTitle,
        runtime: 'openfilm-0.1',
        entryPath: entryRelPath,
        inlineFiles,
        width: compWidth,
        height: compHeight,
        fps: sceneFps,
        durationUs,
        transparentBackground,
        contentRevision: Number.isSafeInteger(priorRev) && priorRev > 0 ? priorRev + 1 : 1,
        updatedAtIso: nowIso,
      };
      visual['agentHtmlScenes'] = agentHtmlScenes;
    }

    if (!Object.hasOwn(assets, assetId)) {
      assets[assetId] = {
        id: assetId,
        kind: 'other',
        displayName: resolvedTitle,
        mimeType: 'text/html',
        ...(htmlContent !== undefined
          ? {
              bytes: Buffer.byteLength(htmlContent, 'utf8'),
              sha256: createHash('sha256').update(htmlContent, 'utf8').digest('hex'),
            }
          : {}),
      };
      visual['assets'] = assets;
    }

    // Schema-valid VisualObjectV1 (`kind: 'html-scene'`) with required agentSceneId or scenePackageId.
    visualObjects[objectId] = {
      id: objectId,
      kind: 'html-scene',
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
      ...(isPresetPlacement ? { scenePackageId: rawPresetId } : { agentSceneId: sceneId }),
    };
    visual['visualObjects'] = visualObjects;

    const tlClip = {
      id: clipId,
      kind: 'video',
      assetId,
      startUs,
      durationUs,
      sourceInUs: 0,
    };
    if (!Array.isArray(targetTlTrack['clips'])) targetTlTrack['clips'] = [];
    (targetTlTrack['clips'] as unknown[]).push(tlClip);
    if (targetVisTrack) {
      if (!Array.isArray(targetVisTrack['clips'])) targetVisTrack['clips'] = [];
      (targetVisTrack['clips'] as unknown[]).push({ ...tlClip });
    }
    const clipObjects = ensureClipObjects();
    clipObjects[clipId] = objectId;
    const elementKinds = ensureTimelineElementKinds();
    elementKinds[clipId] = 'html-scene';
    const items = ensureUniversalItems();
    items.push({
      id: clipId,
      compositionId: compId,
      trackId: targetTrackId,
      elementKind: 'html-scene',
      startUs,
      durationUs,
      source: { kind: 'object', id: objectId },
      withinTrackOrder: items.filter((i) => i['trackId'] === targetTrackId).length,
    });

    const endUs = startUs + durationUs;
    if (tlComp && (typeof tlComp['durationUs'] !== 'number' || tlComp['durationUs'] < endUs)) {
      tlComp['durationUs'] = endUs;
    }
    if (visComp && (typeof visComp['durationUs'] !== 'number' || visComp['durationUs'] < endUs)) {
      visComp['durationUs'] = endUs;
    }
    visual['updatedAt'] = nowIso;
    return {
      bundle,
      operationKind: rawKind,
      receiptExtras: {
        compositionId: compId,
        trackId: targetTrackId,
        clipId,
        objectId,
        sceneId,
        assetId,
        startUs,
        durationUs,
      },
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

export interface LiveStageFolderAssetInput {
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly assetId: string;
  readonly kind: 'video' | 'audio' | 'image';
  readonly displayName: string;
  readonly mimeType: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly filePath: string;
  readonly folderRoot: string;
}

export interface LiveStageFolderAssetResult {
  readonly ok: boolean;
  readonly stagedPath?: string | undefined;
  readonly error?: string | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Stages a local media file into a `.joyproj` project folder through the folder worker's
 * atomic `media.recovery` (`begin-import` -> `append` -> `finish`) stream so `<folder>/assets/<sha256>.bin`
 * and `joy_folder_assets` stay authoritative and immediately playable (`BUG-P11-JC-11`).
 */
export async function stageLiveMcpFolderAsset(
  input: LiveStageFolderAssetInput & {
    readonly restoreStream: (
      projectId: string,
      request: FolderRecoveryRequest,
      mode: 'import',
    ) => Promise<unknown>;
  },
): Promise<LiveStageFolderAssetResult> {
  let token: string | undefined;
  let finishSent = false;
  try {
    const begun = await input.restoreStream(
      input.projectId,
      {
        action: 'begin-import',
        assetId: input.assetId,
        expectedRevision: input.expectedRevision,
        sha256: input.sha256,
        bytes: input.bytes,
        mediaKind: input.kind,
        displayName: input.displayName,
        mimeType: input.mimeType,
      },
      'import',
    );
    if (
      !isPlainRecord(begun) ||
      begun['kind'] !== 'begun' ||
      typeof begun['token'] !== 'string' ||
      !RECOVERY_TOKEN.test(begun['token'])
    ) {
      return {
        ok: false,
        error: `Folder asset staging refused for "${input.displayName}" (${String(isPlainRecord(begun) ? begun['kind'] : 'unavailable')}).`,
      };
    }
    token = begun['token'];

    const fd = openSync(input.filePath, 'r');
    try {
      const chunkBuf = Buffer.allocUnsafe(
        Math.min(MAX_RECOVERY_CHUNK_BYTES, Math.max(1, input.bytes)),
      );
      let offset = 0;
      while (offset < input.bytes) {
        const toRead = Math.min(chunkBuf.byteLength, input.bytes - offset);
        const bytesRead = readSync(fd, chunkBuf, 0, toRead, offset);
        if (bytesRead <= 0) {
          return { ok: false, error: `Unexpected EOF while staging "${input.displayName}".` };
        }
        const slice =
          bytesRead === chunkBuf.byteLength ? chunkBuf : chunkBuf.subarray(0, bytesRead);
        const appended = await input.restoreStream(
          input.projectId,
          {
            action: 'append',
            token,
            offset,
            dataBase64: slice.toString('base64'),
          },
          'import',
        );
        if (
          !isPlainRecord(appended) ||
          appended['kind'] !== 'appended' ||
          appended['nextOffset'] !== offset + bytesRead
        ) {
          return {
            ok: false,
            error: `Folder asset chunk append failed for "${input.displayName}".`,
          };
        }
        offset += bytesRead;
      }
    } finally {
      closeSync(fd);
    }

    finishSent = true;
    const finished = await input.restoreStream(
      input.projectId,
      { action: 'finish', token },
      'import',
    );
    if (
      !isPlainRecord(finished) ||
      finished['kind'] !== 'added' ||
      finished['assetId'] !== input.assetId ||
      finished['sha256'] !== input.sha256 ||
      finished['bytes'] !== input.bytes
    ) {
      return {
        ok: false,
        error: `Folder asset publication failed for "${input.displayName}" (${String(isPlainRecord(finished) ? finished['kind'] : 'unavailable')}).`,
      };
    }
    return {
      ok: true,
      stagedPath: join(input.folderRoot, 'assets', `${input.sha256}.bin`),
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (token !== undefined && !finishSent) {
      try {
        await input.restoreStream(input.projectId, { action: 'abort', token }, 'import');
      } catch {
        /* best-effort abort */
      }
    }
  }
}

function stageFolderAssetDirectly(input: {
  readonly folderRoot: string;
  readonly sourcePath: string;
  readonly assetId: string;
  readonly kind: 'video' | 'audio' | 'image';
  readonly displayName: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mimeType: string;
}): string {
  const assetsDir = join(input.folderRoot, 'assets');
  mkdirSync(assetsDir, { recursive: true });
  const dest = join(assetsDir, `${input.sha256}.bin`);
  if (!existsSync(dest)) {
    copyFileSync(input.sourcePath, dest);
  }
  const sqlitePath = join(input.folderRoot, 'project.sqlite');
  if (existsSync(sqlitePath)) {
    const db = new DatabaseSync(sqlitePath);
    try {
      const table = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'joy_folder_assets'",
        )
        .get() as { name?: string } | undefined;
      if (table?.name === 'joy_folder_assets') {
        const cols = db.prepare('PRAGMA table_info(joy_folder_assets)').all() as Array<{
          name?: string;
        }>;
        const hasMime = cols.some((c) => c.name === 'mime_type');
        const relativePath = `assets/${input.sha256}.bin`;
        if (hasMime) {
          db.prepare(
            'INSERT OR IGNORE INTO joy_folder_assets (asset_id, kind, display_name, sha256, bytes, relative_path, mime_type) VALUES (?, ?, ?, ?, ?, ?, ?)',
          ).run(
            input.assetId,
            input.kind,
            input.displayName,
            input.sha256,
            input.bytes,
            relativePath,
            input.mimeType,
          );
        } else {
          db.prepare(
            'INSERT OR IGNORE INTO joy_folder_assets (asset_id, kind, display_name, sha256, bytes, relative_path) VALUES (?, ?, ?, ?, ?, ?)',
          ).run(
            input.assetId,
            input.kind,
            input.displayName,
            input.sha256,
            input.bytes,
            relativePath,
          );
        }
      }
    } finally {
      db.close();
    }
  }
  return dest;
}

function sanitizeLiveMediaDisplayName(rawDisplayName: unknown, fallbackFilePath: string): string {
  const clean = (value: string): string => {
    const normalized = value.trim().replace(/[\\/]+/gu, '/');
    const lastSegment =
      normalized
        .split('/')
        .filter((seg) => seg.length > 0)
        .at(-1) ?? '';
    let out = '';
    for (const ch of lastSegment) {
      const code = ch.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) continue;
      out += ch;
    }
    return out.trim().slice(0, 255);
  };
  if (typeof rawDisplayName === 'string' && rawDisplayName.trim().length > 0) {
    const candidate = clean(rawDisplayName);
    if (candidate.length > 0) return candidate;
  }
  const fallback = clean(fallbackFilePath);
  return fallback.length > 0 ? fallback : 'media-asset';
}

function inferLiveMediaMimeType(kind: 'video' | 'audio' | 'image', ext: string): string {
  if (kind === 'audio') {
    switch (ext) {
      case '.mp3':
        return 'audio/mpeg';
      case '.m4a':
        return 'audio/mp4';
      case '.aac':
        return 'audio/aac';
      case '.flac':
        return 'audio/flac';
      case '.ogg':
      case '.opus':
        return 'audio/ogg';
      default:
        return 'audio/wav';
    }
  }
  if (kind === 'image') {
    switch (ext) {
      case '.png':
        return 'image/png';
      case '.webp':
        return 'image/webp';
      case '.gif':
        return 'image/gif';
      default:
        return 'image/jpeg';
    }
  }
  switch (ext) {
    case '.webm':
      return 'video/webm';
    case '.mov':
      return 'video/quicktime';
    case '.mkv':
      return 'video/x-matroska';
    default:
      return 'video/mp4';
  }
}

export interface LiveImportLocalFileInput {
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly assetId: string;
  readonly kind: 'video' | 'audio' | 'image';
  readonly displayName: string;
  readonly mimeType: string;
  readonly filePath: string;
  readonly folderRoot: string;
}

export interface LiveImportLocalFileResult {
  readonly ok: boolean;
  readonly assetId?: string | undefined;
  readonly sha256?: string | undefined;
  readonly bytes?: number | undefined;
  readonly stagedPath?: string | undefined;
  readonly error?: string | undefined;
}

export interface LiveHeadlessRenderInput {
  readonly projectId: string;
  readonly folderRoot: string;
  readonly outputPath: string;
  readonly profile: 'encode' | 'master' | 'draft';
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly fps?: number | undefined;
  readonly signal: AbortSignal;
}

export interface LiveHeadlessRenderResult {
  readonly outputPath: string;
  readonly durationSec: number;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
}

const MAX_LIVE_EDIT_BATCH_OPS = 32;

export function createLiveProjectHeadRpcExecutor(deps: {
  readonly coordinator: DesktopSkillCoordinator;
  readonly projectsRoot: string | null;
  readonly blockedRoots?: readonly string[] | undefined;
  readonly heads: LiveProjectHeadPortLike;
  readonly resolveProjectFolderRoot?: ((projectId: string) => string | undefined) | undefined;
  /** Fast single-pass async worker import (`S4`): avoids main-thread readFileSync and base64 chunking. */
  readonly importLocalFile?:
    ((input: LiveImportLocalFileInput) => Promise<LiveImportLocalFileResult>) | undefined;
  readonly stageFolderAsset?:
    ((input: LiveStageFolderAssetInput) => Promise<LiveStageFolderAssetResult>) | undefined;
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
  readonly runHeadlessRender?:
    ((input: LiveHeadlessRenderInput) => Promise<LiveHeadlessRenderResult>) | undefined;
  readonly onHeadCommitted?:
    | ((info: {
        readonly projectId: string;
        readonly revision: string;
        readonly mediaImported?: boolean | undefined;
      }) => void)
    | undefined;
}): Pick<
  LiveEditorRpcAdapter,
  | 'inspectProject'
  | 'discoverTargets'
  | 'applyEdit'
  | 'undoEdit'
  | 'renderProject'
  | 'writeHtmlScene'
> {
  const undoStacks = new Map<
    string,
    Array<{
      readonly baseRevision: string;
      readonly appliedRevision: string;
      readonly baseBundle: Record<string, unknown>;
    }>
  >();

  const resolveHeadForArgs = async (
    args: Readonly<Record<string, unknown>>,
  ): Promise<
    | { readonly ok: true; readonly projectId: string; readonly head: LiveProjectHeadLike }
    | {
        readonly ok: false;
        readonly requestedProjectId: string;
        readonly activeProjectId?: string | undefined;
      }
  > => {
    const active = deps.coordinator.getActiveWindowBinding();
    const requestedProjectId =
      typeof args['projectId'] === 'string' && args['projectId'].trim().length > 0
        ? args['projectId'].trim()
        : undefined;
    const directProjectId = requestedProjectId ?? active?.projectId ?? 'local-editor-project';
    const directHead = await deps.heads.readHead(directProjectId);
    if (directHead && directHead.bundle) {
      return { ok: true, projectId: directProjectId, head: directHead };
    }
    if (requestedProjectId && active?.projectId && requestedProjectId !== active.projectId) {
      const activeHead = await deps.heads.readHead(active.projectId);
      if (activeHead && activeHead.bundle) {
        const visualTitle =
          typeof activeHead.bundle.visual?.['title'] === 'string'
            ? activeHead.bundle.visual['title']
            : undefined;
        const timelineTitle =
          typeof activeHead.bundle.timeline?.['title'] === 'string'
            ? activeHead.bundle.timeline['title']
            : undefined;
        const folderRoot = deps.resolveProjectFolderRoot?.(active.projectId);
        const folderName = folderRoot ? basename(folderRoot) : undefined;
        if (
          matchesActiveProjectAlias(requestedProjectId, [
            active.title,
            visualTitle,
            timelineTitle,
            folderName,
          ])
        ) {
          return { ok: true, projectId: active.projectId, head: activeHead };
        }
      }
    }
    return {
      ok: false,
      requestedProjectId: directProjectId,
      ...(active?.projectId ? { activeProjectId: active.projectId } : {}),
    };
  };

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

  const discoverProjectTargets = async (args: Readonly<Record<string, unknown>>) => {
    const inspection = await inspectActiveProject();
    const kindFilter =
      typeof args['kind'] === 'string' && args['kind'].trim().length > 0
        ? args['kind'].trim().toLowerCase()
        : undefined;
    const rawOffset = args['offset'];
    const offset =
      typeof rawOffset === 'number' && Number.isInteger(rawOffset) && rawOffset >= 0
        ? rawOffset
        : 0;
    const rawLimit = args['limit'];
    const limit =
      typeof rawLimit === 'number' && Number.isInteger(rawLimit) && rawLimit >= 1
        ? Math.min(rawLimit, 500)
        : undefined;
    const tracks = Array.isArray(inspection['tracks'])
      ? (inspection['tracks'] as Array<Record<string, unknown>>)
      : [];
    const visualObjects = Array.isArray(inspection['visualObjects'])
      ? (inspection['visualObjects'] as Array<Record<string, unknown>>)
      : [];
    const allClips: Array<Record<string, unknown>> = tracks.flatMap((track) => {
      const trackId = track['id'];
      const trackFamily = track['family'];
      const clips = Array.isArray(track['clips'])
        ? (track['clips'] as Array<Record<string, unknown>>)
        : [];
      return clips.map((clip) => ({ ...clip, trackId, trackFamily }));
    });
    const captions = allClips.filter((clip) => {
      const k = String(clip['kind'] ?? '').toLowerCase();
      return k === 'caption' || k === 'subtitle' || k === 'captions';
    });
    const scenes = visualObjects.filter((obj) => {
      const k = String(obj['kind'] ?? '').toLowerCase();
      return k.includes('scene') || k.includes('html') || k === '3d';
    });
    const slice = <T>(items: readonly T[]): T[] =>
      limit === undefined ? items.slice(offset) : items.slice(offset, offset + limit);
    const includeSection = (section: string): boolean =>
      kindFilter === undefined || kindFilter === 'all' || kindFilter === section;
    return {
      ...inspection,
      ...(includeSection('clips') || includeSection('clip') ? { clips: slice(allClips) } : {}),
      ...(includeSection('captions') || includeSection('caption')
        ? { captions: slice(captions) }
        : { captions: [] }),
      ...(includeSection('scenes') || includeSection('scene')
        ? { scenes: slice(scenes) }
        : { scenes: [] }),
      ...(includeSection('tracks') || includeSection('track') ? { tracks: slice(tracks) } : {}),
      ...(includeSection('visualobjects') || includeSection('objects')
        ? { visualObjects: slice(visualObjects) }
        : {}),
      filter: {
        kind: kindFilter ?? 'all',
        offset,
        ...(limit === undefined ? {} : { limit }),
      },
      totals: {
        clips: allClips.length,
        captions: captions.length,
        scenes: scenes.length,
        tracks: tracks.length,
        visualObjects: visualObjects.length,
      },
    };
  };

  return {
    inspectProject: inspectActiveProject,
    discoverTargets: discoverProjectTargets,
    applyEdit: async (args) => {
      const resolved = await resolveHeadForArgs(args);
      if (!resolved.ok) {
        const activeHint = resolved.activeProjectId
          ? ` Active projectId is "${resolved.activeProjectId}" (omit projectId or pass the active UUID/title).`
          : '';
        return {
          ok: false,
          code: 'PROJECT_NOT_FOUND',
          ...(resolved.activeProjectId ? { activeProjectId: resolved.activeProjectId } : {}),
          message: `Project "${resolved.requestedProjectId}" has no saved head.${activeHint}`,
        };
      }
      const { projectId, head } = resolved;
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
      if (args['operation'] !== undefined && args['operations'] !== undefined) {
        throw new Error('joy_edit accepts either "operation" or "operations", not both.');
      }
      let opList: Record<string, unknown>[];
      if (Array.isArray(args['operations'])) {
        const rawBatch = args['operations'] as unknown[];
        if (rawBatch.length < 1 || rawBatch.length > MAX_LIVE_EDIT_BATCH_OPS) {
          throw new Error(
            `joy_edit operations[] must contain between 1 and ${MAX_LIVE_EDIT_BATCH_OPS} operations (received ${rawBatch.length}).`,
          );
        }
        opList = rawBatch.map((item, idx) => {
          if (!isPlainRecord(item) || readOperationKind(item).length === 0) {
            throw new Error(
              `joy_edit operations[${idx}] must be an object with a non-empty "kind".`,
            );
          }
          return item;
        });
      } else if (isPlainRecord(args['operation'])) {
        opList = [args['operation']];
      } else {
        throw new Error('joy_edit requires either "operation" or "operations" (1..32 items).');
      }

      const idKey =
        typeof args['idempotencyKey'] === 'string' && args['idempotencyKey'].trim().length > 0
          ? args['idempotencyKey'].trim()
          : `live-edit-${randomUUID().slice(0, 10)}`;
      const baseIdPrefix =
        idKey.replace(/[^A-Za-z0-9_-]/g, '').slice(-8) || randomUUID().slice(0, 8);
      // Preserve `head.bundle` untouched for undo and perform ONE single clone for the entire batch (S7).
      const baseBundle = head.bundle as Record<string, unknown>;
      const workingBundle = structuredClone(baseBundle) as Record<string, unknown>;
      const folderRoot = deps.resolveProjectFolderRoot?.(projectId);
      const folderExists = Boolean(folderRoot && existsSync(folderRoot));
      let anyMediaImported = false;
      const results: Array<Record<string, unknown>> = [];

      const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.avi', '.mxf', '.m4v']);
      const AUDIO_EXTS = new Set(['.wav', '.mp3', '.aac', '.flac', '.m4a', '.ogg', '.opus']);
      const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
      const BLOCKED_SEGMENTS = new Set([
        '.joy-media',
        '.env',
        '.ssh',
        '.aws',
        '.gnupg',
        '.git',
        '.kube',
        '.docker',
      ]);
      const isPathInsideOrEqualLocal = (candidate: string, ancestor: string): boolean => {
        const normC =
          process.platform === 'win32' ? resolve(candidate).toLowerCase() : resolve(candidate);
        const normA =
          process.platform === 'win32' ? resolve(ancestor).toLowerCase() : resolve(ancestor);
        const rel = relative(normA, normC);
        return (
          rel === '' ||
          (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../'))
        );
      };
      const assertSafeImportSourcePath = (rawPath: string): string => {
        if (!isSafeLocalPathSyntax(rawPath)) {
          throw new Error(
            'media.import rejects unsafe, UNC, device, ADS, or reserved local paths.',
          );
        }
        if (rawPath.split(/[\\/]+/u).includes('..')) {
          throw new Error('media.import rejects path traversal segments ("..").');
        }
        const resolvedFile = resolve(rawPath);
        if (!existsSync(resolvedFile)) {
          throw new Error(`Media file does not exist: "${resolvedFile}".`);
        }
        // Walk every ancestor segment with lstatSync to reject symlinks and junctions.
        const winDrivePrefix = /^[A-Za-z]:\\/u.exec(resolvedFile)?.[0];
        const root = winDrivePrefix ?? (resolvedFile.startsWith('/') ? '/' : '');
        const rest = resolvedFile.slice(root.length);
        const segments = rest.split(/[\\/]+/u).filter(Boolean);
        let current = root;
        for (const seg of segments) {
          current = join(current, seg);
          const segStat = lstatSync(current);
          if (segStat.isSymbolicLink()) {
            throw new Error('media.import rejects symlinks and junctions in source path.');
          }
        }
        const lst = lstatSync(resolvedFile);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          throw new Error('media.import rejects symlinks and non-regular files.');
        }
        const realFile = realpathSync(resolvedFile);
        if (!isSafeLocalPathSyntax(realFile)) {
          throw new Error('media.import resolved target is not a safe local path.');
        }
        const lowerBase = basename(realFile).toLowerCase();
        if (
          lowerBase === '.env' ||
          lowerBase.startsWith('.env.') ||
          /\.sqlite(?:-(?:wal|shm|journal))?$/iu.test(lowerBase) ||
          /\.db(?:-(?:wal|shm|journal))?$/iu.test(lowerBase)
        ) {
          throw new Error('media.import blocks database and secret files.');
        }
        const pathParts = realFile.split(/[\\/]+/u).map((part) => part.toLowerCase());
        if (
          pathParts.some(
            (part) =>
              BLOCKED_SEGMENTS.has(part) || part.endsWith('.joyproj') || part === '.joyproj',
          )
        ) {
          throw new Error(
            'media.import blocks JOY state, project bundle, and dot-secret directories.',
          );
        }
        const systemRoots =
          process.platform === 'win32'
            ? [
                process.env['SystemRoot'] ?? 'C:\\Windows',
                process.env['ProgramFiles'] ?? 'C:\\Program Files',
                process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
              ]
            : ['/etc', '/proc', '/sys', '/dev', '/System', '/var/db'];
        for (const blocked of [...(deps.blockedRoots ?? []), ...systemRoots]) {
          if (!blocked) continue;
          const candidates = [resolve(blocked)];
          if (existsSync(blocked)) {
            try {
              const nativeBlocked = realpathSync.native(blocked);
              if (nativeBlocked !== candidates[0]) candidates.push(nativeBlocked);
            } catch {
              /* ignore unresolvable blocked root */
            }
          }
          if (candidates.some((candidate) => isPathInsideOrEqualLocal(realFile, candidate))) {
            throw new Error('media.import blocks protected userData and system directories.');
          }
        }
        return realFile;
      };

      const prepareImportedAsset = async (
        rawOp: Record<string, unknown>,
      ): Promise<LiveImportedAssetMetadata> => {
        const rawFile = typeof rawOp['filePath'] === 'string' ? rawOp['filePath'].trim() : '';
        if (!rawFile) {
          throw new Error('media.import requires filePath.');
        }
        const resolvedFile = assertSafeImportSourcePath(rawFile);
        let importSourceFile = resolvedFile;
        let ext = extname(importSourceFile).toLowerCase();
        let tempTranscodePath: string | undefined;
        let inferredKind: 'video' | 'audio' | 'image';
        if (AUDIO_EXTS.has(ext)) {
          inferredKind = 'audio';
        } else if (IMAGE_EXTS.has(ext)) {
          inferredKind = 'image';
        } else if (VIDEO_EXTS.has(ext)) {
          inferredKind = 'video';
        } else {
          throw new Error(
            `media.import rejects unsupported file extension "${ext || '(none)'}". Allowed: video, audio, or image media files.`,
          );
        }
        // BUG-P13-JC-13: Chromium <video> cannot decode ProRes 4444 (.mov / yuva444p12le).
        // Detect ProRes asynchronously via PATH-resolved ffprobe (plus fast 4CC header sniff
        // fallback when ffprobe is absent) and transcode asynchronously to WebM VP9 alpha (or
        // H.264 MP4) without blocking the Electron main thread.
        if (inferredKind === 'video' && /\.(?:mov|mkv|avi|mxf)$/iu.test(ext)) {
          let probedCodec = '';
          let probedPixFmt = '';
          const ffprobeBin = resolvePathToolExecutable('ffprobe');
          if (ffprobeBin !== undefined) {
            try {
              const probeRes = await execFileAsync(
                ffprobeBin,
                [
                  '-v',
                  'error',
                  '-select_streams',
                  'v:0',
                  '-show_entries',
                  'stream=codec_name,pix_fmt',
                  '-of',
                  'csv=p=0',
                  resolvedFile,
                ],
                { encoding: 'utf8', timeout: 8_000, windowsHide: true },
              );
              const [c, pf] = probeRes.stdout.trim().split(',');
              probedCodec = (c ?? '').trim().toLowerCase();
              probedPixFmt = (pf ?? '').trim().toLowerCase();
            } catch {
              // Fall through to 4CC sniff below.
            }
          }
          if (!probedCodec && ext === '.mov' && sniffMovContainsProRes(resolvedFile)) {
            probedCodec = 'prores';
            probedPixFmt = 'yuva444p12le';
          }
          if (probedCodec.includes('prores')) {
            const ffmpegBin = resolvePathToolExecutable('ffmpeg');
            const hasAlpha = /(?:yuva|rgba|bgra|argb|abgr)/iu.test(probedPixFmt);
            if (ffmpegBin === undefined) {
              throw new Error(
                `ProRes video "${basename(resolvedFile)}" (${probedPixFmt || 'prores'}) is not directly decodable by Chromium export preload and ffmpeg was not found on PATH. Re-encode to WebM VP9 alpha (-c:v libvpx-vp9 -pix_fmt yuva420p -auto-alt-ref 0) or H.264 MP4 before importing.`,
              );
            }
            const targetExt = hasAlpha ? '.webm' : '.mp4';
            const candidateOut = join(
              tmpdir(),
              `joy-prores-transcode-${randomBytes(8).toString('hex')}${targetExt}`,
            );
            try {
              const ffArgs = hasAlpha
                ? [
                    '-y',
                    '-v',
                    'error',
                    '-i',
                    resolvedFile,
                    '-c:v',
                    'libvpx-vp9',
                    '-pix_fmt',
                    'yuva420p',
                    '-auto-alt-ref',
                    '0',
                    '-crf',
                    '18',
                    '-b:v',
                    '0',
                    '-c:a',
                    'libopus',
                    candidateOut,
                  ]
                : [
                    '-y',
                    '-v',
                    'error',
                    '-i',
                    resolvedFile,
                    '-c:v',
                    'libx264',
                    '-pix_fmt',
                    'yuv420p',
                    '-crf',
                    '18',
                    '-c:a',
                    'aac',
                    candidateOut,
                  ];
              await execFileAsync(ffmpegBin, ffArgs, { timeout: 120_000, windowsHide: true });
              importSourceFile = candidateOut;
              tempTranscodePath = candidateOut;
              ext = targetExt;
            } catch {
              try {
                if (existsSync(candidateOut)) unlinkSync(candidateOut);
              } catch {
                // Ignore temp cleanup failure.
              }
              throw new Error(
                `ProRes video "${basename(resolvedFile)}" (${probedPixFmt || 'prores'}) is not directly decodable by Chromium export preload. Re-encode to WebM VP9 alpha (-c:v libvpx-vp9 -pix_fmt yuva420p -auto-alt-ref 0) or H.264 MP4 before importing.`,
              );
            }
          }
        }
        const effectiveSize = lstatSync(importSourceFile).size;
        const mimeType = inferLiveMediaMimeType(inferredKind, ext);
        const displayName = sanitizeLiveMediaDisplayName(rawOp['displayName'], resolvedFile);
        let stagedPath = importSourceFile;
        try {
          const workingVisual = isPlainRecord(workingBundle['visual'])
            ? workingBundle['visual']
            : {};
          const rawVisualAssets = workingVisual['assets'];
          const existingVisualAssets =
            rawVisualAssets &&
            typeof rawVisualAssets === 'object' &&
            !Array.isArray(rawVisualAssets)
              ? (rawVisualAssets as Record<string, unknown>)
              : {};

          const mintFreshAssetId = (): string => {
            let candidate: string;
            do {
              candidate = `folder-import-${randomBytes(16).toString('hex')}`;
            } while (Object.hasOwn(existingVisualAssets, candidate));
            return candidate;
          };

          let assetId: string | undefined;
          let sha256: string | undefined;
          let byteCount: number | undefined;

          // P3-1: Fast same-size/same-kind candidate check so duplicate re-imports reuse existing assets
          // without re-invoking importLocalFile (and brand-new files still never read on the main thread).
          const hasSameSizeCandidate = Object.values(existingVisualAssets).some((rawAsset) => {
            if (!rawAsset || typeof rawAsset !== 'object' || Array.isArray(rawAsset)) return false;
            const assetRec = rawAsset as Record<string, unknown>;
            return (
              assetRec['bytes'] === effectiveSize &&
              assetRec['kind'] === inferredKind &&
              assetRec['originalIdentity'] === undefined
            );
          });

          let cachedBytesBuf: Buffer | undefined;
          const findReusableExistingAsset = async (): Promise<
            | {
                readonly assetId: string;
                readonly sha256: string;
                readonly bytes: number;
                readonly stagedPath: string;
              }
            | undefined
          > => {
            if (!cachedBytesBuf) {
              cachedBytesBuf = await fsp.readFile(importSourceFile);
            }
            const sourceByteCount = cachedBytesBuf.byteLength;
            if (sourceByteCount < 1) {
              throw new Error(`Media file "${basename(resolvedFile)}" is empty (0 bytes).`);
            }
            const digest = createHash('sha256').update(cachedBytesBuf).digest('hex');
            for (const [existingId, rawAsset] of Object.entries(existingVisualAssets)) {
              if (!rawAsset || typeof rawAsset !== 'object' || Array.isArray(rawAsset)) continue;
              const assetRec = rawAsset as Record<string, unknown>;
              if (
                assetRec['sha256'] === digest &&
                assetRec['bytes'] === sourceByteCount &&
                assetRec['kind'] === inferredKind &&
                assetRec['originalIdentity'] === undefined
              ) {
                const folderAssetBinPath =
                  folderExists && folderRoot
                    ? join(folderRoot, 'assets', `${digest}.bin`)
                    : undefined;
                if (folderAssetBinPath === undefined || existsSync(folderAssetBinPath)) {
                  return {
                    assetId: existingId,
                    sha256: digest,
                    bytes: sourceByteCount,
                    stagedPath: folderAssetBinPath ?? importSourceFile,
                  };
                }
              }
            }
            return undefined;
          };

          if (hasSameSizeCandidate) {
            const reused = await findReusableExistingAsset();
            if (reused) {
              assetId = reused.assetId;
              sha256 = reused.sha256;
              byteCount = reused.bytes;
              stagedPath = reused.stagedPath;
            }
          }

          if (assetId === undefined && folderExists && folderRoot && deps.importLocalFile) {
            // Fast zero-blocking single-pass worker import (S4): no main-thread file read or base64 IPC.
            if (effectiveSize < 1) {
              throw new Error(`Media file "${basename(resolvedFile)}" is empty (0 bytes).`);
            }
            const mintedId = mintFreshAssetId();
            const imported = await deps.importLocalFile({
              projectId,
              expectedRevision: head.revision,
              assetId: mintedId,
              kind: inferredKind,
              displayName,
              mimeType,
              filePath: importSourceFile,
              folderRoot,
            });
            if (
              imported.ok &&
              imported.sha256 &&
              typeof imported.bytes === 'number' &&
              imported.bytes >= 1
            ) {
              assetId = imported.assetId ?? mintedId;
              sha256 = imported.sha256;
              byteCount = imported.bytes;
              stagedPath = imported.stagedPath ?? join(folderRoot, 'assets', `${sha256}.bin`);
            } else if (!deps.stageFolderAsset) {
              throw new Error(
                imported.error ?? `Failed to import "${displayName}" into project folder.`,
              );
            }
          }

          if (assetId === undefined || sha256 === undefined || byteCount === undefined) {
            const bytesBuf = cachedBytesBuf ?? (await fsp.readFile(importSourceFile));
            const sourceByteCount = bytesBuf.byteLength;
            if (sourceByteCount < 1) {
              throw new Error(`Media file "${basename(resolvedFile)}" is empty (0 bytes).`);
            }
            sha256 = createHash('sha256').update(bytesBuf).digest('hex');
            let reusedAssetId: string | undefined;
            for (const [existingId, rawAsset] of Object.entries(existingVisualAssets)) {
              if (!rawAsset || typeof rawAsset !== 'object' || Array.isArray(rawAsset)) continue;
              const assetRec = rawAsset as Record<string, unknown>;
              if (
                assetRec['sha256'] === sha256 &&
                assetRec['bytes'] === sourceByteCount &&
                assetRec['kind'] === inferredKind &&
                assetRec['originalIdentity'] === undefined
              ) {
                reusedAssetId = existingId;
                break;
              }
            }
            const folderAssetBinPath =
              folderExists && folderRoot ? join(folderRoot, 'assets', `${sha256}.bin`) : undefined;
            const canReuseExisting =
              reusedAssetId !== undefined &&
              (folderAssetBinPath === undefined || existsSync(folderAssetBinPath));
            assetId = canReuseExisting ? reusedAssetId! : mintFreshAssetId();
            if (canReuseExisting) {
              if (folderAssetBinPath !== undefined) {
                stagedPath = folderAssetBinPath;
              }
            } else if (folderExists && folderRoot) {
              if (deps.stageFolderAsset) {
                const staged = await deps.stageFolderAsset({
                  projectId,
                  expectedRevision: head.revision,
                  assetId,
                  kind: inferredKind,
                  displayName,
                  mimeType,
                  sha256,
                  bytes: sourceByteCount,
                  filePath: importSourceFile,
                  folderRoot,
                });
                if (!staged.ok) {
                  throw new Error(
                    staged.error ?? `Failed to stage "${displayName}" into project folder.`,
                  );
                }
                stagedPath = staged.stagedPath ?? join(folderRoot, 'assets', `${sha256}.bin`);
              } else {
                stagedPath = stageFolderAssetDirectly({
                  folderRoot,
                  sourcePath: importSourceFile,
                  assetId,
                  kind: inferredKind,
                  displayName,
                  sha256,
                  bytes: sourceByteCount,
                  mimeType,
                });
              }
            }
            byteCount = sourceByteCount;
          }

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
          return {
            assetId,
            kind: inferredKind,
            displayName,
            sha256,
            bytes: byteCount,
            mimeType,
            stagedPath,
            ...(typeof rawOp['durationUs'] === 'number'
              ? { durationUs: Math.trunc(rawOp['durationUs']) }
              : {}),
            ...(typeof rawOp['width'] === 'number' ? { width: Math.trunc(rawOp['width']) } : {}),
            ...(typeof rawOp['height'] === 'number' ? { height: Math.trunc(rawOp['height']) } : {}),
          };
        } finally {
          if (
            tempTranscodePath !== undefined &&
            existsSync(tempTranscodePath) &&
            stagedPath !== tempTranscodePath
          ) {
            try {
              unlinkSync(tempTranscodePath);
            } catch {
              // Ignore temp cleanup failure.
            }
          }
        }
      };

      const seenOpIds = new Set<string>();
      const visualObjectRefs = new Map<string, string>();
      for (let i = 0; i < opList.length; i += 1) {
        const rawOp = opList[i]!;
        const opId = typeof rawOp['id'] === 'string' ? rawOp['id'].trim() : '';
        if (opId.length > 0 && seenOpIds.has(opId)) {
          throw new Error(`operations[${i}]: Duplicate operation id "${opId}" in operations[].`);
        }
        if (Array.isArray(rawOp['dependsOn'])) {
          for (const dep of rawOp['dependsOn']) {
            if (typeof dep !== 'string' || !seenOpIds.has(dep)) {
              throw new Error(
                `operations[${i}]: dependsOn references unknown or forward operation id "${String(dep)}".`,
              );
            }
          }
        }
        let resolvedOp: Record<string, unknown> = rawOp;
        const rawBinding = isPlainRecord(rawOp['binding']) ? rawOp['binding'] : undefined;
        const ownerRef = isPlainRecord(rawBinding?.['ownerRef'])
          ? rawBinding['ownerRef']
          : undefined;
        if (
          ownerRef &&
          ownerRef['kind'] === 'visual-object' &&
          typeof ownerRef['ref'] === 'string'
        ) {
          const mappedOwnerId = visualObjectRefs.get(ownerRef['ref']);
          if (!mappedOwnerId) {
            throw new Error(
              `operations[${i}]: Unresolved binding.ownerRef "${ownerRef['ref']}" in operations[].`,
            );
          }
          const nextBinding: Record<string, unknown> = { ...rawBinding, ownerId: mappedOwnerId };
          delete nextBinding['ownerRef'];
          resolvedOp = { ...rawOp, binding: nextBinding };
        }
        const rawKind = readOperationKind(resolvedOp);
        let importedAsset: LiveImportedAssetMetadata | undefined;
        if (rawKind === 'media.import' || rawKind === 'importMedia') {
          importedAsset = await prepareImportedAsset(resolvedOp);
          anyMediaImported = true;
        }
        const mutated = mutateLiveBundleForOperation(workingBundle, resolvedOp, {
          importedAsset,
          inPlace: true,
          idPrefix: opList.length === 1 ? baseIdPrefix : `${baseIdPrefix}-${i}`,
        });
        const outputRef = isPlainRecord(rawOp['outputRef']) ? rawOp['outputRef'] : undefined;
        if (
          outputRef &&
          outputRef['kind'] === 'visual-object' &&
          typeof outputRef['ref'] === 'string' &&
          typeof mutated.receiptExtras['objectId'] === 'string'
        ) {
          visualObjectRefs.set(outputRef['ref'], mutated.receiptExtras['objectId']);
        }
        if (opId.length > 0) seenOpIds.add(opId);
        results.push({
          index: i,
          operationKind: mutated.operationKind,
          ...mutated.receiptExtras,
        });
      }

      const digestPayload = opList.length === 1 ? opList[0]! : opList;
      const opDigest = createHash('sha256').update(canonicalJson(digestPayload)).digest('hex');
      const committed = await deps.heads.commit({
        projectId,
        requestKey: `live-mcp:${idKey}`,
        expectedRevision: head.revision,
        bundle: workingBundle,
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

      deps.onHeadCommitted?.({
        projectId,
        revision: committed.resultingRevision,
        ...(anyMediaImported ? { mediaImported: true } : {}),
      });
      if (results.length === 1) {
        const first = results[0]!;
        const { index: _ignoredIdx, operationKind, ...firstExtras } = first;
        return {
          ok: true,
          projectId,
          previousRevision: head.revision,
          revision: committed.resultingRevision,
          appliedCount: 1,
          operationKind,
          ...firstExtras,
          results,
        };
      }
      return {
        ok: true,
        projectId,
        previousRevision: head.revision,
        revision: committed.resultingRevision,
        appliedCount: results.length,
        operationKind: 'batch',
        results,
      };
    },
    renderProject: async (args, signal) => {
      if (!deps.runHeadlessRender) {
        throw new Error('Headless live project rendering is not configured in this host.');
      }
      const resolved = await resolveHeadForArgs(args);
      if (!resolved.ok) {
        const activeHint = resolved.activeProjectId
          ? ` Active projectId is "${resolved.activeProjectId}".`
          : '';
        return {
          ok: false,
          code: 'PROJECT_NOT_FOUND',
          ...(resolved.activeProjectId ? { activeProjectId: resolved.activeProjectId } : {}),
          message: `Project "${resolved.requestedProjectId}" has no saved head.${activeHint}`,
        };
      }
      const { projectId } = resolved;
      const folderRoot = deps.resolveProjectFolderRoot?.(projectId);
      if (!folderRoot || !existsSync(folderRoot)) {
        throw new Error(`Project "${projectId}" has no saved .joyproj folder on disk to render.`);
      }
      const rawOut = typeof args['outputPath'] === 'string' ? args['outputPath'].trim() : '';
      const outputPath = validateAndPrepareLiveRenderOutputPath(rawOut, folderRoot);
      const profile: 'encode' | 'master' | 'draft' =
        args['profile'] === 'master' || args['profile'] === 'draft' ? args['profile'] : 'encode';
      const width =
        typeof args['width'] === 'number' && Number.isInteger(args['width']) && args['width'] > 0
          ? args['width']
          : undefined;
      const height =
        typeof args['height'] === 'number' && Number.isInteger(args['height']) && args['height'] > 0
          ? args['height']
          : undefined;
      const fps =
        typeof args['fps'] === 'number' && Number.isFinite(args['fps']) && args['fps'] > 0
          ? args['fps']
          : undefined;
      const rendered = await deps.runHeadlessRender({
        projectId,
        folderRoot,
        outputPath,
        profile,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(fps !== undefined ? { fps } : {}),
        signal,
      });
      return {
        ok: true,
        projectId,
        ...rendered,
      };
    },
    writeHtmlScene: async (args) => {
      const resolved = await resolveHeadForArgs(args);
      if (!resolved.ok) {
        const activeHint = resolved.activeProjectId
          ? ` Active projectId is "${resolved.activeProjectId}" (omit projectId or pass the active UUID/title).`
          : '';
        return {
          ok: false,
          code: 'PROJECT_NOT_FOUND',
          ...(resolved.activeProjectId ? { activeProjectId: resolved.activeProjectId } : {}),
          message: `Project "${resolved.requestedProjectId}" has no saved head.${activeHint}`,
        };
      }
      const { projectId, head } = resolved;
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
      const html = typeof args['html'] === 'string' ? args['html'] : '';
      if (html.trim().length === 0) {
        throw new Error('joy_scene_write_html requires non-empty "html" content.');
      }

      const idKey =
        typeof args['idempotencyKey'] === 'string' && args['idempotencyKey'].trim().length > 0
          ? args['idempotencyKey'].trim()
          : `live-scene-${randomUUID().slice(0, 10)}`;
      const baseIdPrefix =
        idKey.replace(/[^A-Za-z0-9_-]/g, '').slice(-8) || randomUUID().slice(0, 8);
      const sceneId =
        typeof args['sceneId'] === 'string' && args['sceneId'].trim().length > 0
          ? args['sceneId'].trim()
          : `scene-${baseIdPrefix}`;
      const title =
        typeof args['title'] === 'string' && args['title'].trim().length > 0
          ? args['title'].trim()
          : sceneId;

      const baseBundle = head.bundle as Record<string, unknown>;
      const workingBundle = structuredClone(baseBundle) as Record<string, unknown>;
      const visual = isPlainRecord(workingBundle['visual'])
        ? (workingBundle['visual'] as Record<string, unknown>)
        : {};
      const existingVisualObjects = isPlainRecord(visual['visualObjects'])
        ? (visual['visualObjects'] as Record<string, Record<string, unknown>>)
        : {};
      const existingObjectEntry = Object.values(existingVisualObjects).find(
        (obj) => obj['kind'] === 'html-scene' && obj['agentSceneId'] === sceneId,
      );

      let receiptExtras: Record<string, unknown>;
      const shouldPlaceNewClip =
        args['placeOnTimeline'] !== false &&
        (existingObjectEntry === undefined || typeof args['trackId'] === 'string');

      if (shouldPlaceNewClip) {
        const mutated = mutateLiveBundleForOperation(
          workingBundle,
          {
            kind: 'scene.importAndPlace',
            sceneId,
            title,
            html,
            ...(isPlainRecord(args['files']) ? { files: args['files'] } : {}),
            ...(typeof args['trackId'] === 'string' ? { trackId: args['trackId'] } : {}),
            ...(typeof args['startUs'] === 'number' ? { startUs: args['startUs'] } : {}),
            ...(typeof args['durationUs'] === 'number' ? { durationUs: args['durationUs'] } : {}),
            ...(typeof args['transparentBackground'] === 'boolean'
              ? { transparentBackground: args['transparentBackground'] }
              : {}),
          },
          { inPlace: true, idPrefix: baseIdPrefix },
        );
        // Apply explicit width/height/fps overrides if caller supplied them.
        const agentHtmlScenes = isPlainRecord(visual['agentHtmlScenes'])
          ? (visual['agentHtmlScenes'] as Record<string, Record<string, unknown>>)
          : undefined;
        const written = agentHtmlScenes?.[sceneId];
        if (written) {
          if (
            typeof args['width'] === 'number' &&
            Number.isSafeInteger(args['width']) &&
            args['width'] > 0
          ) {
            written['width'] = args['width'];
          }
          if (
            typeof args['height'] === 'number' &&
            Number.isSafeInteger(args['height']) &&
            args['height'] > 0
          ) {
            written['height'] = args['height'];
          }
          if (typeof args['fps'] === 'number' && Number.isFinite(args['fps']) && args['fps'] > 0) {
            written['fps'] = args['fps'];
          }
        }
        receiptExtras = {
          ...mutated.receiptExtras,
          title,
          contentRevision: Number(written?.['contentRevision'] ?? 1),
        };
      } else {
        const inlineFiles: Record<string, string> = { 'index.html': html };
        if (isPlainRecord(args['files'])) {
          for (const [relPath, fileBody] of Object.entries(args['files'])) {
            if (typeof fileBody !== 'string') continue;
            const normalizedRel = relPath.trim().replace(/\\/gu, '/').replace(/^\/+/u, '');
            if (
              normalizedRel.length === 0 ||
              normalizedRel.includes('\0') ||
              normalizedRel.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
            ) {
              throw new Error(
                `Invalid relative sidecar path "${relPath}" in joy_scene_write_html.`,
              );
            }
            inlineFiles[normalizedRel] = fileBody;
          }
        }
        const rootCompId =
          (typeof visual['rootCompositionId'] === 'string'
            ? visual['rootCompositionId']
            : undefined) ?? 'root';
        const visComp = isPlainRecord(visual['compositions'])
          ? ((visual['compositions'] as Record<string, Record<string, unknown>>)[rootCompId] ??
            undefined)
          : undefined;
        const agentHtmlScenes = ((visual['agentHtmlScenes'] as
          Record<string, Record<string, unknown>> | undefined) ?? {}) as Record<
          string,
          Record<string, unknown>
        >;
        const priorScene = agentHtmlScenes[sceneId];
        const compFrameRate = isPlainRecord(visComp?.['frameRate'])
          ? Number(visComp!['frameRate']['num']) /
            Math.max(1, Number(visComp!['frameRate']['den'] ?? 1))
          : undefined;
        const resolvedTitle =
          typeof args['title'] === 'string' && args['title'].trim().length > 0
            ? args['title'].trim()
            : typeof priorScene?.['title'] === 'string' && priorScene['title'].trim().length > 0
              ? priorScene['title']
              : title;
        const compWidth =
          typeof args['width'] === 'number' &&
          Number.isSafeInteger(args['width']) &&
          args['width'] > 0
            ? args['width']
            : typeof priorScene?.['width'] === 'number' && priorScene['width'] > 0
              ? priorScene['width']
              : typeof visComp?.['width'] === 'number' && visComp['width'] > 0
                ? visComp['width']
                : 1920;
        const compHeight =
          typeof args['height'] === 'number' &&
          Number.isSafeInteger(args['height']) &&
          args['height'] > 0
            ? args['height']
            : typeof priorScene?.['height'] === 'number' && priorScene['height'] > 0
              ? priorScene['height']
              : typeof visComp?.['height'] === 'number' && visComp['height'] > 0
                ? visComp['height']
                : 1080;
        const compDurationUs =
          typeof args['durationUs'] === 'number' &&
          Number.isSafeInteger(args['durationUs']) &&
          args['durationUs'] > 0
            ? args['durationUs']
            : typeof priorScene?.['durationUs'] === 'number' && priorScene['durationUs'] > 0
              ? priorScene['durationUs']
              : typeof visComp?.['durationUs'] === 'number' && visComp['durationUs'] > 0
                ? visComp['durationUs']
                : 5_000_000;
        const fps =
          typeof args['fps'] === 'number' && Number.isFinite(args['fps']) && args['fps'] > 0
            ? args['fps']
            : typeof priorScene?.['fps'] === 'number' && priorScene['fps'] > 0
              ? priorScene['fps']
              : compFrameRate !== undefined && Number.isFinite(compFrameRate) && compFrameRate > 0
                ? compFrameRate
                : 30;
        const resolvedTransparent =
          typeof args['transparentBackground'] === 'boolean'
            ? args['transparentBackground']
            : typeof priorScene?.['transparentBackground'] === 'boolean'
              ? priorScene['transparentBackground']
              : true;
        const priorRev = Number(priorScene?.['contentRevision'] ?? 0);
        const contentRevision = Number.isSafeInteger(priorRev) && priorRev > 0 ? priorRev + 1 : 1;
        const nowIso = new Date().toISOString();
        agentHtmlScenes[sceneId] = {
          id: sceneId,
          title: resolvedTitle,
          runtime: 'openfilm-0.1',
          entryPath: 'index.html',
          inlineFiles,
          width: compWidth,
          height: compHeight,
          fps,
          durationUs: compDurationUs,
          transparentBackground: resolvedTransparent,
          contentRevision,
          updatedAtIso: nowIso,
        };
        visual['agentHtmlScenes'] = agentHtmlScenes;
        visual['updatedAt'] = nowIso;
        workingBundle['visual'] = visual;
        receiptExtras = {
          sceneId,
          title: resolvedTitle,
          contentRevision,
          ...(typeof existingObjectEntry?.['id'] === 'string'
            ? { objectId: existingObjectEntry['id'] }
            : {}),
        };
      }

      const htmlHash = createHash('sha256').update(html, 'utf8').digest('hex');
      const filesHash = isPlainRecord(args['files'])
        ? createHash('sha256').update(canonicalJson(args['files'])).digest('hex')
        : undefined;
      const opDigest = createHash('sha256')
        .update(
          canonicalJson({
            tool: 'joy_scene_write_html',
            sceneId,
            title,
            htmlHash,
            ...(filesHash === undefined ? {} : { filesHash }),
            trackId: args['trackId'],
            startUs: args['startUs'],
            durationUs: args['durationUs'],
            width: args['width'],
            height: args['height'],
            fps: args['fps'],
            transparentBackground: args['transparentBackground'],
            placeOnTimeline: args['placeOnTimeline'],
          }),
        )
        .digest('hex');
      const committed = await deps.heads.commit({
        projectId,
        requestKey: `live-mcp-scene:${idKey}`,
        expectedRevision: head.revision,
        bundle: workingBundle,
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

      deps.onHeadCommitted?.({
        projectId,
        revision: committed.resultingRevision,
      });
      return {
        ok: true,
        projectId,
        previousRevision: head.revision,
        revision: committed.resultingRevision,
        operationKind: 'joy_scene_write_html',
        ...receiptExtras,
      };
    },
    undoEdit: async (args) => {
      const resolved = await resolveHeadForArgs(args);
      if (!resolved.ok) {
        const activeHint = resolved.activeProjectId
          ? ` Active projectId is "${resolved.activeProjectId}".`
          : '';
        return {
          ok: false,
          code: 'PROJECT_NOT_FOUND',
          ...(resolved.activeProjectId ? { activeProjectId: resolved.activeProjectId } : {}),
          message: `Project "${resolved.requestedProjectId}" not found.${activeHint}`,
        };
      }
      const { projectId, head } = resolved;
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
      const restored = await deps.heads.commit({
        projectId,
        requestKey: `live-mcp-undo:${randomUUID().slice(0, 10)}`,
        expectedRevision: head.revision,
        bundle: top.baseBundle,
        policyDigest: 'joy-live-mcp-undo-v1',
        operationDigest: createHash('sha256').update(`undo:${head.revision}`).digest('hex'),
      });
      stack.pop();
      // BUG-P14-JC-06: Committing the undo creates a new head revision (`restored.resultingRevision`).
      // Re-anchor the previous undo entry whose `appliedRevision` matched `top.baseRevision` onto
      // `restored.resultingRevision` so sequential `joy_undo` calls cleanly unwind earlier live MCP edits.
      const previousEntry = stack[stack.length - 1];
      if (previousEntry && previousEntry.appliedRevision === top.baseRevision) {
        stack[stack.length - 1] = {
          ...previousEntry,
          appliedRevision: restored.resultingRevision,
        };
      }
      deps.onHeadCommitted?.({ projectId, revision: restored.resultingRevision });
      return {
        ok: true,
        projectId,
        undoneRevision: head.revision,
        restoredBaseRevision: top.baseRevision,
        revision: restored.resultingRevision,
        remainingUndoDepth: stack.length,
      };
    },
  };
}
