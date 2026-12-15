import { describe, expect, it } from 'vitest';
import type { WorkflowGraphV2, WorkflowNodeV2 } from '@joy-media/project-schema';
import { applyGraphCommand, type WorkflowGraphCommand } from './graph-commands.js';

const node = (id: string): WorkflowNodeV2 => ({
  id,
  type: 'transform.trim',
  schemaVersion: 1,
  label: id,
  inputs: [{ id: 'in', label: 'Source', dataType: 'VideoArtifact', required: true }],
  outputs: [{ id: 'out', label: 'Result', dataType: 'VideoArtifact', required: true }],
  config: {},
  executionPolicy: { requiredCapabilities: ['timeline.write'], requiresApproval: false },
});
const edge = { id: 'e', fromNodeId: 'a', fromPortId: 'out', toNodeId: 'b', toPortId: 'in' };
const group = { id: 'g', label: 'Group', nodeIds: ['a'] };
const base: WorkflowGraphV2 = {
  schemaVersion: 1,
  nodes: [node('a'), node('b')],
  edges: [],
  groups: [],
};
const connected = { ...base, edges: [edge] };
const grouped = { ...base, groups: [group] };
const nodeA = (g: WorkflowGraphV2) => g.nodes.find((n) => n.id === 'a');
const cases: {
  command: WorkflowGraphCommand;
  before: WorkflowGraphV2;
  observe: (g: WorkflowGraphV2) => unknown;
  expected: unknown;
}[] = [
  {
    before: base,
    command: { type: 'graph.node.create', payload: { node: node('c') } },
    observe: (g) => g.nodes.map((n) => n.id),
    expected: ['a', 'b', 'c'],
  },
  {
    before: connected,
    command: { type: 'graph.node.delete', payload: { nodeId: 'a' } },
    observe: (g) => [g.nodes.map((n) => n.id), g.edges],
    expected: [['b'], []],
  },
  {
    before: base,
    command: {
      type: 'graph.node.update',
      payload: { nodeId: 'a', label: 'Changed', config: { x: 1 } },
    },
    observe: (g) => [nodeA(g)?.label, nodeA(g)?.config],
    expected: ['Changed', { x: 1 }],
  },
  {
    before: base,
    command: { type: 'graph.node.setStatus', payload: { nodeId: 'a', status: 'stale' } },
    observe: (g) => nodeA(g)?.status,
    expected: 'stale',
  },
  {
    before: base,
    command: {
      type: 'graph.node.bindTime',
      payload: { nodeId: 'a', binding: { type: 'range', startUs: 0, durationUs: 1000 } },
    },
    observe: (g) => nodeA(g)?.binding,
    expected: { type: 'range', startUs: 0, durationUs: 1000 },
  },
  {
    before: base,
    command: {
      type: 'graph.node.assignAgent',
      payload: {
        nodeId: 'a',
        assignment: {
          roleId: 'editor',
          capability: 'timeline.write',
          permissionProfileId: 'limited',
          approvalPolicyId: 'review',
          contextPolicyId: 'project',
        },
      },
    },
    observe: (g) => nodeA(g)?.agentAssignment,
    expected: {
      roleId: 'editor',
      capability: 'timeline.write',
      permissionProfileId: 'limited',
      approvalPolicyId: 'review',
      contextPolicyId: 'project',
    },
  },
  {
    before: base,
    command: {
      type: 'graph.node.setUi',
      payload: { nodeId: 'a', ui: { position: { x: 3, y: 7 }, collapsed: true } },
    },
    observe: (g) => nodeA(g)?.ui,
    expected: { position: { x: 3, y: 7 }, collapsed: true },
  },
  {
    before: base,
    command: { type: 'graph.edge.connect', payload: { edge } },
    observe: (g) => g.edges,
    expected: [edge],
  },
  {
    before: connected,
    command: { type: 'graph.edge.disconnect', payload: { edgeId: 'e' } },
    observe: (g) => g.edges,
    expected: [],
  },
  {
    before: base,
    command: { type: 'graph.restoreNode', payload: { node: node('c'), edges: [] } },
    observe: (g) => g.nodes.map((n) => n.id),
    expected: ['a', 'b', 'c'],
  },
  {
    before: base,
    command: { type: 'graph.group.create', payload: { group } },
    observe: (g) => g.groups,
    expected: [group],
  },
  {
    before: grouped,
    command: { type: 'graph.group.delete', payload: { groupId: 'g' } },
    observe: (g) => g.groups,
    expected: [],
  },
  {
    before: grouped,
    command: { type: 'graph.group.setNodes', payload: { groupId: 'g', nodeIds: ['b'] } },
    observe: (g) => g.groups?.[0]?.nodeIds,
    expected: ['b'],
  },
  {
    before: grouped,
    command: { type: 'graph.group.setLabel', payload: { groupId: 'g', label: 'Renamed' } },
    observe: (g) => g.groups?.[0]?.label,
    expected: 'Renamed',
  },
];
const ordered = (g: WorkflowGraphV2) => ({
  ...g,
  nodes: [...g.nodes].sort((a, b) => a.id.localeCompare(b.id)),
  edges: [...g.edges].sort((a, b) => a.id.localeCompare(b.id)),
});
describe('graph command outcomes and inverses', () => {
  for (const { command, before, observe, expected } of cases) {
    it(command.type, () => {
      const snapshot = structuredClone(before);
      const applied = applyGraphCommand(before, command);
      expect(observe(applied.graph)).toEqual(expected);
      expect(before).toEqual(snapshot);
      const undone = applyGraphCommand(applied.graph, applied.inverse);
      expect(ordered(undone.graph)).toEqual(ordered(before));
      expect(ordered(applyGraphCommand(undone.graph, undone.inverse).graph)).toEqual(
        ordered(applied.graph),
      );
    });
  }
});
