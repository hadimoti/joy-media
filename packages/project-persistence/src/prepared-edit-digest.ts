import { createHash } from 'node:crypto';

/**
 * Hash an already validated, canonically constructed CLI edit intent.
 * This is not a validator: callers must reconstruct the intent from validated
 * fields before comparing a supplied digest. Property order is significant.
 */
export function digestPreparedEditIntent(intent: object): string {
  return createHash('sha256').update(JSON.stringify(intent)).digest('hex');
}

/** The caller supplies the operation's validated, canonically ordered fields. */
export function createPreparedEditPlan<Operation extends object, Policy extends string>(
  projectId: string,
  baseRevision: string,
  requestKey: string,
  operation: Operation,
  policyDigest: Policy,
) {
  const intent = {
    version: 1,
    kind: 'prepared-edit',
    projectId,
    baseRevision,
    requestKey,
    operation,
    policyDigest,
  } as const;
  return { ...intent, operationDigest: digestPreparedEditIntent(intent) };
}
