const channel = 'desktop.media.project.folder.paired-title';
const revision = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
// Matches SAFE_ID in project-persistence's prepared-track-color validator.
const planId = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/u;

export type PairedTitleInput =
  | { verb: 'prepare'; title: string }
  | { verb: 'apply' | 'undo' }
  | { verb: 'track-color'; compositionId: string; trackId: string; color: string };
export type PairedTitleStatus =
  { kind: 'prepared'; revision: string; title: string } | { kind: 'applied'; revision: string };

type Bridge = {
  channels?: readonly string[];
  invoke(channel: string, payload: unknown): Promise<unknown>;
};

type Reply =
  | { kind: 'applied'; revision: string }
  | { kind: 'undone'; revision: string }
  | { kind: 'prepared' | 'stale' | 'unknown' | 'rejected' | 'unavailable' | 'cancelled' | 'busy' };

export function getPairedTitleBridge(): Bridge | undefined {
  const bridge = window.joyDesktop;
  return window.location.origin === 'joy-media-app://renderer' &&
    bridge?.channels?.includes(channel)
    ? bridge
    : undefined;
}

export async function invokePairedTitle(
  bridge: Bridge,
  projectId: string,
  expectedRevision: string,
  input: PairedTitleInput,
): Promise<Reply> {
  const indeterminate = { kind: input.verb === 'prepare' ? 'unavailable' : 'unknown' } as const;
  try {
    const response: unknown = await bridge.invoke(channel, {
      version: 1,
      projectId,
      expectedRevision,
      ...input,
    });
    if (typeof response !== 'object' || response === null) return indeterminate;
    const value = response as { kind?: unknown; revision?: unknown };
    switch (value.kind) {
      case 'prepared':
        return input.verb === 'prepare' ? { kind: 'prepared' } : indeterminate;
      case 'applied':
      case 'undone':
        if (
          (value.kind === 'applied'
            ? input.verb === 'apply' || input.verb === 'track-color'
            : input.verb === 'undo') &&
          typeof value.revision === 'string' &&
          revision.test(value.revision) &&
          value.revision !== expectedRevision
        )
          return { kind: value.kind, revision: value.revision };
        return indeterminate;
      case 'stale':
      case 'unknown':
      case 'rejected':
      case 'unavailable':
      case 'cancelled':
      case 'busy':
        return { kind: value.kind };
      case 'invalid-request':
        return { kind: 'rejected' };
    }
  } catch {
    // Once a mutating IPC has started, a missing reply cannot prove it failed.
  }
  return indeterminate;
}

export type PreparedPlanReply =
  | {
      kind: 'applied';
      revision: string;
      plan: { digest: string; compositionId: string; trackId: string; color: string };
    }
  | { kind: 'already-applied' | 'receipt-unattributed'; revision: string }
  | { kind: 'applied-head-moved'; revision: string; appliedRevision: string }
  | {
      kind: 'rejected';
      reason:
        | 'invalid-plan'
        | 'too-large'
        | 'not-a-file'
        | 'unreadable'
        | 'wrong-project'
        | 'operation-rejected'
        | 'unsafe-path'
        | 'request-conflict'
        | 'request-retired'
        | 'project-trashed'
        | 'project-changed';
    }
  | { kind: 'cancelled' | 'stale' | 'busy' | 'unavailable' | 'unknown' | 'remount-required' };

export async function invokePreparedPlanImport(
  bridge: Bridge,
  projectId: string,
  mountId: string,
  expectedRevision: string,
): Promise<PreparedPlanReply> {
  const unknown = { kind: 'unknown' } as const;
  const exact = (value: object, keys: string[]) => {
    const actual = Object.keys(value);
    return actual.length === keys.length && keys.every((key) => actual.includes(key));
  };
  const identity = (value: unknown): value is string =>
    typeof value === 'string' && revision.test(value);
  try {
    const response = await bridge.invoke(channel, {
      version: 1,
      verb: 'prepared-plan',
      projectId,
      mountId,
      expectedRevision,
    });
    if (typeof response !== 'object' || response === null || Array.isArray(response))
      return unknown;
    const value = response as Record<string, unknown>;
    if (value.kind === 'applied') {
      const plan = value.plan;
      if (
        !exact(value, ['kind', 'revision', 'plan']) ||
        !identity(value.revision) ||
        value.revision === expectedRevision ||
        typeof plan !== 'object' ||
        plan === null ||
        Array.isArray(plan)
      )
        return unknown;
      const fields = plan as Record<string, unknown>;
      if (
        !exact(fields, ['digest', 'compositionId', 'trackId', 'color']) ||
        typeof fields.digest !== 'string' ||
        !/^[0-9a-f]{64}$/u.test(fields.digest) ||
        typeof fields.compositionId !== 'string' ||
        !planId.test(fields.compositionId) ||
        typeof fields.trackId !== 'string' ||
        !planId.test(fields.trackId) ||
        typeof fields.color !== 'string' ||
        ![
          'violet',
          'iris',
          'caribbean',
          'lavender',
          'cerulean',
          'forest',
          'rose',
          'mango',
          'default',
        ].includes(fields.color)
      )
        return unknown;
      return {
        kind: 'applied',
        revision: value.revision,
        plan: {
          digest: fields.digest,
          compositionId: fields.compositionId,
          trackId: fields.trackId,
          color: fields.color,
        },
      };
    }
    if (value.kind === 'applied-head-moved') {
      return exact(value, ['kind', 'revision', 'appliedRevision']) &&
        identity(value.revision) &&
        identity(value.appliedRevision)
        ? { kind: value.kind, revision: value.revision, appliedRevision: value.appliedRevision }
        : unknown;
    }
    if (value.kind === 'already-applied' || value.kind === 'receipt-unattributed') {
      return exact(value, ['kind', 'revision']) && identity(value.revision)
        ? { kind: value.kind, revision: value.revision }
        : unknown;
    }
    if (value.kind === 'rejected') {
      const reasons = [
        'invalid-plan',
        'too-large',
        'not-a-file',
        'unreadable',
        'wrong-project',
        'operation-rejected',
        'unsafe-path',
        'request-conflict',
        'request-retired',
        'project-trashed',
        'project-changed',
      ] as const;
      return exact(value, ['kind', 'reason']) &&
        typeof value.reason === 'string' &&
        reasons.some((reason) => reason === value.reason)
        ? { kind: 'rejected', reason: value.reason as (typeof reasons)[number] }
        : unknown;
    }
    if (!exact(value, ['kind'])) return unknown;
    switch (value.kind) {
      case 'cancelled':
      case 'stale':
      case 'busy':
      case 'unavailable':
      case 'unknown':
      case 'remount-required':
        return { kind: value.kind };
      case 'invalid-request':
        return { kind: 'rejected', reason: 'invalid-plan' };
      default:
        return unknown;
    }
  } catch {
    return unknown;
  }
}

export async function revokePreparedPlanImport(
  bridge: Bridge,
  projectId: string,
  mountId: string,
): Promise<void> {
  await bridge.invoke(channel, { version: 1, verb: 'prepared-plan-revoke', projectId, mountId });
}

export async function registerPreparedPlanMount(
  bridge: Bridge,
  projectId: string,
  mountId: string,
  revision: string,
): Promise<boolean> {
  try {
    const reply = await bridge.invoke(channel, {
      version: 1,
      verb: 'prepared-plan-register',
      projectId,
      mountId,
      revision,
    });
    return (
      typeof reply === 'object' &&
      reply !== null &&
      !Array.isArray(reply) &&
      Object.keys(reply).length === 1 &&
      (reply as { kind?: unknown }).kind === 'registered'
    );
  } catch {
    return false;
  }
}
