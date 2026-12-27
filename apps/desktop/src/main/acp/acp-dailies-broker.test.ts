import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createAcpDailiesBroker,
  handleAcpPeekProtocolRequest,
  parseImageDimensions,
  type AcpDailiesBroker,
} from './acp-dailies-broker.js';

function makeMinimalPng(width: number, height: number, extraByte = 0): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  const crc = Buffer.from([extraByte & 0xff, 0x00, 0x00, 0x01]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc]);
}

function makeMinimalJpeg(width: number, height: number): Buffer {
  // SOI + APP0 (minimal) + SOF0 (width x height) + EOI
  const sof = Buffer.alloc(11);
  sof[0] = 0xff;
  sof[1] = 0xc0; // SOF0
  sof.writeUInt16BE(9, 2); // segment length
  sof[4] = 8; // precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3; // components
  sof[10] = 1;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46]),
    sof,
    Buffer.from([0xff, 0xd9]),
  ]);
}

function makeMinimalWebpVp8x(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

function makeMinimalWebpVp8l(width: number, height: number): Buffer {
  const buf = Buffer.alloc(26);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(18, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8L', 12, 'ascii');
  buf.writeUInt32LE(6, 16);
  buf[20] = 0x2f; // VP8L signature
  const bits = (((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)) >>> 0;
  buf.writeUInt32LE(bits, 21);
  return buf;
}

function makeMinimalWebpVp8Lossy(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8 ', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width & 0x3fff, 26);
  buf.writeUInt16LE(height & 0x3fff, 28);
  return buf;
}

describe('acp-dailies-broker (Track T1 5-layer zero-trust broker)', () => {
  const tempDirs: string[] = [];
  const brokers: AcpDailiesBroker[] = [];

  afterEach(() => {
    while (brokers.length > 0) {
      brokers.pop()!.dispose();
    }
    while (tempDirs.length > 0) {
      try {
        rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* best-effort cleanup */
      }
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'joy-dailies-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('parses exact dimensions for PNG, JPEG, and WebP (VP8X, VP8L, VP8 lossy) headers', () => {
    expect(parseImageDimensions(makeMinimalPng(1080, 1920), 'image/png')).toEqual({
      width: 1080,
      height: 1920,
    });
    expect(parseImageDimensions(makeMinimalJpeg(1920, 1080), 'image/jpeg')).toEqual({
      width: 1920,
      height: 1080,
    });
    expect(parseImageDimensions(makeMinimalWebpVp8x(1280, 720), 'image/webp')).toEqual({
      width: 1280,
      height: 720,
    });
    expect(parseImageDimensions(makeMinimalWebpVp8l(640, 360), 'image/webp')).toEqual({
      width: 640,
      height: 360,
    });
    expect(parseImageDimensions(makeMinimalWebpVp8Lossy(800, 600), 'image/webp')).toEqual({
      width: 800,
      height: 600,
    });
  });

  it('ingests proof PNG, releases Windows file handle immediately so rmSync succeeds, and keeps serving bytes from RAM', async () => {
    const workspace = makeTempDir();
    const proofsDir = join(workspace, 'proofs');
    mkdirSync(proofsDir, { recursive: true });
    const framePath = join(proofsDir, 'sc1_3.2s.png');
    const pngBytes = makeMinimalPng(1080, 1920, 7);
    writeFileSync(framePath, pngBytes);

    const broker = createAcpDailiesBroker();
    brokers.push(broker);

    const events = await broker.inspectToolCall({
      conversationId: 'conv-1',
      requestId: 'req-1',
      workspaceCwd: workspace,
      turnStartedAtMs: Date.now() - 1000,
      toolCall: {
        callId: 'tc-1',
        title: `Write ${framePath}`,
        kind: 'edit',
        status: 'completed',
        locations: [{ path: framePath }],
      },
    });

    expect(events).toHaveLength(1);
    const ev = events[0]!;
    expect(ev.kind).toBe('dailies-frame');
    expect(ev.revision).toBe(1);
    expect(ev.displayName).toBe('sc1_3.2s.png');
    expect(ev.folderLabel).toBe('proofs');
    expect(ev.sourceKind).toBe('proof');
    expect(ev.width).toBe(1080);
    expect(ev.height).toBe(1920);
    expect(ev.previewUrl).toMatch(/^joy-acp-peek:\/\/frame\/[0-9a-f-]{36}$/i);
    // Raw path must never leak into the event
    expect(JSON.stringify(ev)).not.toContain(workspace);

    // Windows EBUSY regression check: scratch folder MUST delete immediately with zero locks!
    expect(() => rmSync(proofsDir, { recursive: true, force: true })).not.toThrow();

    // RAM ring buffer MUST continue serving the exact PNG bytes after disk deletion (Option B)
    const token = ev.previewUrl.slice('joy-acp-peek://frame/'.length);
    const cached = broker.readFrameByToken(token);
    expect(cached?.mimeType).toBe('image/png');
    expect(cached?.bytes.equals(pngBytes)).toBe(true);
  });

  it('rejects UNC, device paths, ADS, symlinks, disguised non-images, oversized files, and sensitive roots', async () => {
    const root = makeTempDir();
    const appHome = join(root, 'userData');
    const workspace = join(root, 'workspace');
    const sshDir = join(workspace, '.ssh');
    const geminiDir = join(workspace, '.gemini');
    const joyprojDir = join(workspace, 'MyFilm.joyproj');
    mkdirSync(appHome, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    mkdirSync(sshDir, { recursive: true });
    mkdirSync(geminiDir, { recursive: true });
    mkdirSync(joyprojDir, { recursive: true });

    const validPng = makeMinimalPng(320, 180);
    const appHomePng = join(appHome, 'secret.png');
    const sshPng = join(sshDir, 'id.png');
    const geminiPng = join(geminiDir, 'cache.png');
    const joyprojPng = join(joyprojDir, 'cover.png');
    const fakeSqlitePng = join(workspace, 'fake-db.png');
    const fakeEnvPng = join(workspace, 'fake-env.png');
    const fakeSvgPng = join(workspace, 'fake-svg.png');
    const oversizedPng = join(workspace, 'huge.png');
    const realTarget = join(workspace, 'real-outside.png');
    const symlinkPng = join(workspace, 'linked.png');

    writeFileSync(appHomePng, validPng);
    writeFileSync(sshPng, validPng);
    writeFileSync(geminiPng, validPng);
    writeFileSync(joyprojPng, validPng);
    writeFileSync(fakeSqlitePng, Buffer.from('SQLite format 3\0not a png'));
    writeFileSync(fakeEnvPng, Buffer.from('API_KEY=secret-value\n'));
    writeFileSync(fakeSvgPng, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));
    writeFileSync(oversizedPng, Buffer.concat([validPng, Buffer.alloc(6000)]));
    writeFileSync(realTarget, validPng);

    let symlinkCreated = false;
    try {
      symlinkSync(realTarget, symlinkPng, 'file');
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows environments without Developer Mode may disallow file symlinks
    }

    const broker = createAcpDailiesBroker({
      appHomes: [appHome],
      maxSingleFileBytes: 4096,
    });
    brokers.push(broker);

    const blockedPaths = [
      '\\\\10.0.0.1\\share\\evil.png',
      '//10.0.0.1/share/evil.png',
      join(workspace, 'CON.png'),
      join(workspace, 'frame.png:ads'),
      appHomePng,
      sshPng,
      geminiPng,
      joyprojPng,
      fakeSqlitePng,
      fakeEnvPng,
      fakeSvgPng,
      oversizedPng,
      ...(symlinkCreated ? [symlinkPng] : []),
    ];

    for (const candidate of blockedPaths) {
      const events = await broker.inspectToolCall({
        conversationId: 'conv-sec',
        requestId: 'req-sec',
        workspaceCwd: workspace,
        turnStartedAtMs: Date.now() - 1000,
        toolCall: {
          callId: 'tc-sec',
          title: 'Read file',
          kind: 'read',
          status: 'in_progress',
          input: { path: candidate },
        },
      });
      expect(events, `Expected blocked path to yield 0 frames: ${candidate}`).toHaveLength(0);
    }
  });

  it('performs one-shot non-recursive readdir batch discovery on completion and bumps revision on in-place overwrite', async () => {
    const workspace = makeTempDir();
    const proofsDir = join(workspace, 'proofs');
    const nestedDir = join(proofsDir, 'nested');
    mkdirSync(nestedDir, { recursive: true });

    const turnStart = Date.now();
    // Stale file older than turnStartedAtMs - 1000 must be ignored
    const stalePath = join(proofsDir, 'old_frame.png');
    writeFileSync(stalePath, makeMinimalPng(100, 100, 1));
    const staleDate = new Date(turnStart - 60_000);
    utimesSync(stalePath, staleDate, staleDate);

    // Nested file must be ignored (non-recursive scan)
    writeFileSync(join(nestedDir, 'nested.png'), makeMinimalPng(100, 100, 2));

    // Fresh files created during turn
    const f1 = join(proofsDir, 'sc1.png');
    const f2 = join(proofsDir, 'sc2.jpg');
    const f3 = join(proofsDir, 'final_cover.webp');
    writeFileSync(f1, makeMinimalPng(1080, 1920, 10));
    writeFileSync(f2, makeMinimalJpeg(1080, 1920));
    writeFileSync(f3, makeMinimalWebpVp8x(1080, 1920));

    const broker = createAcpDailiesBroker();
    brokers.push(broker);

    // Silent render command referencing only the output directory
    const discovered = await broker.inspectToolCall({
      conversationId: 'conv-batch',
      requestId: 'req-batch',
      workspaceCwd: workspace,
      turnStartedAtMs: turnStart,
      toolCall: {
        callId: 'tc-bash',
        title: 'Run render script',
        kind: 'execute',
        status: 'completed',
        input: { command: `python render.py --out-dir "${proofsDir}"` },
      },
    });

    expect(discovered.map((e) => e.displayName).sort()).toEqual([
      'final_cover.webp',
      'sc1.png',
      'sc2.jpg',
    ]);
    const finalEvent = discovered.find((e) => e.displayName === 'final_cover.webp');
    expect(finalEvent?.sourceKind).toBe('render');

    const sc1Initial = discovered.find((e) => e.displayName === 'sc1.png')!;
    expect(sc1Initial.revision).toBe(1);
    const oldToken = sc1Initial.previewUrl.slice('joy-acp-peek://frame/'.length);

    // Re-inspecting unchanged files emits zero duplicates
    const noChange = await broker.inspectToolCall({
      conversationId: 'conv-batch',
      requestId: 'req-batch',
      workspaceCwd: workspace,
      turnStartedAtMs: turnStart,
      toolCall: {
        callId: 'tc-bash-2',
        title: 'Check',
        kind: 'read',
        status: 'completed',
        locations: [{ path: f1 }],
      },
    });
    expect(noChange).toHaveLength(0);

    // Overwriting sc1.png with new content bumps revision to 2 with same frameId and fresh URL
    const updatedPng = makeMinimalPng(1080, 1920, 99);
    writeFileSync(f1, updatedPng);
    const future = new Date(Date.now() + 2000);
    utimesSync(f1, future, future);

    const rerendered = await broker.inspectToolCall({
      conversationId: 'conv-batch',
      requestId: 'req-batch',
      workspaceCwd: workspace,
      turnStartedAtMs: turnStart,
      toolCall: {
        callId: 'tc-bash-3',
        title: 'Re-render sc1',
        kind: 'execute',
        status: 'completed',
        locations: [{ path: f1 }],
      },
    });
    expect(rerendered).toHaveLength(1);
    expect(rerendered[0]!.frameId).toBe(sc1Initial.frameId);
    expect(rerendered[0]!.revision).toBe(2);
    expect(rerendered[0]!.previewUrl).not.toBe(sc1Initial.previewUrl);
    // Old token revoked; new token serves updated bytes
    expect(broker.readFrameByToken(oldToken)).toBeUndefined();
    const newToken = rerendered[0]!.previewUrl.slice('joy-acp-peek://frame/'.length);
    expect(broker.readFrameByToken(newToken)?.bytes.equals(updatedPng)).toBe(true);
  });

  it('classifies library scout images and enforces 2-turn LRU retention & 12-frame ring cap', async () => {
    const root = makeTempDir();
    const libDir = join(root, 'joy-media-assets');
    const proofsDir = join(root, 'proofs');
    mkdirSync(libDir, { recursive: true });
    mkdirSync(proofsDir, { recursive: true });

    const broker = createAcpDailiesBroker({
      assetLibraryDirs: () => [libDir],
      maxFramesPerTurn: 12,
      maxRetainedTurns: 2,
    });
    brokers.push(broker);

    const libImg = join(libDir, 'keyart.png');
    writeFileSync(libImg, makeMinimalPng(512, 512));

    const libEvents = await broker.inspectToolCall({
      conversationId: 'conv-1',
      requestId: 'req-turn-1',
      workspaceCwd: root,
      turnStartedAtMs: Date.now() - 1000,
      toolCall: {
        callId: 'tc-lib',
        title: `Read ${libImg}`,
        kind: 'read',
        status: 'completed',
        input: { path: libImg },
      },
    });
    expect(libEvents).toHaveLength(1);
    expect(libEvents[0]!.sourceKind).toBe('library');
    const turn1Token = libEvents[0]!.previewUrl.slice('joy-acp-peek://frame/'.length);

    // Ingest 14 frames in turn 2 -> ring keeps only the 12 newest
    const turn2Tokens: string[] = [];
    for (let i = 1; i <= 14; i += 1) {
      const p = join(proofsDir, `frame_${i}.png`);
      writeFileSync(p, makeMinimalPng(320, 180, i));
      const evs = await broker.inspectToolCall({
        conversationId: 'conv-1',
        requestId: 'req-turn-2',
        workspaceCwd: root,
        turnStartedAtMs: Date.now() - 1000,
        toolCall: {
          callId: `tc-${i}`,
          title: 'Write frame',
          kind: 'edit',
          status: 'in_progress',
          input: { path: p },
        },
      });
      turn2Tokens.push(evs[0]!.previewUrl.slice('joy-acp-peek://frame/'.length));
    }
    expect(broker.readFrameByToken(turn2Tokens[0]!)).toBeUndefined();
    expect(broker.readFrameByToken(turn2Tokens[1]!)).toBeUndefined();
    expect(broker.readFrameByToken(turn2Tokens[2]!)).toBeDefined();
    expect(broker.readFrameByToken(turn2Tokens[13]!)).toBeDefined();
    // Turn 1 still retained (maxRetainedTurns = 2)
    expect(broker.readFrameByToken(turn1Token)).toBeDefined();

    // Turn 3 evicts Turn 1 while retaining Turn 2 and Turn 3
    const p3 = join(proofsDir, 'turn3.png');
    writeFileSync(p3, makeMinimalPng(320, 180, 55));
    await broker.inspectToolCall({
      conversationId: 'conv-2',
      requestId: 'req-turn-3',
      workspaceCwd: root,
      turnStartedAtMs: Date.now() - 1000,
      toolCall: {
        callId: 'tc-t3',
        title: 'Write frame',
        kind: 'edit',
        status: 'in_progress',
        input: { path: p3 },
      },
    });
    expect(broker.readFrameByToken(turn1Token)).toBeUndefined();
    expect(broker.readFrameByToken(turn2Tokens[13]!)).toBeDefined();
  });

  it('serves joy-acp-peek://frame/<uuid> with sandbox CSP, nosniff, and strict origin checks', async () => {
    const workspace = makeTempDir();
    const framePath = join(workspace, 'peek.png');
    const pngBytes = makeMinimalPng(640, 360, 42);
    writeFileSync(framePath, pngBytes);

    const broker = createAcpDailiesBroker();
    brokers.push(broker);

    const [ev] = await broker.inspectToolCall({
      conversationId: 'conv-p',
      requestId: 'req-p',
      workspaceCwd: workspace,
      turnStartedAtMs: Date.now() - 1000,
      toolCall: {
        callId: 'tc-p',
        title: 'Write peek',
        kind: 'edit',
        status: 'completed',
        locations: [{ path: framePath }],
      },
    });
    const url = ev!.previewUrl;

    // Valid packaged origin
    const okRes = handleAcpPeekProtocolRequest(
      new Request(url, {
        method: 'GET',
        headers: { origin: 'joy-media-app://renderer' },
      }),
      broker,
      { isDev: false },
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('content-type')).toBe('image/png');
    expect(okRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(okRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(okRes.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await okRes.arrayBuffer()).equals(pngBytes)).toBe(true);

    // HEAD returns headers and empty body
    const headRes = handleAcpPeekProtocolRequest(new Request(url, { method: 'HEAD' }), broker, {
      isDev: false,
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-length')).toBe(String(pngBytes.byteLength));
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    // Evil origin rejected 403
    const evilRes = handleAcpPeekProtocolRequest(
      new Request(url, {
        method: 'GET',
        headers: { origin: 'https://evil.example' },
      }),
      broker,
      { isDev: true },
    );
    expect(evilRes.status).toBe(403);

    // Dev origin blocked in packaged mode
    const devInPackaged = handleAcpPeekProtocolRequest(
      new Request(url, {
        method: 'GET',
        headers: { origin: 'http://localhost:5173' },
      }),
      broker,
      { isDev: false },
    );
    expect(devInPackaged.status).toBe(403);

    // Non-UUID / traversal rejected 403; POST rejected 405; unknown UUID 404
    expect(
      handleAcpPeekProtocolRequest(new Request('joy-acp-peek://frame/../../secret.png'), broker, {
        isDev: true,
      }).status,
    ).toBe(403);
    expect(
      handleAcpPeekProtocolRequest(new Request(url, { method: 'POST' }), broker, { isDev: true })
        .status,
    ).toBe(405);
    expect(
      handleAcpPeekProtocolRequest(
        new Request('joy-acp-peek://frame/00000000-0000-4000-8000-000000000000'),
        broker,
        { isDev: true },
      ).status,
    ).toBe(404);
  });
});
