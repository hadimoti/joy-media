import { mkdtemp, mkdir, rm, symlink, writeFile, appendFile, rename } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createPreparedEditPlan,
  PREPARED_EDIT_POLICY,
} from '@joy-media/project-persistence/desktop';
import { checkPlanPath, readPreparedPlan } from './prepared-plan-import.js';

const plan = createPreparedEditPlan(
  'project-1',
  'rev-1',
  '01234567-89ab-4cde-8fab-0123456789ab',
  {
    kind: 'timeline.setTrackLabelColor',
    compositionId: 'root',
    trackId: 'track-0',
    color: 'forest',
  },
  PREPARED_EDIT_POLICY,
);
const dirs: string[] = [];
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'joy-plan-'));
  dirs.push(dir);
  const path = join(dir, 'plan.json');
  await writeFile(path, JSON.stringify(plan));
  return { dir, path };
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('prepared plan file reader', () => {
  it.each(['CONIN$', 'CONOUT$', 'CLOCK$', 'COM¹', 'COM²', 'COM³', 'LPT¹', 'LPT²', 'LPT³'])(
    'R3-PATH rejects reserved name %s before open',
    (name) => {
      for (const suffix of ['', '.json', ' .json', '... ']) {
        expect(checkPlanPath(`C:\\folder\\${name.toLowerCase()}${suffix}`, 'win32')).toBe(false);
      }
    },
  );
  it('R3-PATH accepts names with spaces and Unicode', async () => {
    const { dir } = await fixture();
    for (const name of ['my plan v1.json', 'طرح-پلان-✓.json']) {
      const path = join(dir, name);
      await writeFile(path, JSON.stringify(plan));
      expect((await readPreparedPlan(path, 'project-1')).plan).toEqual(plan);
    }
  });
  it('R3-PATH rejects a mixed-case junction and a junction in a deeper path', async (ctx) => {
    if (process.platform !== 'win32') return ctx.skip('windows only');
    const { dir } = await fixture();
    const target = join(dir, 'target');
    await mkdir(join(target, 'deeper'), { recursive: true });
    await writeFile(join(target, 'plan.json'), JSON.stringify(plan));
    await writeFile(join(target, 'deeper', 'plan.json'), JSON.stringify(plan));
    await symlink(target, join(dir, 'Link'), 'junction');
    for (const path of [join(dir, 'link', 'plan.json'), join(dir, 'Link', 'deeper', 'plan.json')]) {
      await expect(readPreparedPlan(path, 'project-1')).rejects.toMatchObject({
        code: 'unsafe-path',
      });
    }
  });
  it('R3-PATH accepts mixed-case Windows paths', async (ctx) => {
    if (process.platform !== 'win32') return ctx.skip('windows only');
    const { path } = await fixture();
    expect((await readPreparedPlan(path.toUpperCase(), 'project-1')).plan).toEqual(plan);
  });
  it('R3-PATH accepts a Windows 8.3 short path', async (ctx) => {
    if (process.platform !== 'win32') return ctx.skip('windows only');
    const { dir } = await fixture();
    const path = join(dir, 'a long plan filename.json');
    await writeFile(path, JSON.stringify(plan));
    const short = spawnSync('cmd', ['/d', '/c', `for %I in ("${path}") do @echo %~sI`], {
      encoding: 'utf8',
      windowsVerbatimArguments: true,
    }).stdout.trim();
    if (!/^[A-Za-z]:\\/.test(short))
      throw new Error(`Expected an absolute Windows short path from cmd, got: ${short}`);
    if (short.toLowerCase() === path.toLowerCase())
      return ctx.skip('8.3 short names disabled on this volume');
    expect((await readPreparedPlan(short, 'project-1')).plan).toEqual(plan);
  });
  it('R2-PATH accepts a regular file and canonicalizes it', async () => {
    const { path } = await fixture();
    const result = await readPreparedPlan(path, 'project-1');
    expect(result.plan).toEqual(plan);
    expect(Object.isFrozen(result.plan.operation)).toBe(true);
  });
  it.each([
    '\\\\server\\share\\a.json',
    '//server/share/a.json',
    '\\\\.\\x',
    '\\\\?\\C:\\x',
    'C:\\CON',
    'C:\\nul.json',
    'C:\\COM1.txt',
    'C:\\LPT9',
    'C:\\COM¹.txt',
    'C:\\a\\b.json:x',
    'relative.json',
  ])('R2-PATH rejects Windows unsafe path %s', (path) => {
    expect(checkPlanPath(path, 'win32')).toBe(false);
  });
  it('R2-PATH rejects a parent directory junction', async () => {
    const { dir } = await fixture();
    const link = join(dir, 'link');
    await symlink(dir, link, 'junction');
    await expect(readPreparedPlan(join(link, 'plan.json'), 'project-1')).rejects.toMatchObject({
      code: 'unsafe-path',
    });
  });
  it('R2-PATH rejects a file symlink', async (ctx) => {
    const { dir, path } = await fixture();
    const link = join(dir, 'link.json');
    try {
      await symlink(path, link, 'file');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM')
        return ctx.skip('symlink creation requires privilege');
      throw error;
    }
    await expect(readPreparedPlan(link, 'project-1')).rejects.toMatchObject({
      code: 'unsafe-path',
    });
  });
  it('R2-PATH rejects a swap between lstat and open', async () => {
    const { dir, path } = await fixture();
    const replacement = join(dir, 'replacement');
    await writeFile(replacement, JSON.stringify(plan));
    await expect(
      readPreparedPlan(path, 'project-1', undefined, {
        afterLstat: async () => {
          await rename(path, join(dir, 'original'));
          await rename(replacement, path);
        },
      }),
    ).rejects.toMatchObject({ code: 'unsafe-path' });
  });
  it('R2-PATH rejects growth during read', async () => {
    const { path } = await fixture();
    await expect(
      readPreparedPlan(path, 'project-1', undefined, {
        afterRead: async () => {
          await appendFile(path, ' ');
        },
      }),
    ).rejects.toMatchObject({ code: 'unreadable' });
  });
  it('R2-PATH accepts exactly 8 KiB and rejects one byte more', async () => {
    const { path } = await fixture();
    await writeFile(path, JSON.stringify(plan).padEnd(8192, ' '));
    expect((await readPreparedPlan(path, 'project-1')).plan).toEqual(plan);
    await appendFile(path, ' ');
    await expect(readPreparedPlan(path, 'project-1')).rejects.toMatchObject({ code: 'too-large' });
  });
  it('R2-PATH classifies a directory and wrong project', async () => {
    const { dir, path } = await fixture();
    await expect(readPreparedPlan(dir, 'project-1')).rejects.toMatchObject({ code: 'not-a-file' });
    await expect(readPreparedPlan(path, 'other')).rejects.toMatchObject({ code: 'wrong-project' });
  });
  it('R2-PATH sanitizes malformed, unreadable and relative input', async () => {
    const { dir, path } = await fixture();
    await writeFile(path, '{');
    await expect(readPreparedPlan(path, 'project-1')).rejects.toMatchObject({
      code: 'invalid-plan',
    });
    await expect(readPreparedPlan(join(dir, 'missing'), 'project-1')).rejects.toMatchObject({
      code: 'unreadable',
    });
    await expect(readPreparedPlan('relative.json', 'project-1')).rejects.toMatchObject({
      code: 'unsafe-path',
    });
  });
});
