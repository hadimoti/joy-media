import {
  JOY_AGENT_ERROR_CODES,
  type JoyAgentErrorCode,
  type JoyAgentSafeError,
} from './contracts.js';

const SECRET_KEYS =
  /^(api[-_]?key|x[-_]?api[-_]?key|access[-_]?token|refresh[-_]?token|bearer[-_]?token|id[-_]?token|oauth[-_]?token|session[-_]?token|client[-_]?secret|signing[-_]?key|private[-_]?key|password|token|secret|credentials?|mcp[-_]?env|cookie|set[-_]?cookie|authorization|proxy[-_]?authorization|endpoint|prompt|raw[-_]?request|raw[-_]?response|reasoning|selector|className|headers?|.*_(?:API[-_]?KEY|AUTH[-_]?TOKEN|ACCESS[-_]?TOKEN|REFRESH[-_]?TOKEN|BEARER[-_]?TOKEN|CLIENT[-_]?SECRET|SECRET|PASSWORD))$/i;
const CIRCULAR = '[Circular]';
const OMITTED = '[Omitted]';
const MAX_DEPTH = 6;
const MAX_KEYS = 64;

function redactDiagnosticString(value: string): string {
  const bounded = value.length > 4096 ? `${value.slice(0, 4096)}…` : value;
  return bounded
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [Redacted]')
    .replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1[Redacted]:[Redacted]@')
    .replace(
      /\b((?:x[-_]?api[-_]?key|api[-_]?key|authorization|bearer[-_]?token|access[-_]?token|refresh[-_]?token|client[-_]?secret|password|secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      '$1[Redacted]',
    )
    .replace(/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{8,}\b/g, '[Redacted]')
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9]{12,}|AIza[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
      '[Redacted]',
    );
}

export function redactUnknownValue(value: unknown): unknown {
  const seen = new WeakSet<object>();
  return project(value, seen, 0);
}

function project(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (typeof value === 'string') {
    return redactDiagnosticString(value);
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') return '[BigInt]';
  if (typeof value === 'function' || typeof value === 'symbol') return `[${typeof value}]`;
  if (depth >= MAX_DEPTH) return OMITTED;
  if (typeof value !== 'object' || value === null) return OMITTED;
  if (seen.has(value)) return CIRCULAR;
  seen.add(value);
  if (Array.isArray(value))
    return value.slice(0, MAX_KEYS).map((entry) => project(entry, seen, depth + 1));
  const objectValue = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(objectValue).slice(0, MAX_KEYS)) {
    if (SECRET_KEYS.test(key)) {
      result[key] = '[Redacted]';
      continue;
    }
    try {
      result[key] = project(objectValue[key], seen, depth + 1);
    } catch {
      result[key] = '[Unavailable]';
    }
  }
  return result;
}

const ERROR_CODES_LONGEST_FIRST: readonly JoyAgentErrorCode[] = [...JOY_AGENT_ERROR_CODES].sort(
  (left, right) => right.length - left.length,
);

export function classifyJoyAgentError(error: unknown): JoyAgentErrorCode {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = `${message}\n${providerResponseBody(error)}`.toLowerCase();
  const safeCode = ERROR_CODES_LONGEST_FIRST.find((code) =>
    normalized.includes(code.toLowerCase()),
  );
  if (safeCode !== undefined) return safeCode;
  const status = providerStatus(error);
  if (normalized.includes('abort') || normalized.includes('cancel')) return 'JOY_AGENT_ABORTED';
  if (normalized.includes('timeout') || normalized.includes('timed out'))
    return 'JOY_AGENT_TIMEOUT';
  if (
    status === 401 ||
    status === 403 ||
    normalized.includes('401') ||
    normalized.includes('403') ||
    normalized.includes('unauthorized')
  )
    return 'JOY_AGENT_AUTH_FAILED';
  if (
    status === 402 ||
    normalized.includes('402') ||
    normalized.includes('payment required') ||
    normalized.includes('insufficient balance')
  ) {
    return 'JOY_AGENT_BILLING_REQUIRED';
  }
  if (status === 429 || normalized.includes('429') || normalized.includes('rate limit'))
    return 'JOY_AGENT_RATE_LIMITED';
  if (normalized.includes('cors') || normalized.includes('network') || normalized.includes('fetch'))
    return 'JOY_AGENT_CORS_OR_NETWORK';
  if (normalized.includes('too large') || normalized.includes('oversize'))
    return 'JOY_AGENT_RESPONSE_TOO_LARGE';
  if (normalized.includes('tool_call_limit_exceeded') || normalized.includes('tool call limit'))
    return 'TOOL_CALL_LIMIT_EXCEEDED';
  if (normalized.includes('budget_exhausted') || normalized.includes('budget exhausted'))
    return 'BUDGET_EXHAUSTED';
  if (normalized.includes('tool')) return 'JOY_AGENT_INVALID_TOOL';
  if (normalized.includes('proposal')) return 'JOY_AGENT_INVALID_PROPOSAL';
  if (normalized.includes('revision')) return 'JOY_AGENT_STALE_REVISION';
  return 'JOY_AGENT_PROVIDER_INCOMPATIBLE';
}

export function toSafeJoyAgentError(error: unknown): JoyAgentSafeError {
  const code = classifyJoyAgentError(error);
  return {
    code,
    retryable: !(
      [
        'JOY_AGENT_ABORTED',
        'JOY_AGENT_PERMISSION_DENIED',
        'JOY_AGENT_APPROVAL_EXPIRED',
        'JOY_AGENT_BUDGET_EXHAUSTED',
        'BUDGET_EXHAUSTED',
        'TOOL_CALL_LIMIT_EXCEEDED',
        'JOY_AGENT_AUTH_FAILED',
        'JOY_AGENT_BILLING_REQUIRED',
        'JOY_AGENT_INVALID_TOOL',
        'JOY_AGENT_INVALID_PROPOSAL',
        'JOY_AGENT_STALE_REVISION',
        'JOY_AGENT_PROVIDER_INCOMPATIBLE',
      ] as readonly JoyAgentErrorCode[]
    ).includes(code),
  };
}

/** A safe CLI message for the classified error, without provider response data. */
export function joyAgentErrorMessage(code: JoyAgentErrorCode): string {
  return code === 'JOY_AGENT_BILLING_REQUIRED'
    ? 'The provider account needs credit to complete this request.'
    : code;
}

function providerStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  try {
    const record = error as { readonly status?: unknown; readonly statusCode?: unknown };
    const value = record.statusCode ?? record.status;
    if (typeof value === 'number') return value;
    return typeof value === 'string' && /^\d{3}$/.test(value) ? Number(value) : undefined;
  } catch {
    return undefined;
  }
}

function providerResponseBody(error: unknown): string {
  if (typeof error !== 'object' || error === null) return '';
  try {
    const value = (error as { readonly responseBody?: unknown }).responseBody;
    return typeof value === 'string' ? value.slice(0, 4096) : '';
  } catch {
    return '';
  }
}

export function isJoyAgentErrorCode(value: unknown): value is JoyAgentErrorCode {
  return typeof value === 'string' && JOY_AGENT_ERROR_CODES.includes(value as JoyAgentErrorCode);
}
