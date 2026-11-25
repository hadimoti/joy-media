import { buildFirstPartyWorkflows } from '@joy-media/workflow-engine';
import type { FirstPartyWorkflow, JoyWorkflow, WorkflowNode } from '@joy-media/workflow-engine';
import type { CliFlags } from '../cli.js';
import { CommandFailure, emitJson, reportFailure, usageFailure } from '../utils/project-loader.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
export const FIRST_PARTY_WORKFLOW_EXECUTION_LIMITATION =
  'Inspection only: joy-media workflow does not run definitions. The standalone joy-workflow runner remains separate; its built-in library has no JOY Desktop/provider ports, so port-backed nodes may report capability errors and approval nodes wait for supplied human input.';

export interface FirstPartyWorkflowInfo {
  readonly id: string;
  readonly name: string;
  readonly definitionVersion: string;
  readonly formatVersion: number;
  /** Stable topological order for this workflow definition. */
  readonly nodeOrder: readonly string[];
  readonly nodeCount: number;
  readonly topLevelNodeCount: number;
  readonly nodes: readonly {
    readonly id: string;
    readonly category: string;
    readonly type: string;
    readonly deterministic: boolean;
  }[];
  readonly nodeKinds: readonly string[];
  readonly nodeCategories: readonly string[];
  readonly approvalRequirements: readonly {
    readonly workflowId: string;
    readonly nodeId: string;
    readonly kind?: string;
  }[];
  readonly runtimeRequirements: {
    readonly permissions: readonly string[];
    readonly requiresExternalProvider: boolean;
    readonly requiresFinalRender: boolean;
    readonly requiresOutputWrite: boolean;
  };
}

let cachedWorkflows: readonly FirstPartyWorkflow[] | undefined;

function catalog(): readonly FirstPartyWorkflow[] {
  cachedWorkflows ??= buildFirstPartyWorkflows();
  return cachedWorkflows;
}

function nestedWorkflow(value: unknown): JoyWorkflow | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Partial<JoyWorkflow>;
  return Array.isArray(candidate.nodes) && Array.isArray(candidate.permissions)
    ? (candidate as JoyWorkflow)
    : undefined;
}

function summarize(firstParty: FirstPartyWorkflow): FirstPartyWorkflowInfo {
  const { workflow } = firstParty;
  const topLevelById = new Map(workflow.nodes.map((node) => [node.id, node]));
  const orderedNodes = firstParty.order.flatMap((id) => {
    const node = topLevelById.get(id);
    return node === undefined ? [] : [node];
  });
  const allNodes: { workflowId: string; node: WorkflowNode }[] = [];
  const permissions = new Set<string>();
  const walk = (current: JoyWorkflow): void => {
    current.permissions.forEach(({ capability }) => permissions.add(capability));
    for (const node of current.nodes) {
      allNodes.push({ workflowId: current.id, node });
      const nested = nestedWorkflow(node.params.workflow);
      if (nested !== undefined) walk(nested);
    }
  };
  walk(workflow);
  const nodeKinds = [...new Set(allNodes.map(({ node }) => node.type))].sort();
  const nodeCategories = [...new Set(allNodes.map(({ node }) => node.category))].sort();
  const approvalRequirements = allNodes.flatMap(({ workflowId, node }) => {
    if (node.type !== 'decision.approval') return [];
    const kind = node.params.kind;
    return [
      {
        workflowId,
        nodeId: node.id,
        ...(typeof kind === 'string' ? { kind } : {}),
      },
    ];
  });
  const requiredPermissions = [...permissions].sort();
  return {
    id: workflow.id,
    name: workflow.name,
    definitionVersion: workflow.version,
    formatVersion: workflow.formatVersion,
    nodeOrder: firstParty.order,
    nodeCount: allNodes.length,
    topLevelNodeCount: workflow.nodes.length,
    nodes: orderedNodes.map(({ id, category, type, deterministic }) => ({
      id,
      category,
      type,
      deterministic,
    })),
    nodeKinds,
    nodeCategories,
    approvalRequirements,
    runtimeRequirements: {
      permissions: requiredPermissions,
      requiresExternalProvider: requiredPermissions.some((value) => value.startsWith('provider.')),
      requiresFinalRender: requiredPermissions.includes('render.final'),
      requiresOutputWrite: requiredPermissions.includes('output.write'),
    },
  };
}

export function listFirstPartyWorkflowInfo(): readonly FirstPartyWorkflowInfo[] {
  return catalog().map(summarize);
}

export function inspectFirstPartyWorkflowInfo(id: string): FirstPartyWorkflowInfo | undefined {
  const found = catalog().find(({ workflow }) => workflow.id === id);
  return found === undefined ? undefined : summarize(found);
}

export function handleWorkflowCommand(args: readonly string[], flags: CliFlags): number {
  try {
    const [action, id, ...extra] = args;
    if (
      flags.project !== undefined ||
      flags.sqlitePath !== undefined ||
      flags.apply ||
      flags.apiKey !== undefined ||
      flags.provider !== undefined ||
      flags.model !== undefined ||
      flags.baseUrl !== undefined ||
      flags.profile !== undefined ||
      flags.oauth
    ) {
      throw usageFailure('First-party workflow inspection does not use a project or profile.');
    }
    if ((action === undefined || action === 'list') && id === undefined && extra.length === 0) {
      const workflows = listFirstPartyWorkflowInfo();
      if (flags.json) {
        emitJson({
          schemaVersion: 1,
          kind: 'workflow-list',
          scope: 'bundled-first-party',
          workflows: workflows.map(
            ({
              id,
              name,
              definitionVersion,
              formatVersion,
              nodeCount,
              topLevelNodeCount,
              runtimeRequirements,
            }) => ({
              id,
              name,
              definitionVersion,
              formatVersion,
              nodeCount,
              topLevelNodeCount,
              runtimeRequirements,
            }),
          ),
          execution: {
            inspectionOnly: true,
            limitation: FIRST_PARTY_WORKFLOW_EXECUTION_LIMITATION,
          },
        });
      } else {
        for (const workflow of workflows) {
          console.log(
            `${workflow.id} · ${workflow.name} · v${workflow.definitionVersion} · ${workflow.nodeCount} nodes · ${workflow.approvalRequirements.length} approval points`,
          );
        }
        console.log(FIRST_PARTY_WORKFLOW_EXECUTION_LIMITATION);
      }
      return 0;
    }
    if (action !== 'inspect' || id === undefined || extra.length > 0 || !ID.test(id)) {
      throw usageFailure('Use workflow list or workflow inspect <first-party-workflow-id>.');
    }
    const workflow = inspectFirstPartyWorkflowInfo(id);
    if (workflow === undefined) {
      throw new CommandFailure(
        'WORKFLOW_NOT_FOUND',
        'The bundled first-party workflow was not found.',
      );
    }
    if (flags.json) {
      emitJson({
        schemaVersion: 1,
        kind: 'workflow-inspect',
        scope: 'bundled-first-party',
        workflow,
        execution: {
          inspectionOnly: true,
          limitation: FIRST_PARTY_WORKFLOW_EXECUTION_LIMITATION,
        },
      });
    } else {
      console.log(`${workflow.id} · ${workflow.name}`);
      console.log(
        `Definition version ${workflow.definitionVersion} · format ${workflow.formatVersion}`,
      );
      console.log(`Node order: ${workflow.nodeOrder.join(' → ')}`);
      console.log(`Node kinds: ${workflow.nodeKinds.join(', ')}`);
      console.log(
        `Approval points: ${workflow.approvalRequirements.map(({ nodeId, kind }) => `${nodeId}${kind === undefined ? '' : ` (${kind})`}`).join(', ') || 'none'}`,
      );
      console.log(
        `Runtime permissions: ${workflow.runtimeRequirements.permissions.join(', ') || 'none'}`,
      );
      console.log(FIRST_PARTY_WORKFLOW_EXECUTION_LIMITATION);
    }
    return 0;
  } catch (error) {
    return reportFailure(error, flags.json, 'workflow');
  }
}
