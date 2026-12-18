import { canonicalJson } from '@joy-media/workflow-engine';
import type { ProjectHeadSaveResult, ProjectHeadWriteRequest } from './project-head-client.js';
import type { ProjectHeadReceipt } from './project-head-client.js';
import type { EditorSession } from './editor-session.js';
import { readCompleteEditorSessionBundle } from './editor-session-hydration.js';
import type {
  PreparedChangeApprovalHandle,
  PreparedChangeAuthority,
  PreparedChangeStore,
} from './joy-agent/prepared-change-store.js';
import type {
  JoyCodeCompoundRunner,
  JoyCodeCompoundApplyResult,
  JoyCodeCompoundStagedChange,
} from './joy-code-compound-runner.js';
import { isProjectHeadBundle, isProjectHeadProjectId } from './project-head-client.js';

export interface CommitApprovedJoyCodeNativeEditOptions {
  readonly runner: JoyCodeCompoundRunner;
  readonly session: EditorSession;
  readonly preparedChanges: PreparedChangeStore;
  readonly approval: PreparedChangeApprovalHandle;
  readonly authority: PreparedChangeAuthority;
  /** The catalog key used by native storage; it may differ from sourceProjectId. */
  readonly nativeProjectId: string;
  readonly nativeBaseRevision: string;
  /** Revalidates writer, run, session generation, revision and policy at each boundary. */
  readonly isCurrent: () => boolean;
  /** Validates the caller's catalog-to-embedded project binding without persistence. */
  readonly assertNativeBinding: (
    sourceProjectId: string,
    nativeProjectId: string,
    bundle: JoyCodeCompoundStagedChange['bundle'],
  ) => void;
  readonly submit: (request: ProjectHeadWriteRequest) => Promise<ProjectHeadSaveResult>;
  /** Read-only fence: true only when native still names this receipt's resulting revision. */
  readonly confirmCurrentNativeHead: (receipt: ProjectHeadReceipt) => Promise<boolean>;
  /** Marks this exact Browser revision before any later UI readback can yield. */
  readonly onBrowserProjected?: (revisionId: string) => void;
}

export type CommitApprovedJoyCodeNativeEditResult =
  | {
      readonly kind: 'applied';
      readonly request: ProjectHeadWriteRequest;
      readonly receipt: Extract<ProjectHeadSaveResult, { kind: 'saved' }>['receipt'];
      readonly browser: JoyCodeCompoundApplyResult;
    }
  | { readonly kind: 'replayed'; readonly revisionId: string }
  | { readonly kind: 'cancelled'; readonly phase: 'before-submit' }
  | { readonly kind: 'rejected'; readonly reason: 'native-binding' }
  | {
      readonly kind: 'native-unconfirmed';
      readonly reason: 'transport' | 'invalid-receipt';
      readonly result?: ProjectHeadSaveResult;
    }
  | {
      readonly kind: 'not-committed';
      readonly result: Exclude<ProjectHeadSaveResult, { kind: 'saved' }>;
    }
  | {
      readonly kind: 'projection-pending';
      readonly receipt: Extract<ProjectHeadSaveResult, { kind: 'saved' }>['receipt'];
      readonly reason:
        | 'context-revoked'
        | 'native-binding'
        | 'native-head-changed'
        | 'native-head-unconfirmed'
        | 'staged-change'
        | 'browser-projection';
    };

/** Submit one approved frozen payload, then project it into Browser only after a confirmed native receipt. */
export async function commitApprovedJoyCodeNativeEdit(
  options: CommitApprovedJoyCodeNativeEditOptions,
): Promise<CommitApprovedJoyCodeNativeEditResult> {
  if (!isCurrent(options.isCurrent)) return { kind: 'cancelled', phase: 'before-submit' };
  const staged = options.runner.stage(
    options.session,
    options.preparedChanges,
    options.approval,
    options.authority,
    options.nativeBaseRevision,
  );
  if (staged.kind === 'replayed') return { kind: 'replayed', revisionId: staged.revisionId };
  if (!isProjectHeadProjectId(options.nativeProjectId))
    return { kind: 'rejected', reason: 'native-binding' };
  if (
    !isProjectHeadBundle(staged.change.bundle) ||
    staged.change.sourceProjectId !== options.session.timelineProject.id ||
    staged.change.bundle.timeline.id !== staged.change.sourceProjectId ||
    staged.change.browserBaseRevision !== options.authority.revision
  )
    throw new Error(
      'JOY_CODE_STAGED_BUNDLE_INVALID: staged payload does not match current approval',
    );

  try {
    options.assertNativeBinding(
      staged.change.sourceProjectId,
      options.nativeProjectId,
      staged.change.bundle,
    );
  } catch {
    return { kind: 'rejected', reason: 'native-binding' };
  }
  const request = freezeRequest({
    version: 1,
    projectId: options.nativeProjectId,
    requestKey: staged.change.requestKey,
    expectedRevision: staged.change.nativeBaseRevision,
    policyDigest: staged.change.policyDigest,
    operationDigest: staged.change.operationDigest,
    bundle: staged.change.bundle,
  });
  // Keep the final authority predicate and dispatch in this synchronous turn.
  if (!isCurrent(options.isCurrent)) return { kind: 'cancelled', phase: 'before-submit' };

  // A project switch may revoke the preview while submit is in flight. Once
  // dispatched, only a definitive native outcome can release these originals.
  const view = options.preparedChanges.getApprovedView(options.approval, options.authority);
  if (options.preparedChanges.requiresPublication(view.changeSetId)) {
    try {
      await options.preparedChanges.publishApprovedAttachments(
        options.approval,
        options.authority,
        options.isCurrent,
      );
    } catch {
      if (!isCurrent(options.isCurrent)) return { kind: 'cancelled', phase: 'before-submit' };
      return { kind: 'not-committed', result: { kind: 'local-error' } };
    }
    if (!isCurrent(options.isCurrent)) {
      options.preparedChanges.revoke(view.changeSetId);
      return { kind: 'cancelled', phase: 'before-submit' };
    }
  }
  const settleAttachments = options.preparedChanges.takeAttachments(view.changeSetId);
  let result: ProjectHeadSaveResult;
  try {
    result = await options.submit(request);
  } catch {
    return { kind: 'native-unconfirmed', reason: 'transport' };
  }
  if (result.kind !== 'saved') {
    // A pending write may already be durable. Leave its recovery receipts intact.
    if (result.kind !== 'pending') settleAttachments?.(false);
    return { kind: 'not-committed', result };
  }
  if (!receiptMatchesRequest(request, result))
    return { kind: 'native-unconfirmed', reason: 'invalid-receipt', result };

  settleAttachments?.(true);
  const receipt = result.receipt;
  if (!isCurrent(options.isCurrent))
    return { kind: 'projection-pending', receipt, reason: 'context-revoked' };
  try {
    options.assertNativeBinding(
      staged.change.sourceProjectId,
      options.nativeProjectId,
      staged.change.bundle,
    );
  } catch {
    return { kind: 'projection-pending', receipt, reason: 'native-binding' };
  }

  let nativeHeadConfirmed = false;
  let nativeHeadReadable = true;
  try {
    nativeHeadConfirmed = await options.confirmCurrentNativeHead(receipt);
  } catch {
    nativeHeadReadable = false;
  }
  if (!isCurrent(options.isCurrent))
    return { kind: 'projection-pending', receipt, reason: 'context-revoked' };
  if (!nativeHeadReadable)
    return { kind: 'projection-pending', receipt, reason: 'native-head-unconfirmed' };
  if (!nativeHeadConfirmed)
    return { kind: 'projection-pending', receipt, reason: 'native-head-changed' };
  try {
    options.assertNativeBinding(
      staged.change.sourceProjectId,
      options.nativeProjectId,
      staged.change.bundle,
    );
  } catch {
    return { kind: 'projection-pending', receipt, reason: 'native-binding' };
  }

  let refreshed: ReturnType<JoyCodeCompoundRunner['stage']>;
  try {
    refreshed = options.runner.stage(
      options.session,
      options.preparedChanges,
      options.approval,
      options.authority,
      options.nativeBaseRevision,
    );
  } catch {
    return { kind: 'projection-pending', receipt, reason: 'context-revoked' };
  }
  if (
    refreshed.kind !== 'staged' ||
    canonicalJson(refreshed.change) !== canonicalJson(staged.change) ||
    !isCurrent(options.isCurrent)
  )
    return { kind: 'projection-pending', receipt, reason: 'staged-change' };

  try {
    const browser = options.runner.apply(
      options.session,
      options.preparedChanges,
      options.approval,
      options.authority,
    );
    const projectedBundle = readCompleteEditorSessionBundle(options.session);
    if (
      projectedBundle === undefined ||
      canonicalJson(projectedBundle) !== canonicalJson(staged.change.bundle)
    )
      return { kind: 'projection-pending', receipt, reason: 'browser-projection' };
    options.onBrowserProjected?.(browser.revisionId);
    return { kind: 'applied', request, receipt, browser };
  } catch {
    return { kind: 'projection-pending', receipt, reason: 'browser-projection' };
  }
}

function isCurrent(predicate: () => boolean): boolean {
  try {
    return predicate();
  } catch {
    return false;
  }
}

function freezeRequest(request: ProjectHeadWriteRequest): ProjectHeadWriteRequest {
  const copy = JSON.parse(canonicalJson(request)) as ProjectHeadWriteRequest;
  return deepFreeze(copy);
}

function receiptMatchesRequest(
  request: ProjectHeadWriteRequest,
  result: Extract<ProjectHeadSaveResult, { kind: 'saved' }>,
): boolean {
  return (
    result.receipt.projectId === request.projectId &&
    result.receipt.baseRevision === request.expectedRevision &&
    isOpaqueRevision(result.receipt.resultingRevision) &&
    result.receipt.resultingRevision !== request.expectedRevision
  );
}

function isOpaqueRevision(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}
