import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWindowsRenderLifeline } from './windows-render-lifeline.js';

describe.skipIf(process.platform !== 'win32')('Windows renderer lifeline', () => {
  it('authenticates the expected renderer after early cancellation, then sends ready and EOF', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'joy-lifeline-test-'));
    const lifeline = await createWindowsRenderLifeline(directory);
    try {
      const control = JSON.parse(
        await readFile(join(directory, 'parent-lifeline.json'), 'utf8'),
      ) as { pipe: string; nonce: string };
      lifeline.setChildPid(process.pid);
      lifeline.disconnect();
      expect(lifeline.confirmed()).toBe(false);
      const exchange = (message: string) =>
        new Promise<string>((resolve, reject) => {
          const socket = createConnection(control.pipe);
          let reply = '';
          socket.setTimeout(3000, () => {
            socket.destroy();
            reject(new Error('lifeline timed out'));
          });
          socket.on('error', reject);
          socket.on('connect', () => socket.write(message));
          socket.on('data', (chunk: Buffer) => {
            reply += chunk.toString('utf8');
          });
          socket.on('close', () => resolve(reply));
        });
      expect(await exchange(`${control.nonce} ${process.pid + 1}\n`)).toBe('');
      expect(lifeline.confirmed()).toBe(false);
      expect(await exchange(`${control.nonce} ${process.pid}\n`)).toBe('ready\n');
      expect(lifeline.confirmed()).toBe(true);
    } finally {
      await lifeline.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
