import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { compileTextContentEdit } from '@joy-media/agent-tools';
import {
  InvalidProjectHeadInputError,
  ProjectHeadRequestConflictError,
  readSavedProjectHead,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
} from '@joy-media/project-persistence/desktop';
import type { ProjectHead, ProjectHeadReceipt } from '@joy-media/project-persistence/desktop';
import type { CliFlags } from '../cli.js';
import { logStep } from '../utils/logger.js';
import {
  CommandFailure,
  emitJson,
  getDefaultSqlitePath,
  reportFailure,
  usageFailure,
} from '../utils/project-loader.js';

const POLICY = 'joy-media-cli-deterministic-edit-v1';
const MAX_PLAN_BYTES = 8192;

interface TextOperation {
  readonly kind: 'text.setContent';
  readonly objectId: string;
  readonly content: string;
}

interface EditIntent {
  readonly version: 1;
  readonly kind: 'prepared-edit';
  readonly projectId: string;
  readonly baseRevision: string;
  readonly requestKey: string;
  readonly operation: TextOperation;
  readonly policyDigest: typeof POLICY;
}

interface PreparedEdit extends EditIntent {
  readonly operationDigest: string;
}

/** Local deterministic edits on the same opaque revision Desktop reads. */
export function handleEditCommand(args: string[], flags: CliFlags): number {
  try {
    const projectId = flags.project;
    if (projectId === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(projectId)) {
      throw usageFailure('Specify the target catalog ID with --project.');
    }
    const database = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
    if (args[0] === 'prepare') {
      const operation = textOperation(args[1], args[2], args[3]);
      if (args.length !== 4 || operation === undefined || flags.apply) {
        throw usageFailure(
          'Usage: joy-media edit prepare text.setContent <object-id> <text> --project <catalog-id>.',
        );
      }
      const head = readHead(database, projectId);
      compileEdit(head, operation);
      const intent: EditIntent = {
        version: 1,
        kind: 'prepared-edit',
        projectId,
        baseRevision: head.revision,
        requestKey: randomUUID(),
        operation,
        policyDigest: POLICY,
      };
      emitJson({ ...intent, operationDigest: digest(intent) } satisfies PreparedEdit);
      return 0;
    }
    const action = args[0];
    if (
      (action === 'apply' || action === 'undo') &&
      args.length === 2 &&
      args[1] !== undefined &&
      flags.apply
    ) {
      const plan = loadPlan(args[1], projectId);
      const receipt = commitEdit(database, plan, action);
      if (flags.json) emitJson({ version: 1, kind: 'edit-receipt', receipt });
      else logStep('Saved revision', receipt.resultingRevision);
      return 0;
    }
    throw usageFailure(
      'Use edit prepare, or edit apply/undo <plan.json> --project <catalog-id> --apply.',
    );
  } catch (error) {
    return reportFailure(error, flags.json, 'edit');
  }
}

function readHead(database: string, projectId: string): ProjectHead {
  let head: ProjectHead | undefined;
  try {
    head = readSavedProjectHead(database, projectId);
  } catch {
    throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be read.');
  }
  if (head === undefined)
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
  return head;
}

function compileEdit(head: ProjectHead, operation: TextOperation) {
  const result = compileTextContentEdit(head.bundle.visual, operation);
  if (!result.ok) throw new CommandFailure(result.error.code, result.error.message, 2);
  return { ...head.bundle, visual: result.document };
}

function commitEdit(
  database: string,
  plan: PreparedEdit,
  action: 'apply' | 'undo',
): ProjectHeadReceipt {
  const head = readHead(database, plan.projectId);
  const identity = {
    projectId: plan.projectId,
    expectedRevision: plan.baseRevision,
    requestKey: plan.requestKey,
    policyDigest: plan.policyDigest,
    operationDigest: plan.operationDigest,
  };
  let store: SqliteProjectHeadStore | undefined;
  try {
    store = new SqliteProjectHeadStore(database);
    const existing = store.readOperationReceipt(identity);
    if (action === 'undo') {
      if (existing === undefined) {
        throw new CommandFailure('EDIT_NOT_APPLIED', 'This edit plan has no committed receipt.');
      }
      const undo = {
        ...identity,
        requestKey: `undo-${identity.requestKey}`,
        expectedRevision: existing.resultingRevision,
        operationDigest: createHash('sha256')
          .update(`undo:${identity.operationDigest}`)
          .digest('hex'),
      };
      const previousUndo = store.readOperationReceipt(undo);
      if (previousUndo !== undefined) return previousUndo;
      if (head.revision !== undo.expectedRevision) throw new StaleProjectHeadError(head.revision);
      const inverse = store.readUndoHead(plan.projectId, undo.expectedRevision);
      if (inverse === undefined || inverse.revision !== existing.baseRevision) {
        const replay = store.readOperationReceipt(undo);
        if (replay !== undefined) return replay;
        const current = store.inspectHead(plan.projectId);
        if (current.kind !== 'found' || current.revision !== undo.expectedRevision) {
          throw new StaleProjectHeadError(current.kind === 'found' ? current.revision : null);
        }
        throw new CommandFailure(
          'EDIT_UNDO_UNAVAILABLE',
          'The reviewed edit has no matching undo snapshot.',
        );
      }
      return store.commit({ ...undo, bundle: inverse.bundle });
    }
    if (existing !== undefined) return existing;
    if (head.revision !== plan.baseRevision) throw new StaleProjectHeadError(head.revision);
    return store.commitWithUndo({ ...identity, bundle: compileEdit(head, plan.operation) });
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (
      error instanceof StaleProjectHeadError ||
      error instanceof ProjectHeadRequestConflictError ||
      error instanceof InvalidProjectHeadInputError
    )
      throw new CommandFailure(error.code, error.message);
    throw new CommandFailure('PROJECT_HEAD_SAVE_FAILED', 'The saved project could not be changed.');
  } finally {
    store?.close();
  }
}

function digest(intent: EditIntent): string {
  return createHash('sha256').update(JSON.stringify(intent)).digest('hex');
}

function loadPlan(path: string, projectId: string): PreparedEdit {
  let value: unknown;
  try {
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error('Missing plan file');
    const descriptor = openSync(path, 'r');
    try {
      if (!fstatSync(descriptor).isFile()) throw new Error('Plan is not a regular file');
      const bytes = new Uint8Array(MAX_PLAN_BYTES + 1);
      let length = 0;
      while (length < bytes.byteLength) {
        const read = readSync(descriptor, bytes, length, bytes.byteLength - length, null);
        if (read === 0) break;
        length += read;
      }
      if (length > MAX_PLAN_BYTES) throw new Error('Plan exceeds its size limit');
      value = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)),
      );
    } finally {
      closeSync(descriptor);
    }
  } catch {
    throw new CommandFailure('EDIT_PLAN_INVALID', 'Could not read a bounded UTF-8 edit plan.', 2);
  }
  if (
    isRecord(value) &&
    Object.keys(value).length === 8 &&
    value.version === 1 &&
    value.kind === 'prepared-edit' &&
    value.projectId === projectId &&
    value.policyDigest === POLICY &&
    typeof value.baseRevision === 'string' &&
    value.baseRevision.length > 0 &&
    value.baseRevision.length <= 256 &&
    typeof value.requestKey === 'string' &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value.requestKey) &&
    isRecord(value.operation) &&
    Object.keys(value.operation).length === 3
  ) {
    const operation = textOperation(
      value.operation.kind,
      value.operation.objectId,
      value.operation.content,
    );
    if (operation !== undefined) {
      const intent: EditIntent = {
        version: 1,
        kind: 'prepared-edit',
        projectId,
        baseRevision: value.baseRevision,
        requestKey: value.requestKey,
        operation,
        policyDigest: POLICY,
      };
      if (value.operationDigest === digest(intent))
        return { ...intent, operationDigest: value.operationDigest };
    }
  }
  throw new CommandFailure(
    'EDIT_PLAN_INVALID',
    'The edit plan does not match its reviewed project and intent.',
    2,
  );
}

function textOperation(
  kind: unknown,
  objectId: unknown,
  content: unknown,
): TextOperation | undefined {
  if (
    kind !== 'text.setContent' ||
    typeof objectId !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/u.test(objectId) ||
    typeof content !== 'string'
  )
    return undefined;
  if (content.trim().length === 0 || content.length > 500) return undefined;
  return { kind, objectId, content };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
