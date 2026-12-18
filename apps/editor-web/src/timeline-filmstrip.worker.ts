import {
  decodeFilmstripFrames,
  type FilmstripDecodeOptions,
} from './timeline-filmstrip-decoder.js';

type FilmstripRequest =
  | {
      readonly kind: 'decode';
      readonly id: number;
      readonly blob: Blob;
      readonly times: readonly number[];
      readonly options?: FilmstripDecodeOptions;
    }
  | { readonly kind: 'cancel'; readonly id: number };

export interface FilmstripResponse {
  readonly id: number;
  readonly frames?: ReadonlyMap<number, string>;
}

const active = new Map<number, AbortController>();
const worker = globalThis as typeof globalThis & {
  postMessage(message: FilmstripResponse): void;
};

worker.addEventListener('message', ({ data }: MessageEvent<FilmstripRequest>) => {
  if (data.kind === 'cancel') {
    active.get(data.id)?.abort();
    return;
  }
  const controller = new AbortController();
  active.set(data.id, controller);
  void decodeFilmstripFrames(data.blob, data.times, controller.signal, data.options)
    .then((frames) => {
      if (!controller.signal.aborted) worker.postMessage({ id: data.id, frames });
    })
    .catch(() => {
      if (!controller.signal.aborted) worker.postMessage({ id: data.id });
    })
    .finally(() => active.delete(data.id));
});
