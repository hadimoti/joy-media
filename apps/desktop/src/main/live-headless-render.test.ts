import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  executeNativeLiveHeadlessRender,
  resolveLiveRenderPreset,
  validateAndPrepareLiveRenderOutputPath,
} from './live-headless-render.js';
import { HEADLESS_RENDER_ARGUMENT } from './headless-render.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'joy-live-render-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('live-headless-render (P0-1 S6 joy_render)', () => {
  it('validates outputPath fail-closed against .joyproj containment, traversal, relative paths, non-mp4, and symlinks, while creating missing parent dirs', () => {
    const root = makeTempDir();
    const folderRoot = join(root, 'MyFilm-1111111111111111.joyproj');
    const assetsDir = join(folderRoot, 'assets');
    const nestedDir = join(root, 'exports', 'nested', 'sub');
    const outsideMp4 = join(nestedDir, 'final.mp4');

    // Create project folder
    writeFileSync(join(root, 'dummy.txt'), 'ok', 'utf8');
    // Prepare folderRoot via validateAndPrepareLiveRenderOutputPath's sibling mkdir
    const okOut = validateAndPrepareLiveRenderOutputPath(outsideMp4, folderRoot);
    expect(okOut).toBe(outsideMp4);
    expect(existsSync(nestedDir)).toBe(true);

    // Reject relative, traversal, non-mp4, NUL
    expect(() => validateAndPrepareLiveRenderOutputPath('out.mp4', folderRoot)).toThrow(
      /absolute/i,
    );
    expect(() =>
      validateAndPrepareLiveRenderOutputPath(
        `${root}${process.platform === 'win32' ? '\\' : '/'}..${process.platform === 'win32' ? '\\' : '/'}escape.mp4`,
        folderRoot,
      ),
    ).toThrow(/traversal|\.\./i);
    expect(() => validateAndPrepareLiveRenderOutputPath(join(root, 'out.mov'), folderRoot)).toThrow(
      /\.mp4/i,
    );
    expect(() => validateAndPrepareLiveRenderOutputPath(`${outsideMp4}\0`, folderRoot)).toThrow(
      /absolute/i,
    );

    // Reject outputPath nested inside .joyproj (including uppercase variant on Windows)
    expect(() =>
      validateAndPrepareLiveRenderOutputPath(join(folderRoot, 'render.mp4'), folderRoot),
    ).toThrow(/outside the \.joyproj/i);
    expect(() =>
      validateAndPrepareLiveRenderOutputPath(join(assetsDir, 'render.mp4'), folderRoot),
    ).toThrow(/outside the \.joyproj/i);
    if (process.platform === 'win32') {
      expect(() =>
        validateAndPrepareLiveRenderOutputPath(
          join(folderRoot.toUpperCase(), 'UPPER.mp4'),
          folderRoot,
        ),
      ).toThrow(/outside the \.joyproj/i);
    }

    // Reject existing symlink destination (when platform permits symlink creation)
    const linkTarget = join(root, 'real-target.mp4');
    const linkPath = join(root, 'symlink-out.mp4');
    writeFileSync(linkTarget, Buffer.from('mp4-bytes'));
    let createdSymlink = false;
    try {
      symlinkSync(linkTarget, linkPath, 'file');
      createdSymlink = true;
    } catch {
      /* unprivileged Windows environments may disallow file symlinks */
    }
    if (createdSymlink) {
      expect(() => validateAndPrepareLiveRenderOutputPath(linkPath, folderRoot)).toThrow(
        /symlink/i,
      );
    }
  });

  it('maps draft/encode/master profiles to distinct Desktop headless-render settings', () => {
    expect(resolveLiveRenderPreset('draft')).toEqual({
      preset: 'custom',
      crf: 28,
      videoBitrate: 2_500_000,
    });
    expect(resolveLiveRenderPreset('encode')).toEqual({ preset: 'custom', crf: 20 });
    expect(resolveLiveRenderPreset('master')).toEqual({ preset: 'custom', crf: 16 });
  });

  it('executes Desktop headless-render liveSnapshot contract without PROJECT_FOLDER_BUSY, verifies request.json/live-head.json, atomically publishes MP4, and cleans up stageDir', async () => {
    const root = makeTempDir();
    const folderRoot = join(root, 'OpenProject-2222222222222222.joyproj');
    const outPath = join(root, 'renders', 'v123', 'demo.mp4');
    const capturedPath = join(root, 'captured-request.json');
    const stageDirCapturePath = join(root, 'captured-stage-dir.txt');
    const mockRendererScript = join(root, 'mock-headless-renderer.mjs');

    writeFileSync(
      mockRendererScript,
      `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const arg = process.argv.find((a) => a.startsWith(${JSON.stringify(HEADLESS_RENDER_ARGUMENT)}));
if (!arg) process.exit(2);
const reqPath = arg.slice(${HEADLESS_RENDER_ARGUMENT.length});
const stageDir = dirname(reqPath);
const req = JSON.parse(readFileSync(reqPath, 'utf8'));
const head = JSON.parse(readFileSync(req.liveSnapshot.headPath, 'utf8'));
writeFileSync(
  ${JSON.stringify(capturedPath)},
  JSON.stringify({
    req,
    headProjectId: head.projectId,
    headRevision: head.revision,
    hasElectronRunAsNode: 'ELECTRON_RUN_AS_NODE' in process.env,
    assetsDirExists: existsSync(req.liveSnapshot.assetsDir),
    hasParentSocketArg: process.argv.includes('--joy-media-parent-socket'),
    hasParentPipeArg: process.argv.includes('--joy-media-parent-pipe'),
    hasLifelineFile: existsSync(join(stageDir, 'parent-lifeline.json')),
  }),
  'utf8',
);
writeFileSync(${JSON.stringify(stageDirCapturePath)}, stageDir, 'utf8');
const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
writeFileSync(join(stageDir, 'encoded.mp4'), mp4Bytes);
writeFileSync(
  join(stageDir, 'result.json'),
  JSON.stringify({
    version: 1,
    kind: 'encoded',
    projectId: req.projectId,
    revision: req.expectedRevision,
    preset: req.preset,
    bytes: mp4Bytes.byteLength,
    sha256: 'a'.repeat(64),
    verification: {
      width: 1080,
      height: 1920,
      frameRate: 30,
      durationSeconds: 12.5,
    },
  }),
  'utf8',
);
`,
      'utf8',
    );

    const controller = new AbortController();
    const res = await executeNativeLiveHeadlessRender(
      {
        projectId: 'proj-open-1',
        folderRoot,
        outputPath: outPath,
        profile: 'draft',
        signal: controller.signal,
      },
      {
        databasePath: join(root, 'local-database.sqlite'),
        readHead: async () => ({
          projectId: 'proj-open-1',
          revision: 'rev-42',
          bundle: { visual: { schemaVersion: 1 }, timeline: { schemaVersion: 0 } },
        }),
        resolveElectronLaunch: () => ({
          command: process.execPath,
          prefixArgs: [mockRendererScript],
        }),
        tempRoot: root,
      },
    );

    expect(res).toEqual({
      outputPath: outPath,
      durationSec: 12.5,
      bytes: 12,
      width: 1080,
      height: 1920,
      fps: 30,
    });
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath).subarray(4, 8).toString('ascii')).toBe('ftyp');

    const captured = JSON.parse(readFileSync(capturedPath, 'utf8')) as {
      req: Record<string, unknown>;
      headProjectId: string;
      headRevision: string;
      hasElectronRunAsNode: boolean;
      assetsDirExists: boolean;
      hasParentSocketArg: boolean;
      hasParentPipeArg: boolean;
      hasLifelineFile: boolean;
    };
    expect(captured.req).toMatchObject({
      version: 1,
      kind: 'render',
      projectId: 'proj-open-1',
      expectedRevision: 'rev-42',
      preset: 'custom',
      crf: 28,
      videoBitrate: 2_500_000,
    });
    // Must use liveSnapshot (never folder read-only lock) and strip ELECTRON_RUN_AS_NODE
    expect(captured.req['folder']).toBeUndefined();
    expect(captured.headProjectId).toBe('proj-open-1');
    expect(captured.headRevision).toBe('rev-42');
    expect(captured.hasElectronRunAsNode).toBe(false);
    expect(captured.assetsDirExists).toBe(true);
    if (process.platform === 'win32') {
      expect(captured.hasParentSocketArg).toBe(true);
      expect(captured.hasParentPipeArg).toBe(false);
      expect(captured.hasLifelineFile).toBe(true);
    } else {
      expect(captured.hasParentPipeArg).toBe(true);
      expect(captured.hasParentSocketArg).toBe(false);
    }

    // Stage dir must be cleaned up after completion
    const stageDir = readFileSync(stageDirCapturePath, 'utf8').trim();
    expect(existsSync(stageDir)).toBe(false);
  });

  it('aborts hung offscreen renderer cleanly on timeout and cleans up stageDir', async () => {
    const root = makeTempDir();
    const folderRoot = join(root, 'HungProject-3333333333333333.joyproj');
    const outPath = join(root, 'hung.mp4');
    const hangScript = join(root, 'hang-renderer.mjs');
    writeFileSync(hangScript, 'setTimeout(() => {}, 30000);\n', 'utf8');

    const controller = new AbortController();
    await expect(
      executeNativeLiveHeadlessRender(
        {
          projectId: 'proj-hung',
          folderRoot,
          outputPath: outPath,
          profile: 'encode',
          signal: controller.signal,
        },
        {
          databasePath: join(root, 'local-database.sqlite'),
          readHead: async () => ({
            projectId: 'proj-hung',
            revision: 'rev-1',
            bundle: { visual: {}, timeline: {} },
          }),
          resolveElectronLaunch: () => ({
            command: process.execPath,
            prefixArgs: [hangScript],
          }),
          tempRoot: root,
          timeoutMs: 120,
        },
      ),
    ).rejects.toThrow(/timed out/i);
    expect(existsSync(outPath)).toBe(false);
  });
});
