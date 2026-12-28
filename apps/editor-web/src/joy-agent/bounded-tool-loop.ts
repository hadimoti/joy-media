import {
  createModelVisibleJoyCodeProposalParameters,
  listModelVisibleJoyCodeOperationKinds,
  validateJoyCodeModelPlan,
  type JoyCodeOperationKind,
} from '@joy-media/agent-tools';
import {
  CEILING_JOY_AGENT_POLICY,
  JoyAgentPolicyError,
  ReadConcurrencyGate,
  assertJoyAgentPermission,
  compactClosedContextChains,
  createJoyAgentBudgetLedger,
  evaluateJoyAgentPermission,
  resolveJoyAgentPolicy,
  type CompactClosedContextResult,
  type JoyAgentBudgetLedger,
  type JoyAgentBudgetPolicy,
  type JoyAgentBudgetPolicyInput,
  type JoyAgentBudgetUsageInput,
  type JoyAgentPermissionClass,
  type JoyAgentPermissionPolicy,
  type JoyContextMessage,
  type JoyPreservedAuthority,
} from '@joy-media/joy-agent-engine';
import { JOY_CAPTION_TEMPLATES } from '@joy-media/captions-core';
import { TEXT_TEMPLATES } from '../text-template-catalog.js';
import { HostRpcError, type HostRpcJson } from './host-rpc.js';
import { QC_DEFAULT_RUN_FRAME_BUDGET } from './qc-request-intent.js';
import { isSafeJoyAgentRunOpaqueId } from './run-events.js';
import {
  GENERATION_ASPECTS,
  GENERATION_MAX_SECONDS,
  GENERATION_PROMPT_MAX_CHARS,
  STOCK_ID_PATTERN,
  STOCK_PROVIDER_CHOICES,
  STOCK_SEARCH_KINDS,
  isJoyAgentHostToolName,
  type JoyAgentHostToolName,
} from './host-tool-contract.js';

export { JOY_AGENT_HOST_TOOL_NAMES } from './host-tool-contract.js';
export type { JoyAgentHostToolName } from './host-tool-contract.js';

export type BrowserProposal = ReturnType<typeof validateBrowserProposal>;

export interface BrowserPreparedProposal {
  readonly summary: string;
  readonly baseRevision: string;
  readonly changeSetId: string;
  readonly operationDigest: string;
  readonly bindingDigest: string;
  readonly operationCount: number;
}

export type BrowserToolExchangeOutcome =
  | { readonly kind: 'prepared'; readonly proposal: BrowserPreparedProposal }
  | {
      readonly kind: 'generation';
      readonly requestId: string;
      readonly mediaKind: 'image' | 'video';
    }
  | { readonly kind: 'answer'; readonly text: string }
  | { readonly kind: 'clarification'; readonly question: string };

/** Alias retained for callers which describe the Worker-facing host boundary. */
export type BrowserAgentHostToolName = JoyAgentHostToolName;

export interface BrowserAgentToolDefinition {
  readonly type: 'function';
  readonly function: {
    readonly name: JoyAgentHostToolName;
    readonly description: string;
    /** OpenAI-compatible strict tool definitions set this when all fields are required. */
    readonly strict?: true;
    readonly parameters: Readonly<Record<string, unknown>>;
  };
}

/** A frozen pair so a caller can give the provider and parser the same allowlist. */
export interface BrowserAgentToolCatalog {
  readonly allowedToolNames: readonly JoyAgentHostToolName[];
  readonly tools: readonly BrowserAgentToolDefinition[];
}

export type BrowserAgentHostCall = (
  method: JoyAgentHostToolName,
  args: HostRpcJson,
) => Promise<HostRpcJson>;

/**
 * Explicit 5-class permission mapping for every browser host tool (`local-read`,
 * `upload`, `network`, `generation`, `edit`). Only independent `local-read`
 * snapshot reads may share bounded concurrency via `ReadConcurrencyGate`.
 */
const HOST_TOOL_PERMISSION_CLASSES: Readonly<
  Record<JoyAgentHostToolName, JoyAgentPermissionClass>
> = Object.freeze({
  read_project_context: 'local-read',
  update_plan_steps: 'local-read',
  media_describe: 'local-read',
  media_observe: 'local-read',
  media_frames: 'local-read',
  media_transcript: 'local-read',
  evidence_read: 'local-read',
  evidence_coverage: 'local-read',
  qc_report_read: 'local-read',
  media_frames_view: 'upload',
  media_contact_sheet: 'upload',
  stock_search: 'network',
  stock_import: 'network',
  generate_media: 'generation',
  local_visual_models: 'local-generation',
  local_visual_status: 'local-generation',
  local_visual_generate: 'local-generation',
  validate_proposal: 'edit',
  qc_repair_run: 'edit',
  attach_generated_media: 'edit',
  look_apply: 'edit',
  look_update: 'edit',
  look_reset_overrides: 'edit',
  look_detach: 'edit',
});

export function permissionClassForHostTool(name: JoyAgentHostToolName): JoyAgentPermissionClass {
  return HOST_TOOL_PERMISSION_CLASSES[name];
}

export function isIndependentLocalReadHostTool(name: JoyAgentHostToolName): boolean {
  return HOST_TOOL_PERMISSION_CLASSES[name] === 'local-read';
}

/**
 * Extracts honest token usage from a provider response envelope. Never fabricates
 * zero token counts when the provider omits usage counters.
 */
export function extractProviderUsage(envelope: unknown): JoyAgentBudgetUsageInput {
  if (!isRecord(envelope) || !isRecord(envelope.usage)) {
    return { accuracy: 'unknown' };
  }
  const usage = envelope.usage;
  const readCount = (keys: readonly string[]): number | undefined => {
    for (const key of keys) {
      const candidate = usage[key];
      if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0) {
        return candidate;
      }
    }
    return undefined;
  };
  const inputTokens = readCount(['prompt_tokens', 'input_tokens', 'inputTokens']);
  const outputTokens = readCount(['completion_tokens', 'output_tokens', 'outputTokens']);
  const totalTokens = readCount(['total_tokens', 'totalTokens']);
  if (inputTokens === undefined || outputTokens === undefined) {
    return { accuracy: 'unknown' };
  }
  const resolvedTotal = totalTokens ?? inputTokens + outputTokens;
  if (resolvedTotal > 1_000_000_000) {
    return { accuracy: 'unknown' };
  }
  return {
    accuracy: 'measured',
    inputTokens,
    outputTokens,
    totalTokens: resolvedTotal,
  };
}

export class ToolLimitError extends Error {
  constructor() {
    super('Provider tool limit reached before a valid result');
  }
}
const MAX_TOOL_RESULT_BYTES = 65_536;
const MAX_MODEL_ANSWER_CHARS = 8_192;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const SHA_256 = /^[a-f0-9]{64}$/;
const MAX_OBSERVATION_RANGE_US = 6 * 60 * 60 * 1_000_000;
const MAX_OBSERVATION_TIME_US = Number.MAX_SAFE_INTEGER - MAX_OBSERVATION_RANGE_US;
const MAX_OBSERVATION_FRAMES = 512;
const MAX_OBSERVATION_METADATA_BYTES = 32 * 1024;
const MAX_OBSERVATION_PAGE_SIZE = 128;
const MAX_OBSERVATION_CURSOR = 2_097_152;
const MAX_QC_FRAMES_PER_TOOL_CALL = 16;
const DEFAULT_MAX_QC_FRAMES_PER_RUN = QC_DEFAULT_RUN_FRAME_BUDGET;
const MAX_QC_FRAMES_PER_RUN = 48;
/** Generated media (T-C04): the per-run defaults are 4 pictures and 1 video; the ceilings bound any caller. */
const DEFAULT_MAX_GENERATED_PICTURES_PER_RUN = 4;
const DEFAULT_MAX_GENERATED_VIDEOS_PER_RUN = 1;
const MAX_GENERATED_PICTURES_PER_RUN = 8;
const MAX_GENERATED_VIDEOS_PER_RUN = 2;
const SAFE_OBSERVATION_IDENTIFIER_PATTERN =
  '^[A-Za-z0-9][A-Za-z0-9._:@=-]*(?:/[A-Za-z0-9][A-Za-z0-9._:@=-]*)*$';

const DEFAULT_BROWSER_AGENT_ALLOWED_TOOL_NAMES = Object.freeze([
  'read_project_context',
  'validate_proposal',
] as const satisfies readonly JoyAgentHostToolName[]);
const READ_ONLY_BROWSER_AGENT_ALLOWED_TOOL_NAMES = Object.freeze([
  'read_project_context',
] as const satisfies readonly JoyAgentHostToolName[]);

function validateAllowedToolNames(
  value: readonly JoyAgentHostToolName[] | undefined,
  defaultValue: readonly JoyAgentHostToolName[],
): readonly JoyAgentHostToolName[] {
  if (value !== undefined && !Array.isArray(value))
    throw new Error('JOY_AGENT_INVALID_ALLOWED_TOOLS');
  const names = value === undefined ? [...defaultValue] : [...value];
  const seen = new Set<JoyAgentHostToolName>();
  for (const name of names) {
    if (!isJoyAgentHostToolName(name) || seen.has(name))
      throw new Error('JOY_AGENT_INVALID_ALLOWED_TOOLS');
    seen.add(name);
  }
  if (names.some((name) => name !== 'read_project_context') && !seen.has('read_project_context'))
    throw new Error('JOY_AGENT_ALLOWED_TOOLS_REQUIRE_READ_PROJECT_CONTEXT');
  return Object.freeze(names);
}

export function validateBrowserProposal(
  value: unknown,
  allowedOperationKinds?: readonly JoyCodeOperationKind[],
) {
  const modelVisible = listModelVisibleJoyCodeOperationKinds();
  const effectiveAllowed =
    allowedOperationKinds === undefined
      ? modelVisible
      : modelVisible.filter((kind) => allowedOperationKinds.includes(kind));
  const plan = value as { summary?: unknown; operations?: unknown } | null;
  const result = validateJoyCodeModelPlan(
    {
      schemaVersion: 1,
      goal: 'Requested edit',
      summary: plan?.summary,
      operations: plan?.operations,
      assumptions: [],
      blockedBy: [],
      requiresHumanDecision: [],
    },
    {
      allowedOperationKinds: effectiveAllowed,
      textTemplateIds: TEXT_TEMPLATES.map((template) => template.id),
      captionTemplateIds: JOY_CAPTION_TEMPLATES.map((template) => template.id),
      transitionIds: ['dissolve', 'wipe', 'slide'],
    },
  );
  if (!result.valid || result.value.operations.length === 0)
    throw new Error('Provider returned invalid proposal operations');
  return { summary: result.value.summary.slice(0, 512), operations: result.value.operations };
}

const READ_PROJECT_CONTEXT_TOOL: BrowserAgentToolDefinition = {
  type: 'function' as const,
  function: {
    name: 'read_project_context',
    description:
      'Read one frozen, paged project context domain. Start with overview; then query tracks, clips, assets, visual-objects, titles, scenes, presets, skills, looks, library, or brief with optional cursor/query. When additional guidance beyond host-attached skills is needed, query skills for the matching guidance (by id, id@v1, or keywords), query presets for current catalog IDs and runnable status, query scenes for read-only 3D hierarchy/cameras/takes/bounds/usages, query library before stock_search, and query looks for applied Living Look instances.',
    parameters: {
      type: 'object',
      properties: {
        domain: {
          type: 'string',
          enum: [
            'overview',
            'brief',
            'tracks',
            'clips',
            'assets',
            'visual-objects',
            'titles',
            'scenes',
            'presets',
            'skills',
            'looks',
            'library',
          ],
        },
        cursor: { type: 'integer', minimum: 0 },
        pageSize: { type: 'integer', minimum: 1, maximum: 32 },
        query: { type: 'string', maxLength: 120 },
      },
      additionalProperties: false,
    },
  },
};

const UPDATE_PLAN_STEPS_TOOL: BrowserAgentToolDefinition = {
  type: 'function' as const,
  function: {
    name: 'update_plan_steps',
    strict: true,
    description:
      'Publish or update a live ordered checklist of 2 to 8 concise steps in the Joy Code panel for multi-step work (planning, multi-part edits, or multi-domain inspection). Call this BEFORE starting step 1 with step 1 marked "in_progress" and upcoming steps marked "pending", then update statuses as steps finish.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          minItems: 2,
          maxItems: 8,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', minLength: 2, maxLength: 90 },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'done', 'failed'],
              },
            },
            required: ['title', 'status'],
            additionalProperties: false,
          },
        },
      },
      required: ['steps'],
      additionalProperties: false,
    },
  },
};

function createValidateProposalTool(
  parameters: NonNullable<ReturnType<typeof createModelVisibleJoyCodeProposalParameters>>,
): BrowserAgentToolDefinition {
  return {
    type: 'function' as const,
    function: {
      name: 'validate_proposal',
      description:
        'Send typed JOY operations to the trusted canonical compiler. The compiler can return structured repair diagnostics. A successful call creates an immutable preview only; it never applies edits.',
      parameters: parameters as unknown as Readonly<Record<string, unknown>>,
    },
  };
}

const MEDIA_DESCRIBE_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'media_describe',
    description:
      'Read bounded, metadata-only facts for one project asset. It never returns a URL, local path, Blob, bytes, or provider credential.',
    strict: true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['assetId'],
      properties: {
        assetId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: SAFE_OBSERVATION_IDENTIFIER_PATTERN,
        },
      },
    },
  },
};

const MEDIA_OBSERVE_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'media_observe',
    description:
      'Request bounded local sampling metadata for one asset range. This does not upload media or assert model comprehension.',
    strict: true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['assetId', 'range', 'mode', 'maxFrames', 'maxMetadataBytes'],
      properties: {
        assetId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: SAFE_OBSERVATION_IDENTIFIER_PATTERN,
        },
        range: {
          type: 'object',
          additionalProperties: false,
          required: ['startUs', 'endUs'],
          properties: {
            startUs: { type: 'integer', minimum: 0, maximum: MAX_OBSERVATION_TIME_US },
            endUs: { type: 'integer', minimum: 0, maximum: MAX_OBSERVATION_TIME_US },
          },
        },
        mode: { type: 'string', enum: ['overview', 'focus', 'exhaustive'] },
        maxFrames: { type: 'integer', minimum: 1, maximum: MAX_OBSERVATION_FRAMES },
        maxMetadataBytes: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_OBSERVATION_METADATA_BYTES,
        },
      },
    },
  },
};

const MEDIA_FRAMES_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'media_frames',
    description:
      'Read one bounded metadata page from an existing observation. It never returns frame pixels, blobs, URLs, or paths.',
    strict: true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['observationId', 'cursor', 'pageSize'],
      properties: {
        observationId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: SAFE_OBSERVATION_IDENTIFIER_PATTERN,
        },
        cursor: { type: 'integer', minimum: 0, maximum: MAX_OBSERVATION_CURSOR },
        pageSize: { type: 'integer', minimum: 1, maximum: MAX_OBSERVATION_PAGE_SIZE },
      },
    },
  },
};

const MEDIA_TRANSCRIPT_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'media_transcript',
    description:
      'Read bounded timestamp and speaker metadata for a transcript range. Transcript word text is intentionally not returned.',
    strict: true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['assetId', 'range', 'cursor', 'pageSize'],
      properties: {
        assetId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: SAFE_OBSERVATION_IDENTIFIER_PATTERN,
        },
        range: {
          type: 'object',
          additionalProperties: false,
          required: ['startUs', 'endUs'],
          properties: {
            startUs: { type: 'integer', minimum: 0, maximum: MAX_OBSERVATION_TIME_US },
            endUs: { type: 'integer', minimum: 0, maximum: MAX_OBSERVATION_TIME_US },
          },
        },
        cursor: { type: 'integer', minimum: 0, maximum: MAX_OBSERVATION_CURSOR },
        pageSize: { type: 'integer', minimum: 1, maximum: MAX_OBSERVATION_PAGE_SIZE },
      },
    },
  },
};

const EVIDENCE_READ_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'evidence_read',
    description:
      'Read one bounded manifest coverage page for locally generated evidence. This reports coverage only, not media data.',
    strict: true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['manifestId', 'pageIndex'],
      properties: {
        manifestId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: SAFE_OBSERVATION_IDENTIFIER_PATTERN,
        },
        pageIndex: { type: 'integer', minimum: 0, maximum: MAX_OBSERVATION_CURSOR },
      },
    },
  },
};

const EVIDENCE_COVERAGE_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'evidence_coverage',
    description:
      'Read aggregate coverage facts for one evidence manifest. It cannot clear, mutate, or export evidence.',
    strict: true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['manifestId'],
      properties: {
        manifestId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: SAFE_OBSERVATION_IDENTIFIER_PATTERN,
        },
      },
    },
  },
};

const QC_REPORT_READ_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'qc_report_read',
    description:
      'Read an owner-saved QC report (pass reportId "latest" for the most recent report). Use its reportId and listed frameIds as the only authority for later frame review. This tool never sends media.',
    strict: true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['reportId', 'includeFindings'],
      properties: {
        reportId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: SAFE_OBSERVATION_IDENTIFIER_PATTERN,
        },
        includeFindings: { type: 'boolean' },
      },
    },
  },
};

const QC_REPAIR_RUN_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'qc_repair_run',
    description:
      'When the user asked to fix QC findings, build one deterministic repair plan and show it for manual approval. After approval JOY applies one undoable change, rechecks only changed ranges, and stops at the saved fix-round limit. Unsupported findings are returned as not repairable.',
    strict: true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {},
    },
  },
};

const MEDIA_FRAMES_VIEW_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'media_frames_view',
    description:
      'Ask JOY to privately send selected frames already listed by a QC report through one consented image review. Returns bounded analysis text, never pixels, data URLs, or paths.',
    strict: true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['reportId', 'frameIds', 'reason'],
      properties: {
        reportId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: SAFE_OBSERVATION_IDENTIFIER_PATTERN,
        },
        frameIds: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_QC_FRAMES_PER_TOOL_CALL,
          items: {
            type: 'string',
            minLength: 1,
            maxLength: 512,
            pattern: SAFE_OBSERVATION_IDENTIFIER_PATTERN,
          },
        },
        reason: { type: 'string', maxLength: 280 },
      },
    },
  },
};

const MEDIA_CONTACT_SHEET_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'media_contact_sheet',
    description:
      'Ask JOY to privately send one contact sheet made from selected frames already listed by a QC report. Returns bounded analysis text, never pixels, data URLs, or paths.',
    strict: true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['reportId', 'frameIds', 'columns'],
      properties: {
        reportId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: SAFE_OBSERVATION_IDENTIFIER_PATTERN,
        },
        frameIds: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_QC_FRAMES_PER_TOOL_CALL,
          items: {
            type: 'string',
            minLength: 1,
            maxLength: 512,
            pattern: SAFE_OBSERVATION_IDENTIFIER_PATTERN,
          },
        },
        columns: { type: 'integer', minimum: 1, maximum: MAX_QC_FRAMES_PER_TOOL_CALL },
      },
    },
  },
};

type ObservationToolName =
  | 'media_describe'
  | 'media_observe'
  | 'media_frames'
  | 'media_transcript'
  | 'evidence_read'
  | 'evidence_coverage'
  | 'qc_report_read'
  | 'qc_repair_run'
  | 'media_frames_view'
  | 'media_contact_sheet';

const OBSERVATION_TOOLS: Readonly<Record<ObservationToolName, BrowserAgentToolDefinition>> = {
  media_describe: MEDIA_DESCRIBE_TOOL,
  media_observe: MEDIA_OBSERVE_TOOL,
  media_frames: MEDIA_FRAMES_TOOL,
  media_transcript: MEDIA_TRANSCRIPT_TOOL,
  evidence_read: EVIDENCE_READ_TOOL,
  evidence_coverage: EVIDENCE_COVERAGE_TOOL,
  qc_report_read: QC_REPORT_READ_TOOL,
  qc_repair_run: QC_REPAIR_RUN_TOOL,
  media_frames_view: MEDIA_FRAMES_VIEW_TOOL,
  media_contact_sheet: MEDIA_CONTACT_SHEET_TOOL,
};

/**
 * Living Look intent tools (R2 / GAP 5). Deterministic host tools: the model
 * names which pack / instance / controls it wants; the trusted host compiles
 * the exact Look plan, stages a reversible preview and returns opaque
 * identities. A successful call is terminal for the turn (like
 * `validate_proposal`) and applies nothing — the operator approves the staged
 * change through the same approval card and Undo as any other agent edit. The
 * ids are pattern-bounded here; the host validates that the pack / instance
 * actually exists and that the control values fit the definition, returning a
 * repairable diagnostic when they do not.
 */
const LOOK_ID_PATTERN = '^[a-z][a-z0-9-]{1,63}$';
const LOOK_INSTANCE_ID_PATTERN = '^look-[A-Za-z0-9][A-Za-z0-9-]{7,64}$';
const LOOK_BINDING_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$';
const LOOK_SLOT_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$';
const LOOK_CONTROL_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$';
const LOOK_ENTITY_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$';

const LOOK_CONTROL_VALUE_SCHEMA = {
  type: 'object',
  description: 'controlId -> value. Values are bounded by the definition control kind.',
  additionalProperties: {
    anyOf: [{ type: 'number' }, { type: 'string', maxLength: 120 }, { type: 'boolean' }],
  },
  propertyNames: { pattern: LOOK_CONTROL_ID_PATTERN },
  maxProperties: 32,
} as const;

const LOOK_ENTITY_BINDINGS_SCHEMA = {
  type: 'object',
  description: 'slotId -> existing visual object id.',
  additionalProperties: { type: 'string', pattern: LOOK_ENTITY_ID_PATTERN },
  propertyNames: { pattern: LOOK_SLOT_ID_PATTERN },
  maxProperties: 32,
} as const;

const LOOK_APPLY_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'look_apply',
    description:
      'Apply one built-in Living Look to the root composition. The host compiles it deterministically and stages a reversible preview for operator approval; it never applies the edit itself.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['definitionId', 'entityBindings', 'controlValues'],
      properties: {
        definitionId: { type: 'string', pattern: LOOK_ID_PATTERN, maxLength: 64 },
        entityBindings: LOOK_ENTITY_BINDINGS_SCHEMA,
        controlValues: LOOK_CONTROL_VALUE_SCHEMA,
      },
    },
  },
};

const LOOK_UPDATE_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'look_update',
    description:
      'Adjust an already-applied Living Look instance: change its control values and/or its entity bindings. Get the instanceId (and its current control values / bindings / overrides) from read_project_context domain=looks. The host recompiles the pinned definition and stages a reversible preview for approval.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instanceId'],
      properties: {
        instanceId: { type: 'string', pattern: LOOK_INSTANCE_ID_PATTERN, maxLength: 80 },
        nextControlValues: LOOK_CONTROL_VALUE_SCHEMA,
        nextEntityBindings: LOOK_ENTITY_BINDINGS_SCHEMA,
      },
    },
  },
};

const LOOK_RESET_OVERRIDES_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'look_reset_overrides',
    description:
      'Put hand-edited bindings of a Living Look instance back under Look control, then recompile. Get the instanceId and its overriddenBindingIds from read_project_context domain=looks. Stages a reversible preview for approval.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instanceId', 'bindingIds'],
      properties: {
        instanceId: { type: 'string', pattern: LOOK_INSTANCE_ID_PATTERN, maxLength: 80 },
        bindingIds: {
          type: 'array',
          minItems: 1,
          maxItems: 64,
          items: { type: 'string', pattern: LOOK_BINDING_ID_PATTERN },
        },
      },
    },
  },
};

const LOOK_DETACH_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'look_detach',
    description:
      'Detach a Living Look instance: drop the reopenable Look record and leave its authored keyframes as ordinary editable animation. Get the instanceId from read_project_context domain=looks. Stages a reversible change (no visual diff) for operator approval — an agent detach is never auto-applied.',
    strict: true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instanceId'],
      properties: {
        instanceId: { type: 'string', pattern: LOOK_INSTANCE_ID_PATTERN, maxLength: 80 },
      },
    },
  },
};

const LOOK_TOOLS: Readonly<
  Record<
    'look_apply' | 'look_update' | 'look_reset_overrides' | 'look_detach',
    BrowserAgentToolDefinition
  >
> = {
  look_apply: LOOK_APPLY_TOOL,
  look_update: LOOK_UPDATE_TOOL,
  look_reset_overrides: LOOK_RESET_OVERRIDES_TOOL,
  look_detach: LOOK_DETACH_TOOL,
};

/**
 * Generated media (T-C04). `generate_media` is either handed to the host's
 * durable queue or follows the cost-card path; that legacy path sends no
 * provider request before "Allow". `attach_generated_media` may place only a
 * completed job from this run or one explicitly authorized by the host.
 * Both are non-strict because `seconds`, `atSeconds` and `track` are optional.
 */
const GENERATE_MEDIA_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'generate_media',
    description:
      'Request one generated picture or video through the host. The host may queue it for approval and return a request id, or show a cost card and wait for the job. A run may start at most 4 pictures and 1 video.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'prompt', 'aspect'],
      properties: {
        kind: { type: 'string', enum: ['image', 'video'] },
        prompt: { type: 'string', minLength: 1, maxLength: GENERATION_PROMPT_MAX_CHARS },
        aspect: { type: 'string', enum: [...GENERATION_ASPECTS] },
        seconds: { type: 'integer', minimum: 1, maximum: GENERATION_MAX_SECONDS },
      },
    },
  },
};

const ATTACH_GENERATED_MEDIA_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'attach_generated_media',
    description:
      'Place a completed generated picture or video into the library, or onto the timeline at a time as one undo step. Jobs from earlier runs are accepted only when the host confirms attachment is allowed.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId', 'target'],
      properties: {
        jobId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: SAFE_OBSERVATION_IDENTIFIER_PATTERN,
        },
        target: { type: 'string', enum: ['library', 'timeline'] },
        atSeconds: { type: 'number', minimum: 0, maximum: MAX_OBSERVATION_RANGE_US / 1_000_000 },
        track: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: SAFE_OBSERVATION_IDENTIFIER_PATTERN,
        },
      },
    },
  },
};

const STOCK_SEARCH_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'stock_search',
    description:
      'Search configured cloud stock media providers (Pexels, Pixabay, Unsplash, Coverr) for royalty-free photos or footage. Returns compact asset metadata (id, provider, kind, title, author, dimensions, durationSec) and configuredProviders.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200 },
        kind: { type: 'string', enum: [...STOCK_SEARCH_KINDS] },
        provider: { type: 'string', enum: [...STOCK_PROVIDER_CHOICES] },
        limit: { type: 'integer', minimum: 1, maximum: 30 },
      },
    },
  },
};

const STOCK_IMPORT_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'stock_import',
    description:
      'Pass exactly {stockId: item.id} from stock_search to download a cloud stock asset into the local Asset Library and return its assetId and attribution metadata. Timeline edits must always be staged through validate_proposal for user approval.',
    strict: true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['stockId'],
      properties: {
        stockId: { type: 'string', minLength: 5, maxLength: 160, pattern: STOCK_ID_PATTERN },
      },
    },
  },
};

const LOCAL_VISUAL_MODELS_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'local_visual_models',
    description:
      'List local open-weight visual generation models and templates from the user-hosted WanGP bridge (0 credits).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['all', 'image', 'video'] },
        query: { type: 'string', minLength: 1, maxLength: 120 },
      },
    },
  },
};

const LOCAL_VISUAL_GENERATE_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'local_visual_generate',
    description:
      'Submit a local 0-credit WanGP image or video generation job. Runs on the user GPU with no remote credit charge.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['mediaKind', 'prompt'],
      properties: {
        mediaKind: { type: 'string', enum: ['image', 'video'] },
        prompt: { type: 'string', minLength: 1, maxLength: 2_000 },
        modelId: { type: 'string', minLength: 1, maxLength: 160 },
        templateId: { type: 'string', minLength: 1, maxLength: 160 },
        aspectRatio: { type: 'string', minLength: 1, maxLength: 32 },
        resolution: { type: 'string', minLength: 1, maxLength: 32 },
        durationSeconds: { type: 'number', minimum: 1, maximum: 60 },
        fps: { type: 'number', minimum: 1, maximum: 60 },
        seed: { type: 'integer', minimum: 0, maximum: 4_294_967_295 },
        negativePrompt: { type: 'string', maxLength: 2_000 },
        steps: { type: 'integer', minimum: 1, maximum: 200 },
        startAssetId: { type: 'string', minLength: 1, maxLength: 256 },
        endAssetId: { type: 'string', minLength: 1, maxLength: 256 },
        referenceAssetIds: {
          type: 'array',
          maxItems: 8,
          items: { type: 'string', minLength: 1, maxLength: 256 },
        },
      },
    },
  },
};

const LOCAL_VISUAL_STATUS_TOOL: BrowserAgentToolDefinition = {
  type: 'function',
  function: {
    name: 'local_visual_status',
    description: 'Inspect, list, or cancel local WanGP visual generation jobs.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        jobId: { type: 'string', minLength: 1, maxLength: 160 },
        action: { type: 'string', enum: ['status', 'list', 'cancel'] },
      },
    },
  },
};

const LOOK_TOOL_NAME_SET: ReadonlySet<JoyAgentHostToolName> = new Set(
  Object.keys(LOOK_TOOLS) as (keyof typeof LOOK_TOOLS)[],
);

/** True for the deterministic Look intent tools that are terminal on success. */
export function isLookIntentToolName(name: JoyAgentHostToolName): boolean {
  return LOOK_TOOL_NAME_SET.has(name);
}

function toolDefinitionFor(
  name: JoyAgentHostToolName,
  proposalParameters: ReturnType<typeof createModelVisibleJoyCodeProposalParameters>,
): BrowserAgentToolDefinition {
  if (name === 'read_project_context') return READ_PROJECT_CONTEXT_TOOL;
  if (name === 'update_plan_steps') return UPDATE_PLAN_STEPS_TOOL;
  if (name === 'validate_proposal') {
    if (proposalParameters === undefined)
      throw new Error('JOY_AGENT_VALIDATE_PROPOSAL_REQUIRES_SCHEMA');
    return createValidateProposalTool(proposalParameters);
  }
  if (LOOK_TOOL_NAME_SET.has(name)) return LOOK_TOOLS[name as keyof typeof LOOK_TOOLS];
  if (name === 'generate_media') return GENERATE_MEDIA_TOOL;
  if (name === 'attach_generated_media') return ATTACH_GENERATED_MEDIA_TOOL;
  if (name === 'local_visual_models') return LOCAL_VISUAL_MODELS_TOOL;
  if (name === 'local_visual_generate') return LOCAL_VISUAL_GENERATE_TOOL;
  if (name === 'local_visual_status') return LOCAL_VISUAL_STATUS_TOOL;
  if (name === 'stock_search') return STOCK_SEARCH_TOOL;
  if (name === 'stock_import') return STOCK_IMPORT_TOOL;
  return OBSERVATION_TOOLS[name as ObservationToolName];
}

/**
 * Creates the exact tool subset a trusted host approved for one run. With no
 * explicit list it preserves the old inspect + prepare catalog (or inspect
 * only while no verified proposal schema exists); observation tools are never
 * implicitly advertised.
 */
export function createBrowserAgentToolCatalog(
  proposalParameters: ReturnType<typeof createModelVisibleJoyCodeProposalParameters>,
  allowedToolNames?: readonly JoyAgentHostToolName[],
): BrowserAgentToolCatalog {
  const defaultToolNames =
    proposalParameters === undefined
      ? READ_ONLY_BROWSER_AGENT_ALLOWED_TOOL_NAMES
      : DEFAULT_BROWSER_AGENT_ALLOWED_TOOL_NAMES;
  const allowed = validateAllowedToolNames(allowedToolNames, defaultToolNames);
  if (allowed.includes('validate_proposal') && proposalParameters === undefined)
    throw new Error('JOY_AGENT_VALIDATE_PROPOSAL_REQUIRES_SCHEMA');
  return Object.freeze({
    allowedToolNames: allowed,
    tools: Object.freeze(allowed.map((name) => toolDefinitionFor(name, proposalParameters))),
  });
}

/** With no verified operation schema, the model can inspect but cannot propose. */
export function createBrowserAgentTools(
  proposalParameters: ReturnType<typeof createModelVisibleJoyCodeProposalParameters>,
  allowedToolNames?: readonly JoyAgentHostToolName[],
): readonly BrowserAgentToolDefinition[] {
  return createBrowserAgentToolCatalog(proposalParameters, allowedToolNames).tools;
}

export const BROWSER_AGENT_TOOLS = createBrowserAgentTools(
  createModelVisibleJoyCodeProposalParameters(),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isQcImageToolName(name: JoyAgentHostToolName): boolean {
  return name === 'media_frames_view' || name === 'media_contact_sheet';
}

function requestedQcFrameCount(args: HostRpcJson): number | undefined {
  if (!isRecord(args) || !Array.isArray(args.frameIds)) return undefined;
  const frameIds = args.frameIds;
  if (
    frameIds.length < 1 ||
    frameIds.length > MAX_QC_FRAMES_PER_TOOL_CALL ||
    frameIds.some(
      (frameId) =>
        typeof frameId !== 'string' ||
        frameId.length > 512 ||
        !new RegExp(SAFE_OBSERVATION_IDENTIFIER_PATTERN).test(frameId),
    ) ||
    new Set(frameIds).size !== frameIds.length
  )
    return undefined;
  return frameIds.length;
}

function qcFrameRefusal(code: string, message: string): HostRpcJson {
  return { ok: false, code, message };
}

/**
 * Validates the model's `generate_media` shape before any card is raised. A
 * picture takes no `seconds`. Returns the kind, or undefined for a bad request.
 */
function requestedGenerationKind(args: HostRpcJson): 'image' | 'video' | undefined {
  if (!isRecord(args)) return undefined;
  const { kind, prompt, aspect, seconds } = args;
  if (kind !== 'image' && kind !== 'video') return undefined;
  if (
    typeof prompt !== 'string' ||
    prompt.trim().length === 0 ||
    prompt.length > GENERATION_PROMPT_MAX_CHARS
  )
    return undefined;
  if (!(GENERATION_ASPECTS as readonly unknown[]).includes(aspect)) return undefined;
  if (seconds === undefined) return kind;
  if (
    kind === 'image' ||
    typeof seconds !== 'number' ||
    !Number.isSafeInteger(seconds) ||
    seconds < 1 ||
    seconds > GENERATION_MAX_SECONDS
  )
    return undefined;
  return kind;
}

function generationRefusal(code: string, message: string): HostRpcJson {
  return { ok: false, code, message };
}

function boundedJson(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (
    serialized === undefined ||
    new TextEncoder().encode(serialized).byteLength > MAX_TOOL_RESULT_BYTES
  )
    throw new Error('Tool result too large');
  return serialized;
}

interface BrowserRepairResult {
  readonly ok: false;
  readonly code: string;
  readonly repairable: boolean;
  readonly applied: false;
  readonly operation?: string;
  readonly field?: string;
  readonly facts?: Readonly<Record<string, string | number | boolean>>;
}

function repairResult(error: unknown): BrowserRepairResult {
  if (error instanceof HostRpcError) {
    return {
      ok: false,
      code: error.diagnostic.code,
      repairable: error.diagnostic.retryable,
      ...(error.diagnostic.operation === undefined
        ? {}
        : { operation: error.diagnostic.operation }),
      ...(error.diagnostic.field === undefined ? {} : { field: error.diagnostic.field }),
      ...(error.diagnostic.facts === undefined ? {} : { facts: error.diagnostic.facts }),
      applied: false,
    };
  }
  const code =
    error instanceof Error && /^JOY_AGENT_[A-Z_]+$/.test(error.message)
      ? error.message
      : 'JOY_AGENT_INVALID_PROPOSAL';
  return { ok: false, code, repairable: true, applied: false };
}

function parsePreparedProposal(value: HostRpcJson): BrowserPreparedProposal {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 6 ||
    typeof value.summary !== 'string' ||
    value.summary.length > 512 ||
    typeof value.baseRevision !== 'string' ||
    value.baseRevision.length > 256 ||
    typeof value.changeSetId !== 'string' ||
    !OPAQUE_ID.test(value.changeSetId) ||
    typeof value.operationDigest !== 'string' ||
    !SHA_256.test(value.operationDigest) ||
    typeof value.bindingDigest !== 'string' ||
    !SHA_256.test(value.bindingDigest) ||
    typeof value.operationCount !== 'number' ||
    !Number.isSafeInteger(value.operationCount) ||
    value.operationCount < 1 ||
    value.operationCount > 32
  )
    throw new Error('JOY_AGENT_INVALID_PROPOSAL');
  return {
    summary: value.summary,
    baseRevision: value.baseRevision,
    changeSetId: value.changeSetId,
    operationDigest: value.operationDigest,
    bindingDigest: value.bindingDigest,
    operationCount: value.operationCount,
  };
}

function parseNonMutatingAnswer(content: unknown): BrowserToolExchangeOutcome {
  if (
    typeof content !== 'string' ||
    content.trim().length === 0 ||
    content.length > MAX_MODEL_ANSWER_CHARS
  )
    throw new Error('Provider returned invalid response');
  const text = content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '');
  try {
    const candidate = JSON.parse(text) as {
      operations?: unknown;
      question?: unknown;
      summary?: unknown;
    };
    if (Array.isArray(candidate.operations) && candidate.operations.length > 0)
      throw new Error('Provider returned a proposal before canonical preparation');
    if (typeof candidate.question === 'string' && candidate.question.trim().length > 0)
      return {
        kind: 'clarification',
        question: candidate.question.trim().slice(0, MAX_MODEL_ANSWER_CHARS),
      };
    if (typeof candidate.summary === 'string' && candidate.summary.trim().length > 0)
      return { kind: 'answer', text: candidate.summary.trim().slice(0, MAX_MODEL_ANSWER_CHARS) };
  } catch (error) {
    if (error instanceof Error && /canonical preparation/.test(error.message)) throw error;
  }
  return { kind: 'answer', text };
}

/**
 * Bounded OpenAI-compatible exchange. All project reads and preparation go
 * through `callHost`; the Worker never receives a project object, compiler,
 * writer, or storage handle. A successful prepare is terminal for this model
 * turn, so a later provider message cannot replace an approved preview.
 */
export async function runBoundedToolExchange(
  initialMessages: readonly unknown[],
  request: (messages: readonly unknown[]) => Promise<string>,
  callHost: BrowserAgentHostCall,
  options: {
    readonly signal?: AbortSignal;
    /** Shared cumulative ledger (exchanges, tool calls, retries, compactions, subtasks, bytes, active/idle time). */
    readonly ledger?: JoyAgentBudgetLedger;
    /** Unified engine budget policy overrides (clamped to `CEILING_JOY_AGENT_POLICY`). */
    readonly policy?: JoyAgentBudgetPolicy | JoyAgentBudgetPolicyInput;
    /** Maximum model exchanges (default 32, ceiling 64). */
    readonly maxExchanges?: number;
    /** Maximum total tool calls (default 64, ceiling 128). */
    readonly maxToolCalls?: number;
    /** Bounded concurrency for independent `local-read` snapshot calls (default 2, ceiling 4). */
    readonly maxConcurrentReads?: number;
    /** Explicit 5-class permission policy enforced before any tool dispatch. */
    readonly permissionPolicy?: JoyAgentPermissionPolicy;
    /** Optional local visual bridge egress metadata forwarded to `local-generation` permission checks. */
    readonly localVisualTarget?: {
      readonly isLanBridge?: boolean | undefined;
      readonly dataLeavesDevice?: boolean | undefined;
    };
    /** Optional per-call approval predicate when a permission class requires explicit approval. */
    readonly isPermissionApproved?: (info: {
      readonly toolName: JoyAgentHostToolName;
      readonly permissionClass: JoyAgentPermissionClass;
    }) => boolean;
    /** Per-run QC frame budget; it never exceeds the ADR's hard ceiling. */
    readonly maxObservationFrames?: number;
    /** Per-run generated picture cap (default 4, ceiling 8). Charged when a cost card is raised. */
    readonly maxGeneratedPictures?: number;
    /** Per-run generated video cap (default 1, ceiling 2). Charged when a cost card is raised. */
    readonly maxGeneratedVideos?: number;
    /**
     * Exact host-approved subset for this exchange. Pass the same list to
     * `createBrowserAgentToolCatalog` when preparing the provider request.
     */
    readonly allowedToolNames?: readonly JoyAgentHostToolName[];
    /** Authoritative host operation-kind scope enforced before proposal dispatch. */
    readonly allowedOperationKinds?: readonly JoyCodeOperationKind[];
    readonly onToolCall?: (name: JoyAgentHostToolName) => void;
    readonly reserveToolSlots?: (count: number) => void;
    readonly onRepairAttempt?: () => void;
    /**
     * Optional 6B.1-04 bounded public compaction hook. When `knownContextTokens` is
     * provided, closed context chains at >=75% of usable context are compacted
     * into an outbound projection without mutating accepted provider history.
     */
    readonly compaction?: {
      readonly knownContextTokens: number | undefined;
      readonly reservedResponseTokens?: number | undefined;
      readonly authority?: Partial<JoyPreservedAuthority> | undefined;
      readonly onCompacted?: (result: CompactClosedContextResult) => void;
    };
  } = {},
): Promise<BrowserToolExchangeOutcome> {
  const basePolicy = options.ledger?.policy ?? resolveJoyAgentPolicy(options.policy);
  const maxExchanges = options.maxExchanges ?? basePolicy.maxExchanges;
  const maxToolCalls = options.maxToolCalls ?? basePolicy.maxToolCalls;
  const maxConcurrentReads = options.maxConcurrentReads ?? basePolicy.maxConcurrentReads;
  const maxObservationFrames = options.maxObservationFrames ?? DEFAULT_MAX_QC_FRAMES_PER_RUN;
  if (
    !Number.isSafeInteger(maxExchanges) ||
    maxExchanges < 1 ||
    maxExchanges > CEILING_JOY_AGENT_POLICY.maxExchanges ||
    !Number.isSafeInteger(maxToolCalls) ||
    maxToolCalls < 0 ||
    maxToolCalls > CEILING_JOY_AGENT_POLICY.maxToolCalls ||
    !Number.isSafeInteger(maxConcurrentReads) ||
    maxConcurrentReads < 1 ||
    maxConcurrentReads > CEILING_JOY_AGENT_POLICY.maxConcurrentReads
  )
    throw new Error('JOY_AGENT_INVALID_RUN_BUDGET');
  if (
    !Number.isSafeInteger(maxObservationFrames) ||
    maxObservationFrames < 0 ||
    maxObservationFrames > MAX_QC_FRAMES_PER_RUN
  )
    throw new Error('JOY_AGENT_INVALID_QC_FRAME_BUDGET');
  const allowedToolNames = validateAllowedToolNames(
    options.allowedToolNames,
    DEFAULT_BROWSER_AGENT_ALLOWED_TOOL_NAMES,
  );
  const maxGeneratedPictures =
    options.maxGeneratedPictures ?? DEFAULT_MAX_GENERATED_PICTURES_PER_RUN;
  const maxGeneratedVideos = options.maxGeneratedVideos ?? DEFAULT_MAX_GENERATED_VIDEOS_PER_RUN;
  if (
    !Number.isSafeInteger(maxGeneratedPictures) ||
    maxGeneratedPictures < 0 ||
    maxGeneratedPictures > MAX_GENERATED_PICTURES_PER_RUN ||
    !Number.isSafeInteger(maxGeneratedVideos) ||
    maxGeneratedVideos < 0 ||
    maxGeneratedVideos > MAX_GENERATED_VIDEOS_PER_RUN
  )
    throw new Error('JOY_AGENT_INVALID_GENERATION_BUDGET');
  const ledger =
    options.ledger ??
    createJoyAgentBudgetLedger({
      policy: {
        ...basePolicy,
        maxExchanges,
        maxToolCalls: Math.max(1, maxToolCalls),
        maxConcurrentReads,
      },
    });
  const readGate = new ReadConcurrencyGate(maxConcurrentReads);
  const allowedToolNameSet = new Set(allowedToolNames);
  const messages = [...initialMessages];
  // Active outbound projection preserves compacted spans across exchanges without
  // mutating `initialMessages` or the accepted provider history in `messages`.
  let outboundProjection: unknown[] = [...initialMessages];
  const appendMessage = (entry: unknown): void => {
    messages.push(entry);
    outboundProjection.push(entry);
  };
  let toolCount = 0;
  let contextRead = false;
  let contextReadStep = -1;
  let qcFramesUsed = 0;
  const generationCardsRaised = { image: 0, video: 0 };
  const callIds = new Set<string>();
  const utf8Encoder = new TextEncoder();

  const enforceToolPermission = (name: JoyAgentHostToolName): void => {
    if (options.permissionPolicy === undefined) return;
    const permissionClass = permissionClassForHostTool(name);
    const target =
      permissionClass === 'local-generation' && options.localVisualTarget !== undefined
        ? {
            ...(options.localVisualTarget.isLanBridge === undefined
              ? {}
              : { isLanBridge: options.localVisualTarget.isLanBridge }),
            ...(options.localVisualTarget.dataLeavesDevice === undefined
              ? {}
              : { dataLeavesDevice: options.localVisualTarget.dataLeavesDevice }),
          }
        : undefined;
    const decision = evaluateJoyAgentPermission(options.permissionPolicy, permissionClass, target);
    if (decision.decision === 'deny') {
      throw new JoyAgentPolicyError('JOY_AGENT_PERMISSION_DENIED', decision.reason);
    }
    if (decision.decision === 'require-approval' && options.isPermissionApproved !== undefined) {
      assertJoyAgentPermission(options.permissionPolicy, permissionClass, {
        approved: options.isPermissionApproved({ toolName: name, permissionClass }),
        ...(target ?? {}),
      });
    }
  };

  interface ValidatedToolCall {
    readonly id: string;
    readonly type: 'function';
    readonly function: { readonly name: JoyAgentHostToolName; readonly arguments: string };
  }

  const toCompactionMessages = (items: readonly unknown[]): readonly JoyContextMessage[] =>
    items.map((raw, index) => {
      const rec = isRecord(raw) ? raw : {};
      const role =
        rec.role === 'system' ||
        rec.role === 'user' ||
        rec.role === 'assistant' ||
        rec.role === 'tool'
          ? rec.role
          : 'user';
      const content =
        typeof rec.content === 'string' ? rec.content : JSON.stringify(rec.content ?? '');
      const toolCalls = Array.isArray(rec.tool_calls)
        ? rec.tool_calls
            .map((tc) => (isRecord(tc) && typeof tc.id === 'string' ? tc.id : undefined))
            .filter((id): id is string => id !== undefined)
        : undefined;
      const toolCallId = typeof rec.tool_call_id === 'string' ? rec.tool_call_id : undefined;
      const isPriorCompactionSummary =
        role === 'system' && content.startsWith('[JOY Public Compaction v');
      return Object.freeze({
        id: `msg-${index}`,
        role,
        content,
        ...(toolCalls !== undefined && toolCalls.length > 0 ? { toolCallIds: toolCalls } : {}),
        ...(toolCallId === undefined ? {} : { toolCallId }),
        pinned: isPriorCompactionSummary ? false : role === 'system' && index === 0,
      });
    });

  for (let step = 0; step < maxExchanges; step += 1) {
    options.signal?.throwIfAborted();
    ledger.checkTimers();
    if (options.compaction !== undefined) {
      const currentProjectionTokens = Math.ceil(
        utf8Encoder.encode(JSON.stringify(outboundProjection)).byteLength / 4,
      );
      const compacted = await compactClosedContextChains({
        messages: toCompactionMessages(outboundProjection),
        authority: options.compaction.authority,
        budgetContext: {
          knownContextTokens: options.compaction.knownContextTokens,
          reservedResponseTokens:
            options.compaction.reservedResponseTokens ?? basePolicy.maxOutputTokensPerResponse,
          currentUsedTokens: currentProjectionTokens,
        },
        ledger,
      });
      options.compaction.onCompacted?.(compacted);
      if (compacted.compacted) {
        const compactedIds = new Set(compacted.compactedMessageIds);
        const nextProjection: unknown[] = [];
        let insertedSummary = false;
        for (let idx = 0; idx < outboundProjection.length; idx += 1) {
          if (compactedIds.has(`msg-${idx}`)) {
            if (!insertedSummary) {
              nextProjection.push({ role: 'system', content: compacted.summaryMessage.content });
              insertedSummary = true;
            }
            continue;
          }
          nextProjection.push(outboundProjection[idx]!);
        }
        outboundProjection = nextProjection;
      }
    }
    const raw = await request(outboundProjection);
    options.signal?.throwIfAborted();
    const envelope = JSON.parse(raw) as {
      choices?: { message?: { content?: unknown; tool_calls?: unknown } }[];
      usage?: unknown;
    };
    ledger.recordExchange({
      bytes: utf8Encoder.encode(raw).byteLength,
      usage: extractProviderUsage(envelope),
    });
    const message = envelope.choices?.[0]?.message;
    if (message === undefined) throw new Error('Provider returned invalid response');
    if (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0)
      return parseNonMutatingAnswer(message.content);
    if (toolCount + message.tool_calls.length > maxToolCalls) throw new ToolLimitError();
    const rawCalls = message.tool_calls as {
      id?: unknown;
      type?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    }[];
    const calls: ValidatedToolCall[] = [];
    for (const call of rawCalls) {
      if (
        !call ||
        typeof call.id !== 'string' ||
        call.id.length === 0 ||
        call.id.length > 128 ||
        callIds.has(call.id) ||
        call.type !== 'function' ||
        typeof call.function?.arguments !== 'string' ||
        call.function.arguments.length > MAX_TOOL_RESULT_BYTES ||
        !isJoyAgentHostToolName(call.function.name) ||
        !allowedToolNameSet.has(call.function.name)
      )
        throw new Error('Provider returned invalid proposal tool');
      callIds.add(call.id);
      calls.push({
        id: call.id,
        type: 'function',
        function: { name: call.function.name, arguments: call.function.arguments },
      });
    }
    options.reserveToolSlots?.(calls.length);
    appendMessage({ role: 'assistant', content: null, tool_calls: calls });
    // The model receives all argument diagnostics together. It can correct
    // this stock batch only on the next turn. Every call still costs a slot.
    const stockBatch =
      contextRead &&
      allowedToolNameSet.has('stock_search') &&
      allowedToolNameSet.has('stock_import') &&
      calls.every(
        (call) => call.function.name === 'stock_search' || call.function.name === 'stock_import',
      );
    let chargedStockArguments = false;
    const hadContextReadBeforeTurn = contextRead;

    // Partition contiguous independent `local-read` calls into bounded-concurrency
    // read segments while keeping all edit/upload/network/generation calls strictly serial.
    const segments: Array<
      | { readonly kind: 'parallel-reads'; readonly calls: readonly ValidatedToolCall[] }
      | { readonly kind: 'serial'; readonly call: ValidatedToolCall }
    > = [];
    for (const call of calls) {
      if (isIndependentLocalReadHostTool(call.function.name)) {
        const last = segments.at(-1);
        if (last !== undefined && last.kind === 'parallel-reads') {
          (last.calls as ValidatedToolCall[]).push(call);
        } else {
          segments.push({ kind: 'parallel-reads', calls: [call] });
        }
      } else {
        segments.push({ kind: 'serial', call });
      }
    }

    for (const segment of segments) {
      if (segment.kind === 'parallel-reads') {
        const outcomes = await Promise.all(
          segment.calls.map(async (call) => {
            const name = call.function.name;
            toolCount += 1;
            options.onToolCall?.(name);
            try {
              options.signal?.throwIfAborted();
              enforceToolPermission(name);
              const args = JSON.parse(call.function.arguments) as HostRpcJson;
              if (
                name !== 'read_project_context' &&
                name !== 'update_plan_steps' &&
                !hadContextReadBeforeTurn
              )
                throw new Error('JOY_AGENT_CONTEXT_REQUIRED');
              const hostResult = await readGate.run(async () => {
                options.signal?.throwIfAborted();
                return callHost(name, args);
              });
              options.signal?.throwIfAborted();
              const result: HostRpcJson =
                name === 'read_project_context'
                  ? { ok: true, context: hostResult, applied: false }
                  : name === 'qc_report_read' || name === 'update_plan_steps'
                    ? hostResult
                    : { ok: true, evidence: hostResult, applied: false };
              const content = boundedJson(result);
              ledger.recordToolCall({ bytes: utf8Encoder.encode(content).byteLength });
              return {
                ok: true as const,
                callId: call.id,
                content,
                didReadContext: name === 'read_project_context',
              };
            } catch (error) {
              if (options.signal?.aborted === true || error instanceof JoyAgentPolicyError) {
                return { ok: false as const, fatalError: error };
              }
              const repair = repairResult(error);
              if (!repair.repairable) return { ok: false as const, fatalError: error };
              return {
                ok: true as const,
                callId: call.id,
                content: boundedJson(repair as unknown as HostRpcJson),
                didReadContext: false,
                repaired: true as const,
              };
            }
          }),
        );
        // Apply outcomes in deterministic original tool-call order.
        for (const item of outcomes) {
          if (!item.ok) throw item.fatalError;
          if (item.didReadContext) {
            contextRead = true;
            if (contextReadStep < 0) contextReadStep = step;
          }
          if ('repaired' in item && item.repaired) {
            options.onRepairAttempt?.();
          }
          appendMessage({ role: 'tool', tool_call_id: item.callId, content: item.content });
        }
        continue;
      }

      const call = segment.call;
      const name = call.function.name;
      toolCount += 1;
      options.onToolCall?.(name);
      let result: HostRpcJson;
      try {
        // Stop the batch immediately on cancellation rather than issuing more
        // host RPC calls the caller no longer wants.
        options.signal?.throwIfAborted();
        enforceToolPermission(name);
        const args = JSON.parse(call.function.arguments) as HostRpcJson;
        if (
          name !== 'read_project_context' &&
          name !== 'update_plan_steps' &&
          (!contextRead || contextReadStep === step)
        )
          throw new Error('JOY_AGENT_CONTEXT_REQUIRED');
        const requestedFrames = isQcImageToolName(name) ? requestedQcFrameCount(args) : undefined;
        if (isQcImageToolName(name) && requestedFrames === undefined) {
          result = qcFrameRefusal(
            'JOY_AGENT_INVALID_QC_FRAME_REQUEST',
            'JOY could not use that frame selection. Choose 1 to 16 unique frames listed by the QC report.',
          );
          const content = boundedJson(result);
          ledger.recordToolCall({ bytes: utf8Encoder.encode(content).byteLength });
          appendMessage({ role: 'tool', tool_call_id: call.id, content });
          continue;
        }
        if (
          requestedFrames !== undefined &&
          qcFramesUsed + requestedFrames > maxObservationFrames
        ) {
          result = qcFrameRefusal(
            'JOY_AGENT_QC_FRAME_BUDGET_EXCEEDED',
            `JOY did not send those frames because the ${maxObservationFrames}-frame run budget is full.`,
          );
          const content = boundedJson(result);
          ledger.recordToolCall({ bytes: utf8Encoder.encode(content).byteLength });
          appendMessage({ role: 'tool', tool_call_id: call.id, content });
          continue;
        }
        if (name === 'generate_media') {
          // Refusals here never reach the host, so no cost card is raised and
          // no provider request can start. A raised card charges the run budget,
          // whether the user then allows or declines it: a model cannot keep
          // re-asking the user past the cap.
          const kind = requestedGenerationKind(args);
          if (kind === undefined) {
            result = generationRefusal(
              'JOY_AGENT_INVALID_GENERATION_REQUEST',
              'JOY could not use those generation settings. Choose picture or video, one aspect, and a prompt of up to 2,000 characters.',
            );
            const content = boundedJson(result);
            ledger.recordToolCall({ bytes: utf8Encoder.encode(content).byteLength });
            appendMessage({ role: 'tool', tool_call_id: call.id, content });
            continue;
          }
          const cap = kind === 'image' ? maxGeneratedPictures : maxGeneratedVideos;
          if (generationCardsRaised[kind] >= cap) {
            result = generationRefusal(
              'JOY_AGENT_GENERATION_BUDGET_EXCEEDED',
              `JOY did not ask for that ${kind} because this run already used its ${cap} ${kind} ${cap === 1 ? 'allowance' : 'allowances'}. No cost card was shown and nothing was sent.`,
            );
            const content = boundedJson(result);
            ledger.recordToolCall({ bytes: utf8Encoder.encode(content).byteLength });
            appendMessage({ role: 'tool', tool_call_id: call.id, content });
            continue;
          }
          generationCardsRaised[kind] += 1;
        }
        if (name === 'validate_proposal' && options.allowedOperationKinds !== undefined) {
          validateBrowserProposal(args, options.allowedOperationKinds);
        }
        const hostResult = await callHost(name, args);
        options.signal?.throwIfAborted();
        if (
          name === 'generate_media' &&
          isRecord(hostResult) &&
          hostResult.ok === true &&
          hostResult.terminal === 'generation' &&
          typeof hostResult.requestId === 'string' &&
          hostResult.requestId.length <= 128 &&
          isSafeJoyAgentRunOpaqueId(hostResult.requestId) &&
          (hostResult.kind === 'image' || hostResult.kind === 'video')
        ) {
          ledger.recordToolCall({ bytes: utf8Encoder.encode(boundedJson(hostResult)).byteLength });
          return {
            kind: 'generation',
            requestId: hostResult.requestId,
            mediaKind: hostResult.kind,
          };
        }
        if (name === 'validate_proposal' || LOOK_TOOL_NAME_SET.has(name)) {
          // A Look intent tool is deterministic and terminal, exactly like
          // `validate_proposal`: the host has staged a reversible preview and
          // returned only opaque identities. A later provider message cannot
          // replace it.
          const parsedProposal = parsePreparedProposal(hostResult);
          ledger.recordToolCall({
            bytes: utf8Encoder.encode(boundedJson(parsedProposal)).byteLength,
          });
          return {
            kind: 'prepared',
            proposal: parsedProposal,
          };
        } else {
          if (requestedFrames !== undefined && isRecord(hostResult)) {
            // QC review results are already a deliberately small host contract.
            // Preserve refusals verbatim so the model can explain why no frame
            // was sent; never nest a refusal under a success-shaped wrapper.
            result = hostResult;
            const framesSent =
              Number.isSafeInteger(hostResult.framesSent) &&
              typeof hostResult.framesSent === 'number' &&
              hostResult.framesSent >= 0
                ? hostResult.framesSent
                : hostResult.ok === true
                  ? requestedFrames
                  : 0;
            qcFramesUsed += Math.min(requestedFrames, framesSent);
          } else if (name === 'qc_repair_run') {
            result = hostResult;
          } else if (name === 'generate_media' || name === 'attach_generated_media') {
            // The host already returns `ok` plus a readable refusal code; wrapping
            // it as a success would hide a declined card or a refused attach.
            result = hostResult;
          } else if (
            name === 'stock_search' ||
            name === 'stock_import' ||
            name === 'local_visual_models' ||
            name === 'local_visual_generate' ||
            name === 'local_visual_status'
          ) {
            result = hostResult;
          } else {
            result = { ok: true, evidence: hostResult, applied: false };
          }
        }
        const content = boundedJson(result);
        ledger.recordToolCall({ bytes: utf8Encoder.encode(content).byteLength });
        appendMessage({ role: 'tool', tool_call_id: call.id, content });
      } catch (error) {
        // Cancellation and policy errors are terminal: never convert them into
        // a repairable diagnostic that would charge a repair attempt and keep going.
        if (options.signal?.aborted === true || error instanceof JoyAgentPolicyError) throw error;
        const repair = repairResult(error);
        result = repair as unknown as HostRpcJson;
        if (!repair.repairable) throw error;
        if (
          stockBatch &&
          repair.code === 'JOY_AGENT_RPC_INVALID_REQUEST' &&
          repair.field !== undefined &&
          ['arguments', 'stockId', 'kind', 'provider', 'query', 'limit'].includes(repair.field)
        ) {
          if (!chargedStockArguments) options.onRepairAttempt?.();
          chargedStockArguments = true;
        } else options.onRepairAttempt?.();
        appendMessage({ role: 'tool', tool_call_id: call.id, content: boundedJson(result) });
      }
    }
  }
  throw new JoyAgentPolicyError('JOY_AGENT_BUDGET_EXHAUSTED', 'exchange-limit-exceeded');
}
