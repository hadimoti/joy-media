import { describe, expect, it, vi } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import {
  BUILT_IN_LOOK_PACKS,
  MAX_LOOK_AUDIO_BAKE_KEYS,
  type LookCompileInput,
  type LookDefinition,
} from '@joy-media/motion-core';
import { canonicalBindingKey, type JoyProjectV1 } from '@joy-media/project-schema';
import * as lookOperations from './look-operations.js';
import { validateBrowserProposal } from './bounded-tool-loop.js';
import { INITIAL_EDITOR_PROJECT } from '../editor-project.js';
import { DEFAULT_AGENT_POLICY } from '../agent-policy-settings.js';
import type { EditorSession } from '../editor-session.js';
import type { JoyAgentTarget } from '../agent-presence.js';
import { createAgentPreviewStore } from '../agent-preview-store.js';
import { PreparedChangeStore, type PreparedChangeAuthority } from './prepared-change-store.js';
import type { CreativeSkillRunScope } from './skill-runner.js';
import { canonicalCompilerCode, stageLookRun, type LookRunDeps } from './look-run-host.js';
import { HostRpcDiagnosticError } from './host-rpc.js';

const REVISION = 'rev-1';
const SCOPE: CreativeSkillRunScope = {
  projectId: INITIAL_EDITOR_PROJECT.id,
  runId: 'look-run-1',
  epoch: 1,
  revision: REVISION,
};

function session(): EditorSession {
  return {
    projectRevisionId: REVISION,
    timelineProject: buildReferenceSpikeProject(),
    visualProject: INITIAL_EDITOR_PROJECT,
  } as unknown as EditorSession;
}

function deps(overrides: { authorityCurrent?: boolean; visual?: JoyProjectV1 } = {}): {
  value: LookRunDeps;
  staged: string[];
  preparedChanges: PreparedChangeStore;
} {
  const liveSession =
    overrides.visual === undefined
      ? session()
      : ({ ...session(), visualProject: overrides.visual } as EditorSession);
  const preparedChanges = new PreparedChangeStore();
  const agentPreviewStore = createAgentPreviewStore();
  const proposalTargetsRef = { current: new Map<string, readonly JoyAgentTarget[]>() };
  const staged: string[] = [];
  return {
    staged,
    preparedChanges,
    value: {
      getSession: () => liveSession,
      latestSessionRef: { current: liveSession },
      preparedChanges,
      agentPreviewStore,
      proposalTargetsRef,
      currentPreparedAuthority: (hostRunId: string): PreparedChangeAuthority =>
        ({
          projectId: liveSession.visualProject.id,
          hostRunId,
          sessionIdentity: liveSession,
          sessionEpoch: 1,
          revision: REVISION,
          policy: DEFAULT_AGENT_POLICY,
        }) as unknown as PreparedChangeAuthority,
      isAuthorityCurrent: () => overrides.authorityCurrent ?? true,
      onStaged: (_scope, id) => staged.push(id),
    },
  };
}

/** A Look whose slots resolve to real objects in INITIAL_EDITOR_PROJECT. */
function lookDefinition(overrides: Partial<LookDefinition> = {}): LookDefinition {
  return {
    schemaVersion: 1,
    id: 'test-look',
    version: 1,
    title: 'Test Look',
    description: 'A test look.',
    slots: [{ id: 'headline', label: 'Headline', ownerKind: 'visual-object', required: true }],
    bindingTargets: [
      {
        bindingId: 'headline-opacity',
        channel: 'keyframe',
        ownerSlotId: 'headline',
        ownerKind: 'visual-object',
        propertyId: 'opacity',
        timeDomain: 'composition',
      },
    ],
    controls: [
      {
        id: 'entrance',
        label: 'Entrance',
        kind: 'enum',
        options: ['fade', 'hold'],
        default: 'fade',
        drives: [
          {
            bindingId: 'headline-opacity',
            byOption: { fade: 0, hold: 1 },
            atFractions: [0, 0.15],
            interpolation: 'eased',
          },
        ],
      },
    ],
    constraints: {
      portrait: { safeMarginPx: 96, maxHeadlineChars: 40, minHoldUs: 500_000 },
      landscape: { safeMarginPx: 64, maxHeadlineChars: 60, minHoldUs: 500_000 },
    },
    provenance: { author: 'JOY', license: 'internal' },
    requiredOperationKinds: ['motion.setKeyframe'],
    requiredFonts: [],
    verification: [],
    ...overrides,
  };
}

function compileInput(overrides: Partial<LookCompileInput> = {}): LookCompileInput {
  return {
    definition: lookDefinition(),
    definitionVersion: 1,
    compositionId: 'root',
    compositionDurationUs: 30_000_000,
    format: 'portrait',
    entityBindings: { headline: 'intro-title' },
    controlValues: { entrance: 'fade' },
    overriddenBindingIds: [],
    resolvedFonts: {},
    ...overrides,
  };
}

describe('stageLookRun', () => {
  it('reads only whitelisted nested compiler codes and fails closed otherwise', () => {
    const diagnostic = (compilerCode?: unknown) =>
      new HostRpcDiagnosticError({
        code: 'JOY_AGENT_RPC_CANONICAL_REJECTED',
        retryable: true,
        ...(compilerCode === undefined ? {} : { facts: { compilerCode: compilerCode as never } }),
      });
    expect(canonicalCompilerCode(diagnostic('LOOK_COMPILE_VERSION_MISMATCH'))).toBe(
      'LOOK_COMPILE_VERSION_MISMATCH',
    );
    expect(canonicalCompilerCode(diagnostic())).toBe('staging-rejected');
    expect(canonicalCompilerCode(diagnostic(42))).toBe('staging-rejected');
    expect(canonicalCompilerCode(diagnostic('PRIVATE_PROVIDER_FAILURE'))).toBe('staging-rejected');
  });

  it('stages a Look plan through the shared validate_proposal handler and returns a change set', async () => {
    const d = deps();
    const result = await stageLookRun(d.value, {
      scope: SCOPE,
      compileInput: compileInput(),
      goal: 'apply Test Look',
    });
    expect(result.kind).toBe('ready-for-approval');
    if (result.kind !== 'ready-for-approval') return;
    expect(result.operationCount).toBeGreaterThan(0);
    expect(d.staged).toContain(result.changeSetId);
    expect(d.preparedChanges.getView(result.changeSetId)).toBeDefined();
  });

  it('blocks on a compile failure without staging anything', async () => {
    const d = deps();
    const result = await stageLookRun(d.value, {
      scope: SCOPE,
      compileInput: compileInput({ definitionVersion: 99 }),
      goal: 'apply',
    });
    expect(result.kind).toBe('blocked');
    if (result.kind !== 'blocked') return;
    expect(result.reason).toBe('compile-failed');
    expect(result.diagnostics.join(' ')).toMatch(/LOOK_COMPILE_VERSION_MISMATCH/);
    expect(d.staged).toEqual([]);
  });

  it('blocks when the run authority is no longer current', async () => {
    const d = deps({ authorityCurrent: false });
    const result = await stageLookRun(d.value, {
      scope: SCOPE,
      compileInput: compileInput(),
      goal: 'apply',
    });
    expect(result.kind).toBe('blocked');
    if (result.kind !== 'blocked') return;
    expect(result.reason).toBe('stale-authority');
    expect(d.staged).toEqual([]);
  });

  it('blocks when a required slot is unbound — no partial stage', async () => {
    const d = deps();
    const result = await stageLookRun(d.value, {
      scope: SCOPE,
      compileInput: compileInput({ entityBindings: {} }),
      goal: 'apply',
    });
    expect(result.kind).toBe('blocked');
    expect(d.staged).toEqual([]);
  });

  it('stages a valid bounded 96-key Look audio bake through the production handler', async () => {
    const d = deps();
    const result = await stageLookRun(d.value, {
      scope: SCOPE,
      goal: 'Apply a bounded dense Look bake',
      compileInput: compileInput({
        audioBakes: [
          {
            bindingId: 'headline-opacity',
            keys: Array.from({ length: 96 }, (_, index) => ({
              timeUs: index * 100_000,
              value: index % 2 ? 0.8 : 0.2,
            })),
          },
        ],
      }),
    });
    expect(result, JSON.stringify(result)).toMatchObject({
      kind: 'ready-for-approval',
      operationCount: 96,
    });
    expect(d.staged).toHaveLength(1);
  });

  it('stages dense reset reconciliation as one atomic preview and keeps the model count budget', async () => {
    const input = compileInput({
      audioBakes: [
        {
          bindingId: 'headline-opacity',
          keys: Array.from({ length: 96 }, (_, index) => ({
            timeUs: index * 100_000,
            value: index % 2 ? 0.8 : 0.2,
          })),
        },
      ],
    });
    const binding = {
      ownerKind: 'visual-object' as const,
      ownerId: 'intro-title',
      propertyId: 'opacity',
      timeDomain: 'composition' as const,
    };
    const key = canonicalBindingKey(binding);
    const old = {
      binding,
      value: {
        kind: 'scalar' as const,
        curve: {
          keyframes: Array.from({ length: 96 }, (_, index) => ({
            timeUs: index * 100_000 + 50_000,
            value: 0.37,
            interpolation: 'linear' as const,
          })),
        },
      },
    };
    const visual: JoyProjectV1 = { ...INITIAL_EDITOR_PROJECT, propertyAnimations: { [key]: old } };
    const d = deps({ visual });
    const plan = lookOperations.prepareLookPlan(input, 'Reset dense bake', {}, visual).plan!;
    expect(plan.operations).toHaveLength(192);
    expect(() =>
      validateBrowserProposal({ summary: plan.summary, operations: plan.operations }),
    ).toThrow();
    const result = await stageLookRun(d.value, {
      scope: SCOPE,
      goal: 'Reset dense bake',
      compileInput: input,
    });
    expect(result.kind).toBe('ready-for-approval');
    expect(d.staged).toHaveLength(1);
    expect(d.value.getSession().visualProject).toEqual(visual);
    if (result.kind !== 'ready-for-approval') return;
    const draft = d.preparedChanges.getPreviewDraft(result.changeSetId)!;
    const value = draft.document.propertyAnimations?.[key]?.value;
    expect(value?.kind).toBe('scalar');
    if (value?.kind === 'scalar')
      expect(value.curve.keyframes.map((frame) => frame.timeUs)).toEqual(
        input.audioBakes![0]!.keys.map((frame) => frame.timeUs),
      );
    for (const pack of BUILT_IN_LOOK_PACKS)
      expect(pack.bindingTargets.length * (2 * MAX_LOOK_AUDIO_BAKE_KEYS + 1)).toBeLessThanOrEqual(
        4096,
      );
  });
  it('refuses an over-cap host bake without staging any operations', async () => {
    const d = deps();
    const result = await stageLookRun(d.value, {
      scope: SCOPE,
      goal: 'Oversized host bake',
      compileInput: compileInput({
        audioBakes: [
          {
            bindingId: 'headline-opacity',
            keys: Array.from({ length: 4097 }, (_, index) => ({
              timeUs: index * 1_000,
              value: index % 2 ? 0.8 : 0.2,
            })),
          },
        ],
      }),
    });
    expect(result.kind).toBe('blocked');
    expect(d.staged).toEqual([]);
  });
  it.each(['kind', 'dependency', 'owner'] as const)(
    'refuses a corrupted compiled %s before staging',
    async (fault) => {
      const d = deps(),
        original = lookOperations.prepareLookPlan;
      const altered = vi.spyOn(lookOperations, 'prepareLookPlan').mockImplementation((...args) => {
        const result = original(...args);
        if (result.plan === undefined) return result;
        return {
          ...result,
          plan: {
            ...result.plan,
            operations: result.plan.operations.map((operation, index) =>
              index !== 0
                ? operation
                : fault === 'kind'
                  ? ({ ...operation, kind: 'unsafe.deleteOriginal' } as never)
                  : fault === 'dependency'
                    ? { ...operation, dependsOn: ['missing-operation'] }
                    : operation.kind === 'motion.setKeyframe'
                      ? {
                          ...operation,
                          binding: { ...operation.binding, ownerId: 'missing-owner' },
                        }
                      : operation,
            ),
          },
        };
      });
      try {
        const result = await stageLookRun(d.value, {
          scope: SCOPE,
          goal: 'Corrupted compiler output',
          compileInput: compileInput(),
        });
        expect(result.kind).toBe('blocked');
        expect(d.staged).toEqual([]);
      } finally {
        altered.mockRestore();
      }
    },
  );
});
