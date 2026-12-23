import {
  buildTelegramCompositionSnapshot,
  buildTelegramEditProposalPresentation,
  classifyTimelineEdit,
  computeTimelineBundleDiff,
  parseTelegramEditPlanOutput,
  type TelegramTrustedCompositionSnapshot,
  type TimelineEditRiskClassification,
} from '@joy-media/joy-agent-engine';
import { applyTransaction } from '@joy-media/commands';
import {
  validateJoyProjectV1,
  type JoyProjectV1,
  type SpikeProject,
} from '@joy-media/project-schema';
import { canonicalJson } from '@joy-media/workflow-engine';
import type { AgentPolicyPreferences } from '../agent-policy-settings.js';
import type { createDesktopJoyCodeNativeApprovalHost } from '../desktop-joy-code-native-approval-host.js';
import type { EditorSession } from '../editor-session.js';
import { readCompleteEditorSessionBundle } from '../editor-session-hydration.js';
import { compileJoyCodeCompoundDraft } from '../joy-code-compound-compiler.js';
import { JoyCodeCompoundRunner } from '../joy-code-compound-runner.js';
import { commitApprovedJoyCodeNativeEdit } from '../joy-code-native-edit-coordinator.js';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { PreparedChangeStore, type PreparedChangeAuthority } from './prepared-change-store.js';

const PROPOSAL_TTL_MS = 5 * 60 * 1000;

export interface TelegramNativeApprovalBridge {
  readonly host: ReturnType<typeof createDesktopJoyCodeNativeApprovalHost>;
  readonly catalogProjectId: string;
  readonly observedRevision: string | undefined;
  readonly beginApprovedWrite: () => (() => void) | undefined;
  readonly acceptProjectedHead: (
    bundle: ProjectDocumentBundle,
    resultingRevision: string,
    isCurrent: () => boolean,
  ) => Promise<boolean>;
}

export interface StagedTelegramProposalPayload {
  readonly proposalId: string;
  readonly bindingId: string;
  readonly grantId: string;
  readonly runId: string;
  readonly compositionId: string;
  readonly baseBrowserRevision: string;
  readonly baseNativeRevision: string;
  readonly planDigest: string;
  readonly riskLevel: 'safe-addition' | 'review-required' | 'destructive';
  readonly destructive: boolean;
  readonly summary: string;
  readonly details: readonly string[];
  readonly approveLabel: string;
  readonly expiresAtMs: number;
  readonly userMessageId: string;
  readonly terminalMessageId: string;
  readonly terminalOperationId: string;
}

interface FrozenTelegramEditRecord {
  readonly payload: StagedTelegramProposalPayload;
  readonly changeSetId: string;
  readonly authority: PreparedChangeAuthority;
  readonly beforeBundleJson: string;
  readonly beforeTimeline: SpikeProject;
  readonly beforeVisual: JoyProjectV1;
  readonly beforeAssetCount: number;
  readonly targetDescriptions: readonly string[];
  readonly risk: TimelineEditRiskClassification;
}

export type StageTelegramEditPlanResult =
  | { readonly kind: 'text'; readonly detail: 'answer' | 'clarification'; readonly text: string }
  | { readonly kind: 'proposal-staged'; readonly staged: StagedTelegramProposalPayload };

export type CommitTelegramEditProposalResult =
  | {
      readonly ok: true;
      readonly proposalId: string;
      readonly runId: string;
      readonly terminalMessageId: string;
      readonly terminalOperationId: string;
      readonly commitReceiptId: string;
      readonly resultingRevision: string;
      readonly receiptText: string;
      readonly autoApplied: boolean;
    }
  | {
      readonly ok: false;
      readonly reason:
        'not-found' | 'stale' | 'expired' | 'editor-dirty' | 'export-active' | 'conflict';
      readonly terminalMessageId?: string;
      readonly terminalOperationId?: string;
      readonly message: string;
    };

export interface TelegramEditExecutor {
  buildSnapshot(editorSession: EditorSession): TelegramTrustedCompositionSnapshot;
  stageFromModelOutput(input: {
    readonly proposalId: string;
    readonly bindingId: string;
    readonly grantId: string;
    readonly runId: string;
    readonly sessionAlias: string;
    readonly userMessageId: string;
    readonly terminalMessageId: string;
    readonly terminalOperationId: string;
    readonly rawModelText: string;
    readonly snapshot: TelegramTrustedCompositionSnapshot;
    readonly editorSession: EditorSession;
    readonly settings: AgentPolicyPreferences;
    readonly nativeApproval?: TelegramNativeApprovalBridge;
    readonly isEditorDirty?: () => boolean;
    readonly isExportActive?: () => boolean;
    readonly isAuthorityValid: () => boolean;
  }): Promise<StageTelegramEditPlanResult>;
  getStaged(proposalId: string): StagedTelegramProposalPayload | undefined;
  commitStaged(input: {
    readonly proposalId: string;
    readonly bindingId: string;
    readonly planDigest: string;
    readonly baseBrowserRevision: string;
    readonly baseNativeRevision: string;
    readonly decisionSurface: 'telegram' | 'desktop';
    readonly autoApplied: boolean;
    readonly editorSession: EditorSession;
    readonly settings: AgentPolicyPreferences;
    readonly nativeApproval?: TelegramNativeApprovalBridge;
    readonly isEditorDirty?: () => boolean;
    readonly isExportActive?: () => boolean;
    readonly isAuthorityValid: () => boolean;
  }): Promise<CommitTelegramEditProposalResult>;
  discardStaged(proposalId: string): {
    readonly existed: boolean;
    readonly terminalMessageId?: string;
    readonly terminalOperationId?: string;
  };
  clearAll(): void;
}

/**
 * Trusted JOY-side compiler, risk classifier, native-head stager, and atomic committer
 * for Telegram timeline edits. The model NEVER gets direct tool execution or mutation access.
 */
export function createTelegramEditExecutor(
  options: { readonly now?: () => number; readonly proposalTtlMs?: number } = {},
): TelegramEditExecutor {
  const now = options.now ?? (() => Date.now());
  const proposalTtlMs = options.proposalTtlMs ?? PROPOSAL_TTL_MS;
  const preparedChanges = new PreparedChangeStore({
    now,
    approvalTimeoutMs: proposalTtlMs,
  });
  const runner = new JoyCodeCompoundRunner();
  const stagedById = new Map<string, FrozenTelegramEditRecord>();
  let sessionEpochCounter = 0;

  function makeApprovalSafePolicy(settings: AgentPolicyPreferences): AgentPolicyPreferences {
    // Ensure PreparedChangeStore / JoyCodeCompoundRunner policy checks pass cleanly
    // while keeping explicit Telegram authorization strictly enforced by our gateway & executor.
    return settings;
  }

  return {
    buildSnapshot(editorSession: EditorSession): TelegramTrustedCompositionSnapshot {
      return buildTelegramCompositionSnapshot({
        timeline: editorSession.timelineProject,
        visualProject: editorSession.visualProject,
        baseRevision: editorSession.projectRevisionId,
      });
    },

    async stageFromModelOutput(input): Promise<StageTelegramEditPlanResult> {
      const parsed = parseTelegramEditPlanOutput(input.rawModelText, input.snapshot);
      if (!parsed.ok) {
        return { kind: 'text', detail: 'answer', text: parsed.message };
      }
      if (parsed.envelope.kind === 'answer') {
        return { kind: 'text', detail: 'answer', text: parsed.envelope.text };
      }
      if (parsed.envelope.kind === 'clarification') {
        return { kind: 'text', detail: 'clarification', text: parsed.envelope.question };
      }

      if (input.settings.privacyMode === 'local-only') {
        return {
          kind: 'text',
          detail: 'answer',
          text: 'Local-only privacy mode is active on desktop. No timeline changes were made.',
        };
      }
      if (
        input.settings.executionMode === 'suggest-only' ||
        !input.settings.allowedCapabilities.includes('timeline.write')
      ) {
        return {
          kind: 'text',
          detail: 'answer',
          text: 'Desktop Joy Code permissions do not allow timeline writes. No timeline changes were made.',
        };
      }
      if (input.isExportActive?.() === true) {
        return {
          kind: 'text',
          detail: 'answer',
          text: 'An export is in progress on desktop. Wait for it to finish before proposing timeline edits.',
        };
      }
      if (input.isEditorDirty?.() === true) {
        return {
          kind: 'text',
          detail: 'answer',
          text: 'Unsaved local edits are open on desktop. Save on desktop before applying a remote timeline edit.',
        };
      }
      if (input.editorSession.projectRevisionId !== input.snapshot.baseRevision) {
        return {
          kind: 'text',
          detail: 'answer',
          text: 'The desktop timeline changed while planning this edit. Please resend your request for a fresh preview.',
        };
      }

      const beforeTimeline = input.editorSession.timelineProject;
      const beforeVisual = input.editorSession.visualProject;
      const beforeBundle = readCompleteEditorSessionBundle(input.editorSession);
      if (beforeBundle === undefined) {
        return {
          kind: 'text',
          detail: 'answer',
          text: 'The open desktop project has incomplete recovery data. Resolve recovery warnings on desktop first.',
        };
      }
      const beforeBundleJson = canonicalJson(beforeBundle);

      const compiled = compileJoyCodeCompoundDraft({
        planId: input.proposalId,
        baseRevision: input.snapshot.baseRevision,
        timeline: beforeTimeline,
        visualProject: beforeVisual,
        operations: parsed.envelope.operations,
      });
      if (!compiled.ok) {
        return {
          kind: 'text',
          detail: 'answer',
          text: `Could not validate that edit against the current timeline (${compiled.error.message}). No changes were made.`,
        };
      }

      const validationIssues = validateJoyProjectV1(compiled.document);
      if (validationIssues.length > 0) {
        return {
          kind: 'text',
          detail: 'answer',
          text: 'The proposed edit failed project schema validation. No timeline changes were made.',
        };
      }

      let afterTimeline = beforeTimeline;
      try {
        if (compiled.timeline !== undefined) {
          afterTimeline = applyTransaction(
            beforeTimeline,
            compiled.timeline,
            beforeVisual.assets,
            undefined,
            { before: beforeVisual, after: compiled.document },
          ).project;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Timeline simulation failed.';
        return {
          kind: 'text',
          detail: 'answer',
          text: `Could not stage that edit safely (${msg}). No timeline changes were made.`,
        };
      }

      const risk = classifyTimelineEdit({
        operationKinds: parsed.envelope.operations.map((op) => op.kind),
        beforeTimeline,
        beforeVisual,
        afterTimeline,
        afterVisual: compiled.document,
      });

      let baseNativeRevision = input.snapshot.baseRevision;
      if (input.nativeApproval !== undefined) {
        const captured = await input.nativeApproval.host.captureBase(
          input.snapshot.baseRevision,
          () =>
            input.isAuthorityValid() &&
            input.editorSession.projectRevisionId === input.snapshot.baseRevision,
        );
        if (captured.kind !== 'captured') {
          const reasonMsg =
            captured.kind === 'native-bundle-mismatch'
              ? 'Unsaved edits on desktop differ from the saved project head. Save on desktop first.'
              : 'Could not lock the saved project revision on desktop. Please try again.';
          return { kind: 'text', detail: 'answer', text: reasonMsg };
        }
        baseNativeRevision = captured.capture.nativeRevision;
      }

      const expiresAtMs = now() + proposalTtlMs;
      sessionEpochCounter += 1;
      const authority: PreparedChangeAuthority = {
        projectId: beforeTimeline.id,
        hostRunId: `tg_${input.proposalId}`,
        sessionIdentity: input.editorSession,
        sessionEpoch: sessionEpochCounter,
        revision: input.snapshot.baseRevision,
        policy: makeApprovalSafePolicy(input.settings),
      };

      const view = preparedChanges.prepare(compiled, authority, undefined, [], expiresAtMs);
      const presentation = buildTelegramEditProposalPresentation({
        sessionAlias: input.sessionAlias,
        compositionName: input.snapshot.publicSnapshot.compositionName,
        targetDescriptions: parsed.envelope.targetDescriptions,
        risk,
      });

      const payload: StagedTelegramProposalPayload = {
        proposalId: input.proposalId,
        bindingId: input.bindingId,
        grantId: input.grantId,
        runId: input.runId,
        compositionId: input.snapshot.compositionId,
        baseBrowserRevision: input.snapshot.baseRevision,
        baseNativeRevision,
        planDigest: view.operationDigest,
        riskLevel: risk.riskLevel,
        destructive: risk.destructive,
        summary: presentation.summary,
        details: presentation.details,
        approveLabel: presentation.approveLabel,
        expiresAtMs,
        userMessageId: input.userMessageId,
        terminalMessageId: input.terminalMessageId,
        terminalOperationId: input.terminalOperationId,
      };

      stagedById.set(input.proposalId, {
        payload,
        changeSetId: view.changeSetId,
        authority,
        beforeBundleJson,
        beforeTimeline,
        beforeVisual,
        beforeAssetCount: Object.keys(beforeVisual.assets).length,
        targetDescriptions: parsed.envelope.targetDescriptions,
        risk,
      });

      return { kind: 'proposal-staged', staged: payload };
    },

    getStaged(proposalId: string): StagedTelegramProposalPayload | undefined {
      return stagedById.get(proposalId)?.payload;
    },

    async commitStaged(input): Promise<CommitTelegramEditProposalResult> {
      const record = stagedById.get(input.proposalId);
      if (record === undefined) {
        return {
          ok: false,
          reason: 'not-found',
          message:
            'This edit proposal is no longer available in the open editor. Request it again.',
        };
      }
      // Single-use: remove immediately so concurrent/replayed calls can NEVER commit twice.
      stagedById.delete(input.proposalId);
      const revokePrepared = (): void => {
        try {
          preparedChanges.revoke(record.changeSetId);
        } catch {
          // Already revoked
        }
      };

      if (
        record.payload.bindingId !== input.bindingId ||
        record.payload.planDigest !== input.planDigest ||
        record.payload.baseBrowserRevision !== input.baseBrowserRevision ||
        record.payload.baseNativeRevision !== input.baseNativeRevision
      ) {
        revokePrepared();
        return {
          ok: false,
          reason: 'stale',
          terminalMessageId: record.payload.terminalMessageId,
          terminalOperationId: record.payload.terminalOperationId,
          message:
            'Proposal authorization did not match the staged edit. No timeline changes were made.',
        };
      }

      if (preparedChanges.isExpired(record.changeSetId)) {
        revokePrepared();
        return {
          ok: false,
          reason: 'expired',
          terminalMessageId: record.payload.terminalMessageId,
          terminalOperationId: record.payload.terminalOperationId,
          message: 'This approval expired before it could be applied. Request the edit again.',
        };
      }

      if (input.settings.privacyMode === 'local-only') {
        revokePrepared();
        return {
          ok: false,
          reason: 'conflict',
          terminalMessageId: record.payload.terminalMessageId,
          terminalOperationId: record.payload.terminalOperationId,
          message: 'Local-only privacy mode is active on desktop. No timeline changes were made.',
        };
      }

      if (input.settings.executionMode === 'suggest-only') {
        revokePrepared();
        return {
          ok: false,
          reason: 'stale',
          terminalMessageId: record.payload.terminalMessageId,
          terminalOperationId: record.payload.terminalOperationId,
          message:
            'Desktop Joy Code execution mode is set to suggest-only. No timeline changes were made.',
        };
      }

      const liveApprovalPolicy = makeApprovalSafePolicy(input.settings);
      if (
        !liveApprovalPolicy.allowedCapabilities.includes('timeline.write') ||
        !preparedChanges.matchesPolicy(record.changeSetId, liveApprovalPolicy)
      ) {
        revokePrepared();
        return {
          ok: false,
          reason: 'stale',
          terminalMessageId: record.payload.terminalMessageId,
          terminalOperationId: record.payload.terminalOperationId,
          message:
            'Desktop editing permissions changed after this preview was generated. Request the edit again.',
        };
      }

      if (input.isExportActive?.() === true) {
        revokePrepared();
        return {
          ok: false,
          reason: 'export-active',
          terminalMessageId: record.payload.terminalMessageId,
          terminalOperationId: record.payload.terminalOperationId,
          message:
            'An export is in progress on desktop. Wait for it to finish and request the edit again.',
        };
      }

      if (input.isEditorDirty?.() === true) {
        revokePrepared();
        return {
          ok: false,
          reason: 'editor-dirty',
          terminalMessageId: record.payload.terminalMessageId,
          terminalOperationId: record.payload.terminalOperationId,
          message:
            'Unsaved local edits are open on desktop. Save on desktop and request a fresh preview.',
        };
      }

      const liveBundle = readCompleteEditorSessionBundle(input.editorSession);
      if (
        input.editorSession.projectRevisionId !== record.payload.baseBrowserRevision ||
        liveBundle === undefined ||
        canonicalJson(liveBundle) !== record.beforeBundleJson
      ) {
        revokePrepared();
        return {
          ok: false,
          reason: 'stale',
          terminalMessageId: record.payload.terminalMessageId,
          terminalOperationId: record.payload.terminalOperationId,
          message:
            'The desktop timeline changed after this preview was generated. No changes were applied; request the edit again for a fresh preview.',
        };
      }

      const canStillCommit = (): boolean =>
        input.isAuthorityValid() &&
        input.isExportActive?.() !== true &&
        input.editorSession.projectRevisionId === record.payload.baseBrowserRevision;

      if (!canStillCommit()) {
        revokePrepared();
        return {
          ok: false,
          reason: 'stale',
          terminalMessageId: record.payload.terminalMessageId,
          terminalOperationId: record.payload.terminalOperationId,
          message:
            'Desktop authorization or timeline state changed before apply. No changes were made.',
        };
      }

      let commitReceiptId: string;
      let resultingRevision: string;

      if (input.nativeApproval !== undefined) {
        const endWrite = input.nativeApproval.beginApprovedWrite();
        if (endWrite === undefined) {
          revokePrepared();
          return {
            ok: false,
            reason: 'conflict',
            terminalMessageId: record.payload.terminalMessageId,
            terminalOperationId: record.payload.terminalOperationId,
            message: 'Another approved desktop write is already in progress. Try again shortly.',
          };
        }
        try {
          const approval = preparedChanges.approve(record.changeSetId, record.authority);
          const committed = await commitApprovedJoyCodeNativeEdit({
            runner,
            session: input.editorSession,
            preparedChanges,
            approval,
            authority: record.authority,
            nativeProjectId: input.nativeApproval.catalogProjectId,
            nativeBaseRevision: record.payload.baseNativeRevision,
            isCurrent: canStillCommit,
            assertNativeBinding: (source, nativeId, bundle) =>
              input.nativeApproval!.host.assertNativeBinding(source, nativeId, bundle),
            submit: (request) => input.nativeApproval!.host.submit(request, canStillCommit),
            confirmCurrentNativeHead: (receipt) =>
              input.nativeApproval!.host.confirmCurrentNativeHead(receipt),
          });
          if (committed.kind !== 'applied') {
            revokePrepared();
            const isStale =
              committed.kind === 'cancelled' ||
              (committed.kind === 'not-committed' && committed.result.kind === 'stale');
            return {
              ok: false,
              reason: isStale ? 'stale' : 'conflict',
              terminalMessageId: record.payload.terminalMessageId,
              terminalOperationId: record.payload.terminalOperationId,
              message: isStale
                ? 'The saved project revision changed before approval could apply. Request the edit again for a fresh preview.'
                : 'Could not confirm the atomic native save. Check the project on desktop before retrying.',
            };
          }
          const accepted = await input.nativeApproval.acceptProjectedHead(
            committed.request.bundle,
            committed.receipt.resultingRevision,
            () => input.editorSession.projectRevisionId === committed.browser.revisionId,
          );
          if (!accepted) {
            return {
              ok: false,
              reason: 'conflict',
              terminalMessageId: record.payload.terminalMessageId,
              terminalOperationId: record.payload.terminalOperationId,
              message:
                'The edit was saved natively but the open desktop view changed. Reopen the project to inspect.',
            };
          }
          commitReceiptId = committed.request.requestKey;
          resultingRevision = committed.receipt.resultingRevision;
        } catch (error) {
          revokePrepared();
          return {
            ok: false,
            reason: 'conflict',
            terminalMessageId: record.payload.terminalMessageId,
            terminalOperationId: record.payload.terminalOperationId,
            message:
              error instanceof Error
                ? `Could not apply edit safely (${error.message}). No changes were made.`
                : 'Could not apply edit safely. No changes were made.',
          };
        } finally {
          endWrite();
          revokePrepared();
        }
      } else {
        try {
          const approval = preparedChanges.approve(record.changeSetId, record.authority);
          const applied = runner.apply(
            input.editorSession,
            preparedChanges,
            approval,
            record.authority,
          );
          commitReceiptId = applied.receipt.executionId;
          resultingRevision = applied.revisionId;
        } catch (error) {
          revokePrepared();
          return {
            ok: false,
            reason: 'conflict',
            terminalMessageId: record.payload.terminalMessageId,
            terminalOperationId: record.payload.terminalOperationId,
            message:
              error instanceof Error
                ? `Could not apply edit safely (${error.message}). No changes were made.`
                : 'Could not apply edit safely. No changes were made.',
          };
        } finally {
          revokePrepared();
        }
      }

      // Post-commit verification from REAL EditorSession state (never trust model or pre-commit guesses).
      const verifiedDiff = computeTimelineBundleDiff(
        record.beforeTimeline,
        record.beforeVisual,
        input.editorSession.timelineProject,
        input.editorSession.visualProject,
      );
      const afterAssetCount = Object.keys(input.editorSession.visualProject.assets).length;
      const afterComp =
        input.editorSession.timelineProject.compositions[record.payload.compositionId] ??
        Object.values(input.editorSession.timelineProject.compositions)[0];
      const totalClipsAfter = afterComp
        ? afterComp.tracks.reduce((sum, t) => sum + t.clips.length, 0)
        : 0;
      const totalMarkersAfter = input.editorSession.visualProject.markers.length;

      const headerLine = input.autoApplied
        ? 'Applied automatically (safe addition · 1 Undo step)'
        : input.decisionSurface === 'desktop'
          ? 'Applied after desktop approval (1 atomic edit · 1 Undo step)'
          : 'Applied after approval (1 atomic edit · 1 Undo step)';

      const receiptLines: string[] = [
        headerLine,
        ...record.targetDescriptions.map((d) => `• ${d}`),
        `• Verified state: ${totalClipsAfter} ${totalClipsAfter === 1 ? 'clip' : 'clips'}, ${totalMarkersAfter} ${totalMarkersAfter === 1 ? 'marker' : 'markers'}, ${afterAssetCount} source ${afterAssetCount === 1 ? 'file' : 'files'} intact${afterAssetCount === record.beforeAssetCount ? '' : ' (changed)'}`,
        ...(verifiedDiff.removedClipIds.length > 0
          ? ['• Recovery: press Undo (Ctrl+Z) once on desktop to restore the removed clips.']
          : []),
        `• Receipt: ${commitReceiptId.slice(0, 24)} · Rev: ${resultingRevision.slice(0, 24)}`,
      ];

      return {
        ok: true,
        proposalId: record.payload.proposalId,
        runId: record.payload.runId,
        terminalMessageId: record.payload.terminalMessageId,
        terminalOperationId: record.payload.terminalOperationId,
        commitReceiptId,
        resultingRevision,
        receiptText: receiptLines.join('\n'),
        autoApplied: input.autoApplied,
      };
    },

    discardStaged(proposalId: string) {
      const existing = stagedById.get(proposalId);
      if (existing === undefined) return { existed: false };
      stagedById.delete(proposalId);
      try {
        preparedChanges.revoke(existing.changeSetId);
      } catch {
        // Ignore
      }
      return {
        existed: true,
        terminalMessageId: existing.payload.terminalMessageId,
        terminalOperationId: existing.payload.terminalOperationId,
      };
    },

    clearAll(): void {
      for (const rec of stagedById.values()) {
        try {
          preparedChanges.revoke(rec.changeSetId);
        } catch {
          // Ignore
        }
      }
      stagedById.clear();
    },
  };
}
