import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BrowserWindow, session } from 'electron';

const MAX_HTML_BYTES = 90 * 1024 * 1024;
const MAX_PDF_BYTES = 128 * 1024 * 1024;
const PDF_HEADER = Buffer.from('%PDF-');
const PDF_EOF = Buffer.from('%%EOF');

export interface StoryboardPdfRequest {
  readonly htmlPath: string;
  readonly htmlBytes: number;
  readonly htmlSha256: string;
}

/** Print one already-generated, self-contained review document in an isolated hidden Chromium window. */
export async function printStoryboardHtmlToPdf(
  request: StoryboardPdfRequest,
  workDirectory: string,
): Promise<Buffer> {
  const directory = resolve(workDirectory);
  const htmlPath = resolve(request.htmlPath);
  if (
    dirname(htmlPath) !== directory ||
    basename(htmlPath) !== 'storyboard.html' ||
    request.htmlBytes < 1 ||
    request.htmlBytes > MAX_HTML_BYTES ||
    !/^[a-f0-9]{64}$/u.test(request.htmlSha256)
  )
    throw new Error('The storyboard HTML is outside its private render directory.');

  const html = readVerifiedHtml(htmlPath, request.htmlBytes, request.htmlSha256);
  const url = pathToFileURL(htmlPath).href;
  const isolatedSession = session.fromPartition(`joy-storyboard-print-${process.pid}`, {
    cache: false,
  });
  isolatedSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  isolatedSession.setPermissionCheckHandler(() => false);
  isolatedSession.webRequest.onBeforeRequest((details, callback) => {
    const allowed = details.url === url || details.url.startsWith('data:image/png;base64,');
    callback({ cancel: !allowed });
  });

  const window = new BrowserWindow({
    show: false,
    width: 1280,
    height: 720,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      webSecurity: true,
      session: isolatedSession,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, target) => {
    if (target !== url) event.preventDefault();
  });
  window.webContents.on('will-redirect', (event, target) => {
    if (target !== url) event.preventDefault();
  });
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());

  try {
    await window.loadURL(url);
    const imagesReady = await window.webContents.executeJavaScript(
      'Promise.all(Array.from(document.images, image => image.decode())).then(() => true)',
    );
    if (imagesReady !== true) throw new Error('Storyboard images did not finish decoding.');
    const pdf = await window.webContents.printToPDF({
      preferCSSPageSize: true,
      printBackground: true,
      displayHeaderFooter: false,
    });
    if (
      pdf.byteLength < PDF_HEADER.byteLength + PDF_EOF.byteLength ||
      pdf.byteLength > MAX_PDF_BYTES ||
      !pdf.subarray(0, PDF_HEADER.length).equals(PDF_HEADER) ||
      !pdf.includes(PDF_EOF)
    )
      throw new Error('Chromium returned an invalid or oversized storyboard PDF.');
    assertHtmlUnchanged(htmlPath, request.htmlBytes, request.htmlSha256, html);
    return pdf;
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}

function readVerifiedHtml(path: string, expectedBytes: number, expectedSha256: string): Buffer {
  const pathBefore = lstatSync(path);
  if (!pathBefore.isFile() || pathBefore.nlink !== 1 || pathBefore.size !== expectedBytes)
    throw new Error('The storyboard HTML changed before printing.');
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(descriptor);
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.size !== expectedBytes ||
      before.dev !== pathBefore.dev ||
      before.ino !== pathBefore.ino
    )
      throw new Error('The storyboard HTML changed before printing.');
    const bytes = Buffer.alloc(expectedBytes);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const count = readSync(descriptor, bytes, offset, bytes.byteLength - offset, offset);
      if (count <= 0) throw new Error('The storyboard HTML is truncated.');
      offset += count;
    }
    const after = fstatSync(descriptor);
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.nlink !== after.nlink ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      createHash('sha256').update(bytes).digest('hex') !== expectedSha256
    )
      throw new Error('The storyboard HTML changed while it was read.');
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

function assertHtmlUnchanged(
  path: string,
  expectedBytes: number,
  expectedSha256: string,
  original: Buffer,
): void {
  const current = readVerifiedHtml(path, expectedBytes, expectedSha256);
  if (!current.equals(original))
    throw new Error('The storyboard HTML changed while it was printed.');
}
