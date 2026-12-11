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
  } = {},
): Promise<void> {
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
  try {
    await Promise.race([
      Promise.all(unique.map((family) => platform.load?.(family))).then(() => platform.ready),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new FontReadinessError(unique)), timeoutMs);
      }),
    ]);
  } catch {
    throw new FontReadinessError(unique);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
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
): Promise<void> {
  return waitForContentFonts(families, {
    projectFontFamilies: declaredProjectFontFamilies(project),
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
