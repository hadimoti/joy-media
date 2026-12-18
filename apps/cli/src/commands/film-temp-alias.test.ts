import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { privateFilmStage, removeOwnedStage } from './film-render-worker.js';

it('uses the canonical temporary root and safely removes its owned stage through an alias', () => {
  const parent = mkdtempSync(join(tmpdir(), 'joy-temp-alias-'));
  const target = join(parent, 'real');
  const alias = join(parent, 'alias');
  const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  try {
    mkdirSync(target);
    symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
    process.env.TMPDIR = alias;
    process.env.TMP = alias;
    process.env.TEMP = alias;
    const stage = privateFilmStage('film-0123456789abcdef');
    expect(stage).toBe(join(realpathSync(target), '.joy-film-stage-film-0123456789abcdef'));
    mkdirSync(stage);
    const st = lstatSync(stage, { bigint: true });
    const identity = `${st.dev}:${st.ino}:${st.birthtimeNs}`;
    writeFileSync(join(stage, 'encoded.mp4'), 'fixture');
    removeOwnedStage(stage, 'wrong');
    expect(existsSync(join(stage, 'encoded.mp4'))).toBe(true);
    removeOwnedStage(stage, identity);
    expect(existsSync(stage)).toBe(false);
  } finally {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    rmSync(parent, { recursive: true, force: true });
  }
});
