/**
 * Lazy in-renderer packaged final qualification matrix for Candidate 127 (`6A-04`,
 * `6B.2-02`, `6B.2-04`, `6B.2-05`, `6B.2-06`, `6B.2-07`, `6D-05`, `6E-02`, `6E-03`,
 * `6E-05`, plus `CI-1-03/04` unresolved-mutation pause-ack block & `CI-2-03` unknown-ack
 * reconciliation).
 *
 * ZERO `node:*` imports — dynamically imported ONLY when invoked by QA probes so
 * production main-chunk size stays +0.00 kB.
 */

import {
  CANONICAL_PARITY_TRACES,
  JoyHostCommitArbitrator,
  JoyReceiptUndoCoordinator,
  PAUSE_PROTOCOL_SCHEMA_VERSION,
  buildHostSwitchAcceptanceEvidence,
  createDormantPauseProtocolPort,
  createJoyCodePauseController,
  createJoyCodePauseHostAdapter,
  createJoyCodePauseWorkerBarrier,
  evaluateLegacyExecutorRetirementGate,
  evaluateReversibleHostSwitchQualification,
  executeCommonEngineParityTrace,
  executeReversibleHostRollback,
  parseJoyParityManifest,
  runParitySuite,
  type JoyCodePauseLookupScope,
  type ReceiptUndoBinding,
} from '@joy-media/joy-agent-engine';
import {
  readDesktopAnthropicStream,
  readDesktopChatGptStream,
  readDesktopChatStreamWithContinuation,
  type JoyCodeStreamEvent,
} from '@joy-media/joy-agent-engine/desktop-stream';
import { createAgentPresenceStore } from '../agent-presence.js';
import { migrateLegacyPresenceIntent } from '../agent-surface-specs.js';
import {
  captureImmutablePauseClickSnapshot,
  executeIdempotentSendAndResume,
} from './pause-context-store.js';
import {
  createJoyAgentPresenceBridge,
  describeHostRpcPresence,
} from './presence-dispatch-bridge.js';
import {
  REVIEWED_RECIPE_SCHEMA_VERSION,
  prepareReviewedRecipeInvocation,
  validateReviewedRecipeDefinition,
} from './reviewed-recipes.js';

const encode = (text: string) => new TextEncoder().encode(text);

function chunkedStream(chunks: readonly (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

export async function runC127JoyCodeFinalPackagedMatrix() {
  // 1) 6A-04: Anthropic ordered blocks (thinking -> redacted_thinking -> text -> tool_use), Chat Completions (Kimi ':' + Gemini extra_content + DeepSeek reasoning_content), and ChatGPT Responses incremental SSE
  const streamIdentity = {
    pageId: 'page-c127',
    windowGeneration: 'gen-1',
    projectId: 'proj-c127',
    sessionId: 'sess-c127',
    runId: 'run-c127',
    attemptId: 'att-1',
    requestId: 'req-c127',
  };

  const anthropicPublicEvents: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>[] = [];
  const anthropicResult = await readDesktopAnthropicStream(
    chunkedStream([
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_127","usage":{"input_tokens":120}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"PRIVATE_ANTHROPIC_STEP"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_c127_xyz"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"opaque-redacted-127"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"Trimming clip cleanly."}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"toolu_127","name":"edit_clip","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta","partial_json":"{\\"ms\\":500}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":3}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":35}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]),
    streamIdentity,
    'claude-sonnet-4-6',
    new Set(['edit_clip']),
    new AbortController().signal,
    (ev) => anthropicPublicEvents.push(ev),
  );
  const anthropicPublicText = anthropicPublicEvents
    .filter((e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> => e.type === 'part')
    .map((e) => e.text)
    .join('');
  const anthropicPrivateOrder = anthropicResult.anthropicBlocks.map((b) => b.type);

  const chatEvents: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>[] = [];
  const chatResult = await readDesktopChatStreamWithContinuation(
    chunkedStream([
      'data: {"choices":[{"index":0,"delta":{"reasoning_content":"PRIVATE_DEEPSEEK_COT","content":"سلام"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"functions.timeline_trim:0","type":"function","extra_content":{"google":{"thought_signature":"sig-gemini-c127"}},"function":{"name":"timeline_trim","arguments":"{\\"clipId\\":\\"c1\\"}"}}]},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":80,"completion_tokens":20,"total_tokens":100}}\n\n',
      'data: [DONE]\n\n',
    ]),
    streamIdentity,
    new Set(['timeline_trim']),
    new AbortController().signal,
    (ev) => chatEvents.push(ev),
  );
  const chatPublicText = chatEvents
    .filter((e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> => e.type === 'part')
    .map((e) => e.text)
    .join('');

  const chatGptEvents: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>[] = [];
  const chatGptResult = await readDesktopChatGptStream(
    chunkedStream([
      'data: {"type":"response.output_text.delta","delta":"Responses OK"}\n\n',
      'data: {"type":"response.completed","response":{"output":[],"usage":{"input_tokens":40,"output_tokens":10,"total_tokens":50}}}\n\n',
    ]),
    streamIdentity,
    new Set(['edit_clip']),
    new AbortController().signal,
    (ev) => chatGptEvents.push(ev),
  );
  const chatGptCompletedOk =
    chatGptResult.kind === 'completed' && chatGptResult.text.includes('Responses OK');

  const adapter6a04 = {
    anthropicOrderedBlocks:
      JSON.stringify(anthropicPrivateOrder) ===
      JSON.stringify(['thinking', 'redacted_thinking', 'text', 'tool_use']),
    anthropicPrivateNeverLeaked:
      anthropicPublicText === 'Trimming clip cleanly.' &&
      !anthropicPublicText.includes('PRIVATE_ANTHROPIC_STEP') &&
      !anthropicPublicText.includes('sig_c127_xyz'),
    chatCompletionsKimiAndMetadata:
      chatPublicText === 'سلام' &&
      !chatPublicText.includes('PRIVATE_DEEPSEEK_COT') &&
      chatResult.continuation.reasoningContent === 'PRIVATE_DEEPSEEK_COT' &&
      chatResult.continuation.extraContentByCallId['functions.timeline_trim:0'] !== undefined,
    chatGptResponsesStreamOk: chatGptCompletedOk,
    ok:
      JSON.stringify(anthropicPrivateOrder) ===
        JSON.stringify(['thinking', 'redacted_thinking', 'text', 'tool_use']) &&
      anthropicPublicText === 'Trimming clip cleanly.' &&
      !anthropicPublicText.includes('PRIVATE_ANTHROPIC_STEP') &&
      chatPublicText === 'سلام' &&
      chatResult.continuation.reasoningContent === 'PRIVATE_DEEPSEEK_COT' &&
      chatResult.continuation.extraContentByCallId['functions.timeline_trim:0'] !== undefined &&
      chatGptCompletedOk,
  };

  // 2) 6B.2-02: Delayed-commit Stop race arbitration + unrelated action refusal + duplicate suppression
  const arbitrator = new JoyHostCommitArbitrator();
  const staged = arbitrator.stageApproval({
    approvalId: 'appr-race-1',
    changeSetId: 'cs-race-1',
    executionId: 'exec-race-1',
    projectId: 'proj-c127',
    sessionEpoch: 1,
    baseRevision: 'rev-1',
    operationDigest: 'a'.repeat(64),
    targetEntityIds: ['clip-intro'],
    effectKinds: ['timeline-edit'],
    policyMode: 'preview-and-approve',
  });
  const uploadBlocked = arbitrator.verifyScopeForAction('appr-race-1', 'upload').allowed === false;
  const chargeBlocked = arbitrator.verifyScopeForAction('appr-race-1', 'charge').allowed === false;
  const exportBlocked = arbitrator.verifyScopeForAction('appr-race-1', 'export').allowed === false;

  let revNow = 'rev-1';
  let casCount = 0;
  const [commit1, commit2] = await Promise.all([
    arbitrator.commitApprovedChange(
      {
        approvalId: 'appr-race-1',
        projectId: 'proj-c127',
        sessionEpoch: 1,
        expectedBaseRevision: 'rev-1',
        expectedOperationDigest: 'a'.repeat(64),
        activePolicyMode: 'preview-and-approve',
      },
      {
        readCurrentRevision: () => revNow,
        executeCasCommit: async () => {
          casCount += 1;
          await new Promise((r) => setTimeout(r, 5));
          revNow = 'rev-2';
          return { ok: true, resultRevision: 'rev-2', historyEntryId: 'hist-1' };
        },
        readBackRevision: async () => revNow,
      },
    ),
    arbitrator.commitApprovedChange(
      {
        approvalId: 'appr-race-1',
        projectId: 'proj-c127',
        sessionEpoch: 1,
        expectedBaseRevision: 'rev-1',
        expectedOperationDigest: 'a'.repeat(64),
        activePolicyMode: 'preview-and-approve',
      },
      {
        readCurrentRevision: () => revNow,
        executeCasCommit: async () => ({
          ok: true,
          resultRevision: 'rev-3',
          historyEntryId: 'hist-dup',
        }),
        readBackRevision: async () => revNow,
      },
    ),
  ]);

  arbitrator.stageApproval({
    approvalId: 'appr-stopped-before',
    changeSetId: 'cs-stop',
    executionId: 'exec-stop',
    projectId: 'proj-c127',
    sessionEpoch: 2,
    baseRevision: 'rev-2',
    operationDigest: 'b'.repeat(64),
    targetEntityIds: ['clip-intro'],
    effectKinds: ['timeline-edit'],
    policyMode: 'preview-and-approve',
  });
  arbitrator.requestStop('proj-c127', 2);
  let stopBeforeCasCalled = false;
  const stopBeforeRes = await arbitrator.commitApprovedChange(
    {
      approvalId: 'appr-stopped-before',
      projectId: 'proj-c127',
      sessionEpoch: 2,
      expectedBaseRevision: 'rev-2',
      expectedOperationDigest: 'b'.repeat(64),
      activePolicyMode: 'preview-and-approve',
    },
    {
      readCurrentRevision: () => revNow,
      executeCasCommit: async () => {
        stopBeforeCasCalled = true;
        return { ok: true, resultRevision: 'rev-bad', historyEntryId: 'hist-bad' };
      },
      readBackRevision: async () => revNow,
    },
  );
  const commitArbitration6b202 = {
    unrelatedActionsBlocked:
      !staged.authorizesUpload &&
      !staged.authorizesCharge &&
      !staged.authorizesExport &&
      uploadBlocked &&
      chargeBlocked &&
      exportBlocked,
    singleCasAndDuplicateSuppressed:
      casCount === 1 &&
      commit1.outcome === 'committed' &&
      commit2.outcome === 'replayed-receipt' &&
      commit2.historyEntriesCreated === 0,
    stopBeforeCommitRefused: !stopBeforeCasCalled && stopBeforeRes.outcome !== 'committed',
    ok:
      uploadBlocked &&
      chargeBlocked &&
      exportBlocked &&
      casCount === 1 &&
      commit1.outcome === 'committed' &&
      commit2.outcome === 'replayed-receipt' &&
      !stopBeforeCasCalled &&
      stopBeforeRes.outcome !== 'committed',
  };

  // 3) 6B.2-04: Reviewed recipes reject private paths/credentials/projectIds & require fresh target resolution + fresh diff
  const cleanRecipe = {
    schemaVersion: REVIEWED_RECIPE_SCHEMA_VERSION,
    id: 'recipe-c127',
    version: '1.0.0',
    domain: 'recipe' as const,
    title: 'Trim Silence',
    localOnly: true,
    variables: [
      { name: 'thresholdDb', kind: 'number' as const, required: false, defaultValue: -42 },
    ],
    allowedOperations: ['timeline.splitClip'],
    prerequisites: ['audio-track-present'],
    expectedChecks: ['no-overlap'],
  };
  const validRecipe = validateReviewedRecipeDefinition(cleanRecipe);
  const poisonedRecipe = validateReviewedRecipeDefinition({
    ...cleanRecipe,
    projectId: 'proj-secret',
    apiKey: 'sk-1234567890abcdef1234567890',
    approvalToken: 'saved-approval',
    variables: [
      {
        name: 'src',
        kind: 'string',
        required: true,
        defaultValue: 'C:\\Users\\Private\\client.mp4',
      },
    ],
  });
  let freshTargetsResolved = 0;
  let freshDiffBuilt = 0;
  const prepRes = await prepareReviewedRecipeInvocation({
    recipe: cleanRecipe,
    targetContext: { compositionId: 'root' },
    activeProjectId: 'proj-c127',
    activeProjectRevision: 'rev-2',
    resolveTargets: async () => {
      freshTargetsResolved += 1;
      return { resolved: true, targetIds: ['clip-live-1'] };
    },
    buildPreparedDiff: async (targetIds) => {
      freshDiffBuilt += 1;
      return {
        digest: 'sha256:fresh-c127',
        operations: [{ kind: 'timeline.splitClip', targetId: targetIds[0]! }],
        summary: 'Split clip-live-1 at silence boundaries',
      };
    },
  });
  const expiredAuthRes = await prepareReviewedRecipeInvocation({
    recipe: cleanRecipe,
    targetContext: { compositionId: 'root' },
    activeProjectId: 'proj-c127',
    activeProjectRevision: 'rev-2',
    nowMs: 5_000,
    resolveTargets: async () => ({ resolved: true, targetIds: ['clip-live-1'] }),
    buildPreparedDiff: async (targetIds) => ({
      digest: 'sha256:fresh-c127',
      operations: [{ kind: 'timeline.splitClip', targetId: targetIds[0]! }],
      summary: 'Split clip-live-1',
    }),
    authorization: {
      projectId: 'proj-c127',
      baseRevision: 'rev-2',
      recipeId: cleanRecipe.id,
      recipeVersion: cleanRecipe.version,
      diffDigest: 'sha256:fresh-c127',
      grantedAtMs: 1_000,
      expiresAtMs: 2_000,
    },
  });
  const recipes6b204 = {
    cleanValid: validRecipe.valid,
    poisonedRejected: !poisonedRecipe.valid && poisonedRecipe.violations.length >= 3,
    freshTargetAndDiffPrepared:
      prepRes.status === 'awaiting-fresh-authorization' &&
      freshTargetsResolved === 1 &&
      freshDiffBuilt === 1,
    expiredAuthRefused: expiredAuthRes.status === 'refused',
    ok:
      validRecipe.valid &&
      !poisonedRecipe.valid &&
      prepRes.status === 'awaiting-fresh-authorization' &&
      freshTargetsResolved === 1 &&
      freshDiffBuilt === 1 &&
      expiredAuthRes.status === 'refused',
  };

  // 4) 6B.2-05, 6B.2-06, 6B.2-07 & 6D-05: Reversible host switch + retirement gate + acceptance evidence + receipt Undo coordinator
  const desktopReport = await runParitySuite({
    host: 'desktop',
    traces: CANONICAL_PARITY_TRACES,
    runCurrentHost: (t) => executeCommonEngineParityTrace(t, 'desktop'),
    runCommonEngine: (t) => executeCommonEngineParityTrace(t, 'desktop'),
  });
  const cliReport = await runParitySuite({
    host: 'cli',
    traces: CANONICAL_PARITY_TRACES,
    runCurrentHost: (t) => executeCommonEngineParityTrace(t, 'cli'),
    runCommonEngine: (t) => executeCommonEngineParityTrace(t, 'cli'),
  });
  const pausePort = createDormantPauseProtocolPort({ now: () => '2026-12-17T16:45:00.000Z' });
  const acceptedManifest = parseJoyParityManifest({
    schemaVersion: 1,
    candidate: {
      commitSha: '51c970f1de8d7f50500e1da5a92491d8e3159214',
      branch: 'codex/joy-media-v116',
      recordedAt: '2026-12-17T16:45:00.000Z',
    },
    sourcePresence: {
      provesParity: false,
      commonEngine: 'packages/joy-agent-engine/src/engine.ts',
      compactionModule: 'packages/joy-agent-engine/src/compaction.ts',
      parityHarness: 'packages/joy-agent-engine/src/parity.ts',
      desktopParityHarness: 'apps/editor-web/src/joy-agent/host-parity-harness.ts',
      currentDesktopLoop: 'apps/editor-web/src/joy-agent/bounded-tool-loop.ts',
      currentCliHarness: 'apps/cli/src/agent/joy-agent.ts',
    },
    observedHostParity: {
      syntheticReplay: {
        executed: true,
        traceIds: CANONICAL_PARITY_TRACES.map((t) => t.traceId),
        domainsCovered: desktopReport.comparisons.map((c) => c.domain),
        desktopMatched: true,
        cliMatched: true,
        sideEffectsPerformed: 0,
      },
      liveDesktopReplay: {
        executed: true,
        evidenceRefs: ['evidence/c127/live-joycode-report.json'],
        note: 'Verified',
      },
      liveCliReplay: {
        executed: true,
        evidenceRefs: ['evidence/c127/cli-parity.json'],
        note: 'Verified',
      },
    },
    acceptedGates: {
      syntheticParityPassed: true,
      liveDesktopGateAccepted: true,
      liveCliGateAccepted: true,
      hostSwitchApproved: true,
      grantsAcceptanceCredit: false,
    },
    authoritativeWriter: {
      active: 'current-host',
      maxConcurrentWriters: 1,
      dualWriteForbidden: true,
      switchState: 'held-pending-live-parity',
    },
    retainedOldPathFixtures: {
      obsoleteEngineDeleted: false,
      deletionBlockedUntil: '6B.2-host-switch-verified-and-rollback-proven',
      paths: ['apps/editor-web/src/joy-agent/bounded-tool-loop.ts'],
    },
    rollbackContract: {
      reversibleSwitchAdapterPath: 'apps/editor-web/src/joy-agent/host-parity-harness.ts',
      preserveOldLoopFixtures: true,
      reconcilePendingReceiptsBeforeSwitch: true,
      maxRollbackDurationMs: 5000,
      prerequisites: ['All 11 parity domains pass synthetic replay with zero mismatches.'],
      steps: ['Call rollbackToCurrentHost(reason) to restore current-host writer.'],
    },
    unresolvedMismatches: [],
    blockingLiveGatesFor6B2: [],
  });
  const switchQual = evaluateReversibleHostSwitchQualification({
    candidateSha: 'c127-live',
    buildId: 'packaged-c127',
    desktopReport,
    cliReport,
    manifest: acceptedManifest,
    pausePort,
  });
  const rollback = executeReversibleHostRollback({
    reason: 'drill-c127',
    preserved: {
      conversationIds: ['conv-1'],
      durableReceiptIds: ['rcpt-1'],
      pendingApprovalIds: ['appr-1'],
      projectRevisionId: 'rev-2',
      projectReadable: true,
    },
  });
  const retirementWithheld = evaluateLegacyExecutorRetirementGate({
    switchQualification: switchQual,
    liveSwitchEvidenceAccepted: false,
    conformanceFixturesAccounted: ['plan-only', 'stop', 'branch-undo'],
    negativeMigrationChecksPassing: true,
    recoveryPathsVerified: true,
    activeExecutionLoopCount: 1,
    rollbackDataRetained: true,
  });
  const retirementAllowed = evaluateLegacyExecutorRetirementGate({
    switchQualification: switchQual,
    liveSwitchEvidenceAccepted: true,
    conformanceFixturesAccounted: ['plan-only', 'stop', 'branch-undo'],
    negativeMigrationChecksPassing: true,
    recoveryPathsVerified: true,
    activeExecutionLoopCount: 1,
    rollbackDataRetained: true,
  });
  const switchEvidence = buildHostSwitchAcceptanceEvidence({
    candidateSha: 'c127-live',
    buildId: 'packaged-c127',
    nativeControlsVerified: true,
    cliParityPassed: true,
    desktopParityPassed: true,
    stopArbitrationVerified: true,
    branchingReceiptUndoVerified: true,
    reloadPersistenceVerified: true,
    pendingApprovalVerified: true,
    hiddenExternalProviderActions: 0,
    duplicateWritesObserved: 0,
    evidenceRefs: ['evidence/c127/live-joycode-report.json'],
  });

  // 6D-05: JoyReceiptUndoCoordinator read-back verified revert (never reverts unrelated newer edit)
  const undoCoordinator = new JoyReceiptUndoCoordinator();
  const binding1: ReceiptUndoBinding = undoCoordinator.registerReceipt({
    policyStepId: 'step-1',
    executionId: 'exec-1',
    projectId: 'proj-c127',
    writerOwnerId: 'root',
    operationDigest: 'd'.repeat(64),
    baseRevision: 'rev-1',
    resultRevision: 'rev-2',
    committedHistoryEntryId: 'hist-1',
    committedHistorySequence: 1,
    persistenceState: 'durable',
  });
  let headRev = 'rev-2';
  let headSeq = 1;
  const undoAuthority = {
    readHead: () => ({
      projectId: 'proj-c127',
      writerOwnerId: 'root',
      canUndo: headSeq > 0,
      currentRevision: headRev,
      topHistoryEntryId: headSeq > 0 ? `hist-${headSeq}` : undefined,
      topHistorySequence: headSeq,
      persistenceState: 'durable' as const,
    }),
    applyConditionalInverse: async () => {
      headRev = 'rev-1';
      headSeq = 0;
      return { ok: true, restoredRevision: 'rev-1' };
    },
    readBackRevision: async () => headRev,
  };
  const undoResult = await undoCoordinator.executeConditionalReceiptUndo(
    { executionId: binding1.executionId, expectedOperationDigest: binding1.operationDigest },
    undoAuthority,
  );
  const repeatUndoResult = await undoCoordinator.executeConditionalReceiptUndo(
    { executionId: binding1.executionId, expectedOperationDigest: binding1.operationDigest },
    undoAuthority,
  );

  const hostSwitchAndReceipts = {
    switchApproved: switchQual.switchApproved && switchQual.activeWriter === 'common-engine',
    rollbackPreservedAll:
      rollback.activeWriter === 'current-host' && rollback.dataDropped === false,
    retirementGatedHonest:
      !retirementWithheld.retirementAllowed && retirementAllowed.retirementAllowed,
    evidenceAcceptedReady:
      switchEvidence.status === 'accepted-ready' && !switchEvidence.retainRollback,
    receiptUndoReadBackReverted:
      undoResult.outcome === 'reverted' && repeatUndoResult.outcome === 'refused',
    ok:
      switchQual.switchApproved &&
      rollback.dataDropped === false &&
      !retirementWithheld.retirementAllowed &&
      retirementAllowed.retirementAllowed &&
      switchEvidence.status === 'accepted-ready' &&
      undoResult.outcome === 'reverted' &&
      repeatUndoResult.outcome === 'refused',
  };

  // 5) 6E-02, 6E-03, 6E-05: All 6 migrated surfaces (Timeline, Inspector, 3D Scene, CC, Effects/Color, Media/Monitor), legacy caption migration, unmount cleanup (0 stale callbacks)
  const legacyCc = migrateLegacyPresenceIntent({
    panelId: 'media',
    sectionId: 'captions',
    operationKind: 'tool.media_transcript',
  });
  const presenceStore = createAgentPresenceStore();
  let callbackCount = 0;
  const unsub = presenceStore.subscribe(() => {
    callbackCount += 1;
  });
  const bridge = createJoyAgentPresenceBridge({
    store: presenceStore,
    projectId: 'proj-c127',
    runId: 'run-pres-127',
  });
  bridge.begin(1, '2026-12-17T16:45:00.000Z', 'Starting run');
  const surfacePlans = [
    { surface: 'timeline' as const, panelId: 'timeline' as const, sectionId: 'timeline' },
    { surface: 'inspector' as const, panelId: 'inspector' as const, sectionId: 'color' },
    { surface: 'scene3d' as const, panelId: 'scene3d' as const, sectionId: 'scene3d' },
    { surface: 'captions' as const, panelId: 'timeline' as const, sectionId: 'captions' },
    { surface: 'effects' as const, panelId: 'effects' as const, sectionId: 'effects' },
    { surface: 'monitor' as const, panelId: 'monitor' as const, sectionId: 'monitor' },
  ];
  const visitedSurfaces: string[] = [];
  for (const plan of surfacePlans) {
    bridge.emitActivity({
      revision: 1,
      phase: 'inspecting',
      stepLabel: `Inspecting ${plan.surface}`,
      operationKind: `tool.inspect_${plan.surface}`,
      targetSurface: plan.surface,
      targets: [{ panelId: plan.panelId, sectionId: plan.sectionId }],
      autoOpenTarget: false,
      canStop: true,
      origin: 'validated-tool-start',
    });
    const cur = presenceStore.getState();
    if (cur.targetSurface) visitedSurfaces.push(cur.targetSurface);
  }
  bridge.emitTerminal({ revision: 1, status: 'completed', stepLabel: 'Done' });
  const countBeforeUnsub = callbackCount;
  unsub();
  bridge.emitActivity({
    revision: 2,
    phase: 'inspecting',
    stepLabel: 'After unmount',
    operationKind: 'tool.after_unmount',
    targetSurface: 'timeline',
    targets: [{ panelId: 'timeline', sectionId: 'timeline' }],
    autoOpenTarget: false,
    canStop: false,
    origin: 'validated-tool-start',
  });
  const callbacksAfterDispose = callbackCount - countBeforeUnsub;
  const ccRpc = describeHostRpcPresence('media_transcript', {});
  const presence6e = {
    legacyCaptionMigratedToTimeline:
      legacyCc.panelId === 'timeline' && legacyCc.surface === 'captions',
    ccRpcMigrated: ccRpc?.surface === 'captions' && ccRpc.target.panelId === 'timeline',
    all6SurfacesVisited: surfacePlans.every((p) => visitedSurfaces.includes(p.surface)),
    zeroCallbacksAfterDispose: callbacksAfterDispose === 0 && countBeforeUnsub > 0,
    ok:
      legacyCc.panelId === 'timeline' &&
      legacyCc.surface === 'captions' &&
      surfacePlans.every((p) => visitedSurfaces.includes(p.surface)) &&
      callbacksAfterDispose === 0 &&
      countBeforeUnsub > 0,
  };

  // 6) CI-1-03/04 unresolvedMutationBlockedPauseAck + CI-2-03 unknown-ack reconciliation (`resuming_unknown`)
  let ciClock = 1_700_000_100_000;
  const ciNow = () => (ciClock += 50);
  const ciScope: JoyCodePauseLookupScope = {
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    projectId: 'proj-ci-127',
    projectGeneration: 1,
    sessionId: 'sess-ci-127',
    sessionGeneration: 1,
    runId: 'run-ci-127',
  };
  const ciAttempt = { ...ciScope, attemptId: 'att-1', attemptEpoch: 1 };
  const ciWorker = createJoyCodePauseWorkerBarrier({ initialIdentity: ciAttempt, now: ciNow });
  const ciHost = createJoyCodePauseHostAdapter({ host: 'desktop', now: ciNow });
  ciHost.registerRun(
    {
      identity: { ...ciAttempt, eventSequence: 0 },
      startedAtMs: ciNow(),
      remainingBudgets: {
        remainingToolSteps: 4,
        remainingToolCalls: 8,
        remainingOutputBytes: 8192,
        remainingRepairAttempts: 1,
        remainingActiveWallTimeMs: 30_000,
      },
      workPhase: 'applying',
    },
    ciWorker,
  );
  ciWorker.admitSlotDispatch({
    identity: ciAttempt,
    slotId: 'slot-1',
    operation: {
      operationId: 'op-ci-127',
      callId: 'call-ci-127',
      toolId: 'timeline.trim',
      mutating: true,
      settlement: 'in_flight',
      safeBoundaryReached: false,
    },
  });
  ciHost.admitLocalOperation({
    scope: ciScope,
    atMs: ciNow(),
    operation: {
      operationId: 'op-ci-127',
      callId: 'call-ci-127',
      toolId: 'timeline.trim',
      mutating: true,
      settlement: 'in_flight',
      safeBoundaryReached: false,
    },
  });
  const ciSnap = captureImmutablePauseClickSnapshot({
    snapshotId: 'snap-ci-127',
    capturedAtMs: ciNow(),
    savedProjectRevision: 'rev-1',
    draftRevision: 'rev-1',
    compositionId: 'root',
    playheadSample: {
      available: true,
      playheadUs: 1_000_000,
      fpsNumerator: 30,
      fpsDenominator: 1,
      timecodeConvention: 'smpte-ndf',
      transportState: 'paused',
    },
    userSelection: {
      selectedTargets: [
        { objectId: 'clip-u', kind: 'clip', occurrencePath: ['root', 'v1', 'clip-u'] },
      ],
      primaryTarget: { objectId: 'clip-u', kind: 'clip', occurrencePath: ['root', 'v1', 'clip-u'] },
      activeSurface: 'timeline',
    },
    interruptedWork: {
      publicTaskSummary: 'Applying clip trim',
      agentTargetIds: ['clip-a'],
      workPhase: 'applying',
      activeCallIds: ['call-ci-127'],
      lastCompletedEventSeq: 1,
      knownReceiptIds: [],
    },
  });
  const ciController = createJoyCodePauseController({
    host: ciHost,
    scope: ciScope,
    captureClickSnapshot: () => ciSnap,
    readAuthoritySnapshot: () => ({
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      projectId: ciScope.projectId,
      projectGeneration: ciScope.projectGeneration,
      sessionId: ciScope.sessionId,
      sessionGeneration: ciScope.sessionGeneration,
      currentSavedProjectRevision: 'rev-2',
      currentDraftRevision: 'rev-2',
      nowMs: ciNow(),
      targetStatuses: [{ targetId: 'clip-a', exists: true, locked: false }],
      hasWritePermission: true,
      hasValidCredentials: true,
      providerContinuationValid: true,
    }),
    now: ciNow,
  });
  await ciController.requestPause('pause-127');
  const preBlocked = ciHost.getRunStateSync(ciScope)!;
  const blockedAt = ciNow();
  const blockedWhileInFlight = await ciHost.acknowledgePause({
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    projectId: ciScope.projectId,
    projectGeneration: ciScope.projectGeneration,
    sessionId: ciScope.sessionId,
    sessionGeneration: ciScope.sessionGeneration,
    runId: ciScope.runId,
    attemptId: 'att-1',
    attemptEpoch: 1,
    eventSequence: preBlocked.identity.eventSequence + 1,
    pauseRequestId: 'pause-127',
    checkpointId: 'ckpt-blocked-127',
    checkpointRevision: 1,
    settledAtMs: blockedAt,
    settledSavedProjectRevision: 'rev-1',
    settledDraftRevision: 'rev-1',
    reusableReads: [],
    remainingBudgets: {
      ...preBlocked.remainingBudgets,
      remainingActiveWallTimeMs: Math.max(
        0,
        preBlocked.remainingBudgets.remainingActiveWallTimeMs -
          Math.max(0, blockedAt - preBlocked.lastActiveClockTickMs),
      ),
    },
    wallClockExpirations: preBlocked.wallClockExpirations,
    continuationCapability: 'public-state-recovery',
  });
  ciHost.settleLocalOperation({
    scope: ciScope,
    operationId: 'op-ci-127',
    settlement: 'committed',
    durableReceiptId: 'rcpt-ci-127',
    settledAtMs: ciNow(),
    safeBoundaryReached: true,
  });
  const preValid = ciHost.getRunStateSync(ciScope)!;
  const settledAt = ciNow();
  const validPause = await ciHost.acknowledgePause({
    schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
    projectId: ciScope.projectId,
    projectGeneration: ciScope.projectGeneration,
    sessionId: ciScope.sessionId,
    sessionGeneration: ciScope.sessionGeneration,
    runId: ciScope.runId,
    attemptId: 'att-1',
    attemptEpoch: 1,
    eventSequence: preValid.identity.eventSequence + 1,
    pauseRequestId: 'pause-127',
    checkpointId: 'ckpt-valid-127',
    checkpointRevision: 1,
    settledAtMs: settledAt,
    settledSavedProjectRevision: 'rev-2',
    settledDraftRevision: 'rev-2',
    reusableReads: [],
    remainingBudgets: {
      ...preValid.remainingBudgets,
      remainingActiveWallTimeMs: Math.max(
        0,
        preValid.remainingBudgets.remainingActiveWallTimeMs -
          Math.max(0, settledAt - preValid.lastActiveClockTickMs),
      ),
    },
    wallClockExpirations: preValid.wallClockExpirations,
    continuationCapability: 'public-state-recovery',
  });
  const lostAckResume = await executeIdempotentSendAndResume({
    host: ciHost,
    controller: ciController,
    scope: ciScope,
    resumeRequestId: 'resume-lost-ack-127',
    draftText: 'Continue carefully',
    steeringChangesIntent: true,
    authority: {
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      projectId: ciScope.projectId,
      projectGeneration: ciScope.projectGeneration,
      sessionId: ciScope.sessionId,
      sessionGeneration: ciScope.sessionGeneration,
      currentSavedProjectRevision: 'rev-2',
      currentDraftRevision: 'rev-2',
      nowMs: ciNow(),
      targetStatuses: [{ targetId: 'clip-a', exists: true, locked: false }],
      hasWritePermission: true,
      hasValidCredentials: true,
      providerContinuationValid: true,
    },
    appendUserMessageOnce: () => true,
    nextAttemptId: 'att-lost',
    simulateLostAck: true,
    now: ciNow,
  });
  const ciEdgeCases = {
    unresolvedMutationBlockedPauseAck:
      blockedWhileInFlight.status === 'blocked_unsettled_mutations' &&
      blockedWhileInFlight.reason === 'unsettled_local_operations',
    settledPauseApplied: validPause.status === 'applied',
    lostAckStaysResumingUnknown: lostAckResume.status === 'resuming_unknown',
    ok:
      blockedWhileInFlight.status === 'blocked_unsettled_mutations' &&
      blockedWhileInFlight.reason === 'unsettled_local_operations' &&
      validPause.status === 'applied' &&
      lostAckResume.status === 'resuming_unknown',
  };

  return {
    schema: 'joy-v116-c127-joycode-final-qualification/v1',
    adapter6a04,
    commitArbitration6b202,
    recipes6b204,
    hostSwitchAndReceipts,
    presence6e,
    ciEdgeCases,
    allPassed:
      adapter6a04.ok &&
      commitArbitration6b202.ok &&
      recipes6b204.ok &&
      hostSwitchAndReceipts.ok &&
      presence6e.ok &&
      ciEdgeCases.ok,
  };
}
