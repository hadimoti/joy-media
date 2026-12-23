import {
  declaredProjectFontFamilies,
  resolveContentFontFamily,
  type JoyProjectV1,
} from '@joy-media/project-schema';

export interface FontReadinessPlatform {
  readonly check: (family: string) => boolean;
  readonly hasRegisteredFont?: (family: string) => boolean;
  readonly load?: (family: string) => Promise<unknown>;
  readonly ready: Promise<unknown>;
}

export class FontReadinessError extends Error {
  readonly code = 'CONTENT_FONT_NOT_READY';
  readonly families: readonly string[];
  constructor(families: readonly string[]) {
    super(`Required content fonts are not ready: ${families.join(', ')}`);
    this.name = 'FontReadinessError';
    this.families = families;
  }
}

export async function waitForContentFonts(
  families: readonly string[],
  options: {
    readonly timeoutMs?: number;
    readonly platform?: FontReadinessPlatform;
    readonly projectFontFamilies?: ReadonlySet<string>;
    readonly signal?: AbortSignal;
  } = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  const unique = [
    ...new Set(
      families
        .filter((family) => family.trim().length > 0)
        .map((family) =>
          family.startsWith('joy-project-') ? family : resolveContentFontFamily(family),
        ),
    ),
  ];
  if (unique.length === 0) return;
  const undeclared = unique.filter(
    (family) => family.startsWith('joy-project-') && !options.projectFontFamilies?.has(family),
  );
  if (undeclared.length > 0) throw new FontReadinessError(undeclared);
  const platform = options.platform ?? resolvePlatform();
  const timeoutMs = options.timeoutMs ?? 3_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const abortError = (): Error =>
    options.signal?.reason instanceof Error
      ? options.signal.reason
      : new DOMException('Content font wait was aborted.', 'AbortError');
  const aborted =
    options.signal === undefined
      ? undefined
      : new Promise<never>((_, reject) => {
          onAbort = () => reject(abortError());
          options.signal!.addEventListener('abort', onAbort, { once: true });
        });
  try {
    await Promise.race([
      Promise.all(unique.map((family) => platform.load?.(family))).then(() => platform.ready),
      ...(aborted === undefined ? [] : [aborted]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new FontReadinessError(unique)), timeoutMs);
      }),
    ]);
    options.signal?.throwIfAborted();
  } catch (error) {
    if (options.signal?.aborted) throw abortError();
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new FontReadinessError(unique);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) options.signal?.removeEventListener('abort', onAbort);
  }
  const missing = unique.filter(
    (family) =>
      !platform.check(family) ||
      (family.startsWith('joy-project-') && platform.hasRegisteredFont?.(family) !== true),
  );
  if (missing.length > 0) throw new FontReadinessError(missing);
}

export function waitForProjectContentFonts(
  families: readonly string[],
  project: JoyProjectV1,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
): Promise<void> {
  return waitForContentFonts(families, {
    projectFontFamilies: declaredProjectFontFamilies(project),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}

function resolvePlatform(): FontReadinessPlatform {
  const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
  return fonts === undefined
    ? { check: () => true, ready: Promise.resolve() }
    : {
        check: (family) => fonts.check(`16px "${family}"`),
        hasRegisteredFont: (family) => {
          let found = false;
          fonts.forEach((face) => {
            if (face.family === family && face.status === 'loaded') found = true;
          });
          return found;
        },
        // Hidden renderers have no DOM text to trigger a font-face load.
        load: (family) =>
          Promise.all(
            [400, 700].map((weight) => fonts.load(`${weight} 16px "${family}"`, 'Aa سلام')),
          ),
        ready: fonts.ready,
      };
}
