import { describe, expect, it } from 'vitest';
import { approvalItemsFromPayload, humanInputsForApproval } from './WorkflowsPanel.js';

describe('WorkflowsPanel choose-candidates speakers support (R6-BUG-01)', () => {
  it('reads payload.speakers before falling back to payload.candidates', () => {
    const speakers = [
      { id: 'spk-1', name: 'Host' },
      { id: 'spk-2', name: 'Guest' },
    ];
    expect(approvalItemsFromPayload({ speakers })).toEqual(speakers);
    expect(approvalItemsFromPayload({ candidates: [{ id: 'c1', title: 'Cut 1' }] })).toEqual([
      { id: 'c1', title: 'Cut 1' },
    ]);
    expect(approvalItemsFromPayload({})).toEqual([]);
  });

  it('submits selected speakers under the speakers field for Podcast Cleanup approvals', () => {
    const payload = {
      speakers: [
        { id: 'spk-1', name: 'Host' },
        { id: 'spk-2', name: 'Guest' },
      ],
    };
    const items = approvalItemsFromPayload(payload);
    expect(items).toHaveLength(2);
    const result = humanInputsForApproval(
      {
        kind: 'choose-candidates',
        prompt: 'Confirm speakers',
        payload,
      },
      'confirm-speakers',
      new Set(['spk-1']),
    );
    expect(result).toEqual({
      'confirm-speakers': {
        speakers: [{ id: 'spk-1', name: 'Host' }],
      },
    });
  });
});
