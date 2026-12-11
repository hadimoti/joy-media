import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { assertScene3dBindingsValid } from './export-media-readiness.js';
import { registerHeadlessProjectFonts } from './headless-project-fonts.js';
import { createIsolatedCompositionCapture } from './media-observation/isolated-composition-capture.js';
import { flattenRootTimelineVideoClipsForFrameSampling } from './timeline-nested-playback.js';

const MAX_PIXELS = 1920 * 1080;
const MAX_PNG_BYTES = 32 * 1024 * 1024;

interface HeadlessFrameInput {
  readonly bundle: ProjectDocumentBundle;
  readonly timeUs: number;
  readonly loadAsset: (id: string, signal: AbortSignal) => Promise<Blob | undefined>;
  readonly signal: AbortSignal;
  readonly width?: number;
  readonly height?: number;
}

/** Samples the saved project through the same isolated Pixi composition capture used for preview evidence. */
export async function renderHeadlessFrame({
  bundle,
  timeUs,
  loadAsset,
  signal,
  width,
  height,
}: HeadlessFrameInput): Promise<{
  readonly blob: Blob;
  readonly width: number;
  readonly height: number;
}> {
  if (!Number.isSafeInteger(timeUs) || timeUs < 0)
    throw new Error('The requested frame time is invalid.');
  const root = bundle.visual.compositions[bundle.visual.rootCompositionId];
  if (root === undefined) throw new Error('The saved composition is missing.');
  const targetWidth = width ?? root.width;
  const targetHeight = height ?? root.height;
  if (
    !Number.isSafeInteger(targetWidth) ||
    !Number.isSafeInteger(targetHeight) ||
    targetWidth <= 0 ||
    targetHeight <= 0 ||
    targetWidth * targetHeight > MAX_PIXELS
  )
    throw new Error('The requested frame exceeds the offscreen capture limit.');
  let missingSource = false;
  const capture = createIsolatedCompositionCapture({
    timelineProject: bundle.timeline,
    visualProject: bundle.visual,
    loadProjectAssetBlob: async (id) => {
      const blob = await loadAsset(id, signal);
      if (blob === undefined || blob.size === 0) missingSource = true;
      return blob;
    },
    cspSafe: true,
    requireCustomLuts: true,
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
  });
  let releaseFonts: () => void = () => undefined;
  try {
    releaseFonts = await registerHeadlessProjectFonts(bundle.visual, loadAsset, signal);
    if (bundle.timeline.compositions !== undefined && bundle.visual.pluginData !== undefined) {
      assertScene3dBindingsValid(
        bundle.visual,
        bundle.timeline,
        flattenRootTimelineVideoClipsForFrameSampling(bundle.timeline, bundle.visual),
      );
    }
    const ready = await capture.composition.readiness.check(capture.composition.snapshot, signal);
    if (ready.font !== 'ready') throw new Error('A project font could not be loaded.');
    if (ready.asset !== 'ready')
      throw new Error('A custom color LUT could not be loaded or verified.');
    const canvas = await capture.paintFrame(timeUs, signal);
    if (missingSource) throw new Error('A visible frame source is unavailable or changed.');
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (value) =>
          value === null
            ? reject(new Error('The sampled frame could not be encoded as PNG.'))
            : resolve(value),
        'image/png',
      );
    });
    if (blob.type !== 'image/png' || blob.size === 0 || blob.size > MAX_PNG_BYTES)
      throw new Error('The sampled PNG is empty or exceeds the size limit.');
    return { blob, width: canvas.width, height: canvas.height };
  } finally {
    releaseFonts();
    capture.release();
  }
}
