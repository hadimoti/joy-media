import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('joy-plugin CLI', () => {
  it('creates a panel package from the published scaffold', () => {
    const output = mkdtempSync(join(tmpdir(), 'joy-plugin-cli-'));
    tempDirs.push(output);
    const bin = fileURLToPath(new URL('../bin/joy-plugin.mjs', import.meta.url));
    const result = spawnSync(
      process.execPath,
      [bin, 'init', output, 'example.panel', 'Example Panel', 'Example'],
      {
        encoding: 'utf8',
        shell: false,
      },
    );
    expect(result.status).toBe(0);
    expect(existsSync(join(output, 'plugin.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(output, 'plugin.json'), 'utf8'))).toMatchObject({
      id: 'example.panel',
      permissions: ['ui.panel'],
    });
  });

  it('binds the local plugin bundle to both skills and the active checkout stdio MCP entrypoint', () => {
    const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
    const desktopPackage = JSON.parse(
      readFileSync(join(repoRoot, 'apps', 'desktop', 'package.json'), 'utf8'),
    ) as { version: string };
    const plugin = JSON.parse(
      readFileSync(join(repoRoot, '.codex-plugin', 'plugin.json'), 'utf8'),
    ) as {
      name: string;
      version: string;
      description: string;
      mcpServers: string;
      skills: string;
    };
    expect(plugin.name).toBe('joy-media-local');
    expect(plugin.version).toBe(desktopPackage.version);
    expect(plugin.skills).toBe('./skills/');
    expect(plugin.mcpServers).toBe('./.mcp.json');
    expect(plugin.description).toContain('joy-media-desktop');
    expect(plugin.description).toContain('joy-media-cli');
    expect(plugin.description).toContain('joy-film-craft');
    expect(plugin.description).toContain('joy-media-assets');
    expect(plugin.description).toContain('joy-media-local');
    expect(plugin.description).not.toContain('discovery-only');
    expect(plugin).not.toHaveProperty('mcpServer');
    expect(plugin).not.toHaveProperty('mcpTools');

    const mcpPath = resolve(repoRoot, plugin.mcpServers);
    expect(existsSync(mcpPath)).toBe(true);
    const mcp = JSON.parse(readFileSync(mcpPath, 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    const server = mcp.mcpServers['joy-media-local'];
    const serverPath = server?.args[0];

    expect(server).toMatchObject({ command: 'node', args: [expect.any(String), 'mcp'] });
    expect(serverPath).toBeDefined();
    expect(isAbsolute(serverPath ?? '')).toBe(false);
    expect(resolve(repoRoot, serverPath ?? '')).toBe(
      join(repoRoot, 'apps', 'cli', 'bin', 'joy-media.mjs'),
    );
    expect(existsSync(resolve(repoRoot, serverPath ?? ''))).toBe(true);

    const skillExpectations = [
      { name: 'joy-media-desktop', companion: 'TOOLS.md' },
      { name: 'joy-media-cli', companion: 'RECIPES.md' },
      { name: 'joy-film-craft', companion: 'NOTICE.md' },
      { name: 'joy-media-assets', companion: 'TAXONOMY.md' },
    ] as const;
    for (const entry of skillExpectations) {
      const skillPath = resolve(repoRoot, plugin.skills, entry.name, 'SKILL.md');
      const docPath = resolve(repoRoot, plugin.skills, entry.name, entry.companion);
      expect(existsSync(skillPath)).toBe(true);
      expect(existsSync(docPath)).toBe(true);
      expect(readFileSync(skillPath, 'utf8')).toContain(`name: ${entry.name}`);
    }
  });

  it('installs and cleanly uninstalls Codex, Claude, and Cursor bundles offline while preserving unrelated files', () => {
    const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
    const bin = fileURLToPath(new URL('../bin/joy-plugin.mjs', import.meta.url));
    const targetDir = mkdtempSync(join(tmpdir(), 'joy-bundle-install-'));
    tempDirs.push(targetDir);

    const unrelatedFile = join(targetDir, 'user-notes.txt');
    const unrelatedSkill = join(targetDir, 'skills', 'custom-user-skill', 'SKILL.md');
    const customMcpPath = join(targetDir, '.mcp.json');
    mkdirSync(join(targetDir, 'skills', 'custom-user-skill'), { recursive: true });
    writeFileSync(unrelatedFile, 'keep-me-intact\n', 'utf8');
    writeFileSync(unrelatedSkill, '---\nname: custom-user-skill\n---\n', 'utf8');
    writeFileSync(
      customMcpPath,
      JSON.stringify({ mcpServers: { 'custom-server': { command: 'echo', args: ['hi'] } } }),
      'utf8',
    );

    const installRes = spawnSync(process.execPath, [bin, 'bundle-install', targetDir, '--json'], {
      encoding: 'utf8',
      shell: false,
    });
    expect(installRes.status, installRes.stderr).toBe(0);
    const installReceipt = JSON.parse(installRes.stdout) as {
      ok: boolean;
      action: string;
      version: string;
      clients: string[];
      skills: string[];
      skillDocs: Record<string, string[]>;
      mcpServer: { name: string; command: string; args: string[] };
      manifests: Record<string, string>;
      files: Array<{ relativePath: string; bytes: number; sha256: string }>;
    };
    expect(installReceipt.ok).toBe(true);
    expect(installReceipt.action).toBe('bundle-install');
    expect(installReceipt.version).toBe('1.1.4');
    expect(installReceipt.clients).toEqual(['codex', 'claude', 'cursor']);
    expect(installReceipt.skills).toEqual([
      'joy-media-desktop',
      'joy-media-cli',
      'joy-film-craft',
      'joy-media-assets',
    ]);
    expect(installReceipt.skillDocs).toEqual({
      'joy-media-desktop': [
        'NOTICE.md',
        'SKILL.md',
        'TOOLS.md',
        'references/openfilm-html-scenes-and-beat-sync.md',
        'resources/html-scene-payload.schema.json',
        'scripts/validate-scene.mjs',
      ],
      'joy-media-cli': ['SKILL.md', 'RECIPES.md'],
      'joy-film-craft': ['SKILL.md', 'NOTICE.md'],
      'joy-media-assets': ['SKILL.md', 'TAXONOMY.md'],
    });
    expect(installReceipt.mcpServer.name).toBe('joy-media-local');
    expect(resolve(installReceipt.mcpServer.args[0] ?? '')).toBe(
      join(repoRoot, 'apps', 'cli', 'bin', 'joy-media.mjs'),
    );

    for (const relPath of [
      '.codex-plugin/plugin.json',
      '.claude-plugin/plugin.json',
      '.cursor/mcp.json',
      '.mcp.json',
      'skills/joy-media-desktop/NOTICE.md',
      'skills/joy-media-desktop/SKILL.md',
      'skills/joy-media-desktop/TOOLS.md',
      'skills/joy-media-desktop/references/openfilm-html-scenes-and-beat-sync.md',
      'skills/joy-media-desktop/resources/html-scene-payload.schema.json',
      'skills/joy-media-desktop/scripts/validate-scene.mjs',
      'skills/joy-media-cli/SKILL.md',
      'skills/joy-media-cli/RECIPES.md',
      'skills/joy-film-craft/SKILL.md',
      'skills/joy-film-craft/NOTICE.md',
      'skills/joy-media-assets/SKILL.md',
      'skills/joy-media-assets/TAXONOMY.md',
    ]) {
      expect(existsSync(join(targetDir, relPath))).toBe(true);
    }

    const mergedMcp = JSON.parse(readFileSync(customMcpPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mergedMcp.mcpServers['custom-server']).toEqual({ command: 'echo', args: ['hi'] });
    expect(mergedMcp.mcpServers['joy-media-local']).toBeDefined();

    const uninstallRes = spawnSync(
      process.execPath,
      [bin, 'bundle-uninstall', targetDir, '--json'],
      { encoding: 'utf8', shell: false },
    );
    expect(uninstallRes.status, uninstallRes.stderr).toBe(0);
    const uninstallReceipt = JSON.parse(uninstallRes.stdout) as {
      ok: boolean;
      action: string;
      removedSkills: string[];
      removedFiles: string[];
      updatedFiles: string[];
    };
    expect(uninstallReceipt.ok).toBe(true);
    expect(uninstallReceipt.action).toBe('bundle-uninstall');
    expect(uninstallReceipt.removedSkills).toEqual([
      'joy-media-desktop',
      'joy-media-cli',
      'joy-film-craft',
      'joy-media-assets',
    ]);
    expect(uninstallReceipt.updatedFiles).toContain('.mcp.json');

    expect(existsSync(join(targetDir, '.codex-plugin'))).toBe(false);
    expect(existsSync(join(targetDir, '.claude-plugin'))).toBe(false);
    expect(existsSync(join(targetDir, '.cursor'))).toBe(false);
    expect(existsSync(join(targetDir, 'skills', 'joy-media-desktop'))).toBe(false);
    expect(existsSync(join(targetDir, 'skills', 'joy-media-cli'))).toBe(false);
    expect(existsSync(join(targetDir, 'skills', 'joy-film-craft'))).toBe(false);
    expect(existsSync(join(targetDir, 'skills', 'joy-media-assets'))).toBe(false);
    expect(existsSync(unrelatedFile)).toBe(true);
    expect(readFileSync(unrelatedFile, 'utf8')).toBe('keep-me-intact\n');
    expect(existsSync(unrelatedSkill)).toBe(true);
    const postMcp = JSON.parse(readFileSync(customMcpPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(postMcp.mcpServers['custom-server']).toEqual({ command: 'echo', args: ['hi'] });
    expect(postMcp.mcpServers['joy-media-local']).toBeUndefined();
  });

  it('refuses path traversal and symlinked target directories for bundle-install/uninstall', () => {
    const bin = fileURLToPath(new URL('../bin/joy-plugin.mjs', import.meta.url));
    const root = mkdtempSync(join(tmpdir(), 'joy-bundle-sec-'));
    tempDirs.push(root);

    const traversalRes = spawnSync(
      process.execPath,
      [bin, 'bundle-install', `${root}/../escape-bundle`, '--json'],
      { encoding: 'utf8', shell: false },
    );
    expect(traversalRes.status).toBe(2);
    expect(JSON.parse(traversalRes.stderr)).toMatchObject({
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
    });

    const traversalUninstallRes = spawnSync(
      process.execPath,
      [bin, 'bundle-uninstall', `${root}\\..\\escape-bundle`, '--json'],
      { encoding: 'utf8', shell: false },
    );
    expect(traversalUninstallRes.status).toBe(2);
    expect(JSON.parse(traversalUninstallRes.stderr)).toMatchObject({
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
    });

    const realOutside = join(root, 'outside');
    const symTarget = join(root, 'sym-home');
    mkdirSync(realOutside, { recursive: true });
    let linked = false;
    try {
      symlinkSync(realOutside, symTarget, process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
    } catch {
      linked = false;
    }
    if (linked) {
      const symRes = spawnSync(process.execPath, [bin, 'bundle-install', symTarget, '--json'], {
        encoding: 'utf8',
        shell: false,
      });
      expect(symRes.status).toBe(1);
      expect(JSON.parse(symRes.stderr)).toMatchObject({
        ok: false,
        code: 'SYMLINK_NOT_ALLOWED',
      });
    }
  });
});
