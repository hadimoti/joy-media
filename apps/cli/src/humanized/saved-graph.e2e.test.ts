import { readdirSync, writeFileSync } from 'node:fs';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  type WorkflowNodeV2,
} from '@joy-media/project-schema';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSandbox, type Sandbox } from './harness.js';

const projectId = 'saved-graph-check';

function node(id: string, dataType = 'VideoArtifact'): WorkflowNodeV2 {
  return {
    id,
    type: 'transform.trim',
    schemaVersion: 1,
    label: id,
    inputs: [{ id: 'in', label: 'Source', dataType, required: true }],
    outputs: [{ id: 'out', label: 'Result', dataType, required: true }],
    config: { archivedText: 'fixture-private-prompt-sentinel' },
    executionPolicy: { requiredCapabilities: ['timeline.write'], requiresApproval: false },
  };
}

describe('saved workflow graph through the real CLI', () => {
  let sandbox: Sandbox;
  beforeEach(() => {
    sandbox = createSandbox('saved-graph');
  });
  afterEach(() => sandbox.cleanup());

  it('queries the scoped topology, connects through review and restores the whole bundle', async () => {
    const sqlitePath = sandbox.path('isolated graph.sqlite3');
    const documents = createEmptyEditorProject({
      projectId,
      title: 'Synthetic graph',
      width: 640,
      height: 360,
      fps: 30,
      now: '2026-11-24T00:00:00.000Z',
    });
    const store = new SqliteProjectHeadStore(sqlitePath);
    try {
      const original = store.commit({
        projectId,
        requestKey: 'seed-recorded-topology',
        expectedRevision: null,
        policyDigest: 'fixture',
        operationDigest: 'seed-recorded-topology',
        bundle: {
          ...documents,
          lookInstances: emptyLookInstancesDocument(projectId),
          graph: {
            schemaVersion: 1,
            nodes: [node('source'), node('video-target'), node('audio-target', 'AudioArtifact')],
            edges: [],
          },
        },
      });
      const before = store.readHead(projectId)!;
      const scope = ['--project', projectId, '--sqlite-path', sqlitePath, '--format=json'];
      const run = (args: string[]) => sandbox.run([...args, ...scope]);
      const first = await run(['graph', 'inspect', '--limit', '2']);
      expect(first.code, first.all).toBe(0);
      expect(first.stdout).not.toContain('fixture-private-prompt-sentinel');
      const page = first.json<{
        result: {
          nextCursor: string;
          items: { id: string }[];
          total: number;
          baseRevision: string;
        };
      }>().result;
      expect(page.items.map(({ id }) => id)).toEqual(['audio-target', 'source']);
      expect(page.baseRevision).toBe(original.resultingRevision);
      expect(page.total).toBe(3);
      const second = await run(['graph', 'inspect', '--cursor', page.nextCursor]);
      expect(second.json()).toMatchObject({
        result: { items: [{ id: 'video-target' }], nextCursor: null },
      });
      const invalid = await run([
        'edit',
        'prepare',
        'graph.edge.connect',
        'source',
        'out',
        'audio-target',
        'in',
      ]);
      expect(invalid.code, invalid.all).toBe(2);
      expect(invalid.json()).toMatchObject({ error: { code: 'GRAPH_PORT_TYPE_MISMATCH' } });
      const prepared = await run([
        'edit',
        'prepare',
        'graph.edge.connect',
        'source',
        'out',
        'video-target',
        'in',
        '--expected-revision',
        before.revision,
      ]);
      expect(prepared.code, prepared.all).toBe(0);
      expect(store.readHead(projectId)).toEqual(before);
      const plan = prepared.json<{ result: Record<string, unknown> }>().result;
      const planFile = sandbox.path('reviewed graph edge.json');
      const operation = plan.operation as { edge: Record<string, unknown> };
      for (const tampered of [
        { ...operation, unrecognizedApproval: true },
        { ...operation, edge: { ...operation.edge, unrecognizedEndpoint: 'third-node' } },
      ]) {
        writeFileSync(planFile, JSON.stringify({ ...plan, operation: tampered }));
        const refused = await run([
          'edit',
          'apply',
          planFile,
          '--apply',
          '--expected-revision',
          before.revision,
        ]);
        expect(refused.json()).toMatchObject({ error: { code: 'EDIT_PLAN_INVALID' } });
        expect(store.readHead(projectId)).toEqual(before);
      }
      writeFileSync(planFile, JSON.stringify(plan));
      const denied = await run(['edit', 'apply', planFile, '--expected-revision', before.revision]);
      expect(denied.json()).toMatchObject({ error: { code: 'APPROVAL_REQUIRED' } });
      const apply = ['edit', 'apply', planFile, '--apply', '--expected-revision', before.revision];
      const applied = await run(apply);
      expect(applied.code, applied.all).toBe(0);
      expect((await run(apply)).json()).toMatchObject({
        result: applied.json<{ result: object }>().result,
      });
      const updated = store.readHead(projectId)!;
      expect(updated.bundle.graph?.edges).toEqual([
        expect.objectContaining({
          fromNodeId: 'source',
          fromPortId: 'out',
          toNodeId: 'video-target',
          toPortId: 'in',
        }),
      ]);
      expect({ ...updated.bundle, graph: before.bundle.graph }).toEqual(before.bundle);
      const stale = await run(['graph', 'inspect', '--cursor', page.nextCursor]);
      expect(stale.json()).toMatchObject({
        error: { code: 'STALE_REVISION', currentRevision: updated.revision },
      });
      const cycle = await run([
        'edit',
        'prepare',
        'graph.edge.connect',
        'video-target',
        'out',
        'source',
        'in',
      ]);
      expect(cycle.json()).toMatchObject({ error: { code: 'GRAPH_COMMAND_RESULT_INVALID' } });
      expect(store.readHead(projectId)).toEqual(updated);
      const undo = await run([
        'edit',
        'undo',
        planFile,
        '--apply',
        '--expected-revision',
        updated.revision,
      ]);
      expect(undo.code, undo.all).toBe(0);
      expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
    } finally {
      store.close();
    }
  });

  it('rejects a graph query without an explicit project before provisioning a profile', async () => {
    const before = readdirSync(sandbox.home);
    const result = await sandbox.run(['graph', 'inspect', '--format=json']);
    expect(result.code, result.all).toBe(2);
    expect(result.json()).toMatchObject({ error: { code: 'USAGE' } });
    expect(readdirSync(sandbox.home)).toEqual(before);
  });
});
