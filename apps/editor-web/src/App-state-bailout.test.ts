// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { retainAttachmentOwner, retainEmptyMissingMedia } from './App.js';
import type { MissingMediaEntry } from './missing-media.js';

describe('duplicate workspace state', () => {
  it('retains the owner only when both IDs match', () => {
    const owner = { projectId: 'p', sessionId: 's' };
    expect(retainAttachmentOwner(owner, { ...owner })).toBe(owner);
    const otherProject = { ...owner, projectId: 'q' };
    const otherSession = { ...owner, sessionId: 't' };
    expect(retainAttachmentOwner(owner, otherProject)).toBe(otherProject);
    expect(retainAttachmentOwner(owner, otherSession)).toBe(otherSession);
    expect(retainAttachmentOwner(owner, undefined)).toBeUndefined();
    expect(retainAttachmentOwner(undefined, owner)).toBe(owner);
  });
  it('retains only empty-to-empty missing media updates', () => {
    const empty: MissingMediaEntry[] = [];
    const filled = [{}] as MissingMediaEntry[];
    const nextFilled = [{}] as MissingMediaEntry[];
    expect(retainEmptyMissingMedia(empty, [])).toBe(empty);
    expect(retainEmptyMissingMedia(empty, filled)).toBe(filled);
    expect(retainEmptyMissingMedia(filled, nextFilled)).toBe(nextFilled);
    const nextEmpty: MissingMediaEntry[] = [];
    expect(retainEmptyMissingMedia(filled, nextEmpty)).toBe(nextEmpty);
  });
});
