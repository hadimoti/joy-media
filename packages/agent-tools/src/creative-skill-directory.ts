/**
 * Compact Creative Skill Directory, Deterministic Zero-LLM Router, Bounded LRU
 * Body Lifecycle Cache, and 4K/8K Small-Model Context Budgeting.
 *
 * Design principles:
 * - Generated directly from trusted registries (`CREATIVE_SKILLS`,
 *   `CREATIVE_SKILL_BODIES`, `JOY_EDITOR_OPERATION_DEFINITIONS`).
 * - Zero extra LLM calls for skill selection.
 * - Zero background indexing service or vector database.
 * - Host-owned operation scoping (`allowedOperationKinds`) shared by prompt,
 *   tool schemas, worker validation, and main-thread staging.
 * - English default with zero Persian/RTL overhead on English-only work.
 */

import {
  CREATIVE_SKILL_BODIES,
  CREATIVE_SKILL_BODY_MAP,
  LEGACY_JOY_CODE_GUIDE_ALIASES,
  getCreativeSkillBody,
  renderSkillBodyForBudget,
  resolveCreativeSkillBodyId,
  type CreativeSkillBodyId,
  type LegacyJoyCodeGuideId,
  type SkillBodyBudgetTier,
} from './creative-skill-bodies.js';
import {
  resolveCreativeLanguage,
  normalizeForIntentSearch,
  stripQuotedLiterals,
  utf8ByteLength,
  type CreativeLanguageResolution,
  type CreativeLanguageTargetInput,
  type CreativeOutputLanguage,
} from './creative-skill-language.js';
import {
  resolveCreativeSkillAvailability,
  type CreativeSkillCapability,
  type CreativeSkillId,
  type CreativeSkillRuntime,
} from './creative-skill.js';
import { CREATIVE_SKILLS, getCreativeSkill } from './creative-skills.js';
import {
  listModelVisibleJoyCodeOperationKinds,
  listModelVisibleJoyEditorOperationDefinitions,
  type JoyEditorOperationDefinition,
} from './editor-operation-registry.js';
import type { JoyCodeOperationKind, JoyCodePlanOperationV1 } from './joy-code-plan.js';

export const CREATIVE_SKILL_DIRECTORY_VERSION = 1 as const;
export const DEFAULT_SKILL_CACHE_MAX_ENTRIES = 6 as const;
export const COMPACT_DIRECTORY_MAX_BYTES = 600 as const;

export type SkillDirectoryCategory =
  | 'direction'
  | 'writing'
  | 'editing'
  | 'motion'
  | 'audio'
  | 'typography'
  | 'language'
  | '3d'
  | 'recipe';

export type SkillAvailabilityState = 'available' | 'temporarily-unavailable' | 'unsupported';

export type CreativeWorkflowPhase = 'intake' | 'inspect' | 'plan' | 'edit' | 'polish' | 'verify';

export type CreativeRouteTaskCategory =
  | 'conversation'
  | 'direct-edit'
  | 'creative-brief'
  | 'short-form'
  | 'editing'
  | 'motion'
  | 'typography'
  | 'sound'
  | 'scene-3d'
  | 'recipe';

export interface SkillDirectoryEntry {
  readonly id: string;
  readonly kind: 'skill-body' | 'recipe';
  readonly name: string;
  readonly purpose: string;
  readonly category: SkillDirectoryCategory;
  readonly activationHints: readonly string[];
  readonly requiredInputs: readonly string[];
  readonly requiredCapabilities: readonly CreativeSkillCapability[];
  readonly supportedOperations: readonly JoyCodeOperationKind[];
  readonly availability: SkillAvailabilityState;
  readonly availabilityReason?: string;
  readonly version: number;
  readonly guidanceLocation: string;
  readonly expectedResult: string;
  readonly verificationRequirements: readonly string[];
  readonly bodyId?: CreativeSkillBodyId;
  readonly aliases?: readonly string[];
}

export interface CompactSkillDirectory {
  readonly version: typeof CREATIVE_SKILL_DIRECTORY_VERSION;
  readonly entries: readonly SkillDirectoryEntry[];
  readonly compactText: string;
  readonly compactBytes: number;
}

const BODY_CATEGORY_MAP: Readonly<Record<CreativeSkillBodyId, SkillDirectoryCategory>> = {
  'creative-direction': 'direction',
  'storytelling-writing': 'writing',
  'short-form-proof': 'editing',
  'professional-editing': 'editing',
  'motion-graphics': 'motion',
  'sound-design': 'audio',
  'typography-visual-design': 'typography',
  'fa-write': 'language',
  'rtl-layout': 'language',
  'scene-3d-direction': '3d',
};

const BODY_COMPACT_LABELS: Readonly<Record<CreativeSkillBodyId, string>> = {
  'creative-direction': 'dir',
  'storytelling-writing': 'story',
  'short-form-proof': 'reels',
  'professional-editing': 'edit',
  'motion-graphics': 'motion',
  'sound-design': 'audio',
  'typography-visual-design': 'type',
  'fa-write': 'fa',
  'rtl-layout': 'rtl',
  'scene-3d-direction': '3d',
};

const BODY_ALIASES_BY_CANONICAL: Readonly<
  Partial<Record<CreativeSkillBodyId, readonly LegacyJoyCodeGuideId[]>>
> = Object.freeze(
  (
    Object.entries(LEGACY_JOY_CODE_GUIDE_ALIASES) as [LegacyJoyCodeGuideId, CreativeSkillBodyId][]
  ).reduce(
    (acc, [legacyId, bodyId]) => {
      const existing = acc[bodyId] ?? [];
      return { ...acc, [bodyId]: [...existing, legacyId] };
    },
    {} as Record<CreativeSkillBodyId, LegacyJoyCodeGuideId[]>,
  ),
);

function buildDefaultRuntime(): CreativeSkillRuntime {
  const capabilities: readonly CreativeSkillCapability[] = [
    'project-context',
    'canonical-prepare',
    'preview',
    'approval',
    'source-observation',
    'evidence-coverage',
    'transcript-evidence',
    'audio-analysis',
  ];
  return Object.freeze({
    capabilities,
    operationDefinitions: listModelVisibleJoyEditorOperationDefinitions(),
  });
}

function classifyRecipeAvailability(
  available: boolean,
  missingCapabilities: readonly CreativeSkillCapability[],
  missingOperations: readonly string[],
): { readonly state: SkillAvailabilityState; readonly reason?: string } {
  if (available) return { state: 'available' };
  const unsupportedCaps: ReadonlySet<CreativeSkillCapability> = new Set([
    'audio-mix',
    'composition-capture',
    'encoded-output-verification',
    'bounded-source-moment',
  ]);
  const hasUnsupported =
    missingOperations.length > 0 || missingCapabilities.some((cap) => unsupportedCaps.has(cap));
  const parts: string[] = [];
  if (missingCapabilities.length > 0) {
    parts.push(`missing capabilities: ${missingCapabilities.join(', ')}`);
  }
  if (missingOperations.length > 0) {
    parts.push(`missing operations: ${missingOperations.join(', ')}`);
  }
  return {
    state: hasUnsupported ? 'unsupported' : 'temporarily-unavailable',
    ...(parts.length > 0 ? { reason: parts.join('; ') } : {}),
  };
}

/**
 * Build the unified compact skill directory from existing trusted registries.
 * Never lists individual presets, fonts, or asset library items.
 */
export function buildCompactSkillDirectory(
  runtime: CreativeSkillRuntime = buildDefaultRuntime(),
): CompactSkillDirectory {
  const visibleOps = new Set<JoyCodeOperationKind>(
    listModelVisibleJoyCodeOperationKinds(runtime.operationDefinitions),
  );
  const recipeAvailabilities = resolveCreativeSkillAvailability(runtime);
  const recipeAvailabilityMap = new Map(recipeAvailabilities.map((item) => [item.skill.id, item]));

  const bodyEntries: SkillDirectoryEntry[] = CREATIVE_SKILL_BODIES.map((body) => {
    const missingOps = body.supportedOperations.filter((op) => !visibleOps.has(op));
    const availability: SkillAvailabilityState =
      body.supportedOperations.length === 0 || missingOps.length < body.supportedOperations.length
        ? 'available'
        : 'unsupported';
    const aliases = BODY_ALIASES_BY_CANONICAL[body.id];
    return Object.freeze({
      id: body.id,
      kind: 'skill-body' as const,
      name: body.title,
      purpose: body.purpose,
      category: BODY_CATEGORY_MAP[body.id],
      activationHints: body.activationConditions,
      requiredInputs: body.requiredInputs,
      requiredCapabilities:
        body.supportedOperations.length > 0
          ? (['project-context', 'canonical-prepare'] as const)
          : (['project-context'] as const),
      supportedOperations: body.supportedOperations.filter((op) => visibleOps.has(op)),
      availability,
      ...(missingOps.length > 0
        ? { availabilityReason: `unsupported operations: ${missingOps.join(', ')}` }
        : {}),
      version: body.version,
      guidanceLocation: `read_project_context(domain="skills", query="${body.id}@v${body.version}")`,
      expectedResult: body.example.proofCheck,
      verificationRequirements: Object.freeze([body.evaluationMethod]),
      bodyId: body.id,
      ...(aliases !== undefined && aliases.length > 0 ? { aliases } : {}),
    });
  });

  const recipeEntries: SkillDirectoryEntry[] = CREATIVE_SKILLS.map((skill) => {
    const status = recipeAvailabilityMap.get(skill.id);
    const classified = classifyRecipeAvailability(
      status?.available ?? false,
      status?.missingCapabilities ?? [],
      status?.missingOperations ?? [],
    );
    return Object.freeze({
      id: skill.id,
      kind: 'recipe' as const,
      name: skill.title,
      purpose: skill.description,
      category: 'recipe' as const,
      activationHints: Object.freeze([skill.description]),
      requiredInputs: skill.contextSelectors,
      requiredCapabilities: skill.requiredCapabilities,
      supportedOperations: skill.requiredOperationKinds.filter((op) => visibleOps.has(op)),
      availability: classified.state,
      ...(classified.reason === undefined ? {} : { availabilityReason: classified.reason }),
      version: skill.version,
      guidanceLocation: `recipe:${skill.id}@v${skill.version}`,
      expectedResult: skill.procedure.map((step) => step.phase).join('->'),
      verificationRequirements: skill.evidenceRequirements,
    });
  });

  const entries = Object.freeze([...bodyEntries, ...recipeEntries]);
  const compactText = renderCompactSkillDirectory(entries);
  return Object.freeze({
    version: CREATIVE_SKILL_DIRECTORY_VERSION,
    entries,
    compactText,
    compactBytes: utf8ByteLength(compactText),
  });
}

/**
 * Render an ultra-compact directory overview (target ~468 UTF-8 bytes, hard cap <= 600B)
 * so every skill remains discoverable without flooding model context.
 */
export function renderCompactSkillDirectory(entries: readonly SkillDirectoryEntry[]): string {
  const bodies = entries.filter((entry) => entry.kind === 'skill-body');
  const recipes = entries.filter((entry) => entry.kind === 'recipe');

  const bodyTokens = bodies.map((entry) => {
    const short = entry.bodyId !== undefined ? BODY_COMPACT_LABELS[entry.bodyId] : entry.id;
    const mark = entry.availability === 'available' ? '' : '*';
    return `${entry.id}(${short}${mark})`;
  });
  const recipeTokens = recipes.map((entry) => {
    const mark = entry.availability === 'available' ? '' : '*';
    return `${entry.id}${mark}`;
  });

  const full =
    `Skills: ${bodyTokens.join(', ')}. ` +
    `Recipes(*=host-gated): ${recipeTokens.join(', ')}. ` +
    `Load detail: read_project_context(domain="skills", query="<id>").`;

  if (utf8ByteLength(full) <= COMPACT_DIRECTORY_MAX_BYTES) {
    return full;
  }

  // Fallback tighter layout if future skills push past 600 bytes.
  const tight =
    `Skills: ${bodies.map((e) => `${e.id}${e.availability === 'available' ? '' : '*'}`).join(',')}. ` +
    `Recipes: ${recipeTokens.join(',')}. Query domain="skills".`;
  return tight;
}

/**
 * Query skill directory metadata on demand (never dumps all bodies).
 * Returns top `limit` (default 3) ranked matches.
 */
export function searchSkillDirectory(
  directory: CompactSkillDirectory,
  query: string,
  limit = 3,
): readonly SkillDirectoryEntry[] {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return directory.entries.slice(0, Math.max(1, limit));
  }

  // Exact ID or alias lookup returns that exact entry first.
  const canonicalBodyId = resolveCreativeSkillBodyId(trimmed);
  if (canonicalBodyId !== undefined) {
    const exact = directory.entries.find((entry) => entry.id === canonicalBodyId);
    if (exact !== undefined) return Object.freeze([exact]);
  }
  const exactEntry = directory.entries.find(
    (entry) =>
      entry.id.toLowerCase() === trimmed.toLowerCase() ||
      `${entry.id}@v${entry.version}`.toLowerCase() === trimmed.toLowerCase() ||
      `${entry.id}@${entry.version}`.toLowerCase() === trimmed.toLowerCase(),
  );
  if (exactEntry !== undefined) return Object.freeze([exactEntry]);

  const normalized = normalizeForIntentSearch(trimmed);
  const tokens = normalized.split(/[^a-z0-9\u0600-\u06ff-]+/u).filter((t) => t.length > 0);
  if (tokens.length === 0) return Object.freeze([]);

  const scored = directory.entries
    .map((entry, index) => {
      const idLower = entry.id.toLowerCase();
      const nameLower = entry.name.toLowerCase();
      const categoryLower = entry.category.toLowerCase();
      const haystack = [
        idLower,
        nameLower,
        entry.purpose.toLowerCase(),
        categoryLower,
        ...entry.activationHints.map((h) => h.toLowerCase()),
        ...(entry.aliases ?? []).map((a) => a.toLowerCase()),
        ...entry.supportedOperations.map((o) => o.toLowerCase()),
      ].join(' ');
      let matched = 0;
      let score = 0;
      for (const token of tokens) {
        if (!haystack.includes(token)) continue;
        matched += 1;
        if (idLower === token || idLower.includes(token)) score += 40;
        if (categoryLower === token) score += 30;
        if (nameLower.includes(token)) score += 20;
        score += 10;
      }
      if (entry.kind === 'skill-body') score += 5;
      return { entry, index, matched, score };
    })
    .filter((item) => item.matched > 0)
    .sort((a, b) => b.matched - a.matched || b.score - a.score || a.index - b.index);

  return Object.freeze(scored.slice(0, Math.max(1, limit)).map((item) => item.entry));
}

// ============================================================================
// Deterministic Zero-LLM Routing + Scoped Operations
// ============================================================================

export interface RouteCreativeSkillInput {
  readonly prompt: string;
  readonly selectedClipIds?: readonly string[];
  readonly selectedVisualObjectIds?: readonly string[];
  readonly hasTimelineClips?: boolean;
  readonly has3dScenes?: boolean;
  readonly activeWorkflowPhase?: CreativeWorkflowPhase;
  readonly explicitSkillId?: string;
  readonly languageTargets?: readonly CreativeLanguageTargetInput[];
  readonly projectLanguagePreference?: CreativeOutputLanguage;
  readonly contextWindowTokens?: number;
  readonly runtime?: CreativeSkillRuntime;
  readonly alreadyInjectedKeys?: ReadonlySet<string>;
}

export interface CreativeSkillRouteDecision {
  readonly taskCategory: CreativeRouteTaskCategory;
  readonly activateEditingSkills: boolean;
  readonly activeSkillIds: readonly CreativeSkillBodyId[];
  readonly matchedRecipeId?: CreativeSkillId;
  readonly allowedOperationKinds: readonly JoyCodeOperationKind[];
  readonly budgetTier: SkillBodyBudgetTier;
  readonly language: CreativeLanguageResolution;
  readonly compactDirectoryText?: string;
  readonly activeSkillBodyText?: string;
  readonly injectedBodyKeys: readonly string[];
  readonly requiresSceneFacts: boolean;
  readonly requiresSourceObservation: boolean;
  readonly isReadOnlyBrief: boolean;
  readonly routingDurationMs: number;
}

const CODE_OR_GENERAL_CHAT_RE =
  /^\s*(?:explain\s+(?:this|the|how|why)|how\s+do\s+i\s+(?:run|test|debug|fix|write|install|use)|what\s+(?:is|are|does)|why\s+(?:does|is|did)|help\s+me\s+(?:understand|debug)|hi|hello|hey|thanks|thank\s+you|سلام|چطوری|ممنون)\b/iu;

const CODING_TOPIC_RE =
  /\b(?:typescript|javascript|python|function|class|vitest|eslint|tsc|git|regex|sql|api|endpoint|bug|stack\s*trace|compile|compiler|unit\s*test|code|refactor|variable|promise|async)\b/iu;

const VIDEO_DOMAIN_RE =
  /(?:\b(?:clip|clips|timeline|video|film|qc|quality[\s-]?check|reel|reels|short|shorts|tiktok|vertical|footage|cut|trim|split|move|remove|delete|title|titles|text|headline|caption|captions|subtitle|subtitles|cue|cues|lower[\s-]?third|slate|intro|outro|ending|hook|motion|keyframe|fade|zoom|opacity|scale|position|rotation|pan|ramp|transition|dissolve|wipe|slide|audio|sound|sfx|music|voiceover|vo|volume|mute|gain|brief|storyboard|shot|shots|scene|3d|glb|camera|lamp|lighting|animation|take|clamp|hold|loop|export|render|preset|look|color|grade|blur|glow|contrast|exposure|saturation|brightness|font|typography|rtl|duration|seconds|second|retime|delay|speed|crop|frame|frames|track|layer|overlay|template|inspect|examine|edit\s+this|promo|ad|commercial|launch\s+video|reveal)\b|کلیپ|فیلم|تایم‌لاین|تایم\s*لاین|ویدیو|ویدئو|ریلز|شورت|تدوین|کوتاه\s*کن|برش|کات|تیتر|عنوان|متن|زیرنویس|کپشن|موشن|انیمیشن|فید|زوم|شفافیت|مقیاس|ثانیه|زمان‌بندی|زمان\s*بندی|قلاب|ترنزیشن|صدا|موسیقی|افکت|سه‌بعدی|سه\s*بعدی|دوربین|صحنه|نورپردازی|بریف|خروجی|رندر|فونت|تایپوگرافی|بررسی|کیفیت)/iu;

const DURATION_NUMBER_PATTERN =
  '(?:\\d+(?:\\.\\d+)?|a|half(?:\\s+a)?|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty)';

const DIRECT_TRIM_RE = new RegExp(
  `(?:\\b(?:trim|shorten|cut\\s+off|shave|crop\\s+duration|make\\s+(?:it|(?:this|the)(?:\\s+(?:selected|current|active))?(?:\\s+(?:video|audio|3d))?(?:\\s+(?:clip|footage|video))?)\\s+(?:by\\s+)?${DURATION_NUMBER_PATTERN}\\s*(?:s|sec|secs|second|seconds|ms|frames?)\\s*(?:long|shorter|longer)?|make\\s+(?:it|(?:this|the)(?:\\s+(?:selected|current|active))?(?:\\s+(?:video|audio|3d))?(?:\\s+(?:clip|footage|video))?)\\s+shorter(?:\\s+by\\s+${DURATION_NUMBER_PATTERN}\\s*(?:s|sec|secs|second|seconds|ms|frames?))?)\\b|کوتاه(?:ش)?\\s*کن|کوتاه‌تر\\s*کن|کوتاه\\s*تر\\s*کن|تریم\\s*کن|برش\\s*بزن)`,
  'iu',
);
const DIRECT_SPLIT_RE = /(?:\b(?:split|razor|slice)\b|دو\s*تکه\s*کن|جدا\s*کن)/iu;
const DIRECT_MOVE_RE =
  /(?:\b(?:(?:move|shift|nudge|reposition)\s+(?:it|this|that|(?:this|the)(?:\s+(?:selected|current|active))?\s+clip))\b|جابجا(?:ش)?\s*کن|منتقل(?:ش)?\s*کن)/iu;
const DIRECT_REMOVE_RE =
  /(?:\b(?:remove\s+(?:this\s+|the\s+)?clip|delete\s+(?:this\s+|the\s+)?clip)\b|حذف\s*کن)/iu;

const INSPECT_ONLY_PROMPT_RE =
  /(?:^\s*(?:(?:can|could|would)\s+you\s+|please\s+)?(?:(?:inspect|examine|describe|check|analyze|analyse|review|summarize|summarise|audit|scan)\s+(?:this|the|my|all)(?:\s+[a-z0-9-]+){0,4}\s+(?:clip|clips|timeline|project|scene|scenes|footage|video|film|cut|export|audio|caption|captions|subtitle|subtitles|title|titles|cameras?|trim)\b|(?:check|inspect|review|audit|scan|look|find|spot|detect)\s+(?:for\s+)?(?:any\s+)?(?:[a-z0-9-]+\s+){0,3}(?:problems?|faults?|issues?|mistakes?|errors?|glitch(?:es)?|defects?)\b|(?:check|inspect|review|audit|verify|see)\s+(?:whether|if)\b|(?:are|is)\s+there\s+(?:any\s+)?(?:[a-z0-9-]+\s+){0,3}(?:problems?|faults?|issues?|mistakes?|errors?|glitch(?:es)?|defects?)\b|(?:does|do|did|is|are)\s+[^.!?\n]{0,30}\b(?:have|has|contain|contains)\s+[^.!?\n]{0,15}\b(?:problems?|faults?|issues?|mistakes?|errors?|glitch(?:es)?|defects?)\b|(?:show(?:\s+me)?|list|what\s+(?:are|is)|which|view|tell\s+me(?:\s+about)?)\s+(?:the\s+|this\s+|my\s+|all\s+)?(?:saved\s+)?(?:3d\s+)?(?:scene\s+cameras?|scenes?|cameras?|takes?|animation\s+takes?|clips?|tracks?|timeline|project|captions?|subtitles?|titles?|materials?|objects?|lighting|bounds|hierarchy|usages?)\b)|^\s*(?:why|when|where|does|do|did|is|are)\s+[^.!?\n]*\?\s*$|^\s*(?:فقط\s+)?(?:بررسی|بازبینی|چک|نگاه)\s*کن(?=\s|$|[.،؟!])|^\s*(?:کنترل|بررسی|چک)\s*کیفیت(?=\s|$|[.،؟!])|^\s*آیا\s+(?!(?:می(?:‌|\s*)?(?:توانی|توانید|تونی|تونید|شه))(?=\s))|^\s*(?:چرا|کی|کجا|چه\s+زمانی)\s+|^\s*(?:مشکلات|ایراد(?:های|ها)?|اشکال(?:های|ها)?)(?=\s)[^.!?\n؟]{0,40}(?:چیست|چیه)|(?:این\s+)?(?:(?:کلیپ|ویدیو|ویدئو|فیلم|فوتج|فوتیج|رسانه)(?:ی)?(?:\s+(?:منبع|اصلی|خام|ورودی))?|منبع\s+(?:ویدیو|ویدئو|فیلم|کلیپ)|تایم‌لاین|تایم\s*لاین|پروژه|صحنه|صدا|خروجی|زیرنویس|کپشن|تیتر|عنوان|دوربین(?:‌ها|ها)?)(?:\s+(?:را|رو))?\s*(?:فقط\s+)?(?:بررسی|بازبینی|چک|آنالیز|تحلیل|نگاه)\s*کن(?=\s|$|[.،؟!])|(?:مشکلات|ایراد(?:های|ها)?|اشکال(?:های|ها)?)[^.!?\n]{0,30}(?:بررسی|بازبینی|چک)\s*کن(?=\s|$|[.،؟!])|(?:دوربین(?:‌ها|ها)?ی?\s*صحنه|صحنه(?:‌ها|ها)?)\s*(?:را|رو)?\s*(?:نشان\s*بده|نشون\s*بده|لیست\s*کن|بگو))/iu;

const EXPLICIT_QC_RUN_RE =
  /^\s*(?:(?:can|could|would)\s+you\s+|please\s+)?(?:run\s+(?:a\s+)?(?:qc|quality[\s-]?(?:check|control|review|assurance))|quality[\s-]?(?:check|review|audit)\s+(?:this|the|my|all)\b)/iu;

const GLOBAL_NO_EDIT_PROHIBITION_RE =
  /(?:\b(?:do\s+not|does\s+not|will\s+not|cannot|can\s+not|should\s+not|must\s+not|never)\s+(?:(?:edit|change|modify|touch|alter|apply|mutate)\s+(?:anything|nothing)(?=$|[.,!?;:،؟]|\s+(?:and|but|or|yet|however|then)\b)|make\s+(?:any\s+)?(?:edits?|changes?|modifications?)\b)|\b(?:without\s+(?:making|applying|performing|changing|editing|modifying|altering|touching)\s+(?:anything|any\s+(?:edits?|changes?|modifications?)|edits?|changes?|modifications?)\b|no\s+(?:edits?|changes?|modifications?)|read[\s-]?only|inspect[\s-]?only|just\s+(?:inspect|check|review|explain|advise)|only\s+(?:inspect|check|review|explain|advise))\b|(?:فقط\s+(?:بررسی|بازبینی|چک|توضیح|گزارش)\s*(?:کن|بده)|(?:هیچ|چیزی)\s+(?:تغییر|ویرایش|حذف)(?:ی)?\s*(?:نکن|نده)|بدون\s+(?:هیچ\s+)?(?:تغییر|ویرایش|حذف|اصلاح)(?=$|[.,،؛;!؟]|\s+(?:و|ولی|اما)\b)|(?:به\s+چیزی\s+)?دست(?:ی)?\s+نزن))/iu;

const ADVISORY_OR_HOW_TO_RE =
  /(?:^\s*(?:(?:(?:can|could|would)\s+you\s+|please\s+)?(?:explain\s+how\s+to|how\s+(?:to|do\s+i|can\s+i|should\s+i)|check\s+(?:whether|if)\s+(?:i|we)\s+should|tell\s+me\s+(?:whether|if|how)|advise\s+(?:me\s+)?(?:on|whether)|give\s+(?:me\s+)?feedback\s+on|feedback\s+on|what\s+do\s+you\s+think\s+(?:of|about)|should\s+(?:i|we)\s+(?:trim|split|move|remove|delete|add|cut|keep|edit|change|make|resize|shrink|enlarge|inspect|examine|observe|watch|review|check)))\b|^\s*(?:why|when|where|does|do|did|is|are)\s+[^.!?\n]*\?\s*$|^\s*(?:توضیح\s+بده\s+چطور|چطور\s+باید|آیا\s+باید|بازخورد|نظرت\s+درباره)|^\s*آیا\s+(?!می(?:‌|\s*)?(?:شود|شه)\s+[^.!?\n؟]*(?:کنی|کنید|بدهی|بدهید|بزنی|بزنید|بگذاری|بگذارید|بذاری|بذارید|ببینی|ببینید|بنویسی|بنویسید|بسازی|بسازید|بیاری|بیارید|ببری|ببرید)(?:\s*[؟?])?\s*$)(?![^.!?\n؟]*(?<=\s)می(?:‌|\s*)?(?:توانی|توانید|تونی|تونید)(?=\s|$))[^.!?\n؟]*[؟?]\s*$)/iu;

const DISPOSABLE_QUOTED_SPAN_RE =
  /"[^"]*"|“[^”]*”|«[^»]*»|(?<!\p{L})'(?:[^']|(?<=\p{L})'(?=\p{L}))*'(?!\p{L})|(?<!\p{L})‘(?:[^’]|(?<=\p{L})’(?=\p{L}))*’(?!\p{L})/gu;

const PERSIAN_INLINE_WITHOUT_PHRASE_RE =
  /(?:^|\s)(بدون\s+(?:(?:بررسی|بازبینی|چک|آنالیز|تحلیل|مشاهده|دیدن)(?:\s+(?:این\s+)?(?:(?:ویدیو|ویدئو|فیلم|فوتیج|فوتج|کلیپ|رسانه)(?:ی)?(?:\s+(?:منبع|اصلی|خام|ورودی))?|منبع(?:\s+(?:ویدیو|ویدئو|فیلم|کلیپ))?))?|(?:(?:تغییر|عوض\s*کردن|ویرایش)\s*(?:(?:اندازه|سایز|فونت|قالب|استایل|رنگ|متن|نوشته|کلمات|جمله|font|size|text|words?|wording|content|color|style|template)(?:\s*(?:و|یا|،)\s*(?:اندازه|سایز|فونت|قالب|استایل|رنگ|متن|نوشته|کلمات|جمله|font|size|text|words?|wording|content|color|style|template))?)?|حذف|اصلاح|ری(?:‌|\s*)?سایز)(?:\s+(?:این\s+)?(?:تیتر|عنوان|متن|فونت|کلیپ|ویدیو|ویدئو|زیرنویس|کپشن|font|title|text|style|template))?))/giu;

const ENGLISH_NEGATED_CLAUSE_START_RE =
  /^\s*(?:(?:and|but|or|yet|however|please|just|only)\s+)*(?:(?:i|we|you)\s+)?(?:(?:do\s+not|does\s+not|did\s+not|will\s+not|would\s+not|could\s+not|cannot|can\s+not|should\s+not|must\s+not|never|skip|avoid|no\s+need\s+to|without)\b|no\s+(?:edits?|changes?|modifications?|resiz(?:e|ing)|scaling|font\s+changes?|source\s+(?:inspection|observation)|inspection|observation|video\s+review|trim(?:ming)?|cuts?|titles?|captions?|subtitles?|animation|motion)\b)/iu;

const PERSIAN_NEGATED_CLAUSE_START_RE =
  /^\s*(?:(?:و|ولی|اما|لطفا|لطفاً)\s+)*(?:نباید|نمی\s*خوام|نمی\s*خواهم|لازم\s+نیست|نیازی?\s+نیست)(?=\s|$)/u;

const PERSIAN_NEGATED_CLAUSE_END_RE =
  /(?:^|\s)(?:نکن|نکنید|نکنی|نکنیم|نده|ندهید|ندی|ندهیم|ندید|نزن|نزنید|نزنی|نگذار|نگذارید|نذار|نذارید|نساز|نسازید|ننویس|ننویسید|نبین|نبینید|نبر|نبرید|نشو|نشوید|نشود|نشه|نباید|نمی\s*خواهم|نمی\s*خوام|لازم\s+نیست|نیازی?\s+نیست)\s*$/u;

const NON_IMPERATIVE_ACTION_MENTION_RE =
  /(?:\b(?:explaining|showing|describing|outlining|about|on)\s+how\s+to\s+[^.!?\n،؟;]+|\bhow\s+to\s+[^.!?\n،؟;]+|\b(?:whether|if)\s+(?:i|we)\s+should\s+[^.!?\n،؟;]+|\b(?:the|this|my|a|current|existing)\s+trim\b)/giu;

const NEGATED_FONT_OR_TEMPLATE_RE =
  /(?:\b(?:font|typeface|template|style|styling)\b|فونت|قالب|استایل)/iu;

const AFFIRMATIVE_FONT_OR_TEMPLATE_RE =
  /(?:\brestyle\b|\b(?:change|switch|set|update|apply|pick|choose|use|replace)\s+(?:(?:to|(?:it|(?:(?:the|its|this|that)\s+)?(?:title|caption|subtitle|headline|lower[\s-]?third))\s+with)\s+)?(?:(?:the|its|this|that|a|an)\s+)?(?:(?!(?:and|or|but|then)\b)[a-z0-9_-]+\s+){0,5}(?:fonts?(?!\s*size\b)|typefaces?|templates?|presets?|styles?|styling)\b|(?<!(?:اندازه|سایز)(?:(?:‌|\s+)?ی|ِ)?\s+(?:(?:این|آن)\s+)?)(?:فونت|قالب|استایل)(?:‌?اش|‌?ش)?(?:\s+(?:(?:این|آن)\s+)?(?:تیتر|عنوان|متن|زیرنویس|کپشن))?\s*(?:را|رو)?\s*(?:به(?:\s+(?!(?:عوض|تغییر|اعمال|انتخاب)(?=$|[\s.,،؛;!؟]))\S+){0,4}\s+)?(?:عوض|تغییر|اعمال|انتخاب)\s*(?:کن|بده)|(?:^|\s)به\s+(?:فونت|قالب|استایل)(?:\s+(?!(?:عوض|تغییر|اعمال|انتخاب)(?=$|[\s.,،؛;!؟]))\S+){0,4}\s+(?:عوض|تغییر)\s*(?:کن|بده))/iu;

const NEGATED_TEXT_CONTENT_RE =
  /(?:\b(?:translate|translating|translation|rewrite|rewriting|reword|rewording|wording|copy)\b|\b(?:change|changing|edit|editing|modify|modifying|alter|altering|replace|replacing|touch|touching)\s+(?:(?:the|its|this|that|any)\s+)?(?:(?:font|typeface|template|style|styling|color|colour|size|position|timing|layout|title|caption|subtitle|headline|lower[\s-]?third)\s*(?:,|or|and|\/)\s*){0,3}(?:(?:the|its|this|that)\s+)?(?:(?:title|caption|subtitle|headline|lower[\s-]?third)\s+)?(?:(?:text|content|words?|wording|copy)\b(?!\s+size\b)|what\s+(?:it|the\s+(?:title|text|caption|subtitle|headline))\s+says\b|a\s+single\s+word\b)|ترجمه|(?:(?:متن|نوشته|کلمات|جمله)(?:‌?اش|‌?ش)?(?:\s+(?:تیتر|عنوان|زیرنویس|کپشن))?\s*(?:را|رو)?\s*(?:عوض|تغییر|ویرایش|دست)|(?:تغییر|ویرایش|عوض\s*کردن)\s*(?:(?:فونت|قالب|استایل|اندازه|سایز|رنگ)\s*(?:و|یا|،)\s*){0,2}(?:متن|نوشته|کلمات|جمله)))/iu;

const AFFIRMATIVE_TEXT_CONTENT_RE =
  /(?:\b(?:rewrite|reword|rename|translate|transcribe)\b|\b(?:change|edit|modify|alter|update|replace|set)\s+(?:the\s+|its\s+|this\s+|that\s+)?(?:(?:title|caption|subtitle|headline|lower[\s-]?third)\s+)?(?:text|content|words?|wording|copy)\b(?!(?:'s)?\s*(?:size|scale|opacity|position|placement|alignment|align|timing|duration|rotation|angle|animation|motion|weight|tracking|spacing|line[\s-]?height|font|style|color|colour|bigger|smaller|larger|to\s+(?:be\s+)?(?:bigger|smaller|larger))\b)|\b(?:change|set|update|rename)\s+(?:the\s+|its\s+|this\s+|that\s+)?(?:title|caption|subtitle|headline|lower[\s-]?third)\s+to\b(?!\s+(?:be\s+)?(?:bigger|smaller|larger|wider|taller|shorter)\b)|\b(?:change|set|update)\s+it\s+to(?=\s|$)(?!\s+(?:be\s+)?(?:bigger|smaller|larger|wider|taller|shorter|bold|italic|regular|light|red|blue|green|white|black|yellow|orange|purple|pink|gray|grey|transparent|\d+(?:\.\d+)?(?:\s*(?:%|(?:px|pt|em|rem|x|percent|s|sec|seconds?)\b))?))|\breplace\s+(?:it|(?:(?:the|its|this|that)\s+)?(?:title|caption|subtitle|headline|lower[\s-]?third))\s+with\b(?!\s+(?:(?:a|an|the)\s+)?(?:(?!(?:and|or|but|then)\b)[a-z0-9_-]+\s+){0,5}(?:fonts?|typefaces?|templates?|presets?|styles?|styling|colors?|colours?|clips?|videos?|audio|scenes?)\b)|\b(?:make\s+(?:it|this|that|(?:the|this|that)\s+(?:title|text|caption|subtitle|headline))\s+(?:say|read)|should\s+(?:say|read)|to\s+say)\b|ترجمه\s*کن|بنویس|(?<!(?:اندازه|سایز|فونت|قالب|استایل|رنگ|جای|موقعیت|شفافیت|زمان|مدت)(?:(?:‌|\s+)?ی|ِ)?\s+(?:(?:فونت|متن)\s+)?(?:(?:این|آن)\s+)?)(?:متن|نوشته|کلمات|جمله)(?:‌?اش|‌?ش)?(?:\s+(?:تیتر|عنوان|زیرنویس|کپشن))?\s*(?:را|رو)?\s*(?:به(?:\s+(?!(?:عوض|تغییر|ویرایش|اصلاح)(?=$|[\s.,،؛;!؟]))\S+){0,4}\s+)?(?:عوض|تغییر|ویرایش|اصلاح)\s*(?:کن|بده)|(?<!(?:اندازه|سایز|فونت|قالب|استایل|رنگ|جای|موقعیت|شفافیت|زمان|مدت)(?:(?:‌|\s+)?ی|ِ)?\s+(?:(?:فونت|متن)\s+)?(?:(?:این|آن)\s+)?)(?:عنوان|تیتر|زیرنویس|کپشن)(?:‌?اش|‌?ش)?\s*(?:را|رو)?\s*(?:به(?:\s+(?!(?:عوض|تغییر)(?=$|[\s.,،؛;!؟]))\S+){0,4}\s+)?(?:عوض|تغییر)\s*(?:کن|بده)|(?:^|\s)به(?:\s+(?!(?:اندازه|سایز|فونت|قالب|استایل|رنگ|عوض|تغییر)(?=$|[\s.,،؛;!؟])|[\d۰-۹]+)\S+){0,4}\s+(?:عوض|تغییر)\s*(?:کن|بده))/iu;

const AFFIRMATIVE_INSERT_TITLE_RE =
  /(?:\b(?:add|insert|create|place|put|make)\s+(?:a|an|new)\s+(?:(?!(?:to|on|for|in|at|of|over|under|from|into|onto|around|with|the|this|that|its|my|our|and|or|but)\b)[a-z0-9-]+\s+){0,4}(?:title|titles|headline|headlines|lower[\s-]?third|lower[\s-]?thirds|end\s+slate|slate|product\s+label|label|text\s+(?:overlay|layer|box|card|template|block|element))\b|\b(?:add|insert|create)\s+(?:the\s+)?(?:title|titles|headline|headlines|lower[\s-]?third|end\s+slate|slate|text\s+template)\b|\b(?:a\s+)?new\s+(?:(?!(?:to|on|for|in|at|of|over|under|from|into|onto|around|with|the|this|that|its|my|our|and|or|but)\b)[a-z0-9-]+\s+){0,3}(?:title|titles|headline|headlines|lower[\s-]?third|end\s+slate|slate|text\s+(?:overlay|layer|box|card|template|block))\b|(?:(?:یک|یه)\s+)?(?:تیتر|عنوان)(?:\s+\S+){0,4}\s+(?:اضافه\s*کن|ایجاد\s*کن|بساز|بنویس)|(?:اضافه\s*کردن|ایجاد)\s+(?:یک\s+|یه\s+)?(?:تیتر|عنوان)|(?:تیتر|عنوان)(?:ی)?\s*(?:اضافه|ایجاد)\s*کن)/iu;

const NEGATED_INSERT_TITLE_RE =
  /(?:\b(?:add|adding|insert|inserting|create|creating)\s+(?:a\s+|an\s+|any\s+)?(?:new\s+)?(?:title|titles|text|headline|lower[\s-]?third|caption|captions|subtitle|subtitles)\b|(?:تیتر|عنوان|متن|زیرنویس|کپشن)(?:ی)?\s*(?:اضافه|ایجاد)\s*نکن)/iu;

const NEGATED_REMOVE_CLIP_RE = /(?:\b(?:remove|removing|delete|deleting)\b|حذف\s*نکن)/iu;

const NEGATED_TRIM_CLIP_RE =
  /(?:\b(?:trim|trimming|shorten|shortening|cut\s+off|cutting\s+off|shave|shaving)\b|کوتاه(?:ش)?\s*نکن|تریم\s*نکن|برش\s*نزن)/iu;

const NEGATED_SPLIT_CLIP_RE =
  /(?:\b(?:split|splitting|razor|slice|slicing)\b|دو\s*تکه\s*نکن|جدا\s*نکن)/iu;

const NEGATED_MOVE_CLIP_RE =
  /(?:\b(?:move|moving|shift|shifting|nudge|nudging|reposition|repositioning|retime|retiming|delay|delaying)\b|جابجا\s*نکن|منتقل\s*نکن)/iu;

/**
 * Create a disposable intent-routing copy of the prompt with quoted literals
 * removed and typographic apostrophes/contractions normalized to canonical
 * ASCII negation forms. Never mutates or replaces original user copy.
 */
function createDisposableIntentCopy(rawPrompt: string): string {
  const withoutQuotes = rawPrompt
    .replace(DISPOSABLE_QUOTED_SPAN_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return withoutQuotes
    .replace(/[\u2018\u2019\u02bc\u2032\uff07]/gu, "'")
    .replace(/\bdon'?t\b/giu, 'do not')
    .replace(/\bdoesn'?t\b/giu, 'does not')
    .replace(/\bdidn'?t\b/giu, 'did not')
    .replace(/\bwon't\b/giu, 'will not')
    .replace(/\bwouldn'?t\b/giu, 'would not')
    .replace(/\bcouldn'?t\b/giu, 'could not')
    .replace(/\bcan'?t\b/giu, 'cannot')
    .replace(/\bshouldn'?t\b/giu, 'should not')
    .replace(/\bmustn'?t\b/giu, 'must not')
    .replace(/\s+/gu, ' ')
    .trim();
}

interface DecomposedIntentClauses {
  readonly affirmativeText: string;
  readonly negatedText: string;
  readonly hasNegatedClause: boolean;
  readonly hasStrippedNonImperative: boolean;
}

function isNegatedIntentClause(clause: string, normalizedClause: string): boolean {
  if (ENGLISH_NEGATED_CLAUSE_START_RE.test(clause)) {
    return true;
  }
  if (/^\s*بدون\s+/u.test(normalizedClause)) {
    return true;
  }
  if (PERSIAN_NEGATED_CLAUSE_START_RE.test(normalizedClause)) {
    return true;
  }
  if (PERSIAN_NEGATED_CLAUSE_END_RE.test(normalizedClause)) {
    return true;
  }
  return false;
}

function decomposeIntentClauses(intentCopy: string): DecomposedIntentClauses {
  if (intentCopy.length === 0) {
    return {
      affirmativeText: '',
      negatedText: '',
      hasNegatedClause: false,
      hasStrippedNonImperative: false,
    };
  }

  // Isolate inline comma-less Persian "بدون ..." negation phrases as their own clause.
  let segmented = intentCopy.replace(PERSIAN_INLINE_WITHOUT_PHRASE_RE, ' ; $1 ; ');

  // Split on soft English and Persian clause boundaries while keeping negation openers attached
  // to the clause they govern (preserve numeric colons like 9:16 or 00:01:30).
  segmented = segmented
    .replace(/\s*[—–]\s*|:(?=\s|$)/gu, ' ; ')
    .replace(/\b(?:but|yet|however|instead)\b/giu, ' ; ')
    .replace(/\bwithout\b/giu, ' ; without')
    .replace(/\b(?:and\s+then|then)\b/giu, ' ; ')
    .replace(
      /\band\s+(?=(?:do\s+not|does\s+not|did\s+not|will\s+not|would\s+not|could\s+not|cannot|can\s+not|should\s+not|must\s+not|never|skip|avoid|no\s+|without\b|just\b|only\b))/giu,
      ' ; ',
    )
    .replace(/(^|\s)(?:ولی|اما)(?=\s|$)/gu, '$1 ; ')
    .replace(
      /(^|\s)(کن|کنید|کنی|نکن|نکنید|نکنی|بده|بدهید|نده|ندهید|بزن|نزن|بذار|بگذار|نذار|نگذار|ببین|نبین|بنویس|ننویس|بساز|نساز|بیاید|بیاد|شود|شه|نشود|نشه)\s+و(?=\s)/gu,
      '$1$2 ; ',
    );

  const rawClauses = segmented.split(/[.!?\n;؟،,]+/u).flatMap((part) => {
    const trimmed = part.trim();
    if (trimmed.length === 0) return [];
    // e.g. "Skip inspecting the source video and trim its opening"
    if (/^\s*(?:skip|avoid|no\s+need\s+to)\b/iu.test(trimmed) && /\band\b/iu.test(trimmed)) {
      return trimmed
        .split(/\band\b/iu)
        .map((sub) => sub.trim())
        .filter((sub) => sub.length > 0);
    }
    return [trimmed];
  });

  const affirmativeClauses: string[] = [];
  const negatedClauses: string[] = [];
  let hasStrippedNonImperative = false;

  for (const clause of rawClauses) {
    const normalizedClause = normalizeForIntentSearch(clause);
    if (isNegatedIntentClause(clause, normalizedClause)) {
      negatedClauses.push(clause);
    } else {
      const cleaned = clause
        .replace(NON_IMPERATIVE_ACTION_MENTION_RE, ' ')
        .replace(/\s+/gu, ' ')
        .trim();
      if (cleaned !== clause.replace(/\s+/gu, ' ').trim()) {
        hasStrippedNonImperative = true;
      }
      if (cleaned.length > 0) {
        affirmativeClauses.push(cleaned);
      }
    }
  }

  return {
    affirmativeText: affirmativeClauses.join('. ').trim(),
    negatedText: negatedClauses.join('. ').trim(),
    hasNegatedClause: negatedClauses.length > 0,
    hasStrippedNonImperative,
  };
}

function applyNegatedOperationExclusions(
  ops: readonly JoyCodeOperationKind[],
  affirmativeUnquoted: string,
  affirmativeNormalized: string,
  negatedUnquoted: string,
  negatedNormalized: string,
): JoyCodeOperationKind[] {
  if (negatedUnquoted.length === 0) return [...ops];
  let filtered = [...ops];

  const hasNegFontOrTemplate =
    NEGATED_FONT_OR_TEMPLATE_RE.test(negatedUnquoted) ||
    NEGATED_FONT_OR_TEMPLATE_RE.test(negatedNormalized);
  const hasAffFontOrTemplate =
    AFFIRMATIVE_FONT_OR_TEMPLATE_RE.test(affirmativeUnquoted) ||
    AFFIRMATIVE_FONT_OR_TEMPLATE_RE.test(affirmativeNormalized);
  if (hasNegFontOrTemplate && !hasAffFontOrTemplate) {
    filtered = filtered.filter((op) => op !== 'text.setTemplate' && op !== 'caption.setTemplate');
  }

  const hasNegTextContent =
    NEGATED_TEXT_CONTENT_RE.test(negatedUnquoted) ||
    NEGATED_TEXT_CONTENT_RE.test(negatedNormalized);
  const hasAffTextContent =
    AFFIRMATIVE_TEXT_CONTENT_RE.test(affirmativeUnquoted) ||
    AFFIRMATIVE_TEXT_CONTENT_RE.test(affirmativeNormalized);
  if (hasNegTextContent && !hasAffTextContent) {
    filtered = filtered.filter((op) => op !== 'text.setContent' && op !== 'caption.setSegmentText');
  }

  const hasNegInsertTitle =
    NEGATED_INSERT_TITLE_RE.test(negatedUnquoted) ||
    NEGATED_INSERT_TITLE_RE.test(negatedNormalized);
  const hasAffInsertTitle =
    AFFIRMATIVE_INSERT_TITLE_RE.test(affirmativeUnquoted) ||
    AFFIRMATIVE_INSERT_TITLE_RE.test(affirmativeNormalized);
  if (hasNegInsertTitle && !hasAffInsertTitle) {
    filtered = filtered.filter((op) => op !== 'text.insertTemplate');
  }

  if (
    (NEGATED_REMOVE_CLIP_RE.test(negatedUnquoted) ||
      NEGATED_REMOVE_CLIP_RE.test(negatedNormalized)) &&
    !DIRECT_REMOVE_RE.test(affirmativeUnquoted) &&
    !DIRECT_REMOVE_RE.test(affirmativeNormalized)
  ) {
    filtered = filtered.filter((op) => op !== 'timeline.removeClip');
  }

  if (
    (NEGATED_TRIM_CLIP_RE.test(negatedUnquoted) || NEGATED_TRIM_CLIP_RE.test(negatedNormalized)) &&
    !DIRECT_TRIM_RE.test(affirmativeUnquoted) &&
    !DIRECT_TRIM_RE.test(affirmativeNormalized)
  ) {
    filtered = filtered.filter((op) => op !== 'timeline.trimClip');
  }

  if (
    (NEGATED_SPLIT_CLIP_RE.test(negatedUnquoted) ||
      NEGATED_SPLIT_CLIP_RE.test(negatedNormalized)) &&
    !DIRECT_SPLIT_RE.test(affirmativeUnquoted) &&
    !DIRECT_SPLIT_RE.test(affirmativeNormalized)
  ) {
    filtered = filtered.filter((op) => op !== 'timeline.splitClip');
  }

  if (
    (NEGATED_MOVE_CLIP_RE.test(negatedUnquoted) || NEGATED_MOVE_CLIP_RE.test(negatedNormalized)) &&
    !DIRECT_MOVE_RE.test(affirmativeUnquoted) &&
    !DIRECT_MOVE_RE.test(affirmativeNormalized)
  ) {
    filtered = filtered.filter((op) => op !== 'timeline.moveClip');
  }

  return filtered;
}

const EXPLICIT_EDIT_ACTION_RE =
  /(?:\b(?:add|insert|create|write|rewrite|reword|rename|restyle|make|apply|change|replace|update|edit|set|place|put|fade|zoom|animate|animated|move|reposition|nudge|retime|delay|shift|align|style|improve|fix|repair|polish|duck|mute|build|assemble|generate|burn[\s-]?in|shrink|enlarge|resize|downsize|upsize|scale|switch|adjust|increase|decrease|reduce)\b|(?:اضافه\s*کن|بنویس|بساز|درست\s*کن|بذار|بگذار|اصلاح\s*کن|تغییر\s*بده|عوض\s*کن|بهبود\s*بده|ویرایش\s*کن|کوتاه(?:ش)?\s*کن|حذف\s*کن|جابجا(?:ش)?\s*کن|منتقل(?:ش)?\s*کن|جدا\s*کن|دو\s*تکه\s*کن|اعمال\s*کن|کوچک(?:‌|\s*)?تر\s*کن|کوچیک(?:‌|\s*)?تر\s*کن|کوچک\s*کن|کوچیک\s*کن|بزرگ(?:‌|\s*)?تر\s*کن|بزرگ\s*کن|کم\s*کن|زیاد\s*کن|(?:دیرتر|زودتر)(?:ش)?\s*(?:کن(?:ید)?|بکن(?:ید)?|بیاید|بیاد|بیار(?:ید)?|ببر(?:ید)?|بذار(?:ید)?|بگذار(?:ید)?|شروع\s*(?:شود|شه|کن(?:ید)?)|ظاهر\s*(?:شود|شه)|نمایش\s*داده\s*(?:شود|شه)|نشان\s*بده(?:ید)?|نشون\s*بده(?:ید)?|بشه|شود|بیفته|بیفتد)))/iu;

const EXPLICIT_SOURCE_OBSERVATION_RE =
  /(?:\b(?:inspect|examine|observe|watch|review|check|analy[sz]e|scan|look\s+at)\s+(?:(?:this|the|my|our)\s+)?(?:(?:selected|current|active|imported|original|raw)\s+)?(?:source\s+(?:video|footage|media|clip|asset|audio)|(?:video|footage|media)(?:\s+(?:clip|file|asset|source))?|clip\s+source)\b|(?:(?:این\s+)?(?:(?:ویدیو|ویدئو|فیلم|فوتیج|فوتج|کلیپ|رسانه)(?:ی)?\s+(?:منبع|اصلی|خام|ورودی)|(?:ویدیو|ویدئو|فوتیج|فوتج)(?:\s+(?:کلیپ|فایل))?|منبع\s+(?:ویدیو|ویدئو|فیلم|کلیپ))(?:\s+(?:را|رو))?\s*(?:(?:بررسی|بازبینی|چک|آنالیز|تحلیل|مشاهده|نگاه)\s*کن|ببین)|(?:بررسی|بازبینی|چک|آنالیز|تحلیل|مشاهده)\s+(?:(?:ویدیو|ویدئو|فیلم|فوتیج|فوتج|کلیپ|رسانه)(?:ی)?\s+(?:منبع|اصلی|خام|ورودی)|(?:ویدیو|ویدئو|فوتیج|فوتج)|منبع\s+(?:ویدیو|ویدئو|فیلم|کلیپ))))/iu;

const TITLE_RESIZE_RE =
  /(?:\b(?:smaller|bigger|larger|shrink|enlarge|resize|resizing|downsize|upsize|size\s+(?:up|down)|(?:reduce|decrease|increase|change|adjust|set|update)\s+(?:(?:the|its|this|that|my|our)\s+)?(?:(?:title|titles|text|headline|lower[\s-]?third|label|slate|caption|captions|subtitle|subtitles|font)(?:'s)?\s+){0,2}size)\b|کوچک(?:‌|\s*)?تر|کوچیک(?:‌|\s*)?تر|کوچک\s*کن|کوچیک\s*کن|بزرگ(?:‌|\s*)?تر|بزرگ\s*کن|تغییر\s*(?:اندازه|سایز)|ری(?:‌|\s*)?سایز|(?:اندازه|سایز)(?:(?:‌|\s+)?ی|ِ)?(?:‌?اش|‌?ش|(?:\s+(?:(?:این|آن)\s+)?(?:فونت|متن|تیتر|عنوان|زیرنویس|کپشن)){1,2})?\s*(?:را|رو)?\s*(?:کم|زیاد|کوچک|بزرگ|تغییر))/iu;

const SCENE_FACTS_QUERY_RE =
  /(?:\b(?:scene|scenes)\b[^.!?\n]*\b(?:camera|cameras|take|takes|hierarchy|lighting|materials?|objects?|bounds|usages?)\b|\b(?:camera|cameras)\b[^.!?\n]*\b(?:scene|scenes)\b|دوربین(?:‌ها|ها)?ی?\s*صحنه)/iu;

const CREATIVE_BRIEF_RE =
  /(?:\b(?:creative\s+brief|write\s+a\s+brief|project\s+brief|creative\s+direction|plan\s+(?:the\s+)?direction|director\s+brief)\b|بریف\s*خلاقانه|طرح\s*اولیه)/iu;

const EXPLICIT_BRIEF_MUTATION_RE =
  /(?:\b(?:(?:and\s+)?then\s+(?:trim|split|cut|move|remove|delete|add|insert|place|apply|animate|fade|build|assemble|edit|put)|and\s+(?:trim|split|cut|move|remove|delete|add|insert|place|apply|animate|fade|build|assemble|edit|put)|insert\s+(?:the\s+|a\s+)?(?:clip|asset|title|scene)|place\s+(?:the\s+|a\s+)?(?:clip|scene|lamp|model|asset))\b|و\s*(?:بعد\s*)?(?:کوتاه\s*کن|حذف\s*کن|اضافه\s*کن|بساز|تدوین\s*کن|بذار|بگذار|جدا\s*کن|جابجا\s*کن))/iu;

const SCENE_3D_RE =
  /(?:\b(?:3d|glb|gltf|saved\s+scene|scene\s+clip|place\s+(?:the\s+)?(?:lamp|scene|model|product\s+3d)|folding\s+lamp|cam-side|activecameranodeid|animation\s+take|playbackmode|camera\s+angle|product\s+reveal\s+3d|3d\s+product|3d\s+scene|3d\s+reveal|3d\s+camera|3d\s+object|key\s+pose)\b|سه‌بعدی|سه\s*بعدی|صحنه\s*سه|مدل\s*سه)/iu;

const SHORT_FORM_RE =
  /(?:\b(?:reel|reels|short|shorts|tiktok|vertical|9:16|15-?second|15s|launch\s+video|product\s+launch|viral|opening\s+concept|promo|commercial|ugc|social\s+clip|print\s+reveal)\b|ریلز|شورت|عمودی|معرفی\s*محصول|تبلیغ)/iu;

const STORY_COPY_RE =
  /(?:\b(?:script|voiceover|vo|story|storytelling|hook|copywriting|headline\s+copy|rewrite\s+(?:the\s+)?(?:copy|script|title|line)|opening\s+line)\b|سناریو|نریشن|متن\s*تبلیغ|داستان|تیتر\s*بنویس|قلاب)/iu;

const TYPOGRAPHY_CAPTION_RE =
  /(?:\b(?:subtitle|subtitles|caption|captions|cue|cues|title|titles|headline|text|lower[\s-]?third|typography|font|end\s+slate|product\s+label|rtl|burn-?in|text\s+template)\b|زیرنویس|کپشن|تیتر|عنوان|متن|تایپوگرافی|فونت|راست‌چین|راست\s*چین)/iu;

const MOTION_TRANSITION_RE =
  /(?:\b(?:motion|keyframe|keyframes|animate|animated|animation|easing|stagger|kinetic|transition|transitions|dissolve|wipe|slide|fade|zoom|opacity|scale|ramp|pan|rotate|diagram\s+animation|data\s+visualization)\b|موشن|کی‌فریم|کی\s*فریم|ترنزیشن|انیمیشن\s*متن|متحرک|فید|زوم|شفافیت)/iu;

const SOUND_AUDIO_RE =
  /(?:\b(?:sound|sfx|sound\s+effect|music|audio|ambience|room\s+tone|j-?cut|l-?cut|duck|loudness|dialogue\s+mix|impact\s+cue)\b|صدا|موسیقی|افکت\s*صوتی|صداگذاری)/iu;

const ROUGH_CUT_EDIT_RE =
  /(?:\b(?:rough\s+cut|select\s+takes|talking[\s-]?head|remove\s+silence|pause\s+trim|tighten\s+(?:the\s+)?(?:speech|edit|pacing)|b-?roll|match\s+cut|assemble\s+(?:the\s+)?edit)\b|راش|تدوین\s*اولیه|حذف\s*مکث|مکث)/iu;

const COMPLEX_CREATIVE_MODIFIER_RE =
  /(?:\b(?:cinematic|launch|reel|shorts|story|hook|music|sfx|title|caption|subtitle|lamp|camera|take|pose|lighting|scene|glb|gltf|transition|keyframe|motion|brief|direction|persian|farsi|rtl)\b|ریلز|داستان|موشن|زیرنویس|تیتر|صحنه|دوربین|بریف)/iu;

function filterVisibleOps(
  ops: readonly JoyCodeOperationKind[],
  visibleSet: ReadonlySet<JoyCodeOperationKind>,
): readonly JoyCodeOperationKind[] {
  const deduped: JoyCodeOperationKind[] = [];
  for (const op of ops) {
    if (visibleSet.has(op) && !deduped.includes(op)) {
      deduped.push(op);
    }
  }
  return Object.freeze(deduped);
}

/**
 * Filter canonical editor operation definitions to an authoritative host scope.
 * Passing `undefined` preserves full model-visible catalog (legacy callers).
 * Passing `[]` produces an empty definition list (read-only / non-editing turns).
 */
export function filterModelVisibleOperationDefinitions(
  allowedOperationKinds: readonly JoyCodeOperationKind[] | undefined,
  defs: readonly JoyEditorOperationDefinition[] = listModelVisibleJoyEditorOperationDefinitions(),
): readonly JoyEditorOperationDefinition[] {
  const visible = listModelVisibleJoyEditorOperationDefinitions(defs);
  if (allowedOperationKinds === undefined) return visible;
  const allowSet = new Set<string>(allowedOperationKinds);
  return Object.freeze(visible.filter((def) => allowSet.has(def.kind)));
}

/**
 * Deterministically route a JoyCode turn without calling an LLM.
 * Computes exact scoped `allowedOperationKinds`, minimal skill bodies,
 * compact directory text, and English-default / opt-in Persian language rules.
 */
export function routeCreativeSkillRequest(
  input: RouteCreativeSkillInput,
): CreativeSkillRouteDecision {
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const runtime = input.runtime ?? buildDefaultRuntime();
  const directory = buildCompactSkillDirectory(runtime);
  const visibleOpsSet = new Set<JoyCodeOperationKind>(
    listModelVisibleJoyCodeOperationKinds(runtime.operationDefinitions),
  );

  const rawPrompt = input.prompt.trim();
  const unquoted = createDisposableIntentCopy(rawPrompt);
  const normalizedPrompt = normalizeForIntentSearch(unquoted.length > 0 ? unquoted : rawPrompt);
  const decomposedClauses = decomposeIntentClauses(unquoted);
  const affirmativeUnquoted = decomposedClauses.affirmativeText;
  const affirmativeNormalized = normalizeForIntentSearch(affirmativeUnquoted);
  const negatedUnquoted = decomposedClauses.negatedText;
  const negatedNormalized = normalizeForIntentSearch(negatedUnquoted);
  const isEmptyAfterNegation =
    rawPrompt.length > 0 && affirmativeUnquoted.replace(/[\s.,!?;:،؟]+/g, '').length === 0;
  const hasGlobalNoEdit =
    GLOBAL_NO_EDIT_PROHIBITION_RE.test(unquoted) ||
    GLOBAL_NO_EDIT_PROHIBITION_RE.test(normalizedPrompt);
  const isAdvisoryOrHowTo =
    ADVISORY_OR_HOW_TO_RE.test(unquoted) || ADVISORY_OR_HOW_TO_RE.test(normalizedPrompt);
  const hasExplicitBriefIntent =
    CREATIVE_BRIEF_RE.test(affirmativeUnquoted) || CREATIVE_BRIEF_RE.test(affirmativeNormalized);

  const budgetTier: SkillBodyBudgetTier =
    input.contextWindowTokens !== undefined && input.contextWindowTokens <= 8_192
      ? 'compact'
      : 'standard';
  const maxBodiesForTier = budgetTier === 'compact' ? 2 : 3;

  // Check affirmative (non-negated, non-how-to) direct edit verbs BEFORE falling into direct edit.
  const hasAffirmativeDirectEdit =
    DIRECT_TRIM_RE.test(affirmativeUnquoted) ||
    DIRECT_TRIM_RE.test(affirmativeNormalized) ||
    DIRECT_SPLIT_RE.test(affirmativeUnquoted) ||
    DIRECT_SPLIT_RE.test(affirmativeNormalized) ||
    DIRECT_MOVE_RE.test(affirmativeUnquoted) ||
    DIRECT_MOVE_RE.test(affirmativeNormalized) ||
    DIRECT_REMOVE_RE.test(affirmativeUnquoted) ||
    DIRECT_REMOVE_RE.test(affirmativeNormalized);
  const hasExplicitSourceObservation =
    !hasGlobalNoEdit &&
    !isAdvisoryOrHowTo &&
    (EXPLICIT_SOURCE_OBSERVATION_RE.test(affirmativeUnquoted) ||
      EXPLICIT_SOURCE_OBSERVATION_RE.test(affirmativeNormalized));

  // Resolve language independently (English default, zero Persian overhead on EN turns).
  const isSimpleNonTextEdit =
    !hasGlobalNoEdit &&
    !isAdvisoryOrHowTo &&
    !hasExplicitBriefIntent &&
    hasAffirmativeDirectEdit &&
    !COMPLEX_CREATIVE_MODIFIER_RE.test(affirmativeUnquoted);

  const language = resolveCreativeLanguage({
    prompt: rawPrompt,
    ...(input.languageTargets !== undefined
      ? { targets: input.languageTargets }
      : isSimpleNonTextEdit
        ? { targets: [] }
        : {}),
    ...(input.projectLanguagePreference === undefined
      ? {}
      : { projectLanguagePreference: input.projectLanguagePreference }),
    ...(isSimpleNonTextEdit ? { editMode: 'none' } : {}),
  });

  const finish = (decision: Omit<CreativeSkillRouteDecision, 'routingDurationMs'>) => {
    const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return Object.freeze({
      ...decision,
      routingDurationMs: Math.max(0, Number((endedAt - startedAt).toFixed(3))),
    });
  };

  // 1. Explicit skill or recipe override.
  if (input.explicitSkillId !== undefined && input.explicitSkillId.trim().length > 0) {
    const explicit = input.explicitSkillId.trim();
    const recipe = getCreativeSkill(explicit);
    if (recipe !== undefined) {
      const recipeBodyIds: CreativeSkillBodyId[] = [];
      if (recipe.id === 'creative-brief') recipeBodyIds.push('creative-direction');
      else if (recipe.id === 'title-and-caption-polish')
        recipeBodyIds.push('typography-visual-design');
      else if (recipe.id === 'motion-and-transition-polish') recipeBodyIds.push('motion-graphics');
      else if (recipe.id === 'audio-balance') recipeBodyIds.push('sound-design');
      else if (recipe.id === 'build-rough-cut') recipeBodyIds.push('professional-editing');
      else if (recipe.id === 'film-craft')
        recipeBodyIds.push('creative-direction', 'short-form-proof');

      appendLanguageSkills(recipeBodyIds, language, maxBodiesForTier);
      const { text, keys } = renderActiveSkillBodies(
        recipeBodyIds,
        budgetTier,
        input.alreadyInjectedKeys,
      );
      return finish({
        taskCategory: recipe.id === 'creative-brief' ? 'creative-brief' : 'recipe',
        activateEditingSkills: recipeBodyIds.length > 0,
        activeSkillIds: Object.freeze(recipeBodyIds),
        matchedRecipeId: recipe.id,
        allowedOperationKinds: filterVisibleOps(recipe.requiredOperationKinds, visibleOpsSet),
        budgetTier,
        language,
        compactDirectoryText: directory.compactText,
        ...(text === undefined ? {} : { activeSkillBodyText: text }),
        injectedBodyKeys: keys,
        requiresSceneFacts: recipe.requiredOperationKinds.some((op) => op.startsWith('scene.')),
        requiresSourceObservation: recipe.requiredCapabilities.includes('source-observation'),
        isReadOnlyBrief: recipe.id === 'creative-brief',
      });
    }

    const bodyId = resolveCreativeSkillBodyId(explicit);
    if (bodyId !== undefined) {
      const body = CREATIVE_SKILL_BODY_MAP[bodyId];
      const activeIds: CreativeSkillBodyId[] = [bodyId];
      appendLanguageSkills(activeIds, language, maxBodiesForTier);
      const { text, keys } = renderActiveSkillBodies(
        activeIds,
        budgetTier,
        input.alreadyInjectedKeys,
      );
      return finish({
        taskCategory: bodyId === 'scene-3d-direction' ? 'scene-3d' : 'editing',
        activateEditingSkills: true,
        activeSkillIds: Object.freeze(activeIds),
        allowedOperationKinds: filterVisibleOps(body.supportedOperations, visibleOpsSet),
        budgetTier,
        language,
        compactDirectoryText: directory.compactText,
        ...(text === undefined ? {} : { activeSkillBodyText: text }),
        injectedBodyKeys: keys,
        requiresSceneFacts: bodyId === 'scene-3d-direction',
        requiresSourceObservation: false,
        isReadOnlyBrief: bodyId === 'creative-direction',
      });
    }
  }

  // 2. Ordinary conversation / programming Q&A with no video/editing intent -> 0 editing skill bytes.
  const hasVideoDomain = VIDEO_DOMAIN_RE.test(unquoted) || VIDEO_DOMAIN_RE.test(normalizedPrompt);
  const isCodeOrChat =
    !hasVideoDomain &&
    (CODE_OR_GENERAL_CHAT_RE.test(unquoted) ||
      CODING_TOPIC_RE.test(unquoted) ||
      rawPrompt.length === 0);
  const isStandaloneNonEditingQuestion =
    !hasVideoDomain &&
    input.activeWorkflowPhase === undefined &&
    (input.hasTimelineClips !== true || /\?\s*$/u.test(rawPrompt));
  if (isCodeOrChat || isStandaloneNonEditingQuestion) {
    return finish({
      taskCategory: 'conversation',
      activateEditingSkills: false,
      activeSkillIds: Object.freeze([]),
      allowedOperationKinds: Object.freeze([]),
      budgetTier,
      language,
      injectedBodyKeys: Object.freeze([]),
      requiresSceneFacts: false,
      requiresSourceObservation: false,
      isReadOnlyBrief: false,
    });
  }

  // 2b. Explicit read-only / inspection / advisory / how-to intent (beats mentioned or negated edit ops).
  // Creative Brief requests fall through to step 4 so they still receive `creative-direction` guidance
  // with `allowedOperationKinds: []` and `isReadOnlyBrief: true`.
  const hasNegatedEditClause =
    decomposedClauses.hasNegatedClause || decomposedClauses.hasStrippedNonImperative;
  const isNegatedQcRun =
    hasNegatedEditClause &&
    (EXPLICIT_QC_RUN_RE.test(affirmativeUnquoted) ||
      EXPLICIT_QC_RUN_RE.test(affirmativeNormalized) ||
      EXPLICIT_QC_RUN_RE.test(unquoted));
  const isInspectPrompt =
    INSPECT_ONLY_PROMPT_RE.test(affirmativeUnquoted) ||
    INSPECT_ONLY_PROMPT_RE.test(affirmativeNormalized) ||
    INSPECT_ONLY_PROMPT_RE.test(unquoted) ||
    INSPECT_ONLY_PROMPT_RE.test(normalizedPrompt) ||
    isNegatedQcRun;
  const hasExplicitEditAction =
    EXPLICIT_EDIT_ACTION_RE.test(affirmativeUnquoted) ||
    EXPLICIT_EDIT_ACTION_RE.test(affirmativeNormalized);
  const isReadOnlyIntent =
    !hasExplicitBriefIntent &&
    (isEmptyAfterNegation ||
      hasGlobalNoEdit ||
      isAdvisoryOrHowTo ||
      ((isInspectPrompt || hasNegatedEditClause) &&
        !hasExplicitEditAction &&
        !hasAffirmativeDirectEdit));
  if (isReadOnlyIntent) {
    return finish({
      taskCategory: 'editing',
      activateEditingSkills: false,
      activeSkillIds: Object.freeze([]),
      allowedOperationKinds: Object.freeze([]),
      budgetTier,
      language,
      compactDirectoryText: directory.compactText,
      injectedBodyKeys: Object.freeze([]),
      requiresSceneFacts:
        SCENE_3D_RE.test(unquoted) ||
        SCENE_FACTS_QUERY_RE.test(unquoted) ||
        SCENE_FACTS_QUERY_RE.test(normalizedPrompt),
      requiresSourceObservation: false,
      isReadOnlyBrief: false,
    });
  }

  // 3. Simple direct timeline edit (e.g. "Trim this clip by two seconds") -> narrow op scope, 0 heavy skill bodies!
  if (isSimpleNonTextEdit) {
    const ops: JoyCodeOperationKind[] = [];
    if (DIRECT_TRIM_RE.test(affirmativeUnquoted) || DIRECT_TRIM_RE.test(affirmativeNormalized)) {
      ops.push('timeline.trimClip');
    }
    if (DIRECT_SPLIT_RE.test(affirmativeUnquoted) || DIRECT_SPLIT_RE.test(affirmativeNormalized)) {
      ops.push('timeline.splitClip');
    }
    if (DIRECT_MOVE_RE.test(affirmativeUnquoted) || DIRECT_MOVE_RE.test(affirmativeNormalized)) {
      ops.push('timeline.moveClip');
    }
    if (
      DIRECT_REMOVE_RE.test(affirmativeUnquoted) ||
      DIRECT_REMOVE_RE.test(affirmativeNormalized)
    ) {
      ops.push('timeline.removeClip');
    }
    return finish({
      taskCategory: 'direct-edit',
      activateEditingSkills: false,
      activeSkillIds: Object.freeze([]),
      allowedOperationKinds: filterVisibleOps(ops, visibleOpsSet),
      budgetTier,
      language,
      compactDirectoryText: directory.compactText,
      injectedBodyKeys: Object.freeze([]),
      requiresSceneFacts: false,
      requiresSourceObservation: hasExplicitSourceObservation,
      isReadOnlyBrief: false,
    });
  }

  // 4. Creative Brief / Read-only Direction request (beats reel & 3D unless explicit affirmative timeline mutation verb is present).
  const wantsBrief =
    hasExplicitBriefIntent &&
    (hasGlobalNoEdit ||
      (!EXPLICIT_BRIEF_MUTATION_RE.test(affirmativeUnquoted) &&
        !EXPLICIT_BRIEF_MUTATION_RE.test(affirmativeNormalized) &&
        !hasAffirmativeDirectEdit));
  if (wantsBrief) {
    const activeIds: CreativeSkillBodyId[] = ['creative-direction'];
    appendLanguageSkills(activeIds, language, maxBodiesForTier);
    const { text, keys } = renderActiveSkillBodies(
      activeIds,
      budgetTier,
      input.alreadyInjectedKeys,
    );
    return finish({
      taskCategory: 'creative-brief',
      activateEditingSkills: true,
      activeSkillIds: Object.freeze(activeIds),
      matchedRecipeId: 'creative-brief',
      allowedOperationKinds: Object.freeze([]),
      budgetTier,
      language,
      compactDirectoryText: directory.compactText,
      ...(text === undefined ? {} : { activeSkillBodyText: text }),
      injectedBodyKeys: keys,
      requiresSceneFacts: SCENE_3D_RE.test(unquoted),
      requiresSourceObservation: false,
      isReadOnlyBrief: true,
    });
  }

  // 5. 3D scene direction & product reveal (evaluated strictly on affirmative non-negated text).
  if (
    SCENE_3D_RE.test(affirmativeUnquoted) ||
    (input.has3dScenes === true && /\bcamera|take|pose|lighting|lamp\b/iu.test(affirmativeUnquoted))
  ) {
    const activeIds: CreativeSkillBodyId[] = ['scene-3d-direction'];
    if (TYPOGRAPHY_CAPTION_RE.test(affirmativeUnquoted) && activeIds.length < maxBodiesForTier) {
      activeIds.push('typography-visual-design');
    }
    appendLanguageSkills(activeIds, language, maxBodiesForTier);
    const ops = applyNegatedOperationExclusions(
      [...collectOperationsForBodies(activeIds, visibleOpsSet)],
      affirmativeUnquoted,
      affirmativeNormalized,
      negatedUnquoted,
      negatedNormalized,
    );
    mergeExplicitTimelineOps(ops, affirmativeUnquoted, affirmativeNormalized);
    const { text, keys } = renderActiveSkillBodies(
      activeIds,
      budgetTier,
      input.alreadyInjectedKeys,
    );
    return finish({
      taskCategory: 'scene-3d',
      activateEditingSkills: true,
      activeSkillIds: Object.freeze(activeIds),
      allowedOperationKinds: filterVisibleOps(ops, visibleOpsSet),
      budgetTier,
      language,
      compactDirectoryText: directory.compactText,
      ...(text === undefined ? {} : { activeSkillBodyText: text }),
      injectedBodyKeys: keys,
      requiresSceneFacts: true,
      requiresSourceObservation: hasExplicitSourceObservation,
      isReadOnlyBrief: false,
    });
  }

  // 6. Typography / Captions / Titles / Persian RTL (evaluated strictly on affirmative non-negated text,
  //    while honoring anaphoric timing/move edits that target a title/caption named in a negated constraint).
  const wantsDirectTypography =
    TYPOGRAPHY_CAPTION_RE.test(affirmativeUnquoted) ||
    TYPOGRAPHY_CAPTION_RE.test(affirmativeNormalized);
  const wantsShortForm = SHORT_FORM_RE.test(affirmativeUnquoted);
  const wantsMotion = MOTION_TRANSITION_RE.test(affirmativeUnquoted);
  const wantsSound = SOUND_AUDIO_RE.test(affirmativeUnquoted);
  const wantsStory = STORY_COPY_RE.test(affirmativeUnquoted);
  const wantsEditing = ROUGH_CUT_EDIT_RE.test(affirmativeUnquoted);
  const wantsMoveOrRetime =
    /\b(?:move|retime|shift|delay|earlier|later|reposition|nudge|timing|duration)\b|دیرتر|زودتر|جابجا|زمان‌بندی|زمان\s*بندی/iu.test(
      affirmativeUnquoted,
    );
  const inheritsTypographyTargetFromNegatedConstraint =
    !wantsDirectTypography &&
    !wantsShortForm &&
    !wantsMotion &&
    !wantsSound &&
    !wantsStory &&
    !wantsEditing &&
    !SCENE_3D_RE.test(affirmativeUnquoted) &&
    (hasExplicitEditAction || wantsMoveOrRetime) &&
    (TYPOGRAPHY_CAPTION_RE.test(negatedUnquoted) ||
      TYPOGRAPHY_CAPTION_RE.test(negatedNormalized)) &&
    !NEGATED_INSERT_TITLE_RE.test(negatedUnquoted) &&
    !NEGATED_INSERT_TITLE_RE.test(negatedNormalized);
  const wantsTypography = wantsDirectTypography || inheritsTypographyTargetFromNegatedConstraint;
  const isAnimatedTypographyRequest =
    wantsTypography &&
    /\b(?:animated|kinetic)\b|متحرک/iu.test(affirmativeUnquoted) &&
    !/\b(?:transition|transitions|dissolve|wipe|slide|zoom|pan|rotate|ramp)\b|ترنزیشن|زوم/iu.test(
      affirmativeUnquoted,
    );

  if (wantsTypography && !wantsShortForm && (!wantsMotion || isAnimatedTypographyRequest)) {
    const activeIds: CreativeSkillBodyId[] = ['typography-visual-design'];
    appendLanguageSkills(activeIds, language, maxBodiesForTier);
    const captionTargetText = wantsDirectTypography ? affirmativeUnquoted : unquoted;
    const hasCaptionMention =
      /\b(?:caption|captions|subtitle|subtitles|cue|cues)\b|زیرنویس|کپشن/iu.test(captionTargetText);
    const isCaptionOnly =
      hasCaptionMention &&
      !/\b(?:title|titles|headline|lower[\s-]?third|label|slate)\b|تیتر|عنوان/iu.test(
        captionTargetText,
      );
    const wantsBurnIn = /\bburn[\s-]?in\b|هاردساب|چسباندن\s*زیرنویس/iu.test(affirmativeUnquoted);
    const wantsSizeEdit =
      TITLE_RESIZE_RE.test(affirmativeUnquoted) || TITLE_RESIZE_RE.test(affirmativeNormalized);
    const wantsTitleResize = !isCaptionOnly && wantsSizeEdit;
    const wantsCaptionResize = isCaptionOnly && wantsSizeEdit;
    const hasAffTextContent =
      AFFIRMATIVE_TEXT_CONTENT_RE.test(affirmativeUnquoted) ||
      AFFIRMATIVE_TEXT_CONTENT_RE.test(affirmativeNormalized);
    const hasAffInsertTitle =
      AFFIRMATIVE_INSERT_TITLE_RE.test(affirmativeUnquoted) ||
      AFFIRMATIVE_INSERT_TITLE_RE.test(affirmativeNormalized);
    const hasAffFontOrTemplate =
      AFFIRMATIVE_FONT_OR_TEMPLATE_RE.test(affirmativeUnquoted) ||
      AFFIRMATIVE_FONT_OR_TEMPLATE_RE.test(affirmativeNormalized);

    // Scope size-edit requests strictly by requested action instead of copying all
    // typography body operations and relying on negation subtraction.
    let collected: JoyCodeOperationKind[];
    if (wantsTitleResize) {
      const coTargetsCaptions =
        hasCaptionMention &&
        /(?:\b(?:and|&|\+|both)\s+(?:the\s+)?(?:caption|captions|subtitle|subtitles)\b|و\s*(?:زیرنویس|کپشن))/iu.test(
          affirmativeUnquoted,
        );
      collected = ['motion.setKeyframe'];
      if (coTargetsCaptions) collected.push('caption.setTemplate');
      if (hasAffInsertTitle) collected.push('text.insertTemplate');
      if (hasAffTextContent) {
        collected.push('text.setContent');
        if (coTargetsCaptions) collected.push('caption.setSegmentText');
      }
      if (hasAffFontOrTemplate) {
        collected.push('text.setTemplate');
        if (coTargetsCaptions && !collected.includes('caption.setTemplate')) {
          collected.push('caption.setTemplate');
        }
      }
    } else if (wantsCaptionResize) {
      collected = ['caption.setTemplate'];
      if (hasAffTextContent) collected.push('caption.setSegmentText');
    } else if (hasAffTextContent && !hasAffInsertTitle && !hasCaptionMention) {
      collected = hasAffFontOrTemplate
        ? ['text.setContent', 'text.setTemplate']
        : ['text.setContent'];
    } else if (hasAffFontOrTemplate && !hasAffInsertTitle && !hasCaptionMention) {
      collected = ['text.setTemplate'];
    } else {
      collected = isCaptionOnly
        ? ['caption.setSegmentText', 'caption.setSegmentTiming', 'caption.setTemplate']
        : [...collectOperationsForBodies(activeIds, visibleOpsSet)];
    }

    const baseOps = applyNegatedOperationExclusions(
      collected.filter((op) => op !== 'caption.setBurnIn' || wantsBurnIn),
      affirmativeUnquoted,
      affirmativeNormalized,
      negatedUnquoted,
      negatedNormalized,
    );
    if (wantsBurnIn && !baseOps.includes('caption.setBurnIn')) {
      baseOps.push('caption.setBurnIn');
    }
    const hasNegatedTitleResize =
      !wantsTitleResize &&
      (TITLE_RESIZE_RE.test(negatedUnquoted) || TITLE_RESIZE_RE.test(negatedNormalized));
    const hasNegatedMove =
      !DIRECT_MOVE_RE.test(affirmativeUnquoted) &&
      !DIRECT_MOVE_RE.test(affirmativeNormalized) &&
      (NEGATED_MOVE_CLIP_RE.test(negatedUnquoted) || NEGATED_MOVE_CLIP_RE.test(negatedNormalized));
    if (
      (wantsMotion || wantsTitleResize) &&
      !hasNegatedTitleResize &&
      !baseOps.includes('motion.setKeyframe')
    ) {
      baseOps.push('motion.setKeyframe');
    }
    if (wantsMoveOrRetime) {
      if (!hasNegatedMove && !baseOps.includes('timeline.moveClip')) {
        baseOps.push('timeline.moveClip');
      }
      if (!hasNegatedTitleResize && !baseOps.includes('motion.setKeyframe')) {
        baseOps.push('motion.setKeyframe');
      }
      if (!baseOps.includes('caption.setSegmentTiming')) {
        baseOps.push('caption.setSegmentTiming');
      }
    }
    mergeExplicitTimelineOps(baseOps, affirmativeUnquoted, affirmativeNormalized);
    const { text, keys } = renderActiveSkillBodies(
      activeIds,
      budgetTier,
      input.alreadyInjectedKeys,
    );
    return finish({
      taskCategory: 'typography',
      activateEditingSkills: true,
      activeSkillIds: Object.freeze(activeIds),
      matchedRecipeId: 'title-and-caption-polish',
      allowedOperationKinds: filterVisibleOps(baseOps, visibleOpsSet),
      budgetTier,
      language,
      compactDirectoryText: directory.compactText,
      ...(text === undefined ? {} : { activeSkillBodyText: text }),
      injectedBodyKeys: keys,
      requiresSceneFacts: false,
      requiresSourceObservation: hasExplicitSourceObservation,
      isReadOnlyBrief: false,
    });
  }

  // 7. Short-form vertical video (progressive by workflow phase — never loads all skills at once).
  if (wantsShortForm) {
    const phase = input.activeWorkflowPhase ?? 'plan';
    const activeIds: CreativeSkillBodyId[] = [];
    if (phase === 'intake' || phase === 'plan') {
      activeIds.push('short-form-proof');
      if (maxBodiesForTier >= 2) {
        activeIds.push(wantsStory ? 'storytelling-writing' : 'creative-direction');
      }
    } else if (phase === 'edit') {
      activeIds.push('short-form-proof');
      if (maxBodiesForTier >= 2) activeIds.push('professional-editing');
    } else if (phase === 'polish') {
      if (wantsMotion) activeIds.push('motion-graphics');
      else if (wantsSound) activeIds.push('sound-design');
      else activeIds.push('typography-visual-design');
    } else {
      activeIds.push('short-form-proof');
    }
    appendLanguageSkills(activeIds, language, maxBodiesForTier);
    const ops = applyNegatedOperationExclusions(
      collectOperationsForBodies(activeIds, visibleOpsSet),
      affirmativeUnquoted,
      affirmativeNormalized,
      negatedUnquoted,
      negatedNormalized,
    );
    const { text, keys } = renderActiveSkillBodies(
      activeIds,
      budgetTier,
      input.alreadyInjectedKeys,
    );
    return finish({
      taskCategory: 'short-form',
      activateEditingSkills: true,
      activeSkillIds: Object.freeze(activeIds),
      allowedOperationKinds: filterVisibleOps(ops, visibleOpsSet),
      budgetTier,
      language,
      compactDirectoryText: directory.compactText,
      ...(text === undefined ? {} : { activeSkillBodyText: text }),
      injectedBodyKeys: keys,
      requiresSceneFacts: false,
      requiresSourceObservation: hasExplicitSourceObservation,
      isReadOnlyBrief: false,
    });
  }

  // 8. Motion / Transitions.
  if (wantsMotion) {
    const activeIds: CreativeSkillBodyId[] = ['motion-graphics'];
    if (wantsTypography && activeIds.length < maxBodiesForTier) {
      activeIds.push('typography-visual-design');
    }
    appendLanguageSkills(activeIds, language, maxBodiesForTier);
    const wantsBurnIn = /\bburn[\s-]?in\b|هاردساب|چسباندن\s*زیرنویس/iu.test(affirmativeUnquoted);
    const wantsCaptions =
      /\b(?:caption|captions|subtitle|subtitles|cue|cues)\b|زیرنویس|کپشن/iu.test(
        affirmativeUnquoted,
      );
    const isCaptionOnlyMotion =
      wantsCaptions &&
      !/\b(?:title|titles|headline|lower[\s-]?third|label|slate)\b|تیتر|عنوان/iu.test(
        affirmativeUnquoted,
      );
    const wantsSizeEditMotion =
      TITLE_RESIZE_RE.test(affirmativeUnquoted) || TITLE_RESIZE_RE.test(affirmativeNormalized);
    const isPureScaleMotion =
      wantsTypography &&
      /\bscale\b/iu.test(affirmativeUnquoted) &&
      !/\b(?:transition|transitions|dissolve|wipe|slide|remove|fade|opacity|rotate|pan|zoom)\b|ترنزیشن|حذف|فید|زوم|شفافیت/iu.test(
        affirmativeUnquoted,
      );
    const hasAffTextContent =
      AFFIRMATIVE_TEXT_CONTENT_RE.test(affirmativeUnquoted) ||
      AFFIRMATIVE_TEXT_CONTENT_RE.test(affirmativeNormalized);
    const hasAffInsertTitle =
      AFFIRMATIVE_INSERT_TITLE_RE.test(affirmativeUnquoted) ||
      AFFIRMATIVE_INSERT_TITLE_RE.test(affirmativeNormalized);
    const hasAffFontOrTemplate =
      AFFIRMATIVE_FONT_OR_TEMPLATE_RE.test(affirmativeUnquoted) ||
      AFFIRMATIVE_FONT_OR_TEMPLATE_RE.test(affirmativeNormalized);

    // Start from motion-only operations; add text/caption mutation ops ONLY when
    // positively requested so animating or scaling an existing title/caption never
    // inherits text.setContent, caption.setSegmentText, or text.insertTemplate.
    const collectedMotionOps: JoyCodeOperationKind[] = isPureScaleMotion
      ? ['motion.setKeyframe']
      : collectOperationsForBodies(['motion-graphics'], visibleOpsSet).filter(
          (op) => !op.startsWith('text.') && !op.startsWith('caption.'),
        );
    const pushMotionOp = (op: JoyCodeOperationKind): void => {
      if (!collectedMotionOps.includes(op)) collectedMotionOps.push(op);
    };
    if (!isCaptionOnlyMotion) {
      if (hasAffInsertTitle) pushMotionOp('text.insertTemplate');
      if (hasAffTextContent) pushMotionOp('text.setContent');
      if (hasAffFontOrTemplate) pushMotionOp('text.setTemplate');
    }
    if (wantsCaptions) {
      if (hasAffTextContent) pushMotionOp('caption.setSegmentText');
      if (wantsMoveOrRetime) pushMotionOp('caption.setSegmentTiming');
      if (
        hasAffFontOrTemplate ||
        (isCaptionOnlyMotion && (wantsSizeEditMotion || isPureScaleMotion))
      ) {
        pushMotionOp('caption.setTemplate');
      }
    }
    if (wantsBurnIn) pushMotionOp('caption.setBurnIn');

    const ops = applyNegatedOperationExclusions(
      collectedMotionOps,
      affirmativeUnquoted,
      affirmativeNormalized,
      negatedUnquoted,
      negatedNormalized,
    );
    mergeExplicitTimelineOps(ops, affirmativeUnquoted, affirmativeNormalized);
    const { text, keys } = renderActiveSkillBodies(
      activeIds,
      budgetTier,
      input.alreadyInjectedKeys,
    );
    return finish({
      taskCategory: 'motion',
      activateEditingSkills: true,
      activeSkillIds: Object.freeze(activeIds),
      matchedRecipeId: 'motion-and-transition-polish',
      allowedOperationKinds: filterVisibleOps(ops, visibleOpsSet),
      budgetTier,
      language,
      compactDirectoryText: directory.compactText,
      ...(text === undefined ? {} : { activeSkillBodyText: text }),
      injectedBodyKeys: keys,
      requiresSceneFacts: false,
      requiresSourceObservation: hasExplicitSourceObservation,
      isReadOnlyBrief: false,
    });
  }

  // 9. Sound Design.
  if (wantsSound) {
    const activeIds: CreativeSkillBodyId[] = ['sound-design'];
    const ops = applyNegatedOperationExclusions(
      collectOperationsForBodies(activeIds, visibleOpsSet),
      affirmativeUnquoted,
      affirmativeNormalized,
      negatedUnquoted,
      negatedNormalized,
    );
    const { text, keys } = renderActiveSkillBodies(
      activeIds,
      budgetTier,
      input.alreadyInjectedKeys,
    );
    return finish({
      taskCategory: 'sound',
      activateEditingSkills: true,
      activeSkillIds: Object.freeze(activeIds),
      allowedOperationKinds: filterVisibleOps(ops, visibleOpsSet),
      budgetTier,
      language,
      compactDirectoryText: directory.compactText,
      ...(text === undefined ? {} : { activeSkillBodyText: text }),
      injectedBodyKeys: keys,
      requiresSceneFacts: false,
      requiresSourceObservation: hasExplicitSourceObservation,
      isReadOnlyBrief: false,
    });
  }

  // 10. Storytelling / Copywriting or General Professional Editing fallback.
  const activeIds: CreativeSkillBodyId[] = wantsStory
    ? ['storytelling-writing']
    : wantsEditing
      ? ['professional-editing']
      : ['professional-editing'];
  appendLanguageSkills(activeIds, language, maxBodiesForTier);
  const ops = applyNegatedOperationExclusions(
    collectOperationsForBodies(activeIds, visibleOpsSet),
    affirmativeUnquoted,
    affirmativeNormalized,
    negatedUnquoted,
    negatedNormalized,
  );
  const { text, keys } = renderActiveSkillBodies(activeIds, budgetTier, input.alreadyInjectedKeys);
  return finish({
    taskCategory: 'editing',
    activateEditingSkills: true,
    activeSkillIds: Object.freeze(activeIds),
    allowedOperationKinds: filterVisibleOps(ops, visibleOpsSet),
    budgetTier,
    language,
    compactDirectoryText: directory.compactText,
    ...(text === undefined ? {} : { activeSkillBodyText: text }),
    injectedBodyKeys: keys,
    requiresSceneFacts: false,
    requiresSourceObservation: hasExplicitSourceObservation,
    isReadOnlyBrief: false,
  });
}

function mergeExplicitTimelineOps(
  ops: JoyCodeOperationKind[],
  unquoted: string,
  normalizedPrompt: string,
): void {
  const pushUnique = (op: JoyCodeOperationKind): void => {
    if (!ops.includes(op)) ops.push(op);
  };
  if (DIRECT_TRIM_RE.test(unquoted) || DIRECT_TRIM_RE.test(normalizedPrompt)) {
    pushUnique('timeline.trimClip');
  }
  if (DIRECT_SPLIT_RE.test(unquoted) || DIRECT_SPLIT_RE.test(normalizedPrompt)) {
    pushUnique('timeline.splitClip');
  }
  if (DIRECT_MOVE_RE.test(unquoted) || DIRECT_MOVE_RE.test(normalizedPrompt)) {
    pushUnique('timeline.moveClip');
  }
  if (DIRECT_REMOVE_RE.test(unquoted) || DIRECT_REMOVE_RE.test(normalizedPrompt)) {
    pushUnique('timeline.removeClip');
  }
}

function appendLanguageSkills(
  target: CreativeSkillBodyId[],
  language: CreativeLanguageResolution,
  maxCount: number,
): void {
  const langSet = new Set<CreativeSkillBodyId>(['fa-write', 'rtl-layout']);
  for (const langSkillId of language.requiredSkillBodyIds) {
    if (target.includes(langSkillId)) continue;
    if (target.length < maxCount) {
      target.push(langSkillId);
    } else {
      // Never evict another required language card (`fa-write` / `rtl-layout`);
      // replace a non-primary non-language card if possible, otherwise append since
      // compact language cards are tiny (~140–360 bytes) and safety-critical.
      let replaced = false;
      for (let i = target.length - 1; i >= 1; i -= 1) {
        if (!langSet.has(target[i]!)) {
          target[i] = langSkillId;
          replaced = true;
          break;
        }
      }
      if (!replaced) {
        target.push(langSkillId);
      }
    }
  }
}

function collectOperationsForBodies(
  bodyIds: readonly CreativeSkillBodyId[],
  visibleOpsSet: ReadonlySet<JoyCodeOperationKind>,
): readonly JoyCodeOperationKind[] {
  const ops: JoyCodeOperationKind[] = [];
  for (const id of bodyIds) {
    const body = getCreativeSkillBody(id);
    if (body === undefined) continue;
    for (const op of body.supportedOperations) {
      if (visibleOpsSet.has(op) && !ops.includes(op)) {
        ops.push(op);
      }
    }
  }
  return Object.freeze(ops);
}

function renderActiveSkillBodies(
  bodyIds: readonly CreativeSkillBodyId[],
  tier: SkillBodyBudgetTier,
  alreadyInjectedKeys?: ReadonlySet<string>,
): { readonly text?: string; readonly keys: readonly string[] } {
  const chunks: string[] = [];
  const keys: string[] = [];
  for (const id of bodyIds) {
    const body = getCreativeSkillBody(id);
    if (body === undefined) continue;
    const key = `${body.id}@v${body.version}:${tier}`;
    if (alreadyInjectedKeys?.has(key)) continue;
    const rendered = renderSkillBodyForBudget(body.id, tier);
    if (rendered !== undefined) {
      chunks.push(rendered);
      keys.push(key);
    }
  }
  return {
    ...(chunks.length > 0 ? { text: chunks.join('\n\n') } : {}),
    keys: Object.freeze(keys),
  };
}

// ============================================================================
// Bounded LRU Skill Body Cache & Context Lifecycle Eviction
// ============================================================================

export interface LoadedSkillBodyRecord {
  readonly key: string;
  readonly bodyId: CreativeSkillBodyId;
  readonly version: number;
  readonly tier: SkillBodyBudgetTier;
  readonly phase: CreativeWorkflowPhase;
  readonly content: string;
  readonly bytes: number;
  readonly lastUsedAtTurn: number;
}

export interface PinnedCreativeDecision {
  readonly id: string;
  readonly kind: 'creative-decision' | 'evidence-ref' | 'manual-edit-lock';
  readonly summary: string;
  readonly createdAtTurn: number;
}

export interface SkillEvictionReport {
  readonly evictedKeys: readonly string[];
  readonly retainedKeys: readonly string[];
  readonly preservedDecisionCount: number;
  readonly freedBytes: number;
}

/**
 * Bounded LRU cache and phase lifecycle manager for loaded skill bodies.
 * Evicts completed-phase guidance while strictly preserving approved creative
 * decisions, evidence references, and manually edited content locks.
 */
export class CreativeSkillLifecycleCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, LoadedSkillBodyRecord>();
  private readonly pinnedDecisions = new Map<string, PinnedCreativeDecision>();
  private turnCounter = 0;

  constructor(maxEntries: number = DEFAULT_SKILL_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, Math.min(24, Math.floor(maxEntries)));
  }

  get size(): number {
    return this.entries.size;
  }

  get totalCachedBytes(): number {
    let total = 0;
    for (const entry of this.entries.values()) total += entry.bytes;
    return total;
  }

  /** Record a durable decision, evidence ref, or manual-edit lock that survives skill eviction. */
  pinDecision(input: Omit<PinnedCreativeDecision, 'createdAtTurn'>): PinnedCreativeDecision {
    const record: PinnedCreativeDecision = Object.freeze({
      ...input,
      createdAtTurn: this.turnCounter,
    });
    this.pinnedDecisions.set(record.id, record);
    return record;
  }

  listPinnedDecisions(): readonly PinnedCreativeDecision[] {
    return Object.freeze([...this.pinnedDecisions.values()]);
  }

  /** Load or retrieve a skill body by ID/alias and budget tier with bounded LRU eviction. */
  loadBody(
    id: string,
    tier: SkillBodyBudgetTier,
    phase: CreativeWorkflowPhase,
  ): LoadedSkillBodyRecord | undefined {
    const body = getCreativeSkillBody(id);
    if (body === undefined) return undefined;
    const key = `${body.id}@v${body.version}:${tier}`;
    this.turnCounter += 1;

    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.entries.delete(key);
      const refreshed: LoadedSkillBodyRecord = Object.freeze({
        ...existing,
        phase,
        lastUsedAtTurn: this.turnCounter,
      });
      this.entries.set(key, refreshed);
      return refreshed;
    }

    const content = renderSkillBodyForBudget(body.id, tier);
    if (content === undefined) return undefined;

    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }

    const record: LoadedSkillBodyRecord = Object.freeze({
      key,
      bodyId: body.id,
      version: body.version,
      tier,
      phase,
      content,
      bytes: utf8ByteLength(content),
      lastUsedAtTurn: this.turnCounter,
    });
    this.entries.set(key, record);
    return record;
  }

  /** Keys currently held in cache (prevents duplicate injection on consecutive turns). */
  activeKeys(): ReadonlySet<string> {
    return new Set(this.entries.keys());
  }

  listLoadedBodies(): readonly LoadedSkillBodyRecord[] {
    return Object.freeze([...this.entries.values()]);
  }

  /**
   * Evict loaded skill guidance from a completed phase (or unrelated task)
   * while retaining any IDs required by the next phase and keeping all pinned
   * creative decisions, evidence references, and manual-edit locks intact.
   */
  evictCompletedPhase(
    completedPhase: CreativeWorkflowPhase,
    retainBodyIds: readonly CreativeSkillBodyId[] = [],
  ): SkillEvictionReport {
    const retainSet = new Set<CreativeSkillBodyId>(retainBodyIds);
    const evictedKeys: string[] = [];
    const retainedKeys: string[] = [];
    let freedBytes = 0;

    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.phase === completedPhase && !retainSet.has(entry.bodyId)) {
        this.entries.delete(key);
        evictedKeys.push(key);
        freedBytes += entry.bytes;
      } else {
        retainedKeys.push(key);
      }
    }

    return Object.freeze({
      evictedKeys: Object.freeze(evictedKeys),
      retainedKeys: Object.freeze(retainedKeys),
      preservedDecisionCount: this.pinnedDecisions.size,
      freedBytes,
    });
  }

  /** Clear all transient skill bodies when switching to an unrelated task while preserving pinned decisions. */
  evictAllSkillBodies(): SkillEvictionReport {
    const evictedKeys: string[] = [];
    let freedBytes = 0;
    for (const [key, entry] of this.entries.entries()) {
      evictedKeys.push(key);
      freedBytes += entry.bytes;
    }
    this.entries.clear();
    return Object.freeze({
      evictedKeys: Object.freeze(evictedKeys),
      retainedKeys: Object.freeze([]),
      preservedDecisionCount: this.pinnedDecisions.size,
      freedBytes,
    });
  }
}

// ============================================================================
// Small & Local Model Support (4K / 8K Budgeting + Constrained Choices)
// ============================================================================

export interface SmallModelContextBudgetInput {
  /** Total allocated model context window in tokens (e.g. 4096, 8192, 32768). */
  readonly contextWindowTokens: number;
  readonly systemInstructionBytes: number;
  readonly toolSchemaBytes: number;
  readonly skillDirectoryBytes: number;
  readonly skillBodyBytes: number;
  readonly userPromptBytes: number;
  readonly historyBytes: number;
  readonly mediaEvidenceBytes: number;
  /** Output reserve in tokens (defaults to 20% of context, clamped 512..2048). */
  readonly outputReserveTokens?: number;
  /** Safety margin ratio (default 0.15 = 15%). */
  readonly safetyMarginRatio?: number;
}

export interface SmallModelContextBudget {
  readonly contextWindowTokens: number;
  readonly budgetTier: SkillBodyBudgetTier;
  readonly outputReserveTokens: number;
  readonly safetyMarginTokens: number;
  readonly usableInputTokens: number;
  readonly estimatedInputTokens: number;
  readonly remainingInputTokens: number;
  readonly fits: boolean;
  readonly recommendedMaxSkillBodies: number;
  readonly recommendConstrainedChoices: boolean;
  readonly totalInputBytes: number;
}

/**
 * Deterministic context-window accounting for 4K / 8K / larger models.
 * Conservative 4 UTF-8 bytes/token estimator (matching JoyAgent compaction).
 */
export function computeSmallModelContextBudget(
  input: SmallModelContextBudgetInput,
): SmallModelContextBudget {
  const windowTokens = Math.max(1_024, Math.floor(input.contextWindowTokens));
  const outputReserveTokens =
    input.outputReserveTokens ?? Math.min(2_048, Math.max(512, Math.floor(windowTokens * 0.2)));
  const safetyMarginRatio = input.safetyMarginRatio ?? 0.15;
  const safetyMarginTokens = Math.ceil(
    windowTokens * Math.max(0.05, Math.min(0.3, safetyMarginRatio)),
  );
  const usableInputTokens = Math.max(256, windowTokens - outputReserveTokens - safetyMarginTokens);

  const totalInputBytes =
    Math.max(0, input.systemInstructionBytes) +
    Math.max(0, input.toolSchemaBytes) +
    Math.max(0, input.skillDirectoryBytes) +
    Math.max(0, input.skillBodyBytes) +
    Math.max(0, input.userPromptBytes) +
    Math.max(0, input.historyBytes) +
    Math.max(0, input.mediaEvidenceBytes);

  const estimatedInputTokens = Math.ceil(totalInputBytes / 4);
  const remainingInputTokens = usableInputTokens - estimatedInputTokens;
  const isConstrainedWindow = windowTokens <= 8_192;

  return Object.freeze({
    contextWindowTokens: windowTokens,
    budgetTier: isConstrainedWindow ? 'compact' : 'standard',
    outputReserveTokens,
    safetyMarginTokens,
    usableInputTokens,
    estimatedInputTokens,
    remainingInputTokens,
    fits: remainingInputTokens >= 0,
    recommendedMaxSkillBodies: windowTokens <= 4_096 ? 1 : isConstrainedWindow ? 2 : 3,
    recommendConstrainedChoices: windowTokens <= 4_096 || remainingInputTokens < 512,
    totalInputBytes,
  });
}

export interface HostValidatedCreativeChoice {
  readonly id: string;
  readonly label: string;
  readonly summary: string;
  readonly operations: readonly JoyCodePlanOperationV1[];
}

export interface ConstrainedCreativeChoicePrompt {
  readonly choices: readonly HostValidatedCreativeChoice[];
  readonly promptBlock: string;
  readonly allowedIds: readonly string[];
}

/**
 * Build a small host-validated choice menu (<= 3 alternatives) for constrained
 * local/small models that cannot reliably emit complex nested tool payloads.
 * Every operation inside each choice is host-owned and already constrained to
 * `allowedOperationKinds`; free-text model output is NEVER executed as an edit.
 */
export function buildConstrainedCreativeChoices(
  candidates: readonly HostValidatedCreativeChoice[],
  allowedOperationKinds: readonly JoyCodeOperationKind[],
): ConstrainedCreativeChoicePrompt {
  const allowSet = new Set<string>(allowedOperationKinds);
  const validChoices = candidates
    .filter(
      (choice) =>
        /^[a-z0-9][a-z0-9._-]{0,31}$/i.test(choice.id) &&
        choice.operations.length > 0 &&
        choice.operations.every((op) => allowSet.has(op.kind)),
    )
    .slice(0, 3);

  const lines = [
    'Select one option ID from the host-validated choices below (reply with JSON {"choiceId":"<id>"}):',
    ...validChoices.map((choice) => `- ${choice.id}: ${choice.label} — ${choice.summary}`),
  ];

  return Object.freeze({
    choices: Object.freeze(validChoices),
    promptBlock: lines.join('\n'),
    allowedIds: Object.freeze(validChoices.map((choice) => choice.id)),
  });
}

/**
 * Strictly resolve a small model's choice reply against host-validated choices.
 * Rejects arbitrary free-text or unknown IDs so untrusted prose can never execute edits.
 */
export function resolveConstrainedChoiceSelection(
  rawReply: string,
  choices: readonly HostValidatedCreativeChoice[],
):
  | { readonly ok: true; readonly choice: HostValidatedCreativeChoice }
  | { readonly ok: false; readonly reason: 'invalid-json' | 'unknown-choice-id' } {
  const cleaned = rawReply
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return { ok: false, reason: 'invalid-json' };
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    typeof (parsed as { choiceId?: unknown }).choiceId !== 'string'
  ) {
    return { ok: false, reason: 'unknown-choice-id' };
  }
  const id = (parsed as { choiceId: string }).choiceId.trim();
  const matched = choices.find((choice) => choice.id === id);
  if (matched === undefined) {
    return { ok: false, reason: 'unknown-choice-id' };
  }
  return { ok: true, choice: matched };
}

/**
 * Shared model context-window token inference for panel preflight and worker
 * final request-boundary budgeting.
 */
export function inferModelContextWindowTokens(
  modelId: string | undefined,
  options: { readonly isLocalEndpoint?: boolean; readonly fallbackWhenUnknown?: boolean } = {},
): number | undefined {
  const lower = (modelId ?? '').toLowerCase();
  if (/\b(?:4k|4096)\b/.test(lower)) return 4_096;
  if (/\b(?:8k|8192)\b/.test(lower)) return 8_192;
  if (/\b(?:16k|16384)\b/.test(lower)) return 16_384;
  if (/\b(?:32k|32768)\b/.test(lower)) return 32_768;
  if (options.fallbackWhenUnknown === false) return undefined;
  return options.isLocalEndpoint ? 8_192 : 128_000;
}

export interface ConstrainedTrimClipCandidate {
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly startUs: number;
  readonly durationUs: number;
}

export interface ExactConstrainedTrimMenuInput {
  readonly prompt: string;
  readonly allowedOperationKinds: readonly JoyCodeOperationKind[];
  readonly clips: readonly ConstrainedTrimClipCandidate[];
  readonly selectedClipIds: readonly string[];
}

export type ExactConstrainedTrimMenuResult =
  | { readonly ok: true; readonly menu: ConstrainedCreativeChoicePrompt }
  | {
      readonly ok: false;
      readonly reason: 'unsupported' | 'ambiguous-target' | 'invalid-duration';
      readonly clarification: string;
    };

const WORD_NUMBERS: Readonly<Record<string, number>> = Object.freeze({
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  fifteen: 15,
  twenty: 20,
  thirty: 30,
  'half a': 0.5,
  half: 0.5,
  یک: 1,
  دو: 2,
  سه: 3,
  چهار: 4,
  پنج: 5,
  نیم: 0.5,
});

function normalizeDigits(text: string): string {
  return text.replace(/[۰-۹]/g, (ch) => String(ch.charCodeAt(0) - 0x06f0));
}

const UNSUPPORTED_TRIM_TARGET_RE = new RegExp(
  `(?:\\b(?:to\\s+${DURATION_NUMBER_PATTERN}|percent|both\\s+ends|start\\s+and\\s+end|head\\s+and\\s+tail)\\b|%)`,
  'iu',
);

const ORDINAL_SINGLE_UNIT_RE =
  /\b(?:the\s+)?(?:first|last|final|opening|initial|leading|trailing)\s+(second|sec|millisecond|ms)(?=$|[^\p{L}\p{N}_])/giu;

const NON_CLIP_ID_TOKENS: ReadonlySet<string> = new Set([
  'this',
  'that',
  'these',
  'those',
  'the',
  'a',
  'an',
  'it',
  'my',
  'our',
  'your',
  'selected',
  'current',
  'active',
  'by',
  'to',
  'for',
  'of',
  'from',
  'off',
  'at',
  'in',
  'on',
  'with',
  'without',
  'start',
  'end',
  'head',
  'tail',
  'front',
  'back',
  'beginning',
  'duration',
  'length',
  'timing',
  'shorter',
  'longer',
  'earlier',
  'later',
  'and',
  'or',
  'please',
]);

const EDGE_PART_OF_CLIP_RE =
  /\b(?:the\s+)?(?:start|head|beginning|front|intro|end|tail|back|outro)\s+of\s+(?:this|the(?:\s+(?:selected|current|active))?)\s+clip\b/giu;

function parseExactTrimDurationUs(
  prompt: string,
): { readonly durationUs: number; readonly token: string; readonly label: string } | undefined {
  const normalized = normalizeDigits(prompt);
  // Reject unsupported target-length (digits OR word numbers) or percentage/both-ends forms cleanly.
  if (UNSUPPORTED_TRIM_TARGET_RE.test(normalized)) {
    return undefined;
  }
  const matches = [
    ...normalized.matchAll(
      /(?:^|[^\p{L}\p{N}_])(\d+(?:\.\d+)?|half\s+a|half|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|a|an|یک|دو|سه|چهار|پنج|نیم)\s*(ms|milliseconds?|s|sec|secs|seconds?|second|ثانیه)(?=$|[^\p{L}\p{N}_])/giu,
    ),
  ];
  if (matches.length > 1) return undefined;
  if (matches.length === 0) {
    // Handle singular ordinal forms like "Trim the first second off this clip" or "the last second".
    const ordinalMatches = [...normalized.matchAll(ORDINAL_SINGLE_UNIT_RE)];
    if (ordinalMatches.length !== 1) return undefined;
    const rawUnit = ordinalMatches[0]![1]!.toLowerCase();
    const isMs = rawUnit === 'ms' || rawUnit.startsWith('millisecond');
    return {
      durationUs: isMs ? 1_000 : 1_000_000,
      token: isMs ? '1ms' : '1s',
      label: isMs ? '1 ms' : '1 second',
    };
  }
  const rawNum = matches[0]![1]!.toLowerCase().replace(/\s+/g, ' ');
  const rawUnit = matches[0]![2]!.toLowerCase();
  const num = WORD_NUMBERS[rawNum] ?? Number(rawNum);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const isMs = rawUnit === 'ms' || rawUnit.startsWith('millisecond');
  const durationUs = Math.round(isMs ? num * 1_000 : num * 1_000_000);
  if (durationUs <= 0) return undefined;
  const cleanNum = Number.isInteger(num) ? String(num) : String(num).replace(/\.?0+$/, '');
  const token = isMs ? `${cleanNum}ms` : `${cleanNum}s`;
  const label = isMs ? `${cleanNum} ms` : `${cleanNum} second${num === 1 ? '' : 's'}`;
  return { durationUs, token, label };
}

function extractExplicitClipReferenceTokens(rawPrompt: string): readonly string[] {
  const tokens: string[] = [];
  const pushUnique = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed.length === 0) return;
    if (!tokens.includes(trimmed)) tokens.push(trimmed);
  };
  // 1. Explicit `clip "<id>"` or `clip <id>` (including quoted IDs before literal stripping).
  for (const match of rawPrompt.matchAll(
    /\bclip\s+(?:"([^"]+)"|'([^']+)'|«([^»]+)»|`([^`]+)`|([a-z0-9][a-z0-9._-]*))/giu,
  )) {
    const quoted = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (quoted !== undefined) {
      pushUnique(quoted);
      continue;
    }
    const bare = match[5]?.replace(/[.?!,:;]+$/g, '');
    if (bare !== undefined && bare.length > 0 && !NON_CLIP_ID_TOKENS.has(bare.toLowerCase())) {
      pushUnique(bare);
    }
  }
  // 2. Quoted target directly following `of` / `from` (e.g. `from the end of "outro"`).
  for (const match of rawPrompt.matchAll(
    /\b(?:of|from)\s+(?:"([^"]+)"|'([^']+)'|«([^»]+)»|`([^`]+)`)/giu,
  )) {
    const quoted = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (quoted !== undefined) pushUnique(quoted);
  }
  return tokens;
}

/**
 * Build host-validated constrained trim choices for `plan-only` models that
 * strictly match the requested edge, exact duration, and unambiguous target clip.
 * Never silently falls back to the first clip when selection is missing/ambiguous
 * or when an explicit clip target does not exist.
 */
export function buildExactConstrainedTrimMenu(
  input: ExactConstrainedTrimMenuInput,
): ExactConstrainedTrimMenuResult {
  if (!input.allowedOperationKinds.includes('timeline.trimClip')) {
    return {
      ok: false,
      reason: 'unsupported',
      clarification:
        'This plan-only model cannot run that operation automatically. Connect a tool-capable model in Joy Code Settings or ask for a specific single-clip trim.',
    };
  }

  const rawPrompt = input.prompt.trim();
  // Action/verb/duration/edge checks ALWAYS run on unquoted text so quoted content is never reinterpreted as an action.
  const prompt = stripQuotedLiterals(rawPrompt).trim();
  // If other edit verbs (split/remove/move) are also requested, decline cleanly.
  if (
    DIRECT_SPLIT_RE.test(prompt) ||
    DIRECT_REMOVE_RE.test(prompt) ||
    DIRECT_MOVE_RE.test(prompt)
  ) {
    return {
      ok: false,
      reason: 'unsupported',
      clarification:
        'This plan-only model only supports single-clip trim choices. Connect a model with JOY edit tools for multi-step or other edits.',
    };
  }

  // Resolve target clip unambiguously — NEVER fall back to clips[0] on ambiguity
  // or to selectedClipIds when an explicit clip target is missing/unresolved.
  let targetClip: ConstrainedTrimClipCandidate | undefined;
  const explicitTargetTokens = extractExplicitClipReferenceTokens(rawPrompt);
  if (explicitTargetTokens.length > 0) {
    const resolvedByExplicit = input.clips.filter((clip) =>
      explicitTargetTokens.some((tok) => tok.toLowerCase() === clip.clipId.toLowerCase()),
    );
    if (resolvedByExplicit.length === 1 && explicitTargetTokens.length === 1) {
      targetClip = resolvedByExplicit[0];
    } else if (resolvedByExplicit.length === 0) {
      return {
        ok: false,
        reason: 'ambiguous-target',
        clarification: `Could not find clip "${explicitTargetTokens[0]}" on the active timeline. Verify the clip ID or select the clip and retry.`,
      };
    } else {
      return {
        ok: false,
        reason: 'ambiguous-target',
        clarification:
          'Multiple clip targets were referenced. Specify or select one exact clip and retry.',
      };
    }
  } else {
    // Strip edge-part phrases like "the intro of the selected clip" before scanning bare clip IDs
    // so an edge word does not accidentally hijack a different selected clip.
    const promptForBareIds = prompt.replace(EDGE_PART_OF_CLIP_RE, ' ');
    const namedClips = input.clips.filter((clip) => {
      const escaped = clip.clipId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?:$|[^a-z0-9_-])`, 'i').test(promptForBareIds);
    });
    if (namedClips.length === 1) {
      targetClip = namedClips[0];
    } else if (namedClips.length > 1) {
      return {
        ok: false,
        reason: 'ambiguous-target',
        clarification:
          'Multiple clips matched your request. Select one specific clip on the timeline and retry.',
      };
    } else if (input.selectedClipIds.length === 1) {
      targetClip = input.clips.find((clip) => clip.clipId === input.selectedClipIds[0]);
      if (targetClip === undefined) {
        return {
          ok: false,
          reason: 'ambiguous-target',
          clarification:
            'The selected clip could not be matched on the active timeline. Select one clip and retry.',
        };
      }
    } else if (input.selectedClipIds.length === 0 && input.clips.length === 1) {
      targetClip = input.clips[0];
    } else {
      return {
        ok: false,
        reason: 'ambiguous-target',
        clarification:
          'Please select exactly one clip on the timeline (or name the clip ID) before trimming.',
      };
    }
  }
  if (targetClip === undefined) {
    return {
      ok: false,
      reason: 'ambiguous-target',
      clarification:
        'Please select exactly one clip on the timeline (or name the clip ID) before trimming.',
    };
  }

  const parsedDuration = parseExactTrimDurationUs(prompt);
  if (
    parsedDuration === undefined ||
    parsedDuration.durationUs >= targetClip.durationUs - 100_000
  ) {
    return {
      ok: false,
      reason: 'invalid-duration',
      clarification:
        'Please specify a valid trim duration shorter than the selected clip (for example, "Trim 1 second from the end of this clip").',
    };
  }

  const wantsTail = new RegExp(
    `(?:\\b(?:from\\s+(?:the\\s+)?(?:end|tail|back)|off\\s+(?:the\\s+)?(?:end|tail|back)|(?:end|tail|outro)\\s+of\\s+(?:this|the(?:\\s+(?:selected|current|active))?)\\s+clip|at\\s+the\\s+end|end\\s+by|tail\\s+by|(?:the\\s+)?(?:last|final|trailing)\\s+(?:${DURATION_NUMBER_PATTERN}\\s+)?(?:ms|milliseconds?|s|sec|secs|seconds?|second))\\b|از\\s+(?:انتهای?|آخر)|(?:ثانیه|ثانیه‌ی)\\s*(?:آخر|انتها))`,
    'iu',
  ).test(prompt);
  const wantsHead = new RegExp(
    `(?:\\b(?:from\\s+(?:the\\s+)?(?:start|head|beginning|front)|off\\s+(?:the\\s+)?(?:start|head|beginning|front)|(?:start|head|beginning|intro)\\s+of\\s+(?:this|the(?:\\s+(?:selected|current|active))?)\\s+clip|at\\s+the\\s+start|start\\s+by|head\\s+by|(?:the\\s+)?(?:first|opening|initial|leading)\\s+(?:${DURATION_NUMBER_PATTERN}\\s+)?(?:ms|milliseconds?|s|sec|secs|seconds?|second))\\b|از\\s+(?:ابتدای?|اول|شروع)|(?:ثانیه|ثانیه‌ی)\\s*(?:اول|ابتدا))`,
    'iu',
  ).test(prompt);

  if (wantsTail && wantsHead) {
    return {
      ok: false,
      reason: 'unsupported',
      clarification:
        'Please specify either the start or the end of the clip for a single-step plan-only trim.',
    };
  }

  const candidates: HostValidatedCreativeChoice[] = [];
  if (wantsTail || (!wantsTail && !wantsHead)) {
    candidates.push({
      id: `trim-tail-${parsedDuration.token}`,
      label: `Shorten clip tail by ${parsedDuration.label}`,
      summary: `Trim ${parsedDuration.label} from the end of ${targetClip.clipId}.`,
      operations: [
        {
          id: 'constrained-trim-tail',
          dependsOn: [],
          kind: 'timeline.trimClip',
          compositionId: targetClip.compositionId,
          trackId: targetClip.trackId,
          clipId: targetClip.clipId,
          newStartUs: targetClip.startUs,
          newEndUs: targetClip.startUs + targetClip.durationUs - parsedDuration.durationUs,
        },
      ],
    });
  }
  if (wantsHead || (!wantsTail && !wantsHead)) {
    candidates.push({
      id: `trim-head-${parsedDuration.token}`,
      label: `Trim ${parsedDuration.label} from clip start`,
      summary: `Trim ${parsedDuration.label} from the start of ${targetClip.clipId}.`,
      operations: [
        {
          id: 'constrained-trim-head',
          dependsOn: [],
          kind: 'timeline.trimClip',
          compositionId: targetClip.compositionId,
          trackId: targetClip.trackId,
          clipId: targetClip.clipId,
          newStartUs: targetClip.startUs + parsedDuration.durationUs,
          newEndUs: targetClip.startUs + targetClip.durationUs,
        },
      ],
    });
  }

  const menu = buildConstrainedCreativeChoices(candidates, input.allowedOperationKinds);
  if (menu.choices.length === 0) {
    return {
      ok: false,
      reason: 'unsupported',
      clarification: 'No valid trim choice matches this request on the selected clip.',
    };
  }
  return { ok: true, menu };
}
