import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { CAPTION_BURN_IN_KEY } from '../../apps/editor-web/src/caption-burn-in.js';

const desktopRoot = resolve('apps/desktop');
const defaultUnpacked = resolve(desktopRoot, 'dist/joy-media-unpacked');
const unpackedPackage = resolve(process.env.JOY_MEDIA_TEST_WORKING_DIRECTORY ?? defaultUnpacked);
const apiBaseUrl = `http://127.0.0.1:${process.env.JOY_MEDIA_E2E_API_PORT ?? '4174'}`;
const desktopRequire = createRequire(resolve(desktopRoot, 'package.json'));
const electronExecutable = desktopRequire('electron') as string;

interface NativeHead {
  readonly version: 1;
  readonly kind: 'found' | 'missing';
  readonly projectId: string;
  readonly revision?: string;
  readonly bundle?: {
    readonly timeline: { readonly pluginData?: Record<string, unknown> };
    readonly visual: { readonly pluginData?: Record<string, unknown> };
    readonly [key: string]: unknown;
  };
}

interface LocalStub {
  readonly process: ChildProcessWithoutNullStreams;
  readonly baseUrl: string;
  stop(): Promise<void>;
}

async function startLocalStub(profile: string): Promise<LocalStub> {
  const scriptPath = join(profile, 'stub-script.json');
  const logPath = join(profile, 'stub-requests.jsonl');
  const modulePath = '../../tooling/qa/stub-model/settings-flow-script.mjs';
  const settings = (await import(modulePath)) as {
    buildSettingsFlowScript(options: {
      planOperations: readonly {
        readonly id: string;
        readonly dependsOn: readonly string[];
        readonly kind: 'caption.setBurnIn';
        readonly enabled: boolean;
      }[];
    }): unknown;
  };
  writeFileSync(
    scriptPath,
    JSON.stringify(
      settings.buildSettingsFlowScript({
        planOperations: [
          { id: 'approved-burn-in', dependsOn: [], kind: 'caption.setBurnIn', enabled: true },
        ],
      }),
    ),
    'utf8',
  );
  const serverPath = resolve('tooling/qa/stub-model/server.mjs');
  const child = spawn(
    process.execPath,
    [serverPath, '--port', '0', '--script', scriptPath, '--log', logPath],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  const baseUrl = await new Promise<string>((resolveReady, rejectReady) => {
    let output = '';
    const timeout = setTimeout(
      () => rejectReady(new Error('Timed out starting the local model stub.')),
      10_000,
    );
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
      const line = output.split(/\r?\n/u).find((value) => value.includes('"type":"ready"'));
      if (line === undefined) return;
      clearTimeout(timeout);
      try {
        const ready = JSON.parse(line) as { readonly baseUrl?: unknown };
        if (typeof ready.baseUrl !== 'string' || !ready.baseUrl.startsWith('http://127.0.0.1:'))
          throw new Error('The local model stub did not bind to loopback.');
        resolveReady(ready.baseUrl);
      } catch (error) {
        rejectReady(error);
      }
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      rejectReady(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      rejectReady(new Error(`The local model stub exited during startup (${code}).`));
    });
  });
  return {
    process: child,
    baseUrl,
    stop: () =>
      new Promise<void>((resolveStop) => {
        if (child.exitCode !== null) return resolveStop();
        child.once('exit', () => resolveStop());
        child.kill();
      }),
  };
}

async function launchPackagedEditor(profile: string): Promise<ElectronApplication> {
  if (!existsSync(join(unpackedPackage, 'package.json')))
    throw new Error(`Missing unpacked Desktop package at ${unpackedPackage}.`);
  for (const name of ['downloads', 'temp', 'appdata', 'localappdata'])
    mkdirSync(join(profile, name), { recursive: true });
  return electron.launch({
    executablePath: electronExecutable,
    cwd: unpackedPackage,
    args: ['.', '--joy-media-test-mode', `--user-data-dir=${profile}`],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      JOY_MEDIA_TEST_API_BASE_URL: apiBaseUrl,
      JOY_MEDIA_TEST_DOWNLOAD_DIRECTORY: join(profile, 'downloads'),
      APPDATA: join(profile, 'appdata'),
      LOCALAPPDATA: join(profile, 'localappdata'),
      TEMP: join(profile, 'temp'),
      TMP: join(profile, 'temp'),
    },
  });
}

async function openEditorPage(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  expect(page.url()).toMatch(/^joy-media-app:\/\/renderer\//u);
  await page.evaluate(
    (token) => window.localStorage.setItem('joy-media-session-token', token),
    'joy-media-e2e-token',
  );
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
  return page;
}

async function createProject(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByPlaceholder('Project name').fill(title);
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
}

async function openJoyCode(page: Page): Promise<void> {
  await page
    .getByRole('navigation', { name: 'Application menu' })
    .getByRole('button', { name: 'Joy Code', exact: true })
    .click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'Open Joy Code' }).click();
}

async function configureLocalModel(page: Page, baseUrl: string): Promise<void> {
  await page.locator('.app-menu-trigger').filter({ hasText: 'Joy Code' }).click();
  await page.getByRole('menuitem', { name: 'Joy Code Settings…', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Joy Code Settings' });
  await dialog.getByRole('button', { name: 'AI models', exact: true }).click();
  const connection = dialog.getByRole('button', { name: /Connection and sign-in/ }).first();
  if ((await connection.getAttribute('aria-expanded')) !== 'true') await connection.click();
  await dialog.locator('.joy-own-key select').first().selectOption('openai-compatible');
  await dialog.getByRole('textbox', { name: 'Service address (base URL)' }).fill(baseUrl);
  await dialog.getByLabel('Your API key').fill('synthetic-local-test-key');
  await dialog
    .getByRole('checkbox', {
      name: 'I understand that custom services may log requests according to their own policy.',
    })
    .check();
  await dialog.getByRole('textbox', { name: 'Model ID' }).fill('joy-stub-model');
  await dialog.getByRole('button', { name: 'Connect model', exact: true }).click();
  await expect(dialog.getByText(/Connected successfully/)).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Done' }).click();
}

test.describe('packaged Desktop JOY Code native approval', () => {
  test('approves a local synthetic proposal through the real native project-head route', async () => {
    test.setTimeout(240_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-native-approval-'));
    let stub: LocalStub | undefined;
    let app: ElectronApplication | undefined;
    try {
      stub = await startLocalStub(profile);
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      const title = `NativeApproval${Date.now()}`;
      await createProject(page, title);
      const projectId = await page.evaluate(() => {
        const active = JSON.parse(
          window.localStorage.getItem('joy-media.active-project.v1') ?? 'null',
        ) as {
          projectId?: unknown;
        } | null;
        return typeof active?.projectId === 'string' ? active.projectId : undefined;
      });
      expect(projectId).toBeTruthy();
      await expect
        .poll(async () => {
          const head = (await page.evaluate(
            async (id) =>
              window.joyDesktop!.invoke('desktop.media.project.head.get', {
                version: 1,
                projectId: id,
              }),
            projectId,
          )) as NativeHead;
          return head.kind;
        })
        .toBe('found');
      const before = (await page.evaluate(
        async (id) =>
          window.joyDesktop!.invoke('desktop.media.project.head.get', {
            version: 1,
            projectId: id,
          }),
        projectId,
      )) as NativeHead;
      expect(before.kind).toBe('found');
      expect(before.bundle?.visual.pluginData?.[CAPTION_BURN_IN_KEY]).not.toBe(true);

      await openJoyCode(page);
      await configureLocalModel(page, stub.baseUrl);
      const composer = page.getByLabel('Message Joy Code');
      await composer.fill('STUB-PLAN enable captions burn-in.');
      await composer.press('Enter');
      await expect(page.getByRole('region', { name: 'JOY Code agent preview' })).toBeVisible({
        timeout: 30_000,
      });
      await expect(page.getByRole('button', { name: /Approve & apply/ })).toBeEnabled({
        timeout: 30_000,
      });
      const staged = (await page.evaluate(
        async (id) =>
          window.joyDesktop!.invoke('desktop.media.project.head.get', {
            version: 1,
            projectId: id,
          }),
        projectId,
      )) as NativeHead;
      expect(staged.kind).toBe('found');
      expect(staged.revision).toBe(before.revision);

      await page
        .getByRole('button', { name: /Approve & apply/ })
        .last()
        .click();
      await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled({
        timeout: 30_000,
      });
      await expect
        .poll(async () => {
          const head = (await page.evaluate(
            async (id) =>
              window.joyDesktop!.invoke('desktop.media.project.head.get', {
                version: 1,
                projectId: id,
              }),
            projectId,
          )) as NativeHead;
          return head.revision;
        })
        .not.toBe(before.revision);
      const applied = (await page.evaluate(
        async (id) =>
          window.joyDesktop!.invoke('desktop.media.project.head.get', {
            version: 1,
            projectId: id,
          }),
        projectId,
      )) as NativeHead;
      expect(applied.kind).toBe('found');
      expect(applied.bundle).not.toEqual(before.bundle);
      expect(applied.bundle?.visual.pluginData?.[CAPTION_BURN_IN_KEY]).toBe(true);
      await expect(page.locator('[data-agent-preview="true"]')).toHaveCount(0);
      expect(readFileSync(join(profile, 'stub-requests.jsonl'), 'utf8')).toContain(
        '"authorization_present":true',
      );
      await page.getByRole('button', { name: 'Undo', exact: true }).click();
      await expect
        .poll(async () => {
          const head = (await page.evaluate(
            async (id) =>
              window.joyDesktop!.invoke('desktop.media.project.head.get', {
                version: 1,
                projectId: id,
              }),
            projectId,
          )) as NativeHead;
          return head.bundle?.visual.pluginData?.[CAPTION_BURN_IN_KEY] ?? false;
        })
        .toBe(false);
      expect(
        (await page.evaluate(
          async (id) =>
            window.joyDesktop!.invoke('desktop.media.project.head.get', {
              version: 1,
              projectId: id,
            }),
          projectId,
        )) as NativeHead,
      ).toMatchObject({ kind: 'found' });
    } finally {
      await app?.close().catch(() => undefined);
      await stub?.stop().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });
});
