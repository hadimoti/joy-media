import { createHash } from 'node:crypto';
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
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultLocalBridgesConfig } from '@joy-media/provider-sdk';
import { writeCliLocalBridgesConfig, type BridgeFetch } from './bridges-cmd.js';
import {
  handleGenerateCommand,
  isSafeLocalPathSyntax,
  resolveProjectBaseDir,
  resolveSafeOutputPath,
  resolveStartImageSafe,
  runGenerateWorkflow,
} from './generate-cmd.js';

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

function mcpOk(id: number | undefined, payload: unknown): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('generate-cmd', () => {
  it('validates, yields/reloads Strata VRAM, uploads start image, polls, verifies SHA-256, and writes output atomically', async () => {
    const dir = makeTempDir('joy-gen-e2e-');
    const configPath = join(dir, 'local-bridges.json');
    const startImagePath = join(dir, 'start.png');
    const outputPath = join(dir, 'clip.mp4');
    writeFileSync(startImagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));

    const cfg = createDefaultLocalBridgesConfig();
    writeCliLocalBridgesConfig(
      {
        ...cfg,
        strata: { ...cfg.strata, enabled: true, gpuCoexistenceMode: 'unload-during-visual' },
        wangp: { ...cfg.wangp, enabled: true, mcpUrl: 'http://127.0.0.1:8000/mcp' },
      },
      configPath,
    );

    const videoBytes = Buffer.from('FAKE-MP4-CONTENT-FOR-SHA256-CHECK');
    const videoSha256 = createHash('sha256').update(videoBytes).digest('hex');
    const callOrder: string[] = [];
    let pollCount = 0;
    let uploadedBytesLen = 0;

    const mockFetch: BridgeFetch = async (url, init) => {
      if (url === 'http://127.0.0.1:8080/v1/unload?wait=1') {
        callOrder.push('strata:unload');
        return new Response('{}', { status: 200 });
      }
      if (url === 'http://127.0.0.1:8080/v1/load') {
        callOrder.push('strata:load');
        return new Response('{}', { status: 200 });
      }
      if (url === 'http://127.0.0.1:8000/upload/start.png' && init?.method === 'PUT') {
        callOrder.push('wangp:upload');
        uploadedBytesLen = Buffer.byteLength(init.body as Buffer);
        return new Response('', { status: 200 });
      }
      if (url === 'http://127.0.0.1:8000/download/final.mp4' && init?.method === 'GET') {
        callOrder.push('wangp:download');
        return new Response(videoBytes, {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        });
      }
      if (url === 'http://127.0.0.1:8000/mcp') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === 'initialize') {
          expect(new Headers(init?.headers).get('x-wangp-agent-id')).toBe('joy-media-cli');
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2025-03-26' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
        const name = body.params?.name;
        const args = body.params?.arguments ?? {};
        if (name === 'wangp_session' && args.action === 'create_file_upload') {
          return mcpOk(body.id, {
            upload_url: '/upload/start.png',
            document_ref: '@documents/start.png',
          });
        }
        if (name === 'wangp_validate') {
          callOrder.push('wangp:validate');
          const settings = args.settings as Record<string, unknown>;
          expect(settings.image_start).toBe('@documents/start.png');
          expect(settings.resolution).toBe('720x1280');
          expect(settings.seed).toBe(42);
          return mcpOk(body.id, { valid: true, canvas_dimensions: '720x1280' });
        }
        if (name === 'wangp_generate') {
          callOrder.push('wangp:generate');
          return mcpOk(body.id, { job_id: 'wgp-job-99' });
        }
        if (name === 'wangp_session' && args.action === 'get_job') {
          pollCount += 1;
          callOrder.push(`wangp:poll:${pollCount}`);
          if (pollCount === 1) {
            return mcpOk(body.id, {
              status: 'running',
              progress: { current_step: 5, total_steps: 10, phase: 'denoising' },
            });
          }
          return mcpOk(body.id, {
            status: 'done',
            gallery_items: [
              { role: 'preview', media_id: 'prev-1' },
              { role: 'final', media_id: 'final-1', filename: 'final.mp4' },
            ],
          });
        }
        if (name === 'wangp_session' && args.action === 'create_file_download') {
          expect((args.arguments as Record<string, unknown>).source).toBe('final-1');
          return mcpOk(body.id, {
            download_url: '/download/final.mp4',
            sha256: videoSha256,
          });
        }
      }
      return new Response('unexpected', { status: 500 });
    };

    const result = await runGenerateWorkflow({
      kind: 'video',
      prompt: 'Dramatic rain neon street',
      modelId: 'wan2.2-i2v',
      aspectRatio: '9:16',
      durationSeconds: 4,
      seed: 42,
      startImagePath,
      outputPath,
      configPath,
      fetchFn: mockFetch,
      pollIntervalMs: 1,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.jobId).toBe('wgp-job-99');
      expect(result.sha256).toBe(videoSha256);
      expect(result.outputPath).toBe(outputPath);
      expect(result.strataYielded).toBe(true);
    }
    expect(uploadedBytesLen).toBe(8);
    expect(readFileSync(outputPath).equals(videoBytes)).toBe(true);
    expect(callOrder).toEqual([
      'wangp:upload',
      'wangp:validate',
      'strata:unload',
      'wangp:generate',
      'wangp:poll:1',
      'wangp:poll:2',
      'wangp:download',
      'strata:load',
    ]);
  });

  it('fails closed on wangp_validate rejection without yielding Strata VRAM', async () => {
    const dir = makeTempDir('joy-gen-preflight-');
    const configPath = join(dir, 'local-bridges.json');
    const cfg = createDefaultLocalBridgesConfig();
    writeCliLocalBridgesConfig(
      {
        ...cfg,
        strata: { ...cfg.strata, enabled: true, gpuCoexistenceMode: 'unload-during-visual' },
        wangp: { ...cfg.wangp, enabled: true, mcpUrl: 'http://127.0.0.1:8000/mcp' },
      },
      configPath,
    );

    const strataCalled = vi.fn();
    const result = await runGenerateWorkflow({
      kind: 'image',
      prompt: 'Architectural sketch',
      configPath,
      fetchFn: async (url, init) => {
        if (url.includes(':8080')) {
          strataCalled();
          return new Response('{}', { status: 200 });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        if (body.method === 'initialize') return mcpOk(body.id, { protocolVersion: '2025-03-26' });
        if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
        if (body.params?.name === 'wangp_validate') {
          return mcpOk(body.id, { valid: false, errors: ['Missing checkpoint flux-dev'] });
        }
        return new Response('unexpected', { status: 500 });
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('PREFLIGHT_REJECTED');
      expect(result.message).toContain('Missing checkpoint flux-dev');
    }
    expect(strataCalled).not.toHaveBeenCalled();
  });

  it('fails closed on SHA-256 mismatch and leaves no output file behind', async () => {
    const dir = makeTempDir('joy-gen-sha-');
    const configPath = join(dir, 'local-bridges.json');
    const outputPath = join(dir, 'bad.png');
    const cfg = createDefaultLocalBridgesConfig();
    writeCliLocalBridgesConfig(
      { ...cfg, wangp: { ...cfg.wangp, enabled: true, mcpUrl: 'http://127.0.0.1:8000/mcp' } },
      configPath,
    );

    const result = await runGenerateWorkflow({
      kind: 'image',
      prompt: 'Minimal poster',
      outputPath,
      configPath,
      pollIntervalMs: 1,
      fetchFn: async (url, init) => {
        if (url === 'http://127.0.0.1:8000/download/bad.png') {
          return new Response(Buffer.from('corrupted'), { status: 200 });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === 'initialize') return mcpOk(body.id, { protocolVersion: '2025-03-26' });
        if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
        if (body.params?.name === 'wangp_validate') return mcpOk(body.id, { valid: true });
        if (body.params?.name === 'wangp_generate') return mcpOk(body.id, { job_id: 'j1' });
        if (body.params?.arguments?.action === 'get_job') {
          return mcpOk(body.id, {
            status: 'done',
            gallery_items: [{ role: 'final', media_id: 'm1' }],
          });
        }
        if (body.params?.arguments?.action === 'create_file_download') {
          return mcpOk(body.id, {
            download_url: '/download/bad.png',
            sha256: '0'.repeat(64),
          });
        }
        return new Response('unexpected', { status: 500 });
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('SHA-256 verification failed');
    }
    expect(existsSync(outputPath)).toBe(false);
  });

  it('validates CLI flags cleanly via handleGenerateCommand', async () => {
    const chunks: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...p) => chunks.push(p.join(' ')));
    vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(String(c));
      return true;
    });
    expect(
      await handleGenerateCommand([], {
        json: true,
        provider: 'runway',
        kind: 'video',
        prompt: 'x',
      }),
    ).toBe(2);
    expect(await handleGenerateCommand([], { json: true, provider: 'wangp', prompt: 'x' })).toBe(2);
    expect(await handleGenerateCommand([], { json: true, provider: 'wangp', kind: 'video' })).toBe(
      2,
    );
  });

  it('enforces 3-layer path guard: UNC, device prefix, DOS names, trailing dot/space, ADS, symlinks, magic bytes, and confinement', () => {
    // Layer 1 syntax checks
    for (const bad of [
      '\\\\attacker\\share\\img.png',
      '//attacker/share/img.png',
      '\\\\?\\C:\\temp\\img.png',
      '\\\\.\\pipe\\test',
      'C:\\temp\\CON.png',
      'C:\\temp\\nul',
      'C:\\temp\\COM1.png',
      'C:\\temp\\lpt9.jpg',
      'C:\\temp\\img.png.',
      'C:\\temp\\img.png ',
      'C:\\temp\\img.png:stream',
      'C:\\temp\\bad\0.png',
      'C:relative.png',
    ]) {
      expect(isSafeLocalPathSyntax(bad).ok, `expected refused: ${bad}`).toBe(false);
      expect(resolveStartImageSafe(bad).ok, `expected startImage refused: ${bad}`).toBe(false);
    }

    const root = makeTempDir('joy-gen-sec-');
    const allowed = join(root, 'allowed');
    const outside = join(root, 'outside');
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });

    // Layer 2: symlink/junction parent dir on both startImagePath and outputPath
    const linkedDir = join(allowed, 'linked-parent');
    const outsideImg = join(outside, 'valid.png');
    writeFileSync(outsideImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    symlinkSync(outside, linkedDir, 'junction');
    expect(resolveStartImageSafe(join(linkedDir, 'valid.png'), [allowed])).toMatchObject({
      ok: false,
      code: 'START_IMAGE_SYMLINK_REFUSED',
    });
    expect(
      resolveSafeOutputPath(join(linkedDir, 'out.mp4'), { allowedRoots: [allowed] }),
    ).toMatchObject({ ok: false, code: 'OUTPUT_SYMLINK_REFUSED' });

    // Layer 3: extension, magic bytes, and root confinement
    const fakeTxt = join(allowed, 'fake.txt');
    writeFileSync(fakeTxt, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    expect(resolveStartImageSafe(fakeTxt, [allowed])).toMatchObject({
      ok: false,
      code: 'START_IMAGE_TYPE_INVALID',
    });

    const fakePng = join(allowed, 'fake.png');
    writeFileSync(fakePng, Buffer.from('NOT AN IMAGE'));
    expect(resolveStartImageSafe(fakePng, [allowed])).toMatchObject({
      ok: false,
      code: 'START_IMAGE_TYPE_INVALID',
    });

    expect(resolveStartImageSafe(outsideImg, [allowed])).toMatchObject({
      ok: false,
      code: 'PATH_CONFINEMENT_VIOLATION',
    });
    expect(
      resolveSafeOutputPath(join(outside, 'escape.mp4'), { allowedRoots: [allowed] }),
    ).toMatchObject({ ok: false, code: 'PATH_CONFINEMENT_VIOLATION' });

    const joyprojOut = join(allowed, 'demo.joyproj', 'generated.mp4');
    expect(
      resolveSafeOutputPath(joyprojOut, { allowedRoots: [allowed], forbidJoyproj: true }),
    ).toMatchObject({ ok: false, code: 'PATH_CONFINEMENT_VIOLATION' });

    const validPng = join(allowed, 'good.png');
    writeFileSync(validPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    expect(resolveStartImageSafe(validPng, [allowed]).ok).toBe(true);
  });

  it('resolves --project for .sqlite files, .joyproj dirs, and rejects unknown IDs before GPU work', async () => {
    const root = makeTempDir('joy-gen-proj-');
    const sqliteFile = join(root, 'catalog.sqlite');
    const joyprojDir = join(root, 'reel.joyproj');
    mkdirSync(joyprojDir, { recursive: true });
    writeFileSync(sqliteFile, '');

    expect(resolveProjectBaseDir(sqliteFile, sqliteFile)).toEqual({ ok: true, dir: root });
    expect(resolveProjectBaseDir(joyprojDir, sqliteFile)).toEqual({ ok: true, dir: joyprojDir });
    expect(resolveProjectBaseDir('missing-proj-id-xyz', sqliteFile)).toMatchObject({
      ok: false,
      code: 'PROJECT_NOT_FOUND',
    });

    const fetchSpy = vi.fn();
    const res = await runGenerateWorkflow({
      kind: 'image',
      prompt: 'test',
      projectDir: 'missing-proj-id-xyz',
      sqlitePath: sqliteFile,
      fetchFn: fetchSpy,
    });
    expect(res).toMatchObject({ ok: false, code: 'PROJECT_NOT_FOUND' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(existsSync(join(process.cwd(), 'missing-proj-id-xyz'))).toBe(false);
  });

  it('accepts full uint32 seed bounds (-1..4294967295) and rejects out-of-range seeds', async () => {
    const dir = makeTempDir('joy-gen-seed-');
    const configPath = join(dir, 'local-bridges.json');
    const cfg = createDefaultLocalBridgesConfig();
    writeCliLocalBridgesConfig(
      { ...cfg, wangp: { ...cfg.wangp, enabled: true, mcpUrl: 'http://127.0.0.1:8000/mcp' } },
      configPath,
    );

    const tooLow = await runGenerateWorkflow({
      kind: 'image',
      prompt: 'x',
      seed: -2,
      configPath,
    });
    const tooHigh = await runGenerateWorkflow({
      kind: 'image',
      prompt: 'x',
      seed: 4_294_967_296,
      configPath,
    });
    expect(tooLow).toMatchObject({ ok: false, code: 'INVALID_SEED' });
    expect(tooHigh).toMatchObject({ ok: false, code: 'INVALID_SEED' });

    const seenSeeds: number[] = [];
    for (const seed of [-1, 0, 4_294_967_295]) {
      const res = await runGenerateWorkflow({
        kind: 'image',
        prompt: 'x',
        seed,
        awaitCompletion: false,
        configPath,
        fetchFn: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            id?: number;
            method: string;
            params?: { name?: string; arguments?: Record<string, unknown> };
          };
          if (body.method === 'initialize')
            return mcpOk(body.id, { protocolVersion: '2025-03-26' });
          if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
          if (body.params?.name === 'wangp_validate') {
            seenSeeds.push(
              Number((body.params.arguments?.settings as Record<string, unknown>).seed),
            );
            return mcpOk(body.id, { valid: true });
          }
          if (body.params?.name === 'wangp_generate')
            return mcpOk(body.id, { job_id: `j-${seed}` });
          return new Response('unexpected', { status: 500 });
        },
      });
      expect(res.ok).toBe(true);
    }
    expect(seenSeeds).toEqual([-1, 0, 4_294_967_295]);
  });

  it('defers Strata reload when awaitCompletion=false with deferStrataRestore=true, and skips yield when no tracker is attached', async () => {
    const dir = makeTempDir('joy-gen-defer-');
    const configPath = join(dir, 'local-bridges.json');
    const cfg = createDefaultLocalBridgesConfig();
    writeCliLocalBridgesConfig(
      {
        ...cfg,
        strata: { ...cfg.strata, enabled: true, gpuCoexistenceMode: 'unload-during-visual' },
        wangp: { ...cfg.wangp, enabled: true, mcpUrl: 'http://127.0.0.1:8000/mcp' },
      },
      configPath,
    );

    const strataCalls: string[] = [];
    const makeFetch = (): BridgeFetch => async (url, init) => {
      if (url === 'http://127.0.0.1:8080/v1/unload?wait=1') {
        strataCalls.push('unload');
        return new Response('{}', { status: 200 });
      }
      if (url === 'http://127.0.0.1:8080/v1/load') {
        strataCalls.push('load');
        return new Response('{}', { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method: string;
        params?: { name?: string };
      };
      if (body.method === 'initialize') return mcpOk(body.id, { protocolVersion: '2025-03-26' });
      if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
      if (body.params?.name === 'wangp_validate') return mcpOk(body.id, { valid: true });
      if (body.params?.name === 'wangp_generate') return mcpOk(body.id, { job_id: 'async-1' });
      return new Response('unexpected', { status: 500 });
    };

    const deferred = await runGenerateWorkflow({
      kind: 'video',
      prompt: 'Async deferred',
      awaitCompletion: false,
      deferStrataRestore: true,
      configPath,
      fetchFn: makeFetch(),
    });
    expect(deferred.ok).toBe(true);
    if (deferred.ok) {
      expect(deferred.status).toBe('running');
      expect(deferred.strataYielded).toBe(true);
      expect(deferred.strataRestoreAction).toBe('load');
    }
    expect(strataCalls).toEqual(['unload']);

    strataCalls.length = 0;
    const fireAndForget = await runGenerateWorkflow({
      kind: 'video',
      prompt: 'Fire and forget',
      awaitCompletion: false,
      configPath,
      fetchFn: makeFetch(),
    });
    expect(fireAndForget.ok).toBe(true);
    if (fireAndForget.ok) {
      expect(fireAndForget.status).toBe('running');
      expect(fireAndForget.strataYielded).toBe(false);
    }
    expect(strataCalls).toEqual([]);
  });

  it('canonicalizes non-existent nested allowedOutputRoots and avoids double generated/generated folders', async () => {
    const dir = makeTempDir('joy-gen-first-run-');
    const nestedNonExistentRoot = join(dir, 'first-run-lib', 'generated');
    expect(existsSync(nestedNonExistentRoot)).toBe(false);

    const safe = resolveSafeOutputPath(join(nestedNonExistentRoot, 'wangp-image-1.png'), {
      allowedRoots: [nestedNonExistentRoot],
      forbidJoyproj: true,
    });
    expect(safe.ok).toBe(true);

    const configPath = join(dir, 'local-bridges.json');
    const cfg = createDefaultLocalBridgesConfig();
    writeCliLocalBridgesConfig(
      { ...cfg, wangp: { ...cfg.wangp, enabled: true, mcpUrl: 'http://127.0.0.1:8000/mcp' } },
      configPath,
    );

    const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const imgSha = createHash('sha256').update(imgBytes).digest('hex');

    const res = await runGenerateWorkflow({
      kind: 'image',
      prompt: 'first run test',
      allowedOutputRoots: [nestedNonExistentRoot],
      forbidJoyprojOutput: true,
      configPath,
      pollIntervalMs: 1,
      fetchFn: async (url, init) => {
        if (url === 'http://127.0.0.1:8000/dl/first.png') {
          return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/png' } });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === 'initialize') return mcpOk(body.id, { protocolVersion: '2025-03-26' });
        if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
        if (body.params?.name === 'wangp_validate') return mcpOk(body.id, { valid: true });
        if (body.params?.name === 'wangp_generate') return mcpOk(body.id, { job_id: 'first-1' });
        if (body.params?.arguments?.action === 'get_job') {
          return mcpOk(body.id, {
            status: 'done',
            gallery_items: [{ role: 'final', media_id: 'm1', filename: 'first.png' }],
          });
        }
        if (body.params?.arguments?.action === 'create_file_download') {
          return mcpOk(body.id, { download_url: '/dl/first.png', sha256: imgSha });
        }
        return new Response('unexpected', { status: 500 });
      },
    });

    expect(res.ok).toBe(true);
    if (res.ok && res.outputPath) {
      expect(existsSync(res.outputPath)).toBe(true);
      expect(dirname(res.outputPath).endsWith(join('first-run-lib', 'generated'))).toBe(true);
      expect(res.outputPath).not.toContain(join('generated', 'generated'));
    }
  });
});
