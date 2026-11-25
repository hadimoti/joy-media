/** Minimal media-element boundary shared by the browser decoder and editor. */
export interface HtmlMediaSourceTarget {
  src: string;
  crossOrigin: string | null;
}

const priorCrossOriginByMedia = new WeakMap<object, string | null>();

/**
 * Set an HTML media source while opting trusted JOY native assets into CORS.
 * The joy-asset protocol grants renderer access to its own responses; media
 * elements still need anonymous CORS mode before their source is requested so
 * decoded frames can be read back from a canvas. Other schemes retain their
 * existing crossorigin behavior, except that a mode set here is cleared when
 * moving away from joy-asset.
 */
export function setHtmlMediaSource(media: HtmlMediaSourceTarget, sourceUrl: string): void {
  const trustedNativeSource = /^joy-asset:/i.test(sourceUrl);
  if (trustedNativeSource) {
    if (media.crossOrigin !== 'anonymous') {
      // Capture the mode only when this helper needs to override it. If an
      // earlier anonymous mode was changed externally, remember that new mode.
      priorCrossOriginByMedia.set(media, media.crossOrigin);
      media.crossOrigin = 'anonymous';
    }
  } else if (priorCrossOriginByMedia.has(media)) {
    const priorCrossOrigin = priorCrossOriginByMedia.get(media)!;
    priorCrossOriginByMedia.delete(media);
    // Restore the caller's mode only while the anonymous mode we applied is
    // still present; a later external change takes precedence.
    if (media.crossOrigin === 'anonymous') media.crossOrigin = priorCrossOrigin;
  }

  if (media.src !== sourceUrl) media.src = sourceUrl;
}
