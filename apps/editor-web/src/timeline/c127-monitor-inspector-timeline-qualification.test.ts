import { describe, expect, it } from 'vitest';
import { runC127MonitorInspectorTimelineMatrix } from './c127-monitor-inspector-timeline-qualification.js';

describe('C127 Matrix 4: Monitor, Contextual Inspector, Timeline, Curves & Retime packaged qualification', () => {
  it('passes all 5 packaged sub-matrices with zero mocked stubs', async () => {
    const report = await runC127MonitorInspectorTimelineMatrix();
    expect(report.schema).toBe('joy-c127-matrix4-v1');
    expect(report.monitor3b.passed).toBe(true);
    expect(report.inspector4b4d.passed).toBe(true);
    expect(report.timeline5abc.passed).toBe(true);
    expect(report.curvesAnd5e.passed).toBe(true);
    expect(report.retime4c.passed).toBe(true);
    expect(report.allPassed).toBe(true);
  });
});
