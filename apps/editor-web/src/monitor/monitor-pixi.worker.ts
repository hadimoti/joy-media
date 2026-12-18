import { flattenRenderNodes } from '@joy-media/render-ir';
import {
  createBrowserPixiRenderer,
  configurePixiWorkerEnvironment,
  waitForFrameTextFonts,
  type BrowserPixiRenderer,
  type BrowserVideoFrameBitmap,
} from '@joy-media/renderer-pixi/browser';
import {
  previewLutKey,
  type PreviewBounds,
  type PreviewMedia,
  type PreviewRequest,
  type PreviewResponse,
} from './monitor-pixi-protocol.js';

const worker = globalThis as typeof globalThis & {
  readonly fonts: FontFaceSet;
  postMessage(message: PreviewResponse, transfer?: Transferable[]): void;
};
const lifetime = new AbortController();
let renderer: BrowserPixiRenderer<OffscreenCanvas> | undefined;
let displayed:
  { readonly frame: PreviewMedia['frame']; readonly fontFamilies: readonly string[] } | undefined;
let bitmaps = new Map<string, BrowserVideoFrameBitmap>();
let luts: PreviewMedia['luts'] | undefined;
const projectFonts = new Map<string, FontFace>();

function pruneProjectFonts(families: readonly string[]): void {
  for (const [family, face] of projectFonts) {
    if (!families.includes(family)) {
      worker.fonts.delete(face);
      projectFonts.delete(family);
    }
  }
}

async function loadProjectFonts(media: PreviewMedia): Promise<void> {
  for (const [family, source] of media.fonts) {
    if (projectFonts.has(family)) continue;
    const face = new FontFace(family, source);
    await face.load();
    worker.fonts.add(face);
    projectFonts.set(family, face);
  }
}

async function respond(request: PreviewRequest): Promise<void> {
  if (request.kind === 'init') {
    configurePixiWorkerEnvironment();
    for (const { family, source, descriptors } of request.fonts) {
      worker.fonts.add(new FontFace(family, source, descriptors));
    }
    request.canvas.addEventListener('webglcontextlost', () => {
      worker.postMessage({ error: 'Monitor worker lost its WebGL context' });
    });
    renderer = await createBrowserPixiRenderer({
      canvas: request.canvas,
      ...(request.resolution === undefined ? {} : { resolution: request.resolution }),
      requireWebGl: true,
      resolveColorLut: (grade) => luts?.get(previewLutKey(grade)),
    });
    worker.postMessage({ id: request.id, resolution: renderer.resolution });
    return;
  }
  if (renderer === undefined) throw new Error('Monitor worker is not initialized');
  if (request.kind === 'view') {
    renderer.setView(...request.view);
    worker.postMessage({ id: request.id, resolution: renderer.resolution });
    return;
  }

  if (request.kind === 'frame') {
    if (request.view !== undefined) renderer.setView(...request.view);
    const { media } = request;
    const next = new Map<string, BrowserVideoFrameBitmap>();
    for (const id of media.bitmapIds) {
      const bitmap = media.changed.get(id) ?? bitmaps.get(id);
      if (bitmap !== undefined) next.set(id, bitmap);
    }
    bitmaps = next;
    luts = media.luts;
    pruneProjectFonts(media.fontFamilies);
    await loadProjectFonts(media);
    await waitForFrameTextFonts(media.frame, lifetime.signal);
    renderer.render(media.frame, bitmaps);
    displayed = { frame: media.frame, fontFamilies: media.fontFamilies };
    const bounds: PreviewBounds = [];
    for (const node of flattenRenderNodes(media.frame.nodes)) {
      const box = renderer.nodeBounds(node.id);
      if (box !== undefined) bounds.push([node.id, box]);
    }
    worker.postMessage({ id: request.id, resolution: renderer.resolution, bounds });
    return;
  }

  const alternate = request.alternate;
  const normalLuts = luts;
  if (alternate !== undefined && displayed !== undefined) {
    // Load assets before altering the visible surface. Restore it in the same
    // task as the temporary ungraded draw, before posting the pixels.
    await loadProjectFonts(alternate);
    await waitForFrameTextFonts(alternate.frame, lifetime.signal);
  }
  let pixels;
  try {
    if (alternate !== undefined && displayed !== undefined) {
      luts = alternate.luts;
      renderer.render(alternate.frame, alternate.changed);
    }
    pixels = displayed === undefined ? undefined : renderer.readPixels(...request.read);
  } finally {
    if (alternate !== undefined && displayed !== undefined) {
      luts = normalLuts;
      pruneProjectFonts(displayed.fontFamilies);
      renderer.render(displayed.frame, bitmaps);
    }
  }
  const message: PreviewResponse = { id: request.id, resolution: renderer.resolution, pixels };
  worker.postMessage(message, pixels === undefined ? [] : [pixels.data.buffer as ArrayBuffer]);
}

worker.addEventListener('message', (event: MessageEvent<PreviewRequest>) => {
  void respond(event.data).catch((reason: unknown) =>
    worker.postMessage({
      error: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason),
    }),
  );
});
