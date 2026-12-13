import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readdirSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { expect, it, vi } from 'vitest';
import * as processTree from '@joy-media/joy-agent-engine/node';
import * as persistence from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import * as compositor from './film-render-compositor.js';
import { FolderFilmMedia, expectsVisibleSource } from './film-render-folder-media.js';
import {
  createProjectFolder,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { stageStockAssetInFolder } from './stock-project-import.js';
import { compileStockMediaInsert } from './edit-cmd.js';
import { runWorkprintRender, deliverOrStatusFilmJob } from './film-render.js';
import { executeFilmRenderPipeline, privateFilmStage } from './film-render-worker.js';
import { hasVisibleFilmContent } from './film-render-qc.js';
import { createNodeJoyMcpAdapter } from '../mcp/stdio-mcp-host.js';

it('samples subjects between stride-aligned columns on square outputs', () => {
  const width = 1024;
  const rgba = Buffer.alloc(width * width * 4);
  for (let y = 0; y < width; y++) rgba.fill(255, (y * width + 320) * 4, (y * width + 448) * 4);
  expect(hasVisibleFilmContent(rgba, 8, width, width)).toBe(true);
  expect(hasVisibleFilmContent(Buffer.alloc(rgba.length), 8, width, width)).toBe(false);
});

it('renders verified folder stock at fitted size, sampling the moving clip from its own start and preserving authored black', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-film-stock-'));
  const projectId = 'stock-film';
  try {
    const opened = await createProjectFolder(root, 'Stock', projectId);
    if (!opened.ok) throw new Error(opened.message);
    const folder = opened.value;
    const projectFolderRoot = folder.root;
    let head = {
      projectId,
      revision: 'seed',
      bundle: {
        ...createEmptyEditorProject({
          projectId,
          title: 'Stock',
          now: '2026-01-01T00:00:00Z',
          width: 320,
          height: 180,
          fps: 30,
          durationUs: 2_000_000,
        }),
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    };
    let videoFile = '';
    try {
      for (const kind of ['image', 'video'] as const) {
        const image = kind === 'image';
        const file = image ? 'square.jpg' : 'motion.mp4';
        const absolutePath = join(root, file);
        execFileSync(
          'ffmpeg',
          [
            '-v',
            'error',
            '-f',
            'lavfi',
            '-i',
            image
              ? 'color=red:s=360x360'
              : 'color=black:s=320x180:r=10:d=1,drawbox=color=white:t=fill:w=80:h=180:x=0:enable=between(n\\,2\\,4),drawbox=color=white:t=fill:w=80:h=180:x=240:enable=gte(n\\,5)',
            ...(image ? ['-frames:v', '1'] : ['-c:v', 'libx264']),
            absolutePath,
          ],
          { windowsHide: true },
        );
        const bytes = readFileSync(absolutePath);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const staged = await stageStockAssetInFolder(folder, head, {
          kind,
          assetId: 'asset-' + kind,
          stockId: 'stock-' + kind,
          provider: 'pexels',
          sha256,
          bytes: bytes.length,
          displayName: file,
          mimeType: image ? 'image/jpeg' : 'video/mp4',
          relativePath: file,
          absolutePath,
          // The provider reports the original dimensions for a smaller rendition.
          width: image ? 720 : 320,
          height: image ? 720 : 180,
          durationUs: 1_000_000,
          alreadyInLibrary: false,
          attribution: { provider: 'pexels', author: 'test' },
        });
        if (!image) videoFile = join(projectFolderRoot, 'assets', sha256 + '.bin');
        head = {
          ...head,
          bundle: compileStockMediaInsert(head, {
            asset: staged.asset,
            clipId: 'clip-' + kind,
            startUs: image ? 0 : 1_000_000,
            durationUs: 1_000_000,
          }).bundle,
        };
      }
      const saved = await withProjectFolderOperation(folder, projectId, true, (database) => {
        const store = new SqliteProjectHeadStore({ database });
        try {
          return store.commit({
            projectId,
            bundle: head.bundle,
            expectedRevision: null,
            requestKey: 'stock',
            operationDigest: 'stock',
            policyDigest: 'test',
          });
        } finally {
          store.close();
        }
      });
      if (!saved.ok) throw new Error(saved.message);
      head.revision = saved.value.resultingRevision;
    } finally {
      await folder.close();
    }
    // Freeze the real Worker during the first original.bin write. Its parent's
    // cancellation deadline must reclaim the private asset even without dispose().
    const killRoot = mkdtempSync(join(root, 'kill-'));
    const preload = join(killRoot, 'watch.mjs');
    const entry = join(killRoot, 'worker.mjs');
    const channel = randomUUID();
    const outputPath = join(killRoot, 'prior.mp4');
    writeFileSync(outputPath, 'prior-export');
    writeFileSync(
      preload,
      `
      import fs from 'node:fs/promises';
      import {isMainThread,BroadcastChannel} from 'node:worker_threads';
      import {syncBuiltinESMExports} from 'node:module';
      if(!isMainThread){
        const open=fs.open;
        fs.open=async function(path,flags,...rest){
          const handle=await open(path,flags,...rest);
          if(flags==='wx' && String(path).endsWith('original.bin')){
            const write=handle.write.bind(handle);
            handle.write=async (buf,offset,length,position)=>{
              const partial=await write(buf,offset,Math.max(1,Math.floor(length/2)),position);
              new BroadcastChannel('${channel}').postMessage({path,bytes:partial.bytesWritten});
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10000);
              return partial;
            };
          }
          return handle;
        };
        syncBuiltinESMExports();
      }
    `,
    );
    writeFileSync(
      entry,
      `
      import {runWorkprintRender} from '${new URL('../../dist/commands/film-render.js', import.meta.url).href}';
      import {BroadcastChannel} from 'node:worker_threads';
      import {writeFileSync} from 'node:fs';
      import {dirname,join} from 'node:path';
      const channel=new BroadcastChannel('${channel}');
      const controller=new AbortController();
      channel.onmessage=({data})=>{
        writeFileSync(join(dirname(data.path),'unrelated'),'do not delete');
        console.log(JSON.stringify(data));
        controller.abort();
      };
      try {await runWorkprintRender({...(${JSON.stringify({ sqlitePath: join(killRoot, 'worker.sqlite'), projectId, projectFolder: projectFolderRoot, outputPath, width: 320, height: 180 })}),abortSignal:controller.signal});}
      catch(error){console.log(error.code);}
      finally{channel.close();}
    `,
    );
    const log = execFileSync(process.execPath, ['--import', pathToFileURL(preload).href, entry], {
      cwd: killRoot,
      windowsHide: true,
      timeout: 25000,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: killRoot,
        USERPROFILE: killRoot,
        LOCALAPPDATA: killRoot,
        APPDATA: killRoot,
        TEMP: killRoot,
        TMP: killRoot,
      },
    });
    expect(log).toContain('RENDER_CANCELLED');
    const interrupted = JSON.parse(log.split('\n')[0]!) as { path: string; bytes: number };
    expect(interrupted.bytes).toBeGreaterThan(0);
    expect(existsSync(interrupted.path)).toBe(false);
    expect(readdirSync(join(interrupted.path, '..'))).toEqual(['unrelated']);
    expect(readFileSync(outputPath, 'utf8')).toBe('prior-export');
    // A detached master dies just after the resolver verifies a complete
    // original. Recovery elsewhere must find its claim in SQLite.
    const jobId = 'film-' + randomUUID().replace(/-/g, '').slice(0, 16);
    const sqlitePath = join(killRoot, 'master.sqlite');
    const specPath = join(killRoot, 'master.json');
    const stageDir = join(tmpdir(), '.joy-film-stage-' + jobId);
    await expect(deliverOrStatusFilmJob({ sqlitePath, jobId })).rejects.toThrow(/not found/);
    writeFileSync(
      specPath,
      JSON.stringify({
        jobId,
        runId: jobId,
        sqlitePath,
        stageDir,
        projectFolderRoot,
        projectId,
        expectedRevision: head.revision,
        preset: 'master',
        quality: 'standard',
        outputPath,
        artifactsDir: join(killRoot, 'qc'),
        artifactPrefix: '',
        width: 320,
        height: 180,
        deadlineMs: 15000,
        bundle: head.bundle,
      }),
    );
    const db = new DatabaseSync(sqlitePath);
    try {
      db.prepare(
        `INSERT INTO local_film_jobs(job_id,project_id,revision,preset,request_digest,status,spec_path,output_path,job_deadline_at,created_at,updated_at)
        VALUES(?,?,?,'master','folder','queued',?,?,?,?,?)`,
      ).run(
        jobId,
        projectId,
        head.revision,
        specPath,
        outputPath,
        Date.now() + 20000,
        Date.now(),
        Date.now(),
      );
      const crashed = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        import { StatementSync } from 'node:sqlite';
        import {runFilmWorkerSubcommand} from '${new URL('../../dist/commands/film-render.js', import.meta.url).href}';
        const run=StatementSync.prototype.run;
        StatementSync.prototype.run=function(...args){
          const result=run.apply(this,args);
          if(String(args[0]).startsWith('media:') && JSON.parse(args[1]).files[0]?.version) process.exit(86);
          return result;
        };
        process.exitCode=await runFilmWorkerSubcommand(['--spec',${JSON.stringify(specPath)}],{});
      `,
        ],
        {
          cwd: killRoot,
          windowsHide: true,
          timeout: 25000,
          encoding: 'utf8',
          env: {
            ...process.env,
            HOME: killRoot,
            USERPROFILE: killRoot,
            LOCALAPPDATA: killRoot,
            APPDATA: killRoot,
            TEMP: tmpdir(),
            TMP: tmpdir(),
          },
        },
      );
      expect(crashed.status, crashed.stderr).toBe(86);
      const recorded = JSON.parse(
        String(
          db.prepare("SELECT stage_json FROM film_output_stages WHERE role LIKE 'media:%'").get()
            ?.stage_json,
        ),
      ) as { dir: string; files: { sha256: string }[] };
      const copy = join(recorded.dir, 'original.bin');
      expect(createHash('sha256').update(readFileSync(copy)).digest('hex')).toBe(
        recorded.files[0]!.sha256,
      );
      expect(await deliverOrStatusFilmJob({ sqlitePath, jobId })).toMatchObject({
        status: 'failed',
        errorCode: 'WORKER_EXITED',
      });
      expect(existsSync(stageDir)).toBe(false);
      expect(readFileSync(outputPath, 'utf8')).toBe('prior-export');
    } finally {
      db.close();
      rmSync(stageDir, { recursive: true, force: true });
    }
    // Simulate a disposer that returns without removing its private copy.
    // A close error must still run encoder cleanup and journal reclamation.
    for (const rejectClose of [false, true]) {
      const runId = 'workprint-' + randomUUID().slice(0, 12);
      const stageDir = privateFilmStage(runId);
      const original = persistence.materializeProjectFolderAsset;
      const close = FolderFilmMedia.prototype.close;
      let copy = '';
      const materialize = vi
        .spyOn(persistence, 'materializeProjectFolderAsset')
        .mockImplementation(async (handle, query, scratch, signal, options) => {
          const register = options?.onCopyCreated;
          if (!register) return original(handle, query, scratch, signal, options);
          return original(handle, query, scratch, signal, {
            ...options,
            onCopyCreated(path, fd, asset) {
              copy = path;
              const claim = register(path, fd, asset);
              return {
                ...claim,
                dispose() {
                  /* leave cleanup to the journal */
                },
              };
            },
          });
        });
      const finish = vi
        .spyOn(FolderFilmMedia.prototype, 'close')
        .mockImplementationOnce(async function (this: FolderFilmMedia) {
          await close.call(this);
          if (rejectClose) throw Error('simulated media close failure');
        });
      const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
      try {
        await expect(
          executeFilmRenderPipeline({
            runId,
            stageDir,
            projectFolderRoot,
            projectId,
            expectedRevision: head.revision,
            preset: 'workprint',
            quality: 'standard',
            outputPath,
            artifactsDir: join(killRoot, 'close-qc'),
            artifactPrefix: '',
            width: 320,
            height: 180,
            deadlineMs: 15000,
            endSec: 0.3,
            bundle: head.bundle,
            simulateWriteErrorCode: 'ENOSPC',
          }),
        ).rejects.toThrow(/ENOSPC/);
        if (rejectClose) {
          expect(warn).toHaveBeenCalledWith(
            'Render cleanup also failed. The original render error was preserved.',
            { code: 'JOY_RENDER_CLEANUP_FAILED' },
          );
        } else {
          expect(warn).not.toHaveBeenCalled();
        }
        expect(copy).not.toBe('');
        expect(existsSync(copy)).toBe(false);
        expect(existsSync(stageDir)).toBe(false);
        expect(readFileSync(outputPath, 'utf8')).toBe('prior-export');
      } finally {
        warn.mockRestore();
        finish.mockRestore();
        materialize.mockRestore();
        rmSync(stageDir, { recursive: true, force: true });
      }
    }
    const render = (name: string, startSec = 0) =>
      runWorkprintRender({
        projectId,
        projectFolder: projectFolderRoot,
        sqlitePath: join(root, 'film.sqlite'),
        expectedRevision: head.revision,
        quality: 'standard',
        outputPath: join(root, name + '.mp4'),
        width: 320,
        height: 180,
        startSec,
        stageLimitMs: 20000,
      });
    const decode = (path: string) =>
      execFileSync(
        'ffmpeg',
        ['-v', 'error', '-i', path, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
        { windowsHide: true, maxBuffer: 12000000 },
      );
    const adapter = createNodeJoyMcpAdapter({
      sqlitePath: join(root, 'film.sqlite'),
      allowedProjectRoots: [root],
      allowedOutputRoots: [root],
    });
    await adapter.openProject({ projectPath: projectFolderRoot });
    const result = await adapter.renderProject({
      projectId,
      expectedRevision: head.revision,
      idempotencyKey: 'full',
      preset: 'workprint',
      format: 'mp4',
      outputPath: join(root, 'full.mp4'),
      width: 320,
      height: 180,
    });
    expect(result.status).toBe('completed');
    expect(result.frameCount).toBe(60);
    const rgb = decode(result.outputPath);
    const red = (n: number, x: number) => rgb[((n * 180 + 90) * 320 + x) * 3]!;
    expect(red(0, 20)).toBeLessThan(12);
    expect(red(0, 80)).toBeGreaterThan(220);
    expect(red(29, 240)).toBeGreaterThan(220);
    expect(red(30, 40)).toBeLessThan(12);
    expect(red(35, 40)).toBeLessThan(12);
    expect(red(36, 40)).toBeGreaterThan(220);
    expect(red(44, 280)).toBeLessThan(12);
    expect(red(45, 40)).toBeLessThan(12);
    expect(red(59, 280)).toBeGreaterThan(220);
    // Drop a known bright frame after source decode. The encoded frame must fail QC
    // even though the compositor itself has supplied a completely black buffer.
    const compose = compositor.composeFilmFrameAtIndex;
    const spy = vi
      .spyOn(compositor, 'composeFilmFrameAtIndex')
      .mockImplementationOnce((...args) => {
        const frame = compose(...args);
        frame.rgba.fill(0);
        return frame;
      });
    try {
      await expect(render('lost-layer')).rejects.toThrow(/MEDIA_UNEXPECTED_BLACK_FRAME: 0/);
      expect(existsSync(join(root, 'lost-layer.mp4'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
    await checkRetimeAndLayerOrder(head.bundle, projectId, projectFolderRoot, root);
    await checkMixedImages(head.bundle, projectId, projectFolderRoot, root, decode);
    const excerpt = decode((await render('excerpt', 1.6)).outputPath);
    expect(excerpt[(90 * 320 + 280) * 3]).toBeGreaterThan(220);
    writeFileSync(videoFile, 'corrupt');
    await expect(render('broken')).rejects.toThrow(/MEDIA/);
    expect(existsSync(join(root, 'broken.mp4'))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);

async function checkMixedImages(
  bundle: ProjectDocumentBundle,
  projectId: string,
  projectFolderRoot: string,
  root: string,
  decode: (path: string) => Buffer,
) {
  const opened = await persistence.openProjectFolder(projectFolderRoot, projectId, 'write');
  if (!opened.ok) throw new Error(opened.message);
  const assetId = 'static-png';
  const stage = async (id: string, color: string) => {
    const path = join(root, color + '.png');
    execFileSync(
      'ffmpeg',
      ['-v', 'error', '-f', 'lavfi', '-i', 'color=' + color + ':s=64x48', '-frames:v', '1', path],
      { windowsHide: true },
    );
    const imported = await persistence.importProjectFolderAsset(opened.value, {
      id,
      kind: 'image',
      path,
      displayName: color,
      mimeType: 'image/png',
    });
    if (!imported.ok) throw new Error(imported.message);
    return {
      id,
      kind: 'image' as const,
      displayName: color,
      bytes: imported.value.bytes,
      sha256: imported.value.sha256,
      descriptor: { mimeType: 'image/png' },
    };
  };
  const [cyan, black] = await (async () => {
    try {
      return [await stage(assetId, 'cyan'), await stage('black-png', 'black')] as const;
    } finally {
      await opened.value.close();
    }
  })();
  const { visual } = bundle;
  const parent = visual.compositions[visual.rootCompositionId]!;
  const baseTrack = parent.tracks[0]!;
  const image = (id: string, x: number) => ({
    id,
    assetId,
    kind: 'image' as const,
    transform: {
      x,
      y: 12,
      scaleX: 1,
      scaleY: 1,
      opacity: 1,
      rotationDeg: 0,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    },
  });
  const mixed: ProjectDocumentBundle = {
    ...bundle,
    visual: {
      ...visual,
      assets: {
        ...visual.assets,
        [assetId]: cyan,
        [black.id]: black,
      },
      visualObjects: {
        ...visual.visualObjects,
        logo: image('logo', 2),
        badge: image('badge', 254),
        universal: image('universal', 190),
      },
      universalTimeline: {
        ...visual.universalTimeline!,
        items: [
          ...visual.universalTimeline!.items,
          {
            id: 'only-universal',
            compositionId: 'child',
            trackId: 'child-track',
            elementKind: 'image',
            source: { kind: 'object', id: 'universal' },
            startUs: 350000,
            durationUs: 200000,
            withinTrackOrder: 1,
          },
          {
            id: 'universal-child-asset',
            compositionId: 'child',
            trackId: 'child-track',
            elementKind: 'image',
            source: { kind: 'asset', id: assetId },
            startUs: 570_000,
            durationUs: 30_000,
            withinTrackOrder: 2,
          },
        ],
      },
      pluginData: {
        ...visual.pluginData,
        'joy.clipObjects': {
          ...(visual.pluginData['joy.clipObjects'] as Record<string, string>),
          'nested-image': 'badge',
        },
      },
      compositions: {
        ...visual.compositions,
        [parent.id]: {
          ...parent,
          tracks: [
            ...parent.tracks,
            {
              ...baseTrack,
              id: 'nested-track',
              order: 4,
              clips: [
                {
                  id: 'ref',
                  kind: 'composition',
                  compositionId: 'child',
                  childOffsetUs: 250_000,
                  startUs: 1_000_000,
                  durationUs: 500_000,
                },
              ],
            },
          ],
        },
        child: {
          ...parent,
          id: 'child',
          tracks: [
            {
              ...baseTrack,
              id: 'child-track',
              order: 2,
              clips: [
                {
                  id: 'nested-image',
                  kind: 'video',
                  assetId,
                  startUs: 250_000,
                  durationUs: 500_000,
                  sourceInUs: 0,
                },
                {
                  id: 'classic-child-asset',
                  kind: 'video',
                  assetId,
                  startUs: 600_000,
                  durationUs: 100_000,
                  sourceInUs: 0,
                },
              ],
            },
            {
              ...baseTrack,
              id: 'child-underlay',
              order: 1,
              clips: [
                {
                  id: 'classic-child-underlay',
                  kind: 'video',
                  assetId: black.id,
                  startUs: 570_000,
                  durationUs: 180_000,
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    },
  };
  const outputPath = join(root, 'mixed.mp4');
  const spec = {
    projectId,
    projectFolderRoot,
    runId: 'mixed',
    expectedRevision: 'mixed',
    preset: 'workprint',
    quality: 'standard',
    outputPath,
    artifactsDir: join(root, 'mixed-qc'),
    artifactPrefix: '',
    width: 320,
    height: 180,
    bundle: mixed,
    deadlineMs: 20000,
  } as const;
  await executeFilmRenderPipeline(spec);
  const rgb = decode(outputPath);
  const pixel = (n: number, x: number, y: number) => [
    ...rgb.subarray(((n * 180 + y) * 320 + x) * 3, ((n * 180 + y) * 320 + x) * 3 + 3),
  ];
  for (const frame of [0, 29, 30, 59]) {
    const [red, green, blue] = pixel(frame, 35, 28);
    expect(red).toBeLessThan(20);
    expect(green).toBeGreaterThan(220);
    expect(blue).toBeGreaterThan(220);
  }
  expect(pixel(0, 280, 28)[1]).toBeLessThan(20);
  // The child's local interval [0.25, 0.75) maps to root [1, 1.5).
  expect(pixel(12, 280, 28)[1]).toBeLessThan(20);
  expect(pixel(29, 280, 28)[1]).toBeLessThan(20);
  expect(pixel(30, 280, 28)[1]).toBeGreaterThan(220);
  expect(pixel(44, 280, 28)[1]).toBeGreaterThan(220);
  expect(pixel(45, 280, 28)[0]).toBeGreaterThan(220);
  expect(pixel(32, 215, 28)[1]).toBeLessThan(20);
  expect(pixel(33, 215, 28)[1]).toBeGreaterThan(220);
  expect(pixel(39, 215, 28)[1]).toBeLessThan(20);
  expect(pixel(0, 150, 90)[0]).toBeGreaterThan(220);
  expect(pixel(30, 280, 90)[0]).toBeLessThan(20);
  expect(pixel(59, 280, 90)[0]).toBeGreaterThan(220);
  // Unbound asset placements are fitted at the child clock for both document shapes.
  expect(pixel(39, 150, 90)[1]).toBeLessThan(20);
  expect(pixel(40, 150, 90)[1]).toBeGreaterThan(220);
  expect(pixel(42, 150, 90)[1]).toBeGreaterThan(220);
  expect(pixel(44, 150, 90)[1]).toBeLessThan(20);
  // The lower asset-only track must stay behind the upper bound badge.
  expect(pixel(44, 265, 28)[1]).toBeGreaterThan(220);
  // An intentional full-frame opaque black overlay must survive decoded-output QC.
  const overlay = image('blackout', 0);
  const blackoutPath = join(root, 'blackout.mp4');
  await executeFilmRenderPipeline({
    ...spec,
    runId: 'blackout',
    outputPath: blackoutPath,
    endSec: 0.5,
    artifactsDir: join(root, 'blackout-qc'),
    bundle: {
      ...mixed,
      visual: {
        ...mixed.visual,
        assets: { ...mixed.visual.assets, [black.id]: black },
        visualObjects: {
          ...mixed.visual.visualObjects,
          blackout: {
            ...overlay,
            assetId: black.id,
            transform: { ...overlay.transform, y: 0, scaleX: 5, scaleY: 3.75 },
          },
        },
      },
    },
  });
  const blackPixels = decode(blackoutPath);
  expect(blackPixels.length).toBe(15 * 320 * 180 * 3);
  expect(blackPixels.every((value) => value < 12)).toBe(true);
}

async function checkRetimeAndLayerOrder(
  bundle: ProjectDocumentBundle,
  projectId: string,
  folderPath: string,
  root: string,
) {
  const { timeline, visual } = bundle;
  const comp = timeline.compositions[timeline.rootCompositionId]!;
  const plan = compositor.planFilmProgramAndRange(bundle, {
    preset: 'workprint',
    quality: 'standard',
    width: 320,
    height: 180,
    rateSpec: '60/1',
  });
  for (const [rate, count] of [
    [2, 30],
    [0.5, 60],
    [-1, 60],
  ] as const) {
    const opened = await persistence.openProjectFolder(folderPath, projectId, 'read-only');
    if (!opened.ok) throw new Error(opened.message);
    const tracks = comp.tracks.map((track) => ({
      ...track,
      clips: track.clips.map((clip) =>
        clip.id !== 'clip-video'
          ? clip
          : {
              ...clip,
              sourceInUs: rate < 0 ? 983334 : 0,
              playbackRate: Math.abs(rate),
              reversed: rate < 0,
            },
      ),
    }));
    const retimed = {
      ...bundle,
      timeline: { ...timeline, compositions: { [comp.id]: { ...comp, tracks } } },
    };
    const media = new FolderFilmMedia(
      opened.value,
      retimed,
      root,
      plan,
      new AbortController().signal,
    );
    const spawn = vi.spyOn(processTree, 'spawnManagedTreeProcess');
    const verify = vi.spyOn(persistence, 'materializeProjectFolderAsset');
    try {
      for (let i = 0; i < count; i++) {
        const frames = await media.frame(60 + i);
        const video = frames.clips.get('clip-video')!;
        const t = rate < 0 ? (59 - i) / 60 : (i * rate) / 60;
        const left = video.rgba[(90 * 320 + 40) * 4]!;
        const right = video.rgba[(90 * 320 + 280) * 4]!;
        expect(left > 220, 'left at ' + rate + 'x frame ' + i).toBe(t >= 0.2 && t < 0.5);
        expect(right > 220, 'right at ' + rate + 'x frame ' + i).toBe(t >= 0.5);
      }
      // Discontinuous seek back to the same asset must reuse its verified copy.
      const videoFrames = await media.frame(60);
      // The 60-frame reverse run crosses the 32-frame window boundary.
      expect(spawn.mock.calls.filter(([cmd]) => basename(cmd, '.exe') === 'ffmpeg')).toHaveLength(
        rate < 0 ? 3 : 2,
      );
      expect(verify).toHaveBeenCalledTimes(1);
      if (rate !== 2) continue;
      const imageFrames = await media.frame(0);
      const image = imageFrames.clips.get('clip-image')!;
      expect(expectsVisibleSource(bundle, plan, 0, imageFrames)).toBe(true);
      const obj = visual.visualObjects[image.objectId!]!;
      const bright = {
        ...obj,
        id: 'bright',
        transform: { ...obj.transform, x: 0, y: 0, scaleX: 320 / 720, scaleY: 180 / 720 },
      };
      const covered: ProjectDocumentBundle = {
        ...bundle,
        visual: {
          ...visual,
          visualObjects: {
            bright,
            cover: {
              id: 'cover',
              kind: 'shape',
              shape: 'rectangle',
              transform: { ...bright.transform, scaleX: 3.2, scaleY: 1.8 },
            },
          },
        },
      };
      const direct = {
        clips: new Map(),
        objects: new Map([['bright', { ...image, objectId: 'bright' }]]),
      };
      expect(expectsVisibleSource(covered, plan, 0, direct)).toBe(false);
      for (const props of [{ opacity: 0 }, { x: 500 }]) {
        const changed = {
          ...bundle,
          visual: {
            ...visual,
            visualObjects: {
              ...visual.visualObjects,
              [obj.id]: { ...obj, transform: { ...obj.transform, ...props } },
            },
          },
        };
        expect(expectsVisibleSource(changed, plan, 0, imageFrames)).toBe(false);
      }
      const vcomp = visual.compositions[visual.rootCompositionId]!;
      const lower = vcomp.tracks.find((track) => track.id === 'track-0')!;
      const overlay = {
        ...lower,
        id: 'graphic',
        order: lower.order + 1,
        clips: [
          {
            id: 'graphic-clip',
            kind: 'video' as const,
            assetId: 'graphic-asset',
            startUs: 0,
            durationUs: 2_000_000,
            sourceInUs: 0,
          },
        ],
      };
      const { objectId: _, ...unbound } = image;
      const tl = visual.universalTimeline!;
      const layered: ProjectDocumentBundle = {
        ...bundle,
        visual: {
          ...visual,
          visualObjects: {
            box: {
              id: 'box',
              kind: 'shape',
              shape: 'rectangle',
              transform: { ...obj.transform, x: 110, y: 30, scaleX: 1, scaleY: 1 },
            },
          },
          pluginData: { ...visual.pluginData, 'joy.clipObjects': { 'graphic-clip': 'box' } },
          compositions: { [vcomp.id]: { ...vcomp, tracks: [...vcomp.tracks, overlay] } },
          universalTimeline: {
            ...tl,
            items: [
              ...tl.items,
              {
                id: 'graphic-clip',
                elementKind: 'shape',
                compositionId: vcomp.id,
                trackId: overlay.id,
                startUs: 0,
                durationUs: 2_000_000,
                source: { kind: 'object', id: 'box' },
                withinTrackOrder: 0,
              },
            ],
          },
        },
      };
      const pixels = compositor.composeFilmFrameAtIndex(
        layered,
        plan,
        { images: new Map(), audioStereo: new Map(), sceneTextures: new Map() },
        [],
        0,
        { clips: new Map([['clip-image', unbound]]), objects: new Map() },
      ).rgba;
      expect(pixels[(90 * 320 + 80) * 4]).toBeGreaterThan(220);
      expect(pixels[(90 * 320 + 150) * 4 + 1]).toBeGreaterThan(150);
      const lowerShape = {
        ...layered,
        visual: {
          ...layered.visual,
          compositions: {
            [vcomp.id]: {
              ...vcomp,
              tracks: [...vcomp.tracks, { ...overlay, order: lower.order - 1 }],
            },
          },
        },
      };
      const below = compositor.composeFilmFrameAtIndex(
        lowerShape,
        plan,
        { images: new Map(), audioStereo: new Map(), sceneTextures: new Map() },
        [],
        0,
        { clips: new Map([['clip-image', unbound]]), objects: new Map() },
      ).rgba;
      expect(below[(90 * 320 + 150) * 4 + 1]).toBeLessThan(20);
      for (const [scene, above] of [
        [lowerShape, false],
        [layered, true],
      ] as const) {
        const video = compositor.composeFilmFrameAtIndex(
          scene,
          plan,
          { images: new Map(), audioStereo: new Map(), sceneTextures: new Map() },
          [],
          60,
          videoFrames,
        ).rgba;
        expect(video[(90 * 320 + 150) * 4 + 1]! > 150).toBe(above);
      }

      // An unbound background precedes the controller in authored IR order.
      const background: ProjectDocumentBundle = {
        ...bundle,
        visual: {
          ...visual,
          visualObjects: { ...layered.visual.visualObjects, ...visual.visualObjects },
        },
      };
      const ordered = compositor.composeFilmFrameAtIndex(
        background,
        plan,
        { images: new Map(), audioStereo: new Map(), sceneTextures: new Map() },
        [],
        0,
        imageFrames,
      ).rgba;
      expect(ordered[(90 * 320 + 150) * 4 + 1]).toBeLessThan(20);
    } finally {
      spawn.mockRestore();
      verify.mockRestore();
      await media.close();
    }
  }
}
