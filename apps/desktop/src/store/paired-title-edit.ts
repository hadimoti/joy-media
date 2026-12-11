import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  compileTitleInsertion,
  createPreparedEditPlan,
  executePreparedEdit,
  PREPARED_EDIT_POLICY,
  PreparedEditError,
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  StaleProjectHeadError,
  type ProjectHead,
  type TextInsertTemplateOperation,
} from '@joy-media/project-persistence/desktop';

const REQUEST_KEY = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const MAX_ISSUED_PLANS = 64;

function readTitle(value: unknown): TextInsertTemplateOperation | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { kind, templateId, content, startUs, durationUs, placementPreset } = value as Record<
    string,
    unknown
  >;
  if (
    Object.keys(value).length !== 6 ||
    kind !== 'text.insertTemplate' ||
    typeof templateId !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(templateId) ||
    typeof content !== 'string' ||
    content.trim().length === 0 ||
    content.length > 500 ||
    typeof startUs !== 'number' ||
    !Number.isSafeInteger(startUs) ||
    startUs < 0 ||
    typeof durationUs !== 'number' ||
    !Number.isSafeInteger(durationUs) ||
    durationUs <= 0 ||
    (placementPreset !== 'center' &&
      placementPreset !== 'top' &&
      placementPreset !== 'bottom' &&
      placementPreset !== 'lower-third')
  )
    return undefined;
  return { kind, templateId, content, startUs, durationUs, placementPreset };
}

/** A registry belongs to the worker's held folder session, across one-use TLS grants. */
export type IssuedTitlePlans = Map<string, { digest: string; generation: number }>;

/** The worker calls this synchronously after TLS admission and under its folder operation token. */
export function dispatchPairedTitleEdit(options: {
  request: { verb: unknown; operation?: unknown; plan?: unknown };
  database: DatabaseSync;
  head: ProjectHead;
  generation: number;
  offerRevision: string;
  issued: IssuedTitlePlans;
  assertActive: () => void;
}): object {
  const { request, database, head, generation, offerRevision, issued, assertActive } = options;
  try {
    if (request.verb === 'prepare') {
      const operation = readTitle(request.operation);
      if (operation === undefined) return { kind: 'invalid-operation' };
      if (head.revision !== offerRevision) throw new StaleProjectHeadError(head.revision);
      if (issued.size >= MAX_ISSUED_PLANS) return { kind: 'plan-limit' };
      const plan = createPreparedEditPlan(
        head.projectId,
        head.revision,
        randomUUID(),
        operation,
        PREPARED_EDIT_POLICY,
      );
      compileTitleInsertion(head, operation, plan.requestKey);
      assertActive();
      issued.set(plan.requestKey, { digest: plan.operationDigest, generation });
      return plan;
    }

    if (request.verb !== 'apply' && request.verb !== 'undo')
      return { kind: 'unsupported-operation' };
    const input = request.plan;
    if (typeof input !== 'object' || input === null || Array.isArray(input))
      return { kind: 'invalid-plan' };
    const value = input as Record<string, unknown>;
    const operation = readTitle(value.operation);
    if (operation === undefined) return { kind: 'invalid-plan' };
    if (
      Object.keys(value).length !== 8 ||
      value.version !== 1 ||
      value.kind !== 'prepared-edit' ||
      value.projectId !== head.projectId ||
      value.policyDigest !== PREPARED_EDIT_POLICY ||
      typeof value.baseRevision !== 'string' ||
      typeof value.requestKey !== 'string' ||
      !REQUEST_KEY.test(value.requestKey)
    )
      return { kind: 'invalid-plan' };
    const plan = createPreparedEditPlan(
      head.projectId,
      value.baseRevision,
      value.requestKey,
      operation,
      PREPARED_EDIT_POLICY,
    );
    const admitted = issued.get(plan.requestKey);
    if (
      admitted === undefined ||
      admitted.generation !== generation ||
      plan.operationDigest !== value.operationDigest
    )
      return { kind: 'invalid-plan' };
    if (admitted.digest !== plan.operationDigest) return { kind: 'request-conflict' };

    assertActive();
    const receipt = executePreparedEdit({
      target: database,
      head,
      plan,
      action: request.verb,
      assertActive,
      compile: () => compileTitleInsertion(head, operation, plan.requestKey),
    });
    return { version: 1, kind: 'edit-receipt', receipt };
  } catch (error) {
    if (error instanceof StaleProjectHeadError)
      return { kind: 'stale', currentRevision: error.currentRevision };
    if (error instanceof ProjectHeadRequestConflictError) return { kind: 'request-conflict' };
    if (error instanceof ProjectHeadRequestRetiredError) return { kind: 'request-retired' };
    if (error instanceof PreparedEditError) return { kind: 'edit-rejected', code: error.code };
    throw error;
  }
}
