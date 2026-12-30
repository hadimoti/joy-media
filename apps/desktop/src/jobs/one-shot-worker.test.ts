import { describe, expect, it } from 'vitest';
import {
  oneShotWorkerEnv,
  validateThumbnailPaths,
  snapshotSource,
  publishVerified,
  admitOutputDirectory,
  installCancellationHandlers,
} from './one-shot-worker.js';
import { mkdtempSync, mkdirSync, renameSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';

describe('one-shot Worker host', () => {
  it('keeps cancellation handlers installed for repeated signals until cleanup completes', () => {
    const events = new EventEmitter();
    const controller = new AbortController();
    const remove = installCancellationHandlers(controller, events);
    events.emit('SIGINT');
    events.emit('SIGINT');
    events.emit('SIGTERM');
    events.emit('SIGTERM');
    expect(controller.signal.aborted).toBe(true);
    expect(events.listenerCount('SIGINT')).toBe(1);
    expect(events.listenerCount('SIGTERM')).toBe(1);
    remove();
    expect(events.listenerCount('SIGINT')).toBe(0);
    expect(events.listenerCount('SIGTERM')).toBe(0);
  });
  it('only forwards required OS environment and its own local API token', () => {
    const env = oneShotWorkerEnv(
      {
        PATH: '/bin',
        HOME: '/home/user',
        PROVIDER_API_KEY: 'secret',
        NODE_OPTIONS: '--require=evil',
      },
      {
        apiEnv: {
          JOY_MEDIA_API_URL: 'http://127.0.0.1:1',
          JOY_MEDIA_WORKER_LOCAL_TOKEN: 'synthetic',
        },
        workerRoot: '/tmp/private',
      },
    );
    expect(env.PATH).toBe('/bin');
    expect(env.PROVIDER_API_KEY).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.JOY_MEDIA_WORKER_LOCAL_TOKEN).toBe('synthetic');
  });
  it('scopes USERPROFILE injection strictly to win32', () => {
    const route = {
      apiEnv: {
        JOY_MEDIA_API_URL: 'http://127.0.0.1:1',
        JOY_MEDIA_WORKER_LOCAL_TOKEN: 'synthetic',
      },
      workerRoot: '/tmp/private',
    };
    const winEnv = oneShotWorkerEnv(
      { PATH: 'C:\\Windows', SYSTEMROOT: 'C:\\Windows' },
      route,
      'win32',
    );
    expect(winEnv.USERPROFILE).toBe('/tmp/private');
    expect(winEnv.SYSTEMROOT).toBe('C:\\Windows');

    const linuxEnv = oneShotWorkerEnv(
      { PATH: '/bin', SYSTEMROOT: 'C:\\Windows', WINDIR: 'C:\\Windows' },
      route,
      'linux',
    );
    expect(linuxEnv.USERPROFILE).toBeUndefined();
    expect(linuxEnv.SYSTEMROOT).toBeUndefined();
    expect(linuxEnv.WINDIR).toBeUndefined();
    expect(linuxEnv.HOME).toBe('/tmp/private');
  });
  it('refuses an existing output and a non-MP4 source', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy oneshot '));
    try {
      const source = join(dir, 'source');
      const output = join(dir, 'output');
      writeFileSync(source, Buffer.from('not a video'));
      writeFileSync(output, 'keep');
      await expect(validateThumbnailPaths(source, output)).rejects.toThrow();
      await expect(
        snapshotSource(source, join(dir, 'snapshot'), new AbortController().signal),
      ).rejects.toThrow(/MP4/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('uses an owned snapshot even when the caller changes the source', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy snapshot '));
    try {
      const source = join(dir, 'source.mp4');
      const snapshot = join(dir, 'snapshot');
      const bytes = Buffer.from('0000ftyp1234original');
      writeFileSync(source, bytes);
      await snapshotSource(source, snapshot, new AbortController().signal);
      writeFileSync(source, 'changed');
      expect(readFileSync(snapshot)).toEqual(bytes);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.skipIf(process.platform !== 'linux')(
    'rejects a replaced admitted output directory',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'joy destination '));
      const parent = join(root, 'parent');
      mkdirSync(parent);
      const output = join(parent, 'output.jpg');
      const admitted = await admitOutputDirectory(output);
      try {
        renameSync(parent, join(root, 'original'));
        mkdirSync(parent);
        writeFileSync(join(parent, 'sentinel'), 'keep');
        await expect(
          publishVerified(output, Buffer.from('jpeg'), new AbortController().signal, admitted),
        ).rejects.toThrow(/changed/);
        expect(readFileSync(join(parent, 'sentinel'), 'utf8')).toBe('keep');
        expect(() => readFileSync(output)).toThrow();
        expect(() => readFileSync(join(root, 'original', 'output.jpg'))).toThrow();
      } finally {
        await admitted.handle.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it.skipIf(process.platform !== 'linux')(
    'publishes exclusively and refuses cancellation without a partial output',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'joy publish '));
      try {
        const output = join(dir, 'output.jpg');
        const signal = new AbortController();
        signal.abort();
        await expect(publishVerified(output, Buffer.from('jpeg'), signal.signal)).rejects.toThrow();
        await publishVerified(output, Buffer.from('first'), new AbortController().signal);
        await expect(
          publishVerified(output, Buffer.from('second'), new AbortController().signal),
        ).rejects.toThrow();
        expect(readFileSync(output, 'utf8')).toBe('first');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
