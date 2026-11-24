import { createHash } from 'node:crypto';
import { readSavedProjectHead } from '@joy-media/project-persistence/desktop';
import type { WorkflowPortV2 } from '@joy-media/project-schema';
import type { CliFlags } from '../cli.js';
import { logLine } from '../utils/logger.js';
import {
  CommandFailure,
  emitJson,
  getDefaultSqlitePath,
  reportFailure,
  usageFailure,
} from '../utils/project-loader.js';
import { decodeCursor, encodeCursor } from '../utils/saved-query-cursor.js';

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function portSummary({ id, dataType, required, multiple, accepts }: WorkflowPortV2) {
  return {
    id,
    dataType,
    required,
    ...(multiple === undefined ? {} : { multiple }),
    ...(accepts === undefined ? {} : { accepts }),
  };
}

/** Report the saved graph topology without exposing node config or running any node. */
export function handleSavedGraphCommand(args: readonly string[], flags: CliFlags): number {
  try {
    const projectId = flags.project;
    const limit = flags.limit ?? DEFAULT_LIMIT;
    if (
      args.length !== 1 ||
      args[0] !== 'inspect' ||
      projectId === undefined ||
      !PROJECT_ID.test(projectId) ||
      flags.apply ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_LIMIT
    )
      throw usageFailure(
        'Use graph inspect --project <catalog-id> [--limit <1-200>] [--cursor <token>].',
      );

    const filter = createHash('sha256')
      .update(JSON.stringify(['graph', projectId]))
      .digest('hex');
    const cursor = decodeCursor(flags.cursor, filter);
    const path = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
    let head;
    try {
      head = readSavedProjectHead(path, projectId);
    } catch {
      throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be read.');
    }
    if (head === undefined)
      throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
    if (
      [cursor?.revision, flags.expectedRevision].some(
        (revision) => revision !== undefined && revision !== head.revision,
      )
    ) {
      const message = 'The graph revision changed. Run the query from the first page.';
      if (flags.json)
        emitJson({
          type: 'error',
          code: 'PROJECT_HEAD_STALE',
          currentRevision: head.revision,
          message,
        });
      else logLine(message);
      return 1;
    }
    const graph = head.bundle.graph;
    if (graph === undefined)
      throw new CommandFailure(
        'GRAPH_DOCUMENT_UNAVAILABLE',
        'This project has no saved workflow graph.',
      );

    const byId = (left: { id: string }, right: { id: string }): number =>
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    const rows = [
      ...[...graph.nodes].sort(byId).map(({ id, type, status, inputs, outputs }) => ({
        kind: 'node' as const,
        id,
        type,
        ...(status === undefined ? {} : { status }),
        inputs: inputs.map(portSummary),
        outputs: outputs.map(portSummary),
      })),
      ...[...graph.edges].sort(byId).map(({ id, fromNodeId, fromPortId, toNodeId, toPortId }) => ({
        kind: 'edge' as const,
        id,
        fromNodeId,
        fromPortId,
        toNodeId,
        toPortId,
      })),
    ];
    const offset = cursor?.offset ?? 0;
    if (cursor !== undefined && offset >= rows.length)
      throw usageFailure('The query cursor is invalid.');
    const items = rows.slice(offset, offset + limit);
    const nextOffset = offset + items.length;
    const nextCursor =
      nextOffset < rows.length ? encodeCursor(head.revision, filter, nextOffset) : null;
    if (flags.json)
      emitJson({
        version: 1,
        kind: 'graph-inspect',
        projectId,
        baseRevision: head.revision,
        graphSchemaVersion: graph.schemaVersion,
        items,
        total: rows.length,
        nextCursor,
      });
    else {
      for (const item of items) {
        const q = JSON.stringify;
        if (item.kind === 'node') {
          const ports = (values: typeof item.inputs) =>
            values.map(({ id, dataType }) => `${q(id)}=${q(dataType)}`).join(', ');
          logLine(
            `Node ${q(item.id)} ${q(item.type)} · inputs ${ports(item.inputs) || 'none'} · outputs ${ports(item.outputs) || 'none'}`,
          );
        } else
          logLine(
            `Edge ${q(item.id)} · ${q(item.fromNodeId)} ${q(item.fromPortId)} → ${q(item.toNodeId)} ${q(item.toPortId)}`,
          );
      }
      logLine(`${items.length} of ${rows.length} · revision ${head.revision}`);
      if (nextCursor !== null) logLine(`Next page --cursor ${nextCursor}`);
    }
    return 0;
  } catch (error) {
    return reportFailure(error, flags.json, 'graph');
  }
}
