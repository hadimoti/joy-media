/**
 * The `validate_proposal` host handler for a structured JOY edit run.
 *
 * A Worker proposal reaches this handler through Host RPC; the handler runs the
 * canonical compound compiler, prepares a session-scoped change, stages its
 * live preview, and returns only display-safe opaque identities. It performs
 * every authority re-check the inline `AgentPanel` handler did — the captured
 * run id, the composer host lease, and both the captured and live session
 * revisions — so a superseded or reconfigured run can never stage a preview.
 *
 * It is a pure factory: the direct editor path and the V1 recipe path both
 * build their host with this handler, differing only in `allowedToolNames`,
 * the observation tools, and the surrounding run-consumption loop.
 */

import type { JoyCodeOperationKind } from '@joy-media/agent-tools';
import type { VerifiedStockAsset } from './desktop-stock-host.js';
import type { LookInstancesDocument } from '@joy-media/project-schema';
import { DEFAULT_JOY_AGENT_POLICY, evaluateJoyAgentPermission } from '@joy-media/joy-agent-engine';
import { toJoyAgentPermissionPolicy } from '../agent-policy-settings.js';
import type { AgentPreviewStore } from '../agent-preview-store.js';
import type { EditorSession } from '../editor-session.js';
import type { JoyAgentTarget } from '../agent-presence.js';
import { compileJoyCodeCompoundDraft } from '../joy-code-compound-compiler.js';
import { targetsForJoyCodeOperations } from '../agent-ui-targets.js';
import type { BrowserProposal } from './bounded-tool-loop.js';
import type { HostRpcHandlerContext, HostRpcRun } from './host-rpc.js';
import { HostRpcDiagnosticError } from './host-rpc.js';
import type { JoyAgentPreparedHostResult } from './tool-bridge.js';
import type { PreparedChangeAuthority, PreparedChangeStore } from './prepared-change-store.js';
import { stageJoyAgentPreview } from './stage-preview.js';
import {
  constrainJoyAgentConversationTarget,
  JOY_AGENT_CONVERSATION_TARGET_MISMATCH,
} from './conversation-target-constraint.js';
import type { JoyAgentConversationEntityReference } from './conversation-entity-references.js';
import { buildSceneFactById, evaluateScenePlacementSafety } from './scene-facts.js';

export interface JoyAgentProposalStagingDeps {
  /** Identifies this run; only used to derive the epoch-qualified host plan id. */
  readonly runId: string;
  /** The project revision captured when the run started. */
  readonly baseRevision: string;
  /** `JoyAgentContextSnapshotInput.projectId` for the run. */
  readonly contextProjectId: string;
  /** The session value captured in the run closure (checked alongside the live ref). */
  readonly capturedSession: EditorSession;
  readonly stockAssets?: ReadonlyMap<string, VerifiedStockAsset>;
  /** Live session ref; its `.current` is re-read on every authority check. */
  readonly latestSessionRef: { readonly current: EditorSession };
  /**
   * True only while this exact Worker run still holds the trusted host methods.
   * The direct editor path checks its composer host lease; the recipe path
   * checks its run scope is still current.
   */
  readonly hasHostAuthority: (rpcRun: HostRpcRun) => boolean;
  /** True only while this run is still the active model run for its surface. */
  readonly isRunCurrent: () => boolean;
  /** A conversation follow-up constrains which entity the proposal may touch. */
  readonly selectedEntityReference: JoyAgentConversationEntityReference | undefined;
  /**
   * Optional authoritative operation-kind allowlist for this run.
   * Rejects any proposal containing an operation outside this scope BEFORE
   * compiling or staging (host enforcement parity with prompt & tool schema).
   */
  readonly allowedOperationKinds?: readonly JoyCodeOperationKind[];
  /** Session-scoped prepared-change store. */
  readonly preparedChanges: PreparedChangeStore;
  /** Builds the prepared-change authority for a host plan id. */
  readonly currentPreparedAuthority: (hostRunId: string) => PreparedChangeAuthority;
  /** Live preview store; the staged draft is published here. */
  readonly agentPreviewStore: AgentPreviewStore | undefined;
  /** Per-run map of prepared plan id -> UI targets. */
  readonly proposalTargetsRef: { readonly current: Map<string, readonly JoyAgentTarget[]> };
  /** Records the staged change-set id so the run loop can revoke it. */
  readonly onStaged: (changeSetId: string) => void;
  /**
   * The full next Look Instances document to write on approval (R2 / GAP 1b).
   * Set only by the Living Look apply / update / reset / detach path; every
   * other consumer of this handler leaves it undefined and its drafts /
   * digests are byte-identical to before.
   */
  readonly lookInstancesWrite?: LookInstancesDocument;
  /** Independent approval wall-clock duration (defaults to `DEFAULT_JOY_AGENT_POLICY.approvalTimeoutMs`). */
  readonly approvalTimeoutMs?: number;
  /** Injectable wall clock for deterministic expiry calculation. */
  readonly now?: () => number;
}

export type JoyAgentPrepareProposalHandler = (
  proposal: BrowserProposal,
  context: HostRpcHandlerContext,
) => Promise<JoyAgentPreparedHostResult>;

export function createJoyAgentProposalStagingHandler(
  deps: JoyAgentProposalStagingDeps,
): JoyAgentPrepareProposalHandler {
  const {
    runId,
    baseRevision,
    contextProjectId,
    capturedSession: session,
    latestSessionRef,
    hasHostAuthority,
    isRunCurrent,
    selectedEntityReference,
    preparedChanges,
    currentPreparedAuthority,
    agentPreviewStore,
    proposalTargetsRef,
    onStaged,
    lookInstancesWrite,
  } = deps;

  return async (proposal, rpcContext) => {
    const hostPlanId = `${runId}.epoch-${rpcContext.run.epoch}`;
    const reject = (
      field: string,
      compilerCode: string,
      retryable = true,
    ): HostRpcDiagnosticError =>
      new HostRpcDiagnosticError({
        code: 'JOY_AGENT_RPC_CANONICAL_REJECTED',
        retryable,
        operation: 'validate_proposal',
        field,
        facts: { compilerCode },
      });
    const hasCurrentHostLease = (): boolean => hasHostAuthority(rpcContext.run);
    rpcContext.signal.throwIfAborted();
    if (
      !hasCurrentHostLease() ||
      !isRunCurrent() ||
      session.projectRevisionId !== baseRevision ||
      latestSessionRef.current.visualProject.id !== contextProjectId ||
      latestSessionRef.current.projectRevisionId !== baseRevision
    )
      throw reject('run', 'JOY_AGENT_HOST_REVOKED', false);
    if (selectedEntityReference !== undefined) {
      const targetConstraint = constrainJoyAgentConversationTarget(
        selectedEntityReference,
        proposal.operations,
      );
      if (!targetConstraint.ok)
        throw reject(
          `operations.${targetConstraint.operationId}`,
          JOY_AGENT_CONVERSATION_TARGET_MISMATCH,
          false,
        );
    }
    if (deps.allowedOperationKinds !== undefined) {
      const allowedSet = new Set<string>(deps.allowedOperationKinds);
      const outOfScope = proposal.operations.find((operation) => !allowedSet.has(operation.kind));
      if (outOfScope !== undefined) {
        throw reject(`operations.${outOfScope.id}`, 'JOY_AGENT_OPERATION_OUT_OF_SCOPE', false);
      }
    }
    const scenePlacementOps = proposal.operations.filter(
      (operation) => operation.kind === 'scene.placeScene',
    );
    if (scenePlacementOps.length > 0) {
      for (const operation of scenePlacementOps) {
        const sceneFact = buildSceneFactById(
          {
            visualProject: session.visualProject,
            timelineProject: session.timelineProject,
          },
          operation.sceneId,
        );
        const safety = evaluateScenePlacementSafety(sceneFact !== undefined ? [sceneFact] : [], {
          sceneId: operation.sceneId,
          ...(operation.activeCameraNodeId === undefined
            ? {}
            : { activeCameraNodeId: operation.activeCameraNodeId }),
          ...(operation.take === undefined ? {} : { take: operation.take }),
          ...(operation.playbackMode === undefined ? {} : { playbackMode: operation.playbackMode }),
        });
        if (!safety.safe) {
          throw reject(`operations.${operation.id}`, 'JOY_AGENT_SCENE_SAFETY_VIOLATION', false);
        }
      }
    }
    const assets = new Map<string, VerifiedStockAsset>();
    const byLibraryId = new Map<string, VerifiedStockAsset>();
    let settled = false;
    const settle = (attached: boolean) => {
      if (settled) return;
      settled = true;
      for (const asset of byLibraryId.values()) {
        // The placement controller registers any failed rollback for cleanup retry.
        if (attached) asset.markAttached?.();
        else void asset.rollbackAttachment?.().catch(() => undefined);
      }
    };
    let preparedChangeSetId: string | undefined;
    try {
      const operations = [...proposal.operations];
      for (const [index, operation] of operations.entries()) {
        if (operation.kind !== 'timeline.insertExistingAsset') continue;
        const source = deps.stockAssets?.get(operation.assetId);
        if (!source) continue;
        let asset = byLibraryId.get(operation.assetId);
        if (!asset) {
          rpcContext.signal.throwIfAborted();
          if (
            !hasCurrentHostLease() ||
            !isRunCurrent() ||
            latestSessionRef.current.projectRevisionId !== baseRevision
          )
            throw reject('run', 'JOY_AGENT_HOST_REVOKED', false);
          try {
            asset = source.resolve ? await source.resolve(rpcContext.signal) : source;
          } catch {
            rpcContext.signal.throwIfAborted();
            throw reject('operations', 'JOY_CODE_TIMELINE_ASSET_UNAVAILABLE', false);
          }
          byLibraryId.set(operation.assetId, asset);
          assets.set(asset.record.id, asset);
        }
        operations[index] = { ...operation, assetId: asset.record.id };
      }
      const compiled = compileJoyCodeCompoundDraft({
        planId: hostPlanId,
        baseRevision,
        timeline: session.timelineProject,
        visualProject: session.visualProject,
        stockAssets: assets,
        operations,
        ...(lookInstancesWrite === undefined ? {} : { lookInstances: lookInstancesWrite }),
      });
      if (!compiled.ok)
        throw reject(
          'operations',
          compiled.error.code.slice(0, 64),
          compiled.error.code !== 'JOY_CODE_STALE_REVISION',
        );
      rpcContext.signal.throwIfAborted();
      if (
        !hasCurrentHostLease() ||
        session.projectRevisionId !== baseRevision ||
        latestSessionRef.current.projectRevisionId !== baseRevision
      )
        throw reject('run', 'JOY_AGENT_HOST_REVOKED', false);
      const authority = currentPreparedAuthority(hostPlanId);
      const editPermission = evaluateJoyAgentPermission(
        toJoyAgentPermissionPolicy(authority.policy),
        'edit',
      );
      if (editPermission.decision === 'deny') {
        throw reject('policy', 'JOY_AGENT_PERMISSION_DENIED', false);
      }
      const nowMs = (deps.now ?? Date.now)();
      const approvalTimeoutMs =
        deps.approvalTimeoutMs ?? DEFAULT_JOY_AGENT_POLICY.approvalTimeoutMs;
      const approvalExpiresAt = nowMs + approvalTimeoutMs;
      const expiry = Math.min(...[...assets.values()].map((item) => item.expiresAt ?? Infinity));
      const effectiveExpiresAt = Number.isFinite(expiry)
        ? Math.min(expiry - 5000, approvalExpiresAt)
        : approvalExpiresAt;
      const prepared = preparedChanges.prepare(
        compiled,
        authority,
        assets.size ? settle : undefined,
        [...assets.values()].flatMap((asset) =>
          asset.publishOnApproval ? [asset.publishOnApproval] : [],
        ),
        effectiveExpiresAt,
      );
      preparedChangeSetId = prepared.changeSetId;
      const preview = preparedChanges.getPreviewDraft(prepared.changeSetId);
      if (preview === undefined) throw new Error('JOY_CODE_PREPARED_CHANGE_MISSING');
      rpcContext.signal.throwIfAborted();
      const frames = new Map<string, Blob>();
      for (const [id, asset] of assets) if (asset.previewBlob) frames.set(id, asset.previewBlob);
      if (frames.size && !agentPreviewStore?.acknowledgeStockFrame)
        throw new Error('Stock preview unavailable');
      stageJoyAgentPreview(agentPreviewStore, session, preview, frames);
      rpcContext.signal.throwIfAborted();
      if (
        !hasCurrentHostLease() ||
        !isRunCurrent() ||
        session.projectRevisionId !== baseRevision ||
        latestSessionRef.current.projectRevisionId !== baseRevision
      )
        throw reject('run', 'JOY_AGENT_HOST_REVOKED', false);
      onStaged(prepared.changeSetId);
      proposalTargetsRef.current.set(
        prepared.planId,
        targetsForJoyCodeOperations(
          proposal.operations as unknown as readonly {
            readonly kind: string;
            readonly [key: string]: unknown;
          }[],
        ),
      );
      return {
        summary: proposal.summary,
        baseRevision,
        changeSetId: prepared.changeSetId,
        operationDigest: prepared.operationDigest,
        bindingDigest: prepared.bindingDigest,
        operationCount: proposal.operations.length,
      };
    } catch (error) {
      settle(false);
      if (preparedChangeSetId !== undefined) {
        const prepared = preparedChanges.getView(preparedChangeSetId);
        preparedChanges.revoke(preparedChangeSetId);
        if (prepared !== undefined) {
          agentPreviewStore?.clear(prepared.planId);
          proposalTargetsRef.current.delete(prepared.planId);
        }
      }
      throw error;
    }
  };
}
