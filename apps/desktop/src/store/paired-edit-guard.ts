import { createHash, randomBytes } from 'node:crypto';

// This is an in-memory building block only: it provides no transport or peer authentication.
export interface PairedEditScope {
  readonly projectId: string;
  readonly bindingId: string;
  readonly sessionId: string;
}

const MAX_PENDING = 64;
const MAX_ISSUED = 1024;
const LIFETIME_MS = 60_000;
const MAX_FRAME_BYTES = 64 * 1024;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;

function validId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value);
}

function validScope(scope: PairedEditScope): boolean {
  return validId(scope.projectId) && validId(scope.bindingId) && validId(scope.sessionId);
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token, 'ascii').digest('hex');
}

export class PairedEditGrantStore {
  private readonly pending = new Map<string, { scope: PairedEditScope; expires: number }>();
  private readonly seen = new Set<string>();
  private readonly now: () => number;
  private readonly random: () => Uint8Array;
  private lastTime = 0;
  private closed = false;

  constructor(dependencies: { now?: () => number; random?: () => Uint8Array } = {}) {
    this.now = dependencies.now ?? Date.now;
    this.random = dependencies.random ?? (() => randomBytes(32));
  }

  private time(): number {
    const current = this.now();
    if (!Number.isSafeInteger(current) || current < this.lastTime) throw new Error('Invalid clock');
    this.lastTime = current;
    return current;
  }

  issue(scope: PairedEditScope): string {
    if (this.closed || !validScope(scope)) throw new Error('Grant unavailable');
    const current = this.time();
    for (const [hash, grant] of this.pending) {
      if (current >= grant.expires) this.pending.delete(hash);
    }
    if (
      this.pending.size >= MAX_PENDING ||
      this.seen.size >= MAX_ISSUED ||
      current > Number.MAX_SAFE_INTEGER - LIFETIME_MS
    )
      throw new Error('Grant unavailable');
    const bytes = this.random();
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 32)
      throw new Error('Invalid randomness');
    const token = Buffer.from(bytes).toString('base64url');
    const hash = tokenHash(token);
    if (this.seen.has(hash)) throw new Error('Grant unavailable');
    this.seen.add(hash);
    this.pending.set(hash, { scope: { ...scope }, expires: current + LIFETIME_MS });
    return token;
  }

  consume(token: unknown, scope: PairedEditScope): boolean {
    if (
      this.closed ||
      !validScope(scope) ||
      typeof token !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/u.test(token)
    )
      return false;
    const current = this.time();
    const hash = tokenHash(token);
    const grant = this.pending.get(hash);
    if (!grant) return false;
    if (current >= grant.expires) {
      this.pending.delete(hash);
      return false;
    }
    if (
      grant.scope.projectId !== scope.projectId ||
      grant.scope.bindingId !== scope.bindingId ||
      grant.scope.sessionId !== scope.sessionId
    )
      return false;
    this.pending.delete(hash);
    return true;
  }

  close(): void {
    this.closed = true;
    this.pending.clear();
    this.seen.clear();
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function operationValid(value: unknown): boolean {
  if (!record(value) || typeof value.content !== 'string' || value.content.length > 16_384)
    return false;
  if (value.kind === 'text.setContent') {
    return exact(value, ['kind', 'objectId', 'content']) && validId(value.objectId);
  }
  if (value.kind === 'text.insertTemplate') {
    return (
      exact(value, ['kind', 'templateId', 'content', 'startUs', 'durationUs', 'placementPreset']) &&
      validId(value.templateId) &&
      Number.isSafeInteger(value.startUs) &&
      (value.startUs as number) >= 0 &&
      Number.isSafeInteger(value.durationUs) &&
      (value.durationUs as number) > 0 &&
      ['center', 'top', 'bottom', 'lower-third'].includes(value.placementPreset as string)
    );
  }
  return false;
}

/** Shape and size validation only; the edit core must independently verify the plan and digest. */
export function validatePairedEditRequest(frame: string, scope: PairedEditScope): boolean {
  if (
    typeof frame !== 'string' ||
    !validScope(scope) ||
    Buffer.byteLength(frame, 'utf8') > MAX_FRAME_BYTES
  )
    return false;
  let value: unknown;
  try {
    value = JSON.parse(frame) as unknown;
  } catch {
    return false;
  }
  if (!record(value) || value.version !== 1 || value.projectId !== scope.projectId) return false;
  if (value.verb === 'track-color') {
    return (
      exact(value, [
        'version',
        'projectId',
        'verb',
        'expectedRevision',
        'requestId',
        'compositionId',
        'trackId',
        'color',
      ]) &&
      validId(value.expectedRevision) &&
      validId(value.requestId) &&
      validId(value.compositionId) &&
      validId(value.trackId) &&
      typeof value.color === 'string' &&
      [
        'default',
        'violet',
        'iris',
        'caribbean',
        'lavender',
        'cerulean',
        'forest',
        'rose',
        'mango',
      ].includes(value.color)
    );
  }
  if (value.verb === 'prepare') {
    return (
      exact(value, ['version', 'projectId', 'verb', 'operation']) && operationValid(value.operation)
    );
  }
  if (
    (value.verb !== 'apply' && value.verb !== 'undo') ||
    !exact(value, ['version', 'projectId', 'verb', 'plan']) ||
    !record(value.plan)
  )
    return false;
  const plan = value.plan;
  return (
    exact(plan, [
      'version',
      'kind',
      'projectId',
      'baseRevision',
      'requestKey',
      'operation',
      'policyDigest',
      'operationDigest',
    ]) &&
    plan.version === 1 &&
    plan.kind === 'prepared-edit' &&
    plan.projectId === scope.projectId &&
    validId(plan.baseRevision) &&
    validId(plan.requestKey) &&
    operationValid(plan.operation) &&
    plan.policyDigest === 'joy-media-cli-deterministic-edit-v1' &&
    typeof plan.operationDigest === 'string' &&
    digestPattern.test(plan.operationDigest)
  );
}
