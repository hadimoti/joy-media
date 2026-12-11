import { createHash } from 'node:crypto';
import type * as NodeFs from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  dirs: 0,
  collision: false,
  failCopy: false,
  removals: [] as string[],
  cleanupFails: false,
}));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof NodeFs>();
  return {
    ...fs,
    existsSync: (p: string) => state.files.has(p),
    mkdirSync: () => undefined,
    mkdtempSync: (prefix: string) => `${prefix}${++state.dirs}`,
    writeFileSync: (p: string, data: string | Buffer) => {
      state.files.set(p, Buffer.from(data));
    },
    readFileSync: (p: string) => {
      const b = state.files.get(p);
      if (!b) throw new Error(`missing ${p}`);
      return b;
    },
    statSync: (p: string) => ({ size: state.files.get(p)?.length ?? 0 }),
    copyFileSync: (src: string, dest: string) => {
      if (state.failCopy) throw new Error('copy failed');
      const b = state.files.get(src);
      if (!b) throw new Error('missing source');
      state.files.set(dest, Buffer.from(b));
    },
    linkSync: (src: string, dest: string) => {
      if (state.collision) state.files.set(dest, Buffer.from('racer'));
      if (state.files.has(dest)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      const b = state.files.get(src);
      if (!b) throw new Error('missing stage');
      state.files.set(dest, Buffer.from(b));
    },
    rmSync: (p: string) => {
      state.removals.push(p);
      state.files.delete(p);
    },
    rmdirSync: (p: string) => {
      state.removals.push(p);
    },
  };
});
vi.mock('./speech-scratch.js', () => ({
  acquireSpeechScratch: async () => ({
    path: 'synthetic-private',
    cleanup: async () => {
      if (state.cleanupFails) throw new Error('cleanup failed');
    },
    preserve: async () => undefined,
  }),
  settleSpeechScratch: async (scratch: { cleanup: () => Promise<void> }, remove?: () => void) => {
    remove?.();
    await scratch.cleanup();
  },
}));
vi.mock('./speech-owned-process.js', () => ({
  SpeechOwnershipUnverified: class extends Error {},
  runWindowsOwnedSpeechProcess: async () => ({ outcome: 'completed' }),
  runLinuxOwnedSpeechProcess: async () => ({ outcome: 'completed' }),
}));
import { runSpeechJob } from './local-speech.js';

const wav = Buffer.alloc(46);
wav.write('RIFF', 0);
wav.writeUInt32LE(38, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(24000, 24);
wav.writeUInt32LE(48000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(2, 40);
const finalPath = join(
  'synthetic-derivatives',
  `speech-job-${createHash('sha256').update(wav).digest('hex').slice(0, 16)}.wav`,
);
function run(
  progress: (n: number) => Promise<void> = async () => undefined,
  cancelled = () => false,
) {
  return runSpeechJob({
    jobId: 'job',
    jobType: 'speech.synthesize',
    payload: { schemaVersion: 1, language: 'en-US', modelId: 'kokoro-82m', text: 'Hello' },
    availability: {
      synthesis: {
        'kokoro-82m': {
          runner: { command: 'synthetic', prefixArgs: [] },
          modelPath: 'synthetic',
          scriptPath: 'synthetic',
        },
      },
    },
    derivativeDirectory: 'synthetic-derivatives',
    consent: { acknowledged: true, purpose: 'general' },
    cancelled,
    progress,
  });
}
beforeEach(() => {
  state.files.clear();
  state.dirs = 0;
  state.collision = false;
  state.failCopy = false;
  state.removals = [];
  state.cleanupFails = false;
  state.files.set(join('synthetic-private', 'output', 'voice.wav'), wav);
  state.files.set(
    join('synthetic-private', 'output', 'timings.json'),
    Buffer.from(JSON.stringify({ durationUs: 42, timingSource: 'native', words: [] })),
  );
});
describe('speech derivative publication', () => {
  it('preserves an existing destination on collision', async () => {
    state.files.set(finalPath, Buffer.from('existing'));
    await expect(run()).rejects.toThrow();
    expect(state.files.get(finalPath)?.toString()).toBe('existing');
    expect(state.removals).not.toContain(finalPath);
  });
  it('preserves a destination created concurrently at publication', async () => {
    state.collision = true;
    await expect(run()).rejects.toThrow();
    expect(state.files.get(finalPath)?.toString()).toBe('racer');
    expect(state.removals).not.toContain(finalPath);
  });
  it('does not publish on cancellation at final progress', async () => {
    let canceled = false;
    await expect(
      run(
        async (n) => {
          if (n === 100) canceled = true;
        },
        () => canceled,
      ),
    ).rejects.toMatchObject({ code: 'CANCELED' });
    expect(state.files.has(finalPath)).toBe(false);
    expect(state.removals).not.toContain(finalPath);
  });
  it('does not remove a destination on copy failure', async () => {
    state.files.set(finalPath, Buffer.from('existing'));
    state.failCopy = true;
    await expect(run()).rejects.toThrow('copy failed');
    expect(state.files.get(finalPath)?.toString()).toBe('existing');
    expect(state.removals).not.toContain(finalPath);
  });
  it('publishes complete verified bytes on success', async () => {
    const result = await run();
    expect(result.localRef).toBe(finalPath.split(/[\\/]/u).pop()!.slice(0, -4));
    expect(state.files.get(finalPath)).toEqual(wav);
    expect(state.removals).not.toContain(finalPath);
  });
  it('reports scratch cleanup failure without publishing', async () => {
    state.cleanupFails = true;
    await expect(run()).rejects.toMatchObject({ code: 'CLEANUP_UNVERIFIED' });
    expect(state.files.has(finalPath)).toBe(false);
  });
  it('retains staging after publishing until safe cleanup is available', async () => {
    await run();
    expect(state.files.get(finalPath)).toEqual(wav);
    expect(state.removals).not.toContain(finalPath);
    expect([...state.files.keys()].some((path) => path.includes('.joy-speech-stage-'))).toBe(true);
  });
});
