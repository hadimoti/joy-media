import { releaseMediaObjectUrl } from './media-object-url.js';
import type { AgentPreviewStore } from './agent-preview-store.js';

export function renderStockProposalFrame(
  canvas: HTMLCanvasElement,
  store: AgentPreviewStore,
  version: number,
  id: string,
  blob: Blob,
  fail: () => void,
) {
  const url = URL.createObjectURL(blob);
  const media = blob.type.startsWith('video/') ? document.createElement('video') : new Image();
  const event = media instanceof HTMLVideoElement ? 'loadeddata' : 'load';

  function draw() {
    if (!canvas || !canvas.isConnected || store.stockFrames?.(version)?.get(id) !== blob) return;
    try {
      const width = media instanceof HTMLVideoElement ? media.videoWidth : media.naturalWidth;
      const height = media instanceof HTMLVideoElement ? media.videoHeight : media.naturalHeight;
      if (!width || !height) return fail();
      const scale = Math.min(480 / width, 320 / height, 1);
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const context = canvas.getContext('2d');
      if (!context) return fail();
      context.drawImage(media, 0, 0, canvas.width, canvas.height);
      if (
        !context
          .getImageData(0, 0, canvas.width, canvas.height)
          .data.some((value, index) => index % 4 === 3 && value > 0)
      )
        return fail();
      store.acknowledgeStockFrame?.(version, id);
    } catch {
      fail();
    }
  }
  media.addEventListener(event, draw, { once: true });
  media.addEventListener('error', fail, { once: true });
  if (media instanceof HTMLVideoElement) {
    media.muted = true;
    media.preload = 'auto';
  }
  media.src = url;
  return () => {
    media.removeEventListener(event, draw);
    media.removeEventListener('error', fail);
    releaseMediaObjectUrl(media, url);
  };
}
