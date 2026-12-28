import { expect, test } from '@playwright/test';
import {
  authenticate,
  installMediaImportBridge,
  openPanel,
  openReferenceWorkspace,
  openTimelineShowcaseWorkspace,
  recordEvidence,
} from './wp29-r5-harness.js';

test.describe('WP-35 universal timeline closeout', () => {
  test.beforeEach(async ({ page }) => {
    await installMediaImportBridge(page);
    await authenticate(page);
  });

  test('imports a valid GLTF, previews it, and inserts a durable rendered layer', async ({
    page,
  }, testInfo) => {
    test.slow();
    await openReferenceWorkspace(page);
    await openPanel(page, '3D Scene');
    const program = page.locator('.monitor-canvas-wrap');
    const programCanvas = program.locator('canvas');
    const initialZoom = await program.getAttribute('data-monitor-zoom');
    const programBox = (await program.boundingBox())!;
    await page.mouse.move(
      programBox.x + programBox.width * 0.8,
      programBox.y + programBox.height * 0.7,
    );
    await page.mouse.wheel(0, -900);
    await expect.poll(() => program.getAttribute('data-monitor-zoom')).not.toBe(initialZoom);
    const originalView = {
      zoom: await program.getAttribute('data-monitor-zoom'),
      panX: await program.getAttribute('data-monitor-pan-x'),
      panY: await program.getAttribute('data-monitor-pan-y'),
    };
    expect(Number(originalView.panX)).not.toBe(0);
    await programCanvas.evaluate((element) => {
      element.dataset.testPreservedCanvas = 'true';
    });

    await page.getByRole('button', { name: 'New Scene', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Return to Program' })).toBeFocused();
    const triangle = JSON.stringify({
      asset: { version: '2.0', generator: 'JOY Media e2e' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      buffers: [
        {
          uri: 'data:application/octet-stream;base64,AAAAAAAAAAAAAAAAAACAPwAAAAAAAAAAAAAAAAAAgD8AAAAAAAABAAIA',
          byteLength: 42,
        },
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
        { buffer: 0, byteOffset: 36, byteLength: 6, target: 34963 },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 3,
          type: 'VEC3',
          min: [0, 0, 0],
          max: [1, 1, 0],
        },
        { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR', min: [0], max: [2] },
      ],
    });
    const viewer = page.locator('.joy-code-3d');
    const unavailable = page.getByRole('status').filter({ hasText: '3D preview unavailable.' });
    await expect(viewer.or(unavailable)).toBeVisible({ timeout: 15_000 });
    if (await unavailable.isVisible()) {
      test.skip(true, 'This browser has no WebGL context for the 3D render check.');
    }
    const viewport = page.getByRole('region', { name: 'Interactive 3D viewport' });
    const canvas = viewport.locator('canvas');
    await expect(canvas).toBeVisible();
    await expect(viewer.locator('canvas')).toHaveCount(0);
    await expect(page.locator('.monitor-panel canvas')).toHaveCount(1);
    await expect(page.locator('.monitor-canvas-wrap')).toHaveCount(0);
    const original = page.viewportSize()!;
    const originalWidth = (await canvas.boundingBox())!.width;
    await page.setViewportSize({ width: original.width + 340, height: original.height + 80 });
    await expect
      .poll(async () => (await canvas.boundingBox())!.width)
      .toBeGreaterThan(originalWidth);
    await page.setViewportSize(original);
    await expect
      .poll(async () => (await canvas.boundingBox())!.width)
      .toBeCloseTo(originalWidth, 0);
    await page.getByRole('button', { name: 'Return to Program' }).click();
    await expect(viewport).toHaveCount(0);
    await expect(program).toBeVisible();
    await expect(program).toBeFocused();
    await expect(program).toHaveAttribute('data-monitor-zoom', originalView.zoom!);
    await expect(program).toHaveAttribute('data-monitor-pan-x', originalView.panX!);
    await expect(program).toHaveAttribute('data-monitor-pan-y', originalView.panY!);
    await expect(programCanvas).toHaveAttribute('data-test-preserved-canvas', 'true');
    await page.getByRole('button', { name: 'Resume Draft' }).click();
    await expect(canvas).toBeVisible();
    const canLoseContext = await canvas.evaluate((element: HTMLCanvasElement) => {
      const ext = element.getContext('webgl2')?.getExtension('WEBGL_lose_context');
      if (ext == null) return false;
      element.addEventListener('test:restore-webgl', () => ext.restoreContext(), { once: true });
      ext.loseContext();
      return true;
    });
    if (canLoseContext) {
      await expect(viewer.getByRole('status')).toContainText('WebGL context lost');
      await canvas.evaluate((element: HTMLCanvasElement) => {
        element.dispatchEvent(new Event('test:restore-webgl'));
      });
      await expect(viewer.getByRole('status')).toContainText('WebGL context restored');
    }
    await viewer.locator('input[type="file"]').setInputFiles({
      name: 'e2e-triangle.gltf',
      mimeType: 'model/gltf+json',
      buffer: Buffer.from(triangle),
    });
    await expect(viewer.getByText('Loaded: e2e-triangle.gltf', { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      viewer.getByRole('button', { name: 'Add current 3D view to timeline' }),
    ).toBeEnabled();
    await viewer.getByRole('button', { name: 'Add current 3D view to timeline' }).click();
    await expect(
      page.locator('.timeline-clip[aria-label^="e2e-triangle · 3D Render,"]'),
    ).toHaveCount(1);
    await page.reload();
    await expect(
      page.locator('.timeline-clip[aria-label^="e2e-triangle · 3D Render,"]'),
    ).toHaveCount(1);
    await recordEvidence(testInfo, {
      caseId: 38,
      functional: 'PASS',
      uiA11y: 'PASS',
      expected: 'A valid GLTF loads in the 3D viewer and inserts a durable rendered layer.',
      actual:
        'The inline triangle GLTF loaded, became actionable, inserted one rendered timeline clip, and survived reload.',
    });
  });

  test('marquee-selects mixed timeline clips and Delete removes/restores the batch atomically', async ({
    page,
  }, testInfo) => {
    await openReferenceWorkspace(page);
    const clips = page.locator('.timeline-clip[data-clip-id]');
    const beforeCount = await clips.count();
    expect(beforeCount).toBeGreaterThanOrEqual(2);

    const targetTrack = page
      .locator('.timeline-track[data-track-id]')
      .filter({ has: page.locator('.timeline-clip[data-clip-id]') })
      .first();
    const lane = targetTrack.locator('.timeline-lane[data-track-id]');
    const laneBox = await lane.boundingBox();
    expect(laneBox).not.toBeNull();
    const targetClips = targetTrack.locator('.timeline-clip[data-clip-id]');
    const targetCount = await targetClips.count();
    expect(targetCount).toBeGreaterThanOrEqual(2);
    const targetBoxes = await targetClips.evaluateAll((elements) =>
      elements.map((element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, right: rect.right };
      }),
    );
    const startX = Math.min(
      laneBox!.x + laneBox!.width - 8,
      Math.max(...targetBoxes.map((box) => box.right)) + 32,
    );
    const endX = Math.max(laneBox!.x + 8, Math.min(...targetBoxes.map((box) => box.left)) - 8);
    const y = laneBox!.y + laneBox!.height / 2;
    await page.mouse.move(startX, y);
    await page.mouse.down();
    await page.mouse.move(endX, y, { steps: 12 });
    await page.mouse.up();

    await expect(page.locator('.timeline-clip[aria-pressed="true"]')).toHaveCount(targetCount);
    await page.keyboard.press('Delete');
    await expect(page.locator('.timeline-clip[data-clip-id]')).toHaveCount(
      beforeCount - targetCount,
    );

    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(page.locator('.timeline-clip[data-clip-id]')).toHaveCount(beforeCount);
    await page.getByRole('button', { name: 'Redo' }).click();
    await expect(page.locator('.timeline-clip[data-clip-id]')).toHaveCount(
      beforeCount - targetCount,
    );

    await recordEvidence(testInfo, {
      caseId: 35,
      functional: 'PASS',
      uiA11y: 'PASS',
      expected:
        'A reverse marquee selects all intersecting timeline elements and Delete removes the batch in one undoable operation.',
      actual:
        'The marquee selected the rendered clips, Delete removed all clips without ripple, and one Undo/Redo restored and removed the same batch.',
    });
  });

  test('replaces selection on a plain click and adds only with Control or Command', async ({
    page,
  }) => {
    await openReferenceWorkspace(page);
    const clips = page.locator('.timeline-clip[data-clip-id]');
    const first = clips.nth(0);
    const second = clips.nth(1);

    await first.click();
    await expect(page.locator('.timeline-clip[aria-pressed="true"]')).toHaveCount(1);
    await expect(first).toHaveAttribute('aria-pressed', 'true');

    await second.click();
    await expect(page.locator('.timeline-clip[aria-pressed="true"]')).toHaveCount(1);
    await expect(second).toHaveAttribute('aria-pressed', 'true');

    await page.keyboard.down('Control');
    await first.click();
    await page.keyboard.up('Control');
    await expect(page.locator('.timeline-clip[aria-pressed="true"]')).toHaveCount(2);
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    await expect(second).toHaveAttribute('aria-pressed', 'true');
  });

  test('reorders visual layers from top to bottom', async ({ page }) => {
    await page.setViewportSize({ width: 1613, height: 1066 });
    await openTimelineShowcaseWorkspace(page);
    const visualTracks = page.locator('.timeline-track[data-track-family="visual"]');
    const initialTrackIds = await visualTracks.evaluateAll((tracks) =>
      tracks.slice(0, 2).map((track) => track.getAttribute('data-track-id')),
    );
    expect(initialTrackIds).toEqual(['Adjust', 'Filters']);
    await visualTracks
      .nth(0)
      .locator('.timeline-track-header')
      .dragTo(visualTracks.nth(1).locator('.timeline-track-header'));
    await expect
      .poll(() =>
        visualTracks.evaluateAll((tracks) =>
          tracks.slice(0, 2).map((track) => track.getAttribute('data-track-id')),
        ),
      )
      .toEqual(['Filters', 'Adjust']);
  });

  test('renders professional track codes, mixed elements, and Quarter preview controls', async ({
    page,
  }, testInfo) => {
    test.slow();
    await openTimelineShowcaseWorkspace(page);
    expect(page.viewportSize()).toEqual(testInfo.project.use.viewport);
    const visualTracks = page.locator('.timeline-track[data-track-family="visual"]');
    const audioTracks = page.locator('.timeline-track[data-track-family="audio"]');
    await expect(page.getByRole('button', { name: /Remove track/ })).toHaveCount(0);
    await expect(visualTracks).toHaveCount(10);
    await expect(audioTracks).toHaveCount(1);
    await expect(visualTracks.first().locator('.timeline-track-label')).toHaveAttribute(
      'title',
      'V10',
    );
    await expect(visualTracks.first().locator('[data-track-family-icon="visual"]')).toHaveCount(1);
    await expect(visualTracks.first()).toHaveAttribute('aria-label', 'V10 track');
    await expect(visualTracks.last().locator('.timeline-track-label')).toHaveAttribute(
      'title',
      'V1',
    );
    await expect(visualTracks.last()).toHaveAttribute('aria-label', 'V1 track');
    await expect(audioTracks.locator('.timeline-track-label')).toHaveAttribute('title', 'A1');
    await expect(audioTracks.locator('[data-track-family-icon="audio"]')).toHaveCount(1);
    await expect(audioTracks).toHaveAttribute('aria-label', 'A1 track');
    await expect(page.locator('.timeline-track-header .track-name')).toHaveCount(0);
    const inlineHeaders = await page
      .locator('.timeline-track-header:has(> .timeline-track-controls)')
      .evaluateAll((headers) =>
        headers.map((header) => {
          const label = header.querySelector('.timeline-track-label')!.getBoundingClientRect();
          const actions = [...header.querySelectorAll('.timeline-track-controls > button')].map(
            (action) => action.getBoundingClientRect(),
          );
          const bounds = header.getBoundingClientRect();
          return (
            actions.length === 5 &&
            actions.every(
              (action) =>
                action.width > 0 &&
                action.left >= label.right - 0.5 &&
                action.right <= bounds.right &&
                Math.abs(action.top + action.height / 2 - label.top - label.height / 2) <= 1,
            )
          );
        }),
      );
    expect(inlineHeaders).toEqual(Array(11).fill(true));
    const lastVisualBox = await visualTracks.last().boundingBox();
    const firstAudioBox = await audioTracks.first().boundingBox();
    expect(lastVisualBox).not.toBeNull();
    expect(firstAudioBox).not.toBeNull();
    expect(firstAudioBox!.y).toBeGreaterThan(lastVisualBox!.y);
    await page.getByLabel('Preview quality').selectOption('quarter');
    await expect(page.getByLabel('Preview quality')).toHaveValue('quarter');
    // The Monitor preview renderer select was removed on purpose (CanvasFormatMenu.focus.test.tsx).
    await expect(page.getByLabel('Monitor preview renderer')).toHaveCount(0);
    const rulerBackground = await page.locator('.timeline-scrub-row').evaluate((element) => {
      const computed = getComputedStyle(element);
      return { color: computed.backgroundColor, image: computed.backgroundImage };
    });
    expect(rulerBackground.color).not.toBe('rgba(0, 0, 0, 0)');
    expect(rulerBackground.image).toBe('none');
    // The gutter next to the ruler now paints the panel colour (a solid background, no seam).
    await expect(page.locator('.timeline-scrub-gutter')).not.toHaveCSS(
      'background-color',
      'rgba(0, 0, 0, 0)',
    );
    const originTick = page.locator('.timeline-ruler-tick--origin');
    await expect(originTick).toHaveCount(1);
    const originLabel = originTick.locator('.timeline-ruler-tick-label');
    await expect(originLabel).toHaveCount(1);
    expect(
      await originLabel.evaluate((element) => Number.parseFloat(getComputedStyle(element).left)),
    ).toBeGreaterThanOrEqual(10);
    const transportMetrics = await page.locator('.monitor-transport').evaluate((element) => ({
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
    }));
    expect(transportMetrics.scrollWidth).toBeLessThanOrEqual(transportMetrics.clientWidth);
    const transportBox = await page.locator('.monitor-transport').boundingBox();
    const settingsBox = await page.locator('.monitor-transport-end').boundingBox();
    expect(transportBox).not.toBeNull();
    expect(settingsBox).not.toBeNull();
    expect(settingsBox!.x).toBeGreaterThanOrEqual(transportBox!.x);
    expect(settingsBox!.x + settingsBox!.width).toBeLessThanOrEqual(
      transportBox!.x + transportBox!.width + 0.5,
    );
    const workspaceMetrics = await page.locator('.workspace').evaluate((element) => ({
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
    }));
    expect(workspaceMetrics.scrollWidth).toBeLessThanOrEqual(workspaceMetrics.clientWidth);
    expect(await page.locator('.timeline-clip[data-clip-id]').count()).toBeGreaterThanOrEqual(6);
    await testInfo.attach('wp35-mixed-elements-authenticated.png', {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    });
    if (process.env.WP35_SCREENSHOT_PATH !== undefined)
      await page.screenshot({ path: process.env.WP35_SCREENSHOT_PATH, fullPage: true });
    await recordEvidence(testInfo, {
      caseId: 36,
      functional: 'PASS',
      uiA11y: 'PASS',
      expected:
        'Visual rows use V numbering above an A-numbered audio stack, default names appear once, the five track actions stay inline, mixed clips render, and the Monitor footer contains Quarter/Auto without clipping.',
      actual:
        'V rows appeared above A1, each of the 11 headers fit all actions on its title row, mixed clips were visible, and the Monitor footer contained Quarter/Auto and every trailing control inside its dock.',
    });
  });

  test('releases browser decoder, audio, Pixi, and transient GPU URL resources on workspace close', async ({
    page,
  }, testInfo) => {
    await openReferenceWorkspace(page);
    await expect(page.locator('.monitor-canvas canvas')).toBeVisible();
    const active = await page.evaluate(
      () =>
        (window as Window & { __JOY_MEDIA_RESOURCE_AUDIT__?: { active: Record<string, number> } })
          .__JOY_MEDIA_RESOURCE_AUDIT__?.active,
    );
    expect(active?.['primary-decoder']).toBe(1);
    expect(active?.['pixi-renderer']).toBe(1);

    await page.getByRole('button', { name: 'File' }).click();
    await page.getByRole('menuitem', { name: /Projects Library/ }).click();
    await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const audit = (
            window as Window & {
              __JOY_MEDIA_RESOURCE_AUDIT__?: {
                active: Record<string, number>;
                released: Record<string, number>;
              };
            }
          ).__JOY_MEDIA_RESOURCE_AUDIT__;
          return (
            (audit?.active['primary-decoder'] ?? 0) +
            (audit?.active['partner-decoder'] ?? 0) +
            (audit?.active['audio-context'] ?? 0) +
            (audit?.active['pixi-renderer'] ?? 0) +
            (audit?.active['gpu-frame-url'] ?? 0)
          );
        }),
      )
      .toBe(0);
    expect(
      await page.evaluate(() => {
        const released = (
          window as Window & {
            __JOY_MEDIA_RESOURCE_AUDIT__?: { released: Record<string, number> };
          }
        ).__JOY_MEDIA_RESOURCE_AUDIT__?.released;
        return (released?.['primary-decoder'] ?? 0) + (released?.['pixi-renderer'] ?? 0);
      }),
    ).toBeGreaterThanOrEqual(2);
    await recordEvidence(testInfo, {
      caseId: 37,
      functional: 'PASS',
      uiA11y: 'PASS',
      expected: 'Closing the workspace releases every preview-owned browser resource.',
      actual:
        'Browser counters reached zero active resources after project close; primary decoder and Pixi renderer each reported deterministic release.',
    });
  });
});
