import { Buffer } from 'node:buffer';
import { validateCommandEnvelope, type SpikeCommand } from '@joy-media/commands';
import { projectCommandBundle } from './project-command-projection.js';
import type { ProjectDocumentBundle } from './project-package.js';

const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;
export const MAX_COMMAND_HISTORY_ROWS = 32;
const MAX_HISTORY_ROWS = MAX_COMMAND_HISTORY_ROWS;
const MAX_COMMAND_BYTES = 64 * 1024;
const MAX_WORK = 2_000_000;
const MAX_DEPTH = 96;

export interface StoredCommandHistoryRow {
  readonly position: unknown;
  readonly applied: unknown;
  readonly head_revision: unknown;
  readonly command_json: unknown;
  readonly inverse_json: unknown;
}

/**
 * Prove that the exact snapshot delta survives every reachable Undo and Redo.
 * This does not merge documents: uncertain histories simply cannot be carried.
 */
export function canCarrySnapshotHistory(
  oldJson: string,
  newJson: string,
  expectedRevision: string,
  rows: readonly StoredCommandHistoryRow[],
): boolean {
  if (
    rows.length === 0 ||
    rows.length > MAX_HISTORY_ROWS ||
    Buffer.byteLength(oldJson) > MAX_DOCUMENT_BYTES ||
    Buffer.byteLength(newJson) > MAX_DOCUMENT_BYTES
  )
    return false;
  try {
    const history: { command: SpikeCommand; inverse: SpikeCommand; applied: boolean }[] = [];
    let priorPosition = 0;
    let sawRedo = false;
    for (const row of rows) {
      if (
        !Number.isSafeInteger(row.position) ||
        (row.position as number) <= priorPosition ||
        (row.applied !== 0 && row.applied !== 1) ||
        typeof row.head_revision !== 'string' ||
        row.head_revision.length === 0 ||
        typeof row.command_json !== 'string' ||
        typeof row.inverse_json !== 'string' ||
        Buffer.byteLength(row.command_json) > MAX_COMMAND_BYTES ||
        Buffer.byteLength(row.inverse_json) > MAX_COMMAND_BYTES
      )
        return false;
      priorPosition = row.position as number;
      if (row.applied === 0) sawRedo = true;
      else if (sawRedo) return false;
      const command: unknown = JSON.parse(row.command_json);
      const inverse: unknown = JSON.parse(row.inverse_json);
      for (const candidate of [command, inverse])
        validateCommandEnvelope({
          projectId: 'history-proof',
          expectedRevision: 'history-proof',
          requestId: 'history-proof',
          actor: { type: 'system', id: 'history-proof' },
          command: candidate as SpikeCommand,
        });
      history.push({
        command: command as SpikeCommand,
        inverse: inverse as SpikeCommand,
        applied: row.applied === 1,
      });
    }
    if (rows[rows.length - 1]!.head_revision !== expectedRevision) return false;
    const original = JSON.parse(oldJson) as ProjectDocumentBundle;
    const snapshot = JSON.parse(newJson) as ProjectDocumentBundle;
    const budget = { remaining: MAX_WORK };
    const delta = difference(original, snapshot, budget);
    const prove = (entries: typeof history, direction: 'undo' | 'redo') => {
      let old = original;
      let next = snapshot;
      for (const entry of entries) {
        const operation = direction === 'undo' ? entry.inverse : entry.command;
        const reverse = direction === 'undo' ? entry.command : entry.inverse;
        const oldResult = projectCommandBundle(old, operation);
        const nextResult = projectCommandBundle(next, operation);
        if (
          difference(oldResult, nextResult, budget) !== delta ||
          canonical(projectCommandBundle(oldResult, reverse), budget) !== canonical(old, budget) ||
          canonical(projectCommandBundle(nextResult, reverse), budget) !== canonical(next, budget)
        )
          return false;
        old = oldResult;
        next = nextResult;
      }
      return true;
    };
    return (
      prove(history.filter((row) => row.applied).reverse(), 'undo') &&
      prove(
        history.filter((row) => !row.applied),
        'redo',
      )
    );
  } catch {
    return false;
  }
}

type Budget = { remaining: number };
function spend(budget: Budget, depth: number): void {
  if (--budget.remaining < 0 || depth > MAX_DEPTH) throw new Error('History proof limit exceeded');
}

function canonical(value: unknown, budget: Budget, depth = 0): string {
  spend(budget, depth);
  if (Array.isArray(value))
    return `[${value.map((item) => canonical(item, budget, depth + 1)).join(',')}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key], budget, depth + 1)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/** Stable, bounded path/value delta; unknown or reordered array identities fail closed. */
function difference(before: unknown, after: unknown, budget: Budget): string {
  const changes: string[] = [];
  const visit = (
    old: unknown,
    next: unknown,
    path: readonly (string | number)[],
    depth: number,
  ): void => {
    spend(budget, depth);
    if (Array.isArray(old) && Array.isArray(next)) {
      if (old.length > 0 || next.length > 0) {
        const oldIds = old.map(arrayIdentity);
        const nextIds = next.map(arrayIdentity);
        if (oldIds.every((id) => id !== undefined) && nextIds.every((id) => id !== undefined)) {
          if (
            old.length !== next.length ||
            new Set(oldIds).size !== oldIds.length ||
            new Set(nextIds).size !== nextIds.length ||
            oldIds.some((id, index) => id !== nextIds[index])
          )
            throw new Error('Ambiguous array identity');
          old.forEach((item, index) => visit(item, next[index], [...path, index], depth + 1));
          return;
        }
      }
      const left = canonical(old, budget, depth + 1);
      const right = canonical(next, budget, depth + 1);
      if (left !== right) changes.push(JSON.stringify([path, 'replace', left, right]));
      return;
    }
    if (isRecord(old) && isRecord(next)) {
      for (const key of [...new Set([...Object.keys(old), ...Object.keys(next)])].sort()) {
        const oldHas = Object.hasOwn(old, key) && old[key] !== undefined;
        const nextHas = Object.hasOwn(next, key) && next[key] !== undefined;
        if (!oldHas && !nextHas) continue;
        if (oldHas && nextHas) visit(old[key], next[key], [...path, key], depth + 1);
        else
          changes.push(
            JSON.stringify([
              [...path, key],
              oldHas ? 'remove' : 'add',
              canonical(oldHas ? old[key] : next[key], budget, depth + 1),
            ]),
          );
      }
      return;
    }
    if (old !== next)
      changes.push(
        JSON.stringify([
          path,
          'replace',
          canonical(old, budget, depth + 1),
          canonical(next, budget, depth + 1),
        ]),
      );
  };
  visit(before, after, [], 0);
  return JSON.stringify(changes);
}

function arrayIdentity(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.id === 'string') return JSON.stringify(['id', value.id]);
  if (typeof value.compositionId === 'string' && typeof value.trackId === 'string')
    return JSON.stringify(['track', value.compositionId, value.trackId]);
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
