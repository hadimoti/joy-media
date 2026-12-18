import { describe, expect, it } from 'vitest';
import { runC127JoyCodeFinalPackagedMatrix } from './c127-joycode-final-qualification.js';

describe('C127 Final Packaged JoyCode & CI Qualification Matrix', () => {
  it('passes 6A-04, 6B.2-02/04/05/06/07, 6D-05, 6E-02/03/05, and CI edge cases cleanly', async () => {
    const res = await runC127JoyCodeFinalPackagedMatrix();
    expect(res.adapter6a04.ok).toBe(true);
    expect(res.commitArbitration6b202.ok).toBe(true);
    expect(res.recipes6b204.ok).toBe(true);
    expect(res.hostSwitchAndReceipts.ok).toBe(true);
    expect(res.presence6e.ok).toBe(true);
    expect(res.ciEdgeCases.ok).toBe(true);
    expect(res.allPassed).toBe(true);
  });
});
