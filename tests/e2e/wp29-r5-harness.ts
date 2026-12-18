import {
  expect,
  test,
  type Locator,
  type Page,
  type Request,
  type Response,
  type TestInfo,
} from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  featureActivationRoute,
  featureTool,
} from '../../apps/editor-web/src/feature-architecture.js';
import { installJoyDesktopBridge, type ChannelHandler } from './support/joy-desktop-bridge.js';
import { createMediaHandlers, type MediaHandlers } from './support/media-handlers.js';

export const E2E_TOKEN = 'joy-media-e2e-token';
export const MEDIA_FIXTURE_DIR = join(process.cwd(), 'packages/test-fixtures/media');

/** Desktop hosts this file started that no test has asked to stop yet. */
const liveMediaHosts = new Set<MediaHandlers>();
/** Stops still in flight. The test teardown waits for every one, so none outlives its test. */
const pendingMediaStops = new Set<Promise<void>>();

function stopMediaHost(host: MediaHandlers): void {
  liveMediaHosts.delete(host);
  const stopping: Promise<void> = host
    .stop()
    .catch((error: unknown) => {
      console.warn(`[wp29-r5-harness] stopping the desktop host failed: ${String(error)}`);
    })
    .finally(() => {
      pendingMediaStops.delete(stopping);
    });
  pendingMediaStops.add(stopping);
}

/**
 * Installs the real desktop media host for an opted-in browser spec, before navigation.
 *
 * The host is the desktop's own media channel, job stack and Worker process (see
 * `tests/e2e/support/desktop-job-harness.ts`). It is started per test. It stops when the test
 * ends, or when its page closes early, and the test teardown waits for the stop to finish, so no
 * Worker process or loopback API is left behind.
 */
/**
 * The same desktop media host as a channel handler, for a spec that installs one shared bridge
 * (a page can take only one, so a spec that also needs another host passes this in).
 */
export async function createMediaImportHandler(
  page: Page,
  options?: { readonly whisper: { readonly endpoint: string | undefined } },
): Promise<ChannelHandler> {
  const host = await createMediaHandlers(options);
  liveMediaHosts.add(host);
  page.once('close', () => stopMediaHost(host));
  return host.handler;
}

export async function installMediaImportBridge(
  page: Page,
  options?: { readonly whisper: { readonly endpoint: string | undefined } },
): Promise<void> {
  await installJoyDesktopBridge(page, [await createMediaImportHandler(page, options)]);
}

test.afterEach(async () => {
  for (const host of [...liveMediaHosts]) stopMediaHost(host);
  await Promise.all([...pendingMediaStops]);
});

export type R5Verdict =
  'PASS' | 'PASS-FIXTURE' | 'FAIL' | 'FLAKY' | 'BLOCKED-CONSENT' | 'BLOCKED-INTEGRATION';

export interface R5Evidence {
  readonly caseId: number;
  readonly functional: R5Verdict;
  readonly uiA11y: R5Verdict;
  readonly actual: string;
  readonly expected: string;
  readonly blocker?: string;
  readonly fixture?: string;
}

export interface DeterministicCloudDenoiseProbe {
  providerChecks: number;
  requests: number;
  authorization?: string;
  projectId?: string;
  operationId?: string;
  assetId?: string;
  strength?: number;
  mediaBytes?: number;
}

/**
 * Test-only remote-provider seam. It makes provider discovery truthful for the
 * case while keeping all bytes local and deterministic: no paid endpoint or
 * credential is contacted. The request still crosses the browser client and
 * therefore proves auth, consent ordering, serialization, and deduplication.
 */
export async function installDeterministicCloudDenoiseProvider(
  page: Page,
  outputAssetId: string,
  responseDelayMs = 250,
): Promise<DeterministicCloudDenoiseProbe> {
  const output = await readFile(join(MEDIA_FIXTURE_DIR, 'audio.wav'));
  const probe: DeterministicCloudDenoiseProbe = { providerChecks: 0, requests: 0 };

  await page.route('**/api/v1/providers/reasoning', async (route) => {
    probe.providerChecks += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: {
          providers: [
            {
              providerId: 'joy.playwright-cloud',
              state: 'configured',
              models: [
                {
                  id: 'audio-denoise-fixture-v1',
                  displayName: 'Deterministic Cloud Denoise',
                  version: 'fixture-v1',
                },
              ],
              adapterVersion: 'fixture-v1',
            },
          ],
        },
      }),
    });
  });

  await page.route('**/api/v1/providers/audio/denoise', async (route) => {
    const request = route.request();
    const body = request.postDataJSON() as {
      readonly projectId?: string;
      readonly operationId?: string;
      readonly assetId?: string;
      readonly mediaBase64?: string;
      readonly strength?: number;
    };
    probe.requests += 1;
    probe.authorization = request.headers().authorization;
    probe.projectId = body.projectId;
    probe.operationId = body.operationId;
    probe.assetId = body.assetId;
    probe.strength = body.strength;
    probe.mediaBytes =
      typeof body.mediaBase64 === 'string'
        ? Buffer.from(body.mediaBase64, 'base64').byteLength
        : undefined;
    if (responseDelayMs > 0)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, responseDelayMs);
      });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: {
          assetId: outputAssetId,
          mimeType: 'audio/wav',
          bytesBase64: output.toString('base64'),
          method: 'ffmpeg-afftdn',
          strength: 0.8,
        },
      }),
    });
  });

  return probe;
}

export async function authenticate(page: Page): Promise<void> {
  await page.addInitScript((token) => {
    window.localStorage.setItem('joy-media-session-token', token);
  }, E2E_TOKEN);
}

const PROJECT_SELECTOR_READY_TIMEOUT_MS = 20_000;

async function openReadyProjectSelector(page: Page): Promise<void> {
  // Keep startup failures actionable in CI. The library sits behind both the
  // session probe and the origin writer gate, so a successful document load
  // alone does not say which gate kept React from mounting the project list.
  // Record only the auth response status (never request headers or response
  // bodies) and a small, allow-listed set of visible UI diagnostics.
  let sessionProbe: number | 'not-requested' | 'pending' | 'failed' = 'not-requested';
  const isSessionProbe = (url: string): boolean => {
    const pathname = new URL(url).pathname;
    return pathname === '/v1/auth/session' || pathname === '/api/v1/auth/session';
  };
  const onRequest = (request: Request): void => {
    if (isSessionProbe(request.url())) sessionProbe = 'pending';
  };
  const onResponse = (response: Response): void => {
    if (isSessionProbe(response.url())) sessionProbe = response.status();
  };
  const onRequestFailed = (request: Request): void => {
    if (isSessionProbe(request.url())) sessionProbe = 'failed';
  };
  page.on('request', onRequest);
  page.on('response', onResponse);
  page.on('requestfailed', onRequestFailed);
  const response = await page.goto('/', { waitUntil: 'load' });
  expect(response, 'The project selector navigation must return an HTTP response.').not.toBeNull();
  expect(response!.ok(), `Project selector navigation returned HTTP ${response!.status()}.`).toBe(
    true,
  );

  try {
    await expect(
      page.getByRole('heading', { name: 'Projects' }),
      'The authenticated project selector must finish rendering after a cold application load.',
    ).toBeVisible({ timeout: PROJECT_SELECTOR_READY_TIMEOUT_MS });
  } catch (error) {
    const diagnostics = await page
      .evaluate(() => {
        const visible = (element: Element): boolean => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return (
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            Number(style.opacity) !== 0 &&
            rect.width > 0 &&
            rect.height > 0
          );
        };
        const text = (element: Element): string =>
          (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
        return {
          url: `${location.origin}${location.pathname}`,
          headings: Array.from(document.querySelectorAll('h1,h2,[role="heading"]'))
            .filter(visible)
            .slice(0, 8)
            .map(text),
          startupStates: Array.from(
            document.querySelectorAll(
              '.project-writer-gate, [role="alert"], [role="status"], [aria-busy="true"]',
            ),
          )
            .filter(visible)
            .slice(0, 8)
            .map((element) => ({
              role: element.getAttribute('role'),
              busy: element.getAttribute('aria-busy'),
              text: text(element),
            })),
          serviceWorkerControlled: navigator.serviceWorker?.controller !== null,
        };
      })
      .catch(() => ({
        url: page.url(),
        headings: [],
        startupStates: [],
        serviceWorkerControlled: false,
      }));
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${message}\nProject selector startup diagnostics: ${JSON.stringify({
        ...diagnostics,
        authSessionProbe: sessionProbe,
      })}`,
      { cause: error },
    );
  } finally {
    page.off('response', onResponse);
    page.off('request', onRequest);
    page.off('requestfailed', onRequestFailed);
  }
  await expect(
    page.getByRole('button', { name: 'New project' }),
    'The rendered project selector must be interactive before a scenario continues.',
  ).toBeEnabled({ timeout: PROJECT_SELECTOR_READY_TIMEOUT_MS });
}

export async function openReferenceWorkspace(page: Page): Promise<void> {
  await openReadyProjectSelector(page);
  await page
    .getByRole('button', { name: /Local editor project/ })
    .first()
    .click();
  await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
  await activateTimeline(page);
}

export async function openTimelineShowcaseWorkspace(page: Page): Promise<void> {
  await openReadyProjectSelector(page);
  await page
    .getByRole('button', { name: /Timeline Elements Showcase/ })
    .first()
    .click();
  await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
  await activateTimeline(page);
}

export async function openDisposableWorkspace(page: Page, title: string): Promise<void> {
  await openReadyProjectSelector(page);
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByPlaceholder('Project name').fill(title);
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
  await activateTimeline(page);
}

async function activateTimeline(page: Page): Promise<void> {
  const panel = page.locator('.timeline-panel');
  if (await panel.isVisible()) return;
  await expect(async () => {
    await page.locator('.panel-tab[aria-label="Timeline"]').first().click();
    await expect(panel).toBeVisible();
  }).toPass({ timeout: 10_000 });
}

const PANEL_ID_BY_LABEL: Readonly<Record<string, string>> = {
  Assets: 'media',
  Create: 'media',
  Media: 'media',
  Text: 'text',
  Captions: 'voices',
  Voices: 'voices',
  Audio: 'audio',
  Templates: 'templates',
  Library: 'templates',
  Effects: 'effects',
  Enhance: 'effects',
  Motion: 'motion',
  Animate: 'motion',
  Transitions: 'transitions',
  Filters: 'effects',
  Color: 'looks',
  Looks: 'looks',
  Adjust: 'effects',
};

const CANONICAL_HUB_ROUTE_BY_PANEL_ID: Readonly<
  Record<
    string,
    {
      readonly hub: 'create' | 'enhance';
      readonly toolId: string;
      readonly readySelector?: string;
      readonly articleTitle?: string;
    }
  >
> = {
  media: { hub: 'create', toolId: 'media', articleTitle: 'Assets' },
  templates: { hub: 'create', toolId: 'templates', articleTitle: 'Templates' },
  text: { hub: 'create', toolId: 'text', articleTitle: 'Text' },
  voices: { hub: 'create', toolId: 'voices', articleTitle: 'Captions' },
  effects: { hub: 'enhance', toolId: 'effects', articleTitle: 'Effects' },
  transitions: {
    hub: 'enhance',
    toolId: 'transitions',
    readySelector: '[data-testid="enhance-transitions-panel"], .transitions-panel',
  },
  motion: { hub: 'enhance', toolId: 'motion', articleTitle: 'Animate' },
  looks: {
    hub: 'enhance',
    toolId: 'looks',
    readySelector: '[data-testid="enhance-looks-panel"], .joy-looks-panel, .color-panel',
  },
  audio: {
    hub: 'enhance',
    toolId: 'audio',
    readySelector: '[data-testid="enhance-audio-panel"], .joy-audio-enhance-panel, .audio-panel',
  },
};

/** Opens the Joy Code Studio tools header popover containing Composer capabilities. */
export async function openStudioToolsToolbar(page: Page): Promise<Locator> {
  const toolbar = page.getByRole('toolbar', { name: 'Composer capabilities' });
  if (!(await toolbar.isVisible())) {
    await page.getByRole('button', { name: 'Studio tools', exact: true }).click();
  }
  await expect(toolbar).toBeVisible();
  return toolbar;
}

/** Switches Joy Code to one of its header Studio tools capabilities. */
export async function openJoyCodeCapability(
  page: Page,
  capability: 'Edit' | 'Creative Brief' | 'Recipes' | 'Looks',
): Promise<void> {
  const toolbar = await openStudioToolsToolbar(page);
  await toolbar.getByRole('button', { name: capability, exact: true }).click();
}

/** Opens both compact hub tools and on-demand specialist Dockview panels. */
export async function openPanel(page: Page, label: string): Promise<Locator> {
  const panelId = PANEL_ID_BY_LABEL[label];
  const canonicalRoute =
    panelId === undefined ? undefined : CANONICAL_HUB_ROUTE_BY_PANEL_ID[panelId];
  const route =
    canonicalRoute ?? (panelId === undefined ? undefined : featureActivationRoute(panelId));
  if (route !== undefined) {
    const hubLabel = route.hub === 'create' ? 'Create' : 'Enhance';
    const dockTab = page.locator(`.panel-tab[aria-label="${hubLabel}"]`).first();
    await expect(dockTab).toBeVisible();
    await dockTab.click();

    const hub = page.locator(`.feature-hub--${route.hub}`);
    if (!(await hub.isVisible())) {
      const viewMenu = page
        .locator('.app-menubar button.app-menu-trigger')
        .getByText('View', { exact: true });
      await viewMenu.click();
      const hubMenuItem = page.getByRole('menuitem', { name: hubLabel, exact: true });
      await expect(hubMenuItem).toBeVisible();
      await hubMenuItem.click();
    }
    await expect(hub).toBeVisible();
    const featureTab = hub.locator(`[data-feature-tool="${route.toolId}"]`);
    await expect(featureTab).toBeVisible();
    await featureTab.click();
    if (canonicalRoute?.readySelector !== undefined) {
      await expect(hub.locator(canonicalRoute.readySelector).first()).toBeVisible();
    } else if (canonicalRoute?.articleTitle !== undefined) {
      await expect(
        hub.getByRole('article', { name: canonicalRoute.articleTitle, exact: true }),
      ).toBeVisible();
    } else {
      const definition = featureTool(route.hub, route.toolId as never);
      if (definition === undefined) throw new Error(`Unknown feature route for ${label}`);
    }
    return featureTab;
  }

  const liveLabel = label;
  const tabLabel = liveLabel;
  let tab = page.locator(`.panel-tab[aria-label="${tabLabel}"]`).first();
  if (!(await tab.isVisible())) {
    await page
      .locator('.app-menubar button.app-menu-trigger')
      .getByText('View', { exact: true })
      .click();
    const menuItem = page.getByRole('menuitem', {
      name: liveLabel,
      exact: true,
    });
    await expect(menuItem).toBeVisible();
    await menuItem.click();
    tab = page.locator(`.panel-tab[aria-label="${tabLabel}"]`).first();
  }
  await expect(tab).toBeVisible();
  await tab.click();
  if (liveLabel === 'Timeline') {
    await expect(page.locator('.timeline-panel')).toBeVisible();
  } else if (liveLabel === 'Joy Code') {
    await expect(page.locator('.joy-code-panel')).toBeVisible();
  } else if (liveLabel === '3D Scene') {
    // The 3D viewer chunk (three.js) is slow to load on a cold dev server.
    await expect(page.locator('.scene3d-panel')).toBeVisible({ timeout: 45_000 });
  } else {
    // The shared shell keeps the panel name accessible while omitting the
    // redundant visible title row.
    await expect(page.getByRole('article', { name: liveLabel, exact: true })).toBeVisible();
  }
  return tab;
}

export async function selectFirstTimelineClip(page: Page): Promise<void> {
  const clip = page.locator('.timeline-clip[data-clip-id]').first();
  await expect(clip).toBeVisible();
  await clip.click();
  await expect(clip).toHaveAttribute('aria-pressed', 'true');
}

const fixtureMimeTypes: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.wav': 'audio/wav',
};

export async function importMediaFixture(
  page: Page,
  fileName: string,
  uploadedFileName = fileName,
): Promise<void> {
  await openPanel(page, 'Assets');
  const [fileChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Import media' }).first().click(),
  ]);
  await fileChooser.setFiles({
    name: uploadedFileName,
    mimeType: fixtureMimeTypes[fileName.slice(fileName.lastIndexOf('.')).toLowerCase()],
    buffer: await readFile(join(MEDIA_FIXTURE_DIR, fileName)),
  });
  await expect(page.locator('.asset-card', { hasText: uploadedFileName }).first()).toBeVisible({
    timeout: 15_000,
  });
}

export async function recordEvidence(testInfo: TestInfo, evidence: R5Evidence): Promise<void> {
  testInfo.annotations.push({
    type: 'r5-verdict',
    description: `CASE-${evidence.caseId}: ${evidence.functional}/${evidence.uiA11y}`,
  });
  await testInfo.attach(`r5-case-${evidence.caseId}.json`, {
    body: Buffer.from(
      `${JSON.stringify(
        {
          ...evidence,
          project: testInfo.project.name,
          viewport: testInfo.project.use.viewport,
          timestamp: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    ),
    contentType: 'application/json',
  });
}

export async function blockCase(testInfo: TestInfo, evidence: R5Evidence): Promise<never> {
  await recordEvidence(testInfo, evidence);
  test.skip(true, evidence.blocker ?? `R5 case ${evidence.caseId} is integration-blocked`);
  throw new Error('unreachable after test.skip');
}
