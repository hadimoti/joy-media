import { describe, expect, it } from 'vitest';
import { runPackagedJoyCodeQualificationMatrix } from './c124-live-joycode-qualification.js';

describe('C124 Packaged JoyCode & CI Qualification Matrix', () => {
  it('passes all packaged engine/policy/compaction/parity/attachment/logo/CI checks cleanly', async () => {
    const result = await runPackagedJoyCodeQualificationMatrix();
    expect(result.all8ProvidersPlusJoyFallbackOk).toBe(true);
    expect(result.policy6b103.ok).toBe(true);
    expect(result.compactionAndRecovery.ok).toBe(true);
    expect(result.parityAndReceipts.ok).toBe(true);
    expect(result.attachments6c05.ok).toBe(true);
    expect(result.ciPauseParity.ok).toBe(true);
    expect(result.allPassed).toBe(true);
  });
});
