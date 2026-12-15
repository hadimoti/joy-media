import { it, expect } from 'vitest';
import { createJoyAgentRunController } from './run-controller.js';
import { BrowserAgentIdempotencyStore } from '../agent-idempotency-store.js';
import { createExecutionReceipt } from '../execution-receipt.js';
import type { JoyAgentRunEvent } from './run-events.js';
it('retains the single persisted receipt across Stop, late duplicate delivery and reload', () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
  const receipts = new BrowserAgentIdempotencyStore(storage, 'project');
  const receipt = createExecutionReceipt({
    executionId: 'execution',
    projectId: 'project',
    operationDigest: 'a'.repeat(64),
    baseRevision: 'before',
    resultRevision: 'after',
    writerFence: 1,
    changedEntityIds: ['title'],
    undoEntryId: 'undo',
  });
  const staged = receipts.stageExecutionReceipt(receipt);
  staged.persist();
  staged.commit();
  const controller = createJoyAgentRunController({
    projectId: 'project',
    conversationId: 'session',
  });
  controller.start({ runId: 'run', epoch: 1, at: '2026-09-06T00:00:00.000Z' });
  const emit = (
    seq: number,
    state: JoyAgentRunEvent['state'],
    overrides: Partial<JoyAgentRunEvent> = {},
  ) =>
    controller.accept({
      version: 1,
      scope: { ...controller.getSnapshot().run!.scope, seq },
      state,
      at: '2026-09-06T00:00:01.000Z',
      ...overrides,
    });
  const prepared = { kind: 'prepared-change' as const, id: 'change', version: 1 as const };
  const ref = { kind: 'execution-receipt' as const, id: 'execution', version: 1 as const };
  expect(emit(1, 'preparing').accepted).toBe(true);
  expect(emit(2, 'preview-ready', { changeSetVersion: 1, artifacts: [prepared] }).accepted).toBe(
    true,
  );
  expect(emit(3, 'awaiting-approval').accepted).toBe(true);
  expect(emit(4, 'committing', { artifacts: [ref] }).accepted).toBe(true);
  expect(controller.requestCancel('2026-09-06T00:00:02.000Z').accepted).toBe(true);
  expect(emit(6, 'cancelled')).toMatchObject({
    accepted: false,
    reason: 'false-cancel-after-commit',
  });
  expect(() => receipts.stageExecutionReceipt(receipt)).toThrow(/already exists/);
  expect(emit(6, 'verifying').accepted).toBe(true);
  expect(emit(7, 'completed').accepted).toBe(true);
  expect(emit(8, 'completed').accepted).toBe(false);
  const reopened = new BrowserAgentIdempotencyStore(storage, 'project');
  expect(reopened.getExecutionReceipt('execution')).toEqual(receipt);
  expect(
    controller.getSnapshot().run!.artifacts.filter((x) => x.kind === 'execution-receipt'),
  ).toEqual([ref]);
});
