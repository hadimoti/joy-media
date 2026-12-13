import { expect, test } from '@playwright/test';

test('stock review draws image and video source frames and rejects stale or undecodable frames', async ({
  page,
}) => {
  await page.route('**/__stock_frame_test', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }),
  );
  await page.goto('/__stock_frame_test');
  const result = await page.evaluate(async () => {
    const { createAgentPreviewStore, isAgentPreviewBundleReady } =
      await import('/src/agent-preview-store.ts');
    const { renderStockProposalFrame } = await import('/src/stock-proposal-frame.ts');
    const store = createAgentPreviewStore();
    const source = document.createElement('canvas');
    source.width = 3;
    source.height = 2;
    const context = source.getContext('2d')!;
    context.fillStyle = '#22cc88';
    context.fillRect(0, 0, 3, 2);
    const png = await new Promise<Blob>((resolve) => source.toBlob((blob) => resolve(blob!)));
    const canvas = document.createElement('canvas');
    document.body.append(canvas);
    const publish = (blob: Blob) => {
      const bundle = store.publish({
        runId: 'stock',
        baseRevision: 'scratch',
        timeline: { canonical: {}, preview: {} },
        stock: new Map([['image', blob]]),
      });
      store.acknowledgeRender('stock', bundle.version, 'timeline');
      return bundle.version;
    };
    const version = publish(png);
    const before = isAgentPreviewBundleReady(store.getBundle());
    let release = () => {};
    await new Promise<void>((resolve, reject) => {
      const unsubscribe = store.subscribe(() => {
        unsubscribe();
        resolve();
      });
      release = renderStockProposalFrame(canvas, store, version, 'image', png, () =>
        reject(new Error('PNG failed')),
      );
    });
    const rgba = Array.from(canvas.getContext('2d')!.getImageData(1, 1, 1, 1).data);
    const after = isAgentPreviewBundleReady(store.getBundle());
    release();
    source.width = 64;
    source.height = 32;
    const stream = source.captureStream(12);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
    const video = await new Promise<Blob>((resolve, reject) => {
      recorder.ondataavailable = (event) => resolve(event.data);
      recorder.onerror = () => reject(new Error('Video capture failed'));
      recorder.start();
      context.fillStyle = '#ff0000';
      context.fillRect(0, 0, 64, 32);
      setTimeout(() => {
        context.fillStyle = '#0000ff';
        context.fillRect(0, 0, 64, 32);
        setTimeout(() => recorder.stop(), 200);
      }, 250);
    });
    stream.getTracks().forEach((track) => track.stop());
    const videoVersion = publish(video);
    await new Promise<void>((resolve, reject) => {
      const unsubscribe = store.subscribe(() => {
        unsubscribe();
        resolve();
      });
      release = renderStockProposalFrame(canvas, store, videoVersion, 'image', video, () =>
        reject(new Error('Video first frame failed')),
      );
    });
    const [red, , blue] = canvas.getContext('2d')!.getImageData(32, 16, 1, 1).data;
    const sourceOnly =
      store.getState().stockSourcesOnly === true &&
      red! > 225 &&
      blue! < 30 &&
      canvas.width === 64 &&
      canvas.height === 32;
    release();
    const corrupt = new Blob(['invalid'], { type: 'image/png' });
    const replacement = publish(corrupt);
    store.acknowledgeStockFrame(version, 'image');
    await new Promise<void>((resolve) => {
      release = renderStockProposalFrame(canvas, store, replacement, 'image', corrupt, resolve);
    });
    release();
    const invalid = isAgentPreviewBundleReady(store.getBundle());
    store.clear();
    return { before, after, rgba, invalid, sourceOnly };
  });
  expect(result).toEqual({
    before: false,
    after: true,
    rgba: [34, 204, 136, 255],
    invalid: false,
    sourceOnly: true,
  });
});
