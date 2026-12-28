import {
  getCreativeSkill,
  validateCreativeBrief,
  type CreativeBriefV1,
  type CreativeSkillManifest,
  type JoyCodeOperationKind,
} from '@joy-media/agent-tools';
import type { JoyAgentHostToolName } from './host-tool-contract.js';
import { QC_HOST_TOOL_NAMES } from './qc-request-intent.js';
import type { CreativeSkillRunScope } from './skill-runner.js';
import type { CreativeSkillHostPrimitives } from './creative-skill-host-adapter.js';
import type { DirectorVerificationReport } from './director-verifier.js';
import type { JoyAgentRunErrorCode } from './run-events.js';

/**
 * The terminal state of one scoped recipe tool-loop. `prepared` carries the
 * opaque proposal identity; `answer` is the advisory/no-edit outcome; `failed`
 * is a redacted host/provider failure. `code` is the run error code, when the
 * engine sent one; the message is for the log only and never shown in the chat.
 */
export type CreativeSkillScopedToolLoopResult =
  | {
      readonly kind: 'prepared';
      readonly changeSetId: string;
      readonly operationDigest: string;
      readonly operationCount: number;
      readonly repairAttempts: number;
    }
  | { readonly kind: 'answer'; readonly text: string }
  | {
      readonly kind: 'failed';
      readonly message: string;
      readonly code?: JoyAgentRunErrorCode;
    };

export interface CreativeSkillScopedToolLoopInput {
  readonly skillId: CreativeSkillManifest['id'];
  readonly scope: CreativeSkillRunScope;
  readonly signal: AbortSignal;
  readonly allowedToolNames: readonly JoyAgentHostToolName[];
  readonly allowedOperationKinds?: readonly JoyCodeOperationKind[];
  readonly prompt: string;
  readonly maxRepairProposals: number;
}

/**
 * Narrow function dependencies wired from the `App.tsx` object graph. Keeping
 * them as functions rather than the raw host objects lets the primitives be
 * unit-tested without a Worker.
 */
export interface CreativeSkillEditorPrimitiveDeps {
  readProjectContext(input: {
    readonly scope: CreativeSkillRunScope;
    readonly contextSelectors: readonly string[];
    readonly signal: AbortSignal;
  }): Promise<{ readonly summary: string }>;

  /** Runs one scoped `runJoyAgentTask` tool-loop to a terminal state. */
  runScopedToolLoop(
    input: CreativeSkillScopedToolLoopInput,
  ): Promise<CreativeSkillScopedToolLoopResult>;

  /**
   * Optional read-only Creative Brief service (reuses `runCreativeBriefTask`).
   * Produces a validated brief artifact with zero timeline mutations.
   */
  runCreativeBrief?(input: {
    readonly scope: CreativeSkillRunScope;
    readonly prompt: string;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly brief: CreativeBriefV1;
    readonly summary: string;
    readonly uncertainty?: string;
  }>;

  /** Reads the coverage the scoped tool-loop's observation produced. */
  readObservationCoverage(input: {
    readonly scope: CreativeSkillRunScope;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly coverageSummary: string;
    readonly coverageComplete: boolean;
    readonly evidenceIds: readonly string[];
    readonly moment?: { readonly summary: string };
    readonly uncertainty?: string;
  }>;

  /** Confirms the renderer acknowledged the staged preview of a prepared change. */
  confirmPreviewRendered(input: {
    readonly scope: CreativeSkillRunScope;
    readonly changeSetId: string;
    readonly signal: AbortSignal;
  }): Promise<{ readonly previewId: string; readonly rendererAcknowledged: boolean }>;

  /** Runs the O6 composed + encoded-output verification for verify-deliverable. */
  verifyComposedAndEncoded(input: {
    readonly scope: CreativeSkillRunScope;
    readonly signal: AbortSignal;
    readonly evidenceRequirements: readonly string[];
  }): Promise<{ readonly report: DirectorVerificationReport; readonly summary: string }>;
}

const OBSERVE_TOOLS: readonly JoyAgentHostToolName[] = [
  'media_describe',
  'media_observe',
  'media_frames',
  'evidence_read',
  'evidence_coverage',
];

/**
 * Product-owned recipe prompt templates. These are constants: never model- or
 * user-authored, and they cannot widen the tool allow-list.
 */
const RECIPE_PROMPTS: Readonly<Record<CreativeSkillManifest['id'], string>> = Object.freeze({
  'creative-brief':
    'Read the goal and existing brief. Produce a bounded structured Creative Brief with audience, one visible change, proof shot and locked constraints. Distinguish observed sources from assumptions and missing views. Make no editor change.',
  'watch-and-map':
    'Identify the source assets and requested ranges, read bounded source samples within budget, and return an evidence map with explicit sampled coverage and uncertainty. Make no editor change.',
  'find-moment':
    'Resolve the requested source and search interval, inspect the bounded exact interval, and return one cited source time range with its coverage status. Make no editor change.',
  'build-rough-cut':
    'Resolve source ranges and target tracks. Preserve complete thoughts, negations, pauses that carry meaning and action across joins. Cite source intervals and prepare reversible typed timeline operations. Only prepare a change, never apply it.',
  'title-and-caption-polish':
    'Inspect the bounded title and caption context. Preserve approved words, right-to-left shaping and timing outside the request. Check the longest line and worst contrast through exit or flag missing readback. Only prepare a typed change, never apply it.',
  'motion-and-transition-polish':
    'Resolve supported properties, handles and actual junctions. Follow a gesture or edge across the cut. Check peak overlap and the first clear incoming frame. Only prepare typed operations at those targets, never apply them.',
  'audio-balance':
    'Measure bounded audio evidence and uncertainty. Protect speech, align sync cues by audible attack and keep the tail. Report listening separately. Only prepare a mix proposal through the verified adapter, never apply it.',
  'verify-deliverable':
    'Capture the frozen composed output and verify the final encoded media timing and tracks against explicit predicates. Make no editor change.',
  'film-craft':
    'Say the film in two causal sentences. Inspect revision, tracks, capabilities and fonts once. Choose a view where the subject reads without labels. Flag missing subjects. Prepare one reversible staging plan for placement, camera, light, motion, sound and type. Use the requested language (English default, Persian or bilingual by request, literal U+200C for Persian). Check the workprint at joins, fastest action, smallest text and payoff. Allow at most one batched repair. Report decoded delivery and listening separately, marking unavailable checks.',
});

export const CREATIVE_SKILL_RECIPE_PROMPTS = RECIPE_PROMPTS;

/** Compute the manifest-derived host tool allow-list for one recipe. */
export function buildCreativeSkillToolAllowList(
  skill: CreativeSkillManifest,
): readonly JoyAgentHostToolName[] {
  const tools: JoyAgentHostToolName[] = ['read_project_context'];
  const needsObservation = !(
    skill.evidenceRequirements.length === 1 && skill.evidenceRequirements[0] === 'none'
  );
  if (needsObservation) tools.push(...OBSERVE_TOOLS);
  if (skill.evidenceRequirements.includes('transcript')) tools.push('media_transcript');
  if (skill.requiredOperationKinds.length > 0) tools.push('validate_proposal');
  if (skill.id === 'film-craft') tools.push(...QC_HOST_TOOL_NAMES);
  return Object.freeze([...new Set(tools)]);
}

function buildCreativeSkillPrompt(
  skill: CreativeSkillManifest,
  priorSummaries: readonly string[],
): string {
  const base = RECIPE_PROMPTS[skill.id];
  const context =
    priorSummaries.length > 0 ? `\n\nContext so far:\n- ${priorSummaries.join('\n- ')}` : '';
  const operations =
    skill.requiredOperationKinds.length > 0
      ? `\n\nAllowed canonical operations: ${skill.requiredOperationKinds.join(', ')}.`
      : '';
  return `${skill.title}. ${base}${operations}${context}`.slice(0, 8_000);
}

class CreativeSkillToolLoopFailure extends Error {
  /** The run error code the runner keeps for the message table. */
  readonly code: JoyAgentRunErrorCode | undefined;

  constructor(message: string, code?: JoyAgentRunErrorCode) {
    super(`JOY_CREATIVE_SKILL_TOOL_LOOP:${message}`);
    this.name = 'CreativeSkillToolLoopFailure';
    this.code = code;
  }
}

/**
 * Build the editor `CreativeSkillHostPrimitives` for one recipe run. A single
 * scoped tool-loop is run lazily on the first model-needing checkpoint and its
 * terminal state is shared by `observe` and `propose`.
 */
export function createCreativeSkillEditorPrimitives(
  deps: CreativeSkillEditorPrimitiveDeps,
  scope: CreativeSkillRunScope,
): CreativeSkillHostPrimitives {
  let toolLoop: Promise<CreativeSkillScopedToolLoopResult> | undefined;
  let priorForPrompt: readonly string[] = [];

  const ensureToolLoop = (
    skill: CreativeSkillManifest,
    signal: AbortSignal,
  ): Promise<CreativeSkillScopedToolLoopResult> => {
    if (toolLoop === undefined) {
      toolLoop = deps.runScopedToolLoop({
        skillId: skill.id,
        scope,
        signal,
        allowedToolNames: buildCreativeSkillToolAllowList(skill),
        allowedOperationKinds: skill.requiredOperationKinds,
        prompt: buildCreativeSkillPrompt(skill, priorForPrompt),
        maxRepairProposals: skill.budget.maxRepairProposals,
      });
    }
    return toolLoop;
  };

  return {
    async readProjectContext(input) {
      return deps.readProjectContext({
        scope: input.scope,
        contextSelectors: input.contextSelectors,
        signal: input.signal,
      });
    },

    async observeSources(input) {
      const skill = manifestFor(input.skillId);
      const result = await ensureToolLoop(skill, input.signal);
      if (result.kind === 'failed')
        throw new CreativeSkillToolLoopFailure(result.message, result.code);
      const coverage = await deps.readObservationCoverage({
        scope: input.scope,
        signal: input.signal,
      });
      priorForPrompt = [...priorForPrompt, coverage.coverageSummary];
      return {
        evidenceIds: coverage.evidenceIds,
        coverageSummary: coverage.coverageSummary,
        coverageComplete: coverage.coverageComplete,
        ...(coverage.moment === undefined ? {} : { moment: coverage.moment }),
        ...(coverage.uncertainty === undefined ? {} : { uncertainty: coverage.uncertainty }),
      };
    },

    async prepareChange(input) {
      const skill = manifestFor(input.skillId);
      if (skill.id === 'creative-brief') {
        if (deps.runCreativeBrief !== undefined) {
          const briefResult = await deps.runCreativeBrief({
            scope: input.scope,
            prompt: buildCreativeSkillPrompt(skill, priorForPrompt),
            signal: input.signal,
          });
          if (!validateCreativeBrief(briefResult.brief).valid) {
            return { kind: 'unavailable', reason: 'invalid-creative-brief' };
          }
          const summary =
            briefResult.summary.trim().length > 0
              ? briefResult.summary.trim()
              : formatCreativeBriefSummary(briefResult.brief);
          if (summary.length === 0) {
            return { kind: 'unavailable', reason: 'empty-creative-brief' };
          }
          const uncertainty =
            briefResult.uncertainty ?? formatCreativeBriefUncertainty(briefResult.brief);
          return {
            kind: 'brief',
            brief: briefResult.brief,
            summary: summary.slice(0, MAX_BRIEF_SUMMARY),
            ...(uncertainty === undefined
              ? {}
              : { uncertainty: uncertainty.slice(0, MAX_BRIEF_SUMMARY) }),
          };
        }
        const briefLoop = await ensureToolLoop(skill, input.signal);
        if (briefLoop.kind === 'failed')
          throw new CreativeSkillToolLoopFailure(briefLoop.message, briefLoop.code);
        if (briefLoop.kind === 'answer' && briefLoop.text.trim().length > 0) {
          const parsedBrief = parseValidatedCreativeBriefJson(briefLoop.text);
          if (parsedBrief === undefined) {
            return { kind: 'unavailable', reason: 'invalid-creative-brief' };
          }
          const summary = formatCreativeBriefSummary(parsedBrief);
          const uncertainty = formatCreativeBriefUncertainty(parsedBrief);
          return {
            kind: 'brief',
            brief: parsedBrief,
            summary,
            ...(uncertainty === undefined ? {} : { uncertainty }),
          };
        }
        return { kind: 'unavailable', reason: 'invalid-creative-brief' };
      }
      const result = await ensureToolLoop(skill, input.signal);
      if (result.kind === 'failed')
        throw new CreativeSkillToolLoopFailure(result.message, result.code);
      if (result.kind === 'answer') return { kind: 'unavailable', reason: 'no-actionable-edit' };
      return {
        kind: 'prepared',
        changeSetId: result.changeSetId,
        operationDigest: result.operationDigest,
        operationCount: result.operationCount,
        repairAttempts: result.repairAttempts,
        summary: `Prepared ${result.operationCount} typed operation${
          result.operationCount === 1 ? '' : 's'
        } for ${skill.title}.`,
      };
    },

    async stagePreview(input) {
      const ack = await deps.confirmPreviewRendered({
        scope: input.scope,
        changeSetId: input.changeSetId,
        signal: input.signal,
      });
      return {
        previewId: ack.previewId,
        rendererAcknowledged: ack.rendererAcknowledged,
        summary: ack.rendererAcknowledged
          ? 'Before/after preview acknowledged by the renderer.'
          : 'The renderer did not acknowledge the staged preview.',
      };
    },

    async verifyDeliverable(input) {
      return deps.verifyComposedAndEncoded({
        scope: input.scope,
        signal: input.signal,
        evidenceRequirements: input.evidenceRequirements,
      });
    },
  };
}

const MAX_BRIEF_SUMMARY = 2048;

/**
 * Format a validated Creative Brief into a rich human-readable summary that
 * preserves the resolved goal alongside concrete recommendations and
 * assumptions text (never collapsing them to bare counts).
 */
export function formatCreativeBriefSummary(brief: CreativeBriefV1): string {
  const parts: string[] = [brief.interpretedGoal.resolvedGoal.trim()];
  if (brief.recommendations.length > 0) {
    const recItems = brief.recommendations.map((rec, index) => {
      const rationale = rec.rationale.trim();
      const intent = rec.proposedIntent?.trim();
      const detail =
        intent && intent.length > 0 && !rationale.includes(intent)
          ? `${rationale} — ${intent}`
          : rationale;
      return `${index + 1}. [${rec.kind}] ${detail}`;
    });
    parts.push(`Recommendations: ${recItems.join('; ')}`);
  } else {
    parts.push('Read-only brief validated with zero timeline edits.');
  }
  if (brief.assumptions.length > 0) {
    const assumptionItems = brief.assumptions.map(
      (assumption, index) => `${index + 1}. ${assumption.statement.trim()}`,
    );
    parts.push(`Assumptions: ${assumptionItems.join('; ')}`);
  }
  return parts.join('\n').slice(0, MAX_BRIEF_SUMMARY);
}

/** Format concrete inferred assumptions for review, or undefined when none exist. */
export function formatCreativeBriefUncertainty(brief: CreativeBriefV1): string | undefined {
  if (brief.assumptions.length === 0) return undefined;
  const statements = brief.assumptions.map((assumption) => assumption.statement.trim());
  return `Assumptions to review: ${statements.join('; ')}`.slice(0, MAX_BRIEF_SUMMARY);
}

function parseValidatedCreativeBriefJson(text: string): CreativeBriefV1 | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return undefined;
  }
  if (!validateCreativeBrief(parsed).valid) return undefined;
  return parsed as CreativeBriefV1;
}

function manifestFor(skillId: CreativeSkillManifest['id']): CreativeSkillManifest {
  const skill = getCreativeSkill(skillId);
  if (skill === undefined) throw new CreativeSkillToolLoopFailure(`UNKNOWN_SKILL:${skillId}`);
  return skill;
}
