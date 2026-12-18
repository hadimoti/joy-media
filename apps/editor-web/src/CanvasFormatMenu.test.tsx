import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ExportPresetId } from '@joy-media/project-schema';
import { describe, expect, it } from 'vitest';
import { CanvasFormatPopover } from './CanvasFormatMenu.js';
import { EXPORT_PRESET_MENU_IDS } from './export-presets.js';
import type { PopupControl } from './popup-manager.js';

const SOURCE_DIR = dirname(fileURLToPath(import.meta.url));

const openPopup: PopupControl = {
  open: true,
  show: () => undefined,
  toggle: () => undefined,
  close: () => undefined,
  rootRef: () => undefined,
};

function renderPopover(width = 1920, height = 1080, presetId: ExportPresetId = 'youtube-1080') {
  return renderToStaticMarkup(
    <CanvasFormatPopover
      popup={openPopup}
      width={width}
      height={height}
      presetId={presetId}
      onApplyCanvas={() => undefined}
      onApplyPreset={() => undefined}
    />,
  );
}

describe('CanvasFormatPopover', () => {
  it('has both sections: Canvas and Export preset', () => {
    const markup = renderPopover();

    expect(markup).toContain('aria-labelledby="canvas-format-heading-canvas"');
    expect(markup).toContain('<h3 id="canvas-format-heading-canvas">Canvas</h3>');
    expect(markup).toContain('aria-labelledby="canvas-format-heading-preset"');
    expect(markup).toContain('<h3 id="canvas-format-heading-preset">Export preset</h3>');
  });

  it('shows the read-out of the current format at the top', () => {
    expect(renderPopover()).toContain('16:9 · 1920×1080 · YouTube · 1080p');
  });

  it('offers the nine canvas shapes, with the current one pressed', () => {
    const markup = renderPopover(1080, 1920, 'tiktok-1080');

    expect(markup.match(/class="canvas-format-shape"/g)).toHaveLength(9);
    expect(markup).toContain('aria-pressed="true" title="9:16 · 1080×1920"');
    expect(markup.match(/aria-pressed="true"/g)).toHaveLength(1);
  });

  it('has width and height fields and an apply control for a typed size', () => {
    const markup = renderPopover();

    expect(markup).toContain('aria-label="Canvas size"');
    expect(markup).toContain('>Width<');
    expect(markup).toContain('>Height<');
    expect(markup).toContain('Apply size');
  });

  it('lets both canvas size fields fill a single row and gives errors the full row', () => {
    const css = readFileSync(join(SOURCE_DIR, 'app.css'), 'utf8');
    expect(css).toMatch(
      /\.canvas-format-size\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\) auto;/,
    );
    expect(css).toMatch(/\.canvas-format-size label\s*\{[^}]*margin:\s*0;/);
    expect(css).toMatch(/\.canvas-format-size input\s*\{[^}]*\bwidth:\s*100%;/);
    expect(css).toMatch(/\.canvas-format-error\s*\{[^}]*grid-column:\s*1 \/ -1;/);
  });

  it('lists exactly the export presets of the T-N02 menu', () => {
    const markup = renderPopover();
    const items = markup.match(/role="menuitemradio"/g) ?? [];

    expect(items).toHaveLength(EXPORT_PRESET_MENU_IDS.length);
    expect(markup).toContain('aria-label="Export preset"');
  });

  it('has no Fit choice and no Preview view-only group', () => {
    const markup = renderPopover();

    expect(markup).not.toContain('Preview — view only');
    expect(markup).not.toContain('monitor-preview-only');
    expect(markup).not.toContain('data-monitor-aspect-ratio-option="fit"');
    expect(markup).not.toContain('>Fit<');
  });

  it('is a named dialog, as the other header and monitor popups are', () => {
    const markup = renderPopover();

    expect(markup).toMatch(/<section[^>]*role="dialog"[^>]*aria-label="Format"/);
  });

  it('gives its icon-only close button an accessible name and a tooltip', () => {
    const markup = renderPopover();

    expect(markup).toContain('aria-label="Close format options"');
    expect(markup).toContain('title="Close"');
  });

  it('shows next-export options and explains an unavailable selected codec', () => {
    const markup = renderToStaticMarkup(
      <CanvasFormatPopover
        popup={openPopup}
        width={1920}
        height={1080}
        presetId="youtube-1080"
        onApplyCanvas={() => undefined}
        onApplyPreset={() => undefined}
        exportOptions={{
          exporting: true,
          normalizeAudio: true,
          videoFormat: 'vp9',
          codecVerifierAvailable: { hevc: true, vp9: false },
          onNormalizeAudioChange: () => undefined,
          onVideoFormatChange: () => undefined,
          frameRateChoice: 'ntsc',
          onFrameRateChoiceChange: () => undefined,
          selectedRanges: true,
          onSelectedRangesChange: () => undefined,
        }}
      />,
    );
    expect(markup).toContain('>Export options</h3>');
    expect(markup).toContain('Retries keep their original settings.');
    expect(markup).toMatch(/<select[^>]*disabled/);
    expect(markup).toMatch(/<option value="vp9" disabled="" selected=""/);
    expect(markup).toMatch(/<input type="checkbox" disabled=""[^>]*checked=""/);
    expect(markup).toContain('VP9 verification is unavailable or still being checked');
    expect(markup).toContain('29.97 fps (30000/1001)');
    expect(markup).toContain('Project frame rate');
    expect(markup).toContain('Export selected root clip ranges');
    expect(markup).toContain('aria-describedby="canvas-export-codec-help"');
    expect(markup).toContain('Unavailable codecs cannot be verified on this device at this size.');
  });
});

describe('the Format control replaces the old export preset menu', () => {
  const appSource = readFileSync(join(SOURCE_DIR, 'App.tsx'), 'utf8');

  it('App no longer has a header export preset menu', () => {
    expect(appSource).not.toContain('header-export-preset');
    expect(appSource).not.toContain('exportPresetMenu');
    expect(appSource).not.toContain('POPUP_IDS.exportPreset');
  });

  it('the preset list is built in one place only: the Format popover', () => {
    const files = ['CanvasFormatMenu.tsx', 'App.tsx', 'monitor/MonitorTransport.tsx'];
    const usingList = files.filter((name) =>
      readFileSync(join(SOURCE_DIR, name), 'utf8').includes('EXPORT_PRESET_MENU_IDS'),
    );

    expect(usingList).toEqual(['CanvasFormatMenu.tsx']);
  });

  it('App mounts the popover once, from the header Format control', () => {
    expect(appSource.match(/<CanvasFormatPopover/g)).toHaveLength(1);
    expect(appSource).toContain('ref={formatMenu.rootRef}');
  });

  it('keeps the codec warning live even when the popover is closed', () => {
    expect(appSource).toContain(
      "exportVideoFormat !== 'h264' && !codecVerifierAvailable[exportVideoFormat]",
    );
    expect(appSource).toMatch(
      /<span className="sr-only" role="status">\s*\{codecWarning \?\? ''\}\s*<\/span>/,
    );
    const statusIndex = appSource.search(
      /<span className="sr-only" role="status">\s*\{codecWarning/,
    );
    expect(statusIndex).toBeGreaterThanOrEqual(0);
    expect(statusIndex).toBeLessThan(appSource.indexOf('{formatMenu.open && ('));
  });

  it('lists presets grouped by shape and keeps the header button and preset icons aligned', () => {
    expect(EXPORT_PRESET_MENU_IDS.slice(0, 3)).toEqual([
      'youtube-1080',
      'landscape-4k',
      'high-bitrate',
    ]);
    const css = readFileSync(join(SOURCE_DIR, 'app.css'), 'utf8');
    // The header Format button sits in a stretched flex wrapper: it must centre itself.
    expect(css).toMatch(/\.header-format-btn \{[^}]*align-self: center;/);
    // The icon group must not take the whole row (it pushed the label to the right edge).
    expect(css).toMatch(/\.export-preset-list \.preset-icon-group \{[^}]*width: 1\.5rem;/);
  });

  it('the header Format button keeps its full read-out as an accessible name at every width', () => {
    // At 75rem and below .header-format-btn-label is display:none, so the name must be explicit.
    expect(appSource).toContain('aria-label={`Format: ${formatReadout}${codecWarning');
    expect(appSource).toContain('title={`Format: ${formatReadout}. Canvas and export options.');
  });

  it('supports compact 268px canvas-only drawer mode separating stage format & Proxy from delivery/codec prose (3C-01, 3C-02)', () => {
    const markup = renderToStaticMarkup(
      <CanvasFormatPopover
        popup={openPopup}
        width={1920}
        height={1080}
        presetId="youtube-1080"
        canvasOnly
        sequenceFpsLabel="30 fps"
        previewOptions={{ proxyPlayback: true, onProxyPlaybackChange: () => undefined }}
        onApplyCanvas={() => undefined}
        onApplyPreset={() => undefined}
      />,
    );
    expect(markup).toContain('canvas-format-popover--compact');
    expect(markup).toContain('data-canvas-format-mode="canvas-only"');
    expect(markup.match(/class="canvas-format-shape"/g)).toHaveLength(9);
    expect(markup.match(/class="canvas-format-tier-chip"/g)).toHaveLength(4);
    expect(markup).toContain('>720p<');
    expect(markup).toContain('>1080p<');
    expect(markup).toContain('>1440p<');
    expect(markup).toContain('>4K<');
    expect(markup).toContain('Proxy playback');
    expect(markup).toContain('Sequence rate');
    expect(markup).toContain('30 fps');
    // Delivery/codec/loudness/export-preset prose is absent from canvas-only drawer.
    expect(markup).not.toContain('Export preset');
    expect(markup).not.toContain('Video codec');
    expect(markup).not.toContain('Normalize audio');
    expect(markup).not.toContain('Export Monitor In/Out range');

    const compactCss = readFileSync(join(SOURCE_DIR, 'CanvasFormatMenu.css'), 'utf8');
    expect(compactCss).toContain(
      '.header-dropdown.canvas-format-popover.canvas-format-popover--compact',
    );
    expect(compactCss).toContain('min(268px, calc(100vw - 16px))');
    expect(compactCss).toContain('max-width: min(276px, calc(100vw - 16px))');
    expect(compactCss).toContain('background: var(--joy-bg-input, #000000)');
    expect(compactCss).toContain(':focus-visible:not([data-joy-pointer-focus])');
  });
});
