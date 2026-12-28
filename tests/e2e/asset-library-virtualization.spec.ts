import { expect, test } from '@playwright/test';
import { authenticate, openDisposableWorkspace, openPanel } from './wp29-r5-harness.js';

const ASSET_COUNT = 3231;

test('only mounts nearby local media while keeping every asset reachable', async ({ page }) => {
  test.setTimeout(90_000);
  await authenticate(page);
  await openDisposableWorkspace(page, 'Synthetic large media catalog');
  await page.evaluate((count) => {
    const root = 'synthetic-media-library';
    const assets = Array.from({ length: count }, (_, index) => ({
      id: `fixture-${index}`,
      projectId: 'virtual-grid-fixture',
      kind: 'audio',
      displayName: `Fixture ${String(index + 1).padStart(4, '0')}.wav`,
      sha256: index.toString(16).padStart(64, '0'),
      bytes: 100,
      descriptor: { mimeType: 'audio/wav' },
      createdAt: count - index,
      cloudBacked: false,
    }));
    const catalog = {
      version: 1,
      libraryRoot: root,
      libraryWitness: 'virtual-grid-fixture',
      counts: { total: count, audio: count, image: 0, video: 0 },
      assets,
    };
    const settings = { directory: root, exists: true, counts: catalog.counts };
    const desktop = {
      channels: ['desktop.asset-library.get-catalog', 'desktop.asset-library.get-settings'],
      async invoke(channel: string) {
        if (channel === 'desktop.asset-library.get-catalog') return catalog;
        if (channel === 'desktop.asset-library.get-settings') return settings;
        return null;
      },
    };
    Object.defineProperty(window, 'joyDesktop', { configurable: true, value: desktop });
  }, ASSET_COUNT);
  await openPanel(page, 'Text');
  await openPanel(page, 'Assets');
  await page
    .getByRole('tablist', { name: 'Assets sections' })
    .getByRole('tab', { name: /^Audio/ })
    .click();
  await page.getByRole('button', { name: 'Large previews' }).click();
  const viewport = page.getByRole('region', { name: 'Local media library' });
  const cards = viewport.getByRole('listitem');
  const first = cards.filter({ hasText: 'Fixture 0001.wav' });
  const last = cards.filter({ hasText: 'Fixture 3231.wav' });
  await expect(first).toHaveAttribute('aria-setsize', String(ASSET_COUNT));
  await expect(first).toHaveAttribute('aria-posinset', '1');
  await expect(last).toHaveCount(0);
  expect(await cards.count()).toBeLessThan(150);

  // Force a genuine change in available columns independently of the docked workspace's width.
  await viewport.evaluate((element) => {
    element.style.width = '680px';
  });
  const grid = viewport.getByRole('list', { name: 'Assets' });
  const gridColumns = () =>
    grid.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(' ').length);
  await expect.poll(gridColumns).toBeGreaterThan(2);
  await viewport.evaluate((element) => {
    element.scrollTop = Math.floor(element.scrollHeight * 0.4);
  });
  await expect(first).toHaveCount(0);
  const firstVisiblePosition = () =>
    viewport.evaluate((element) => {
      const top = element.getBoundingClientRect().top;
      return [...element.querySelectorAll<HTMLElement>('[aria-posinset]')]
        .find((card) => card.getBoundingClientRect().bottom > top)
        ?.getAttribute('aria-posinset');
    });
  const before = Number(await firstVisiblePosition());
  expect(before).toBeGreaterThan(1000);
  await viewport.evaluate((element) => {
    element.style.width = '350px';
  });
  await expect.poll(gridColumns).toBe(2);
  await expect
    .poll(async () => Math.abs(Number(await firstVisiblePosition()) - before))
    .toBeLessThan(8);
  await viewport.evaluate((element) => {
    element.style.width = '';
  });

  await page.getByRole('button', { name: 'Compact grid' }).click();
  await viewport.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(last).toHaveAttribute('aria-posinset', String(ASSET_COUNT));
  await expect(first).toHaveCount(0);

  await page.getByRole('button', { name: 'List view' }).click();
  await viewport.evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect(first).toBeVisible();
  const boundary = cards.last();
  const position = Number(await boundary.getAttribute('aria-posinset'));
  const boundaryLastButton = boundary.locator('button').last();
  await boundaryLastButton.focus();
  await page.keyboard.press('Tab');
  const next = cards.and(viewport.locator(`[aria-posinset="${position + 1}"]`));
  await expect(next).toBeFocused();
  await viewport.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(last).toBeVisible();
  await expect(next).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(
    cards
      .and(viewport.locator(`[aria-posinset="${position}"]`))
      .locator('button')
      .last(),
  ).toBeFocused();

  await page.getByRole('button', { name: 'Search Assets' }).click();
  const search = page.getByRole('searchbox', { name: 'Search Assets' });
  await search.fill('Fixture 3231.wav');
  await expect(cards).toHaveCount(1);
  await expect(last).toHaveAttribute('aria-posinset', '1');
  await expect(last).toHaveAttribute('aria-setsize', '1');
  await search.clear();
  await search.press('Escape');
  await expect(first).toBeVisible();

  // Walk the actual scroll range and collect card positions that cross the viewport.
  const sweep = await viewport.evaluate(async (element) => {
    const seen = new Set<number>();
    let maxCards = 0;
    let maxNodes = 0;
    let offset = 0;
    for (;;) {
      element.scrollTop = offset;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const bounds = element.getBoundingClientRect();
      const cards = element.querySelectorAll('[aria-posinset]');
      maxCards = Math.max(maxCards, cards.length);
      maxNodes = Math.max(maxNodes, element.querySelectorAll('*').length);
      for (const card of cards) {
        const rect = card.getBoundingClientRect();
        if (rect.bottom > bounds.top && rect.top < bounds.bottom) {
          seen.add(Number(card.getAttribute('aria-posinset')));
        }
      }
      if (element.scrollTop + element.clientHeight >= element.scrollHeight - 1) break;
      offset = element.scrollTop + Math.max(1, Math.floor(element.clientHeight * 0.9));
    }
    return { seen: [...seen].sort((a, b) => a - b), maxCards, maxNodes };
  });
  expect(sweep.seen).toEqual(Array.from({ length: ASSET_COUNT }, (_, index) => index + 1));
  expect(sweep.maxCards).toBeLessThan(100);
  expect(sweep.maxNodes).toBeLessThan(1500);
  await test.info().attach('virtualized catalog metrics', {
    contentType: 'application/json',
    body: JSON.stringify({
      assetsSeen: sweep.seen.length,
      maxCards: sweep.maxCards,
      maxNodes: sweep.maxNodes,
    }),
  });
});
