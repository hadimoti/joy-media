import { describe, expect, it, vi } from 'vitest';
import { writeSupportReport } from './support-report.js';

const report = {
  schemaVersion: 1,
  status: 'ready',
  scope: { sessionId: 'session-1' },
  events: [],
  run: {
    runId: 'run-1',
    epoch: 1,
    sequence: 11,
    stage: 'failed',
    errorCode: 'JOY_AGENT_TOOL_LIMIT',
    changeSetVersion: 0,
  },
};
describe('desktop support report copy', () => {
  it('writes only a validated report and handles clipboard errors', () => {
    const writeText = vi.fn();
    expect(writeSupportReport(JSON.stringify(report), { writeText })).toBe(true);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(JSON.stringify(report, null, 2));
    writeText.mockImplementation(() => {
      throw new Error('unavailable');
    });
    expect(writeSupportReport(JSON.stringify(report), { writeText })).toBe(false);
  });
  it.each([
    'text',
    'x'.repeat(65_537),
    '{}',
    JSON.stringify({ ...report, prompt: 'private' }),
    JSON.stringify({ ...report, scope: { sessionId: 'secret-value' } }),
    JSON.stringify({ ...report, run: { ...report.run, raw: 'sensitive' } }),
    JSON.stringify({
      ...report,
      events: [
        {
          kind: 'run.failed',
          summaryCode: 'workflow-run',
          sequence: 1,
          revision: 1,
          runId: 'file:///private',
        },
      ],
    }),
  ])('rejects malformed or unsafe report %#', (text) => {
    const writeText = vi.fn();
    expect(writeSupportReport(text, { writeText })).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });
});
