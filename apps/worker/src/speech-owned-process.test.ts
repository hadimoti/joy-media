import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runWindowsOwnedSpeechProcess } from './speech-owned-process.js';

function resolveTestPython(): string | undefined {
  if (process.env.JOY_MEDIA_TEST_PYTHON) return process.env.JOY_MEDIA_TEST_PYTHON;
  const launchers = process.platform === 'win32' ? [['py', '-3'], ['python']] : [['python3']];
  for (const [command, ...prefix] of launchers) {
    try {
      const candidate = execFileSync(
        command!,
        [...prefix, '-I', '-S', '-c', 'import sys;print(sys.executable)'],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      ).trim();
      if (candidate && existsSync(candidate)) return candidate;
    } catch {
      /* Try the next local interpreter. */
    }
  }
  return undefined;
}
const testPython = resolveTestPython();

const python = testPython;
const enabled = process.platform === 'win32' && python !== undefined && existsSync(python);

describe.skipIf(!enabled)('Windows speech owned process', () => {
  it('cancels an actual runner and descendant only after the owned job is empty', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-job-test-'));
    const ready = join(root, 'ready');
    const script = [
      "const {spawn}=require('node:child_process');",
      "spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});",
      `require('node:fs').writeFileSync(${JSON.stringify(ready)},'ready');`,
      'setInterval(()=>{},1000);',
    ].join('');
    try {
      const result = await runWindowsOwnedSpeechProcess({
        python: python!,
        command: process.execPath,
        args: ['-e', script],
        cancelled: () => existsSync(ready),
        progress: () => undefined,
      });
      expect(result).toEqual({ outcome: 'cancelled', verifiedEmpty: true });
    } finally {
      rmSync(ready, { force: true });
      rmdirSync(root);
    }
  }, 15000);

  it('handles cancellation while the controller is starting', async () => {
    const result = await runWindowsOwnedSpeechProcess({
      python: python!,
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cancelled: () => true,
      progress: () => undefined,
    });
    expect(result).toEqual({ outcome: 'cancelled', verifiedEmpty: true });
  }, 15000);

  it('reports a normal process exit only after the owned job is empty', async () => {
    const result = await runWindowsOwnedSpeechProcess({
      python: python!,
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cancelled: () => false,
      progress: () => undefined,
    });
    expect(result).toEqual({ outcome: 'completed', verifiedEmpty: true });
  }, 15000);

  it('classifies surviving descendants as orphaned after terminating the owned job', async () => {
    const script =
      "import subprocess,sys,time; subprocess.Popen([sys.executable,'-c','import time;time.sleep(30)'],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);time.sleep(.5)";
    const result = await runWindowsOwnedSpeechProcess({
      python: python!,
      command: python!,
      args: ['-c', script],
      cancelled: () => false,
      progress: () => undefined,
    });
    expect(result).toEqual({ outcome: 'orphaned', verifiedEmpty: true });
  }, 15000);
});
