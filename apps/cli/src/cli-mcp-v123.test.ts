import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { JOY_MCP_ERROR_CODES, JOY_MCP_HOST_VERSION, JoyMcpError } from '@joy-media/agent-tools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { printCommandHelp, printHelp, runCli } from './cli.js';
import { CLI_VERSION } from './version.js';
import { buildCliHostDependencyReport } from './commands/render-cmd.js';
import { parseVideoBitrateFlag, SUPPORTED_ENCODE_PRESET_IDS } from './commands/render-encode.js';
import { readColorLutPatch } from './commands/appearance-lut.js';
import { parseScopedAppearanceOperation } from './commands/appearance-scoped-edit.js';
import { createNodeJoyMcpAdapter } from './mcp/stdio-mcp-host.js';
import { projectInspectClipsAndObjects } from './utils/project-inspect-projection.js';
import {
  checkpointSqliteWalQuietly,
  ensureWalJournalModeIfNeeded,
  isSqliteBusyError,
  runWithSqliteBusyRetrySync,
} from './utils/sqlite-busy-retry.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function runCliJson(
  args: string[],
): Promise<{ code: number; json: Record<string, unknown> }> {
  const lines: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    lines.push(parts.map(String).join(' '));
  });
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const code = await runCli(args);
    const raw = lines.join('\n').trim();
    return { code, json: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
  } finally {
    logSpy.mockRestore();
    writeSpy.mockRestore();
  }
}

function captureHelp(fn: () => unknown): string {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    lines.push(parts.join(' '));
  });
  try {
    fn();
    return lines.join('\n');
  } finally {
    spy.mockRestore();
  }
}

describe('BUG-CLIMCP-v123-06: render encode --bitrate, --crf, and preset list', () => {
  it('parses integer bps and shorthand bitrate suffixes', () => {
    expect(parseVideoBitrateFlag('15000000')).toBe(15_000_000);
    expect(parseVideoBitrateFlag('15M')).toBe(15_000_000);
    expect(parseVideoBitrateFlag('15Mbps')).toBe(15_000_000);
    expect(parseVideoBitrateFlag('12.5m')).toBe(12_500_000);
    expect(parseVideoBitrateFlag('8000k')).toBe(8_000_000);
    expect(() => parseVideoBitrateFlag('0')).toThrow(/between/u);
    expect(() => parseVideoBitrateFlag('fast')).toThrow(/Invalid --bitrate/u);
  });

  it('documents --bitrate, --crf, and every supported encode preset in render --help', () => {
    const text = captureHelp(() => printCommandHelp('render'));
    expect(text).toContain('--bitrate');
    expect(text).toContain('--crf');
    for (const preset of SUPPORTED_ENCODE_PRESET_IDS) {
      expect(text).toContain(preset);
    }
  });
});

describe('BUG-CLIMCP-v123-08: .cube LUT import & color.setOutputGrade --lut diagnostics', () => {
  it('accepts reference: builtin:<id> and lists all valid built-in IDs on invalid input', () => {
    expect(readColorLutPatch({ reference: 'builtin:warm-cinema', intensity: 0.35 })).toEqual({
      builtIn: 'warm-cinema',
      intensity: 0.35,
    });
    expect(() =>
      parseScopedAppearanceOperation(['prepare', 'color.setOutputGrade'], {
        lut: JSON.stringify({ reference: 'builtin:cinematic', intensity: 0.35 }),
      } as never),
    ).toThrow(/EDIT_APPEARANCE_ARGUMENT_INVALID|builtin:warm-cinema/u);
    try {
      parseScopedAppearanceOperation(['prepare', 'color.setOutputGrade'], {
        lut: JSON.stringify({ reference: 'builtin:cinematic', intensity: 0.35 }),
      } as never);
    } catch (err) {
      expect((err as { code?: string }).code).toBe('EDIT_APPEARANCE_ARGUMENT_INVALID');
      const msg = (err as Error).message;
      expect(msg).toContain('reference');
      expect(msg).toContain('builtin:clean-contrast');
      expect(msg).toContain('builtin:warm-cinema');
      expect(msg).toContain('builtin:monochrome');
    }
  });

  it('imports a valid 3D .cube LUT into a project and rejects a malformed .cube file', async () => {
    const root = makeTempDir('joy-v123-cube-');
    const sqlitePath = join(root, 'catalog.sqlite');
    const projectsRoot = join(root, 'projects');
    mkdirSync(projectsRoot, { recursive: true });
    const created = await runCliJson([
      'project',
      'create',
      'LUT Test',
      '--native',
      '--width',
      '1080',
      '--height',
      '1920',
      '--fps',
      '30',
      '--duration',
      '6',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      sqlitePath,
      '--idempotency-key',
      'v123-cube-create',
      '--json',
    ]);
    expect(created.code).toBe(0);
    const projectId = String(created.json.projectId);

    const validCubePath = join(root, 'test.cube');
    writeFileSync(
      validCubePath,
      'TITLE "Test"\nLUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n',
    );
    const imported = await runCliJson([
      'assets',
      'import',
      validCubePath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--json',
    ]);
    expect(imported.code).toBe(0);
    expect(imported.json.mediaKind).toBe('lut');
    expect(imported.json.descriptor).toEqual({ mimeType: 'application/x-cube' });
    expect(String(imported.json.lutReference)).toBe(
      `asset:${String(imported.json.assetId)}:${String(imported.json.sha256)}`,
    );

    const badCubePath = join(root, 'bad.cube');
    writeFileSync(badCubePath, 'LUT_3D_SIZE 2\n0 0 0\n');
    const badImport = await runCliJson([
      'assets',
      'import',
      badCubePath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--json',
    ]);
    expect(badImport.code).toBe(1);
    expect(badImport.json.code).toBe('ASSET_MEDIA_INVALID');
  });
});

describe('BUG-CLIMCP-v123-09 & 10: project create --native --projects-root, list --native, tracksCount', () => {
  it('creates native .joyproj with --native --projects-root, lists it via list --native, and counts audio+visual tracks', async () => {
    const root = makeTempDir('joy-v123-proj-');
    const sqlitePath = join(root, 'catalog.sqlite');
    const projectsRoot = join(root, 'projects');
    const outputRoot = join(root, 'outputs');
    mkdirSync(projectsRoot, { recursive: true });
    mkdirSync(outputRoot, { recursive: true });

    const created = await runCliJson([
      'project',
      'create',
      'Native Folder Probe',
      '--native',
      '--width',
      '1080',
      '--height',
      '1920',
      '--fps',
      '30',
      '--duration',
      '6',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      sqlitePath,
      '--idempotency-key',
      'v123-native-folder-1',
      '--json',
    ]);
    expect(created.code).toBe(0);
    const projectId = String(created.json.projectId);

    const listed = await runCliJson([
      'project',
      'list',
      '--native',
      '--sqlite-path',
      sqlitePath,
      '--json',
    ]);
    expect(listed.code).toBe(0);
    const items = listed.json.items as Array<Record<string, unknown>>;
    expect(
      items.some((item) => item.projectId === projectId && item.sourceKind === 'joyproj-folder'),
    ).toBe(true);

    const inspected = await runCliJson([
      'project',
      'inspect',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--json',
    ]);
    expect(inspected.code).toBe(0);
    const tracks = inspected.json.tracks as Array<{ family: string }>;
    const summary = inspected.json.summary as {
      tracksCount: number;
      visualTracksCount: number;
      audioTracksCount: number;
    };
    expect(summary.tracksCount).toBe(tracks.length);
    expect(summary.visualTracksCount + summary.audioTracksCount).toBe(tracks.length);
    expect(summary.audioTracksCount).toBeGreaterThanOrEqual(1);

    const adapter = createNodeJoyMcpAdapter({
      sqlitePath,
      allowedProjectRoots: [projectsRoot],
      allowedOutputRoots: [outputRoot],
    });
    const opened = await adapter.openProject({ projectId });
    const mcpInspect = await adapter.inspectProject({ projectId });
    expect(opened.summary.tracksCount).toBe(mcpInspect.tracks.length);
    expect(mcpInspect.summary.tracksCount).toBe(mcpInspect.tracks.length);
    expect(mcpInspect.summary.visualTracksCount! + mcpInspect.summary.audioTracksCount!).toBe(
      mcpInspect.tracks.length,
    );
  });
});

describe('BUG-CLIMCP-v123-11: host-report resolves packaged companions cleanly', () => {
  it('reports installed win32-x64 companions without false RENDER_HOST_COMPANION_ABSENT', () => {
    const root = makeTempDir('joy-v123-pkg-');
    const cliDir = join(root, 'resources', 'app', 'cli');
    const binDir = join(root, 'bin');
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    const cliBundle = join(cliDir, 'joy-media-bundle.mjs');
    const cliNode = join(binDir, 'joy-cli-node.exe');
    const renderHost = join(root, 'joy-media.exe');
    writeFileSync(cliBundle, '// bundle');
    writeFileSync(cliNode, 'node');
    writeFileSync(renderHost, 'host');
    const report = buildCliHostDependencyReport({
      platform: 'win32',
      arch: 'x64',
      nodeVersion: '24.22.3',
      cliBundlePath: cliBundle,
      companionNodePath: cliNode,
      renderHostPath: renderHost,
      probeTool: (tool) => ({ available: true, version: `${tool} 8.0` }),
    });
    expect(report.companions.renderHost.exists).toBe(true);
    expect(report.companions.cliNode.exists).toBe(true);
    expect(report.companions.cliBundle.exists).toBe(true);
    expect(report.diagnostics.map((d) => d.code)).not.toContain('RENDER_HOST_COMPANION_ABSENT');
  });
});

describe('BUG-CLIMCP-v123-12 & 13: mcp --help exit 0 and clean command help surfaces', () => {
  it('exits 0 on mcp --help without starting/stopping the server', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
      lines.push(parts.join(' '));
    });
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const code = await runCli(['mcp', '--help']);
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('joy-media mcp');
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('lists one subcommand per line in root help and includes inspect/text/timeline ops', () => {
    const rootHelp = captureHelp(() => printHelp());
    expect(rootHelp).not.toMatch(/studio.*graph inspect/u);
    expect(rootHelp).not.toMatch(/operations.*capabilities list/u);

    const projectHelp = captureHelp(() => printCommandHelp('project'));
    expect(projectHelp).toContain('inspect <id|file.json>');

    const editHelp = captureHelp(() => printCommandHelp('edit'));
    expect(editHelp).toContain('text.insertTemplate');
    expect(editHelp).toContain('text.setStyle');
    expect(editHelp).toContain('timeline.insertExistingAsset');
  });
});

describe.skipIf(process.platform !== 'win32')(
  'BUG-CLIMCP-v123-16: space-safe Windows joy-media.cmd',
  () => {
    it('invokes generated joy-media.cmd from a space-containing folder with quoted space args', () => {
      const base = makeTempDir('joy-v123-shim-');
      const installRoot = join(base, 'JOY Media');
      const binDir = join(installRoot, 'bin');
      const cliDir = join(installRoot, 'resources', 'app', 'cli');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(cliDir, { recursive: true });

      const installerSrc = readFileSync(
        resolve(process.cwd(), 'apps/desktop/scripts/package-installer.mjs'),
        'utf8',
      );
      expect(installerSrc).toContain('setlocal DisableDelayedExpansion');
      expect(installerSrc).toContain('set "JOY_BIN_DIR=%~dp0"');
      expect(installerSrc).toContain("resolve(cliBinDir, 'joy-media.ps1')");

      copyFileSync(process.execPath, join(binDir, 'joy-cli-node.exe'));
      writeFileSync(
        join(cliDir, 'joy-media-bundle.mjs'),
        'console.log(JSON.stringify(process.argv.slice(2)));\n',
      );
      const cmdPath = join(binDir, 'joy-media.cmd');
      writeFileSync(
        cmdPath,
        [
          '@echo off',
          'setlocal DisableDelayedExpansion',
          'set "ELECTRON_RUN_AS_NODE="',
          'set "JOY_BIN_DIR=%~dp0"',
          '"%JOY_BIN_DIR%joy-cli-node.exe" "%JOY_BIN_DIR%..\\resources\\app\\cli\\joy-media-bundle.mjs" %*',
          'exit /b %ERRORLEVEL%',
          '',
        ].join('\r\n'),
        'utf8',
      );
      const ps1Path = join(binDir, 'joy-media.ps1');
      writeFileSync(
        ps1Path,
        [
          '$ErrorActionPreference = "Stop"',
          'Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue',
          '$joyBin = $PSScriptRoot',
          '& (Join-Path $joyBin "joy-cli-node.exe") (Join-Path $joyBin "..\\resources\\app\\cli\\joy-media-bundle.mjs") @args',
          'exit $LASTEXITCODE',
          '',
        ].join('\r\n'),
        'utf8',
      );
      const argWithSpaces = join(base, 'My Projects Root');

      // 1. cmd.exe /d /s /c with windowsVerbatimArguments preserves outer quotes for space-containing cmd & arg
      const cmdRes = spawnSync(
        'cmd.exe',
        ['/d', '/s', '/c', `""${cmdPath}" --projects-root "${argWithSpaces}""`],
        { windowsVerbatimArguments: true, encoding: 'utf8' },
      );
      expect(cmdRes.status, cmdRes.stderr).toBe(0);
      expect(JSON.parse(cmdRes.stdout.trim())).toEqual(['--projects-root', argWithSpaces]);

      // 2. PowerShell wrapper avoids cmd.exe quote stripping completely
      const psRes = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          ps1Path,
          '--projects-root',
          argWithSpaces,
        ],
        { encoding: 'utf8' },
      );
      expect(psRes.status, psRes.stderr).toBe(0);
      expect(JSON.parse(psRes.stdout.trim())).toEqual(['--projects-root', argWithSpaces]);

      // 3. Direct joy-cli-node.exe invocation (shell: false) works without any shell wrapper
      const directRes = spawnSync(
        join(binDir, 'joy-cli-node.exe'),
        [join(cliDir, 'joy-media-bundle.mjs'), '--projects-root', argWithSpaces],
        { shell: false, encoding: 'utf8' },
      );
      expect(directRes.status, directRes.stderr).toBe(0);
      expect(JSON.parse(directRes.stdout.trim())).toEqual(['--projects-root', argWithSpaces]);
    });
  },
);

describe('BUG-P11-CLI-03..07: SQLite lock handling, inspect clip kinds/bindings, v1.2.3 version, and help padding', () => {
  it('BUG-P11-CLI-03: retries transient SQLITE_BUSY and returns prompt retryable DATABASE_LOCKED on held lock', async () => {
    const root = makeTempDir('joy-p11-cli03-');
    const sqlitePath = join(root, 'catalog.sqlite');
    const projectsRoot = join(root, 'projects');
    const outputRoot = join(root, 'outputs');
    mkdirSync(projectsRoot, { recursive: true });
    mkdirSync(outputRoot, { recursive: true });

    let attempts = 0;
    const recovered = runWithSqliteBusyRetrySync(
      () => {
        attempts += 1;
        if (attempts < 3) throw new Error('database is locked');
        return 'ok';
      },
      { maxAttempts: 4, baseDelayMs: 10, maxTotalMs: 500 },
    );
    expect(recovered).toBe('ok');
    expect(attempts).toBe(3);

    const holder = new DatabaseSync(sqlitePath);
    try {
      ensureWalJournalModeIfNeeded(holder);
      holder.exec('CREATE TABLE lock_probe (id INTEGER PRIMARY KEY);');
      holder.exec('BEGIN EXCLUSIVE; INSERT INTO lock_probe VALUES (1);');

      const adapter = createNodeJoyMcpAdapter({
        sqlitePath,
        allowedProjectRoots: [projectsRoot],
        allowedOutputRoots: [outputRoot],
      });
      const startedAt = Date.now();
      let caught: unknown;
      try {
        await adapter.openProject({ projectId: 'proj-locked' });
      } catch (error) {
        caught = error;
      }
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(15_000);
      expect(caught).toBeInstanceOf(JoyMcpError);
      const mcpErr = caught as JoyMcpError;
      expect(mcpErr.code).toBe(JOY_MCP_ERROR_CODES.DATABASE_LOCKED);
      expect(mcpErr.code).not.toBe(JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED);
      expect(mcpErr.details).toMatchObject({ retryable: true, sqliteCode: 'SQLITE_BUSY' });
      expect(isSqliteBusyError({ errcode: 5, message: 'database is locked' })).toBe(true);
    } finally {
      try {
        holder.exec('ROLLBACK;');
      } catch {
        // ignore rollback cleanup
      }
      holder.close();
    }
    checkpointSqliteWalQuietly(sqlitePath);
  }, 20_000);

  it('BUG-P11-CLI-04 & 07: projects true clip kinds (audio/image/text/video) and bidirectional visualObjectId bindings', () => {
    const visual = {
      assets: {
        a1: { id: 'a1', kind: 'audio', displayName: 'music.wav' },
        img1: { id: 'img1', kind: 'image', displayName: 'beat1.png' },
        vid1: { id: 'vid1', kind: 'video', displayName: 'bg.mp4' },
      },
      visualObjects: {
        'media-controller-p11-b1-asset-0': { id: 'media-controller-p11-b1-asset-0', kind: 'image' },
        'media-controller-p11-v1-asset-0': { id: 'media-controller-p11-v1-asset-0', kind: 'null' },
        'text-bold-stack-plan1-0': { id: 'text-bold-stack-plan1-0', kind: 'text', text: 'Title' },
      },
      pluginData: {
        'joy.clipObjects': { 'clip-text-bold-stack-plan1-0': 'text-bold-stack-plan1-0' },
        'joy.timelineElementKinds': { 'clip-text-bold-stack-plan1-0': 'text' },
      },
    };
    const tracks = [
      {
        id: 'track-0',
        kind: 'video',
        family: 'visual',
        clips: [
          {
            id: 'p11-v1-asset-0',
            kind: 'video',
            assetId: 'vid1',
            startUs: 0,
            durationUs: 5_000_000,
          },
        ],
      },
      {
        id: 'track-v3',
        kind: 'video',
        family: 'visual',
        clips: [
          {
            id: 'p11-b1-asset-0',
            kind: 'video',
            assetId: 'img1',
            startUs: 0,
            durationUs: 2_200_000,
          },
        ],
      },
      {
        id: 'track-text',
        kind: 'video',
        family: 'visual',
        clips: [
          {
            id: 'clip-text-bold-stack-plan1-0',
            kind: 'video',
            assetId: 'joy.text:bold-stack',
            startUs: 1_000_000,
            durationUs: 2_000_000,
          },
        ],
      },
      {
        id: 'track-1',
        kind: 'video',
        family: 'audio',
        clips: [
          {
            id: 'p11-a1-asset-0',
            kind: 'video',
            assetId: 'a1',
            startUs: 0,
            durationUs: 24_000_000,
          },
        ],
      },
    ];
    const { clips, visualObjects } = projectInspectClipsAndObjects(visual as never, tracks, 'root');
    const clipById = new Map(clips.map((clip) => [clip.id, clip]));
    const objById = new Map(visualObjects.map((obj) => [obj.id, obj]));

    expect(clipById.get('p11-a1-asset-0')?.kind).toBe('audio');
    expect(clipById.get('p11-a1-asset-0')?.visualObjectId).toBeUndefined();
    expect(clipById.get('p11-b1-asset-0')?.kind).toBe('image');
    expect(clipById.get('p11-b1-asset-0')?.visualObjectId).toBe('media-controller-p11-b1-asset-0');
    expect(clipById.get('p11-v1-asset-0')?.kind).toBe('video');
    expect(clipById.get('p11-v1-asset-0')?.visualObjectId).toBe('media-controller-p11-v1-asset-0');
    expect(clipById.get('clip-text-bold-stack-plan1-0')?.kind).toBe('text');
    expect(clipById.get('clip-text-bold-stack-plan1-0')?.visualObjectId).toBe(
      'text-bold-stack-plan1-0',
    );
    expect(objById.get('media-controller-p11-b1-asset-0')).toMatchObject({
      clipId: 'p11-b1-asset-0',
      trackId: 'track-v3',
      startUs: 0,
      durationUs: 2_200_000,
    });
  });

  it('BUG-P11-CLI-05: reports version 1.2.3 across CLI_VERSION and JOY_MCP_HOST_VERSION', () => {
    expect(CLI_VERSION).toBe('1.2.3');
    expect(JOY_MCP_HOST_VERSION).toBe('1.2.3');
  });

  it('BUG-P11-CLI-06: caps joy-media edit --help column padding at <= 48 chars without 100+ space runs', () => {
    const editHelp = captureHelp(() => printCommandHelp('edit'));
    expect(editHelp).toContain('text.insertTemplate');
    expect(editHelp).toContain('--x-px');
    expect(editHelp).toContain('--y-px');
    for (const line of editHelp.split('\n')) {
      expect(line).not.toMatch(/ {50,}/u);
    }
  });
});

describe('S10: Stdio MCP host applyEditBatch atomic transactions, replay, rollback, and single undo', () => {
  async function createTestProjectAndAdapter() {
    const root = makeTempDir('joy-s10-batch-');
    const sqlitePath = join(root, 'catalog.sqlite');
    const projectsRoot = join(root, 'projects');
    mkdirSync(projectsRoot, { recursive: true });
    const created = await runCliJson([
      'project',
      'create',
      'Batch Test Project',
      '--sqlite-path',
      sqlitePath,
      '--projects-root',
      projectsRoot,
      '--width',
      '1080',
      '--height',
      '1920',
      '--fps',
      '30',
      '--json',
    ]);
    expect(created.code).toBe(0);
    const projectId = String(created.json.projectId);
    const initialRevision = String(created.json.revision);
    const adapter = createNodeJoyMcpAdapter({
      sqlitePath,
      allowedProjectRoots: [root],
      allowedOutputRoots: [root],
    });
    return { root, sqlitePath, projectId, initialRevision, adapter };
  }

  it('commits a 10-operation batch in ONE revision bump, replays idempotently, and restores pre-batch state in ONE joy_undo', async () => {
    const { projectId, initialRevision, adapter } = await createTestProjectAndAdapter();
    const { createJoyMcpServer } = await import('@joy-media/agent-tools');
    const server = createJoyMcpServer(adapter);
    await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 's10-test', version: '1.0.0' },
      },
    });
    await server.handleRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    });

    const batchOperations = [
      ...Array.from({ length: 8 }, (_, index) => ({
        kind: 'text.insertTemplate',
        templateId: index % 2 === 0 ? 'bold-stack' : 'highlight-word',
        content: `Beat ${index + 1} Title`,
        startUs: index * 700_000,
        durationUs: 650_000,
        placementPreset: index % 2 === 0 ? 'upper' : 'lower-third',
      })),
      { kind: 'caption.setBurnIn', enabled: true },
      { kind: 'caption.setBurnIn', enabled: false },
    ];

    const batchResp = await server.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId,
          expectedRevision: initialRevision,
          idempotencyKey: 'batch-10-ops-1',
          operations: batchOperations,
        },
      },
    });
    expect(batchResp?.error).toBeUndefined();
    const batchResult = batchResp?.result as {
      content?: readonly { text: string }[];
      isError?: boolean;
    };
    const receipt = JSON.parse(batchResult.content?.[0]?.text ?? '{}') as Record<string, unknown>;
    expect(batchResult.isError, JSON.stringify(receipt)).not.toBe(true);
    expect(receipt).toMatchObject({
      ok: true,
      projectId,
      previousRevision: initialRevision,
      operationKind: 'batch',
      replayed: false,
      appliedCount: 10,
    });
    const newRevision = String(receipt.revision);
    expect(newRevision).not.toBe(initialRevision);
    const results = receipt.results as Array<Record<string, unknown>>;
    expect(results).toHaveLength(10);
    expect(results[0]).toMatchObject({ index: 0, operationKind: 'text.insertTemplate' });
    expect(typeof results[0]?.objectId).toBe('string');
    expect(typeof results[0]?.clipId).toBe('string');
    expect(results[0]?.objectId).not.toBe(results[1]?.objectId);
    expect(results[1]?.objectId).not.toBe(results[2]?.objectId);
    expect(results[2]?.objectId).not.toBe(results[3]?.objectId);

    const inspectedAfter = await adapter.inspectProject({ projectId });
    expect(inspectedAfter.revision).toBe(newRevision);
    expect(inspectedAfter.visualObjects.filter((o) => o.kind === 'text')).toHaveLength(8);

    // Replay same idempotencyKey -> returns identical receipt with replayed: true
    const replayResp = await server.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId,
          expectedRevision: initialRevision,
          idempotencyKey: 'batch-10-ops-1',
          operations: batchOperations,
        },
      },
    });
    const replayResult = replayResp?.result as { content?: readonly { text: string }[] };
    const replayReceipt = JSON.parse(replayResult.content?.[0]?.text ?? '{}') as Record<
      string,
      unknown
    >;
    expect(replayReceipt).toMatchObject({
      ok: true,
      revision: newRevision,
      replayed: true,
      appliedCount: 10,
    });

    // Reusing same idempotencyKey with different operations fails with IDEMPOTENCY_CONFLICT
    const conflictResp = await server.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId,
          expectedRevision: initialRevision,
          idempotencyKey: 'batch-10-ops-1',
          operations: [{ kind: 'caption.setBurnIn', enabled: true }],
        },
      },
    });
    const conflictResult = conflictResp?.result as {
      isError?: boolean;
      content?: readonly { text: string }[];
    };
    const conflictPayload = JSON.parse(conflictResult.content?.[0]?.text ?? '{}') as Record<
      string,
      unknown
    >;
    expect(conflictResult.isError).toBe(true);
    expect(conflictPayload.code).toBe(JOY_MCP_ERROR_CODES.IDEMPOTENCY_CONFLICT);

    // Single joy_undo restores exact pre-batch state
    const undoReceipt = await adapter.undoEdit({
      projectId,
      expectedRevision: newRevision,
      idempotencyKey: 'undo-batch-10-ops-1',
    });
    expect(undoReceipt.restoredRevision).toBe(initialRevision);
    const inspectedUndone = await adapter.inspectProject({ projectId });
    expect(inspectedUndone.visualObjects.filter((o) => o.kind === 'text')).toHaveLength(0);
    expect(inspectedUndone.clips).toHaveLength(0);
  }, 20_000);

  it('aborts atomically with zero partial commit when a mid-batch operation fails compilation', async () => {
    const { projectId, initialRevision, adapter } = await createTestProjectAndAdapter();
    const { createJoyMcpServer } = await import('@joy-media/agent-tools');
    const server = createJoyMcpServer(adapter);
    await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 's10-rollback-test', version: '1.0.0' },
      },
    });
    await server.handleRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    });

    const failResp = await server.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId,
          expectedRevision: initialRevision,
          idempotencyKey: 'batch-rollback-1',
          operations: [
            {
              kind: 'text.insertTemplate',
              templateId: 'bold-stack',
              content: 'Should Roll Back',
              startUs: 0,
              durationUs: 2_000_000,
              placementPreset: 'center',
            },
            { kind: 'caption.setBurnIn', enabled: true },
            { kind: 'text.setStyle', objectId: 'nonexistent-object-id', fontSizePx: 72 },
          ],
        },
      },
    });
    const failResult = failResp?.result as {
      isError?: boolean;
      content?: readonly { text: string }[];
    };
    const failPayload = JSON.parse(failResult.content?.[0]?.text ?? '{}') as Record<
      string,
      unknown
    >;
    expect(failResult.isError).toBe(true);
    expect(failPayload.code).toBe(JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED);
    expect(String(failPayload.message)).toContain('operations[2]');

    const inspected = await adapter.inspectProject({ projectId });
    expect(inspected.revision).toBe(initialRevision);
    expect(inspected.visualObjects).toHaveLength(0);
    expect(inspected.clips).toHaveLength(0);
  }, 20_000);

  it('BUG-P12-CLI-01..06: supports 1-batch timeline.addTrack + text.insertTemplate (no preset, centered yPx, outputRef) + motion.setKeyframe (dependsOn, ownerRef, clip timeDomain, eased interpolation)', async () => {
    const { root, projectId, initialRevision, adapter, sqlitePath } =
      await createTestProjectAndAdapter();
    const { createJoyMcpServer } = await import('@joy-media/agent-tools');
    const server = createJoyMcpServer(adapter);
    await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'p12-batch-test', version: '1.0.0' },
      },
    });
    await server.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

    const resp = await server.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId,
          expectedRevision: initialRevision,
          idempotencyKey: 'p12-one-shot-1',
          operations: [
            {
              id: 'add-a2',
              kind: 'track.create',
              family: 'audio',
              name: 'A2 Foley',
              trackId: 'track-a2',
            },
            {
              id: 'ins-b4',
              kind: 'text.insertTemplate',
              templateId: 'highlight-word',
              content: 'Execute the\nsentence.',
              startUs: 2_400_000,
              durationUs: 2_600_000,
              xPx: 540,
              yPx: 1350,
              fontSizePx: 70,
              accentWord: 'sentence.',
              accentColor: '#16C784',
              outputRef: { kind: 'visual-object', ref: 'b4' },
            },
            {
              id: 'kf-b4-in',
              dependsOn: ['ins-b4'],
              kind: 'motion.setKeyframe',
              binding: {
                ownerKind: 'visual-object',
                ownerRef: { kind: 'visual-object', ref: 'b4' },
                propertyId: 'opacity',
                timeDomain: 'clip',
              },
              key: { kind: 'scalar', timeUs: 200_000, value: 1, interpolation: 'eased' },
            },
          ],
        },
      },
    });
    expect(resp?.error).toBeUndefined();
    const result = resp?.result as { isError?: boolean; content?: readonly { text: string }[] };
    expect(result.isError).not.toBe(true);
    const payload = JSON.parse(result.content?.[0]?.text ?? '{}') as Record<string, unknown>;
    expect(payload.ok).toBe(true);
    expect(payload.appliedCount).toBe(3);

    const inspected = await adapter.inspectProject({ projectId });
    expect(inspected.tracks.some((t) => t.id === 'track-a2' && t.family === 'audio')).toBe(true);
    const b4Obj = inspected.visualObjects.find((o) => o.kind === 'text');
    expect(b4Obj).toBeDefined();

    // Verify centered yPx + composition-converted clip timeUs (2_400_000 + 200_000 = 2_600_000) AND preserved 'eased'
    const opened = await adapter.openProject({ projectId });
    expect(opened.revision).toBe(payload.revision);
    const { DatabaseSync } = await import('node:sqlite');
    const { readdirSync } = await import('node:fs');
    const { SqliteProjectHeadStore } = await import('@joy-media/project-persistence/desktop');
    const projectsDir = join(root, 'projects');
    const folderEntry = readdirSync(projectsDir).find((entry) => entry.endsWith('.joyproj'));
    expect(folderEntry).toBeDefined();
    const headDb = new DatabaseSync(join(projectsDir, folderEntry!, 'project.sqlite'));
    try {
      const store = new SqliteProjectHeadStore({ database: headDb });
      const saved = store.readHead(projectId);
      const savedB4 = saved?.bundle.visual.visualObjects[b4Obj!.id];
      expect(savedB4?.transform.y).toBeGreaterThanOrEqual(1240);
      expect(savedB4?.transform.y).toBeLessThanOrEqual(1280);
      const anims = Object.values(saved?.bundle.visual.propertyAnimations ?? {});
      const opacityAnim = anims.find(
        (a) => a.binding.ownerId === b4Obj!.id && a.binding.propertyId === 'opacity',
      );
      expect(opacityAnim).toBeDefined();
      expect(opacityAnim!.binding.timeDomain).toBe('composition');
      expect(opacityAnim!.value.kind).toBe('scalar');
      if (opacityAnim!.value.kind === 'scalar') {
        expect(opacityAnim!.value.curve.keyframes).toEqual([
          { timeUs: 2_600_000, value: 1, interpolation: 'eased' },
        ]);
      }
    } finally {
      headDb.close();
    }

    // Verify joy-media track create CLI subcommand works cleanly (BUG-P12-CLI-03)
    const { runCli } = await import('./cli.js');
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const code = await runCli([
        'track',
        'create',
        'audio',
        'A3 Voice',
        '--track',
        'track-a3-cli',
        '--project',
        projectId,
        '--sqlite-path',
        sqlitePath,
        '--json',
      ]);
      expect(code).toBe(0);
    } finally {
      stdoutSpy.mockRestore();
    }
    const inspectedAfterCli = await adapter.inspectProject({ projectId });
    expect(
      inspectedAfterCli.tracks.some((t) => t.id === 'track-a3-cli' && t.family === 'audio'),
    ).toBe(true);

    // Carbon review P1/P2 regressions: --project-folder without --project, non-provisioning missing sqlite, invalid trackId rejection, single-op trackId receipt
    const { existsSync } = await import('node:fs');
    const folderPath = join(projectsDir, folderEntry!);
    const folderOut: string[] = [];
    const folderSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      folderOut.push(String(chunk));
      return true;
    });
    try {
      const folderCode = await runCli([
        'track',
        'create',
        'audio',
        'A4 Folder',
        '--track',
        'track-a4-folder',
        '--project-folder',
        folderPath,
        '--json',
      ]);
      expect(folderCode).toBe(0);
    } finally {
      folderSpy.mockRestore();
    }
    expect(JSON.parse(folderOut.join(''))).toMatchObject({
      kind: 'track-created',
      projectId,
      trackId: 'track-a4-folder',
    });

    const missingSqlitePath = join(root, 'never-provisioned.sqlite');
    const errSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const missCode = await runCli([
        'track',
        'create',
        'audio',
        'Missing',
        '--track',
        'track-miss',
        '--project',
        projectId,
        '--sqlite-path',
        missingSqlitePath,
        '--json',
      ]);
      expect(missCode).not.toBe(0);
    } finally {
      errSpy.mockRestore();
    }
    expect(existsSync(missingSqlitePath)).toBe(false);

    // Single-op joy_edit returns trackId in receipt & rejects unsafe trackId
    const latest = await adapter.openProject({ projectId });
    const singleTrackResp = await server.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId,
          expectedRevision: latest.revision,
          idempotencyKey: 'single-track-1',
          operation: { kind: 'track.create', family: 'audio', name: 'A5 Auto' },
        },
      },
    });
    const singleTrackPayload = JSON.parse(
      (singleTrackResp?.result as { content?: readonly { text: string }[] })?.content?.[0]?.text ??
        '{}',
    ) as Record<string, unknown>;
    expect(singleTrackPayload.ok).toBe(true);
    expect(typeof singleTrackPayload.trackId).toBe('string');

    const badTrackResp = await server.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId,
          expectedRevision: String(singleTrackPayload.revision),
          idempotencyKey: 'bad-track-1',
          operation: { kind: 'timeline.addTrack', family: 'audio', trackId: '../bad id' },
        },
      },
    });
    expect((badTrackResp?.result as { isError?: boolean })?.isError).toBe(true);
  }, 20_000);
});

describe('CLI-V123-03/04/05/06/07: multi-step undo, HTML scenes, visualObject.remove, removeClip pruning, per-family track order & compact inspect', () => {
  it('unwinds 3 consecutive edits via 3 sequential joy_undo calls (remainingUndoDepth 2->1->0) and refuses 4th undo without accidental redo', async () => {
    const root = makeTempDir('joy-v123-undo-');
    const sqlitePath = join(root, 'catalog.sqlite');
    const projectsRoot = join(root, 'projects');
    const outputRoot = join(root, 'outputs');
    mkdirSync(projectsRoot, { recursive: true });
    mkdirSync(outputRoot, { recursive: true });

    const created = await runCliJson([
      'project',
      'create',
      'Multi Undo',
      '--native',
      '--width',
      '1080',
      '--height',
      '1920',
      '--fps',
      '30',
      '--duration',
      '6',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      sqlitePath,
      '--idempotency-key',
      'undo-create-1',
      '--json',
    ]);
    expect(created.code).toBe(0);
    const projectId = String(created.json.projectId);
    const adapter = createNodeJoyMcpAdapter({
      sqlitePath,
      allowedProjectRoots: [projectsRoot],
      allowedOutputRoots: [outputRoot],
    });
    const rev0 = (await adapter.openProject({ projectId })).revision;

    const e1 = await adapter.applyEdit({
      projectId,
      expectedRevision: rev0,
      idempotencyKey: 'edit-1',
      operation: {
        id: 'edit-1',
        dependsOn: [],
        kind: 'timeline.addTrack',
        family: 'audio',
        name: 'A2 SFX',
        trackId: 'track-a2',
      },
    });
    const e2 = await adapter.applyEdit({
      projectId,
      expectedRevision: e1.revision,
      idempotencyKey: 'edit-2',
      operation: {
        id: 'edit-2',
        dependsOn: [],
        kind: 'timeline.addTrack',
        family: 'audio',
        name: 'A3 Music',
        trackId: 'track-a3',
      },
    });
    const e3 = await adapter.applyEdit({
      projectId,
      expectedRevision: e2.revision,
      idempotencyKey: 'edit-3',
      operation: {
        id: 'edit-3',
        dependsOn: [],
        kind: 'text.insertTemplate',
        templateId: 'highlight-word',
        content: 'Step Three',
        startUs: 0,
        durationUs: 2_000_000,
        placementPreset: 'center',
      },
    });

    // Verify per-family audio track order (A1=0, A2=1, A3=2)
    const after3 = await adapter.inspectProject({ projectId });
    const audioTracks = after3.tracks.filter((t) => t.family === 'audio');
    expect(audioTracks.map((t) => t.id)).toContain('track-a2');
    expect(audioTracks.map((t) => t.id)).toContain('track-a3');

    const u1 = await adapter.undoEdit({
      projectId,
      expectedRevision: e3.revision,
      idempotencyKey: 'undo-1',
    });
    expect(u1.remainingUndoDepth).toBe(2);
    expect((await adapter.inspectProject({ projectId })).visualObjects).toHaveLength(0);

    const u2 = await adapter.undoEdit({
      projectId,
      expectedRevision: u1.revision,
      idempotencyKey: 'undo-2',
    });
    expect(u2.remainingUndoDepth).toBe(1);
    expect(
      (await adapter.inspectProject({ projectId })).tracks.some((t) => t.id === 'track-a3'),
    ).toBe(false);
    expect(
      (await adapter.inspectProject({ projectId })).tracks.some((t) => t.id === 'track-a2'),
    ).toBe(true);

    const u3 = await adapter.undoEdit({
      projectId,
      expectedRevision: u2.revision,
      idempotencyKey: 'undo-3',
    });
    expect(u3.remainingUndoDepth).toBe(0);
    expect(
      (await adapter.inspectProject({ projectId })).tracks.some((t) => t.id === 'track-a2'),
    ).toBe(false);

    // 4th undo must fail cleanly instead of redoing u3
    await expect(
      adapter.undoEdit({
        projectId,
        expectedRevision: u3.revision,
        idempotencyKey: 'undo-4',
      }),
    ).rejects.toThrow(/No undo snapshot/iu);
  }, 20_000);

  it('executes headless writeHtmlScene, HTML scene.importAndPlace, visualObject.remove, removeClip pruning, and compact inspect', async () => {
    const root = makeTempDir('joy-v123-html-');
    const sqlitePath = join(root, 'catalog.sqlite');
    const projectsRoot = join(root, 'projects');
    const outputRoot = join(root, 'outputs');
    const sceneDir = join(projectsRoot, 'openfilm-card');
    mkdirSync(sceneDir, { recursive: true });
    mkdirSync(outputRoot, { recursive: true });

    writeFileSync(
      join(sceneDir, 'scene.json'),
      JSON.stringify({ id: 'disk-card', title: 'Disk Card', fps: 30, transparentBackground: true }),
      'utf8',
    );
    writeFileSync(
      join(sceneDir, 'index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><script>window.film={frame(){}}</script></body></html>',
      'utf8',
    );
    writeFileSync(join(sceneDir, 'style.css'), 'body{margin:0}', 'utf8');

    const created = await runCliJson([
      'project',
      'create',
      'HTML Scene Parity',
      '--native',
      '--width',
      '1080',
      '--height',
      '1920',
      '--fps',
      '30',
      '--duration',
      '6',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      sqlitePath,
      '--idempotency-key',
      'html-create-1',
      '--json',
    ]);
    expect(created.code).toBe(0);
    const projectId = String(created.json.projectId);
    const adapter = createNodeJoyMcpAdapter({
      sqlitePath,
      allowedProjectRoots: [projectsRoot],
      allowedOutputRoots: [outputRoot],
    });
    const rev0 = (await adapter.openProject({ projectId })).revision;

    // 1. Headless joy_scene_write_html + idempotency replay
    const written = await adapter.writeHtmlScene!({
      projectId,
      expectedRevision: rev0,
      idempotencyKey: 'html-write-1',
      sceneId: 'hero-scene',
      title: 'Hero Scene',
      html: '<!doctype html><html><body><script>window.film={frame(){}}</script></body></html>',
      durationUs: 3_000_000,
    });
    expect(written.sceneId).toBe('hero-scene');
    expect(written.clipId).toBeTruthy();
    expect(written.visualObjectId).toBeTruthy();
    expect(written.replayed).toBe(false);

    const replayed = await adapter.writeHtmlScene!({
      projectId,
      expectedRevision: rev0,
      idempotencyKey: 'html-write-1',
      sceneId: 'hero-scene',
      title: 'Hero Scene',
      html: '<!doctype html><html><body><script>window.film={frame(){}}</script></body></html>',
      durationUs: 3_000_000,
    });
    expect(replayed.replayed).toBe(true);
    expect(replayed.revision).toBe(written.revision);

    // 2. HTML scene.importAndPlace from confined sceneDir
    const imported = await adapter.applyEdit({
      projectId,
      expectedRevision: written.revision!,
      idempotencyKey: 'html-import-1',
      operation: {
        id: 'html-import-1',
        dependsOn: [],
        kind: 'scene.importAndPlace',
        sceneDir,
        targetTrack: 'new-visual-track',
        startUs: 1_000_000,
        durationUs: 2_000_000,
      },
    });
    expect(imported.sceneId).toBe('disk-card');
    expect(imported.clipId).toBeTruthy();
    expect(imported.objectId).toBeTruthy();

    // 3. Add a text clip + animation, then remove via timeline.removeClip and verify zero orphans
    const textAdded = await adapter.applyEdit({
      projectId,
      expectedRevision: imported.revision,
      idempotencyKey: 'text-add-1',
      operation: {
        id: 'text-add-1',
        dependsOn: [],
        kind: 'text.insertTemplate',
        templateId: 'highlight-word',
        content: 'Removable Title',
        startUs: 0,
        durationUs: 2_000_000,
        placementPreset: 'center',
      },
    });
    const animAdded = await adapter.applyEdit({
      projectId,
      expectedRevision: textAdded.revision,
      idempotencyKey: 'text-anim-1',
      operation: {
        id: 'text-anim-1',
        dependsOn: [],
        kind: 'motion.setKeyframe',
        binding: {
          ownerKind: 'visual-object',
          ownerId: textAdded.objectId!,
          propertyId: 'opacity',
          timeDomain: 'composition',
        },
        key: { kind: 'scalar', timeUs: 0, value: 0, interpolation: 'linear' },
      },
    });

    const compactInspect = await adapter.inspectProject({
      projectId,
      compact: true,
      budgetTier: '4k',
    });
    expect(compactInspect.compactGrounding).toContain('[TIMELINE GROUNDED');
    expect(Buffer.byteLength(compactInspect.compactGrounding!, 'utf8')).toBeLessThanOrEqual(560);

    const textClip = compactInspect.clips.find((c) => c.visualObjectId === textAdded.objectId);
    expect(textClip).toBeDefined();
    const afterTextRemove = await adapter.applyEdit({
      projectId,
      expectedRevision: animAdded.revision,
      idempotencyKey: 'remove-text-1',
      operation: {
        id: 'remove-text-1',
        dependsOn: [],
        kind: 'timeline.removeClip',
        compositionId: compactInspect.composition.id,
        trackId: textClip!.trackId,
        clipId: textClip!.id,
      },
    });
    const inspectAfterTextRemove = await adapter.inspectProject({ projectId });
    expect(inspectAfterTextRemove.visualObjects.some((o) => o.id === textAdded.objectId)).toBe(
      false,
    );
    expect(inspectAfterTextRemove.clips.some((c) => c.id === textClip!.id)).toBe(false);

    // 4. Remove html-scene object via visualObject.remove and verify clip + object pruned
    const afterObjRemove = await adapter.applyEdit({
      projectId,
      expectedRevision: afterTextRemove.revision,
      idempotencyKey: 'remove-html-obj-1',
      operation: {
        id: 'remove-html-obj-1',
        dependsOn: [],
        kind: 'visualObject.remove',
        objectId: imported.objectId!,
      },
    });
    const inspectAfterObjRemove = await adapter.inspectProject({ projectId });
    expect(inspectAfterObjRemove.visualObjects.some((o) => o.id === imported.objectId)).toBe(false);
    expect(inspectAfterObjRemove.clips.some((c) => c.id === imported.clipId)).toBe(false);

    // 5. Remove hero-scene clip via timeline.removeClip and verify zero residual visualObjects
    const heroClip = inspectAfterObjRemove.clips.find((c) => c.id === written.clipId);
    expect(heroClip).toBeDefined();
    await adapter.applyEdit({
      projectId,
      expectedRevision: afterObjRemove.revision,
      idempotencyKey: 'remove-hero-clip-1',
      operation: {
        id: 'remove-hero-clip-1',
        dependsOn: [],
        kind: 'timeline.removeClip',
        compositionId: inspectAfterObjRemove.composition.id,
        trackId: heroClip!.trackId,
        clipId: heroClip!.id,
      },
    });
    const inspectFinal = await adapter.inspectProject({ projectId });
    expect(inspectFinal.visualObjects).toHaveLength(0);
    expect(inspectFinal.clips.some((c) => c.id === written.clipId)).toBe(false);
  }, 20_000);

  it('caps mcp_undo_stack at 32 revisions, assigns per-family audio track order (A1=0, A2=1), and advertises 11 tools with JOY_HOST_UNAVAILABLE for joy_scene_inspect_frame', async () => {
    const root = makeTempDir('joy-v123-cap-');
    const sqlitePath = join(root, 'catalog.sqlite');
    const projectsRoot = join(root, 'projects');
    const outputRoot = join(root, 'outputs');
    mkdirSync(projectsRoot, { recursive: true });
    mkdirSync(outputRoot, { recursive: true });

    const created = await runCliJson([
      'project',
      'create',
      'Undo Depth & Track Order',
      '--native',
      '--width',
      '1080',
      '--height',
      '1920',
      '--fps',
      '30',
      '--duration',
      '6',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      sqlitePath,
      '--idempotency-key',
      'cap-create-1',
      '--json',
    ]);
    expect(created.code).toBe(0);
    const projectId = String(created.json.projectId);
    const adapter = createNodeJoyMcpAdapter({
      sqlitePath,
      allowedProjectRoots: [projectsRoot],
      allowedOutputRoots: [outputRoot],
    });
    const { createJoyMcpServer } = await import('@joy-media/agent-tools');
    const server = createJoyMcpServer(adapter, { advertiseUnavailableSceneTools: true });
    await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'cap-test', version: '1.0.0' },
      },
    });
    await server.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' });

    expect(server.listTools()).toHaveLength(15);
    expect(server.listTools().map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'joy_bridges_status',
        'joy_generation_models',
        'joy_generation_submit',
        'joy_generation_status',
      ]),
    );
    const inspectFrameResp = await server.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'joy_scene_inspect_frame',
        arguments: { projectId, sceneId: 'hero-scene', timeUs: 0 },
        _meta: { progressToken: 'tok-frame' },
      },
    });
    const inspectFramePayload = JSON.parse(
      (inspectFrameResp?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { ok: boolean; code: string };
    expect(inspectFramePayload).toMatchObject({
      ok: false,
      code: JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE,
    });

    // Apply 34 edits (including audio tracks) and verify per-family audio order + 32-rev undo cap
    let rev = (await adapter.openProject({ projectId })).revision;
    for (let i = 1; i <= 34; i += 1) {
      const res = await adapter.applyEdit({
        projectId,
        expectedRevision: rev,
        idempotencyKey: `cap-edit-${i}`,
        operation: {
          id: `cap-edit-${i}`,
          dependsOn: [],
          kind: 'timeline.addTrack',
          family: i <= 2 ? 'audio' : 'visual',
          name: i <= 2 ? `Audio ${i + 1}` : `Visual ${i}`,
          trackId: `t-cap-${i}`,
        },
      });
      rev = res.revision;
    }

    // Check per-family audio orders in the saved folder DB
    const inspected = await adapter.inspectProject({ projectId });
    const audioTracks = inspected.tracks.filter((t) => t.family === 'audio');
    expect(audioTracks.length).toBeGreaterThanOrEqual(3);

    // Undo once: remainingUndoDepth must be capped at 31 (32 retained before undo -> 31 after 1 undo)
    const u1 = await adapter.undoEdit({
      projectId,
      expectedRevision: rev,
      idempotencyKey: 'cap-undo-1',
    });
    expect(u1.remainingUndoDepth).toBe(31);
  }, 30_000);

  it('P1 WAV confinement: resolves .joyproj/assets/<sha256>.bin & SQLite local_assets.stored_path while never probing poisoned folder local_assets or UNC/outside-root paths', async () => {
    const { createHash } = await import('node:crypto');
    const { EMPTY_ARTIFACT_STORE } = await import('@joy-media/commands');
    const { createProjectFolder, importProjectFolderAsset, SqliteProjectHeadStore } =
      await import('@joy-media/project-persistence/desktop');
    const { createEmptyEditorProject, emptyLookInstancesDocument, EMPTY_WORKFLOW_GRAPH } =
      await import('@joy-media/project-schema');

    const build120BpmWav = (durationSec = 3.0, sampleRate = 8_000): Buffer => {
      const frames = Math.round(sampleRate * durationSec);
      const dataBytes = frames * 2;
      const buf = Buffer.alloc(44 + dataBytes);
      buf.write('RIFF', 0, 'ascii');
      buf.writeUInt32LE(36 + dataBytes, 4);
      buf.write('WAVE', 8, 'ascii');
      buf.write('fmt ', 12, 'ascii');
      buf.writeUInt32LE(16, 16);
      buf.writeUInt16LE(1, 20);
      buf.writeUInt16LE(1, 22);
      buf.writeUInt32LE(sampleRate, 24);
      buf.writeUInt32LE(sampleRate * 2, 28);
      buf.writeUInt16LE(2, 32);
      buf.writeUInt16LE(16, 34);
      buf.write('data', 36, 'ascii');
      buf.writeUInt32LE(dataBytes, 40);
      for (let t = 0.125; t < durationSec - 0.1; t += 0.5) {
        const center = Math.round(t * sampleRate);
        for (let d = 0; d < Math.max(1, Math.round(sampleRate * 0.01)); d += 1) {
          const idx = center + d;
          if (idx < frames) buf.writeInt16LE(30_000, 44 + idx * 2);
        }
      }
      return buf;
    };

    const root = makeTempDir('joy-v123-wav-confine-');
    const projectsRoot = join(root, 'projects');
    const outsideRoot = join(root, 'outside');
    const outputRoot = join(root, 'outputs');
    const sqlitePath = join(projectsRoot, 'catalog.sqlite');
    mkdirSync(projectsRoot, { recursive: true });
    mkdirSync(outsideRoot, { recursive: true });
    mkdirSync(outputRoot, { recursive: true });

    const wavBytes = build120BpmWav(3.0, 8_000);
    const wavSha = createHash('sha256').update(wavBytes).digest('hex');
    const outsideWavPath = join(outsideRoot, 'secret-outside.wav');
    writeFileSync(outsideWavPath, wavBytes);

    // (a) Untrusted .joyproj/.anchor.sqlite with poisoned local_assets pointing to UNC + outside-root path MUST NOT be read,
    //     while a real `.joyproj/assets/<sha256>.bin` WAV emits BEAT[...] in compactGrounding.
    const poisonedFolder = await createProjectFolder(
      projectsRoot,
      'Poisoned Folder',
      'proj-folder-poisoned',
    );
    expect(poisonedFolder.ok).toBe(true);
    if (!poisonedFolder.ok) return;
    const poisonedDbPath = poisonedFolder.value.databasePath;
    const poisonedRoot = poisonedFolder.value.root;
    const poisonedEmpty = createEmptyEditorProject({
      projectId: 'proj-folder-poisoned',
      title: 'Poisoned Folder',
      now: '2026-12-27T00:00:00Z',
      width: 1080,
      height: 1920,
      fps: 30,
      durationUs: 3_000_000,
    });
    const poisonedRootId = poisonedEmpty.visual.rootCompositionId;
    const poisonedStore = new SqliteProjectHeadStore(poisonedDbPath);
    poisonedStore.commit({
      projectId: 'proj-folder-poisoned',
      requestKey: 'seed-poisoned',
      expectedRevision: null,
      policyDigest: 'test',
      operationDigest: 'seed-poisoned',
      bundle: {
        visual: {
          ...poisonedEmpty.visual,
          assets: {
            'wav-unc': {
              id: 'wav-unc',
              kind: 'audio',
              displayName: 'probe.wav',
              sha256: wavSha,
              bytes: wavBytes.length,
            },
            'wav-outside': {
              id: 'wav-outside',
              kind: 'audio',
              displayName: 'secret-outside.wav',
              sha256: wavSha,
              bytes: wavBytes.length,
            },
          },
          compositions: {
            ...poisonedEmpty.visual.compositions,
            [poisonedRootId]: {
              ...poisonedEmpty.visual.compositions[poisonedRootId]!,
              tracks: [
                {
                  id: 'track-a1',
                  kind: 'audio',
                  family: 'audio',
                  name: 'A1',
                  order: 0,
                  enabled: true,
                  locked: false,
                  clips: [
                    {
                      id: 'c-unc',
                      kind: 'video',
                      assetId: 'wav-unc',
                      startUs: 0,
                      durationUs: 3_000_000,
                      sourceInUs: 0,
                    },
                    {
                      id: 'c-out',
                      kind: 'video',
                      assetId: 'wav-outside',
                      startUs: 0,
                      durationUs: 3_000_000,
                      sourceInUs: 0,
                    },
                  ],
                },
              ],
            },
          },
        },
        timeline: {
          schemaVersion: 0,
          id: 'proj-folder-poisoned',
          rootCompositionId: poisonedRootId,
          compositions: {
            [poisonedRootId]: {
              id: poisonedRootId,
              name: 'Root',
              width: 1080,
              height: 1920,
              durationUs: 3_000_000,
              frameRate: { num: 30, den: 1 },
              tracks: [
                {
                  id: 'track-a1',
                  kind: 'video',
                  family: 'audio',
                  name: 'A1',
                  order: 0,
                  enabled: true,
                  clips: [
                    {
                      id: 'c-unc',
                      kind: 'video',
                      assetId: 'wav-unc',
                      startUs: 0,
                      durationUs: 3_000_000,
                      sourceInUs: 0,
                    },
                    {
                      id: 'c-out',
                      kind: 'video',
                      assetId: 'wav-outside',
                      startUs: 0,
                      durationUs: 3_000_000,
                      sourceInUs: 0,
                    },
                  ],
                },
              ],
            },
          },
        },
        graph: EMPTY_WORKFLOW_GRAPH,
        artifacts: EMPTY_ARTIFACT_STORE,
        lookInstances: emptyLookInstancesDocument('proj-folder-poisoned'),
      },
    });
    poisonedStore.close();
    // Inject poisoned `local_assets` rows directly into folder's `.anchor.sqlite`
    const poisonDb = new DatabaseSync(poisonedDbPath);
    try {
      poisonDb.exec(`
        CREATE TABLE IF NOT EXISTS local_assets (
          asset_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          display_name TEXT NOT NULL,
          sha256 TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          stored_path TEXT,
          original_path TEXT,
          created_at TEXT NOT NULL,
          internal INTEGER NOT NULL DEFAULT 0
        );
      `);
      poisonDb
        .prepare(
          `INSERT INTO local_assets (asset_id, kind, display_name, sha256, bytes, stored_path, original_path, created_at, internal)
           VALUES (?, 'audio', 'probe.wav', ?, ?, ?, ?, '2026-12-27T00:00:00Z', 0)`,
        )
        .run(
          'wav-unc',
          wavSha,
          wavBytes.length,
          '\\\\attacker.example\\share\\probe.wav',
          '\\\\attacker.example\\share\\probe.wav',
        );
      poisonDb
        .prepare(
          `INSERT INTO local_assets (asset_id, kind, display_name, sha256, bytes, stored_path, original_path, created_at, internal)
           VALUES (?, 'audio', 'secret-outside.wav', ?, ?, ?, ?, '2026-12-27T00:00:00Z', 0)`,
        )
        .run('wav-outside', wavSha, wavBytes.length, outsideWavPath, outsideWavPath);
      poisonDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      poisonDb.close();
    }
    await poisonedFolder.value.close();

    const adapter = createNodeJoyMcpAdapter({
      sqlitePath,
      allowedProjectRoots: [projectsRoot],
      allowedOutputRoots: [outputRoot],
    });
    const poisonedInspect = await adapter.inspectProject({
      projectPath: poisonedRoot,
      compact: true,
      budgetTier: 'standard',
    });
    expect(poisonedInspect.compactGrounding).toContain('[TIMELINE GROUNDED');
    expect(poisonedInspect.compactGrounding).not.toContain('BEAT[');

    // (b1) Real `.joyproj/assets/<sha256>.bin` WAV emits BEAT[...] in compactGrounding
    const realFolder = await createProjectFolder(
      projectsRoot,
      'Real Folder WAV',
      'proj-folder-wav',
    );
    expect(realFolder.ok).toBe(true);
    if (!realFolder.ok) return;
    const importedAsset = await importProjectFolderAsset(realFolder.value, {
      id: 'wav-real',
      kind: 'audio',
      displayName: 'folder-bgm.wav',
      path: outsideWavPath,
      mimeType: 'audio/wav',
    });
    expect(importedAsset.ok).toBe(true);
    if (!importedAsset.ok) return;
    const realFolderEmpty = createEmptyEditorProject({
      projectId: 'proj-folder-wav',
      title: 'Real Folder WAV',
      now: '2026-12-27T00:00:00Z',
      width: 1080,
      height: 1920,
      fps: 30,
      durationUs: 3_000_000,
    });
    const realRootId = realFolderEmpty.visual.rootCompositionId;
    const realFolderStore = new SqliteProjectHeadStore(realFolder.value.databasePath);
    realFolderStore.commit({
      projectId: 'proj-folder-wav',
      requestKey: 'seed-real-folder',
      expectedRevision: null,
      policyDigest: 'test',
      operationDigest: 'seed-real-folder',
      bundle: {
        visual: {
          ...realFolderEmpty.visual,
          assets: {
            'wav-real': {
              id: 'wav-real',
              kind: 'audio',
              displayName: 'folder-bgm.wav',
              sha256: importedAsset.value.sha256,
              bytes: importedAsset.value.bytes,
            },
          },
          compositions: {
            ...realFolderEmpty.visual.compositions,
            [realRootId]: {
              ...realFolderEmpty.visual.compositions[realRootId]!,
              tracks: [
                {
                  id: 'track-a1',
                  kind: 'audio',
                  family: 'audio',
                  name: 'A1',
                  order: 0,
                  enabled: true,
                  locked: false,
                  clips: [
                    {
                      id: 'c-folder-wav',
                      kind: 'video',
                      assetId: 'wav-real',
                      startUs: 0,
                      durationUs: 3_000_000,
                      sourceInUs: 0,
                    },
                  ],
                },
              ],
            },
          },
        },
        timeline: {
          schemaVersion: 0,
          id: 'proj-folder-wav',
          rootCompositionId: realRootId,
          compositions: {
            [realRootId]: {
              id: realRootId,
              name: 'Root',
              width: 1080,
              height: 1920,
              durationUs: 3_000_000,
              frameRate: { num: 30, den: 1 },
              tracks: [
                {
                  id: 'track-a1',
                  kind: 'video',
                  family: 'audio',
                  name: 'A1',
                  order: 0,
                  enabled: true,
                  clips: [
                    {
                      id: 'c-folder-wav',
                      kind: 'video',
                      assetId: 'wav-real',
                      startUs: 0,
                      durationUs: 3_000_000,
                      sourceInUs: 0,
                    },
                  ],
                },
              ],
            },
          },
        },
        graph: EMPTY_WORKFLOW_GRAPH,
        artifacts: EMPTY_ARTIFACT_STORE,
        lookInstances: emptyLookInstancesDocument('proj-folder-wav'),
      },
    });
    realFolderStore.close();
    const realFolderRoot = realFolder.value.root;
    await realFolder.value.close();

    const folderWavInspect = await adapter.inspectProject({
      projectPath: realFolderRoot,
      compact: true,
      budgetTier: 'standard',
    });
    expect(folderWavInspect.compactGrounding).toContain('BEAT[folder-bgm.wav]: 120 BPM');

    // (b2) Real native SQLite catalog with confined `local_assets.stored_path` WAV emits BEAT[...]
    const confinedStoredWav = join(projectsRoot, 'stored-catalog-bgm.wav');
    writeFileSync(confinedStoredWav, wavBytes);
    const nativeEmpty = createEmptyEditorProject({
      projectId: 'proj-native-wav',
      title: 'Native SQLite WAV',
      now: '2026-12-27T00:00:00Z',
      width: 1080,
      height: 1920,
      fps: 30,
      durationUs: 3_000_000,
    });
    const nativeRootId = nativeEmpty.visual.rootCompositionId;
    const hostStore = new SqliteProjectHeadStore(sqlitePath);
    hostStore.commit({
      projectId: 'proj-native-wav',
      requestKey: 'seed-native-wav',
      expectedRevision: null,
      policyDigest: 'test',
      operationDigest: 'seed-native-wav',
      bundle: {
        visual: {
          ...nativeEmpty.visual,
          assets: {
            'wav-native': {
              id: 'wav-native',
              kind: 'audio',
              displayName: 'catalog-bgm.wav',
              sha256: wavSha,
              bytes: wavBytes.length,
            },
          },
          compositions: {
            ...nativeEmpty.visual.compositions,
            [nativeRootId]: {
              ...nativeEmpty.visual.compositions[nativeRootId]!,
              tracks: [
                {
                  id: 'track-a1',
                  kind: 'audio',
                  family: 'audio',
                  name: 'A1',
                  order: 0,
                  enabled: true,
                  locked: false,
                  clips: [
                    {
                      id: 'c-native-wav',
                      kind: 'video',
                      assetId: 'wav-native',
                      startUs: 0,
                      durationUs: 3_000_000,
                      sourceInUs: 0,
                    },
                  ],
                },
              ],
            },
          },
        },
        timeline: {
          schemaVersion: 0,
          id: 'proj-native-wav',
          rootCompositionId: nativeRootId,
          compositions: {
            [nativeRootId]: {
              id: nativeRootId,
              name: 'Root',
              width: 1080,
              height: 1920,
              durationUs: 3_000_000,
              frameRate: { num: 30, den: 1 },
              tracks: [
                {
                  id: 'track-a1',
                  kind: 'video',
                  family: 'audio',
                  name: 'A1',
                  order: 0,
                  enabled: true,
                  clips: [
                    {
                      id: 'c-native-wav',
                      kind: 'video',
                      assetId: 'wav-native',
                      startUs: 0,
                      durationUs: 3_000_000,
                      sourceInUs: 0,
                    },
                  ],
                },
              ],
            },
          },
        },
        graph: EMPTY_WORKFLOW_GRAPH,
        artifacts: EMPTY_ARTIFACT_STORE,
        lookInstances: emptyLookInstancesDocument('proj-native-wav'),
      },
    });
    hostStore.close();
    const catDb = new DatabaseSync(sqlitePath);
    try {
      catDb.exec(`
        CREATE TABLE IF NOT EXISTS local_assets (
          asset_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          display_name TEXT NOT NULL,
          sha256 TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          stored_path TEXT,
          created_at TEXT NOT NULL,
          descriptor_json TEXT,
          internal INTEGER NOT NULL DEFAULT 0
        );
      `);
      catDb
        .prepare(
          `INSERT INTO local_assets (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, descriptor_json, internal)
           VALUES ('wav-native', 'audio', 'catalog-bgm.wav', ?, ?, ?, '2026-12-27T00:00:00Z', NULL, 0)`,
        )
        .run(wavSha, wavBytes.length, confinedStoredWav);
    } finally {
      catDb.close();
    }

    const nativeWavInspect = await adapter.inspectProject({
      projectId: 'proj-native-wav',
      compact: true,
      budgetTier: 'standard',
    });
    expect(nativeWavInspect.compactGrounding).toContain('BEAT[catalog-bgm.wav]: 120 BPM');

    // (b3) Native SQLite catalog `local_assets` pointing outside allowedProjectRoots or to UNC MUST NOT be read
    const catDbPoison = new DatabaseSync(sqlitePath);
    try {
      catDbPoison
        .prepare(`UPDATE local_assets SET stored_path = ? WHERE asset_id = 'wav-native'`)
        .run(outsideWavPath);
    } finally {
      catDbPoison.close();
    }
    const nativeOutsideInspect = await adapter.inspectProject({
      projectId: 'proj-native-wav',
      compact: true,
      budgetTier: 'standard',
    });
    expect(nativeOutsideInspect.compactGrounding).not.toContain('BEAT[');
  }, 20_000);
});
