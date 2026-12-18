import type { EditorSession } from './editor-session.js';
import { applyTransaction, CommandError, findSavedMediaOverrun } from '@joy-media/commands';
import { canonicalJson } from '@joy-media/workflow-engine';
import { assertModelApplyPolicy } from './agent-policy-settings.js';
import { ExecutionReceiptConflictError } from './agent-idempotency-store.js';
import type { ExecutionReceipt } from './execution-receipt.js';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  assertTimelineMoveProjectReadback,
  assertTimelineTrimProjectReadback,
} from './joy-agent/timeline-edit-readback.js';
import { assertTimelineSplitProjectReadback } from './joy-agent/timeline-split-readback.js';
import { assertCreatedTitleOpacityKeyframeProjectReadback } from './joy-agent/title-keyframe-readback.js';
import {
  assertAddedTransitionProjectReadback,
  assertRemovedTransitionProjectReadback,
} from './joy-agent/transition-add-readback.js';
import type {
  PreparedChangeStore,
  ApprovedPreparedChange,
  PreparedChangeApprovalHandle,
  PreparedChangeAuthority,
  PreparedChangeView,
} from './joy-agent/prepared-change-store.js';
import { digestJoyAgentPolicy } from './joy-agent/prepared-change-store.js';

export interface JoyCodeCompoundStagedChange {
  /** Prepared/source project identity, not the catalog key used by native storage. */
  readonly sourceProjectId: string;
  readonly requestKey: string;
  /** Current Browser EditorSession revision approved by the user. */
  readonly browserBaseRevision: string;
  /** Opaque native-head compare-and-swap base supplied by the host. */
  readonly nativeBaseRevision: string;
  readonly operationDigest: string;
  readonly policyDigest: string;
  readonly bundle: ProjectDocumentBundle;
}

export type JoyCodeCompoundStageResult =
  | { readonly kind: 'staged'; readonly change: JoyCodeCompoundStagedChange }
  | { readonly kind: 'replayed'; readonly revisionId: string; readonly receipt: ExecutionReceipt };

interface ResolvedApprovedPlan {
  readonly kind: 'ready';
  readonly view: PreparedChangeView;
  readonly draft: ApprovedPreparedChange['draft'];
  readonly document: ApprovedPreparedChange['draft']['document'] | undefined;
  readonly lookInstances: ApprovedPreparedChange['draft']['lookInstances'] | undefined;
  readonly timelineBefore: EditorSession['timelineProject'];
  readonly documentBefore: EditorSession['visualProject'];
  readonly expectedTimeline: ReturnType<typeof applyTransaction>['project'] | undefined;
  readonly bundle: ProjectDocumentBundle;
}

type PlanResolution =
  | { readonly kind: 'replayed'; readonly revisionId: string; readonly receipt: ExecutionReceipt }
  | ResolvedApprovedPlan;

export type JoyCodeCompoundApplyResult =
  | {
      readonly applied: true;
      readonly replayed: false;
      readonly revisionId: string;
      readonly receipt: ExecutionReceipt;
    }
  | {
      readonly applied: false;
      readonly replayed: true;
      readonly revisionId: string;
      readonly receipt: ExecutionReceipt;
    };

export class JoyCodeCompoundRunner {
  stage(
    session: EditorSession,
    preparedChanges: PreparedChangeStore,
    approval: PreparedChangeApprovalHandle,
    authority: PreparedChangeAuthority,
    nativeBaseRevision: string,
  ): JoyCodeCompoundStageResult {
    assertOpaqueNativeRevision(nativeBaseRevision);
    const resolution = this.#resolveApprovedPlan(session, preparedChanges, approval, authority);
    if (resolution.kind === 'replayed') return resolution;
    return {
      kind: 'staged',
      change: Object.freeze({
        sourceProjectId: resolution.view.projectId,
        requestKey: resolution.view.executionId,
        browserBaseRevision: resolution.view.baseRevision,
        nativeBaseRevision,
        operationDigest: resolution.view.operationDigest,
        policyDigest: digestJoyAgentPolicy(authority.policy),
        bundle: resolution.bundle,
      }),
    };
  }

  apply(
    session: EditorSession,
    preparedChanges: PreparedChangeStore,
    approval: PreparedChangeApprovalHandle,
    authority: PreparedChangeAuthority,
  ): JoyCodeCompoundApplyResult {
    const resolution = this.#resolveApprovedPlan(session, preparedChanges, approval, authority);
    if (resolution.kind === 'replayed')
      return {
        applied: false,
        replayed: true,
        revisionId: resolution.revisionId,
        receipt: resolution.receipt,
      };
    const {
      view,
      draft,
      document,
      lookInstances,
      timelineBefore,
      documentBefore,
      expectedTimeline,
    } = resolution;
    // The store is the only place that can turn an opaque approval handle
    // back to a compiler payload. The resolver is read-only and shared by stage/apply.
    if (preparedChanges.requiresPublication(view.changeSetId))
      throw new Error('JOY_CODE_FOLDER_PUBLICATION_REQUIRED');
    let receipt: ExecutionReceipt;
    try {
      receipt = session.commitAgentCompound(
        `Joy Code plan ${view.planId}`,
        {
          ...(draft.timeline === undefined ? {} : { timeline: draft.timeline }),
          ...(document === undefined ? {} : { document }),
          ...(lookInstances === undefined ? {} : { lookInstances }),
        },
        {
          executionId: view.executionId,
          operationDigest: view.operationDigest,
          baseRevision: view.baseRevision,
          changedEntityIds: view.groups.flatMap((group) => group.affectedIds),
        },
      );
    } catch (error) {
      if (error instanceof ExecutionReceiptConflictError)
        throw new Error(
          `JOY_CODE_EXECUTION_CONFLICT: execution ${error.executionId} has conflicting durable receipt authority`,
        );
      throw error;
    }
    preparedChanges.takeAttachments(view.changeSetId)?.(true);
    assertCommittedPreparedPayload(
      session,
      receipt,
      view.executionId,
      document,
      expectedTimeline,
      lookInstances,
    );
    // First operation-specific F5 readback slice. This remains intentionally
    // narrow: a mixed transaction can alter a split half later in the same
    // compound edit, so it needs ordered per-operation observation rather than
    // a misleading final-state comparison.
    if (
      draft.timeline?.commands.length === 1 &&
      draft.timeline.commands[0]?.type === 'timeline.splitClip'
    )
      assertTimelineSplitProjectReadback(
        timelineBefore,
        session.timelineProject,
        draft.timeline.commands[0],
      );
    if (
      draft.timeline?.commands.length === 2 &&
      draft.timeline.commands[0]?.type === 'timeline.trimClipStart' &&
      draft.timeline.commands[1]?.type === 'timeline.trimClipEnd'
    )
      assertTimelineTrimProjectReadback(
        timelineBefore,
        session.timelineProject,
        draft.timeline.commands,
      );
    if (
      draft.timeline?.commands.length === 1 &&
      draft.timeline.commands[0]?.type === 'timeline.moveClip'
    )
      assertTimelineMoveProjectReadback(
        timelineBefore,
        session.timelineProject,
        draft.timeline.commands[0],
      );
    assertCreatedTitleOpacityKeyframeProjectReadback(documentBefore, session.visualProject, draft);
    assertAddedTransitionProjectReadback(documentBefore, session.visualProject, draft);
    assertRemovedTransitionProjectReadback(documentBefore, session.visualProject, draft);
    return {
      applied: true,
      replayed: false,
      revisionId: receipt.resultRevision,
      receipt,
    };
  }

  #resolveApprovedPlan(
    session: EditorSession,
    preparedChanges: PreparedChangeStore,
    approval: PreparedChangeApprovalHandle,
    authority: PreparedChangeAuthority,
  ): PlanResolution {
    // The store is the only place that can turn an opaque approval handle
    // back into a compiler payload. React state, a preview clone, and the
    // model's proposal are deliberately not executable authority.
    const view = preparedChanges.getApprovedView(approval, authority);
    if (authority.sessionIdentity !== session)
      throw new Error(
        'JOY_CODE_PREPARED_CHANGE_STALE_SESSION: authority belongs to a different editor session',
      );
    if (view.hostRunId !== authority.hostRunId)
      throw new Error(
        'JOY_CODE_PREPARED_CHANGE_STALE_RUN: authority belongs to a different host run',
      );
    if (view.projectId !== authority.projectId || view.projectId !== session.timelineProject.id)
      throw new Error(
        `JOY_CODE_PREPARED_CHANGE_STALE_SESSION: expected ${view.projectId}, got ${session.timelineProject.id}`,
      );

    const conflict = session.agentIdempotency.getExecutionReceiptConflict(view.executionId);
    if (conflict !== undefined)
      throw new Error(
        `JOY_CODE_EXECUTION_CONFLICT: execution ${view.executionId} has ${conflict.length} durable receipt candidates`,
      );
    const existing = session.agentIdempotency.getExecutionReceipt(view.executionId);
    if (existing !== undefined) {
      if (
        existing.operationDigest !== view.operationDigest ||
        existing.projectId !== view.projectId ||
        existing.baseRevision !== view.baseRevision
      )
        throw new Error(
          `JOY_CODE_EXECUTION_CONFLICT: execution ${view.executionId} is bound to different durable authority`,
        );
      return { kind: 'replayed', revisionId: existing.resultRevision, receipt: existing };
    }

    assertModelApplyPolicy(authority.policy);
    const prepared = preparedChanges.resolveApproved(approval, authority);
    assertPreparedPayload(prepared);
    if (prepared.view.bindingDigest !== view.bindingDigest)
      throw new Error('JOY_CODE_PREPARED_CHANGE_CORRUPT: approval resolved a different change set');
    const { draft } = prepared;
    if (session.projectRevisionId !== view.baseRevision)
      throw new Error(
        `JOY_CODE_STALE_REVISION: expected ${view.baseRevision}, got ${session.projectRevisionId}`,
      );
    if (
      session.recoveryWarnings.length > 0 ||
      session.graphDocumentState === 'corrupt' ||
      session.graphDocumentState === 'unreadable' ||
      session.artifactDocumentState === 'corrupt' ||
      session.artifactDocumentState === 'unreadable'
    )
      throw new Error(
        'JOY_CODE_PROJECT_BUNDLE_INCOMPLETE: repair project recovery warnings before staging',
      );

    const document = draft.documentChanged ? draft.document : undefined;
    const lookInstances = draft.lookInstances;
    const timelineBefore = session.timelineProject;
    const documentBefore = session.visualProject;
    const expectedTimeline =
      draft.timeline === undefined
        ? undefined
        : applyTransaction(timelineBefore, draft.timeline, documentBefore.assets, undefined, {
            before: documentBefore,
            after: document ?? documentBefore,
          }).project;
    if (
      document !== undefined &&
      (expectedTimeline === undefined || expectedTimeline === timelineBefore) &&
      findSavedMediaOverrun(
        { timeline: timelineBefore, assets: documentBefore.assets, visual: documentBefore },
        { timeline: expectedTimeline ?? timelineBefore, assets: document.assets, visual: document },
      ) !== undefined
    )
      throw new CommandError(
        'COMMAND_VALIDATION_SOURCE_BOUNDARY',
        'The approved media edit would exceed its known source duration.',
      );
    const bundle = deepFreeze(
      JSON.parse(
        canonicalJson({
          timeline: expectedTimeline ?? timelineBefore,
          visual: document ?? documentBefore,
          ...(session.graphDocumentState === 'loaded' ? { graph: session.workflowGraph } : {}),
          ...(session.artifactDocumentState === 'loaded' ? { artifacts: session.artifacts } : {}),
          lookInstances: lookInstances ?? session.lookInstances,
        }),
      ) as ProjectDocumentBundle,
    );
    return {
      kind: 'ready',
      view,
      draft,
      document,
      lookInstances,
      timelineBefore,
      documentBefore,
      expectedTimeline,
      bundle,
    };
  }
}

function assertOpaqueNativeRevision(value: string): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256)
    throw new RangeError('nativeBaseRevision must be a nonempty bounded opaque revision');
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff))
        throw new RangeError('nativeBaseRevision must be well-formed Unicode');
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new RangeError('nativeBaseRevision must be well-formed Unicode');
    }
  }
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

function assertCommittedPreparedPayload(
  session: EditorSession,
  receipt: ExecutionReceipt,
  executionId: string,
  expectedDocument: ApprovedPreparedChange['draft']['document'] | undefined,
  expectedTimeline: ReturnType<typeof applyTransaction>['project'] | undefined,
  expectedLookInstances: ApprovedPreparedChange['draft']['lookInstances'] | undefined,
): void {
  if (session.projectRevisionId !== receipt.resultRevision)
    throw new Error('JOY_CODE_VERIFICATION_FAILED: committed revision could not be read back');
  if (
    session.agentIdempotency.getExecutionReceipt(executionId)?.operationDigest !==
    receipt.operationDigest
  )
    throw new Error(
      'JOY_CODE_VERIFICATION_FAILED: durable execution receipt could not be read back',
    );
  if (
    expectedDocument !== undefined &&
    canonicalJson(expectedDocument) !== canonicalJson(session.visualProject)
  )
    throw new Error('JOY_CODE_VERIFICATION_FAILED: document state differs from approved payload');
  if (
    expectedTimeline !== undefined &&
    canonicalJson(expectedTimeline) !== canonicalJson(session.timelineProject)
  )
    throw new Error('JOY_CODE_VERIFICATION_FAILED: timeline state differs from approved payload');
  if (
    expectedLookInstances !== undefined &&
    canonicalJson(expectedLookInstances) !== canonicalJson(session.lookInstances)
  )
    throw new Error(
      'JOY_CODE_VERIFICATION_FAILED: look instances state differs from approved payload',
    );
}

function assertPreparedPayload(prepared: ApprovedPreparedChange): void {
  const { view, draft } = prepared;
  if (
    draft.planId !== view.planId ||
    draft.baseRevision !== view.baseRevision ||
    draft.operationDigest !== view.operationDigest ||
    draft.proposalHash !== `joy-code-proposal-${view.operationDigest}` ||
    draft.requiresManualApproval !== true ||
    typeof draft.documentChanged !== 'boolean'
  )
    throw new Error(
      'JOY_CODE_PREPARED_CHANGE_CORRUPT: prepared payload no longer matches its binding',
    );
  if (
    view.externalEffects.length !== 0 ||
    view.consentScopes.length !== 1 ||
    view.consentScopes[0] !== 'local-project-write'
  )
    throw new Error('JOY_CODE_PREPARED_CHANGE_CORRUPT: local runner received unsupported effects');
}
