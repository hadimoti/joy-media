import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
      expect(receipt.installed[0]?.files.map((f) => f.name)).toEqual([
        'NOTICE.md',
        'SKILL.md',
        'TOOLS.md',
        'references/openfilm-html-scenes-and-beat-sync.md',
        'resources/html-scene-payload.schema.json',
        'scripts/validate-scene.mjs',
      ]);
      expect(
        readFileSync(join(workspace, '.agents', 'skills', 'joy-media-desktop', 'SKILL.md'), 'utf8'),
      ).toContain('name: joy-media-desktop');
      expect(
        readFileSync(
          join(workspace, '.agents', 'skills', 'joy-media-desktop', 'NOTICE.md'),
          'utf8',
        ),
      ).toContain('Apache-2.0');
      expect(
        readFileSync(
          join(
            workspace,
            '.agents',
            'skills',
            'joy-media-desktop',
            'references',
            'openfilm-html-scenes-and-beat-sync.md',
          ),
          'utf8',
        ),
      ).toContain('/__joy/libs/beat-reactive.js');
      expect(
        readFileSync(
          join(
            workspace,
            '.agents',
            'skills',
            'joy-media-desktop',
            'resources',
            'html-scene-payload.schema.json',
          ),
          'utf8',
        ),
      ).toContain('joySceneWriteHtmlPayload');
      expect(
        readFileSync(
          join(
            workspace,
            '.agents',
            'skills',
            'joy-media-desktop',
            'scripts',
            'validate-scene.mjs',
          ),
          'utf8',
        ),
      ).toContain('SCENE_WEB_AUDIO_UNEXPORTED');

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

  it('installs nested subdirectories atomically and rejects symlinks inside scripts/ or references/', async () => {
    const repoSkillsDir = fileURLToPath(new URL('../../../../skills', import.meta.url));
    const root = mkdtempSync(join(tmpdir(), 'joy-skills-symlink-'));
    tempDirs.push(root);
    const fakeSourceRoot = join(root, 'skills-src');
    const outsideDir = join(root, 'outside');
    const workspace = join(root, 'workspace');
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(outsideDir, 'escape.mjs'), 'export const escaped = true;\n', 'utf8');
    cpSync(join(repoSkillsDir, 'joy-media-desktop'), join(fakeSourceRoot, 'joy-media-desktop'), {
      recursive: true,
    });

    const previousOverride = process.env.JOY_SKILLS_SOURCE_DIR;
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      process.env.JOY_SKILLS_SOURCE_DIR = fakeSourceRoot;

      // Baseline install from clean nested source succeeds.
      expect(
        await handleSkillsCommand(['install'], {
          local: true,
          dir: workspace,
          skill: 'joy-media-desktop',
          json: true,
        }),
      ).toBe(0);
      expect(
        existsSync(
          join(
            workspace,
            '.agents',
            'skills',
            'joy-media-desktop',
            'scripts',
            'validate-scene.mjs',
          ),
        ),
      ).toBe(true);

      // Inject a symlink inside scripts/ and verify fail-closed rejection.
      const symInsideScripts = join(fakeSourceRoot, 'joy-media-desktop', 'scripts', 'linked-dir');
      symlinkSync(outsideDir, symInsideScripts, process.platform === 'win32' ? 'junction' : 'dir');
      const scriptsCode = await handleSkillsCommand(['install'], {
        local: true,
        dir: workspace,
        skill: 'joy-media-desktop',
        json: true,
      });
      expect(scriptsCode).toBe(1);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
        ok: false,
        code: 'SYMLINK_NOT_ALLOWED',
      });
      rmSync(symInsideScripts, { recursive: true, force: true });

      // Replace references/ itself with a symlink/junction and verify rejection.
      const refsDir = join(fakeSourceRoot, 'joy-media-desktop', 'references');
      rmSync(refsDir, { recursive: true, force: true });
      symlinkSync(outsideDir, refsDir, process.platform === 'win32' ? 'junction' : 'dir');
      const refsCode = await handleSkillsCommand(['install'], {
        local: true,
        dir: workspace,
        skill: 'joy-media-desktop',
        json: true,
      });
      expect(refsCode).toBe(1);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
        ok: false,
        code: 'SYMLINK_NOT_ALLOWED',
      });
    } finally {
      if (previousOverride === undefined) {
        delete process.env.JOY_SKILLS_SOURCE_DIR;
      } else {
        process.env.JOY_SKILLS_SOURCE_DIR = previousOverride;
      }
      log.mockRestore();
    }
  });
});
