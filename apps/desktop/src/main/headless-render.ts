import { app, BrowserWindow, ipcMain, net, session } from 'electron';
import { createHash } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readSync,
  statSync,
} from 'node:fs';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readSavedProjectHead } from '@joy-media/project-persistence/desktop';
import { SqliteLocalAssetStore } from '../store/local-assets.js';
import { PACKAGED_RENDERER_ORIGIN, PACKAGED_RENDERER_SCHEME } from './window.js';

export const HEADLESS_RENDER_ARGUMENT = '--joy-media-render-request=';
const RENDER_PAGE = PACKAGED_RENDERER_ORIGIN + '/headless-render.html';
const ASSET_PREFIX = '/headless-asset/';
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_MEDIA_BYTES = 128 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024 * 1024;
const MAX_CHUNK_BYTES = 1024 * 1024;

interface RenderRequest {
  readonly version: 1;
  readonly kind: 'render';
  readonly databasePath: string;
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly preset: string;
}

interface VerifyExportRequest {
  readonly version: 1;
  readonly kind: 'verify-export';
  readonly inputPath: string;
}

type HeadlessRequest = RenderRequest | VerifyExportRequest;

function readRequest(requestPath: string): HeadlessRequest {
  const request: unknown = JSON.parse(readFileSync(requestPath, 'utf8'));
  if (
    request !== null &&
    typeof request === 'object' &&
    'version' in request &&
    request.version === 1 &&
    'kind' in request &&
    request.kind === 'verify-export' &&
    'inputPath' in request &&
    typeof request.inputPath === 'string' &&
    request.inputPath === resolve(request.inputPath)
  )
    return { version: 1, kind: 'verify-export', inputPath: request.inputPath };
  if (
    !request ||
    typeof request !== 'object' ||
    !('version' in request) ||
    request.version !== 1 ||
    !('databasePath' in request) ||
    typeof request.databasePath !== 'string' ||
    request.databasePath !== resolve(request.databasePath) ||
    !('projectId' in request) ||
    typeof request.projectId !== 'string' ||
    !ID.test(request.projectId) ||
    !('expectedRevision' in request) ||
    typeof request.expectedRevision !== 'string' ||
    request.expectedRevision.length === 0 ||
    request.expectedRevision.length > 256 ||
    !('preset' in request) ||
    typeof request.preset !== 'string' ||
    !ID.test(request.preset)
  )
    throw new Error('Invalid offscreen render request.');
  return {
    version: 1,
    kind: 'render',
    databasePath: request.databasePath,
    projectId: request.projectId,
    expectedRevision: request.expectedRevision,
    preset: request.preset,
  };
}

function publicMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : 'The offscreen renderer failed.';
  return message.replace(/\p{C}/gu, ' ').slice(0, 240);
}

function checkedVerification(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object')
    throw new Error('The decoded export receipt is missing.');
  const result = value as Record<string, unknown>;
  if (
    result['container'] !== 'mp4' ||
    result['videoCodec'] !== 'h264' ||
    result['audioCodec'] !== 'aac'
  )
    throw new Error('The decoded export receipt has unexpected codecs.');
  for (const key of [
    'width',
    'height',
    'frameRate',
    'durationUs',
    'decodedFrames',
    'decodedAudioFrames',
    'sampleRate',
    'channels',
  ]) {
    if (!Number.isSafeInteger(result[key]) || (result[key] as number) <= 0)
      throw new Error('The decoded export receipt is invalid.');
  }
  return result;
}

function checkedExistingVerification(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object')
    throw new Error('The decoded MP4 verification report is missing.');
  const report = value as Record<string, unknown>;
  const integerCounts = [
    'durationUs',
    'videoTrackCount',
    'decodedVideoFrames',
    'audioTrackCount',
    'decodedAudioFrames',
  ];
  if (
    report.container !== 'mp4' ||
    !integerCounts.every(
      (key) => Number.isSafeInteger(report[key]) && (report[key] as number) >= 0,
    ) ||
    (report.videoTrackCount as number) < 1 ||
    (report.decodedVideoFrames as number) < 1 ||
    !Array.isArray(report.videoTracks) ||
    report.videoTracks.length !== report.videoTrackCount ||
    !Array.isArray(report.audioTracks) ||
    report.audioTracks.length !== report.audioTrackCount
  )
    throw new Error('The decoded MP4 verification report is invalid.');
  return report;
}

/** Run before single-instance locking or reading Desktop's ordinary profile. */
export function startHeadlessRender(requestArgument: string, rendererRoot: string): void {
  const requestPath = resolve(requestArgument);
  if (basename(requestPath) !== 'request.json' || !existsSync(requestPath)) {
    app.exit(2);
    return;
  }
  const directory = dirname(requestPath);
  const chromiumProfile = join(directory, 'browser');
  mkdirSync(chromiumProfile, { recursive: true });
  app.setPath('userData', chromiumProfile);
  app.commandLine.appendSwitch('disable-background-networking');

  const outputPath = join(directory, 'encoded.mp4');
  const receiptPath = join(directory, 'result.json');
  let completed = false;
  const settle = async (data: object, code: number) => {
    if (completed) return;
    completed = true;
    await writeFile(receiptPath, JSON.stringify(data), { flag: 'wx' }).catch(() => undefined);
    app.exit(code);
  };
  const fail = (message: string, code = 'renderer_failed') =>
    settle({ version: 1, kind: 'error', code, message }, 1);

  void app
    .whenReady()
    .then(async () => {
      if (statSync(requestPath).size > 8192) throw new Error('Invalid offscreen render request.');
      const request = readRequest(requestPath);
      let head: ReturnType<typeof readSavedProjectHead>;
      if (request.kind === 'render') {
        head = readSavedProjectHead(request.databasePath, request.projectId);
        if (head === undefined) throw new Error('The saved project was not found.');
        if (head.revision !== request.expectedRevision)
          throw new Error('The saved project revision changed.');
      } else {
        head = undefined;
        const inputStats = statSync(request.inputPath, { throwIfNoEntry: false });
        const canonicalInput = realpathSync(request.inputPath);
        if (
          inputStats === undefined ||
          !inputStats.isFile() ||
          inputStats.size < 8 ||
          canonicalInput !== request.inputPath
        )
          throw new Error('The MP4 input is unavailable or changed.');
        const signature = Buffer.alloc(8);
        const descriptor = openSync(request.inputPath, 'r');
        try {
          if (readSync(descriptor, signature, 0, signature.length, 0) !== signature.length)
            throw new Error('The MP4 input signature is truncated.');
        } finally {
          closeSync(descriptor);
        }
        if (signature.toString('ascii', 4) !== 'ftyp')
          throw new Error('The input does not have an MP4 ftyp signature.');
      }
      const sandbox = session.fromPartition('joy-headless-render');
      sandbox.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      sandbox.setPermissionCheckHandler(() => false);
      sandbox.webRequest.onBeforeRequest((details, callback) => {
        const allowed =
          details.url.startsWith(PACKAGED_RENDERER_ORIGIN + '/') || details.url.startsWith('blob:');
        callback({ cancel: !allowed });
      });

      let totalMediaBytes = 0;
      const assetResponses = new Map<
        string,
        Promise<{ bytes: Uint8Array<ArrayBuffer>; mimeType: string } | undefined>
      >();
      async function loadAsset(id: string) {
        if (
          request.kind !== 'render' ||
          !ID.test(id) ||
          head === undefined ||
          !Object.hasOwn(head.bundle.visual.assets, id)
        )
          return undefined;
        const expected = head.bundle.visual.assets[id];
        if (expected === undefined) return undefined;
        const db = new DatabaseSync(request.databasePath, { readOnly: true });
        let asset;
        try {
          asset = new SqliteLocalAssetStore(db, () => '').get(id);
        } finally {
          db.close();
        }
        if (
          asset?.storedPath === undefined ||
          !SHA256.test(asset.sha256) ||
          asset.bytes <= 0 ||
          asset.kind !== expected.kind ||
          (expected.sha256 !== undefined && expected.sha256 !== asset.sha256) ||
          (expected.bytes !== undefined && expected.bytes !== asset.bytes)
        )
          return undefined;
        const originals = join(dirname(request.databasePath), 'media', 'originals');
        const expectedPath = join(originals, asset.sha256 + '.bin');
        if (
          resolve(asset.storedPath) !== expectedPath ||
          realpathSync(expectedPath) !== join(realpathSync(originals), asset.sha256 + '.bin') ||
          statSync(expectedPath).size !== asset.bytes
        )
          return undefined;
        totalMediaBytes += asset.bytes;
        if (totalMediaBytes > MAX_MEDIA_BYTES)
          throw new Error('The offscreen media limit was exceeded.');
        const contents = await readFile(expectedPath);
        if (
          contents.byteLength !== asset.bytes ||
          createHash('sha256').update(contents).digest('hex') !== asset.sha256
        )
          return undefined;
        const mime = expected.descriptor?.mimeType;
        return {
          bytes: new Uint8Array(contents),
          mimeType:
            mime !== undefined && /^[a-z]+\/[a-z0-9.+-]+$/i.test(mime)
              ? mime
              : 'application/octet-stream',
        };
      }
      sandbox.protocol.handle(PACKAGED_RENDERER_SCHEME, async (input) => {
        const url = new URL(input.url);
        if (input.method !== 'GET' || url.hostname !== 'renderer' || url.search !== '')
          return new Response(null, { status: 403 });
        if (url.pathname.startsWith(ASSET_PREFIX)) {
          const id = decodeURIComponent(url.pathname.slice(ASSET_PREFIX.length));
          let asset = assetResponses.get(id);
          if (asset === undefined) {
            asset = loadAsset(id).catch(() => undefined);
            assetResponses.set(id, asset);
          }
          const result = await asset;
          return result === undefined
            ? new Response(null, { status: 404 })
            : new Response(result.bytes, { headers: { 'content-type': result.mimeType } });
        }
        if (url.pathname === '/headless-input.mp4' && request.kind === 'verify-export')
          return headlessInputResponse(
            request.inputPath,
            input.method,
            input.headers.get('range') ?? undefined,
          );
        if (
          url.pathname !== '/headless-render.html' &&
          !/^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname)
        )
          return new Response(null, { status: 404 });
        return net.fetch(pathToFileURL(join(rendererRoot, url.pathname.slice(1))).href);
      });

      const window = new BrowserWindow({
        show: false,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
          preload: join(import.meta.dirname, '..', 'preload', 'headless-render.cjs'),
          session: sandbox,
        },
      });
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', (event) => event.preventDefault());
      window.webContents.on('render-process-gone', () => {
        void fail('The offscreen renderer stopped.');
      });
      window.on('closed', () => {
        void fail('The offscreen renderer closed.');
      });
      const trusted = (event: Electron.IpcMainInvokeEvent) => {
        if (
          completed ||
          event.sender !== window.webContents ||
          event.senderFrame?.url !== RENDER_PAGE ||
          event.senderFrame.parent !== null
        )
          throw new Error('The render request is no longer active.');
      };

      let outputBytes = 0;
      let appending = false;
      const hash = createHash('sha256');
      ipcMain.handle('joy.headless-render.request', (event) => {
        trusted(event);
        if (request.kind === 'verify-export')
          return { kind: 'verify-export', inputUrl: '/headless-input.mp4' };
        if (head === undefined) throw new Error('The saved project is unavailable.');
        return { kind: 'render', bundle: head.bundle, preset: request.preset };
      });
      ipcMain.handle('joy.headless-render.append', async (event, bytes: ArrayBuffer) => {
        trusted(event);
        if (
          !(bytes instanceof ArrayBuffer) ||
          bytes.byteLength === 0 ||
          bytes.byteLength > MAX_CHUNK_BYTES ||
          outputBytes + bytes.byteLength > MAX_OUTPUT_BYTES ||
          appending
        )
          throw new Error('The offscreen renderer returned an invalid output chunk.');
        appending = true;
        try {
          const buffer = Buffer.from(bytes);
          await appendFile(outputPath, buffer, { flag: outputBytes === 0 ? 'wx' : 'a' });
          hash.update(buffer);
          outputBytes += buffer.byteLength;
        } finally {
          appending = false;
        }
      });
      ipcMain.handle('joy.headless-render.finish', (event, verification: unknown) => {
        trusted(event);
        if (request.kind === 'verify-export') {
          const report = checkedExistingVerification(verification);
          void settle({ version: 1, kind: 'verified-export', verification: report }, 0);
          return;
        }
        if (outputBytes === 0 || appending) throw new Error('The encoded artifact is incomplete.');
        if (head === undefined) throw new Error('The saved project disappeared during encoding.');
        const result = checkedVerification(verification);
        void settle(
          {
            version: 1,
            kind: 'encoded',
            projectId: request.projectId,
            revision: head.revision,
            preset: request.preset,
            bytes: outputBytes,
            sha256: hash.digest('hex'),
            verification: result,
          },
          0,
        );
      });
      ipcMain.handle('joy.headless-render.fail', (event, message: unknown) => {
        trusted(event);
        void fail(
          typeof message === 'string'
            ? publicMessage(new Error(message))
            : 'The offscreen renderer failed.',
          request.kind === 'verify-export' ? 'decode_failed' : 'renderer_failed',
        );
      });
      await window.loadURL(RENDER_PAGE);
    })
    .catch((error: unknown) => fail(publicMessage(error)));
}

function headlessInputResponse(
  path: string,
  method: string,
  rangeHeader: string | undefined,
): Response {
  const size = statSync(path).size;
  const baseHeaders = {
    'content-type': 'video/mp4',
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
  };
  if (method === 'HEAD')
    return new Response(null, {
      status: 200,
      headers: { ...baseHeaders, 'content-length': String(size) },
    });
  if (method !== 'GET') return new Response(null, { status: 405 });
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (rangeHeader !== undefined) {
    const match = /^bytes=(\d+)-(\d*)$/u.exec(rangeHeader);
    if (match === null)
      return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size)
      return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
    status = 206;
  }
  const headers = {
    ...baseHeaders,
    'content-length': String(end - start + 1),
    ...(status === 206 ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
  };
  const stream = createReadStream(path, { start, end });
  return new Response(Readable.toWeb(stream) as ReadableStream, { status, headers });
}
