/**
 * Living Look run host (R2 / L2 wiring).
 *
 * A Look run has no model and no Worker: `prepareLookPlan` builds the canonical
 * plan deterministically on the main thread. This module hands that plan to the
 * **same** `createJoyAgentProposalStagingHandler` the direct-edit and recipe
 * paths use — canonical compound compile → session-scoped prepared change →
 * staged live preview → the existing approval envelope + Undo. No new apply
 * path, no new commit tool.
 *
 * The staging handler expects a Host-RPC handler context; a Look run supplies a
 * synthetic one bound to its own run id, with the same authority predicates the
 * recipe path uses (`isAuthorityCurrent(scope)`).
 */

import type { AgentPreviewStore } from '../agent-preview-store.js';
import type { EditorSession } from '../editor-session.js';
import type { JoyAgentTarget } from '../agent-presence.js';
import { validateBrowserProposal } from './bounded-tool-loop.js';
import { createJoyAgentProposalStagingHandler } from './edit-proposal-staging.js';
import { HostRpcDiagnosticError, type HostRpcHandlerContext } from './host-rpc.js';
import type { PreparedChangeAuthority, PreparedChangeStore } from './prepared-change-store.js';
import type { CreativeSkillRunScope } from './skill-runner.js';
import { prepareLookPlan } from './look-operations.js';
import type { LookCompileInput } from '@joy-media/motion-core';
import type { JoyCodeModelPlanV1 } from '@joy-media/agent-tools';
import type { LookInstancesDocument } from '@joy-media/project-schema';

export interface LookRunDeps {
  readonly getSession: () => EditorSession;
  readonly latestSessionRef: { readonly current: EditorSession };
  readonly preparedChanges: PreparedChangeStore;
  readonly agentPreviewStore: AgentPreviewStore | undefined;
  readonly proposalTargetsRef: { readonly current: Map<string, readonly JoyAgentTarget[]> };
  readonly currentPreparedAuthority: (hostRunId: string) => PreparedChangeAuthority;
  /** True only while this Look run scope is still current (revision unchanged, not superseded). */
  readonly isAuthorityCurrent: (scope: CreativeSkillRunScope) => boolean;
  readonly onStaged?: (scope: CreativeSkillRunScope, changeSetId: string) => void;
}

export interface LookRunInput {
  readonly scope: CreativeSkillRunScope;
  readonly compileInput: LookCompileInput;
  readonly goal: string;
  /** objectId -> current text, so a template swap keeps the operator's copy. */
  readonly currentTextByObjectId?: Readonly<Record<string, string>>;
  /**
   * The full next Look Instances document to persist atomically with this run's
   * keyframes on approval (R2 / GAP 1b). The caller has already upserted /
   * removed the instance for apply / update / reset / detach and validated its
   * `entityBindings` against the composition. Omit for a preview-only run that
   * records no instance.
   */
  readonly lookInstancesWrite?: LookInstancesDocument;
  readonly signal?: AbortSignal;
}

export type LookRunResult =
  | {
      readonly kind: 'ready-for-approval';
      readonly changeSetId: string;
      readonly operationCount: number;
      readonly changedBindingIds: readonly string[];
      readonly summary: string;
    }
  | {
      readonly kind: 'blocked';
      readonly reason: string;
      readonly diagnostics: readonly string[];
    };

/** A Look-Instances-only staged change (agent `look_detach`, GAP 5). */
export interface LookInstancesOnlyRunInput {
  readonly scope: CreativeSkillRunScope;
  /** The next document with the instance removed; keyframes are left alone. */
  readonly lookInstancesWrite: LookInstancesDocument;
  readonly summary: string;
  readonly signal?: AbortSignal;
}

const STAGE_DEADLINE_MS = 30_000;

const CANONICAL_LOOK_DIAGNOSTIC_CODES = new Set([
  'LOOK_UNKNOWN_INSTANCE',
  'LOOK_LOOK_UNAVAILABLE',
  'LOOK_PREVIEW_AUTHORITY_LOST',
  'LOOK_COMPILE_BAKE_CHANNEL',
  'LOOK_COMPILE_BAKE_DUPLICATE',
  'LOOK_COMPILE_BAKE_KEYS',
  'LOOK_COMPILE_CONTROL_COLOR',
  'LOOK_COMPILE_CONTROL_ENUM',
  'LOOK_COMPILE_CONTROL_FONT',
  'LOOK_COMPILE_CONTROL_RANGE',
  'LOOK_COMPILE_DURATION',
  'LOOK_COMPILE_MISSING_FONT',
  'LOOK_COMPILE_UNBOUND_SLOT',
  'LOOK_COMPILE_UNKNOWN_BINDING',
  'LOOK_COMPILE_VERSION_MISMATCH',
  'LOOK_DEFINITION_BINDING_CHANNEL',
  'LOOK_DEFINITION_BINDING_ID',
  'LOOK_DEFINITION_BINDING_PROPERTY',
  'LOOK_DEFINITION_BINDING_SLOT',
  'LOOK_DEFINITION_CONSTRAINT',
  'LOOK_DEFINITION_CONTROL_BINDING',
  'LOOK_DEFINITION_CONTROL_BOOL_VALUE',
  'LOOK_DEFINITION_CONTROL_COLOR',
  'LOOK_DEFINITION_CONTROL_COLOR_HEX',
  'LOOK_DEFINITION_CONTROL_DEFAULT',
  'LOOK_DEFINITION_CONTROL_DRIVES',
  'LOOK_DEFINITION_CONTROL_ENUM',
  'LOOK_DEFINITION_CONTROL_ENUM_VALUE',
  'LOOK_DEFINITION_CONTROL_FONT',
  'LOOK_DEFINITION_CONTROL_FONT_DEP',
  'LOOK_DEFINITION_CONTROL_FRACTIONS',
  'LOOK_DEFINITION_CONTROL_ID',
  'LOOK_DEFINITION_CONTROL_PERIODS',
  'LOOK_DEFINITION_CONTROL_PROFILE',
  'LOOK_DEFINITION_CONTROL_RANGE',
  'LOOK_DEFINITION_CONTROL_TEMPLATE',
  'LOOK_DEFINITION_FORBIDDEN_TEXT',
  'LOOK_DEFINITION_ID',
  'LOOK_DEFINITION_LICENSE',
  'LOOK_DEFINITION_OPERATION_KIND',
  'LOOK_DEFINITION_SCHEMA_VERSION',
  'LOOK_DEFINITION_SLOT_ID',
  'LOOK_DEFINITION_TITLE',
  'LOOK_DEFINITION_VERIFICATION_ID',
  'LOOK_DEFINITION_VERSION',
  'JOY_CODE_MOTION_KEYFRAME_REJECTED',
  'JOY_CODE_PREPARED_CHANGE_MISSING',
  'JOY_CODE_STALE_REVISION',
  'JOY_CODE_TIMELINE_COMMAND_REJECTED',
  'JOY_CODE_TIMELINE_INVALID_OPERATION',
  'JOY_CODE_TRANSITION_DUPLICATE',
  'JOY_CODE_TRANSITION_DURATION_INVALID',
]);

export function canonicalCompilerCode(error: HostRpcDiagnosticError): string {
  const value = error.diagnostic.facts?.compilerCode;
  return typeof value === 'string' && CANONICAL_LOOK_DIAGNOSTIC_CODES.has(value)
    ? value
    : 'staging-rejected';
}

/**
 * Run one prepared Look proposal through the shared `validate_proposal` staging
 * handler. `proposal.operations` may be empty for a Look-Instances-only change
 * (agent detach); every lease / stale-revision / host-authority check inside the
 * handler applies identically.
 */
async function runLookStaging(
  deps: LookRunDeps,
  scope: CreativeSkillRunScope,
  proposal: { readonly summary: string; readonly operations: readonly unknown[] },
  lookInstancesWrite: LookInstancesDocument | undefined,
  changedBindingIds: readonly string[],
  signal: AbortSignal | undefined,
  minOperationCount: number,
): Promise<LookRunResult> {
  const isCurrent = (): boolean => {
    try {
      return deps.isAuthorityCurrent(scope) === true;
    } catch {
      return false;
    }
  };
  if (!isCurrent()) {
    return { kind: 'blocked', reason: 'stale-authority', diagnostics: [] };
  }

  const capturedSession = deps.getSession();
  const handler = createJoyAgentProposalStagingHandler({
    runId: scope.runId,
    baseRevision: scope.revision,
    // The staging handler checks the live visual-project id against this, so it
    // must be the document id, not the control-plane project id in the scope.
    contextProjectId: capturedSession.visualProject.id,
    capturedSession,
    latestSessionRef: deps.latestSessionRef,
    hasHostAuthority: isCurrent,
    isRunCurrent: isCurrent,
    selectedEntityReference: undefined,
    preparedChanges: deps.preparedChanges,
    currentPreparedAuthority: deps.currentPreparedAuthority,
    agentPreviewStore: deps.agentPreviewStore,
    proposalTargetsRef: deps.proposalTargetsRef,
    onStaged: (changeSetId) => deps.onStaged?.(scope, changeSetId),
    ...(lookInstancesWrite === undefined ? {} : { lookInstancesWrite }),
  });

  const controller = new AbortController();
  if (signal !== undefined) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  const rpcContext: HostRpcHandlerContext = Object.freeze({
    run: { runId: scope.runId, epoch: scope.epoch },
    requestId: `look-${scope.runId}`,
    signal: controller.signal,
    deadlineAt: Date.now() + STAGE_DEADLINE_MS,
  });

  try {
    const result = await handler(proposal as Parameters<typeof handler>[0], rpcContext);
    return {
      kind: 'ready-for-approval',
      changeSetId: result.changeSetId,
      // A Look-Instances-only compound has zero visual operations; report the
      // instance write itself as one change so the approval card and the
      // downstream host-result parser see a positive count.
      operationCount: Math.max(result.operationCount, minOperationCount),
      changedBindingIds,
      summary: result.summary,
    };
  } catch (error) {
    if (error instanceof HostRpcDiagnosticError) {
      // The owner sees one plain sentence; the reason goes to the console so a failed Look can be traced.
      console.warn(
        '[joy-code] a Look was rejected while it was being staged',
        JSON.stringify(error.diagnostic),
      );
      return {
        kind: 'blocked',
        reason: canonicalCompilerCode(error),
        diagnostics: [],
      };
    }
    return {
      kind: 'blocked',
      reason: error instanceof Error ? error.message.slice(0, 120) : 'staging-failed',
      diagnostics: [],
    };
  }
}

// The deterministic host can author a complete bounded audio curve and remove
// its prior keys in one approved compound. Model proposals retain their 24-op
// budget. 4096 covers every bundled pack at 96 old + 96 new keys per channel,
// plus styling and manual keys, while bounding canonical compilation work.
const MAX_HOST_LOOK_OPERATIONS = 4096;
const MAX_HOST_LOOK_PLAN_BYTES = 2 * 1024 * 1024;
function validateHostCompiledLookPlan(
  plan: JoyCodeModelPlanV1,
): ReturnType<typeof validateBrowserProposal> {
  if (
    plan.operations.length > MAX_HOST_LOOK_OPERATIONS ||
    new TextEncoder().encode(JSON.stringify(plan)).byteLength > MAX_HOST_LOOK_PLAN_BYTES
  )
    throw new Error('LOOK_HOST_OPERATION_LIMIT');
  const ids = new Set<string>();
  let previous: string | undefined;
  const operations = plan.operations.map((operation) => {
    if (
      ids.has(operation.id) ||
      operation.dependsOn.length !== (previous === undefined ? 0 : 1) ||
      (previous !== undefined && operation.dependsOn[0] !== previous)
    )
      throw new Error('LOOK_HOST_DEPENDENCY_INVALID');
    ids.add(operation.id);
    previous = operation.id;
    // The same parser still checks every kind, target, value and operation
    // field. Only the trusted host-generated count and linear graph differ.
    const checked = validateBrowserProposal({
      summary: plan.summary,
      operations: [{ ...operation, dependsOn: [] }],
    }).operations[0]!;
    return { ...checked, dependsOn: operation.dependsOn };
  });
  return { summary: plan.summary.slice(0, 512), operations };
}

export async function stageLookRun(deps: LookRunDeps, input: LookRunInput): Promise<LookRunResult> {
  input.signal?.throwIfAborted();
  const planResult = prepareLookPlan(
    input.compileInput,
    input.goal,
    input.currentTextByObjectId,
    deps.getSession().visualProject,
  );
  input.signal?.throwIfAborted();
  if (!planResult.ok || planResult.plan === undefined) {
    return {
      kind: 'blocked',
      reason: 'compile-failed',
      diagnostics: planResult.compilation.diagnostics.map((d) => `${d.code}: ${d.message}`),
    };
  }
  if (planResult.plan.operations.length === 0) {
    return { kind: 'blocked', reason: 'no-operations', diagnostics: [] };
  }

  let proposal: ReturnType<typeof validateBrowserProposal>;
  try {
    proposal = validateHostCompiledLookPlan(planResult.plan);
  } catch {
    return { kind: 'blocked', reason: 'invalid-proposal', diagnostics: [] };
  }

  return runLookStaging(
    deps,
    input.scope,
    proposal,
    input.lookInstancesWrite,
    planResult.compilation.changedBindingIds,
    input.signal,
    1,
  );
}

/**
 * Stage a Look-Instances-only change (agent `look_detach`, GAP 5): the instance
 * record is dropped and the authored keyframes stay as ordinary editable
 * animation. There is no visual diff to preview, but it still stages, approves
 * and undoes through the same compound journal and approval card as every other
 * agent Look change — an agent detach is never auto-applied.
 */
export function stageLookInstancesOnly(
  deps: LookRunDeps,
  input: LookInstancesOnlyRunInput,
): Promise<LookRunResult> {
  return runLookStaging(
    deps,
    input.scope,
    { summary: input.summary.slice(0, 512), operations: [] },
    input.lookInstancesWrite,
    [],
    input.signal,
    1,
  );
}
