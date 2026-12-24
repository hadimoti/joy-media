import type { EditorContext } from './context.js';

/** In-memory discovery only. This does not open projects or implement an MCP server. */
export function discoverReadOnlyClipTargets(
  context: EditorContext,
  input: unknown,
): {
  readonly targets: readonly {
    readonly id: string;
    readonly compositionId: string;
    readonly trackId: string;
    readonly kind: 'video' | 'audio' | 'image' | 'text' | 'composition' | 'caption';
  }[];
  readonly nextOffset?: number;
} {
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    throw new Error('Invalid discovery arguments');
  const args = input as Record<string, unknown>;
  if (Object.keys(args).some((key) => key !== 'offset' && key !== 'limit'))
    throw new Error('Invalid discovery arguments');
  const offset = args.offset === undefined ? 0 : args.offset;
  const limit = args.limit === undefined ? 50 : args.limit;
  if (
    !Number.isSafeInteger(offset) ||
    (offset as number) < 0 ||
    !Number.isSafeInteger(limit) ||
    (limit as number) < 1 ||
    (limit as number) > 100
  )
    throw new Error('Invalid discovery arguments');
  const clips = context.query?.clips;
  if (clips === undefined) throw new Error('Clip index is unavailable');
  const validId = (value: unknown): value is string =>
    typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
  const start = offset as number;
  const page = clips.slice(start, start + (limit as number));
  const targets = page.map(({ id, compositionId, trackId, kind }) => {
    if (
      !validId(id) ||
      !validId(compositionId) ||
      !validId(trackId) ||
      !['video', 'audio', 'image', 'text', 'composition', 'caption'].includes(kind)
    )
      throw new Error('Clip index contains an unsafe target');
    return { id, compositionId, trackId, kind };
  });
  return {
    targets,
    ...(start + page.length < clips.length ? { nextOffset: start + page.length } : {}),
  };
}
