import { useContext, useEffect, useRef, useState } from 'react';
import { applyColorGradeToPixels } from '@joy-media/renderer-pixi';
import { EditorPanelContext } from './editor-panel-context.js';
import { parseVerifiedColorLut } from './project-color-luts.js';
import { effectBeforePreviewUrl } from './effect-preview-url.js';

export function builtInLookUrl(id: string): string {
  return `/looks/preview/${encodeURIComponent(id)}.webp?v=alpine-v1`;
}

// Only load visible project LUTs, one at a time. Never retain a decoded cube
// after painting the thumbnail or apply a preview to the user's grade.
let queue = Promise.resolve();
export function ProjectLookThumbnail({ assetId }: { assetId: string }) {
  const editor = useContext(EditorPanelContext);
  const asset = editor?.visualProject.assets[assetId];
  const hash = asset?.kind === 'lut' ? asset.sha256 : undefined;
  const load = editor?.loadProjectAssetBlob;
  const ref = useRef<HTMLCanvasElement>(null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    setUnavailable(false);
    canvas.width = 160;
    if (!hash || !load) {
      setUnavailable(true);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const paint = async () => {
      if (signal.aborted) return;
      const blob = await load(assetId, signal);
      if (signal.aborted) return;
      const lut = await parseVerifiedColorLut(blob, hash);
      const image = new Image();
      image.src = effectBeforePreviewUrl();
      await image.decode();
      if (signal.aborted) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('No canvas');
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
      applyColorGradeToPixels(
        frame.data,
        {
          version: 2,
          lift: 0,
          gamma: 1,
          gain: 1,
          saturation: 1,
          lut: { assetId, sha256: hash, intensity: 1 },
        },
        lut,
      );
      ctx.putImageData(frame, 0, 0);
    };
    const enqueue = () => {
      queue = queue.then(paint).catch(() => {
        if (!signal.aborted) setUnavailable(true);
      });
    };
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? undefined
        : new IntersectionObserver((entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) return;
            observer?.disconnect();
            enqueue();
          });
    if (observer) observer.observe(canvas);
    else enqueue();
    return () => {
      controller.abort();
      observer?.disconnect();
    };
  }, [assetId, hash, load]);
  return (
    <span className="look-thumb look-thumb--custom">
      <canvas ref={ref} width={160} height={120} hidden={unavailable} aria-hidden="true" />
      {unavailable && <span>Preview unavailable</span>}
    </span>
  );
}
