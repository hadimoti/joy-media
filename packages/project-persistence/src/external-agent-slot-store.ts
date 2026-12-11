/**
 * Shared Desktop + CLI persistence contract for external-agent slot bindings.
 * Keeps route/slot metadata secret-free and canonical across SQLite and CLI config.
 */

export const EXTERNAL_AGENT_SLOT_RECORD_VERSION = 1 as const;
export const EXTERNAL_AGENT_SLOT_IDS = ['workhorse', 'creative', 'external-acp'] as const;

export type ExternalAgentSlotRoleId = (typeof EXTERNAL_AGENT_SLOT_IDS)[number];

export interface ExternalAgentSlotBinding {
  readonly schemaVersion: typeof EXTERNAL_AGENT_SLOT_RECORD_VERSION;
  readonly slotId: ExternalAgentSlotRoleId;
  readonly agentId: string;
  readonly providerId: string;
  readonly routeKind: 'cli-session' | 'local-loopback';
  readonly transport: 'cli-stdio' | 'acp-stdio' | 'local-http';
  readonly modelId: string;
  readonly executablePath?: string;
  readonly endpointUrl?: string;
  readonly source: 'desktop' | 'cli';
  readonly updatedAt: string;
}

export type ExternalAgentSlotValidationResult =
  | { readonly ok: true; readonly binding: ExternalAgentSlotBinding }
  | {
      readonly ok: false;
      readonly code: 'INVALID_SLOT_BINDING' | 'SECRET_REJECTED';
      readonly reason: string;
    };

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const SECRET_LEAK_PATTERN =
  /(?:bearer\s+|sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|(?:api[_-]?key|secret|token|password|credential|private[_-]?key)\s*[:=])/i;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafePathOrUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 1024 || hasControlChars(trimmed)) {
    return false;
  }
  if (SECRET_LEAK_PATTERN.test(trimmed)) return false;
  return !trimmed.split(/[\\/]+/).includes('..');
}

/** Validates an external-agent slot binding and rejects credential material or path traversal. */
export function validateExternalAgentSlotBinding(
  value: unknown,
): ExternalAgentSlotValidationResult {
  if (!isPlainRecord(value)) {
    return { ok: false, code: 'INVALID_SLOT_BINDING', reason: 'Slot binding must be an object.' };
  }
  const serialized = JSON.stringify(value);
  if (SECRET_LEAK_PATTERN.test(serialized)) {
    return {
      ok: false,
      code: 'SECRET_REJECTED',
      reason: 'External agent slot binding must not embed API keys, tokens, or secrets.',
    };
  }
  if (value.schemaVersion !== EXTERNAL_AGENT_SLOT_RECORD_VERSION) {
    return { ok: false, code: 'INVALID_SLOT_BINDING', reason: 'Unsupported slot schemaVersion.' };
  }
  if (
    typeof value.slotId !== 'string' ||
    !(EXTERNAL_AGENT_SLOT_IDS as readonly string[]).includes(value.slotId)
  ) {
    return { ok: false, code: 'INVALID_SLOT_BINDING', reason: 'Invalid external-agent slotId.' };
  }
  if (typeof value.agentId !== 'string' || !SAFE_ID_PATTERN.test(value.agentId)) {
    return { ok: false, code: 'INVALID_SLOT_BINDING', reason: 'Invalid external-agent agentId.' };
  }
  if (typeof value.providerId !== 'string' || !SAFE_ID_PATTERN.test(value.providerId)) {
    return {
      ok: false,
      code: 'INVALID_SLOT_BINDING',
      reason: 'Invalid external-agent providerId.',
    };
  }
  if (value.routeKind !== 'cli-session' && value.routeKind !== 'local-loopback') {
    return { ok: false, code: 'INVALID_SLOT_BINDING', reason: 'Invalid external-agent routeKind.' };
  }
  if (
    value.transport !== 'cli-stdio' &&
    value.transport !== 'acp-stdio' &&
    value.transport !== 'local-http'
  ) {
    return { ok: false, code: 'INVALID_SLOT_BINDING', reason: 'Invalid external-agent transport.' };
  }
  if (typeof value.modelId !== 'string' || !SAFE_MODEL_PATTERN.test(value.modelId)) {
    return { ok: false, code: 'INVALID_SLOT_BINDING', reason: 'Invalid external-agent modelId.' };
  }
  if (value.executablePath !== undefined && !isSafePathOrUrl(value.executablePath)) {
    return {
      ok: false,
      code: 'INVALID_SLOT_BINDING',
      reason: 'Invalid external-agent executablePath.',
    };
  }
  if (value.endpointUrl !== undefined) {
    if (!isSafePathOrUrl(value.endpointUrl)) {
      return { ok: false, code: 'INVALID_SLOT_BINDING', reason: 'Invalid endpointUrl.' };
    }
    try {
      const url = new URL(value.endpointUrl);
      const isLoopback =
        url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
      if (!isLoopback || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
        return {
          ok: false,
          code: 'INVALID_SLOT_BINDING',
          reason: 'External-agent endpointUrl must target loopback http/https.',
        };
      }
    } catch {
      return { ok: false, code: 'INVALID_SLOT_BINDING', reason: 'Malformed endpointUrl.' };
    }
  }
  if (value.source !== 'desktop' && value.source !== 'cli') {
    return { ok: false, code: 'INVALID_SLOT_BINDING', reason: 'Invalid slot source.' };
  }
  if (
    typeof value.updatedAt !== 'string' ||
    value.updatedAt.length === 0 ||
    value.updatedAt.length > 64 ||
    hasControlChars(value.updatedAt)
  ) {
    return { ok: false, code: 'INVALID_SLOT_BINDING', reason: 'Invalid updatedAt timestamp.' };
  }

  return {
    ok: true,
    binding: Object.freeze({
      schemaVersion: EXTERNAL_AGENT_SLOT_RECORD_VERSION,
      slotId: value.slotId as ExternalAgentSlotRoleId,
      agentId: value.agentId,
      providerId: value.providerId,
      routeKind: value.routeKind,
      transport: value.transport,
      modelId: value.modelId,
      ...(value.executablePath === undefined
        ? {}
        : { executablePath: value.executablePath.trim() }),
      ...(value.endpointUrl === undefined ? {} : { endpointUrl: value.endpointUrl.trim() }),
      source: value.source,
      updatedAt: value.updatedAt,
    }),
  };
}

export interface ExternalAgentCliConfigDocument {
  readonly schemaVersion: 1;
  readonly slots: Readonly<Partial<Record<ExternalAgentSlotRoleId, ExternalAgentSlotBinding>>>;
}

/** Serializes external-agent slot bindings for CLI JSON config persistence. */
export function serializeExternalAgentSlotConfig(
  bindings: readonly ExternalAgentSlotBinding[],
): string {
  const slots: Partial<Record<ExternalAgentSlotRoleId, ExternalAgentSlotBinding>> = {};
  for (const candidate of bindings) {
    const verdict = validateExternalAgentSlotBinding(candidate);
    if (!verdict.ok) {
      throw new Error(`EXTERNAL_AGENT_SLOT_INVALID: ${verdict.reason}`);
    }
    slots[verdict.binding.slotId] = verdict.binding;
  }
  const doc: ExternalAgentCliConfigDocument = { schemaVersion: 1, slots };
  return JSON.stringify(doc, null, 2);
}

/** Parses and validates external-agent slot bindings from CLI JSON config text. */
export function parseExternalAgentSlotConfig(raw: string):
  | {
      readonly ok: true;
      readonly slots: Readonly<Partial<Record<ExternalAgentSlotRoleId, ExternalAgentSlotBinding>>>;
    }
  | { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'Malformed external-agent slot config JSON.' };
  }
  if (!isPlainRecord(parsed) || parsed.schemaVersion !== 1 || !isPlainRecord(parsed.slots)) {
    return { ok: false, reason: 'Invalid external-agent slot config envelope.' };
  }
  const slots: Partial<Record<ExternalAgentSlotRoleId, ExternalAgentSlotBinding>> = {};
  for (const [slotKey, entry] of Object.entries(parsed.slots)) {
    const verdict = validateExternalAgentSlotBinding(entry);
    if (!verdict.ok || verdict.binding.slotId !== slotKey) {
      return {
        ok: false,
        reason: verdict.ok ? `Mismatched slot key '${slotKey}'.` : verdict.reason,
      };
    }
    slots[verdict.binding.slotId] = verdict.binding;
  }
  return { ok: true, slots: Object.freeze(slots) };
}
