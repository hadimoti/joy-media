import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type { AcpAgentId, JoyAgentErrorCode } from '@joy-media/joy-agent-engine';
import {
  JOY_CODE_STREAM_VERSION,
  parseJoyCodeStreamEvent,
  type JoyCodeStreamEvent,
  type JoyCodeStreamIdentity,
} from '@joy-media/joy-agent-engine/desktop-stream';
import type {
  AcpCancelRequest,
  AcpInstalledAgentInfo,
  AcpPermissionResolutionRequest,
  AcpPointedContextRef,
  AcpSessionPromptRequest,
  AcpSteerRequest,
} from '../../ipc.js';
import {
  AcpBindingError,
  canonicalizeAcpModelId,
  isSyntheticOrInvalidUpstreamSessionId,
  toAcpBindingPublicSummary,
  type AcpAdapterKind,
  type AcpBindingPublicSummary,
  type AcpBindingStore,
  type AcpBindingValidationErrorCode,
  type AcpContinuationMode,
  type AcpConversationBindingScope,
} from '../../store/acp-bindings.js';
import type {
  JoyLiveMcpBridge,
  LiveEditorStagedProposal,
  LiveProposalApprovalVerdict,
} from './joy-live-mcp-bridge.js';
import {
  AgentSession,
  agentStatus,
  isAgentId,
  listAgents as discoverVendorAgents,
  openAgentSignIn,
  readClaudeProxyConfig,
  resolveAgentCli,
  stopTree,
  tryResolveAdapterScript,
  type AcpConfigOption,
  type AcpSpawnOverride,
  type ExternalAcpAgentId,
} from './vendor/openfilm/agents.js';
import { OWN_AGENT_IDS } from './vendor/openfilm/agent-definitions.js';
import {
  CliStreamSession,
  isCliStreamAgentId,
  type CliStreamSpawnAuditInfo,
} from './cli-stream-adapter.js';
import type { AcpDailiesBroker, AcpDailyFrameEvent } from './acp-dailies-broker.js';
import type { AcpExportReceipt } from './verified-export-registry.js';

export type { AcpDailyFrameEvent, AcpDailySourceKind } from './acp-dailies-broker.js';
export type { AcpExportReceipt } from './verified-export-registry.js';

export type {
  AcpAdapterKind,
  AcpBindingPublicSummary,
  AcpBindingStatus,
  AcpBindingStore,
  AcpContinuationMode,
  AcpConversationBindingScope,
} from '../../store/acp-bindings.js';

export interface AcpAgentRemoteCapability {
  readonly agentId: AcpAgentId;
  readonly adapterKind: AcpAdapterKind;
  readonly supportsRemotePlanOnly: boolean;
  readonly exactResumeSupported: boolean;
  readonly historyContinuationSupported: boolean;
  readonly toolRestrictionMechanism:
    'cli-empty-tools-and-strict-mcp' | 'acp-verified-replies-only' | 'none';
  readonly reason: string;
}

export interface AcpBindingInspectionRequest {
  readonly profileId: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly agentId: AcpAgentId;
  readonly modelId?: string | undefined;
  readonly effort?: string | undefined;
  readonly joyCodeIndexRevision?: string | undefined;
  readonly configGeneration?: number | undefined;
}

export interface AcpBindingInspectionResult {
  readonly agentId: AcpAgentId;
  readonly adapterKind: AcpAdapterKind;
  readonly capability: AcpAgentRemoteCapability;
  readonly availableMode: 'exact' | 'history' | 'unavailable';
  readonly exactAvailable: boolean;
  readonly historyAvailable: boolean;
  readonly binding?: AcpBindingPublicSummary | undefined;
  readonly modelId?: string | undefined;
  readonly effort?: string | undefined;
  readonly configGeneration?: number | undefined;
  readonly reason: string;
}

export type AcpRemoteErrorCode =
  | 'REMOTE_UNSUPPORTED'
  | 'AGENT_NOT_INSTALLED'
  | 'AGENT_NOT_AUTHENTICATED'
  | 'BINDING_NOT_FOUND'
  | 'BINDING_QUARANTINED'
  | 'BINDING_REVOKED'
  | 'BINDING_COLLISION'
  | 'PROJECT_MISMATCH'
  | 'AGENT_MISMATCH'
  | 'MODEL_MISMATCH'
  | 'STALE_GENERATION'
  | 'EXACT_RESUME_UNSUPPORTED'
  | 'EXACT_RESUME_FAILED'
  | 'EXACT_RESUME_MISMATCH'
  | 'REMOTE_POLICY_VIOLATION'
  | 'CONCURRENT_SESSION_BUSY'
  | 'EMPTY_ANSWER'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'EXECUTION_FAILED';

export interface AcpRemotePromptRequest {
  readonly remoteRunId: string;
  /** Optional parent coding-run ID when executing a multi-step child prompt (`${parent}_sN`). */
  readonly parentRemoteRunId?: string | undefined;
  readonly requestId: string;
  readonly profileId: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly agentId: AcpAgentId;
  readonly adapterKind: AcpAdapterKind;
  readonly modelId: string;
  readonly effort?: string | undefined;
  readonly continuationMode: AcpContinuationMode;
  readonly bindingRefId?: string | undefined;
  readonly expectedBindingRevision?: number | undefined;
  readonly expectedConfigGeneration?: number | undefined;
  readonly joyCodeIndexRevision?: string | undefined;
  readonly promptText: string;
  readonly historyContextText?: string | undefined;
  readonly remoteSystemPromptOverride?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
}

export interface AcpRemotePromptResult {
  readonly ok: boolean;
  readonly replyText?: string | undefined;
  readonly stopReason?: 'end_turn' | 'cancelled' | 'failed' | undefined;
  readonly errorCode?: AcpRemoteErrorCode | undefined;
  readonly error?: string | undefined;
  readonly bindingRefId?: string | undefined;
  readonly bindingRevision?: number | undefined;
  readonly continuationMode?: AcpContinuationMode | undefined;
  readonly modelId?: string | undefined;
  readonly upstreamStarted: boolean;
  readonly usageKnown: false;
}

export interface AcpRemoteCancelRequest {
  readonly remoteRunId: string;
  readonly requestId?: string | undefined;
  readonly conversationId?: string | undefined;
}

export interface JoyAcpPlanStep {
  readonly id: string;
  readonly title: string;
  readonly status: 'pending' | 'in_progress' | 'done' | 'failed';
}

export interface AcpToolCallRecord {
  readonly callId: string;
  readonly title: string;
  readonly kind: string;
  readonly status: 'pending' | 'in_progress' | 'completed' | 'failed';
  readonly input?: unknown;
  readonly output?: unknown;
  readonly locations?: readonly unknown[] | undefined;
}

export type AcpBridgeUiEvent =
  | {
      readonly kind: 'update_plan_steps';
      readonly conversationId: string;
      readonly requestId: string;
      readonly steps: readonly JoyAcpPlanStep[];
    }
  | {
      readonly kind: 'tool-call';
      readonly conversationId: string;
      readonly requestId: string;
      readonly toolCall: AcpToolCallRecord;
    }
  | {
      readonly kind: 'tool-call-update';
      readonly conversationId: string;
      readonly requestId: string;
      readonly toolCall: AcpToolCallRecord;
    }
  | {
      readonly kind: 'permission-request';
      readonly conversationId: string;
      readonly requestId: string;
      readonly permissionId: string;
      readonly callId: string;
      readonly title: string;
      readonly toolKind: string;
      readonly toolName?: string | undefined;
      readonly summary?: string | undefined;
      readonly destructive?: boolean | undefined;
      readonly arguments?: unknown;
      readonly options: ReadonlyArray<{
        readonly optionId: string;
        readonly name: string;
        readonly kind: string;
      }>;
    }
  | {
      readonly kind: 'permissions-cleared';
      readonly conversationId: string;
      readonly requestId: string;
    }
  | {
      readonly kind: 'protected-file-rejected';
      readonly conversationId: string;
      readonly requestId: string;
      readonly target: string;
      readonly reason: string;
    }
  | {
      readonly kind: 'session-info';
      readonly conversationId: string;
      readonly agentId: AcpAgentId;
      readonly sessionId: string;
      readonly steering: boolean;
      readonly configOptions: readonly AcpConfigOption[] | null;
    }
  | {
      readonly kind: 'live-project-head-updated';
      readonly projectId: string;
      readonly revision: string;
    }
  | AcpDailyFrameEvent
  | {
      readonly kind: 'export-completed';
      readonly conversationId: string;
      readonly requestId: string;
      readonly exportReceipt: AcpExportReceipt;
    };

export interface AcpPromptStreamSink {
  readonly identity?: Partial<JoyCodeStreamIdentity> | undefined;
  readonly bindingScope?: AcpConversationBindingScope | undefined;
  readonly publishStreamEvent: (event: JoyCodeStreamEvent) => void;
  readonly publishUiEvent?: ((event: AcpBridgeUiEvent) => void) | undefined;
}

export interface JoyAcpBridgeOptions {
  readonly cwd: () => string;
  /** Optional explicit project-authorized workspace root resolver (preferred over default cwd). */
  readonly resolveWorkspaceCwd?:
    | ((scope: {
        readonly profileId: string;
        readonly catalogProjectId: string;
        readonly timelineProjectId: string;
      }) => string | undefined)
    | undefined;
  readonly liveMcpBridge?: (() => JoyLiveMcpBridge | undefined) | undefined;
  readonly dailiesBroker?: AcpDailiesBroker | undefined;
  readonly acpBindings?: AcpBindingStore | undefined;
  readonly profileId?: (() => string) | undefined;
  readonly systemGuidance?: string | undefined;
  readonly appHomes?: readonly string[] | undefined;
  readonly projectDirs?: (() => readonly string[]) | undefined;
  /** Optional custom launcher factory (primarily for tests or custom stdio ACP adapters). */
  readonly resolveSpawnOverride?:
    ((agentId: ExternalAcpAgentId) => AcpSpawnOverride | undefined) | undefined;
  /** Optional allowlisted CLI path override (primarily for isolated offline tests). */
  readonly resolveCliPath?:
    ((agentId: ExternalAcpAgentId) => string | null | undefined) | undefined;
  /** Optional remote capability override (primarily for testing verified native ACP peers). */
  readonly resolveRemoteCapability?:
    ((agentId: ExternalAcpAgentId) => AcpAgentRemoteCapability | undefined) | undefined;
  /** Optional auth readiness override (primarily for isolated offline tests). */
  readonly checkAgentAuth?:
    ((agentId: ExternalAcpAgentId) => Promise<boolean> | boolean) | undefined;
  /** Optional non-secret spawn audit observer for verification tests. */
  readonly onRemoteSpawnAudit?: ((info: CliStreamSpawnAuditInfo) => void) | undefined;
  readonly listAgentsOptions?:
    | {
        readonly pathDirs?: readonly string[] | undefined;
        readonly home?: string | undefined;
        readonly checkAuth?: boolean | undefined;
      }
    | undefined;
}

export interface JoyAcpBridge {
  listAgents(options?: {
    readonly forceRefresh?: boolean | undefined;
  }): Promise<readonly AcpInstalledAgentInfo[]>;
  signIn(agentId: AcpAgentId): Promise<{ readonly ok: boolean; readonly error?: string }>;
  prompt(
    request: AcpSessionPromptRequest,
    sink: AcpPromptStreamSink,
  ): Promise<{ readonly accepted: boolean; readonly stopReason?: string; readonly error?: string }>;
  steer(request: AcpSteerRequest): Promise<{ readonly steered: boolean }>;
  cancel(request: AcpCancelRequest): Promise<void>;
  resolvePermission(request: AcpPermissionResolutionRequest): Promise<void>;
  setAutoApprove?(conversationId: string, enabled: boolean): void;
  requestLiveProposalApproval(
    proposal: LiveEditorStagedProposal,
    signal: AbortSignal,
  ): Promise<LiveProposalApprovalVerdict>;
  getRemoteCapability(agentId: AcpAgentId): AcpAgentRemoteCapability;
  listRemoteCapabilities(): readonly AcpAgentRemoteCapability[];
  inspectConversationBinding(
    request: AcpBindingInspectionRequest,
  ): Promise<AcpBindingInspectionResult>;
  runRemotePlanOnlyPrompt(request: AcpRemotePromptRequest): Promise<AcpRemotePromptResult>;
  cancelRemotePrompt(request: AcpRemoteCancelRequest): Promise<{ readonly cancelled: boolean }>;
  emitExportCompleted?(
    exportReceipt: AcpExportReceipt,
    scope?: { readonly projectId?: string | undefined },
  ): boolean;
  getActiveTurnScope?(targetProjectId?: string):
    | {
        readonly conversationId: string;
        readonly requestId: string;
        readonly catalogProjectId?: string | undefined;
        readonly timelineProjectId?: string | undefined;
        readonly sessionId?: string | undefined;
      }
    | undefined;
  cancelAllActiveTurns(): void;
  dispose(): void;
}

/**
 * Audited remote replies-only capability matrix for installed ACP agents (2026-12-21).
 * Every adapter fails closed unless its zero-tool, closed-MCP, and resume boundaries are verified.
 */
const AUDITED_REMOTE_CAPABILITIES: Readonly<
  Partial<Record<ExternalAcpAgentId, AcpAgentRemoteCapability>>
> = Object.freeze({
  qwen: {
    agentId: 'qwen',
    adapterKind: 'cli-stream-json',
    supportsRemotePlanOnly: true,
    exactResumeSupported: true,
    historyContinuationSupported: true,
    toolRestrictionMechanism: 'cli-empty-tools-and-strict-mcp',
    reason:
      'Qwen Code CLI enforces replies-only execution via --tools "", --permission-mode dont_ask, --strict-mcp-config with an empty MCP config, isolated --setting-sources/--settings, and fail-closed --resume.',
  },
  antigravity: {
    agentId: 'antigravity',
    adapterKind: 'acp-stdio',
    supportsRemotePlanOnly: false,
    exactResumeSupported: false,
    historyContinuationSupported: false,
    toolRestrictionMechanism: 'none',
    reason:
      'Google Antigravity ACP (`agy acp`) does not expose a verified zero-tool replies-only enforcement flag; remote Telegram continuation is unavailable.',
  },
  grok: {
    agentId: 'grok',
    adapterKind: 'acp-stdio',
    supportsRemotePlanOnly: false,
    exactResumeSupported: false,
    historyContinuationSupported: false,
    toolRestrictionMechanism: 'none',
    reason:
      'Grok Build ACP (`grok agent stdio`) has no verified zero-tool replies-only flag or closed-MCP boundary; remote Telegram continuation is unavailable.',
  },
  kilo: {
    agentId: 'kilo',
    adapterKind: 'acp-stdio',
    supportsRemotePlanOnly: false,
    exactResumeSupported: false,
    historyContinuationSupported: false,
    toolRestrictionMechanism: 'none',
    reason:
      'Kilo Code ACP (`kilo acp`) exposes no built-in tool restriction or closed-MCP flag for replies-only execution; remote Telegram continuation is unavailable.',
  },
  cursor: {
    agentId: 'cursor',
    adapterKind: 'acp-stdio',
    supportsRemotePlanOnly: false,
    exactResumeSupported: false,
    historyContinuationSupported: false,
    toolRestrictionMechanism: 'none',
    reason:
      'Cursor CLI read-only modes still allow local inspection tools and lack a verified zero-tool closed-MCP ACP boundary; remote Telegram continuation is unavailable.',
  },
  deepseek: {
    agentId: 'deepseek',
    adapterKind: 'acp-stdio',
    supportsRemotePlanOnly: false,
    exactResumeSupported: false,
    historyContinuationSupported: false,
    toolRestrictionMechanism: 'none',
    reason:
      'DeepSeek Harness ACP (`dsh --profile acp`) does not provide a verified zero-tool replies-only mode; remote Telegram continuation is unavailable.',
  },
  hermes: {
    agentId: 'hermes',
    adapterKind: 'acp-stdio',
    supportsRemotePlanOnly: false,
    exactResumeSupported: false,
    historyContinuationSupported: false,
    toolRestrictionMechanism: 'none',
    reason:
      'Hermes Agent ACP does not provide a verified agent-side zero-tool replies-only boundary (read-only audit); remote Telegram continuation is unavailable.',
  },
  'mistral-vibe': {
    agentId: 'mistral-vibe',
    adapterKind: 'acp-stdio',
    supportsRemotePlanOnly: false,
    exactResumeSupported: false,
    historyContinuationSupported: false,
    toolRestrictionMechanism: 'none',
    reason:
      'Mistral Vibe ACP (`vibe-acp`) exposes no tool-restriction or closed-MCP flags for replies-only execution; remote Telegram continuation is unavailable.',
  },
});

export function getDefaultRemoteCapability(agentId: AcpAgentId): AcpAgentRemoteCapability {
  if (isAgentId(agentId)) {
    const audited = AUDITED_REMOTE_CAPABILITIES[agentId];
    if (audited) return audited;
    const adapterKind: AcpAdapterKind =
      isCliStreamAgentId(agentId) &&
      (agentId === 'qwen' ||
        (agentId === 'claude' &&
          tryResolveAdapterScript('@agentclientprotocol/claude-agent-acp') === null) ||
        (agentId === 'codex' && tryResolveAdapterScript('@agentclientprotocol/codex-acp') === null))
        ? 'cli-stream-json'
        : 'acp-stdio';
    return {
      agentId,
      adapterKind,
      supportsRemotePlanOnly: false,
      exactResumeSupported: false,
      historyContinuationSupported: false,
      toolRestrictionMechanism: 'none',
      reason: `${agentId} does not have a verified zero-tool replies-only remote execution boundary; remote Telegram continuation is unavailable.`,
    };
  }
  return {
    agentId,
    adapterKind: 'acp-stdio',
    supportsRemotePlanOnly: false,
    exactResumeSupported: false,
    historyContinuationSupported: false,
    toolRestrictionMechanism: 'none',
    reason: 'Unsupported ACP agent.',
  };
}

// Static advice only. Specific tasks take precedence over a general format hint.
// Keep this independent of tool grants, the session prompt and model selection.
const ACP_CRAFT_HINTS = [
  [
    /\b(?:creative\s+(?:brief|direction)|project\s+brief|storyboard)\b|بریف\s*خلاقانه|طرح\s*اولیه/iu,
    'Brief: identify audience, one visible change and its proof shot. Separate supplied facts from assumptions. Mark missing footage and unverified checks.',
  ],
  [
    /\b(?:3d\s+(?:scene|reveal|product|camera|model|object|animation|reel|shot|title)|saved\s+scene|glb|gltf|folding\s+lamp|playbackmode|cam-side|animation\s+take)\b|سه\s*بعدی/iu,
    '3D staging: inspect saved hierarchy, cameras, takes and shared uses. Check silhouette and pivots at the tightest crop without labels. Use playbackMode "clamp" to finish and hold ("hold" freezes start, "loop" repeats). Avoid flat warps.',
  ],
  [
    /\b(?:titles?|headlines?|lower[\s-]?thirds?|end\s+slate|subtitles?|captions?|typography|kinetic\s+type)\b|زیرنویس|کپشن|تیتر|عنوان|تایپوگرافی/iu,
    'Type: preserve locked words and timing. Check glyph edges, contrast and subject clearance in the target crop through exit. Reflow whole phrases before shrinking.',
  ],
  [
    /\b(?:sound\s+(?:design|effects?)|sfx|ambience|room\s+tone|audio\s+mix|duck(?:ing)?|music|soundtrack|foley|[jl]-cuts?)\b|صداگذاری|افکت\s*صوتی|میکس\s*صدا|موسیقی/iu,
    'Sound: follow verified beats. Sync the audible attack to contact, compensating for lead-in. Protect speech and the tail. Report measured levels and listening separately.',
  ],
  [
    /\b(?:keyframes?|motion\s+graphics?|transitions?|dissolve|wipe|fade\s+(?:in|out|to)|kinetic\s+type)\b|موشن|کی\s*فریم|ترنزیشن|فید/iu,
    'Motion: track a visible edge across the junction. Play at speed, then step entry, peak overlap and exit. Check handles, clipped words and one-frame jumps.',
  ],
  [
    /\b(?:rough\s+cut|tighten\s+(?:the\s+)?speech|remove\s+silence|talking[\s-]head|pause\s+trim)\b|تدوین\s*اولیه|حذف\s*مکث/iu,
    'Speech: preserve negations, qualifiers and meaningful pauses. Check source intervals and listen across both sides of each join for lost syllables.',
  ],
  [
    /\b(?:voiceover|opening\s+(?:line|hook)|video\s+script|storytelling|copywriting)\b|نریشن|سناریو|قلاب/iu,
    'Writing: tie the opening line to a payoff in the footage. Keep claims sourced and read the words against the available shot time.',
  ],
  [
    /\b(?:reels?|shorts|short[- ](?:form|video|film|clip)|(?:youtube|a|the|this) short(?=$|[.!?,])|tiktok|vertical (?:video|edit|promo|ad|format)|9:16)\b|ریلز|شورت|ویدیوی\s*عمودی/iu,
    'Short form: check the opening, change and final hold muted at phone size. Check a requested cover in the full frame and target crop. Distinguish preview from decoded export.',
  ],
] as const;
const ACP_EXPLICIT_FA_RE =
  /(?:\b(?:in\s+(?:persian|farsi)|(?:casual|formal|conversational|natural|short|playful)?\s*(?:persian|farsi)\s+(?:title|titles|headline|headlines|caption|captions|subtitle|subtitles|copy|text|lower[\s-]?third|opening|hook|script|line|card|brief|output|version)|write\s+(?:a\s+|an\s+)?(?:\w+\s+)?(?:persian|farsi)|translate\s+(?:to|into)\s+(?:persian|farsi))\b|به\s*فارسی(?:\s+\S+){0,6}\s*(?:بنویس|ترجمه\s*کن|بگو|بزن|بساز|درست\s*کن|بذار|بگذار|اضافه\s*کن|اصلاح\s*کن|بهبود\s*بده|تغییر\s*بده|ویرایش\s*کن|طراحی\s*کن)|(?:تیتر|عنوان|زیرنویس|متن|شروع|قلاب|کپشن|بریف)(?:\s+\S+){0,4}\s*به\s*فارسی|فارسی\s*(?:بنویس|ترجمه\s*کن|بگو|بزن|بساز|درست\s*کن|بذار|بگذار|اضافه\s*کن|اصلاح\s*کن)|(?:تیتر|عنوان|زیرنویس|متن|شروع|قلاب|کپشن)\s+فارسی(?:\s+\S+){0,6}\s*(?:بنویس|بساز|اضافه\s*کن|درست\s*کن|طراحی\s*کن|بذار|بگذار|اصلاح\s*کن|بهبود\s*بده|تغییر\s*بده|ویرایش\s*کن|بگو)|(?:تیتر|عنوان|زیرنویس|کپشن)\s*فارسی|با\s*لحن\s*فارسی)/iu;
const ACP_NEGATED_TRANSLATION_RE =
  /(?:\b(?:don'?t|do\s+not|never|without|no)\s+(?:translate|rewrite|change|alter|modify)\b|ترجمه\s*(?:نکن|نش(?:ود|ه)|ننما)|بدون\s*ترجمه)/iu;

function normalizeAcpIntentCopy(text: string): string {
  return text
    .replace(/\u0643/gu, '\u06a9')
    .replace(/[\u064a\u0649]/gu, '\u06cc')
    .replace(/\u200c/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Build an intentional, read-only per-turn ACP creative guidance block when the
 * prompt activates creative/editing domains. Returns `undefined` on plain/trim
 * prompts so non-creative turns carry zero extra noise.
 */
export function buildAcpPerTurnSkillBlock(
  promptText: string,
  options?: { readonly hasLiveHeader?: boolean | undefined },
): string | undefined {
  // A quoted title, filename or example is content, never a request for another skill.
  const intent = normalizeAcpIntentCopy(
    promptText.replace(/"[^"\n]*"|“[^”\n]*”|«[^»\n]*»|`[^`\n]*`/gu, ' '),
  );
  if (!intent) return undefined;
  if (
    /^(?:please )?(?:trim|inspect|list)\b/iu.test(intent) &&
    !/\b(?:and|then|also)\b|[,.!?]\s+\S/iu.test(intent)
  ) {
    return undefined;
  }
  if (
    /\b(?:css|html|javascript|typescript|source code)\b/iu.test(intent) &&
    !/\b(?:clip|video|timeline|footage|scene)\b/iu.test(intent)
  ) {
    return undefined;
  }

  const craft = ACP_CRAFT_HINTS.filter(([trigger]) => trigger.test(intent)).slice(0, 2);
  if (craft.length === 0) return undefined;
  // A constraint on one track must not turn a mixed request into a read-only task.
  const advisoryOnly =
    /\b(?:brief|plan|script|review|storyboard)[- ]only\b|\b(?:no edits?|(?:do not|don't) edit)(?=$|[.!?,])|فقط\s*(?:طرح|بریف|سناریو)|ویرایش\s*نکن$/iu.test(
      intent,
    );
  const hints: string[] = [];
  if (advisoryOnly) {
    hints.push('Leave the project unchanged. Describe proposed checks as pending.');
  } else {
    if (!options?.hasLiveHeader) hints.push('Use joy_project_inspect before editing.');
    hints.push('Batch multi-step timeline edits into ONE joy_edit operations:[...] call.');
  }
  hints.push(
    'Default new copy/design to English unless another language is requested. Preserve the language of existing copy.',
    ...craft.map(([, hint]) => hint),
  );
  if (!ACP_NEGATED_TRANSLATION_RE.test(intent) && ACP_EXPLICIT_FA_RE.test(intent)) {
    hints.push(
      'Persian/RTL (opt-in): use natural Iranian Persian with Persian ک/ی, literal U+200C half-spaces, per-region direction (never flip app shell), zero tracking on joined script, and isolate mixed Latin tokens verbatim.',
    );
  }
  return `[JOY Creative Skill Context (read-only; cannot expand MCP permissions)]\n${hints.join(' ')}\n\n`;
}

const DEFAULT_SYSTEM_GUIDANCE =
  'You are assisting inside JOY Media Desktop. Never edit .joyproj or .sqlite* files directly on disk; use the joy-media-live MCP tools (joy_project_inspect, joy_edit, joy_render, joy_undo, joy_scene_write_html, joy_scene_inspect_frame) so edits stay transactional and undoable. Batch multi-step timeline edits into a single joy_edit call via operations:[...] (1..32 ops) and use joy_render to export MP4 directly. Long renders or frame captures must either finish synchronously within the turn or be spawned fully detached with redirected stdio so they survive turn boundaries.';

const STREAM_COALESCE_FLUSH_MS = 32;
const STREAM_COALESCE_MAX_CHARS = 4096;
const LIST_AGENTS_CACHE_TTL_MS = 120_000;

const MAX_STREAM_PART_UTF8_BYTES = 8000;
const DEFAULT_REMOTE_MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_REMOTE_TIMEOUT_MS = 180_000;
const DEFAULT_PROFILE_ID = 'default';

function sanitizeStreamId(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120);
  if (cleaned.length > 0 && /^[A-Za-z0-9]/.test(cleaned)) return cleaned;
  return `${fallback}-${cleaned}`.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120);
}

function sanitizeStreamCallId(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 120);
  return cleaned.length > 0 ? cleaned : fallback;
}

function normalizeModelSlug(agentId: AcpAgentId, raw: string): string {
  return canonicalizeAcpModelId(agentId, raw).toLowerCase();
}

function sanitizeRemoteErrorMessage(raw: string): string {
  const cleaned = raw
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, '[path]')
    .replace(/\/(?:Users|home|tmp|var|etc|opt|mnt)\/[^\s"'`]+/g, '[path]')
    .replace(/\b(?:sk-|ghp_|xai-|Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 240) || 'Remote ACP execution failed.';
}

function mapBindingValidationCodeToRemoteError(
  code: AcpBindingValidationErrorCode,
): AcpRemoteErrorCode {
  switch (code) {
    case 'BINDING_NOT_FOUND':
      return 'BINDING_NOT_FOUND';
    case 'BINDING_QUARANTINED':
      return 'BINDING_QUARANTINED';
    case 'BINDING_REVOKED':
      return 'BINDING_REVOKED';
    case 'BINDING_COLLISION':
      return 'BINDING_COLLISION';
    case 'PROJECT_MISMATCH':
    case 'SESSION_MISMATCH':
      return 'PROJECT_MISMATCH';
    case 'AGENT_MISMATCH':
    case 'ADAPTER_MISMATCH':
      return 'AGENT_MISMATCH';
    case 'MODEL_MISMATCH':
    case 'EFFORT_MISMATCH':
      return 'MODEL_MISMATCH';
    case 'STALE_GENERATION':
    case 'STALE_REVISION':
      return 'STALE_GENERATION';
    default:
      return 'EXACT_RESUME_FAILED';
  }
}

function splitUtf8Chunks(text: string, maxBytes = MAX_STREAM_PART_UTF8_BYTES): string[] {
  if (text.length === 0) return [];
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= maxBytes) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + Math.floor(maxBytes / 2));
    while (end < text.length && encoder.encode(text.slice(start, end + 1)).length <= maxBytes) {
      end += 1;
    }
    if (end === start) end = start + 1;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

/**
 * Maps ACP `plan` notification entries (`{ content, status, priority }`) onto JOY Media's
 * `update_plan_steps` `JoyAgentPlanStep[]` contract (`pending | in_progress | done | failed`).
 */
export function mapAcpPlanToJoySteps(entries: unknown): JoyAcpPlanStep[] {
  if (!Array.isArray(entries)) return [];
  const steps: JoyAcpPlanStep[] = [];
  for (let i = 0; i < entries.length && steps.length < 12; i += 1) {
    const raw = entries[i] as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== 'object') continue;
    const rawTitle =
      typeof raw['content'] === 'string'
        ? raw['content']
        : typeof raw['title'] === 'string'
          ? raw['title']
          : '';
    const title = rawTitle.trim().slice(0, 90);
    if (title.length === 0) continue;
    const rawStatus = String(raw['status'] ?? 'pending').toLowerCase();
    const status: JoyAcpPlanStep['status'] =
      rawStatus === 'completed' || rawStatus === 'done'
        ? 'done'
        : rawStatus === 'in_progress' || rawStatus === 'running'
          ? 'in_progress'
          : rawStatus === 'failed' || rawStatus === 'error'
            ? 'failed'
            : 'pending';
    const id =
      typeof raw['id'] === 'string' && raw['id'].trim().length > 0
        ? raw['id'].trim().slice(0, 64)
        : `plan-step-${steps.length + 1}`;
    steps.push({ id, title, status });
  }
  return steps;
}

function buildPointedRefBlocks(
  refs: readonly AcpPointedContextRef[] | undefined,
  supportsImages: boolean,
): Record<string, unknown>[] {
  if (!refs || refs.length === 0) return [];
  const summaryLines = refs.map((ref) => {
    const { cropThumbDataUrl: _omit, ...safeMeta } = ref as Record<string, unknown>;
    return `[${ref.ordinal}] ${ref.label} — ${JSON.stringify(safeMeta)}`;
  });
  const blocks: Record<string, unknown>[] = [
    {
      type: 'text',
      text: `<pointed_context>\n${summaryLines.join('\n')}\n</pointed_context>`,
    },
  ];
  if (supportsImages) {
    for (const ref of refs) {
      if (ref.kind === 'monitor-box' && typeof ref.cropThumbDataUrl === 'string') {
        const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(
          ref.cropThumbDataUrl.trim(),
        );
        if (match && match[1] && match[2]) {
          blocks.push({
            type: 'image',
            mimeType: match[1],
            data: match[2],
          });
        }
      }
    }
  }
  return blocks;
}

function mapErrorCode(err: unknown): JoyAgentErrorCode {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'sign-in') return 'JOY_AGENT_AUTH_FAILED';
  if (code === 'agent-stalled') return 'JOY_AGENT_IDLE_TIMEOUT';
  if (code === 'empty-turn') return 'JOY_AGENT_EMPTY_ANSWER';
  return 'JOY_AGENT_PROVIDER_INCOMPATIBLE';
}

const DEFAULT_QWEN_CLI_MODELS: ReadonlyArray<{ readonly value: string; readonly name: string }> = [
  { value: 'qwen4-max', name: 'Qwen4-Max' },
  { value: 'qwen3.8-max', name: 'Qwen3.8-Max' },
  { value: 'qwen3.8-flash', name: 'Qwen3.8-Flash' },
];

/**
 * Parses `qwen --list-models` output lines such as:
 * `Qwen4-Max (qwen-subscription/qwen4-max)` -> `{ value: 'qwen4-max', name: 'Qwen4-Max' }`.
 */
export function parseQwenListModelsOutput(
  raw: string,
): Array<{ readonly value: string; readonly name: string }> {
  const seen = new Set<string>();
  const models: Array<{ readonly value: string; readonly name: string }> = [];
  for (const rawLine of raw.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || /^model\b/iu.test(line) || line.startsWith('-')) continue;
    const parenMatch = /^(.+?)\s*\(([^()]+)\)\s*$/u.exec(line);
    let name: string;
    let value: string;
    if (parenMatch && parenMatch[1] && parenMatch[2]) {
      name = parenMatch[1].trim();
      value = parenMatch[2].trim().replace(/^qwen-subscription\//iu, '');
    } else if (/^[A-Za-z0-9_.:/@~+-]+$/u.test(line)) {
      value = line.replace(/^qwen-subscription\//iu, '');
      name = value;
    } else {
      continue;
    }
    if (!value || seen.has(value.toLowerCase())) continue;
    seen.add(value.toLowerCase());
    models.push({ value, name: name || value });
  }
  return models;
}

function discoverQwenCliModels(
  cliPath: string,
): Promise<Array<{ readonly value: string; readonly name: string }>> {
  return new Promise((resolveModels) => {
    let execCmd = cliPath;
    let execArgs: string[] = ['--list-models'];
    let execEnv: NodeJS.ProcessEnv = process.env;
    if (process.platform === 'win32' && /\.cmd$/iu.test(cliPath)) {
      try {
        const shim = readFileSync(cliPath, 'utf8');
        const m = /"%~?dp0%?\\([^"\r\n]+\.(?:c|m)?js)"/iu.exec(shim);
        const jsPath = m?.[1] ? resolve(dirname(cliPath), m[1]) : null;
        if (jsPath && existsSync(jsPath)) {
          execCmd = process.execPath;
          execArgs = [jsPath, '--list-models'];
          if (process.versions['electron']) {
            execEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
          }
        } else {
          execCmd = process.env['ComSpec'] || 'cmd.exe';
          execArgs = ['/d', '/s', '/c', `"${cliPath}" --list-models`];
        }
      } catch {
        execCmd = process.env['ComSpec'] || 'cmd.exe';
        execArgs = ['/d', '/s', '/c', `"${cliPath}" --list-models`];
      }
    }
    execFile(
      execCmd,
      execArgs,
      {
        timeout: 3500,
        windowsHide: true,
        env: execEnv,
        windowsVerbatimArguments:
          process.platform === 'win32' && /cmd\.exe$/iu.test(execCmd) && execArgs[2] === '/c',
      },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') {
          resolveModels([...DEFAULT_QWEN_CLI_MODELS]);
          return;
        }
        const parsed = parseQwenListModelsOutput(stdout);
        resolveModels(parsed.length > 0 ? parsed : [...DEFAULT_QWEN_CLI_MODELS]);
      },
    );
  });
}

interface PendingPermissionEntry {
  readonly permissionId: string;
  readonly conversationId: string;
  readonly options: ReadonlyArray<{ readonly optionId: string; readonly kind: string }>;
  readonly resolve: (optionId: string | null) => void;
}

interface PendingTextChunkBuffer {
  partId: 'text' | 'thought' | null;
  kind: 'text' | 'summary' | null;
  text: string;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ConversationSessionEntry {
  readonly conversationId: string;
  readonly agentId: ExternalAcpAgentId;
  readonly adapterKind: AcpAdapterKind;
  readonly workspaceCwd: string;
  readonly session: AgentSession | CliStreamSession;
  readonly toolCalls: Map<string, AcpToolCallRecord>;
  readonly pendingText: PendingTextChunkBuffer;
  activeSink: AcpPromptStreamSink | null;
  activeIdentity: JoyCodeStreamIdentity | null;
  activeRequestId: string | null;
  activeBindingScope: AcpConversationBindingScope | null;
  activeTurnStartedAtMs: number;
  autoApprove: boolean;
  writeApprovalPolicy: 'staged-proposal' | 'auto-apply-reversible';
  readonly lastAppliedConfigOptions: Map<string, string>;
  lastInjectedHeaderKey: string | null;
  seq: number;
  inFlight: boolean;
  cancelled: boolean;
}

interface ActiveRemoteRunEntry {
  readonly remoteRunId: string;
  readonly parentRemoteRunId?: string | undefined;
  readonly requestId: string;
  readonly conversationId: string;
  session: AgentSession | CliStreamSession | null;
  cancelled: boolean;
}

/**
 * Main-process bridge connecting vendored OpenFilm `AgentSession` (ACP stdio processes) and
 * `CliStreamSession` to JOY Media's desktop stream contract, durable local ACP bindings, and
 * isolated replies-only remote Telegram continuation.
 */
export function createJoyAcpBridge(options: JoyAcpBridgeOptions): JoyAcpBridge {
  const conversations = new Map<string, ConversationSessionEntry>();
  const lastUpstreamByConversation = new Map<
    string,
    {
      readonly agentId: ExternalAcpAgentId;
      readonly upstreamSessionId: string;
      readonly workspaceCwd: string;
    }
  >();
  const pendingPermissions = new Map<string, PendingPermissionEntry>();
  const activeRemoteRuns = new Map<string, ActiveRemoteRunEntry>();
  const activeRemoteByConversation = new Map<string, string>();
  const autoApproveByConversation = new Map<string, boolean>();
  const writePolicyByConversation = new Map<string, 'staged-proposal' | 'auto-apply-reversible'>();

  const READ_ONLY_ACP_TOOL_NAMES = new Set([
    'read_file',
    'read',
    'view_file',
    'view_file_outline',
    'view_code_item',
    'list_dir',
    'find_by_name',
    'grep_search',
    'search',
    'glob',
    'joy_project_inspect',
    'joy_project_targets',
    'joy_targets_discover',
    'joy_capabilities',
    'joy_list_operations',
  ]);

  const isSafeReadOnlyToolPermission = (toolCall: Record<string, unknown>): boolean => {
    const kind = String(toolCall['kind'] ?? '').toLowerCase();
    const rawName = String(toolCall['name'] ?? '')
      .trim()
      .toLowerCase();
    const title = String(toolCall['title'] ?? '')
      .trim()
      .toLowerCase();
    const normalizedName = rawName.replace(/^.*\//u, '');
    if (
      /(?:write|edit|delete|remove|run|exec|shell|bash|command|terminal|patch|create|move)/iu.test(
        kind,
      )
    ) {
      return false;
    }
    if (
      /(?:write|edit|delete|remove|run_command|bash|shell|exec|patch|rm\b)/iu.test(normalizedName)
    ) {
      return false;
    }
    if (kind === 'read' || kind === 'search') return true;
    if (normalizedName.length > 0 && READ_ONLY_ACP_TOOL_NAMES.has(normalizedName)) return true;
    if (
      /^(?:read|view|list|search|inspect|glob|grep)\b/iu.test(title) &&
      !/\b(?:write|edit|run|delete)\b/iu.test(title)
    ) {
      return true;
    }
    return false;
  };

  const flushPendingPermissionsForConversation = (conversationId: string): void => {
    let flushedCount = 0;
    for (const [permId, perm] of [...pendingPermissions.entries()]) {
      if (perm.conversationId !== conversationId) continue;
      const allow =
        perm.options.find((o) => o.kind === 'allow_always') ??
        perm.options.find((o) => o.kind === 'allow_once');
      if (allow && allow.optionId.length > 0) {
        pendingPermissions.delete(permId);
        perm.resolve(allow.optionId);
        flushedCount += 1;
      }
    }
    const entry = conversations.get(conversationId);
    if (entry && flushedCount > 0) {
      emitUi(entry, {
        kind: 'permissions-cleared',
        conversationId,
        requestId: entry.activeRequestId ?? 'acp-req',
      });
    }
  };
  let qwenFallbackToCliStream = false;
  let cachedAgents: readonly AcpInstalledAgentInfo[] | null = null;
  let cachedAgentsAtMs = 0;
  let inFlightListAgents: Promise<readonly AcpInstalledAgentInfo[]> | null = null;

  const resolveCapability = (agentId: AcpAgentId): AcpAgentRemoteCapability => {
    if (isAgentId(agentId)) {
      const override = options.resolveRemoteCapability?.(agentId);
      if (override) return override;
    }
    return getDefaultRemoteCapability(agentId);
  };

  const resolveCliForAgent = (agentId: ExternalAcpAgentId): string | null => {
    const override = options.resolveCliPath?.(agentId);
    if (override !== undefined) {
      return override && existsSync(override) ? override : null;
    }
    const cli = resolveAgentCli(agentId, {
      ...(options.listAgentsOptions?.pathDirs
        ? { pathDirs: options.listAgentsOptions.pathDirs }
        : {}),
      ...(options.listAgentsOptions?.home ? { home: options.listAgentsOptions.home } : {}),
    });
    return cli?.path ?? null;
  };

  const verifyAgentInstalledAndAuthed = async (
    agentId: ExternalAcpAgentId,
    adapterKind: AcpAdapterKind,
  ): Promise<
    | { readonly ok: true; readonly cliPath?: string | undefined }
    | {
        readonly ok: false;
        readonly code: 'AGENT_NOT_INSTALLED' | 'AGENT_NOT_AUTHENTICATED';
        readonly reason: string;
      }
  > => {
    const spawnOverride = options.resolveSpawnOverride?.(agentId);
    const cliPath = resolveCliForAgent(agentId);
    if (adapterKind === 'cli-stream-json') {
      if (!cliPath) {
        return {
          ok: false,
          code: 'AGENT_NOT_INSTALLED',
          reason: `${agentId} CLI is not installed on this computer.`,
        };
      }
    } else if (!spawnOverride && !cliPath) {
      return {
        ok: false,
        code: 'AGENT_NOT_INSTALLED',
        reason: `${agentId} CLI is not installed on this computer.`,
      };
    }

    if (options.checkAgentAuth) {
      const authed = await options.checkAgentAuth(agentId);
      if (!authed) {
        return {
          ok: false,
          code: 'AGENT_NOT_AUTHENTICATED',
          reason: `${agentId} is not signed in. Sign in under Joy Code Connections and try again.`,
        };
      }
      return { ok: true, ...(cliPath ? { cliPath } : {}) };
    }

    if (!spawnOverride && cliPath) {
      const status = await agentStatus(agentId, cliPath, options.listAgentsOptions?.home);
      if (status.signedIn === false) {
        return {
          ok: false,
          code: 'AGENT_NOT_AUTHENTICATED',
          reason: `${agentId} is not signed in. Sign in under Joy Code Connections and try again.`,
        };
      }
    }
    return { ok: true, ...(cliPath ? { cliPath } : {}) };
  };

  const emitStream = (entry: ConversationSessionEntry, payload: Record<string, unknown>): void => {
    if (!entry.activeSink || !entry.activeIdentity) return;
    const event = parseJoyCodeStreamEvent({
      ...entry.activeIdentity,
      version: JOY_CODE_STREAM_VERSION,
      seq: entry.seq++,
      ...payload,
    });
    entry.activeSink.publishStreamEvent(event);
  };

  const emitUi = (entry: ConversationSessionEntry, event: AcpBridgeUiEvent): void => {
    entry.activeSink?.publishUiEvent?.(event);
  };

  const flushPendingText = (entry: ConversationSessionEntry): void => {
    const buf = entry.pendingText;
    if (buf.timer !== null) {
      clearTimeout(buf.timer);
      buf.timer = null;
    }
    if (buf.partId === null || buf.kind === null || buf.text.length === 0) {
      buf.partId = null;
      buf.kind = null;
      buf.text = '';
      return;
    }
    const { partId, kind, text } = buf;
    buf.partId = null;
    buf.kind = null;
    buf.text = '';
    for (const chunk of splitUtf8Chunks(text)) {
      emitStream(entry, {
        type: 'part',
        partId,
        kind,
        text: chunk,
      });
    }
  };

  const enqueueTextDelta = (
    entry: ConversationSessionEntry,
    partId: 'text' | 'thought',
    kind: 'text' | 'summary',
    delta: string,
  ): void => {
    if (!entry.inFlight || entry.cancelled || delta.length === 0) return;
    const buf = entry.pendingText;
    if (buf.partId !== null && buf.partId !== partId) {
      flushPendingText(entry);
    }
    buf.partId = partId;
    buf.kind = kind;
    buf.text += delta;
    if (buf.text.length >= STREAM_COALESCE_MAX_CHARS) {
      flushPendingText(entry);
      return;
    }
    if (buf.timer === null) {
      const timer = setTimeout(() => {
        flushPendingText(entry);
      }, STREAM_COALESCE_FLUSH_MS);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as { unref: () => void }).unref();
      }
      buf.timer = timer;
    }
  };

  const invalidateDesktopSessionCache = (conversationId: string): void => {
    const cached = conversations.get(conversationId);
    if (!cached || cached.inFlight) return;
    flushPendingText(cached);
    conversations.delete(conversationId);
    cached.session.close({ now: true });
  };

  const handleSessionUpdate = (
    entry: ConversationSessionEntry,
    update: Record<string, unknown>,
  ): void => {
    const kind = String(update['sessionUpdate'] ?? '');
    const requestId = entry.activeRequestId ?? 'acp-req';

    if (kind === 'agent_message_chunk') {
      const content = update['content'] as Record<string, unknown> | undefined;
      if (content?.['type'] === 'text' && typeof content['text'] === 'string') {
        enqueueTextDelta(entry, 'text', 'text', content['text']);
      }
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const content = update['content'] as Record<string, unknown> | undefined;
      if (content?.['type'] === 'text' && typeof content['text'] === 'string') {
        enqueueTextDelta(entry, 'thought', 'summary', content['text']);
      }
      return;
    }

    // Flush any buffered prose/thought text before emitting any non-text event so ordering stays exact.
    flushPendingText(entry);

    if (kind === 'tool_call') {
      const rawCallId = String(update['toolCallId'] ?? `tc-${randomUUID().slice(0, 8)}`);
      const title = String(update['title'] ?? 'tool');
      const toolKind = String(update['kind'] ?? 'other');
      const statusRaw = String(update['status'] ?? 'in_progress').toLowerCase();
      const status: AcpToolCallRecord['status'] =
        statusRaw === 'completed'
          ? 'completed'
          : statusRaw === 'failed'
            ? 'failed'
            : statusRaw === 'pending'
              ? 'pending'
              : 'in_progress';
      const record: AcpToolCallRecord = {
        callId: rawCallId,
        title,
        kind: toolKind,
        status,
        ...(update['rawInput'] !== undefined ? { input: update['rawInput'] } : {}),
        ...(update['rawOutput'] !== undefined ? { output: update['rawOutput'] } : {}),
        ...(Array.isArray(update['locations']) ? { locations: update['locations'] } : {}),
      };
      entry.toolCalls.set(rawCallId, record);
      emitStream(entry, {
        type: 'tool-ready',
        callId: sanitizeStreamCallId(rawCallId, 'acp-tool'),
        toolId: sanitizeStreamId(title, 'acp-tool'),
      });
      emitUi(entry, {
        kind: 'tool-call',
        conversationId: entry.conversationId,
        requestId,
        toolCall: record,
      });
      if (options.dailiesBroker && entry.inFlight && !entry.cancelled) {
        const targetSink = entry.activeSink;
        const turnStartedAtMs = entry.activeTurnStartedAtMs;
        void options.dailiesBroker
          .inspectToolCall({
            conversationId: entry.conversationId,
            requestId,
            workspaceCwd: entry.workspaceCwd,
            turnStartedAtMs,
            toolCall: record,
          })
          .then((frames) => {
            if (!targetSink || entry.cancelled) return;
            for (const frame of frames) {
              targetSink.publishUiEvent?.(frame);
            }
          })
          .catch(() => undefined);
      }
      return;
    }

    if (kind === 'tool_call_update') {
      const rawCallId = String(update['toolCallId'] ?? '');
      if (!rawCallId) return;
      const existing = entry.toolCalls.get(rawCallId);
      const statusRaw = String(update['status'] ?? existing?.status ?? 'in_progress').toLowerCase();
      const status: AcpToolCallRecord['status'] =
        statusRaw === 'completed'
          ? 'completed'
          : statusRaw === 'failed'
            ? 'failed'
            : statusRaw === 'pending'
              ? 'pending'
              : 'in_progress';
      const updated: AcpToolCallRecord = {
        callId: rawCallId,
        title: typeof update['title'] === 'string' ? update['title'] : (existing?.title ?? 'tool'),
        kind: typeof update['kind'] === 'string' ? update['kind'] : (existing?.kind ?? 'other'),
        status,
        ...(update['rawInput'] !== undefined
          ? { input: update['rawInput'] }
          : existing?.input !== undefined
            ? { input: existing.input }
            : {}),
        ...(update['rawOutput'] !== undefined
          ? { output: update['rawOutput'] }
          : update['content'] !== undefined
            ? { output: update['content'] }
            : existing?.output !== undefined
              ? { output: existing.output }
              : {}),
        ...(Array.isArray(update['locations'])
          ? { locations: update['locations'] }
          : existing?.locations !== undefined
            ? { locations: existing.locations }
            : {}),
      };
      entry.toolCalls.set(rawCallId, updated);
      emitUi(entry, {
        kind: 'tool-call-update',
        conversationId: entry.conversationId,
        requestId,
        toolCall: updated,
      });
      if (options.dailiesBroker && entry.inFlight && !entry.cancelled) {
        const targetSink = entry.activeSink;
        const turnStartedAtMs = entry.activeTurnStartedAtMs;
        void options.dailiesBroker
          .inspectToolCall({
            conversationId: entry.conversationId,
            requestId,
            workspaceCwd: entry.workspaceCwd,
            turnStartedAtMs,
            toolCall: updated,
          })
          .then((frames) => {
            if (!targetSink || entry.cancelled) return;
            for (const frame of frames) {
              targetSink.publishUiEvent?.(frame);
            }
          })
          .catch(() => undefined);
      }
      return;
    }

    if (kind === 'plan') {
      const steps = mapAcpPlanToJoySteps(update['entries']);
      if (steps.length > 0) {
        emitStream(entry, {
          type: 'tool-ready',
          callId: sanitizeStreamCallId(`plan-${entry.seq}`, 'plan'),
          toolId: 'update_plan_steps',
        });
        emitUi(entry, {
          kind: 'update_plan_steps',
          conversationId: entry.conversationId,
          requestId,
          steps,
        });
      }
      return;
    }

    if (kind === 'notice') {
      const title = typeof update['title'] === 'string' ? update['title'] : '';
      const description = typeof update['description'] === 'string' ? update['description'] : '';
      const text = [title, description].filter(Boolean).join(': ');
      if (text) {
        for (const chunk of splitUtf8Chunks(text)) {
          emitStream(entry, {
            type: 'part',
            partId: 'notice',
            kind: 'summary',
            text: chunk,
          });
        }
      }
    }
  };

  const ensureSession = async (
    conversationId: string,
    agentId: ExternalAcpAgentId,
    bindingScope?: AcpConversationBindingScope,
  ): Promise<ConversationSessionEntry> => {
    const existing = conversations.get(conversationId);
    if (
      existing &&
      existing.agentId === agentId &&
      !existing.session.exited &&
      existing.session.sessionId
    ) {
      return existing;
    }
    if (existing) {
      existing.session.close({ now: true });
      conversations.delete(conversationId);
    }

    const liveMcp = options.liveMcpBridge?.();
    const mcpServers = liveMcp ? [liveMcp.getMcpServerDescriptor()] : [];
    const spawnOverride = options.resolveSpawnOverride?.(agentId);
    const cliOverride = options.resolveCliPath?.(agentId) ?? undefined;

    // S3: Keep interactive Desktop `qwen` on warm persistent `AgentSession` (`qwen --acp --approval-mode yolo`)
    // whenever available, falling back transparently to `CliStreamSession` if persistent ACP startup fails
    // (or when a test explicitly injects a CLI-stream-only `cliOverride` without a `spawnOverride`).
    const useBuiltInCliStream =
      spawnOverride === undefined &&
      isCliStreamAgentId(agentId) &&
      ((agentId === 'qwen' && (qwenFallbackToCliStream || cliOverride !== undefined)) ||
        (agentId === 'claude' &&
          tryResolveAdapterScript('@agentclientprotocol/claude-agent-acp') === null) ||
        (agentId === 'codex' &&
          tryResolveAdapterScript('@agentclientprotocol/codex-acp') === null));

    const resolveWorkspaceAndResume = (targetAdapterKind: AcpAdapterKind) => {
      let restoredResumeId: string | null = null;
      const authorizedWorkspaceCwd =
        bindingScope !== undefined ? options.resolveWorkspaceCwd?.(bindingScope) : undefined;
      let workspaceCwd =
        authorizedWorkspaceCwd && existsSync(authorizedWorkspaceCwd)
          ? authorizedWorkspaceCwd
          : options.cwd();
      const cachedUpstream = lastUpstreamByConversation.get(conversationId);
      if (
        cachedUpstream &&
        cachedUpstream.agentId === agentId &&
        !isSyntheticOrInvalidUpstreamSessionId(cachedUpstream.upstreamSessionId, agentId)
      ) {
        restoredResumeId = cachedUpstream.upstreamSessionId;
        if (cachedUpstream.workspaceCwd && existsSync(cachedUpstream.workspaceCwd)) {
          workspaceCwd = cachedUpstream.workspaceCwd;
        }
      }
      if (options.acpBindings) {
        const lookupAdapterKind = agentId === 'qwen' ? undefined : targetAdapterKind;
        const persisted = bindingScope
          ? options.acpBindings.findLatestForScope({
              profileId: bindingScope.profileId,
              catalogProjectId: bindingScope.catalogProjectId,
              timelineProjectId: bindingScope.timelineProjectId,
              sessionId: bindingScope.sessionId,
              conversationId: bindingScope.conversationId,
              agentId,
              ...(lookupAdapterKind !== undefined ? { adapterKind: lookupAdapterKind } : {}),
            })
          : options.acpBindings.findLatestVerifiedForConversation(
              options.profileId?.() ?? DEFAULT_PROFILE_ID,
              conversationId,
              agentId,
              lookupAdapterKind,
            );
        if (
          persisted &&
          persisted.status === 'verified' &&
          !isSyntheticOrInvalidUpstreamSessionId(persisted.upstreamSessionId, agentId)
        ) {
          restoredResumeId = persisted.upstreamSessionId;
          if (persisted.workspaceCwd && existsSync(persisted.workspaceCwd)) {
            workspaceCwd = persisted.workspaceCwd;
          }
        }
      }
      return { workspaceCwd, restoredResumeId };
    };

    const buildSessionEntry = (
      targetAdapterKind: AcpAdapterKind,
      asCliStream: boolean,
    ): ConversationSessionEntry => {
      const { workspaceCwd, restoredResumeId } = resolveWorkspaceAndResume(targetAdapterKind);
      let entryRef: ConversationSessionEntry | null = null;
      const session: AgentSession | CliStreamSession = asCliStream
        ? new CliStreamSession({
            agent: agentId as 'claude' | 'codex' | 'qwen',
            cwd: workspaceCwd,
            mcpServers,
            systemGuidance: options.systemGuidance ?? DEFAULT_SYSTEM_GUIDANCE,
            ...(options.appHomes ? { appHomes: options.appHomes } : {}),
            ...(options.projectDirs ? { projectDirs: options.projectDirs() } : {}),
            ...(restoredResumeId ? { resumeSessionId: restoredResumeId } : {}),
            ...(cliOverride ? { cliPathOverride: cliOverride } : {}),
            ...(options.listAgentsOptions?.pathDirs
              ? { pathDirs: options.listAgentsOptions.pathDirs }
              : {}),
            ...(options.listAgentsOptions?.home ? { home: options.listAgentsOptions.home } : {}),
            onUpdate: (update) => {
              if (entryRef) handleSessionUpdate(entryRef, update);
            },
          })
        : new AgentSession({
            agent: agentId,
            cwd: workspaceCwd,
            mcpServers,
            systemGuidance: options.systemGuidance ?? DEFAULT_SYSTEM_GUIDANCE,
            ...(options.appHomes ? { appHomes: options.appHomes } : {}),
            ...(options.projectDirs ? { projectDirs: options.projectDirs() } : {}),
            ...(options.listAgentsOptions?.pathDirs
              ? { pathDirs: options.listAgentsOptions.pathDirs }
              : {}),
            ...(options.listAgentsOptions?.home ? { home: options.listAgentsOptions.home } : {}),
            ...(restoredResumeId ? { resume: restoredResumeId } : {}),
            ...(spawnOverride ? { spawnOverride } : {}),
            onUpdate: (update) => {
              if (entryRef) handleSessionUpdate(entryRef, update);
            },
            onProtectedFileRejected: ({ target, reason }) => {
              if (!entryRef) return;
              flushPendingText(entryRef);
              emitStream(entryRef, {
                type: 'part',
                partId: 'guard',
                kind: 'summary',
                text: reason.slice(0, MAX_STREAM_PART_UTF8_BYTES),
              });
              emitUi(entryRef, {
                kind: 'protected-file-rejected',
                conversationId,
                requestId: entryRef.activeRequestId ?? 'acp-req',
                target,
                reason,
              });
            },
            onPermission: async (params) => {
              if (!entryRef || entryRef.cancelled) return null;
              flushPendingText(entryRef);
              const rawOptions = Array.isArray(params['options'])
                ? (params['options'] as Array<Record<string, unknown>>).map((o) => ({
                    optionId: String(o['optionId'] ?? ''),
                    name: String(o['name'] ?? o['optionId'] ?? 'Option'),
                    kind: String(o['kind'] ?? 'allow_once'),
                  }))
                : [];
              const toolCall = (params['toolCall'] as Record<string, unknown> | undefined) ?? {};
              // S8: When autoApprove is enabled — or when writeApprovalPolicy allows
              // reversible edits and the tool call is strictly read-only (`BUG-P13-JC-04`) —
              // resolve non-protected permissions in 0 ms inside Main.
              const autoApproveReadOnly =
                entryRef.writeApprovalPolicy === 'auto-apply-reversible' &&
                isSafeReadOnlyToolPermission(toolCall);
              if (entryRef.autoApprove || autoApproveReadOnly) {
                const chosen =
                  (entryRef.autoApprove
                    ? rawOptions.find((o) => o.kind === 'allow_always')
                    : undefined) ??
                  rawOptions.find((o) => o.kind === 'allow_once') ??
                  rawOptions.find((o) => o.kind === 'allow_always');
                if (chosen && chosen.optionId.length > 0) {
                  return chosen.optionId;
                }
              }
              const callId = sanitizeStreamCallId(
                String(toolCall['toolCallId'] ?? `perm-${randomUUID().slice(0, 8)}`),
                'perm',
              );
              const permissionId = sanitizeStreamId(`perm-${randomUUID().slice(0, 12)}`, 'perm');
              return new Promise<string | null>((resolvePerm) => {
                pendingPermissions.set(permissionId, {
                  permissionId,
                  conversationId,
                  options: rawOptions.map((o) => ({ optionId: o.optionId, kind: o.kind })),
                  resolve: resolvePerm,
                });
                emitStream(entryRef!, {
                  type: 'approval',
                  callId,
                  approvalId: permissionId,
                });
                emitUi(entryRef!, {
                  kind: 'permission-request',
                  conversationId,
                  requestId: entryRef!.activeRequestId ?? 'acp-req',
                  permissionId,
                  callId,
                  title: String(toolCall['title'] ?? 'Tool permission request'),
                  toolKind: String(toolCall['kind'] ?? 'other'),
                  ...(typeof toolCall['name'] === 'string' ? { toolName: toolCall['name'] } : {}),
                  ...(toolCall['rawInput'] !== undefined
                    ? { arguments: toolCall['rawInput'] }
                    : {}),
                  options: rawOptions,
                });
              });
            },
            onExit: () => {
              for (const [permId, perm] of pendingPermissions) {
                if (perm.conversationId === conversationId) {
                  pendingPermissions.delete(permId);
                  perm.resolve(null);
                }
              }
            },
          });

      const resolvedAutoApprove = autoApproveByConversation.get(conversationId) === true;
      entryRef = {
        conversationId,
        agentId,
        adapterKind: targetAdapterKind,
        workspaceCwd,
        session,
        toolCalls: new Map(),
        pendingText: { partId: null, kind: null, text: '', timer: null },
        activeSink: null,
        activeIdentity: null,
        activeRequestId: null,
        activeBindingScope: null,
        activeTurnStartedAtMs: 0,
        autoApprove: resolvedAutoApprove,
        writeApprovalPolicy:
          writePolicyByConversation.get(conversationId) ??
          (resolvedAutoApprove ? 'auto-apply-reversible' : 'staged-proposal'),
        lastAppliedConfigOptions: new Map<string, string>(),
        lastInjectedHeaderKey: null,
        seq: 0,
        inFlight: false,
        cancelled: false,
      };
      return entryRef;
    };

    const initialAdapterKind: AcpAdapterKind = useBuiltInCliStream
      ? 'cli-stream-json'
      : 'acp-stdio';
    let entryRef = buildSessionEntry(initialAdapterKind, useBuiltInCliStream);

    let info;
    try {
      info = await entryRef.session.start();
    } catch (startErr) {
      if (agentId === 'qwen' && !useBuiltInCliStream && !qwenFallbackToCliStream) {
        // S3 automatic transparent fallback to CliStreamSession if warm persistent ACP fails to start
        qwenFallbackToCliStream = true;
        entryRef.session.close({ now: true });
        entryRef = buildSessionEntry('cli-stream-json', true);
        info = await entryRef.session.start();
      } else {
        throw startErr;
      }
    }
    conversations.set(conversationId, entryRef);
    emitUi(entryRef, {
      kind: 'session-info',
      conversationId,
      agentId,
      sessionId: info.sessionId,
      steering: info.steering,
      configOptions: info.configOptions,
    });
    return entryRef;
  };

  const runListAgentsDiscovery = async (): Promise<readonly AcpInstalledAgentInfo[]> => {
    const preResolvedQwenCli = resolveAgentCli('qwen', {
      ...(options.listAgentsOptions?.pathDirs
        ? { pathDirs: options.listAgentsOptions.pathDirs }
        : {}),
      ...(options.listAgentsOptions?.home ? { home: options.listAgentsOptions.home } : {}),
    });
    const qwenModelsPromise = preResolvedQwenCli?.path
      ? discoverQwenCliModels(preResolvedQwenCli.path)
      : Promise.resolve([...DEFAULT_QWEN_CLI_MODELS]);
    const [discovered, preDiscoveredQwenModels] = await Promise.all([
      discoverVendorAgents({
        ...(options.listAgentsOptions?.pathDirs
          ? { pathDirs: options.listAgentsOptions.pathDirs }
          : {}),
        ...(options.listAgentsOptions?.home ? { home: options.listAgentsOptions.home } : {}),
        checkAuth: options.listAgentsOptions?.checkAuth ?? true,
      }),
      qwenModelsPromise,
    ]);
    const claudeProxy = readClaudeProxyConfig(options.listAgentsOptions?.home);
    const discoveredQwenEntry = discovered.find((a) => a.id === 'qwen' && a.cli !== null);
    const discoveredQwenModels =
      discoveredQwenEntry?.cli?.path && discoveredQwenEntry.cli.path !== preResolvedQwenCli?.path
        ? await discoverQwenCliModels(discoveredQwenEntry.cli.path)
        : discoveredQwenEntry?.cli?.path
          ? preDiscoveredQwenModels
          : [...DEFAULT_QWEN_CLI_MODELS];
    const result = discovered.map((agent) => {
      const extraConfigOptions: Array<NonNullable<AcpInstalledAgentInfo['configOptions']>[number]> =
        [];
      if (agent.id === 'claude' && claudeProxy.models.length > 0) {
        extraConfigOptions.push({
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue: claudeProxy.model ?? claudeProxy.models[0]!.value,
          options: claudeProxy.models.map((m) => ({ value: m.value, name: m.name })),
        });
      } else if (agent.id === 'claude' && agent.cli !== null && agent.signedIn === true) {
        extraConfigOptions.push({
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue: 'sonnet',
          options: [
            { value: 'sonnet', name: 'Claude Sonnet' },
            { value: 'opus', name: 'Claude Opus' },
            { value: 'haiku', name: 'Claude Haiku' },
          ],
        });
      } else if (agent.id === 'qwen' && agent.cli !== null) {
        const qwenModels: Array<{ readonly value: string; readonly name: string }> = [
          ...discoveredQwenModels,
        ];
        const configuredShort = agent.defaultModel?.replace(/^qwen-subscription\//i, '').trim();
        const matchedDefault = qwenModels.find(
          (m) => m.value.toLowerCase() === (configuredShort ?? '').toLowerCase(),
        );
        if (configuredShort && !matchedDefault) {
          qwenModels.unshift({ value: configuredShort, name: configuredShort });
        }
        extraConfigOptions.push({
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue: matchedDefault?.value ?? qwenModels[0]?.value ?? 'qwen4-max',
          options: qwenModels,
        });
      } else if (agent.models && agent.models.length > 0) {
        const currentValue =
          agent.defaultModel && agent.models.some((m) => m.value === agent.defaultModel)
            ? agent.defaultModel
            : agent.models[0]!.value;
        extraConfigOptions.push({
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue,
          options: agent.models.map((m) => ({ value: m.value, name: m.name })),
        });
      }
      const remoteCap = resolveCapability(agent.id as AcpAgentId);
      return {
        id: agent.id as AcpAgentId,
        name: agent.label,
        summary: agent.summary,
        installed: agent.cli !== null,
        authReady: agent.signedIn === true,
        remoteCapability: {
          supportsRemotePlanOnly: remoteCap.supportsRemotePlanOnly,
          exactResumeSupported: remoteCap.exactResumeSupported,
          historyContinuationSupported: remoteCap.historyContinuationSupported,
          reason: remoteCap.reason,
        },
        ...(agent.account?.plan
          ? {
              authLabel: agent.account.org
                ? `${agent.account.plan} (${agent.account.org})`
                : agent.account.plan,
            }
          : agent.account?.email
            ? { authLabel: agent.account.email }
            : agent.account?.method
              ? { authLabel: agent.account.method }
              : {}),
        ...(extraConfigOptions.length > 0 ? { configOptions: extraConfigOptions } : {}),
        ...(agent.install !== null ? { installUrl: agent.install } : {}),
      };
    });
    cachedAgents = result;
    cachedAgentsAtMs = Date.now();
    return result;
  };

  return {
    async listAgents(listOpts?: {
      readonly forceRefresh?: boolean | undefined;
    }): Promise<readonly AcpInstalledAgentInfo[]> {
      const forceRefresh = listOpts?.forceRefresh === true;
      if (!forceRefresh && cachedAgents !== null) {
        const ageMs = Date.now() - cachedAgentsAtMs;
        if (ageMs < LIST_AGENTS_CACHE_TTL_MS) {
          return cachedAgents;
        }
        // Stale-while-revalidate: trigger coalesced background refresh and return cached immediately.
        if (inFlightListAgents === null) {
          inFlightListAgents = runListAgentsDiscovery().finally(() => {
            inFlightListAgents = null;
          });
          void inFlightListAgents.catch(() => {});
        }
        return cachedAgents;
      }
      if (forceRefresh) {
        const fresh = runListAgentsDiscovery().finally(() => {
          if (inFlightListAgents === fresh) inFlightListAgents = null;
        });
        inFlightListAgents = fresh;
        return fresh;
      }
      if (inFlightListAgents !== null) {
        return inFlightListAgents;
      }
      const discovery = runListAgentsDiscovery().finally(() => {
        if (inFlightListAgents === discovery) inFlightListAgents = null;
      });
      inFlightListAgents = discovery;
      return discovery;
    },

    async signIn(agentId: AcpAgentId): Promise<{ readonly ok: boolean; readonly error?: string }> {
      if (!isAgentId(agentId)) {
        return { ok: false, error: `Unsupported ACP agent "${String(agentId)}".` };
      }
      cachedAgents = null;
      cachedAgentsAtMs = 0;
      return openAgentSignIn(agentId, {
        ...(options.listAgentsOptions?.pathDirs
          ? { pathDirs: options.listAgentsOptions.pathDirs }
          : {}),
      });
    },

    getRemoteCapability(agentId: AcpAgentId): AcpAgentRemoteCapability {
      return resolveCapability(agentId);
    },

    listRemoteCapabilities(): readonly AcpAgentRemoteCapability[] {
      return OWN_AGENT_IDS.map((id) => resolveCapability(id));
    },

    async inspectConversationBinding(
      request: AcpBindingInspectionRequest,
    ): Promise<AcpBindingInspectionResult> {
      const capability = resolveCapability(request.agentId);
      if (!isAgentId(request.agentId) || !capability.supportsRemotePlanOnly) {
        return {
          agentId: request.agentId,
          adapterKind: capability.adapterKind,
          capability,
          availableMode: 'unavailable',
          exactAvailable: false,
          historyAvailable: false,
          reason: capability.reason,
        };
      }

      const readiness = await verifyAgentInstalledAndAuthed(
        request.agentId,
        capability.adapterKind,
      );
      if (!readiness.ok) {
        return {
          agentId: request.agentId,
          adapterKind: capability.adapterKind,
          capability,
          availableMode: 'unavailable',
          exactAvailable: false,
          historyAvailable: false,
          reason: readiness.reason,
        };
      }

      const existing = options.acpBindings?.findLatestForScope({
        profileId: request.profileId,
        catalogProjectId: request.catalogProjectId,
        timelineProjectId: request.timelineProjectId,
        sessionId: request.sessionId,
        conversationId: request.conversationId,
        agentId: request.agentId,
        ...(request.agentId === 'qwen' ? {} : { adapterKind: capability.adapterKind }),
      });

      const historyAvailable = capability.historyContinuationSupported;

      if (!existing) {
        return {
          agentId: request.agentId,
          adapterKind: capability.adapterKind,
          capability,
          availableMode: historyAvailable ? 'history' : 'unavailable',
          exactAvailable: false,
          historyAvailable,
          configGeneration:
            request.configGeneration !== undefined &&
            Number.isInteger(request.configGeneration) &&
            request.configGeneration >= 1
              ? request.configGeneration
              : 1,
          reason: historyAvailable
            ? 'No verified native ACP handle is recorded for this conversation. You can explicitly continue from saved JoyCode history in a new replies-only context.'
            : 'No verified native ACP handle is recorded for this conversation.',
        };
      }

      const summary = toAcpBindingPublicSummary(existing);
      if (existing.status === 'quarantined') {
        return {
          agentId: request.agentId,
          adapterKind: capability.adapterKind,
          capability,
          availableMode: historyAvailable ? 'history' : 'unavailable',
          exactAvailable: false,
          historyAvailable,
          binding: summary,
          configGeneration: summary.configGeneration,
          reason:
            existing.quarantineReason ??
            'The previous native ACP binding was quarantined after an interrupted turn. Continue from saved JoyCode history or run a desktop turn to re-verify.',
        };
      }

      if (
        request.modelId !== undefined &&
        normalizeModelSlug(request.agentId, existing.modelId) !==
          normalizeModelSlug(request.agentId, request.modelId)
      ) {
        return {
          agentId: request.agentId,
          adapterKind: capability.adapterKind,
          capability,
          availableMode: historyAvailable ? 'history' : 'unavailable',
          exactAvailable: false,
          historyAvailable,
          binding: summary,
          configGeneration: summary.configGeneration,
          reason: `The recorded conversation binding used model "${existing.modelId}", which differs from the currently selected model "${request.modelId}".`,
        };
      }

      if (request.effort !== undefined && (existing.effort ?? '') !== request.effort.trim()) {
        return {
          agentId: request.agentId,
          adapterKind: capability.adapterKind,
          capability,
          availableMode: historyAvailable ? 'history' : 'unavailable',
          exactAvailable: false,
          historyAvailable,
          binding: summary,
          configGeneration: summary.configGeneration,
          reason: 'The selected reasoning effort differs from the recorded conversation binding.',
        };
      }

      if (
        request.configGeneration !== undefined &&
        existing.configGeneration !== request.configGeneration
      ) {
        return {
          agentId: request.agentId,
          adapterKind: capability.adapterKind,
          capability,
          availableMode: historyAvailable ? 'history' : 'unavailable',
          exactAvailable: false,
          historyAvailable,
          binding: summary,
          configGeneration: summary.configGeneration,
          reason: 'The recorded ACP binding belongs to an older configuration generation.',
        };
      }

      const exactAvailable = capability.exactResumeSupported && existing.status === 'verified';
      return {
        agentId: request.agentId,
        adapterKind: capability.adapterKind,
        capability,
        availableMode: exactAvailable ? 'exact' : historyAvailable ? 'history' : 'unavailable',
        exactAvailable,
        historyAvailable,
        binding: summary,
        modelId: summary.modelId,
        ...(summary.effort !== undefined ? { effort: summary.effort } : {}),
        configGeneration: summary.configGeneration,
        reason: exactAvailable
          ? 'Verified native conversation binding is ready for exact resume.'
          : 'Exact native resume is unavailable; saved JoyCode history continuation can be enabled explicitly.',
      };
    },

    async prompt(
      request: AcpSessionPromptRequest,
      sink: AcpPromptStreamSink,
    ): Promise<{
      readonly accepted: boolean;
      readonly stopReason?: string;
      readonly error?: string;
    }> {
      if (!isAgentId(request.agentId)) {
        return { accepted: false, error: `Unsupported ACP agent "${String(request.agentId)}".` };
      }

      const identity: JoyCodeStreamIdentity = {
        pageId: sanitizeStreamId(sink.identity?.pageId ?? 'acp-page', 'p'),
        windowGeneration: sanitizeStreamId(sink.identity?.windowGeneration ?? 'w1', 'w'),
        projectId: sanitizeStreamId(sink.identity?.projectId ?? 'live-project', 'proj'),
        sessionId: sanitizeStreamId(sink.identity?.sessionId ?? request.conversationId, 'sess'),
        runId: sanitizeStreamId(sink.identity?.runId ?? request.requestId, 'run'),
        attemptId: sanitizeStreamId(sink.identity?.attemptId ?? 'attempt-1', 'att'),
        requestId: sanitizeStreamId(sink.identity?.requestId ?? request.requestId, 'req'),
      };

      if (activeRemoteByConversation.has(request.conversationId)) {
        const message = 'A remote Telegram turn is currently active on this conversation.';
        sink.publishStreamEvent(
          parseJoyCodeStreamEvent({
            ...identity,
            version: JOY_CODE_STREAM_VERSION,
            seq: 0,
            type: 'terminal',
            status: 'failed',
            code: 'JOY_AGENT_PROVIDER_INCOMPATIBLE',
          }),
        );
        return { accepted: false, error: message };
      }

      const bindingScope: AcpConversationBindingScope | undefined =
        sink.bindingScope ??
        (request.bindingScope
          ? {
              profileId: options.profileId?.() ?? DEFAULT_PROFILE_ID,
              catalogProjectId: request.bindingScope.catalogProjectId,
              timelineProjectId: request.bindingScope.timelineProjectId,
              sessionId: request.bindingScope.sessionId,
              conversationId: request.conversationId,
              ...(request.bindingScope.joyCodeIndexRevision !== undefined
                ? { joyCodeIndexRevision: request.bindingScope.joyCodeIndexRevision }
                : {}),
              ...(request.bindingScope.configGeneration !== undefined
                ? { configGeneration: request.bindingScope.configGeneration }
                : {}),
            }
          : undefined);

      let entry: ConversationSessionEntry;
      try {
        entry = await ensureSession(request.conversationId, request.agentId, bindingScope);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sink.publishStreamEvent(
          parseJoyCodeStreamEvent({
            ...identity,
            version: JOY_CODE_STREAM_VERSION,
            seq: 0,
            type: 'terminal',
            status: 'failed',
            code: mapErrorCode(error),
          }),
        );
        return { accepted: false, error: message };
      }

      entry.activeSink = sink;
      entry.activeIdentity = identity;
      entry.activeRequestId = request.requestId;
      entry.activeBindingScope = bindingScope ?? null;
      entry.activeTurnStartedAtMs = Date.now();
      if (request.autoApprove !== undefined) {
        autoApproveByConversation.set(request.conversationId, request.autoApprove);
        entry.autoApprove = request.autoApprove;
      }
      entry.seq = 0;
      entry.inFlight = true;
      entry.cancelled = false;

      const existingBinding =
        options.acpBindings && bindingScope
          ? options.acpBindings.findLatestForScope({
              profileId: bindingScope.profileId,
              catalogProjectId: bindingScope.catalogProjectId,
              timelineProjectId: bindingScope.timelineProjectId,
              sessionId: bindingScope.sessionId,
              conversationId: bindingScope.conversationId,
              agentId: request.agentId,
              ...(request.agentId === 'qwen' ? {} : { adapterKind: entry.adapterKind }),
            })
          : undefined;
      if (existingBinding && existingBinding.status === 'verified') {
        options.acpBindings?.markTurnInFlight(existingBinding.bindingRefId);
      }

      emitStream(entry, { type: 'accepted', capability: 'streaming' });

      if (request.configOverrides) {
        const policyOverride = request.configOverrides['writeApprovalPolicy'];
        if (policyOverride === 'auto-apply-reversible' || policyOverride === 'staged-proposal') {
          writePolicyByConversation.set(request.conversationId, policyOverride);
          entry.writeApprovalPolicy = policyOverride;
          options.liveMcpBridge?.()?.setWriteApprovalPolicy(policyOverride);
        }
        for (const [configId, value] of Object.entries(request.configOverrides)) {
          if (configId === 'writeApprovalPolicy') continue;
          if (entry.lastAppliedConfigOptions.get(configId) === value) continue;
          const applied = await entry.session.setConfigOption(configId, value).catch(() => null);
          if (applied !== null) {
            entry.lastAppliedConfigOptions.set(configId, value);
          }
        }
      }

      const supportsImages = entry.session.info?.promptCapabilities?.['image'] === true;
      // S6: Inject compact live project header on Turn 1 or whenever projectId:revision advances.
      let liveHeaderBlock: Record<string, unknown>[] = [];
      let hasLiveHeader = false;
      const liveMcpForHeader = options.liveMcpBridge?.();
      if (liveMcpForHeader?.getCompactProjectHeader) {
        const headerInfo = await liveMcpForHeader.getCompactProjectHeader().catch(() => undefined);
        if (headerInfo) {
          hasLiveHeader = true;
          if (headerInfo.key !== entry.lastInjectedHeaderKey) {
            entry.lastInjectedHeaderKey = headerInfo.key;
            liveHeaderBlock = [{ type: 'text', text: headerInfo.header }];
          }
        }
      }
      // Keep session systemGuidance stable; route compact creative skill context
      // per turn as a delimited text block only when creative/editing skills activate.
      const perTurnSkillText = buildAcpPerTurnSkillBlock(request.promptText, { hasLiveHeader });
      const skillGuidanceBlock =
        perTurnSkillText !== undefined ? [{ type: 'text', text: perTurnSkillText }] : [];
      const blocks: Record<string, unknown>[] = [
        ...liveHeaderBlock,
        ...skillGuidanceBlock,
        ...buildPointedRefBlocks(request.pointedRefs, supportsImages),
        { type: 'text', text: request.promptText },
      ];
      if (supportsImages && request.attachments) {
        for (const att of request.attachments) {
          if (att.mimeType.startsWith('image/')) {
            blocks.push({ type: 'image', mimeType: att.mimeType, data: att.dataBase64 });
          }
        }
      }

      try {
        const stopReason = await entry.session.prompt(blocks);
        const wasCancelled = entry.cancelled || stopReason === 'cancelled';

        // BUG-DESKTOP-v123-09: Persist verified upstream session handle even when a turn is
        // cancelled/stopped so follow-up messages in the same thread keep working context.
        const verifiedUpstreamId = entry.session.getVerifiedUpstreamSessionId();
        if (
          verifiedUpstreamId &&
          !isSyntheticOrInvalidUpstreamSessionId(verifiedUpstreamId, request.agentId)
        ) {
          lastUpstreamByConversation.set(request.conversationId, {
            agentId: request.agentId,
            upstreamSessionId: verifiedUpstreamId,
            workspaceCwd: entry.workspaceCwd,
          });
        }

        if (options.acpBindings && bindingScope) {
          if (
            verifiedUpstreamId &&
            !isSyntheticOrInvalidUpstreamSessionId(verifiedUpstreamId, request.agentId)
          ) {
            const observedCliModel =
              entry.session instanceof CliStreamSession
                ? (entry.session.getObservedModel() ?? entry.session.getSelectedModel())
                : entry.session.info?.configOptions?.find(
                    (opt) => opt.id === 'model' || opt.category === 'model',
                  )?.currentValue;
            const rawEffectiveModel =
              request.configOverrides?.['model']?.trim() || observedCliModel?.trim() || 'default';
            const effectiveModel =
              canonicalizeAcpModelId(request.agentId, rawEffectiveModel) || 'default';
            const effectiveEffort =
              request.configOverrides?.['reasoningEffort']?.trim() ||
              request.configOverrides?.['reasoning_effort']?.trim() ||
              request.configOverrides?.['effort']?.trim() ||
              (entry.session instanceof CliStreamSession
                ? (entry.session.getSelectedReasoningEffort() ?? undefined)
                : undefined);
            try {
              options.acpBindings.upsertVerifiedBinding({
                profileId: bindingScope.profileId,
                catalogProjectId: bindingScope.catalogProjectId,
                timelineProjectId: bindingScope.timelineProjectId,
                sessionId: bindingScope.sessionId,
                conversationId: bindingScope.conversationId,
                agentId: request.agentId,
                adapterKind: entry.adapterKind,
                upstreamSessionId: verifiedUpstreamId,
                modelId: effectiveModel,
                ...(effectiveEffort ? { effort: effectiveEffort } : {}),
                workspaceCwd: entry.workspaceCwd,
                ...(bindingScope.joyCodeIndexRevision
                  ? { joyCodeIndexRevision: bindingScope.joyCodeIndexRevision }
                  : {}),
                continuationMode: 'exact',
                configGeneration: bindingScope.configGeneration ?? 1,
                ...(existingBinding && existingBinding.upstreamSessionId === verifiedUpstreamId
                  ? { expectedBindingRefId: existingBinding.bindingRefId }
                  : {}),
              });
            } catch {
              // Collision or invalid scope: keep existing verified bindings protected and do not crash the desktop turn.
              if (existingBinding) {
                options.acpBindings.markTurnIdle(existingBinding.bindingRefId);
              }
            }
          } else if (existingBinding) {
            options.acpBindings.markTurnIdle(existingBinding.bindingRefId);
          }
        } else if (existingBinding) {
          options.acpBindings?.markTurnIdle(existingBinding.bindingRefId);
        }

        flushPendingText(entry);
        emitStream(
          entry,
          wasCancelled
            ? { type: 'terminal', status: 'cancelled' }
            : { type: 'terminal', status: 'completed' },
        );
        return { accepted: true, stopReason: wasCancelled ? 'cancelled' : stopReason };
      } catch (error) {
        flushPendingText(entry);
        if (entry.cancelled) {
          if (existingBinding) {
            options.acpBindings?.markTurnIdle(existingBinding.bindingRefId);
          }
          emitStream(entry, { type: 'terminal', status: 'cancelled' });
          return { accepted: true, stopReason: 'cancelled' };
        }
        if (existingBinding) {
          options.acpBindings?.quarantineBinding(
            existingBinding.bindingRefId,
            'Desktop turn failed before upstream state could be verified.',
          );
        }
        const message = error instanceof Error ? error.message : String(error);
        emitStream(entry, {
          type: 'terminal',
          status: 'failed',
          code: mapErrorCode(error),
        });
        return { accepted: true, error: message };
      } finally {
        entry.inFlight = false;
        entry.activeSink = null;
        entry.activeIdentity = null;
        entry.activeRequestId = null;
        entry.activeBindingScope = null;
      }
    },

    async runRemotePlanOnlyPrompt(request: AcpRemotePromptRequest): Promise<AcpRemotePromptResult> {
      if (!isAgentId(request.agentId)) {
        return {
          ok: false,
          stopReason: 'failed',
          errorCode: 'REMOTE_UNSUPPORTED',
          error: 'Unsupported ACP agent.',
          upstreamStarted: false,
          usageKnown: false,
        };
      }

      const capability = resolveCapability(request.agentId);
      if (!capability.supportsRemotePlanOnly || capability.adapterKind !== request.adapterKind) {
        return {
          ok: false,
          stopReason: 'failed',
          errorCode: 'REMOTE_UNSUPPORTED',
          error: capability.reason,
          upstreamStarted: false,
          usageKnown: false,
        };
      }

      if (request.continuationMode === 'exact' && !capability.exactResumeSupported) {
        return {
          ok: false,
          stopReason: 'failed',
          errorCode: 'EXACT_RESUME_UNSUPPORTED',
          error: capability.reason,
          upstreamStarted: false,
          usageKnown: false,
        };
      }

      if (request.continuationMode === 'history' && !capability.historyContinuationSupported) {
        return {
          ok: false,
          stopReason: 'failed',
          errorCode: 'REMOTE_UNSUPPORTED',
          error: capability.reason,
          upstreamStarted: false,
          usageKnown: false,
        };
      }

      if (request.promptText.trim().length === 0) {
        return {
          ok: false,
          stopReason: 'failed',
          errorCode: 'EMPTY_ANSWER',
          error: 'Remote prompt text is empty.',
          upstreamStarted: false,
          usageKnown: false,
        };
      }

      // Single-writer fence: never overlap a desktop turn or another remote turn on the same conversation.
      if (
        conversations.get(request.conversationId)?.inFlight === true ||
        activeRemoteByConversation.has(request.conversationId) ||
        activeRemoteRuns.has(request.remoteRunId)
      ) {
        return {
          ok: false,
          stopReason: 'failed',
          errorCode: 'CONCURRENT_SESSION_BUSY',
          error: 'Another turn is already active on this conversation.',
          upstreamStarted: false,
          usageKnown: false,
        };
      }

      const runEntry: ActiveRemoteRunEntry = {
        remoteRunId: request.remoteRunId,
        ...(request.parentRemoteRunId !== undefined
          ? { parentRemoteRunId: request.parentRemoteRunId }
          : {}),
        requestId: request.requestId,
        conversationId: request.conversationId,
        session: null,
        cancelled: false,
      };
      activeRemoteRuns.set(request.remoteRunId, runEntry);
      activeRemoteByConversation.set(request.conversationId, request.remoteRunId);

      let remoteSession: AgentSession | CliStreamSession | null = null;
      let trackedBindingRefId: string | undefined;
      let acpUpstreamStarted = false;

      try {
        const readiness = await verifyAgentInstalledAndAuthed(request.agentId, request.adapterKind);
        if (runEntry.cancelled) {
          return {
            ok: false,
            stopReason: 'cancelled',
            errorCode: 'CANCELLED',
            error: 'Turn cancelled.',
            upstreamStarted: false,
            usageKnown: false,
          };
        }
        if (!readiness.ok) {
          return {
            ok: false,
            stopReason: 'failed',
            errorCode: readiness.code,
            error: readiness.reason,
            upstreamStarted: false,
            usageKnown: false,
          };
        }

        let verifiedBindingUpstreamId: string | null = null;
        let targetCwd = options.cwd();

        if (request.continuationMode === 'exact') {
          if (!options.acpBindings || !request.bindingRefId) {
            return {
              ok: false,
              stopReason: 'failed',
              errorCode: 'BINDING_NOT_FOUND',
              error: 'Exact resume requires a verified durable conversation binding.',
              upstreamStarted: false,
              usageKnown: false,
            };
          }
          const verification = options.acpBindings.verifyBindingForRemote({
            bindingRefId: request.bindingRefId,
            profileId: request.profileId,
            catalogProjectId: request.catalogProjectId,
            timelineProjectId: request.timelineProjectId,
            sessionId: request.sessionId,
            conversationId: request.conversationId,
            agentId: request.agentId,
            adapterKind: request.adapterKind,
            ...(request.agentId === 'qwen'
              ? { acceptAlternateAdapterKinds: ['acp-stdio', 'cli-stream-json'] as const }
              : {}),
            expectedModelId: request.modelId,
            ...(request.effort !== undefined ? { expectedEffort: request.effort } : {}),
            ...(request.expectedConfigGeneration !== undefined
              ? { expectedConfigGeneration: request.expectedConfigGeneration }
              : {}),
            ...(request.expectedBindingRevision !== undefined
              ? { expectedBindingRevision: request.expectedBindingRevision }
              : {}),
          });
          if (!verification.ok) {
            return {
              ok: false,
              stopReason: 'failed',
              errorCode: mapBindingValidationCodeToRemoteError(verification.code),
              error: verification.reason,
              upstreamStarted: false,
              usageKnown: false,
            };
          }
          verifiedBindingUpstreamId = verification.binding.upstreamSessionId;
          trackedBindingRefId = verification.binding.bindingRefId;
          if (verification.binding.workspaceCwd && existsSync(verification.binding.workspaceCwd)) {
            targetCwd = verification.binding.workspaceCwd;
          }
        } else {
          const authorizedRemoteCwd = options.resolveWorkspaceCwd?.({
            profileId: request.profileId,
            catalogProjectId: request.catalogProjectId,
            timelineProjectId: request.timelineProjectId,
          });
          if (authorizedRemoteCwd && existsSync(authorizedRemoteCwd)) {
            targetCwd = authorizedRemoteCwd;
          }
        }

        const basePromptText =
          request.continuationMode === 'history' &&
          request.historyContextText &&
          request.historyContextText.trim().length > 0
            ? `${request.historyContextText.trim()}\n\n${request.promptText.trim()}`
            : request.promptText.trim();
        const effectivePromptText =
          request.adapterKind === 'acp-stdio' &&
          request.remoteSystemPromptOverride !== undefined &&
          request.remoteSystemPromptOverride.trim().length > 0
            ? `${request.remoteSystemPromptOverride.trim()}\n\n${basePromptText}`
            : basePromptText;

        const maxOutputBytes = request.maxOutputBytes ?? DEFAULT_REMOTE_MAX_OUTPUT_BYTES;
        const timeoutMs = request.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;

        let acpCollectedText = '';
        let acpCollectedBytes = 0;
        let acpOutputOverflow = false;
        let acpSawUnexpectedTool = false;
        let acpSawModelDrift = false;

        if (request.adapterKind === 'cli-stream-json') {
          if (!isCliStreamAgentId(request.agentId)) {
            return {
              ok: false,
              stopReason: 'failed',
              errorCode: 'REMOTE_UNSUPPORTED',
              error: 'CLI stream adapter is not supported for this agent.',
              upstreamStarted: false,
              usageKnown: false,
            };
          }
          remoteSession = new CliStreamSession({
            agent: request.agentId,
            cwd: targetCwd,
            remotePlanOnly: true,
            ...(request.remoteSystemPromptOverride !== undefined
              ? { remoteSystemPromptOverride: request.remoteSystemPromptOverride }
              : {}),
            requireExactResume: request.continuationMode === 'exact',
            ...(verifiedBindingUpstreamId ? { resumeSessionId: verifiedBindingUpstreamId } : {}),
            ...(readiness.cliPath ? { cliPathOverride: readiness.cliPath } : {}),
            ...(options.listAgentsOptions?.pathDirs
              ? { pathDirs: options.listAgentsOptions.pathDirs }
              : {}),
            ...(options.listAgentsOptions?.home ? { home: options.listAgentsOptions.home } : {}),
            timeoutMs,
            maxOutputBytes,
            ...(options.onRemoteSpawnAudit ? { onSpawnAudit: options.onRemoteSpawnAudit } : {}),
          });
        } else {
          const spawnOverride = options.resolveSpawnOverride?.(request.agentId);
          const expectedModelSlug = normalizeModelSlug(request.agentId, request.modelId);
          const acpSession = new AgentSession({
            agent: request.agentId,
            cwd: targetCwd,
            mcpServers: [],
            remotePlanOnly: true,
            answerOnly: true,
            allowNewFallback: false,
            ...(verifiedBindingUpstreamId ? { resume: verifiedBindingUpstreamId } : {}),
            ...(spawnOverride ? { spawnOverride } : {}),
            stallMs: timeoutMs,
            onUpdate: (update) => {
              const kind = String(update['sessionUpdate'] ?? '');
              if (kind === 'tool_call' || kind === 'tool_call_update') {
                acpSawUnexpectedTool = true;
                stopTree(acpSession.child);
                return;
              }
              if (kind === 'config_option_update' && Array.isArray(update['configOptions'])) {
                const modelOpt = (
                  update['configOptions'] as readonly Record<string, unknown>[]
                ).find((o) => o?.['id'] === 'model' || o?.['category'] === 'model');
                const val =
                  typeof modelOpt?.['currentValue'] === 'string'
                    ? modelOpt['currentValue'].trim()
                    : '';
                if (
                  expectedModelSlug.length > 0 &&
                  (val.length === 0 ||
                    normalizeModelSlug(request.agentId, val) !== expectedModelSlug)
                ) {
                  acpSawModelDrift = true;
                  stopTree(acpSession.child);
                  return;
                }
              }
              if (kind === 'agent_message_chunk') {
                const content = update['content'] as Record<string, unknown> | undefined;
                if (content?.['type'] === 'text' && typeof content['text'] === 'string') {
                  const chunk = content['text'];
                  acpCollectedBytes += Buffer.byteLength(chunk, 'utf8');
                  if (acpCollectedBytes > maxOutputBytes) {
                    acpOutputOverflow = true;
                    stopTree(acpSession.child);
                    return;
                  }
                  acpCollectedText += chunk;
                }
              }
              // Intentionally ignore agent_thought_chunk, plan, notice, etc. (assistant text ONLY).
            },
          });
          remoteSession = acpSession;
        }

        runEntry.session = remoteSession;
        if (runEntry.cancelled) {
          return {
            ok: false,
            stopReason: 'cancelled',
            errorCode: 'CANCELLED',
            error: 'Turn cancelled.',
            upstreamStarted: false,
            usageKnown: false,
          };
        }

        if (trackedBindingRefId) {
          options.acpBindings?.markTurnInFlight(trackedBindingRefId);
        }

        await remoteSession.start();

        if (runEntry.cancelled) {
          if (trackedBindingRefId) {
            options.acpBindings?.markTurnIdle(trackedBindingRefId);
          }
          return {
            ok: false,
            stopReason: 'cancelled',
            errorCode: 'CANCELLED',
            error: 'Turn cancelled.',
            upstreamStarted: false,
            usageKnown: false,
          };
        }

        const expectedModelSlug = normalizeModelSlug(request.agentId, request.modelId);
        if (
          request.modelId.trim().length === 0 ||
          expectedModelSlug.length === 0 ||
          expectedModelSlug === 'default' ||
          expectedModelSlug === 'unknown'
        ) {
          if (trackedBindingRefId) options.acpBindings?.markTurnIdle(trackedBindingRefId);
          return {
            ok: false,
            stopReason: 'failed',
            errorCode: 'MODEL_MISMATCH',
            error: 'Pinned remote ACP route requires an explicit, non-empty model identifier.',
            upstreamStarted: false,
            usageKnown: false,
          };
        }

        if (remoteSession instanceof CliStreamSession) {
          await remoteSession.setConfigOption('model', request.modelId);
        } else {
          const hasModelConfig = remoteSession.info?.configOptions?.some(
            (o) => o.id === 'model' || o.category === 'model',
          );
          if (!hasModelConfig) {
            if (trackedBindingRefId) options.acpBindings?.markTurnIdle(trackedBindingRefId);
            return {
              ok: false,
              stopReason: 'failed',
              errorCode: 'MODEL_MISMATCH',
              error: 'ACP agent did not expose affirmative model selection evidence.',
              upstreamStarted: false,
              usageKnown: false,
            };
          }
          await remoteSession.setConfigOption('model', request.modelId);
          const updatedModel = remoteSession.info?.configOptions?.find(
            (o) => o.id === 'model' || o.category === 'model',
          )?.currentValue;
          if (
            typeof updatedModel !== 'string' ||
            updatedModel.trim().length === 0 ||
            normalizeModelSlug(request.agentId, updatedModel) !== expectedModelSlug
          ) {
            if (trackedBindingRefId) options.acpBindings?.markTurnIdle(trackedBindingRefId);
            return {
              ok: false,
              stopReason: 'failed',
              errorCode: 'MODEL_MISMATCH',
              error: 'ACP agent could not affirmatively confirm the pinned model.',
              upstreamStarted: false,
              usageKnown: false,
            };
          }
        }
        if (request.effort && request.effort.trim().length > 0) {
          if (remoteSession instanceof CliStreamSession) {
            await remoteSession.setConfigOption('reasoningEffort', request.effort);
          } else {
            await remoteSession
              .setConfigOption('reasoningEffort', request.effort)
              .catch(() => null);
          }
        }

        let stopReason: string;
        if (remoteSession instanceof CliStreamSession) {
          stopReason = await remoteSession.prompt([{ type: 'text', text: effectivePromptText }]);
        } else {
          // Reset answer buffers immediately before prompt() so any replay or greeting chunks
          // emitted during initialize / session/resume / session/load / setConfigOption can never
          // leak into the phone reply.
          acpCollectedText = '';
          acpCollectedBytes = 0;
          acpOutputOverflow = false;
          acpSawUnexpectedTool = false;
          acpUpstreamStarted = true;
          stopReason = await remoteSession.prompt([{ type: 'text', text: effectivePromptText }]);
        }

        const upstreamStarted =
          remoteSession instanceof CliStreamSession
            ? remoteSession.wasUpstreamStarted()
            : acpUpstreamStarted;

        if (runEntry.cancelled || stopReason === 'cancelled') {
          if (trackedBindingRefId) {
            options.acpBindings?.markTurnIdle(trackedBindingRefId);
          }
          return {
            ok: false,
            stopReason: 'cancelled',
            errorCode: 'CANCELLED',
            error: 'Turn cancelled.',
            upstreamStarted,
            usageKnown: false,
          };
        }

        if (acpOutputOverflow) {
          if (trackedBindingRefId) options.acpBindings?.markTurnIdle(trackedBindingRefId);
          return {
            ok: false,
            stopReason: 'failed',
            errorCode: 'EXECUTION_FAILED',
            error: 'Remote reply exceeded maximum allowed length.',
            upstreamStarted,
            usageKnown: false,
          };
        }

        if (acpSawUnexpectedTool) {
          const unexpectedToolMsg =
            request.remoteSystemPromptOverride !== undefined
              ? 'Remote Telegram turns cannot execute agent tools directly. No agent tools were allowed.'
              : 'Agent attempted a tool call during a replies-only turn.';
          if (trackedBindingRefId) {
            options.acpBindings?.quarantineBinding(trackedBindingRefId, unexpectedToolMsg);
          }
          return {
            ok: false,
            stopReason: 'failed',
            errorCode: 'REMOTE_POLICY_VIOLATION',
            error: unexpectedToolMsg,
            upstreamStarted,
            usageKnown: false,
          };
        }

        if (acpSawModelDrift) {
          if (trackedBindingRefId) {
            options.acpBindings?.quarantineBinding(
              trackedBindingRefId,
              'ACP agent drifted away from the pinned model during the remote turn.',
            );
          }
          return {
            ok: false,
            stopReason: 'failed',
            errorCode: 'MODEL_MISMATCH',
            error: 'ACP agent drifted away from the pinned Telegram model route.',
            upstreamStarted,
            usageKnown: false,
          };
        }

        if (remoteSession instanceof CliStreamSession) {
          if (!remoteSession.didReceiveValidInit()) {
            if (trackedBindingRefId) {
              options.acpBindings?.quarantineBinding(
                trackedBindingRefId,
                'Agent exited without verified initialization evidence.',
              );
            }
            return {
              ok: false,
              stopReason: 'failed',
              errorCode: 'REMOTE_POLICY_VIOLATION',
              error: 'ACP agent completed without verified initialization.',
              upstreamStarted,
              usageKnown: false,
            };
          }
          const observedInitModel = remoteSession.getObservedInitModel();
          const observedModels = remoteSession.getObservedModels();
          const allModelsMatch =
            observedInitModel !== null &&
            observedModels.length > 0 &&
            !remoteSession.didObserveAmbiguousModel() &&
            observedModels.every(
              (m) => normalizeModelSlug(request.agentId, m) === expectedModelSlug,
            );
          if (!allModelsMatch) {
            if (trackedBindingRefId) {
              options.acpBindings?.quarantineBinding(
                trackedBindingRefId,
                'Agent lacked affirmative matching effective model identity.',
              );
            }
            return {
              ok: false,
              stopReason: 'failed',
              errorCode: 'MODEL_MISMATCH',
              error: 'ACP agent did not affirmatively confirm the pinned Telegram model.',
              upstreamStarted,
              usageKnown: false,
            };
          }
        } else {
          // Re-verify affirmative model identity after native ACP prompt completes.
          const finalModel = remoteSession.info?.configOptions?.find(
            (o) => o.id === 'model' || o.category === 'model',
          )?.currentValue;
          if (
            typeof finalModel !== 'string' ||
            finalModel.trim().length === 0 ||
            normalizeModelSlug(request.agentId, finalModel) !== expectedModelSlug
          ) {
            if (trackedBindingRefId) {
              options.acpBindings?.quarantineBinding(
                trackedBindingRefId,
                'Native ACP agent lacked affirmative matching effective model identity.',
              );
            }
            return {
              ok: false,
              stopReason: 'failed',
              errorCode: 'MODEL_MISMATCH',
              error: 'ACP agent did not affirmatively confirm the pinned Telegram model.',
              upstreamStarted,
              usageKnown: false,
            };
          }
        }

        const replyText = (
          remoteSession instanceof CliStreamSession
            ? remoteSession.getCollectedText()
            : acpCollectedText
        ).trim();

        if (replyText.length === 0) {
          if (trackedBindingRefId) options.acpBindings?.markTurnIdle(trackedBindingRefId);
          return {
            ok: false,
            stopReason: 'failed',
            errorCode: 'EMPTY_ANSWER',
            error: 'ACP agent returned an empty reply.',
            upstreamStarted,
            usageKnown: false,
          };
        }

        const finalUpstreamId = remoteSession.getVerifiedUpstreamSessionId();
        let persistedRefId = trackedBindingRefId;
        let persistedRevision = request.expectedBindingRevision;

        if (
          options.acpBindings &&
          finalUpstreamId &&
          !isSyntheticOrInvalidUpstreamSessionId(finalUpstreamId, request.agentId)
        ) {
          try {
            const saved = options.acpBindings.upsertVerifiedBinding({
              profileId: request.profileId,
              catalogProjectId: request.catalogProjectId,
              timelineProjectId: request.timelineProjectId,
              sessionId: request.sessionId,
              conversationId: request.conversationId,
              agentId: request.agentId,
              adapterKind: request.adapterKind,
              upstreamSessionId: finalUpstreamId,
              modelId: canonicalizeAcpModelId(request.agentId, request.modelId),
              ...(request.effort ? { effort: request.effort } : {}),
              workspaceCwd: targetCwd,
              ...(request.joyCodeIndexRevision
                ? { joyCodeIndexRevision: request.joyCodeIndexRevision }
                : {}),
              continuationMode: 'exact',
              configGeneration:
                request.expectedConfigGeneration !== undefined &&
                Number.isInteger(request.expectedConfigGeneration) &&
                request.expectedConfigGeneration >= 1
                  ? request.expectedConfigGeneration
                  : 1,
              ...(trackedBindingRefId ? { expectedBindingRefId: trackedBindingRefId } : {}),
            });
            persistedRefId = saved.bindingRefId;
            persistedRevision = saved.bindingRevision;
          } catch (bindingErr) {
            if (bindingErr instanceof AcpBindingError && bindingErr.code === 'BINDING_COLLISION') {
              return {
                ok: false,
                stopReason: 'failed',
                errorCode: 'BINDING_COLLISION',
                error: 'Upstream session handle conflicted with another project or conversation.',
                upstreamStarted,
                usageKnown: false,
              };
            }
            if (trackedBindingRefId) options.acpBindings.markTurnIdle(trackedBindingRefId);
          }
        } else if (trackedBindingRefId) {
          options.acpBindings?.markTurnIdle(trackedBindingRefId);
        }

        // Invalidate any stale in-memory desktop session cache so the next desktop turn
        // restores the newly advanced upstream session seamlessly.
        invalidateDesktopSessionCache(request.conversationId);

        return {
          ok: true,
          replyText,
          stopReason: 'end_turn',
          ...(persistedRefId ? { bindingRefId: persistedRefId } : {}),
          ...(persistedRevision !== undefined ? { bindingRevision: persistedRevision } : {}),
          continuationMode: request.continuationMode,
          modelId: canonicalizeAcpModelId(request.agentId, request.modelId),
          upstreamStarted,
          usageKnown: false,
        };
      } catch (error) {
        const upstreamStarted =
          remoteSession instanceof CliStreamSession
            ? remoteSession.wasUpstreamStarted()
            : acpUpstreamStarted;
        if (runEntry.cancelled) {
          if (trackedBindingRefId) options.acpBindings?.markTurnIdle(trackedBindingRefId);
          return {
            ok: false,
            stopReason: 'cancelled',
            errorCode: 'CANCELLED',
            error: 'Turn cancelled.',
            upstreamStarted,
            usageKnown: false,
          };
        }
        const rawCode = String((error as { code?: unknown } | null)?.code ?? '');
        const sawRuntimeToolsBreach =
          rawCode === 'remote-policy-breach' ||
          (remoteSession instanceof CliStreamSession && remoteSession.didSeeNonEmptyRemoteTools());
        const sawInitProtocolBreach =
          rawCode === 'init-missing' ||
          rawCode === 'init-invalid' ||
          rawCode === 'duplicate-init' ||
          rawCode === 'premature-output';
        const sawModelBreach =
          rawCode === 'invalid-model' ||
          rawCode === 'model-mismatch' ||
          rawCode === 'model-identity-missing';
        let errorCode: AcpRemoteErrorCode = 'EXECUTION_FAILED';
        if (rawCode === 'not-installed') errorCode = 'AGENT_NOT_INSTALLED';
        else if (rawCode === 'sign-in') errorCode = 'AGENT_NOT_AUTHENTICATED';
        else if (rawCode === 'remote-policy-unsupported') errorCode = 'REMOTE_UNSUPPORTED';
        else if (
          sawRuntimeToolsBreach ||
          sawInitProtocolBreach ||
          rawCode === 'remote-policy-violation'
        ) {
          errorCode = 'REMOTE_POLICY_VIOLATION';
        } else if (rawCode === 'exact-resume-unsupported') errorCode = 'EXACT_RESUME_UNSUPPORTED';
        else if (rawCode === 'exact-resume-failed') errorCode = 'EXACT_RESUME_FAILED';
        else if (rawCode === 'exact-resume-mismatch') errorCode = 'EXACT_RESUME_MISMATCH';
        else if (sawModelBreach) errorCode = 'MODEL_MISMATCH';
        else if (rawCode === 'empty-turn') errorCode = 'EMPTY_ANSWER';
        else if (rawCode === 'timeout' || rawCode === 'agent-stalled') errorCode = 'TIMEOUT';

        if (trackedBindingRefId) {
          if (
            errorCode === 'EXACT_RESUME_MISMATCH' ||
            sawRuntimeToolsBreach ||
            rawCode === 'remote-policy-violation' ||
            sawInitProtocolBreach ||
            (sawModelBreach && upstreamStarted)
          ) {
            options.acpBindings?.quarantineBinding(
              trackedBindingRefId,
              sanitizeRemoteErrorMessage(error instanceof Error ? error.message : String(error)),
            );
          } else {
            options.acpBindings?.markTurnIdle(trackedBindingRefId);
          }
        }

        const safeErrorMessage =
          rawCode === 'remote-policy-violation' && !sawRuntimeToolsBreach
            ? request.remoteSystemPromptOverride !== undefined
              ? 'Remote Telegram turns cannot execute agent tools directly. No agent tools were allowed.'
              : 'Telegram runs in replies-only mode — tool or edit requests stay on desktop.'
            : sanitizeRemoteErrorMessage(error instanceof Error ? error.message : String(error));

        return {
          ok: false,
          stopReason: 'failed',
          errorCode,
          error: safeErrorMessage,
          upstreamStarted,
          usageKnown: false,
        };
      } finally {
        if (remoteSession) {
          remoteSession.close({ now: true });
          await remoteSession.ended(2000);
        }
        activeRemoteRuns.delete(request.remoteRunId);
        if (activeRemoteByConversation.get(request.conversationId) === request.remoteRunId) {
          activeRemoteByConversation.delete(request.conversationId);
        }
      }
    },

    async cancelRemotePrompt(
      request: AcpRemoteCancelRequest,
    ): Promise<{ readonly cancelled: boolean }> {
      const matched: ActiveRemoteRunEntry[] = [];
      for (const entry of activeRemoteRuns.values()) {
        const idMatches =
          entry.remoteRunId === request.remoteRunId ||
          (entry.parentRemoteRunId !== undefined &&
            entry.parentRemoteRunId === request.remoteRunId);
        if (!idMatches) continue;
        if (request.requestId && entry.requestId !== request.requestId) {
          continue;
        }
        if (request.conversationId && entry.conversationId !== request.conversationId) {
          continue;
        }
        matched.push(entry);
      }
      if (matched.length === 0) return { cancelled: false };

      for (const entry of matched) {
        entry.cancelled = true;
        const session = entry.session;
        if (session) {
          await session.cancel().catch(() => {});
          stopTree(session.child);
          await session.ended(2000);
        }
      }
      return { cancelled: true };
    },

    async steer(request: AcpSteerRequest): Promise<{ readonly steered: boolean }> {
      const entry = conversations.get(request.conversationId);
      if (!entry || !entry.inFlight) return { steered: false };
      const outcome = await entry.session.steer([{ type: 'text', text: request.text }]);
      return { steered: outcome === 'injected' };
    },

    async cancel(request: AcpCancelRequest): Promise<void> {
      const entry = conversations.get(request.conversationId);
      if (!entry) return;
      entry.cancelled = true;
      flushPendingText(entry);
      const observedUpstreamId = entry.session.getVerifiedUpstreamSessionId();
      if (
        observedUpstreamId &&
        !isSyntheticOrInvalidUpstreamSessionId(observedUpstreamId, entry.agentId)
      ) {
        lastUpstreamByConversation.set(request.conversationId, {
          agentId: entry.agentId,
          upstreamSessionId: observedUpstreamId,
          workspaceCwd: entry.workspaceCwd,
        });
      }
      for (const [permId, perm] of pendingPermissions) {
        if (perm.conversationId === request.conversationId) {
          pendingPermissions.delete(permId);
          perm.resolve(null);
        }
      }
      await entry.session.cancel().catch(() => {});
      if (request.forceStop === true) {
        stopTree(entry.session.child);
        entry.session.close({ now: true });
        conversations.delete(request.conversationId);
      }
    },

    async resolvePermission(request: AcpPermissionResolutionRequest): Promise<void> {
      const pending = pendingPermissions.get(request.permissionId);
      if (!pending) return;
      pendingPermissions.delete(request.permissionId);
      const outcome = request.outcome as string;
      if (outcome === 'allow_always') {
        autoApproveByConversation.set(pending.conversationId, true);
        const entry = conversations.get(pending.conversationId);
        if (entry) entry.autoApprove = true;
        const always =
          pending.options.find((o) => o.kind === 'allow_always') ??
          pending.options.find((o) => o.kind === 'allow_once') ??
          pending.options[0];
        pending.resolve(always?.optionId ?? null);
        // BUG-P13-JC-06: Immediately flush all other parallel pending permissions
        // queued for the same conversation so they never deadlock waiting on UI.
        flushPendingPermissionsForConversation(pending.conversationId);
      } else if (outcome === 'allow_once') {
        const allow =
          pending.options.find((o) => o.kind === 'allow_once') ??
          pending.options.find((o) => o.kind === 'allow_always') ??
          pending.options[0];
        pending.resolve(allow?.optionId ?? null);
      } else {
        const reject =
          pending.options.find((o) => o.kind === 'reject_once' && o.optionId.length > 0) ??
          pending.options.find((o) => o.kind.startsWith('reject') && o.optionId.length > 0);
        pending.resolve(reject?.optionId ?? null);
      }
    },

    setAutoApprove(conversationId: string, enabled: boolean): void {
      autoApproveByConversation.set(conversationId, enabled);
      writePolicyByConversation.set(
        conversationId,
        enabled ? 'auto-apply-reversible' : 'staged-proposal',
      );
      const entry = conversations.get(conversationId);
      if (entry) {
        entry.autoApprove = enabled;
        entry.writeApprovalPolicy = enabled ? 'auto-apply-reversible' : 'staged-proposal';
      }
      options
        .liveMcpBridge?.()
        ?.setWriteApprovalPolicy(enabled ? 'auto-apply-reversible' : 'staged-proposal');
      if (enabled) {
        flushPendingPermissionsForConversation(conversationId);
      }
    },

    async requestLiveProposalApproval(
      proposal: LiveEditorStagedProposal,
      signal: AbortSignal,
    ): Promise<LiveProposalApprovalVerdict> {
      const activeEntry = [...conversations.values()].find(
        (entry) => entry.inFlight && entry.activeSink !== null,
      );
      if (!activeEntry || signal.aborted || activeEntry.cancelled) return 'deferred';
      flushPendingText(activeEntry);
      // S8: When autoApprove is enabled, approve live joy_edit writes in 0 ms inside Main.
      if (activeEntry.autoApprove) {
        return 'approved';
      }
      const permissionId = sanitizeStreamId(`live-prop-${proposal.proposalId}`, 'perm');
      const callId = sanitizeStreamCallId(proposal.proposalId, 'prop');
      const optionsList = [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Allow for session', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
      ];
      return new Promise<LiveProposalApprovalVerdict>((resolveVerdict) => {
        let settled = false;
        const finish = (verdict: LiveProposalApprovalVerdict): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          pendingPermissions.delete(permissionId);
          resolveVerdict(verdict);
        };
        const onAbort = () => {
          finish('deferred');
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted || activeEntry.cancelled) {
          finish('deferred');
          return;
        }
        pendingPermissions.set(permissionId, {
          permissionId,
          conversationId: activeEntry.conversationId,
          options: optionsList,
          resolve: (optionId) => {
            if (optionId === 'allow_always') finish('allow-session');
            else if (optionId === 'allow_once') finish('approved');
            else finish('rejected');
          },
        });
        emitStream(activeEntry, {
          type: 'approval',
          callId,
          approvalId: permissionId,
        });
        emitUi(activeEntry, {
          kind: 'permission-request',
          conversationId: activeEntry.conversationId,
          requestId: activeEntry.activeRequestId ?? 'acp-req',
          permissionId,
          callId,
          title: `${proposal.toolName}: ${proposal.summary}`,
          toolKind: 'edit',
          toolName: proposal.toolName,
          summary: proposal.summary,
          destructive: proposal.destructive,
          arguments: proposal.arguments,
          options: optionsList,
        });
      });
    },

    emitExportCompleted(
      exportReceipt: AcpExportReceipt,
      scope?: { readonly projectId?: string | undefined },
    ): boolean {
      const targetProjectId = scope?.projectId?.trim();
      if (!targetProjectId) return false;
      for (const entry of conversations.values()) {
        if (!entry.inFlight || !entry.activeSink || entry.cancelled) continue;
        if (!entry.activeBindingScope) continue;
        if (
          entry.activeBindingScope.catalogProjectId !== targetProjectId &&
          entry.activeBindingScope.timelineProjectId !== targetProjectId
        ) {
          continue;
        }
        emitUi(entry, {
          kind: 'export-completed',
          conversationId: entry.conversationId,
          requestId: entry.activeRequestId ?? 'acp-req',
          exportReceipt,
        });
        return true;
      }
      return false;
    },

    getActiveTurnScope(targetProjectId?: string) {
      const normalizedTarget = targetProjectId?.trim();
      if (!normalizedTarget) return undefined;
      for (const entry of conversations.values()) {
        if (!entry.inFlight || entry.cancelled || !entry.activeBindingScope) continue;
        if (
          entry.activeBindingScope.catalogProjectId !== normalizedTarget &&
          entry.activeBindingScope.timelineProjectId !== normalizedTarget
        ) {
          continue;
        }
        return {
          conversationId: entry.conversationId,
          requestId: entry.activeRequestId ?? 'acp-req',
          catalogProjectId: entry.activeBindingScope.catalogProjectId,
          timelineProjectId: entry.activeBindingScope.timelineProjectId,
          sessionId: entry.activeBindingScope.sessionId,
        };
      }
      return undefined;
    },

    cancelAllActiveTurns(): void {
      for (const [permId, perm] of pendingPermissions) {
        pendingPermissions.delete(permId);
        perm.resolve(null);
      }
      for (const entry of conversations.values()) {
        if (!entry.inFlight) continue;
        entry.cancelled = true;
        flushPendingText(entry);
        emitStream(entry, { type: 'terminal', status: 'cancelled' });
        const closeFallback = () => {
          try {
            entry.session.close({ now: true });
          } catch {
            /* ignore close failure during cancellation */
          }
        };
        try {
          Promise.resolve(entry.session.cancel()).catch(closeFallback);
        } catch {
          closeFallback();
        }
        entry.inFlight = false;
        entry.activeSink = null;
      }
      for (const [remoteRunId, remote] of activeRemoteRuns) {
        remote.cancelled = true;
        activeRemoteRuns.delete(remoteRunId);
        remote.session?.close({ now: true });
      }
    },

    dispose(): void {
      for (const [permId, perm] of pendingPermissions) {
        pendingPermissions.delete(permId);
        perm.resolve(null);
      }
      for (const [remoteRunId, remote] of activeRemoteRuns) {
        remote.cancelled = true;
        activeRemoteRuns.delete(remoteRunId);
        remote.session?.close({ now: true });
      }
      activeRemoteByConversation.clear();
      for (const [conversationId, entry] of conversations) {
        flushPendingText(entry);
        conversations.delete(conversationId);
        entry.session.close({ now: true });
      }
      options.dailiesBroker?.dispose();
    },
  };
}
