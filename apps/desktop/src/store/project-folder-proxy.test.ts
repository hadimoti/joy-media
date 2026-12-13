import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createFolderProject,
  SqliteProjectFolderCatalog,
} from '@joy-media/project-persistence/desktop';
import { createProjectFolderWorkerRuntime } from './project-folder-worker.js';
import { FolderProxyCache, generateFolderProxy } from './project-folder-proxy.js';

it('preserves synthetic variable frame intervals and omits audio from the proxy', async () => {
  const fixture = spawnSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=160x120:rate=10:duration=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=1',
      '-vf',
      "select='eq(n,0)+eq(n,1)+eq(n,4)+eq(n,9)'",
      '-fps_mode',
      'passthrough',
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      '-movflags',
      'frag_keyframe+empty_moov',
      '-f',
      'mp4',
      'pipe:1',
    ],
    { timeout: 15000 },
  );
  expect(fixture.status).toBe(0);
  const proxy = await generateFolderProxy(fixture.stdout, 60);
  const probe = (bytes: Uint8Array) => {
    const result = spawnSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type:frame=best_effort_timestamp_time',
        '-select_streams',
        'v:0',
        '-of',
        'json',
        'pipe:0',
      ],
      { input: bytes },
    );
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout.toString()).frames.map(
      (frame: { best_effort_timestamp_time: string }) => Number(frame.best_effort_timestamp_time),
    );
  };
  const originalTimes: number[] = probe(fixture.stdout);
  const proxyTimes: number[] = probe(proxy);
  expect(originalTimes).toHaveLength(4);
  expect(
    originalTimes.slice(1).map((time, i) => Math.round((time - originalTimes[i]!) * 1000)),
  ).toEqual([100, 300, 500]);
  expect(proxyTimes).toHaveLength(originalTimes.length);
  for (let i = 0; i < originalTimes.length; i++)
    expect(proxyTimes[i]!).toBeCloseTo(originalTimes[i]!, 3);
  const streams = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', 'pipe:0'],
    { input: proxy },
  );
  expect(streams.status).toBe(0);
  expect(JSON.parse(streams.stdout.toString()).streams).toEqual([{ codec_type: 'video' }]);
});

it('generates and rebuilds a proxy from a declared owned synthetic video', async () => {
  const root = mkdtempSync(
    join(qualifiedTestRoot(), 'joy-proxy-test-'),
  );
  const projectsRoot = join(root, 'projects'),
    scratch = join(root, 'scratch');
  mkdirSync(projectsRoot);
  mkdirSync(scratch);
  const fixture = spawnSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=160x120:rate=5',
    '-t',
    '1',
    '-vf',
    'setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
    '-c:v',
    'libx264',
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-colorspace',
    'bt709',
    '-color_range',
    'tv',
    '-movflags',
    'frag_keyframe+empty_moov',
    '-f',
    'mp4',
    'pipe:1',
  ]);
  expect(fixture.status).toBe(0);
  const failedCache = new FolderProxyCache(scratch);
  for (let i = 0; i < 9; i++) {
    const invalid = Buffer.from(`invalid synthetic video ${i}`);
    await expect(
      failedCache.getOrCreate(invalid, createHash('sha256').update(invalid).digest('hex'), 60),
    ).rejects.toThrow();
  }
  const original = fixture.stdout,
    sha256 = createHash('sha256').update(original).digest('hex');
  expect((await failedCache.getOrCreate(original, sha256, 60)).byteLength).toBeGreaterThan(0);
  const failedCacheDirectory = readdirSync(scratch)[0];
  const projectId = 'proxy-fixture',
    catalogPath = join(root, 'catalog.sqlite');
  const asset = {
    id: 'video',
    kind: 'video' as const,
    displayName: 'video.mp4',
    bytes: original.length,
    sha256,
    descriptor: { mimeType: 'video/mp4' },
  };
  const empty = createEmptyEditorProject({
    projectId,
    title: 'Proxy fixture',
    now: '2026-11-29T00:00:00Z',
    width: 320,
    height: 180,
    fps: 30,
  });
  const bundle = {
    timeline: empty.timeline,
    visual: { ...empty.visual, assets: { video: asset } },
    lookInstances: emptyLookInstancesDocument(projectId),
  };
  const created = await createFolderProject({
    catalogPath,
    projectsRoot,
    title: empty.visual.title,
    commit: {
      projectId,
      requestKey: 'create',
      expectedRevision: null,
      policyDigest: 'test',
      operationDigest: 'test',
      bundle,
    },
    originals: [{ assetId: asset.id, bytes: original }],
  });
  if (!created.ok) throw new Error(created.message);
  const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
  const folder = catalog.list()[0]!.root;
  catalog.close();
  const originalPath = join(folder, 'assets', sha256 + '.bin');
  const signals: AbortSignal[] = [];
  const completions: Array<(data: Uint8Array) => void> = [];
  const worker = createProjectFolderWorkerRuntime(
    { catalogPath, projectsRoot, previewScratchRoot: scratch },
    (_source, _sha, _height, signal) =>
      new Promise((resolve, reject) => {
        signals.push(signal);
        completions.push(resolve);
        signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      }),
  );
  let n = 0;
  const call = (payload: unknown, id = projectId) =>
    worker.dispatch({
      version: 1,
      requestId: 'proxy-' + ++n,
      projectId: id,
      operation: 'media.proxy',
      payload,
    });
  const request = (
    operation:
      | 'head.read'
      | 'head.commit'
      | 'media.proxy.start'
      | 'media.proxy.status'
      | 'media.proxy.cancel'
      | 'media.proxy.release'
      | 'close',
    payload: unknown,
    id = projectId,
  ) => worker.dispatch({ version: 1, requestId: 'job-' + ++n, projectId: id, operation, payload });
  try {
    expect(await call({ assetId: 'video', maxHeight: 60, path: originalPath })).toMatchObject({
      ok: false,
      code: 'invalid-input',
    });
    expect(await call({ assetId: 'video', maxHeight: 0 })).toMatchObject({
      ok: false,
      code: 'invalid-input',
    });
    expect(await call({ assetId: 'missing', maxHeight: 60 })).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { kind: 'unavailable' } },
    });
    expect(await call({ assetId: 'video', maxHeight: 60 }, 'other')).toMatchObject({
      ok: true,
      value: { kind: 'unbound' },
    });
    const first = await call({ assetId: 'video', maxHeight: 60 });
    expect(first).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { kind: 'ready', sourceSha256: sha256 } },
    });
    const bytes = (first as { value: { value: { data: Uint8Array } } }).value.value.data;
    const probe = spawnSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=codec_name,height',
        '-of',
        'json',
        'pipe:0',
      ],
      { input: bytes },
    );
    expect(probe.status).toBe(0);
    expect(JSON.parse(probe.stdout.toString()).streams).toMatchObject([
      { codec_name: 'h264', height: 60 },
    ]);
    const cache = join(
      scratch,
      readdirSync(scratch).find(
        (name) => name.startsWith('joy-proxy-') && name !== failedCacheDirectory,
      )!,
    );
    const entry = join(cache, readdirSync(cache)[0]!);
    expect((await call({ assetId: 'video', maxHeight: 60 }))?.ok).toBe(true);
    expect(readFileSync(entry)).toEqual(Buffer.from(bytes));
    unlinkSync(entry);
    const rebuilt = await call({ assetId: 'video', maxHeight: 60 });
    expect(rebuilt).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { kind: 'ready', sourceSha256: sha256 } },
    });
    expect(readdirSync(cache)).toHaveLength(1);
    expect(readFileSync(originalPath)).toEqual(original);
    const cachedPath = join(cache, readdirSync(cache)[0]!);
    writeFileSync(cachedPath, Buffer.from('not a verified proxy'));
    const corrupt = await call({ assetId: 'video', maxHeight: 60 });
    expect(corrupt).toMatchObject({ ok: false, code: 'operation-failed' });
    unlinkSync(cachedPath);
    expect(await call({ assetId: 'video', maxHeight: 60 })).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { kind: 'ready' } },
    });
    // A replacement at the same saved path cannot be served through a warm proxy cache.
    try {
      writeFileSync(originalPath, Buffer.alloc(original.length));
      const replaced = await call({ assetId: 'video', maxHeight: 60 });
      expect(replaced).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { kind: 'unavailable' } },
      });
    } finally {
      writeFileSync(originalPath, original);
    }
    expect(createHash('sha256').update(readFileSync(originalPath)).digest('hex')).toBe(sha256);
    for (let height = 100; height < 120; height += 2) {
      expect(await call({ assetId: 'video', maxHeight: height })).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { kind: 'ready' } },
      });
    }
    const head = await request('head.read', {});
    const revision = (head as { value: { value: { revision: string } } }).value.value.revision;
    expect(
      await request('media.proxy.start', {
        assetId: 'video',
        maxHeight: 60,
        revision,
        path: originalPath,
      }),
    ).toMatchObject({ ok: false, code: 'invalid-input' });
    expect(
      await request('media.proxy.start', { assetId: 'video', maxHeight: 60, revision: 'stale' }),
    ).toMatchObject({ ok: true, value: { kind: 'bound', value: { kind: 'unavailable' } } });
    const started = await request('media.proxy.start', {
      assetId: 'video',
      maxHeight: 60,
      revision,
    });
    expect(started).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { kind: 'started' } },
    });
    const jobId = (started as { value: { value: { jobId: string } } }).value.value.jobId;
    expect(await request('media.proxy.status', { jobId, revision })).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { kind: 'running' } },
    });
    expect(await request('media.proxy.release', { jobId, revision })).toMatchObject({
      ok: true,
      value: { kind: 'running' },
    });
    expect(await request('media.proxy.release', { jobId, revision }, 'other')).toMatchObject({
      ok: true,
      value: { kind: 'unavailable' },
    });
    expect(await request('media.proxy.cancel', { jobId, revision }, 'other')).toMatchObject({
      ok: true,
      value: { kind: 'unavailable' },
    });
    expect(await request('media.proxy.cancel', { jobId, revision })).toMatchObject({
      ok: true,
      value: { kind: 'cancelled' },
    });
    expect(signals[0]?.aborted).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await request('media.proxy.release', { jobId, revision: 'stale' })).toMatchObject({
      ok: true,
      value: { kind: 'unavailable' },
    });
    expect(await request('media.proxy.release', { jobId, revision })).toMatchObject({
      ok: true,
      value: { kind: 'released' },
    });
    const started2 = await request('media.proxy.start', {
      assetId: 'video',
      maxHeight: 60,
      revision,
    });
    expect(started2).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { kind: 'started' } },
    });
    await request('close', {});
    expect(signals[1]?.aborted).toBe(true);
    const started3 = await request('media.proxy.start', {
      assetId: 'video',
      maxHeight: 60,
      revision,
    });
    const job3 = (started3 as { value: { value: { jobId: string } } }).value.value.jobId;
    expect(await request('media.proxy.release', { jobId: job3, revision: 'stale' })).toMatchObject({
      ok: true,
      value: { kind: 'unavailable' },
    });
    const commit = await request('head.commit', {
      projectId,
      requestKey: 'next',
      expectedRevision: revision,
      policyDigest: 'test',
      operationDigest: 'next',
      bundle,
    });
    expect(commit).toMatchObject({ ok: true });
    completions[2]!(new Uint8Array([9]));
    await Promise.resolve();
    expect(await request('media.proxy.status', { jobId: job3, revision })).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { kind: 'unavailable' } },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(await request('media.proxy.release', { jobId: job3, revision })).toMatchObject({
      ok: true,
      value: { kind: 'released' },
    });
    const current = await request('head.read', {});
    const newRevision = (current as { value: { value: { revision: string } } }).value.value
      .revision;
    await request('close', {});
    const realWorker = createProjectFolderWorkerRuntime({
      catalogPath,
      projectsRoot,
      previewScratchRoot: scratch,
    });
    const realRequest = (operation: string, payload: unknown) =>
      realWorker.dispatch({ version: 1, requestId: 'real-' + ++n, projectId, operation, payload });
    try {
      const realStart = await realRequest('media.proxy.start', {
        assetId: 'video',
        maxHeight: 62,
        revision: newRevision,
      });
      const realId = (realStart as { value: { value: { jobId: string } } }).value.value.jobId;
      expect(realId).toMatch(/^[a-f0-9]{32}$/u);
      let status: any;
      for (let attempt = 0; attempt < 100; attempt++) {
        status = await realRequest('media.proxy.status', { jobId: realId, revision: newRevision });
        if (status?.value?.value?.kind !== 'running') break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(status).toMatchObject({
        ok: true,
        value: {
          kind: 'bound',
          value: { kind: 'ready', sourceSha256: sha256, mimeType: 'video/mp4' },
        },
      });
      const realProbe = spawnSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=codec_name,height',
          '-of',
          'json',
          'pipe:0',
        ],
        { input: status.value.value.data },
      );
      expect(realProbe.status).toBe(0);
      expect(JSON.parse(realProbe.stdout.toString()).streams).toMatchObject([
        { codec_name: 'h264', height: 62 },
      ]);
    } finally {
      await realWorker.dispatch({
        version: 1,
        requestId: 'real-shutdown',
        projectId: 'control',
        operation: 'shutdown',
        payload: {},
      });
    }
    const started4 = await request('media.proxy.start', {
      assetId: 'video',
      maxHeight: 60,
      revision: newRevision,
    });
    expect(started4).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { kind: 'started' } },
    });
    worker.cancelPreviewPreparation();
    expect(signals[3]?.aborted).toBe(true);
    expect(readFileSync(originalPath)).toEqual(original);
  } finally {
    await worker.dispatch({
      version: 1,
      requestId: 'shutdown',
      projectId: 'control',
      operation: 'shutdown',
      payload: {},
    });
    // Retain the synthetic fixture for inspection.
  }
}, 60000);

it('does not create an opaque proxy for an alpha-bearing original', async () => {
  const fixture = spawnSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=red@0.3:size=64x64:rate=2:duration=1',
    '-vf',
    'format=argb',
    '-c:v',
    'qtrle',
    '-movflags',
    'frag_keyframe+empty_moov',
    '-f',
    'mov',
    'pipe:1',
  ]);
  expect(fixture.status).toBe(0);
  const cache = new FolderProxyCache();
  await expect(
    cache.getOrCreate(
      fixture.stdout,
      createHash('sha256').update(fixture.stdout).digest('hex'),
      60,
    ),
  ).rejects.toThrow(/unsupported|alpha/i);
});

it('refuses a source with more than one video stream rather than dropping an auxiliary layer', async () => {
  const fixture = spawnSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=64x64:rate=2:duration=1',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=64x64:rate=2:duration=1',
    '-map',
    '0:v',
    '-map',
    '1:v',
    '-vf',
    'setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
    '-c:v',
    'libx264',
    '-movflags',
    'frag_keyframe+empty_moov',
    '-f',
    'mp4',
    'pipe:1',
  ]);
  expect(fixture.status).toBe(0);
  const cache = new FolderProxyCache();
  await expect(
    cache.getOrCreate(
      fixture.stdout,
      createHash('sha256').update(fixture.stdout).digest('hex'),
      60,
    ),
  ).rejects.toThrow(/unsupported/i);
});

it('keeps a current same-key request independent when an earlier request wins publication', async () => {
  const fixture = spawnSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=64x64:rate=2:duration=1',
    '-vf',
    'setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
    '-c:v',
    'libx264',
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-colorspace',
    'bt709',
    '-color_range',
    'tv',
    '-movflags',
    'frag_keyframe+empty_moov',
    '-f',
    'mp4',
    'pipe:1',
  ]);
  expect(fixture.status).toBe(0);
  const release: Array<(value: Buffer) => void> = [];
  let firstStarted!: () => void;
  let bothStarted!: () => void;
  const firstReady = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const started = new Promise<void>((resolve) => {
    bothStarted = resolve;
  });
  const generate: typeof generateFolderProxy = () =>
    new Promise((resolve) => {
      release.push(resolve);
      if (release.length === 1) firstStarted();
      if (release.length === 2) bothStarted();
    });
  const cache = new FolderProxyCache(undefined, generate);
  const hash = createHash('sha256').update(fixture.stdout).digest('hex');
  const old = new AbortController();
  const first = cache.getOrCreate(fixture.stdout, hash, 60, old.signal);
  await firstReady;
  const second = cache.getOrCreate(fixture.stdout, hash, 60);
  await started;
  release[0]!(Buffer.from('first'));
  await expect(first).resolves.toEqual(Buffer.from('first'));
  old.abort();
  release[1]!(Buffer.from('second'));
  await expect(second).resolves.toEqual(Buffer.from('second'));
  await expect(cache.getOrCreate(fixture.stdout, hash, 60)).resolves.toEqual(Buffer.from('first'));
});

it.skipIf(!process.env.JOY_PROXY_TEST_FIXTURE)(
  'accepts the explicitly supplied tagged SDR fixture when ffprobe closes stdin early',
  async () => {
    const original = readFileSync(process.env.JOY_PROXY_TEST_FIXTURE!);
    const cache = new FolderProxyCache();
    const proxy = await cache.getOrCreate(
      original,
      createHash('sha256').update(original).digest('hex'),
      540,
    );
    expect(proxy.byteLength).toBeGreaterThan(0);
  },
  30000,
);
