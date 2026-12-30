import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Request } from '@playwright/test';

// Runtime checks for the landing site preview (PLAN-v4 7e, runtime part; 7d; P6 acceptance).
const PAGES = ['/', '/fa', '/download', '/providers', '/privacy', '/source'];

/** Paths the v1.0.x clients call (PLAN-v4 7d). Each must return 404 from 404.html. */
const CLIENT_API_PATHS = ['/api/v1/auth/session', '/api/health', '/api/v1/billing/invoices'];

/** Paths outside the API that must also return 404 from 404.html. */
const MISSING_PATHS = ['/no-such-page', '/download/missing'];

/** The release payload is six files (apps/site/src/release.mjs, payloadNames); the unit tests pin the list. */
const PAYLOAD_FILE_COUNT = 6;

const EXPECTED_RELEASE_TAG = process.env.SITE_RELEASE_TAG ?? 'v1.2.5';
const EXPECTED_SITE_COMMIT = process.env.SITE_COMMIT?.trim();

function isOffSite(request: Request, origin: string): boolean {
  return new URL(request.url()).origin !== origin;
}

function parseBuildTxt(text: string): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) {
      entries[line.slice(0, idx)] = line.slice(idx + 1);
    }
  }
  return entries;
}

test.describe('landing site preview', () => {
  test('/ returns 200 with the JOY Media title and active release tag', async ({
    page,
    baseURL,
  }) => {
    const response = await page.goto('/');
    expect(response?.status()).toBe(200);
    await expect(page).toHaveTitle(/JOY Media/);
    expect(baseURL).toBeTruthy();

    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
    await expect(page.locator('.brand-badge')).toHaveText(EXPECTED_RELEASE_TAG);

    if (EXPECTED_RELEASE_TAG !== 'v1.2.1') {
      const bodyText = await page.locator('body').innerText();
      expect(bodyText).not.toContain('v1.2.1');
    }
    if (EXPECTED_RELEASE_TAG !== 'v1.2.3') {
      const bodyText = await page.locator('body').innerText();
      expect(bodyText).not.toContain('v1.2.3');
    }
  });

  test('/fa renders Persian RTL markup with the active release tag', async ({ page }) => {
    const response = await page.goto('/fa');
    expect(response?.status()).toBe(200);

    await expect(page.locator('html')).toHaveAttribute('lang', 'fa');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    const computedDirection = await page.evaluate(
      () => window.getComputedStyle(document.documentElement).direction,
    );
    expect(computedDirection).toBe('rtl');
    await expect(page.locator('.brand-badge')).toHaveText(EXPECTED_RELEASE_TAG);
    await expect(page.locator('h1')).toContainText('ویرایشگر ویدیوی محلی و آزاد');

    if (EXPECTED_RELEASE_TAG !== 'v1.2.1') {
      const bodyText = await page.locator('body').innerText();
      expect(bodyText).not.toContain('v1.2.1');
      expect(bodyText).not.toContain('۱.۲.۱');
    }
    if (EXPECTED_RELEASE_TAG !== 'v1.2.3') {
      const bodyText = await page.locator('body').innerText();
      expect(bodyText).not.toContain('v1.2.3');
      expect(bodyText).not.toContain('۱.۲.۳');
    }
  });

  test('EN and FA rendered pages disclose Telegram transport, ACP/Qwen limits, and /approve modes truthfully', async ({
    page,
  }) => {
    const forbiddenClaims = [
      /local-only Telegram/i,
      /strictly replies-only/i,
      /replies-only session continuation/i,
      /zero project mutation access/i,
      /cannot (?:approve|mutate|change) (?:a )?project/i,
      /auto-apply non-destructive edits in this session/i,
      /فقط پاسخ‌گو/u,
      /بدون اجازه تغییر پروژه/u,
    ];

    for (const path of ['/', '/fa', '/providers', '/privacy']) {
      const response = await page.goto(path);
      expect(response?.status()).toBe(200);
      const text = await page.locator('body').innerText();
      for (const pattern of forbiddenClaims) {
        expect(text, `${path} must not match ${pattern}`).not.toMatch(pattern);
      }
      if (path === '/') {
        expect(text).toContain('Telegram servers');
        expect(text).toContain('destructive timeline edits');
        expect(text).toContain('destructive coding actions still require approval');
      } else if (path === '/fa') {
        expect(text).toContain('سرورهای تلگرام');
        expect(text).toContain('Qwen Code');
        expect(text).toContain('ویرایش‌های مخرب تایم‌لاین');
        expect(text).toContain('اقدامات مخرب کدنویسی همچنان نیازمند تأیید هستند');
      } else if (path === '/providers') {
        expect(text).toContain('Qwen Code');
        expect(text).toContain('/approve off');
        expect(text).toContain('/approve auto');
        expect(text).toContain('/approve all');
        expect(text).toContain('destructive coding actions remain excluded');
      } else if (path === '/privacy') {
        expect(text).toContain('api.telegram.org');
        expect(text).toContain('diffs, action summaries, and approval details');
      }
    }
  });

  for (const path of PAGES) {
    test(`${path}: passes axe, makes only same-origin non-script requests and sets no cookies`, async ({
      page,
      context,
      baseURL,
    }) => {
      const origin = new URL(baseURL ?? 'http://127.0.0.1:8788').origin;
      const requests: Request[] = [];
      page.on('request', (request) => requests.push(request));

      const response = await page.goto(path);
      expect(response?.status()).toBe(200);
      await page.waitForLoadState('networkidle');

      const offSite = requests.filter((request) => isOffSite(request, origin));
      expect(offSite.map((request) => request.url())).toEqual([]);

      const scripted = requests.filter((request) =>
        ['fetch', 'xhr', 'websocket', 'eventsource'].includes(request.resourceType()),
      );
      expect(scripted.map((request) => request.url())).toEqual([]);

      expect(await context.cookies()).toEqual([]);

      const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
      expect(axe.violations.map((violation) => violation.id)).toEqual([]);
    });
  }

  test('the download page links each payload file to the exact tag in build.txt', async ({
    page,
    request,
  }) => {
    const build = await request.get('/build.txt');
    expect(build.status()).toBe(200);
    const meta = parseBuildTxt(await build.text());
    expect(meta.release_tag).toBe(EXPECTED_RELEASE_TAG);
    if (EXPECTED_SITE_COMMIT) {
      expect(meta.site_commit).toBe(EXPECTED_SITE_COMMIT);
    }

    await page.goto('/download');
    const links = await page
      .locator('a[href*="/releases/download/"]')
      .evaluateAll((elements) => elements.map((element) => (element as HTMLAnchorElement).href));
    // The page may link a file twice (a button and a table row), so count distinct files.
    expect([...new Set(links)]).toHaveLength(PAYLOAD_FILE_COUNT);
    const escapedTag = EXPECTED_RELEASE_TAG.replace(/\./g, '\\.');
    const exactTagUrl = new RegExp(
      `^https://github\\.com/hadimoti/joy-media/releases/download/${escapedTag}/[^/]+$`,
    );
    for (const link of links) {
      expect(link).toMatch(exactTagUrl);
      expect(link).not.toContain('/latest/');
    }
  });

  test('the hash cells match the hash mode recorded in build.txt truthfully', async ({
    page,
    request,
  }) => {
    const build = await request.get('/build.txt');
    expect(build.status()).toBe(200);
    const buildText = await build.text();
    const meta = parseBuildTxt(buildText);
    expect(meta.release_tag).toBe(EXPECTED_RELEASE_TAG);

    await page.goto('/download');
    const cells = await page.locator('code[data-sha256-state]').evaluateAll((elements) =>
      elements.map((element) => ({
        state: element.getAttribute('data-sha256-state'),
        text: element.textContent ?? '',
      })),
    );
    expect(cells).toHaveLength(PAYLOAD_FILE_COUNT);

    if (meta.hash_source === 'placeholder') {
      await expect(page.locator('.notice[role="status"]')).toContainText('not published yet');
      for (const cell of cells) {
        expect(cell.state).toBe('placeholder');
        expect(cell.text).toContain('PENDING');
        expect(cell.text).not.toMatch(/[0-9a-f]{64}/);
      }
    } else {
      expect(meta.hash_source).toBe('SHA256SUMS.txt');
      expect(meta.sha256sums_sha256).toMatch(/^[0-9a-f]{64}$/);
      for (const cell of cells) {
        expect(cell.state).toBe('published');
        expect(cell.text).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });

  test('the page does not overflow horizontally at desktop or phone width', async ({ page }) => {
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 375, height: 812 },
    ]) {
      await page.setViewportSize(viewport);
      for (const path of PAGES) {
        await page.goto(path);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow, `${path} (${viewport.width}px)`).toBeLessThanOrEqual(0);
      }
    }
  });
});

test.describe('API paths used by v1.0.x clients return 404 from 404.html', () => {
  for (const path of CLIENT_API_PATHS) {
    test(`GET ${path}`, async ({ request }) => {
      const response = await request.get(path);
      expect(response.status()).toBe(404);
      expect(response.headers()['set-cookie']).toBeUndefined();
      expect(await response.text()).toContain('Page not found');
    });
  }
});

test.describe('other missing paths return 404 from 404.html', () => {
  for (const path of MISSING_PATHS) {
    test(`GET ${path}`, async ({ request }) => {
      const response = await request.get(path);
      expect(response.status()).toBe(404);
      expect(await response.text()).toContain('Page not found');
    });
  }
});
