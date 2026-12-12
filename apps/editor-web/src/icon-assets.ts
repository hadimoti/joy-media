/**
 * Build-fingerprinted URLs for the panel/tab PNG and SVG glyphs.
 *
 * Importing them through Vite instead means a changed icon is a changed URL,
 * so a redeploy can never show stale art. `import.meta.glob` keeps that
 * automatic: drop a PNG or SVG in `panel-icons/` and it is available here.
 */

const ICON_URLS: Readonly<Record<string, string>> = import.meta.glob(
  './panel-icons/**/*.{png,svg}',
  {
    eager: true,
    query: '?url',
    import: 'default',
  },
);

/**
 * @param relative path under `src/panel-icons/`, e.g. `ui/motion_24x24.png`.
 * Throws rather than rendering an invisible glyph — a missing icon is a build
 * mistake, and a silent empty mask is very hard to spot in review.
 */
export function iconUrl(relative: string): string {
  const url = ICON_URLS[`./panel-icons/${relative}`];
  if (url === undefined) {
    throw new Error(`icon-assets: no such icon "${relative}" under src/panel-icons/`);
  }
  return url;
}
