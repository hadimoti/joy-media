import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const ledgerPath = resolve(repoRoot, 'docs/copy-removal-ledger.md');
const viewerPath = resolve(here, 'JoyCode3DViewer.tsx');
const assetLibraryPath = resolve(here, 'AssetLibraryPanel.tsx');

describe('copy-removal-ledger & retired global explainers (7A-11)', () => {
  it('documents every retired explainer in docs/copy-removal-ledger.md with Surface, Removed, Retained, and Reason', () => {
    const ledger = readFileSync(ledgerPath, 'utf8');
    expect(ledger).toMatch(/\|\s*Surface\s*\|\s*Removed\s*\|\s*Retained\s*\|\s*Reason\s*\|/);
    expect(ledger).toContain('Camera → Transform');
    expect(ledger).toContain('3D Scene → Stage Header');
    expect(ledger).toContain('3D Scene → Status Bar');
    expect(ledger).toContain('3D Scene → Presets & Framing');
    expect(ledger).toContain('Create → Media Library');

    const rows = ledger
      .split(/\r?\n/)
      .filter(
        (line) =>
          line.startsWith('| ') && !line.startsWith('| Surface') && !line.startsWith('| ---'),
      );
    expect(rows.length).toBeGreaterThanOrEqual(5);
    for (const row of rows) {
      const cells = row
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim());
      expect(cells).toHaveLength(4);
      for (const cell of cells) {
        expect(cell.length).toBeGreaterThan(5);
      }
    }
  });

  it('removes retired 3D and Media Library coaching/schema banners while preserving actionable errors and RTL/LTR isolation', () => {
    const source = readFileSync(viewerPath, 'utf8');
    // Retired non-actionable explainers must stay absent.
    expect(source).not.toContain('scene3d-camera-cue-distinction');
    expect(source).not.toContain('Prompt camera/lens cues are advisory');
    expect(source).not.toContain('Ready — drag to orbit, scroll to zoom');
    expect(source).not.toContain('Scene ready — add primitives or load a GLB/GLTF file');

    // Actionable operational errors and diagnostics must remain intact.
    expect(source).toContain('WebGL context lost. Attempting recovery…');
    expect(source).toContain('Saved 3D scene has no local source files');
    expect(source).toContain('missingThreeDSourceDiagnostic');
    expect(source).toContain('Error loading ${file.name}');

    // Unstructured user text uses dir="auto" and numeric/spec tokens use <bdi>.
    expect(source).toContain('dir="auto"');
    expect(source).toContain('<bdi>');

    // Media Library retires coaching hints while preserving actionable errors, one-line empty state, and RTL/LTR isolation.
    const assetSource = readFileSync(assetLibraryPath, 'utf8');
    expect(assetSource).not.toContain('The file is verified, stored in this browser');
    expect(assetSource).not.toContain('JOY generates the opaque asset ID automatically.');
    expect(assetSource).toContain('Drop video, audio or images here');
    expect(assetSource).toContain('Media import failed:');
    expect(assetSource).toContain('className="asset-card-name" dir="auto"');
    expect(assetSource).toContain('<bdi>{formatBytes(asset.bytes)}</bdi>');
  });
});
