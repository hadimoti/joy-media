import { describe, expect, it } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from '../editor-project.js';
import {
  compileJoyCodeCompoundDraft,
  type JoyCodeCompoundDraft,
} from '../joy-code-compound-compiler.js';
import { DEFAULT_AGENT_POLICY } from '../agent-policy-settings.js';
import { PreparedChangeStore, type PreparedChangeAuthority } from './prepared-change-store.js';

const preparedSessionIdentity = Object.freeze({});

function authority(overrides: Partial<PreparedChangeAuthority> = {}): PreparedChangeAuthority {
  return {
    projectId: 'prepared-change-project',
    hostRunId: 'prepared-change-host-run',
    sessionIdentity: preparedSessionIdentity,
    sessionEpoch: 1,
    revision: 'prepared-change-revision',
    policy: DEFAULT_AGENT_POLICY,
    ...overrides,
  };
}

function compileDraft(content = 'Original prepared title'): JoyCodeCompoundDraft {
  const result = compileJoyCodeCompoundDraft({
    planId: 'prepared-change-plan',
    baseRevision: authority().revision,
    timeline: buildReferenceSpikeProject(),
    visualProject: INITIAL_EDITOR_PROJECT,
    registeredAssetIds: [],
    operations: [
      {
        id: 'title',
        dependsOn: [],
        kind: 'text.insertTemplate',
        templateId: 'clean-title',
        content,
        startUs: 0,
        durationUs: 1_000_000,
        placementPreset: 'center',
      },
    ],
  });
  if (!result.ok) throw new Error(`Fixture did not compile: ${result.error.code}`);
  return result;
}

type MutableDraft = {
  document: { visualObjects: Record<string, { text?: string }> };
  groups: Array<{ summary: string; affectedIds: string[] }>;
  warnings: string[];
};

type MutableView = {
  groups: Array<{ summary: string; affectedIds: string[] }>;
  warnings: string[];
};

function attemptMutation(callback: () => void): void {
  try {
    callback();
  } catch {
    // A frozen defensive copy is valid; a detached mutable clone is also valid.
  }
}

describe('PreparedChangeStore', () => {
  it('isolates the prepared execution payload from source, preview, and resolved-copy mutation', () => {
    const store = new PreparedChangeStore();
    const draft = compileDraft();
    const currentAuthority = authority();
    const titleId = 'text-clean-title-prepared-change-plan-0';
    const expectedDigest = draft.operationDigest;
    const expectedSummary = draft.groups[0]?.summary;
    const prepared = store.prepare(draft, currentAuthority);

    attemptMutation(() => {
      const mutable = draft as unknown as MutableDraft;
      mutable.document.visualObjects[titleId]!.text = 'Mutated source title';
      mutable.groups[0]!.summary = 'Mutated source summary';
      mutable.warnings.push('Mutated source warning');
    });

    expect(prepared).not.toHaveProperty('document');
    expect(prepared).not.toHaveProperty('timeline');
    attemptMutation(() => {
      const mutable = prepared as unknown as MutableView;
      mutable.groups[0]!.summary = 'Forged display summary';
      mutable.warnings.push('Forged display warning');
    });
    const preview = store.getPreviewDraft(prepared.changeSetId);
    expect(preview).toBeDefined();
    if (preview === undefined) return;
    attemptMutation(() => {
      const mutable = preview as unknown as MutableDraft;
      mutable.document.visualObjects[titleId]!.text = 'Forged preview title';
      mutable.groups[0]!.summary = 'Forged preview summary';
      mutable.warnings.push('Forged preview warning');
    });

    const approval = store.approve(prepared.changeSetId, currentAuthority);
    const resolved = store.resolveApproved(approval, currentAuthority);
    expect(resolved.draft.operationDigest).toBe(expectedDigest);
    expect(resolved.draft.document.visualObjects[titleId]?.text).toBe('Original prepared title');
    expect(resolved.draft.groups[0]?.summary).toBe(expectedSummary);
    expect(resolved.draft.warnings).toEqual([]);

    attemptMutation(() => {
      const mutable = resolved.draft as unknown as MutableDraft;
      mutable.document.visualObjects[titleId]!.text = 'Mutated resolved title';
      mutable.groups[0]!.summary = 'Mutated resolved summary';
    });
    const resolvedAgain = store.resolveApproved(approval, currentAuthority);
    expect(resolvedAgain.draft.document.visualObjects[titleId]?.text).toBe(
      'Original prepared title',
    );
    expect(resolvedAgain.draft.groups[0]?.summary).toBe(expectedSummary);
  });

  it('checks the captured policy without issuing authority or mutating the prepared change', () => {
    const issuedKinds: string[] = [];
    const store = new PreparedChangeStore({
      idFactory: (kind) => {
        issuedKinds.push(kind);
        return kind + '-' + issuedKinds.length;
      },
    });
    const policy = {
      ...DEFAULT_AGENT_POLICY,
      allowedCapabilities: [...DEFAULT_AGENT_POLICY.allowedCapabilities],
    };
    const prepared = store.prepare(compileDraft(), authority({ policy }));
    expect(store.matchesPolicy(prepared.changeSetId, policy)).toBe(true);
    expect(
      store.matchesPolicy(prepared.changeSetId, {
        ...policy,
        allowedCapabilities: [...policy.allowedCapabilities].reverse(),
      }),
    ).toBe(true);

    policy.allowedCapabilities = policy.allowedCapabilities.filter(
      (capability) => capability !== 'timeline.write',
    );
    expect(store.matchesPolicy(prepared.changeSetId, policy)).toBe(false);
    expect(store.matchesPolicy(prepared.changeSetId, DEFAULT_AGENT_POLICY)).toBe(true);
    expect(store.matchesPolicy('missing-change', DEFAULT_AGENT_POLICY)).toBe(false);
    expect(store.getView(prepared.changeSetId)).toEqual(prepared);
    expect(issuedKinds).toEqual(['change-set']);
    expect(() =>
      store.resolveApproved({ approvalId: 'not-issued-by-a-policy-check' }, authority()),
    ).toThrow('JOY_CODE_APPROVAL_HANDLE_INVALID');
  });

  it('keeps revoked authority dead after policy restoration while a fresh change remains usable', () => {
    const store = new PreparedChangeStore();
    const currentAuthority = authority();
    const previous = store.prepare(compileDraft('Previous change'), currentAuthority);
    const previousApproval = store.approve(previous.changeSetId, currentAuthority);
    const changedPolicy = {
      ...DEFAULT_AGENT_POLICY,
      allowedCapabilities: DEFAULT_AGENT_POLICY.allowedCapabilities.filter(
        (capability) => capability !== 'timeline.write',
      ),
    };
    expect(store.matchesPolicy(previous.changeSetId, changedPolicy)).toBe(false);
    store.revoke(previous.changeSetId);

    const freshAuthority = authority({ hostRunId: 'fresh-host-run' });
    const fresh = store.prepare(compileDraft('Fresh change'), freshAuthority);
    expect(store.matchesPolicy(previous.changeSetId, DEFAULT_AGENT_POLICY)).toBe(false);
    expect(() => store.resolveApproved(previousApproval, currentAuthority)).toThrow(
      'JOY_CODE_APPROVAL_HANDLE_INVALID',
    );
    expect(store.matchesPolicy(fresh.changeSetId, DEFAULT_AGENT_POLICY)).toBe(true);
    const freshApproval = store.approve(fresh.changeSetId, freshAuthority);
    expect(store.resolveApproved(freshApproval, freshAuthority).view.changeSetId).toBe(
      fresh.changeSetId,
    );
  });

  it('rejects a forged approval handle and a revoked prepared change', () => {
    const store = new PreparedChangeStore();
    const currentAuthority = authority();
    const prepared = store.prepare(compileDraft(), currentAuthority);
    const approval = store.approve(prepared.changeSetId, currentAuthority);
    const forged = {
      changeSetId: prepared.changeSetId,
      approvalToken: 'forged-approval-token',
    } as unknown as typeof approval;

    expect(() => store.resolveApproved(forged, currentAuthority)).toThrow();
    expect(store.resolveApproved(approval, currentAuthority).draft.operationDigest).toMatch(
      /^[a-f0-9]{64}$/,
    );

    store.revoke(prepared.changeSetId);
    expect(store.getPreviewDraft(prepared.changeSetId)).toBeUndefined();
    expect(() => store.resolveApproved(approval, currentAuthority)).toThrow();
  });

  it('does not expose an approved replay view to a different session authority', () => {
    const store = new PreparedChangeStore();
    const currentAuthority = authority();
    const prepared = store.prepare(compileDraft(), currentAuthority);
    const approval = store.approve(prepared.changeSetId, currentAuthority);

    expect(() =>
      store.getApprovedView(approval, {
        ...currentAuthority,
        sessionIdentity: Object.freeze({}),
      }),
    ).toThrow('JOY_CODE_PREPARED_CHANGE_STALE_SESSION');
  });

  it('uses one host-derived durable execution identity for conflicting payloads in a run', () => {
    const store = new PreparedChangeStore();
    const currentAuthority = authority();
    const first = store.prepare(compileDraft('First authority'), currentAuthority);
    const conflicting = store.prepare(compileDraft('Different authority'), currentAuthority);

    expect(first.operationDigest).not.toBe(conflicting.operationDigest);
    expect(first.executionId).toBe(conflicting.executionId);
    expect(first.bindingDigest).not.toBe(conflicting.bindingDigest);
  });

  it('uses the host run identity rather than a model plan ID for execution authority', () => {
    const store = new PreparedChangeStore();
    const first = store.prepare(
      compileDraft('First host run'),
      authority({ hostRunId: 'run-one' }),
    );
    const second = store.prepare(
      compileDraft('Second host run'),
      authority({ hostRunId: 'run-two' }),
    );

    expect(first.planId).toBe(second.planId);
    expect(first.executionId).not.toBe(second.executionId);
  });

  it.each([
    ['project', authority({ projectId: 'other-project' })],
    ['host run', authority({ hostRunId: 'other-host-run' })],
    ['session', authority({ sessionIdentity: Object.freeze({}) })],
    ['revision', authority({ revision: 'newer-revision' })],
    ['policy', authority({ policy: { ...DEFAULT_AGENT_POLICY, maxCostPerRunUsd: 11 } })],
  ] as const)('invalidates approval when the %s binding changes', (_binding, changedContext) => {
    const store = new PreparedChangeStore();
    const currentAuthority = authority();
    const prepared = store.prepare(compileDraft(), currentAuthority);
    const approval = store.approve(prepared.changeSetId, currentAuthority);

    expect(() => store.resolveApproved(approval, changedContext)).toThrow();
  });

  it('expires ordinary prepared edits on the independent approval wall clock with JOY_AGENT_APPROVAL_EXPIRED', () => {
    let clock = 10_000;
    const store = new PreparedChangeStore({
      approvalTimeoutMs: 300_000,
      now: () => clock,
    });
    const currentAuthority = authority();
    const prepared = store.prepare(compileDraft('Expiring local edit'), currentAuthority);

    expect(prepared.expiresAt).toBe(310_000);
    expect(store.requiresPublication(prepared.changeSetId)).toBe(false);
    expect(store.isExpired(prepared.changeSetId)).toBe(false);

    // Still valid 1 ms before expiry
    clock = 309_999;
    expect(store.isExpired(prepared.changeSetId)).toBe(false);
    const approval = store.approve(prepared.changeSetId, currentAuthority);
    expect(store.getApprovedView(approval, currentAuthority).changeSetId).toBe(
      prepared.changeSetId,
    );

    // At expiry, both getApprovedView and resolveApproved fail closed with JOY_AGENT_APPROVAL_EXPIRED and revoke
    clock = 310_000;
    expect(store.isExpired(prepared.changeSetId)).toBe(true);
    expect(() => store.resolveApproved(approval, currentAuthority)).toThrow(
      'JOY_AGENT_APPROVAL_EXPIRED',
    );
    expect(store.getView(prepared.changeSetId)).toBeUndefined();
    expect(store.getPreviewDraft(prepared.changeSetId)).toBeUndefined();
  });

  it('rejects late approval of an ordinary prepared edit after approvalTimeoutMs elapses', () => {
    let clock = 50_000;
    const store = new PreparedChangeStore({
      approvalTimeoutMs: 5_000,
      now: () => clock,
    });
    const currentAuthority = authority();
    const prepared = store.prepare(compileDraft('Timed out before approve'), currentAuthority);

    clock = 55_000;
    expect(() => store.approve(prepared.changeSetId, currentAuthority)).toThrow(
      'JOY_AGENT_APPROVAL_EXPIRED',
    );
    expect(store.getView(prepared.changeSetId)).toBeUndefined();
  });
});
