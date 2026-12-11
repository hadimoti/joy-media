import { describe, expect, it } from 'vitest';
import { applyAudioCommand, type AudioCommand, type AudioState } from './audio-commands.js';

const bus = { id: 'master', name: 'Master', gain: 1, pan: 0, mute: false, solo: false, inputs: [] };
const setting = { enabled: true, ceiling: -1, releaseUs: 100_000, future: 'keep' };
const initial: AudioState = { clips: {}, buses: [bus], effects: [] };

describe('master limiter command', () => {
  it('restores an absent limiter and preserves the whole previous setting through undo and redo', () => {
    const edit = applyAudioCommand(initial, {
      type: 'audioBus.setMasterLimiter',
      payload: { busId: 'master', masterLimiter: setting },
    });
    expect(edit.state.buses[0]?.masterLimiter).toEqual(setting);
    const undo = applyAudioCommand(edit.state, edit.inverse);
    expect(undo.state).toEqual(initial);
    expect(applyAudioCommand(undo.state, undo.inverse).state).toEqual(edit.state);
    const changed = applyAudioCommand(edit.state, {
      type: 'audioBus.setMasterLimiter',
      payload: { busId: 'master', masterLimiter: { ...setting, enabled: false } },
    });
    expect(applyAudioCommand(changed.state, changed.inverse).state).toEqual(edit.state);
  });

  it('rejects invalid settings and non-master targets without changing state', () => {
    for (const value of [
      null,
      {},
      { ...setting, enabled: 1 },
      { ...setting, ceiling: NaN },
      { ...setting, ceiling: -121 },
      { ...setting, ceiling: 1 },
      { ...setting, releaseUs: -1 },
      { ...setting, releaseUs: 0.5 },
      { ...setting, releaseUs: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(() =>
        applyAudioCommand(initial, {
          type: 'audioBus.setMasterLimiter',
          payload: { busId: 'master', masterLimiter: value },
        } as AudioCommand),
      ).toThrow();
    }
    const other = { ...initial, buses: [{ ...bus, id: 'other' }, bus] };
    expect(() =>
      applyAudioCommand(other, {
        type: 'audioBus.setMasterLimiter',
        payload: { busId: 'other', masterLimiter: setting },
      }),
    ).toThrow();
    expect(() =>
      applyAudioCommand(initial, {
        type: 'audioBus.setMasterLimiter',
        payload: { busId: 'missing', masterLimiter: setting },
      }),
    ).toThrow();
    expect(initial.buses[0]).toEqual(bus);
  });
});
