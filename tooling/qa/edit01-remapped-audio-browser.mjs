/* global AbortController, document, btoa */
// Isolated synthetic integration harness. This does not impersonate Desktop provenance authority.
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createServer } from '../../apps/editor-web/node_modules/vite/dist/node/index.js';
import { chromium } from '@playwright/test';

const scratch = await mkdtemp(join(tmpdir(), 'joy-edit01-synthetic-'));
const rate = 48000;
const frames = rate * 2;
const wav = Buffer.alloc(44 + frames * 2);
wav.write('RIFF', 0);
wav.writeUInt32LE(wav.length - 8, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(rate, 24);
wav.writeUInt32LE(rate * 2, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(frames * 2, 40);
for (let i = 0; i < frames; i++)
  wav.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * 437.3 * i) / rate)), 44 + i * 2);
const input = join(scratch, 'synthetic.wav');
await writeFile(input, wav);
const server = await createServer({
  configFile: resolve('apps/editor-web/vite.config.ts'),
  root: resolve('apps/editor-web'),
  cacheDir: join(scratch, 'vite-cache'),
  server: { host: '127.0.0.1', port: 0, strictPort: false },
  optimizeDeps: { noDiscovery: true, include: [] },
});
let browser;
try {
  await server.listen();
  console.log('Synthetic server ready');
  browser = await chromium.launchPersistentContext(join(scratch, 'browser-profile'), {
    executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true,
    timeout: 15000,
  });
  console.log('Scratch browser ready');
  const page = await browser.newPage();
  await page.route('**/synthetic-harness', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><title>Synthetic harness</title>',
    }),
  );
  await page.route('**/synthetic-original.wav', (route) =>
    route.fulfill({ contentType: 'audio/wav', body: wav }),
  );
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/synthetic-harness`, {
    waitUntil: 'domcontentloaded',
  });
  console.log('Synthetic page ready');
  const result = await Promise.race([
    page.evaluate(async () => {
      const { prepareSavedRemappedAudio } = await import('/src/export-saved-remapped-audio.ts');
      const { createOfflineAacTrack } = await import('/src/offline-aac-track.ts');
      const { exportOfflineMp4 } = await import('/src/offline-mp4-export.ts');
      const source = {
        url: '/synthetic-original.wav',
        mimeType: 'audio/wav',
        source: 'desktop',
        provenance: 'project-folder-original',
        savedRevision: 'synthetic-revision',
      };
      const base = {
        id: 'synthetic',
        kind: 'video',
        assetId: 'synthetic',
        startUs: 0,
        sourceInUs: 0,
        durationUs: 1000000,
      };
      const run = async (direction) => {
        const reverse = direction === 'reverse';
        const clip = {
          ...base,
          timeRemap: {
            version: 2,
            direction,
            keyframes: [
              { timeUs: 0, sourceTimeUs: reverse ? 1250000 : 250000, interpolation: 'linear' },
              { timeUs: 500000, sourceTimeUs: 750000, interpolation: 'hold' },
              { timeUs: 750000, sourceTimeUs: reverse ? 500000 : 1000000, interpolation: 'linear' },
              {
                timeUs: 1000000,
                sourceTimeUs: reverse ? 250000 : 1250000,
                interpolation: 'linear',
              },
            ],
          },
        };
        let checks = 0;
        const options = {
          clip,
          source,
          revision: 'synthetic-revision',
          replacementAssetId: undefined,
          outputSampleRate: 48000,
          signal: new AbortController().signal,
          assertCurrent: async () => {
            checks++;
          },
        };
        const channels = await prepareSavedRemappedAudio(options);
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 64;
        const context = canvas.getContext('2d');
        const result = await exportOfflineMp4({
          manifest: { width: 64, height: 64, frameRate: 10, durationUs: 1000000 },
          frameCount: 10,
          canvas,
          paintFrame: (i) => {
            context.fillStyle = `rgb(${i * 20},40,80)`;
            context.fillRect(0, 0, 64, 64);
          },
          capability: {
            ok: true,
            codec: 'avc1.42001f',
            hardwareAcceleration: 'prefer-software',
            bitrate: 2000000,
          },
          audio: createOfflineAacTrack({
            channelData: channels,
            sampleRate: 48000,
            durationUs: 1000000,
          }),
        });
        const bytes = new Uint8Array(await result.blob.arrayBuffer());
        let binary = '';
        for (const b of bytes) binary += String.fromCharCode(b);
        return { mp4: btoa(binary), checks, pcm: Array.from(channels[0]), size: bytes.length };
      };
      const forward = await run('forward');
      const reverse = await run('reverse');
      const clip = {
        ...base,
        timeRemap: {
          version: 2,
          direction: 'forward',
          keyframes: [{ timeUs: 0, sourceTimeUs: 250000, interpolation: 'hold' }],
        },
      };
      const options = {
        clip,
        source,
        revision: 'synthetic-revision',
        replacementAssetId: undefined,
        outputSampleRate: 48000,
        signal: new AbortController().signal,
        assertCurrent: async () => {},
      };
      const rejected = async (fn) => {
        try {
          await fn();
          return false;
        } catch {
          return true;
        }
      };
      const controller = new AbortController();
      controller.abort();
      const cancelled = await rejected(() =>
        prepareSavedRemappedAudio({ ...options, signal: controller.signal }),
      );
      let checks = 0;
      const stale = await rejected(() =>
        prepareSavedRemappedAudio({
          ...options,
          assertCurrent: async () => {
            if (++checks === 2) throw new Error('stale');
          },
        }),
      );
      return { forward, reverse, cancelled, stale, staleChecks: checks };
    }),
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(Error('Browser integration timed out')), 60000);
      timer.unref();
    }),
  ]);
  if (!result.cancelled || !result.stale || result.staleChecks !== 2)
    throw Error('cancellation or late stale guard failed');
  for (const direction of ['forward', 'reverse']) {
    const item = result[direction];
    if (item.checks !== 2 || item.pcm.length !== rate)
      throw Error(`${direction}: preparation incomplete`);
    const output = join(scratch, `${direction}.mp4`);
    const decoded = join(scratch, `${direction}.f32`);
    await writeFile(output, Buffer.from(item.mp4, 'base64'));
    const proc = spawnSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        output,
        '-map',
        '0:a:0',
        '-ac',
        '1',
        '-ar',
        String(rate),
        '-f',
        'f32le',
        '-y',
        decoded,
      ],
      { encoding: 'utf8' },
    );
    if (proc.status !== 0) throw Error(`independent audio decode failed: ${proc.stderr}`);
    const pcm = await readFile(decoded);
    const correlations = [];
    for (const [start, end] of [
      [0.05, 0.45],
      [0.8, 0.95],
    ]) {
      let xy = 0,
        xx = 0,
        yy = 0;
      for (let i = start * rate; i < end * rate; i++) {
        const x = item.pcm[i],
          y = pcm.readFloatLE(i * 4);
        xy += x * y;
        xx += x * x;
        yy += y * y;
      }
      const corr = xy / Math.sqrt(xx * yy);
      if (corr < 0.95) throw Error(`${direction}: decoded PCM timing correlation ${corr}`);
      correlations.push(Number(corr.toFixed(4)));
    }
    const hold = item.pcm.slice(rate * 0.55, rate * 0.7);
    if (Math.max(...hold) - Math.min(...hold) > 1e-6) throw Error(`${direction}: hold PCM changed`);
    let holdMean = 0;
    for (let i = Math.round(rate * 0.55); i < Math.round(rate * 0.7); i++)
      holdMean += pcm.readFloatLE(i * 4);
    holdMean /= hold.length;
    if (Math.abs(holdMean - hold[0]) > 0.04) throw Error(`${direction}: decoded hold mean differs`);
    console.log(
      JSON.stringify({
        direction,
        encodedBytes: item.size,
        decodedFrames: pcm.length / 4,
        correlations,
        holdPreEncode: hold[0],
        currentChecks: item.checks,
      }),
    );
  }
  console.log(
    JSON.stringify({
      cancelled: result.cancelled,
      stale: result.stale,
      staleChecks: result.staleChecks,
      provenance: 'synthetic claim; desktop authority not exercised',
      encoder: 'real browser WebCodecs via offline export',
    }),
  );
} finally {
  await browser?.close();
  await server.close();
  console.log(`Synthetic scratch retained at ${scratch}`);
}
