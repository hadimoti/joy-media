import { describe, expect, it } from 'vitest';
import {
  findCommittedEditForMessage,
  type JoyCodeCommittedEditSummary,
} from './joy-code-edit-preview-card.js';

describe('committed edit message association', () => {
  it('keeps multiple receipts on their original turns when later messages arrive', () => {
    const edit = (messageId: string, threadId = 'a'): JoyCodeCommittedEditSummary => ({
      messageId,
      threadId,
      executionId: messageId,
      title: messageId,
      beforeRevision: '1',
      resultRevision: '2',
      details: [],
    });
    const receipts = [edit('first'), edit('second'), edit('first', 'other')];
    const ordered = ['first', 'intervening', 'second', 'newer'].map(
      (id) => findCommittedEditForMessage(receipts, 'a', id)?.title,
    );
    expect(ordered).toEqual(['first', undefined, 'second', undefined]);
  });
});
