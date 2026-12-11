import { describe, expect, it } from 'vitest';
import { PairedEditGrantStore, validatePairedEditRequest } from './paired-edit-guard.js';

const scope = { projectId: 'project-1', bindingId: 'binding-1', sessionId: 'session-1' };
const operation = { kind: 'text.setContent', objectId: 'text-1', content: 'synthetic' };
const plan = {
  version: 1,
  kind: 'prepared-edit',
  projectId: scope.projectId,
  baseRevision: 'rev-1',
  requestKey: 'request-1',
  operation,
  policyDigest: 'joy-media-cli-deterministic-edit-v1',
  operationDigest: 'a'.repeat(64),
};
const request = { version: 1, projectId: scope.projectId, verb: 'apply', plan };

function fixture() {
  let now = 1000;
  let counter = 0;
  const store = new PairedEditGrantStore({
    now: () => now,
    random: () => Buffer.alloc(32, ++counter),
  });
  return {
    store,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('in-memory paired edit grant building block', () => {
  it('issues scoped single-use grants and refuses replay and foreign scope', () => {
    const { store } = fixture();
    const token = store.issue(scope);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(store.consume(token, { ...scope, bindingId: 'other' })).toBe(false);
    expect(store.consume(token, { ...scope, projectId: 'other' })).toBe(false);
    expect(store.consume(token, { ...scope, sessionId: 'other' })).toBe(false);
    expect(store.consume(token, scope)).toBe(true);
    expect(store.consume(token, scope)).toBe(false);
  });

  it('expires at the deadline and revokes on close', () => {
    const { store, advance } = fixture();
    const expired = store.issue(scope);
    advance(60_000);
    expect(store.consume(expired, scope)).toBe(false);
    const revoked = store.issue(scope);
    store.close();
    expect(store.consume(revoked, scope)).toBe(false);
    expect(() => store.issue(scope)).toThrow();
  });

  it('bounds pending grants, rejects collisions and can reclaim expired entries', () => {
    const { store, advance } = fixture();
    for (let i = 0; i < 64; i++) store.issue(scope);
    expect(() => store.issue(scope)).toThrow();
    advance(60_000);
    expect(store.issue(scope)).toBeTruthy();
    const collision = new PairedEditGrantStore({ now: () => 1, random: () => Buffer.alloc(32, 1) });
    collision.issue(scope);
    expect(() => collision.issue(scope)).toThrow();
  });

  it('copies scope and fails closed on invalid randomness or a backwards clock', () => {
    let now = 5;
    const store = new PairedEditGrantStore({ now: () => now, random: () => Buffer.alloc(32, 7) });
    const mutable = { ...scope };
    const token = store.issue(mutable);
    mutable.bindingId = 'different';
    expect(store.consume(token, mutable)).toBe(false);
    now = 4;
    expect(() => store.consume(token, scope)).toThrow('Invalid clock');
    const badRandom = new PairedEditGrantStore({ now: () => 1, random: () => Buffer.alloc(31) });
    expect(() => badRandom.issue(scope)).toThrow('Invalid randomness');
  });
});

describe('paired edit request validation', () => {
  const validate = (value: unknown) => validatePairedEditRequest(JSON.stringify(value), scope);
  it('accepts only bounded prepare, apply and undo shapes for allowed edits', () => {
    expect(validate({ version: 1, projectId: scope.projectId, verb: 'prepare', operation })).toBe(
      true,
    );
    expect(validate(request)).toBe(true);
    expect(validate({ ...request, verb: 'undo' })).toBe(true);
    const title = {
      kind: 'text.insertTemplate',
      templateId: 'title',
      content: 'Hi',
      startUs: 0,
      durationUs: 1000000,
      placementPreset: 'center',
    };
    expect(validate({ ...request, plan: { ...plan, operation: title } })).toBe(true);
  });

  it('rejects foreign, malformed, oversized and non-allowlisted requests', () => {
    expect(validate({ ...request, projectId: 'other' })).toBe(false);
    expect(validate({ ...request, version: 2 })).toBe(false);
    expect(validate({ ...request, verb: 'shutdown' })).toBe(false);
    expect(validate({ ...request, path: 'outside' })).toBe(false);
    expect(validate({ ...request, plan: { ...plan, projectId: 'other' } })).toBe(false);
    expect(
      validate({ ...request, plan: { ...plan, operation: { ...operation, path: 'outside' } } }),
    ).toBe(false);
    expect(
      validate({ ...request, plan: { ...plan, operation: { kind: 'media.replaceAsset' } } }),
    ).toBe(false);
    expect(validate({ ...request, plan: { ...plan, operationDigest: 'bad' } })).toBe(false);
    expect(validate({ ...request, plan: { ...plan, policyDigest: 'unexpected' } })).toBe(false);
    expect(
      validate({
        ...request,
        plan: {
          ...plan,
          operation: {
            kind: 'text.insertTemplate',
            templateId: 'title',
            content: 'x',
            startUs: -1,
            durationUs: 1,
            placementPreset: 'center',
          },
        },
      }),
    ).toBe(false);
    expect(
      validate({
        ...request,
        plan: { ...plan, operation: { ...operation, content: 'x'.repeat(70_000) } },
      }),
    ).toBe(false);
    expect(validatePairedEditRequest('{', scope)).toBe(false);
  });
});
