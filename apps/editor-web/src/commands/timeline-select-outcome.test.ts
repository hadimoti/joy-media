import { describe, expect, it } from 'vitest';
import { TIMELINE_COMMANDS, type CommandContext } from './timeline-commands.js';
import { timelineToolKey } from '../timeline-tool-keys.js';

const key = (key: string, ctrlKey = false, shiftKey = false) => ({
  key,
  ctrlKey,
  shiftKey,
  altKey: false,
  metaKey: false,
});

describe('timeline selection tool command', () => {
  it('routes V to the always-available selection tool without a document edit', () => {
    const context = {
      project: { compositions: {} },
      compositionId: 'root',
      playheadUs: 0,
      selectedClip: undefined,
      selectedTrackIds: [],
    } as unknown as CommandContext;
    const id = timelineToolKey(key('v'));
    expect(id).toBe('tool.select');
    const spec = TIMELINE_COMMANDS.find((command) => command.id === id);
    expect(spec).toBeDefined();
    expect(spec!.canExecute(context)).toBe(true);
    expect(spec!.execute(context)).toBeNull();
    expect(context.selectedClip).toBeUndefined();
    expect(context.selectedTrackIds).toEqual([]);
  });

  it('does not interpret paste or modified V as selection', () => {
    expect(timelineToolKey(key('v', true))).toBeUndefined();
    expect(timelineToolKey(key('v', false, true))).toBeUndefined();
  });
});
