import { useEffect, useRef, useState } from 'react';
import { releaseMediaObjectUrl } from './media-object-url.js';

type Props = {
  readonly src: string;
  readonly fallbackSrc?: string | undefined;
  readonly title: string;
  readonly timeoutMs?: number;
};
let active = 0;
const waiting: Array<() => void> = [];
function acquire(start: () => void): () => void {
  let held = false;
  let cancelled = false;
  const run = () => {
    if (!cancelled) {
      held = true;
      active++;
      start();
    }
  };
  if (active < 4) run();
  else waiting.push(run);
  return () => {
    cancelled = true;
    const index = waiting.indexOf(run);
    if (index >= 0) waiting.splice(index, 1);
    if (held) {
      held = false;
      active--;
      waiting.shift()?.();
    }
  };
}

export function StockThumbnail(props: Props) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => setVisible(Boolean(entry?.isIntersecting)),
      { rootMargin: '100px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <span ref={ref} className="asset-stock-thumbnail-observer">
      {visible && <AdmittedThumbnail {...props} />}
    </span>
  );
}

function AdmittedThumbnail(props: Props) {
  const [admitted, setAdmitted] = useState(false);
  const release = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    release.current = acquire(() => setAdmitted(true));
    return () => {
      release.current?.();
      release.current = undefined;
      setAdmitted(false);
    };
  }, []);
  const complete = () => {
    release.current?.();
    release.current = undefined;
  };
  return admitted ? <LoadedThumbnail {...props} complete={complete} /> : null;
}

function LoadedThumbnail({
  src,
  fallbackSrc,
  title,
  timeoutMs = 15_000,
  complete,
}: Props & { readonly complete: () => void }) {
  const [state, setState] = useState<'loading' | 'loaded' | 'error'>('loading');
  const [usingFallback, setUsingFallback] = useState(false);
  const [objectUrl, setObjectUrl] = useState<string>();
  const imageRef = useRef<HTMLImageElement>(null);
  const failed = state === 'error';
  useEffect(() => {
    if (state !== 'loading') complete();
  }, [state, complete]);
  useEffect(() => {
    if (state !== 'loading') return;
    const timer = setTimeout(() => setState('error'), timeoutMs);
    return () => clearTimeout(timer);
  }, [state, timeoutMs]);
  useEffect(() => {
    if (state !== 'loading' || usingFallback || !fallbackSrc || fallbackSrc === src) return;
    const timer = setTimeout(() => setUsingFallback(true), Math.floor(timeoutMs / 2));
    return () => clearTimeout(timer);
  }, [state, usingFallback, fallbackSrc, src, timeoutMs]);
  useEffect(() => {
    if (failed) return;
    const controller = new AbortController();
    let url: string | undefined;
    setObjectUrl(undefined);
    const target = usingFallback ? fallbackSrc : src;
    if (!target) return;
    void fetch(target, { signal: controller.signal, credentials: 'omit' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Thumbnail unavailable');
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setObjectUrl(url);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        if (!usingFallback && fallbackSrc && fallbackSrc !== src) setUsingFallback(true);
        else setState('error');
      });
    return () => {
      controller.abort();
      // The image is mounted after this effect starts; release its current consumer.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      if (url) releaseMediaObjectUrl(imageRef.current, url);
    };
  }, [src, fallbackSrc, usingFallback, failed]);
  return (
    <>
      {state !== 'loaded' && (
        <span
          className="asset-stock-thumbnail-placeholder"
          role={state === 'error' ? 'status' : undefined}
        >
          {state === 'error' ? 'Thumbnail unavailable' : 'Loading thumbnail…'}
        </span>
      )}
      {state !== 'error' && objectUrl && (
        <img
          ref={imageRef}
          src={objectUrl}
          alt={title}
          draggable={false}
          onLoad={() => setState('loaded')}
          onError={() => {
            if (!usingFallback && fallbackSrc && fallbackSrc !== src) setUsingFallback(true);
            else setState('error');
          }}
        />
      )}
    </>
  );
}
