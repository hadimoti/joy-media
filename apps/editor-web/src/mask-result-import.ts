import type { MaskSettings } from './masking.js';

/** Fence every asynchronous boundary; an already-published import is retained. */
export async function importMaskResult<D, B, A>(options: {
  current: () => MaskSettings | undefined;
  derivative: () => Promise<D>;
  bytes: (derivative: D) => Promise<B>;
  import: (derivative: D, bytes: B) => Promise<A>;
  attach: (asset: A, settings: MaskSettings) => string;
}): Promise<string | undefined> {
  if (options.current() === undefined) return undefined;
  const derivative = await options.derivative();
  if (options.current() === undefined) return undefined;
  const bytes = await options.bytes(derivative);
  if (options.current() === undefined) return undefined;
  const asset = await options.import(derivative, bytes);
  const settings = options.current();
  if (settings === undefined) return undefined;
  return options.attach(asset, settings);
}
