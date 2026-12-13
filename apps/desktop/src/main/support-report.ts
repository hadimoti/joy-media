// The renderer has already redacted its report. Reject unknown fields and arbitrary
// clipboard text independently at the privileged boundary.
const identifier = (value: unknown) =>
  typeof value === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) &&
  !/^(?:[a-z]:|https?:|file:|data:|blob:|opfs:)|sk-[a-z0-9_-]{16,}|AIza[a-z0-9_-]{20,}|api[_-]?key|authorization|secret|token|password|credential|private[_-]?key/i.test(
    value,
  );
const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
const oneOf =
  (...choices: string[]) =>
  (value: unknown) =>
    typeof value === 'string' && choices.includes(value);
type Check = (value: unknown) => boolean;
const record =
  (fields: Record<string, Check>, required: string[] = []): Check =>
  (value) =>
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.entries(value).every(([key, item]) => Object.hasOwn(fields, key) && fields[key]!(item));

const event = record(
  {
    sequence: count,
    revision: count,
    runId: identifier,
    baseRevision: identifier,
    resultRevision: identifier,
    operationCount: count,
    kind: oneOf(
      'session.created',
      'session.activated',
      'session.renamed',
      'session.archived',
      'session.restored',
      'plan.approved',
      'plan.applied',
      'run.failed',
      'run.cancelled',
      'migration.completed',
    ),
    summaryCode: oneOf(
      'session-lifecycle',
      'text-edit',
      'timeline-edit',
      'audio-edit',
      'asset-reference',
      'quality-review',
      'workflow-run',
      'migration',
    ),
  },
  ['sequence', 'revision', 'kind', 'summaryCode'],
);

const supportReport = record(
  {
    schemaVersion: (value) => value === 1,
    status: oneOf('ready', 'corrupt', 'session-missing'),
    scope: record({ sessionId: identifier, runId: identifier }),
    session: record({
      revision: count,
      messageCount: count,
      draftPresent: (value) => typeof value === 'boolean',
      eventCount: count,
      truncatedEventCount: count,
      status: oneOf('draft', 'planning', 'completed', 'failed'),
    }),
    events: (value) => Array.isArray(value) && value.length <= 40 && value.every(event),
    run: record({
      runId: identifier,
      epoch: count,
      sequence: count,
      changeSetVersion: count,
      stage: oneOf(
        'idle',
        'inspecting',
        'preparing',
        'preview-ready',
        'awaiting-approval',
        'committing',
        'verifying',
        'completed',
        'failed',
        'cancel-requested',
        'cancelled',
        'interrupted',
      ),
      errorCode: (value) => typeof value === 'string' && /^JOY_AGENT_[A-Z_]{1,48}$/.test(value),
      phase: oneOf(
        'connecting',
        'thinking',
        'inspecting',
        'planning',
        'previewing',
        'awaiting-approval',
        'applying',
      ),
      phaseElapsedMs: count,
      recoveryOutcome: oneOf('interrupted'),
    }),
  },
  ['schemaVersion', 'status', 'scope', 'events'],
);

export function writeSupportReport(
  text: unknown,
  clipboard: { writeText(text: string): void },
): boolean {
  if (typeof text !== 'string' || text.length > 65_536) return false;
  try {
    const report: unknown = JSON.parse(text);
    if (!supportReport(report)) return false;
    clipboard.writeText(JSON.stringify(report, null, 2));
    return true;
  } catch {
    return false;
  }
}
