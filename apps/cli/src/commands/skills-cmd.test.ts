import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleSkillsCommand } from './skills-cmd.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('local skill installer', () => {
  it('refuses installation when --local is omitted', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await handleSkillsCommand(['install'], false)).toBe(2);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('--local'));
    } finally {
      error.mockRestore();
    }
  });

  it('installs shipped skills offline into <workspace>/.agents/skills', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'joy-skills-cmd-'));
    tempDirs.push(workspace);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const code = await handleSkillsCommand(['install'], {
        local: true,
        dir: workspace,
        skill: 'joy-media-desktop',
        json: true,
      });
      expect(code).toBe(0);
      const receipt = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        ok: boolean;
        local: boolean;
        installed: Array<{ skill: string; files: Array<{ name: string; path: string }> }>;
      };
      expect(receipt.ok).toBe(true);
      expect(receipt.local).toBe(true);
      expect(receipt.installed[0]?.skill).toBe('joy-media-desktop');
      expect(receipt.installed[0]?.files.map((f) => f.name)).toEqual(['SKILL.md', 'TOOLS.md']);
      expect(
        readFileSync(join(workspace, '.agents', 'skills', 'joy-media-desktop', 'SKILL.md'), 'utf8'),
      ).toContain('name: joy-media-desktop');

      const filmCode = await handleSkillsCommand(['install'], {
        local: true,
        dir: workspace,
        skill: 'joy-film-craft',
        json: true,
      });
      expect(filmCode).toBe(0);
      const filmReceipt = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as typeof receipt;
      expect(filmReceipt.installed[0]?.skill).toBe('joy-film-craft');
      expect(filmReceipt.installed[0]?.files.map((f) => f.name)).toEqual(['NOTICE.md', 'SKILL.md']);
      const installedFilmSkill = readFileSync(
        join(workspace, '.agents', 'skills', 'joy-film-craft', 'SKILL.md'),
        'utf8',
      );
      expect(installedFilmSkill).toContain('name: joy-film-craft');
      expect(
        readFileSync(join(workspace, '.agents', 'skills', 'joy-film-craft', 'NOTICE.md'), 'utf8'),
      ).toContain('Apache-2.0');

      const assetsCode = await handleSkillsCommand(['install'], {
        local: true,
        dir: workspace,
        skill: 'joy-media-assets',
        json: true,
      });
      expect(assetsCode).toBe(0);
      const assetsReceipt = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as typeof receipt;
      expect(assetsReceipt.installed[0]?.skill).toBe('joy-media-assets');
      expect(assetsReceipt.installed[0]?.files.map((f) => f.name)).toEqual([
        'SKILL.md',
        'TAXONOMY.md',
      ]);
      expect(
        readFileSync(join(workspace, '.agents', 'skills', 'joy-media-assets', 'SKILL.md'), 'utf8'),
      ).toContain('name: joy-media-assets');
      expect(
        readFileSync(
          join(workspace, '.agents', 'skills', 'joy-media-assets', 'TAXONOMY.md'),
          'utf8',
        ),
      ).toContain('Sonniss GDC');
    } finally {
      log.mockRestore();
    }
  });
});
