// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TEXT_TYPOGRAPHY,
  deserializeProjectFontDeclarations,
  resolveTextFontStack,
  serializeProjectFontDeclarations,
  TextTypographyReceiver,
  type ProjectFontDeclaration,
} from './TextTypographyReceiver.js';
import {
  DEFAULT_TEXT_STYLE_APPEARANCE,
  TextStyleReceiver,
  type TextStyleCommitEvent,
} from './TextStyleReceiver.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const here = dirname(fileURLToPath(import.meta.url));
const cssPath = resolve(here, 'TextTypographyReceiver.css');

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe('TextTypographyReceiver & TextStyleReceiver (4D-02 / 4D-03)', () => {
  it('persists project-scoped imported fonts through save/reopen with graceful fallback and full-width two-up rows (4D-02)', async () => {
    const fonts: readonly ProjectFontDeclaration[] = [
      { family: 'BrandDisplay', assetId: 'font-asset-1', sha256: 'abc123', projectId: 'proj-A' },
      {
        family: 'OtherProjectFont',
        assetId: 'font-asset-2',
        sha256: 'def456',
        projectId: 'proj-B',
      },
    ];

    const serializedA = serializeProjectFontDeclarations('proj-A', fonts);
    expect(Object.keys(serializedA)).toEqual(['BrandDisplay']);

    const reopenedPresent = deserializeProjectFontDeclarations(
      'proj-A',
      serializedA,
      new Set(['font-asset-1']),
    );
    const resolvedPresent = resolveTextFontStack(
      { ...DEFAULT_TEXT_TYPOGRAPHY, fontFamily: 'BrandDisplay' },
      'proj-A',
      reopenedPresent,
    );
    expect(resolvedPresent.missingImportedFont).toBe(false);
    expect(resolvedPresent.cssFontFamily).toContain('"BrandDisplay"');

    const reopenedMissing = deserializeProjectFontDeclarations('proj-A', serializedA, new Set());
    const resolvedMissing = resolveTextFontStack(
      { ...DEFAULT_TEXT_TYPOGRAPHY, fontFamily: 'BrandDisplay' },
      'proj-A',
      reopenedMissing,
    );
    expect(resolvedMissing.missingImportedFont).toBe(true);
    expect(resolvedMissing.cssFontFamily).toBe('sans-serif');

    const onChange = vi.fn();
    const onImportFont = vi.fn();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <TextTypographyReceiver
          objectId="text-1"
          projectId="proj-A"
          value={{ ...DEFAULT_TEXT_TYPOGRAPHY, fontFamily: 'BrandDisplay' }}
          projectFonts={fonts}
          onChange={onChange}
          onImportFont={onImportFont}
        />,
      );
    });

    const familySelect = container.querySelector<HTMLSelectElement>('[aria-label="Font family"]')!;
    const optionValues = [...familySelect.options].map((o) => o.value);
    expect(optionValues).toContain('BrandDisplay');
    expect(optionValues).not.toContain('OtherProjectFont');

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[aria-label="Import project font"]')!.click();
    });
    expect(onImportFont).toHaveBeenCalledWith('proj-A');

    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))');
    expect(css).toContain('var(--joy-bg-input, #000000)');
    expect(css).toContain('-webkit-inner-spin-button');
    expect(css).toContain(':focus-visible:not([data-joy-pointer-focus])');
  });

  it('edits Fill, Stroke, Shadow, and Plate in-place with presets, reset, preview, and keyframe hooks without creating replacements (4D-03)', async () => {
    const commits: TextStyleCommitEvent[] = [];
    const onPreview = vi.fn();
    const onToggleKeyframe = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <TextStyleReceiver
          objectId="text-hero"
          value={DEFAULT_TEXT_STYLE_APPEARANCE}
          onPreview={onPreview}
          onCommit={(evt) => commits.push(evt)}
          onToggleKeyframe={onToggleKeyframe}
        />,
      );
    });

    // Apply style preset in-place.
    const presetSelect = container.querySelector<HTMLSelectElement>(
      '[aria-label="Text style preset"]',
    )!;
    await act(async () => {
      presetSelect.value = 'cinematic-shadow';
      presetSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onPreview).toHaveBeenCalledWith(
      'text-hero',
      expect.objectContaining({ shadow: expect.objectContaining({ enabled: true, blurPx: 14 }) }),
    );
    expect(commits.at(-1)).toMatchObject({
      objectId: 'text-hero',
      mutatesExistingObject: true,
      createsReplacementObject: false,
    });

    // Reset Fill & toggle Fill keyframe.
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[aria-label="Reset Fill"]')!.click();
      container!.querySelector<HTMLButtonElement>('[aria-label="Toggle Fill keyframe"]')!.click();
    });
    expect(commits.at(-1)?.label).toBe('Reset text fill');
    expect(onToggleKeyframe).toHaveBeenCalledWith('text-hero', 'fill');

    // All 4 compact accordions exist.
    expect(container.querySelector('[data-section-anchor="inspector-text-fill"]')).not.toBeNull();
    expect(container.querySelector('[data-section-anchor="inspector-text-stroke"]')).not.toBeNull();
    expect(container.querySelector('[data-section-anchor="inspector-text-shadow"]')).not.toBeNull();
    expect(container.querySelector('[data-section-anchor="inspector-text-plate"]')).not.toBeNull();
  });
});
