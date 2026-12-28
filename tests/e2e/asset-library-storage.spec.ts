import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  authenticate,
  installMediaImportBridge,
  MEDIA_FIXTURE_DIR,
  openDisposableWorkspace,
  openPanel,
} from './wp29-r5-harness.js';
import { assertBrowserAudit, setupBrowserAudit } from './helpers/browser-console-audit.js';

test.beforeEach(({ page }) => {
  setupBrowserAudit(page);
});

test.afterEach(async ({ page }, testInfo) => {
  await assertBrowserAudit(page, testInfo);
});

test('an upgraded install can reselect its previous library and restore its catalog', async ({
  page,
}) => {
  // This is a browser-only catalog/settings fixture, not a native protocol test.
  // Use real checked-in media descriptors and seed the isolated browser's original
  // cache with the known PNG. Keep the console audit strict; native preview is
  // qualified separately in the desktop suite.
  const image = await readFile(join(MEDIA_FIXTURE_DIR, 'image.png'));
  const audio = await readFile(join(MEDIA_FIXTURE_DIR, 'audio.wav'));
  const imageSha = createHash('sha256').update(image).digest('hex');
  const audioSha = createHash('sha256').update(audio).digest('hex');
  await installMediaImportBridge(page);
  await authenticate(page);
  await openDisposableWorkspace(page, `Storage upgrade ${Date.now()}`);

  await page.evaluate(
    async ({ imageBytes, imageSha, audioSha, audioBytes }) => {
      type LibrarySettings = {
        directory: string;
        exists: boolean;
        hasCatalog: boolean;
        isDefault: boolean;
        counts: { total: number; audio: number; image: number };
      };
      const desktopWindow = window as Window & {
        __JOY_MEDIA_API_BASE__?: string;
        __JOY_ASSET_UPGRADE_FIXTURE__?: {
          readonly fileNames: readonly string[];
          readonly catalogReads: string[];
          selectedDirectory?: string;
        };
        joyDesktop?: {
          channels: readonly string[];
          invoke: (channel: string, args?: unknown) => Promise<unknown>;
        };
      };
      desktopWindow.__JOY_MEDIA_API_BASE__ = '/api';
      const missingDefault: LibrarySettings = {
        directory: 'fixture-assets/new-default',
        exists: false,
        hasCatalog: false,
        isDefault: true,
        counts: { total: 0, audio: 0, image: 0 },
      };
      const previousLibrary: LibrarySettings = {
        directory: 'fixture-assets/previous-library',
        exists: true,
        hasCatalog: true,
        isDefault: false,
        counts: { total: 2, audio: 1, image: 1 },
      };
      let currentSettings = missingDefault;
      // The test context and its origin are disposable. The normal renderer
      // reads this existing cache location; the native URL handler is not mocked.
      const bytes = Uint8Array.from(imageBytes);
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
        .map((value) => value.toString(16).padStart(2, '0'))
        .join('');
      if (digest !== imageSha) throw new Error('Fixture image checksum mismatch');
      const storage = await navigator.storage.getDirectory();
      const cache = await storage.getDirectoryHandle('joy-media-assets', { create: true });
      const handle = await cache.getFileHandle('fixture-image.bin', { create: true });
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
      desktopWindow.__JOY_ASSET_UPGRADE_FIXTURE__ = {
        fileNames: ['audio/ambience.wav', 'images/cover.png'],
        catalogReads: [],
      };
      const mediaBridge = desktopWindow.joyDesktop;
      if (!mediaBridge) throw new Error('Media fixture bridge was not installed');
      desktopWindow.joyDesktop = {
        ...mediaBridge,
        channels: [
          ...mediaBridge.channels,
          'desktop.asset-library.get-settings',
          'desktop.asset-library.select-directory',
          'desktop.asset-library.get-catalog',
        ],
        async invoke(channel, args) {
          if (channel === 'desktop.asset-library.get-settings') return currentSettings;
          if (channel === 'desktop.asset-library.select-directory') {
            currentSettings = previousLibrary;
            desktopWindow.__JOY_ASSET_UPGRADE_FIXTURE__!.selectedDirectory =
              previousLibrary.directory;
            return currentSettings;
          }
          if (channel === 'desktop.asset-library.get-catalog') {
            desktopWindow.__JOY_ASSET_UPGRADE_FIXTURE__!.catalogReads.push(
              currentSettings.directory,
            );
            if (!currentSettings.hasCatalog) {
              return { version: 1, counts: { total: 0, audio: 0, image: 0 }, assets: [] };
            }
            return {
              version: 1,
              counts: { total: 2, audio: 1, image: 1 },
              assets: [
                {
                  id: 'fixture-audio',
                  projectId: 'fixture-project',
                  kind: 'audio',
                  displayName: 'ambience.wav',
                  sha256: audioSha,
                  bytes: audioBytes,
                  descriptor: { mimeType: 'audio/wav' },
                  createdAt: 1,
                  cloudBacked: false,
                  relativePath: 'audio/ambience.wav',
                },
                {
                  id: 'fixture-image',
                  projectId: 'fixture-project',
                  kind: 'image',
                  displayName: 'cover.png',
                  sha256: imageSha,
                  bytes: imageBytes.length,
                  descriptor: { mimeType: 'image/png' },
                  createdAt: 2,
                  cloudBacked: false,
                  relativePath: 'images/cover.png',
                },
              ],
            };
          }
          return mediaBridge.invoke(channel, args);
        },
      };
    },
    { imageBytes: [...image], imageSha, audioSha, audioBytes: audio.length },
  );

  await openPanel(page, 'Text');
  await openPanel(page, 'Assets');
  await expect
    .poll(() => page.evaluate(() => window.__JOY_ASSET_UPGRADE_FIXTURE__?.catalogReads))
    .toContain('fixture-assets/new-default');
  await expect(page.locator('.asset-library-empty')).toBeVisible();
  await expect(page.locator('.asset-card[data-asset-id]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Asset Library Folder Settings' }).click();
  const dialog = page.getByRole('dialog', { name: 'Asset Library Storage' });
  await expect(dialog.locator('[role="note"]')).toContainText('previous Asset Library is missing');
  await expect(dialog.locator('.asset-library-storage-chip.is-incomplete')).toBeVisible();

  await dialog.getByRole('button', { name: 'Change Folder…' }).click();

  await expect(dialog.locator('.asset-library-storage-path-input')).toHaveValue(
    'fixture-assets/previous-library',
  );
  await expect(dialog.locator('[role="note"]')).toHaveCount(0);
  await expect(dialog.locator('.asset-library-storage-chip.is-ready')).toContainText(
    'Connected & Ready',
  );
  await expect(dialog.locator('.asset-library-storage-count-value')).toHaveText([
    '0',
    '1',
    '1',
    '2',
  ]);
  await expect
    .poll(() => page.evaluate(() => window.__JOY_ASSET_UPGRADE_FIXTURE__?.selectedDirectory))
    .toBe('fixture-assets/previous-library');
  expect(await page.evaluate(() => window.__JOY_ASSET_UPGRADE_FIXTURE__?.fileNames)).toEqual([
    'audio/ambience.wav',
    'images/cover.png',
  ]);
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.__JOY_ASSET_UPGRADE_FIXTURE__?.catalogReads))
    .toContain('fixture-assets/previous-library');
  const categoryTabs = page.getByRole('tablist', { name: 'Assets sections' });
  await categoryTabs.getByRole('tab', { name: /^Audio/ }).click();
  const audioCards = page.locator('.asset-card[data-asset-id]');
  await expect(audioCards).toHaveCount(1);
  await expect(audioCards.locator('.asset-card-name')).toHaveText(['ambience.wav']);

  await categoryTabs.getByRole('tab', { name: /^Images/ }).click();
  const imageCards = page.locator('.asset-card[data-asset-id]');
  await expect(imageCards).toHaveCount(1);
  await expect(imageCards.locator('.asset-card-name')).toHaveText(['cover.png']);
  const media = imageCards.filter({ hasText: 'cover.png' }).locator('.asset-card-media');
  await media.scrollIntoViewIfNeeded();
  await expect(media).toHaveAttribute('data-source', 'opfs');
  await expect
    .poll(() =>
      media
        .locator('img')
        .evaluate((element: HTMLImageElement) => [element.naturalWidth, element.naturalHeight]),
    )
    .toEqual([320, 180]);
});

test('returns keyboard focus to the folder action after picker cancellation', async ({ page }) => {
  await authenticate(page);
  await openDisposableWorkspace(page, `Storage picker focus ${Date.now()}`);

  await page.evaluate(() => {
    type LibrarySettings = {
      directory: string;
      exists: boolean;
      hasCatalog: boolean;
      isDefault: boolean;
      counts: { total: number; audio: number; image: number };
    };
    type FocusFixture = { resolveSelection?: () => void };
    const desktopWindow = window as Window & {
      __JOY_MEDIA_API_BASE__?: string;
      __ASSET_STORAGE_FOCUS_FIXTURE__?: FocusFixture;
      joyDesktop?: {
        channels: readonly string[];
        invoke: (channel: string, args?: unknown) => Promise<unknown>;
      };
    };
    const currentSettings: LibrarySettings = {
      directory: 'fixture-assets/asset-library',
      exists: true,
      hasCatalog: true,
      isDefault: true,
      counts: { total: 12, audio: 7, image: 5 },
    };
    const fixture: FocusFixture = {};
    desktopWindow.__JOY_MEDIA_API_BASE__ = '/api';
    desktopWindow.__ASSET_STORAGE_FOCUS_FIXTURE__ = fixture;
    desktopWindow.joyDesktop = {
      channels: ['desktop.asset-library.get-settings', 'desktop.asset-library.select-directory'],
      async invoke(channel) {
        if (channel === 'desktop.asset-library.get-settings') return currentSettings;
        if (channel === 'desktop.asset-library.select-directory') {
          return new Promise<LibrarySettings | null>((resolve) => {
            fixture.resolveSelection = () => resolve(null);
          });
        }
        return null;
      },
    };
  });

  await openPanel(page, 'Text');
  await openPanel(page, 'Assets');
  await page.getByRole('button', { name: 'Asset Library Folder Settings' }).click();
  const dialog = page.getByRole('dialog', { name: 'Asset Library Storage' });
  const picker = dialog.getByRole('button', { name: 'Change Folder…' });
  await picker.focus();
  await expect(picker).toBeFocused();

  await picker.click();
  await expect(picker).toBeDisabled();
  await page.evaluate(() => {
    const fixture = (
      window as Window & {
        __ASSET_STORAGE_FOCUS_FIXTURE__?: { resolveSelection?: () => void };
      }
    ).__ASSET_STORAGE_FOCUS_FIXTURE__;
    fixture?.resolveSelection?.();
  });

  await expect(picker).toBeEnabled();
  await expect(picker).toBeFocused();
});

test('Asset Library Storage reflows path controls and inspection cards at narrow widths', async ({
  page,
}) => {
  await authenticate(page);
  await openDisposableWorkspace(page, `Storage layout ${Date.now()}`);

  await page.evaluate(() => {
    const desktopWindow = window as Window & {
      __JOY_MEDIA_API_BASE__?: string;
      joyDesktop?: {
        channels: readonly string[];
        invoke: (channel: string, args?: unknown) => Promise<unknown>;
      };
    };
    desktopWindow.__JOY_MEDIA_API_BASE__ = '/api';
    const connectedSettings = {
      directory: 'fixture-assets/asset-library',
      exists: true,
      hasCatalog: true,
      isDefault: true,
      counts: { total: 12, audio: 7, image: 5 },
    };
    desktopWindow.joyDesktop = {
      channels: [
        'desktop.asset-library.get-settings',
        'desktop.asset-library.set-directory',
        'desktop.asset-library.select-directory',
      ],
      async invoke(channel) {
        return channel === 'desktop.asset-library.get-settings' ? connectedSettings : null;
      },
    };
  });

  await openPanel(page, 'Text');
  await openPanel(page, 'Assets');
  await page.getByRole('button', { name: 'Asset Library Folder Settings' }).click();
  const dialog = page.getByRole('dialog', { name: 'Asset Library Storage' });
  await expect(dialog).toBeVisible();

  await page.setViewportSize({ width: 560, height: 800 });
  const pathInput = dialog.locator('.asset-library-storage-path-input');
  const pickerButton = dialog.getByRole('button', { name: 'Change Folder…' });
  const inputBounds = await pathInput.boundingBox();
  const pickerBounds = await pickerButton.boundingBox();
  expect(inputBounds).not.toBeNull();
  expect(pickerBounds).not.toBeNull();
  expect(pickerBounds!.y).toBeGreaterThan(inputBounds!.y);
  expect(
    await dialog
      .locator('.asset-library-storage-path-row')
      .evaluate((element) => getComputedStyle(element).flexWrap),
  ).toBe('wrap');
  expect(
    await dialog
      .locator('.asset-library-storage-count-grid')
      .evaluate(
        (element) => getComputedStyle(element).gridTemplateColumns.trim().split(/\s+/).length,
      ),
  ).toBe(2);

  await page.setViewportSize({ width: 360, height: 800 });
  expect(
    await dialog
      .locator('.asset-library-storage-count-grid')
      .evaluate(
        (element) => getComputedStyle(element).gridTemplateColumns.trim().split(/\s+/).length,
      ),
  ).toBe(1);
  const dialogMetrics = await dialog.evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(dialogMetrics.scrollWidth).toBeLessThanOrEqual(dialogMetrics.clientWidth);
});
