import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runHeadlessRenderer } from './render-encode.js';

describe.skipIf(process.platform !== 'linux')('Linux renderer shutdown', () => {
  it.each(['stop', 'normal', 'missing'] as const)(
    'waits for shutdown and requires a receipt (receipt=%s)',
    async (receipt) => {
      const directory = mkdtempSync(join(tmpdir(), 'joy-render-shutdown-'));
      const script = join(directory, 'renderer.cjs');
      const ready = join(directory, 'ready');
      const cleaned = join(directory, 'cleaned');
      writeFileSync(
        script,
        `const fs = require('node:fs');
if (${JSON.stringify(receipt)} === 'normal') fs.writeFileSync(${JSON.stringify(join(directory, 'result.json'))}, JSON.stringify({version:1,kind:'encoded',localProcessesStopped:true}));
process.stdin.on('end', () => setTimeout(() => {
  fs.writeFileSync(${JSON.stringify(cleaned)}, 'done');
  if (${JSON.stringify(receipt)} === 'stop') fs.writeFileSync(${JSON.stringify(join(directory, 'result.json'))}, JSON.stringify({version:1,kind:'error',code:'renderer_stopped',localProcessesStopped:true}));
  process.exit(0);
}, 200));
process.stdin.resume();
const stat=fs.readFileSync('/proc/self/stat','utf8');
const pgid=Number(stat.slice(stat.lastIndexOf(')')+2).split(' ')[2]);
fs.writeFileSync(${JSON.stringify(ready + '.tmp')}, JSON.stringify({pid:process.pid,pgid}));
fs.renameSync(${JSON.stringify(ready + '.tmp')}, ${JSON.stringify(ready)});`,
      );
      const controller = new AbortController();
      const pending = runHeadlessRenderer(
        { executable: process.execPath, args: [script] },
        join(directory, 'request.json'),
        controller.signal,
      );
      try {
        const deadline = Date.now() + 5000;
        while (!existsSync(ready) && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 20));
        expect(existsSync(ready)).toBe(true);
        const { pid, pgid } = JSON.parse(readFileSync(ready, 'utf8')) as {
          pid: number;
          pgid: number;
        };
        expect(pgid).toBe(pid);
        controller.abort();
        await expect(pending).rejects.toThrow(
          receipt !== 'missing'
            ? 'stopped before publication'
            : 'did not confirm that its local processes stopped',
        );
        expect(existsSync(cleaned)).toBe(true);
      } finally {
        controller.abort();
        await pending.catch(() => undefined);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
