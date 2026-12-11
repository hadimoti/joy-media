import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectDocumentBundle } from './index.js';
import {
  InvalidProjectHeadInputError,
  readSavedProjectOperationReceipt,
  readSavedProjectOperationReceiptFromDatabase,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
  type ProjectHead,
  type ProjectHeadReceipt,
} from './project-head-store.js';

export const PREPARED_EDIT_POLICY = 'joy-media-cli-deterministic-edit-v1';

export class PreparedEditError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PreparedEditError';
  }
}

/** The caller validates the plan and holds any folder lease and original verifiers. */
export function executePreparedEdit(options: {
  target: string | DatabaseSync;
  head: ProjectHead;
  plan: {
    projectId: string;
    baseRevision: string;
    requestKey: string;
    policyDigest: string;
    operationDigest: string;
  };
  action: 'apply' | 'undo';
  expectedRevision?: string | undefined;
  assertActive: () => void;
  compile: () => ProjectDocumentBundle;
}): ProjectHeadReceipt {
  const { target, head, plan, action, expectedRevision, assertActive, compile } = options;
  if (head.projectId !== plan.projectId)
    throw new InvalidProjectHeadInputError('Invalid project identity');
  const identity = {
    projectId: plan.projectId,
    expectedRevision: plan.baseRevision,
    requestKey: plan.requestKey,
    policyDigest: plan.policyDigest,
    operationDigest: plan.operationDigest,
  };
  const readReceipt = (request: typeof identity) =>
    typeof target === 'string'
      ? readSavedProjectOperationReceipt(target, request)
      : readSavedProjectOperationReceiptFromDatabase(target, request);
  const openStore = () =>
    new SqliteProjectHeadStore(typeof target === 'string' ? target : { database: target });

  // Refusals and exact retries do not provision or upgrade a database.
  const existing = readReceipt(identity);
  if (action === 'undo') {
    if (existing === undefined)
      throw new PreparedEditError('EDIT_NOT_APPLIED', 'This edit plan has no committed receipt.');
    const undo = {
      ...identity,
      requestKey: `undo-${identity.requestKey}`,
      expectedRevision: existing.resultingRevision,
      operationDigest: createHash('sha256')
        .update(`undo:${identity.operationDigest}`)
        .digest('hex'),
    };
    if (expectedRevision !== undefined && expectedRevision !== undo.expectedRevision)
      throw new StaleProjectHeadError(head.revision);
    const previousUndo = readReceipt(undo);
    if (previousUndo !== undefined) return previousUndo;
    if (head.revision !== undo.expectedRevision) throw new StaleProjectHeadError(head.revision);

    const store = openStore();
    try {
      const inverse = store.readUndoHead(plan.projectId, undo.expectedRevision);
      if (inverse === undefined || inverse.revision !== existing.baseRevision) {
        const replay = store.readOperationReceipt(undo);
        if (replay !== undefined) return replay;
        const current = store.inspectHead(plan.projectId);
        if (current.kind !== 'found' || current.revision !== undo.expectedRevision) {
          throw new StaleProjectHeadError(current.kind === 'found' ? current.revision : null);
        }
        throw new PreparedEditError(
          'EDIT_UNDO_UNAVAILABLE',
          'The reviewed edit has no matching undo snapshot.',
        );
      }
      assertActive();
      return store.commit({ ...undo, bundle: inverse.bundle });
    } finally {
      store.close();
    }
  }

  if (expectedRevision !== undefined && expectedRevision !== plan.baseRevision)
    throw new StaleProjectHeadError(head.revision);
  if (existing !== undefined) return existing;
  if (head.revision !== plan.baseRevision) throw new StaleProjectHeadError(head.revision);
  const bundle = compile();
  assertActive();
  const store = openStore();
  try {
    assertActive();
    return store.commitWithUndo({ ...identity, bundle });
  } finally {
    store.close();
  }
}
