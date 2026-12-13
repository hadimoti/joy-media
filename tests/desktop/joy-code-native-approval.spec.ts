import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as forwardHttpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve } from 'node:path';
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { joyCodeLocalSessionIndexKey } from '../../apps/editor-web/src/joy-code-session-project.js';
import { CAPTION_BURN_IN_KEY } from '../../apps/editor-web/src/caption-burn-in.js';
import { openPanel } from '../e2e/wp29-r5-harness.js';

import { packagedUserHome, verifyPackagedLibraryRoot } from './support/packaged-profile.js';

const desktopRoot = resolve('apps/desktop');
const defaultUnpacked = resolve(desktopRoot, 'dist/joy-media-unpacked');
const unpackedPackage = resolve(process.env.JOY_MEDIA_TEST_WORKING_DIRECTORY ?? defaultUnpacked);
const apiBaseUrl = `http://127.0.0.1:${process.env.JOY_MEDIA_E2E_API_PORT ?? '4174'}`;
const desktopRequire = createRequire(resolve(desktopRoot, 'package.json'));
const electronExecutable = desktopRequire('electron') as string;
const installedExecutable = process.env.JOY_MEDIA_TEST_EXECUTABLE;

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

async function startLocalStub(
  profile: string,
  response?: {
    readonly marker: string;
    readonly status?: number;
    readonly delayMs?: number;
    readonly content?: string;
    readonly toolCalls?: readonly unknown[];
  },
  planOperations: readonly Record<string, unknown>[] = [
    { id: 'approved-burn-in', dependsOn: [], kind: 'caption.setBurnIn', enabled: true },
  ],
): Promise<LocalStub> {
  const scriptPath = join(profile, 'stub-script.json');
  const logPath = join(profile, 'stub-requests.jsonl');
  const modulePath = '../../tooling/qa/stub-model/settings-flow-script.mjs';
  const settings = (await import(modulePath)) as {
    buildSettingsFlowScript(options: { planOperations: readonly Record<string, unknown>[] }): {
      responses: unknown[];
    };
  };
  const script = settings.buildSettingsFlowScript({ planOperations });
  if (response !== undefined) {
    script.responses.unshift(
      response.status === undefined
        ? {
            content: response.content ?? null,
            tool_calls: response.toolCalls ?? [],
            delay_ms: response.delayMs ?? 0,
            reusable: false,
            match: { user_includes: response.marker, last_role: 'user' },
          }
        : {
            error: { message: 'provider-body-redaction-sentinel', code: 'synthetic_fault' },
            reusable: true,
            status_code: response.status,
            match: { user_includes: response.marker, last_role: 'user' },
          },
    );
  }
  writeFileSync(scriptPath, JSON.stringify(script), 'utf8');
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
  if (installedExecutable === undefined && !existsSync(join(unpackedPackage, 'package.json')))
    throw new Error(`Missing unpacked Desktop package at ${unpackedPackage}.`);
  for (const name of ['downloads', 'temp', 'appdata', 'localappdata'])
    mkdirSync(join(profile, name), { recursive: true });
  const application = await electron.launch({
    executablePath: installedExecutable ?? electronExecutable,
    cwd: unpackedPackage,
    args: [
      ...(installedExecutable === undefined ? ['.'] : []),
      '--joy-media-test-mode',
      `--user-data-dir=${profile}`,
    ],
    env: {
      ...process.env,
      ...packagedUserHome(profile),
      NODE_ENV: 'production',
      JOY_MEDIA_TEST_API_BASE_URL: apiBaseUrl,
      JOY_MEDIA_TEST_DOWNLOAD_DIRECTORY: join(profile, 'downloads'),
      APPDATA: join(profile, 'appdata'),
      LOCALAPPDATA: join(profile, 'localappdata'),
      TEMP: join(profile, 'temp'),
      TMP: join(profile, 'temp'),
    },
  });
  return verifyPackagedLibraryRoot(application, profile);
}

async function launchIsolatedFolderProjectEditor(profile: string): Promise<ElectronApplication> {
  const { DatabaseSync } = await import('node:sqlite');
  const database = join(profile, 'joy-media.sqlite3');
  const projectsRoot = join(profile, 'projects');
  mkdirSync(projectsRoot, { recursive: true });
  const fixture = new DatabaseSync(database);
  try {
    fixture.exec(
      'CREATE TABLE IF NOT EXISTS project_folder_settings (setting_key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)',
    );
    fixture
      .prepare("INSERT OR IGNORE INTO project_folder_settings VALUES ('projects_root', ?)")
      .run(projectsRoot);
  } finally {
    fixture.close();
  }
  const application = await launchPackagedEditor(profile);
  try {
    const userData = await application.evaluate(({ app }) => app.getPath('userData'));
    expect(normalize(userData)).toBe(normalize(profile));
    const catalog = new DatabaseSync(database, { readOnly: true });
    try {
      expect(
        catalog
          .prepare("SELECT value FROM project_folder_settings WHERE setting_key = 'projects_root'")
          .get()?.value,
      ).toBe(projectsRoot);
    } finally {
      catalog.close();
    }
    return application;
  } catch (error) {
    await application.close().catch(() => undefined);
    throw error;
  }
}

async function openEditorPage(app: ElectronApplication, resumesProject = false): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  expect(page.url()).toMatch(/^joy-media-app:\/\/renderer\//u);
  await page.evaluate(
    (token) => window.localStorage.setItem('joy-media-session-token', token),
    'joy-media-e2e-token',
  );
  await page.reload();
  if (resumesProject)
    await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
  else await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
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
  test('restores a verified Workhorse after a Desktop process restart without probing again', async () => {
    test.setTimeout(150_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-workhorse-restart-'));
    const baseUrl = 'https://openrouter.ai/api/v1';
    const modelId = 'joy-stub-model';
    const marker = 'STUB-HELLO workhorse restart';
    let app: ElectronApplication | undefined;
    let stub: LocalStub | undefined;
    try {
      stub = await startLocalStub(profile, { marker, content: 'Workhorse survived restart.' });
      const stubUrl = stub.baseUrl;
      const interceptRegistryRoute = (application: ElectronApplication) =>
        application.evaluate(
          (_electron, { route, loopback }) => {
            const original = globalThis.fetch;
            globalThis.fetch = (input, init) => {
              if (String(input) !== route) {
                if (String(input).startsWith('https://openrouter.ai/'))
                  return Promise.resolve(new Response(null, { status: 500 }));
                return original(input, init);
              }
              return original(loopback, {
                method: init?.method,
                headers: { 'content-type': 'application/json' },
                body: init?.body,
                signal: init?.signal,
              });
            };
          },
          { route: baseUrl + '/chat/completions', loopback: stubUrl + '/chat/completions' },
        );
      const requestCount = () =>
        readFileSync(join(profile, 'stub-requests.jsonl'), 'utf8').trim().split('\n').length;
      app = await launchIsolatedFolderProjectEditor(profile);
      await interceptRegistryRoute(app);
      let page = await openEditorPage(app);
      await createProject(page, 'Verified Workhorse restart');
      await page.evaluate(
        async ({ baseUrl, modelId }) => {
          const desktop = window.joyDesktop!;
          const saved = (await desktop.invoke('desktop.provider-profile.save', {
            provider: 'openrouter',
            baseUrl,
            modelId,
            apiKey: 'synthetic-workhorse-fixture-key',
          })) as { id: string };
          await desktop.invoke('desktop.agent-slots.save', {
            id: 'workhorse',
            draft: { profileId: saved.id, model: modelId },
          });
        },
        { baseUrl, modelId },
      );
      await page.locator('.app-menu-trigger').filter({ hasText: 'Joy Code' }).click();
      await page.getByRole('menuitem', { name: 'Joy Code Settings…', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Joy Code Settings' });
      await dialog.getByRole('button', { name: 'AI models', exact: true }).click();
      const workhorse = dialog.getByRole('article', { name: 'Workhorse slot' });
      await workhorse.getByRole('button', { name: 'Use for agent', exact: true }).click();
      await expect(workhorse.getByRole('status')).toHaveText(
        'Workhorse is the connection the agent uses now.',
      );
      await expect.poll(requestCount).toBe(3);
      await dialog.getByRole('button', { name: 'Done' }).click();
      // Gate the next renderer startup until the synthetic transport is installed.
      await page.evaluate(() => localStorage.removeItem('joy-media-session-token'));
      await app.close();

      app = await launchPackagedEditor(profile);
      await interceptRegistryRoute(app);
      page = await openEditorPage(app, true);
      await openJoyCode(page);
      const composer = page.getByLabel('Message Joy Code');
      await composer.fill(marker);
      const send = page.getByRole('button', { name: 'Send message', exact: true });
      await expect(send).toBeEnabled();
      expect(requestCount()).toBe(3);
      await send.click();
      await expect(page.getByText('Workhorse survived restart.', { exact: true })).toBeVisible();
      expect(requestCount()).toBe(4);
    } finally {
      await app?.close().catch(() => undefined);
      await stub?.stop().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('keeps the verified model across folder creation and restores the original native session on reopen', async () => {
    test.setTimeout(150_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-folder-session-lifecycle-'));
    const first = 'Session lifecycle original';
    const second = 'Session lifecycle second';
    const marker = 'Lifecycle check after creating a project.';
    let stub: LocalStub | undefined;
    let app: ElectronApplication | undefined;
    try {
      stub = await startLocalStub(profile, { marker, content: 'Verified model still connected.' });
      app = await launchIsolatedFolderProjectEditor(profile);
      const page = await openEditorPage(app);
      const composer = page.getByLabel('Message Joy Code');
      const picker = page.getByLabel('Project session');
      const backToProjects = async () => {
        await page
          .getByRole('navigation', { name: 'Application menu' })
          .getByRole('button', { name: 'File', exact: true })
          .click();
        await page.getByRole('menuitem', { name: /Projects Library/ }).click();
      };
      const readNativeDraft = () =>
        page.evaluate(async () => {
          const active = JSON.parse(
            localStorage.getItem('joy-media.active-project.v1') ?? 'null',
          ) as { projectId?: string } | null;
          if (active?.projectId === undefined) return undefined;
          const head = (await window.joyDesktop!.invoke('desktop.media.project.head.inspect', {
            version: 1,
            projectId: active.projectId,
          })) as { revision?: string };
          if (head.revision === undefined) return undefined;
          const native = (await window.joyDesktop!.invoke('desktop.joy-code.project.read', {
            schemaVersion: 1,
            projectId: active.projectId,
            expectedProjectRevision: head.revision,
          })) as {
            status: string;
            record?: { activeSessionId: string; sessions: { id: string; draft?: string }[] };
          };
          return {
            status: native.status,
            projectId: active.projectId,
            draft: native.record?.sessions.find(
              (session) => session.id === native.record?.activeSessionId,
            )?.draft,
          };
        });

      await createProject(page, first);
      await openJoyCode(page);
      await configureLocalModel(page, stub.baseUrl);
      await expect.poll(readNativeDraft).toMatchObject({ status: 'ready' });
      const initialSession = await picker.inputValue();
      await page.getByRole('button', { name: 'New session', exact: true }).click();
      await expect(picker).not.toHaveValue(initialSession);
      const nativeSession = await picker.inputValue();
      const draft = 'A draft owned by the original folder.';
      await composer.fill(draft);
      await expect.poll(readNativeDraft).toMatchObject({ status: 'ready', draft });
      const firstProjectId = (await readNativeDraft())!.projectId;

      await backToProjects();
      await createProject(page, second);
      await openJoyCode(page);
      await expect(composer).toHaveValue('');
      await expect(picker).not.toHaveValue(nativeSession);
      await expect.poll(readNativeDraft).toMatchObject({ status: 'ready' });
      await composer.fill(marker);
      await page.getByRole('button', { name: 'Send message', exact: true }).click();
      await expect(
        page.getByText('Verified model still connected.', { exact: true }),
      ).toBeVisible();

      await backToProjects();
      // Removing this disposable profile's renderer copy forces hydration from the folder.
      await page.evaluate(
        (key) => localStorage.removeItem(key),
        joyCodeLocalSessionIndexKey(firstProjectId),
      );
      await page.getByRole('button', { name: /^Session lifecycle original(?:,|$)/u }).click();
      await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      await openJoyCode(page);
      await expect(picker).toHaveValue(nativeSession);
      await expect(composer).toHaveValue(draft);
      await expect(
        page.getByText(/model capability is untested|native sessions are unavailable/iu),
      ).toHaveCount(0);
    } finally {
      await app?.close().catch(() => undefined);
      await stub?.stop();
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('persists named project sessions and separate drafts in the native store after restart', async () => {
    test.setTimeout(160_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-native-sessions-'));
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      let page = await openEditorPage(app);
      const firstProject = `JoyCodeSessions${Date.now()}`;
      await createProject(page, firstProject);
      await openJoyCode(page);
      const readStore = () =>
        page.evaluate(async () => {
          const active = JSON.parse(
            localStorage.getItem('joy-media.active-project.v1') ?? 'null',
          ) as { projectId?: string } | null;
          if (active?.projectId === undefined) return undefined;
          const head = (await window.joyDesktop!.invoke('desktop.media.project.head.get', {
            version: 1,
            projectId: active.projectId,
          })) as { revision?: string };
          if (head.revision === undefined) return undefined;
          return window.joyDesktop!.invoke('desktop.joy-code.project.read', {
            schemaVersion: 1,
            projectId: active.projectId,
            expectedProjectRevision: head.revision,
          }) as Promise<{
            status: string;
            record?: {
              activeSessionId: string;
              sessions: {
                id: string;
                title?: string;
                draft?: string;
              }[];
            };
          }>;
        });
      const sessionPicker = () => page.getByLabel('Project session');
      const composer = () => page.getByLabel('Message Joy Code');
      await expect.poll(async () => (await readStore())?.status).toBe('ready');
      const newSession = page.getByRole('button', { name: 'New session', exact: true });
      await expect
        .poll(async () => {
          const [picker, button] = await Promise.all([
            sessionPicker().boundingBox(),
            newSession.boundingBox(),
          ]);
          if (picker === null || button === null) return Number.POSITIVE_INFINITY;
          return Math.abs(picker.y + picker.height / 2 - (button.y + button.height / 2));
        })
        .toBeLessThanOrEqual(1);
      const firstSession = await sessionPicker().inputValue();
      await composer().fill('First session draft.');
      await expect
        .poll(
          async () =>
            (await readStore())?.record?.sessions.find((entry) => entry.id === firstSession)?.draft,
        )
        .toBe('First session draft.');

      await newSession.click();
      await expect(sessionPicker()).not.toHaveValue(firstSession);
      const secondSession = await sessionPicker().inputValue();
      const sessions = page.getByRole('group', { name: 'Joy Code sessions' });
      await sessions.getByRole('button', { name: 'Rename', exact: true }).click();
      const rename = page.getByRole('dialog', { name: 'Session name' });
      await rename.getByLabel('Session name').fill('Review delivery');
      await rename.getByRole('button', { name: 'Save name' }).click();
      await expect(sessionPicker().locator('option:checked')).toHaveText('Review delivery');
      await expect(composer()).toHaveValue('');
      await composer().fill('Second session draft.');
      await expect
        .poll(async () =>
          (await readStore())?.record?.sessions.find((entry) => entry.id === secondSession),
        )
        .toMatchObject({ title: 'Review delivery', draft: 'Second session draft.' });

      await sessionPicker().selectOption(firstSession);
      await expect(composer()).toHaveValue('First session draft.');
      await sessionPicker().selectOption(secondSession);
      await expect(composer()).toHaveValue('Second session draft.');

      await app.close();
      app = await launchPackagedEditor(profile);
      page = await openEditorPage(app, true);
      await openJoyCode(page);
      await expect(sessionPicker().locator('option:checked')).toHaveText('Review delivery');
      await expect(composer()).toHaveValue('Second session draft.');
      await expect
        .poll(async () => (await readStore())?.record?.activeSessionId)
        .toBe(secondSession);

      const support = page.getByRole('button', { name: 'Support info' });
      await support.press('Enter');
      const reportDialog = page.getByRole('dialog', { name: 'Joy Code support info' });
      const preview = reportDialog.getByLabel('Redacted support report');
      const serialized = await preview.textContent();
      expect(JSON.parse(serialized!)).toMatchObject({
        schemaVersion: 1,
        scope: { sessionId: secondSession },
        session: { draftPresent: true },
      });
      for (const privateText of [
        'First session draft.',
        'Second session draft.',
        'Review delivery',
        firstProject,
        profile,
      ])
        expect(serialized).not.toContain(privateText);
      await reportDialog.getByRole('button', { name: 'Export JSON' }).click();
      const file = join(profile, 'downloads', 'joy-code-session-support.json');
      await expect.poll(() => existsSync(file)).toBe(true);
      await expect.poll(() => readFileSync(file, 'utf8')).toBe(serialized);
      await reportDialog.press('Escape');
      await expect(reportDialog).toHaveCount(0);
      await expect(support).toBeFocused();

      await page
        .getByRole('navigation', { name: 'Application menu' })
        .getByRole('button', { name: 'File', exact: true })
        .click();
      await page.getByRole('menuitem', { name: /Projects Library/ }).click();
      await createProject(page, `Other${firstProject}`);
      await openJoyCode(page);
      await expect(composer()).toHaveValue('');
      await expect(sessionPicker().getByRole('option', { name: 'Review delivery' })).toHaveCount(0);
      await expect.poll(async () => (await readStore())?.record?.sessions.length).toBe(1);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('keeps the current session after another native writer advances the session index', async () => {
    test.setTimeout(120_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-native-session-conflict-'));
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createProject(page, `JoySessionConflict${Date.now()}`);
      await openJoyCode(page);
      const picker = page.getByRole('combobox', { name: 'Project session' });
      await expect(picker).toBeVisible();
      type ScopedIndex = {
        status: string;
        indexRevision?: string;
        projectId?: string;
        projectRevision?: string;
        record?: {
          activeSessionId: string;
          revision: number;
          sessions: { id: string; title?: string }[];
        };
      };
      const readIndex = () =>
        page.evaluate(async () => {
          const active = JSON.parse(
            localStorage.getItem('joy-media.active-project.v1') ?? 'null',
          ) as { projectId?: string } | null;
          if (active?.projectId === undefined) return undefined;
          const head = (await window.joyDesktop!.invoke('desktop.media.project.head.get', {
            version: 1,
            projectId: active.projectId,
          })) as NativeHead;
          if (head.revision === undefined) return undefined;
          return window.joyDesktop!.invoke('desktop.joy-code.project.read', {
            schemaVersion: 1,
            projectId: active.projectId,
            expectedProjectRevision: head.revision,
          }) as Promise<ScopedIndex>;
        });
      await expect
        .poll(async () => (await readIndex())?.indexRevision)
        .toMatch(/^joy-code-index-/u);
      const before = (await readIndex())!;
      const currentSession = await picker.inputValue();
      expect(before.record?.activeSessionId).toBe(currentSession);
      const changedByPeer = await page.evaluate(
        async ({ projectId, projectRevision, indexRevision, record }) =>
          window.joyDesktop!.invoke('desktop.joy-code.project.commit', {
            schemaVersion: 1,
            projectId,
            expectedProjectRevision: projectRevision,
            expectedIndexRevision: indexRevision,
            indexRevision: 'revision-peer-fixture',
            operationId: 'commit-peer-fixture',
            record: {
              ...record!,
              revision: record!.revision + 1,
              sessions: record!.sessions.map((session) => ({
                ...session,
                title: 'Peer native title',
              })),
            },
          }),
        before,
      );
      expect(changedByPeer).toMatchObject({
        status: 'committed',
        indexRevision: 'revision-peer-fixture',
      });

      await page.getByRole('button', { name: 'New session', exact: true }).click();
      await expect(page.getByText(/Native session save conflicted or failed/u)).toBeVisible();
      await expect(picker).toHaveValue(currentSession);
      await expect(picker.getByRole('option')).toHaveCount(1);
      const after = await readIndex();
      expect(after).toMatchObject({
        indexRevision: 'revision-peer-fixture',
        record: {
          activeSessionId: currentSession,
          sessions: [{ id: currentSession, title: 'Peer native title' }],
        },
      });
      const browserAfter = await page.evaluate(() => {
        const key = Object.keys(localStorage).find((item) =>
          item.startsWith('joy-media.joy-code-session-index.v1:'),
        );
        return key === undefined ? null : JSON.parse(localStorage.getItem(key) ?? 'null');
      });
      expect(browserAfter).toMatchObject({
        activeSessionId: currentSession,
        sessions: [{ id: currentSession }],
      });
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  for (const { status, message, diagnostic } of [
    { status: 401, message: /sign-in has expired/iu, diagnostic: 'JOY_AGENT_AUTH_FAILED' },
    {
      status: 402,
      message: /model account is out of credit/iu,
      diagnostic: 'JOY_AGENT_BILLING_REQUIRED',
    },
    { status: 429, message: /usage limit reached/iu, diagnostic: 'JOY_AGENT_RATE_LIMITED' },
    {
      status: 503,
      message: /provider returned a server error/iu,
      diagnostic: 'JOY_AGENT_PROVIDER_UNAVAILABLE',
    },
  ]) {
    test(`reports a local provider HTTP ${status} error without changing the saved project`, async () => {
      test.setTimeout(180_000);
      const profile = mkdtempSync(join(tmpdir(), 'joy-native-provider-fault-'));
      let stub: LocalStub | undefined;
      let app: ElectronApplication | undefined;
      try {
        const marker = `STUB-PROVIDER-FAULT-${status}`;
        stub = await startLocalStub(profile, { marker, status });
        app = await launchPackagedEditor(profile);
        const page = await openEditorPage(app);
        await createProject(page, `JoyCodeProviderFault${Date.now()}`);
        await openJoyCode(page);
        await configureLocalModel(page, stub.baseUrl);

        const readHead = async () =>
          page.evaluate(async () => {
            const active = JSON.parse(
              localStorage.getItem('joy-media.active-project.v1') ?? 'null',
            ) as { projectId?: string } | null;
            if (active?.projectId === undefined) return undefined;
            return window.joyDesktop!.invoke('desktop.media.project.head.get', {
              version: 1,
              projectId: active.projectId,
            }) as Promise<NativeHead>;
          });
        await expect.poll(async () => (await readHead())?.kind).toBe('found');
        const before = await readHead();
        const log = () => readFileSync(join(profile, 'stub-requests.jsonl'), 'utf8');
        const countPosts = () =>
          log()
            .split(/\r?\n/u)
            .filter((line) => line.includes('"method":"POST"')).length;
        const priorDispatches = countPosts();
        const composer = page.getByLabel('Message Joy Code');
        await composer.fill(`${marker} Keep the saved edit intact.`);
        await composer.press('Enter');
        await expect(page.getByText(message).first()).toBeVisible({
          timeout: 30_000,
        });
        await expect(composer).toBeEditable();
        await composer.fill('Preserved after the provider fault.');
        await expect(composer).toHaveValue('Preserved after the provider fault.');
        await expect(page.getByRole('button', { name: /Approve & apply/ })).toHaveCount(0);
        expect(await readHead()).toEqual(before);
        expect(countPosts()).toBe(priorDispatches + 1);
        expect(log()).not.toContain('synthetic-local-test-key');
        await page.getByRole('button', { name: 'Support info' }).click();
        const report = page.getByLabel('Redacted support report');
        const lifecycleAuthority = await page.evaluate(() => {
          const keys = Object.keys(localStorage);
          const sessions = keys
            .filter((key) => key.startsWith('joy-media.joy-code-session-index.v1:'))
            .flatMap((key) => {
              const record = JSON.parse(localStorage.getItem(key) ?? 'null');
              return record === null
                ? []
                : [{ projectId: record.projectId, sessionId: record.activeSessionId }];
            });
          return keys
            .filter((key) => key.startsWith('joy-media.joy-agent-run-checkpoint.v1:'))
            .flatMap((key) => {
              const snapshot = JSON.parse(localStorage.getItem(key) ?? 'null')?.snapshot;
              return snapshot === undefined
                ? []
                : [
                    {
                      state: snapshot.state,
                      errorCode: snapshot.run?.errorCode,
                      projectMatchesSession: sessions.some(
                        (session) => session.projectId === snapshot.projectId,
                      ),
                      sessionMatchesCheckpoint: sessions.some(
                        (session) => session.sessionId === snapshot.conversationId,
                      ),
                    },
                  ];
            });
        });
        await test.info().attach('redacted-lifecycle-authority', {
          body: JSON.stringify(lifecycleAuthority),
          contentType: 'application/json',
        });
        await expect(report).toContainText(diagnostic);
        await expect(report).not.toContainText(
          /provider-body-redaction-sentinel|STUB-PROVIDER-FAULT|synthetic-local-test-key/iu,
        );
      } finally {
        await app?.close().catch(() => undefined);
        await stub?.stop().catch(() => undefined);
        rmSync(profile, { recursive: true, force: true });
      }
    });
  }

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

      await page.evaluate(() => {
        const card = document.querySelector('[aria-label="JOY Agent live proposal"]');
        if (!card) throw new Error('Missing proposal card');
        (window as unknown as { approvalTransitions: unknown[] }).approvalTransitions = [];
        const entries = (window as unknown as { approvalTransitions: unknown[] })
          .approvalTransitions;
        new MutationObserver(() => {
          if (card.getAttribute('data-agent-lifecycle-state') !== 'committing') return;
          const approve = card.querySelector('button.is-primary');
          entries.push({
            state: card.querySelector('.agent-decision')?.textContent?.trim(),
            title: approve?.getAttribute('title'),
            disabled: approve?.hasAttribute('disabled'),
          });
        }).observe(card, { subtree: true, attributes: true, childList: true, characterData: true });
      });
      await page
        .getByRole('button', { name: /Approve & apply/ })
        .last()
        .click();
      await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled({
        timeout: 30_000,
      });
      const transitions = await page.evaluate(
        () => (window as unknown as { approvalTransitions: unknown[] }).approvalTransitions,
      );
      expect(transitions.length).toBeGreaterThan(0);
      for (const transition of transitions) {
        expect(transition).toEqual({
          state: 'applying approved edit',
          title: null,
          disabled: true,
        });
      }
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
      const selector = page.getByLabel('Project session');
      const originalSession = await selector.inputValue();
      await page.getByRole('button', { name: 'New session', exact: true }).click();
      await expect(selector).not.toHaveValue(originalSession);
      await selector.selectOption(originalSession);
      const historicalReceipt = page.getByRole('region', { name: 'Committed Joy Code edit' });
      await expect(historicalReceipt).toContainText('Previously applied edit');
      await expect(historicalReceipt.getByRole('button')).toHaveCount(0);
      await page.reload();
      await openJoyCode(page);
      await expect(page.getByRole('region', { name: 'Committed Joy Code edit' })).toContainText(
        'Previously applied edit',
        { timeout: 30_000 },
      );
      await expect(
        page.getByRole('region', { name: 'Committed Joy Code edit' }).getByRole('button'),
      ).toHaveCount(0);
    } finally {
      await app?.close().catch(() => undefined);
      await stub?.stop().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('invalidates a prepared native approval when timeline permission changes and requires a fresh preview', async () => {
    test.setTimeout(240_000);
    const { DatabaseSync } = await import('node:sqlite');
    const profile = mkdtempSync(join(tmpdir(), 'joy-native-policy-revocation-'));
    const policyNotice =
      'Joy Code settings changed. The previous preview was discarded. No edits were applied. Send a new request to prepare another preview.';
    let stub: LocalStub | undefined;
    let app: ElectronApplication | undefined;
    let recorder: Server | undefined;
    let receivedRequestCount = 0;
    let requestsBeforeRevocation: number | undefined;
    let readFinalEditState: (() => unknown) | undefined;
    let phase = 'setup';
    let completed = false;
    const forwardingFailures: string[] = [];
    const checkpoints: Record<string, unknown>[] = [];
    try {
      stub = await startLocalStub(profile);
      const upstream = new URL(stub.baseUrl);
      expect(upstream.protocol).toBe('http:');
      expect(upstream.hostname).toBe('127.0.0.1');
      // Observe all HTTP arrivals while forwarding to the proven stock fixture.
      // The actual packaged provider broker, Worker and streaming protocol stay intact.
      const observer = createServer((request, response) => {
        receivedRequestCount += 1;
        const forwarded = forwardHttpRequest(
          {
            hostname: '127.0.0.1',
            port: Number(upstream.port),
            method: request.method,
            path: request.url ?? '/',
            headers: request.headers,
          },
          (reply) => {
            response.writeHead(reply.statusCode ?? 502, reply.headers);
            reply.pipe(response);
          },
        );
        forwarded.on('error', () => {
          forwardingFailures.push('The owned loopback request could not be forwarded.');
          if (!response.headersSent) response.writeHead(502);
          response.end();
        });
        request.pipe(forwarded);
      });
      recorder = observer;
      await new Promise<void>((resolveReady, rejectReady) => {
        observer.once('error', rejectReady);
        observer.listen(0, '127.0.0.1', () => {
          observer.removeListener('error', rejectReady);
          resolveReady();
        });
      });
      const address = observer.address();
      if (address === null || typeof address === 'string')
        throw new Error('The request observer did not bind to an owned loopback port.');
      const observedBaseUrl = 'http://127.0.0.1:' + address.port + '/v1';

      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createProject(page, 'JoyNativePolicy' + Date.now());
      const projectId = await page.evaluate(() => {
        const active = JSON.parse(
          localStorage.getItem('joy-media.active-project.v1') ?? 'null',
        ) as { projectId?: unknown } | null;
        if (typeof active?.projectId !== 'string') throw new Error('Missing native project ID');
        return active.projectId;
      });
      const readHead = () =>
        page.evaluate(
          async (id) =>
            window.joyDesktop!.invoke('desktop.media.project.head.get', {
              version: 1,
              projectId: id,
            }) as Promise<NativeHead>,
          projectId,
        );
      await expect.poll(async () => (await readHead()).kind).toBe('found');
      // This independent reader compares only edit state. Conversation and
      // refusal history may legitimately persist outside these project tables.
      const readEditState = () => {
        const db = new DatabaseSync(join(profile, 'joy-media.sqlite3'), { readOnly: true });
        try {
          const head = db
            .prepare('SELECT revision, bundle_json FROM project_heads WHERE project_id = ?')
            .get(projectId);
          if (typeof head?.['revision'] !== 'string' || typeof head['bundle_json'] !== 'string')
            throw new Error('Missing durable native head');
          const receipts = db
            .prepare(
              'SELECT * FROM project_head_receipts WHERE project_id = ? ORDER BY request_key_digest',
            )
            .all(projectId);
          const undo = db
            .prepare('SELECT * FROM project_head_undo WHERE project_id = ?')
            .all(projectId);
          expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
          return { head, receipts, undo };
        } finally {
          db.close();
        }
      };
      readFinalEditState = readEditState;
      const before = readEditState();
      const beforeHead = await readHead();
      expect(beforeHead.bundle?.visual.pluginData?.[CAPTION_BURN_IN_KEY]).not.toBe(true);
      const checkpoint = async (label: string) => {
        expect(forwardingFailures).toEqual([]);
        if (requestsBeforeRevocation !== undefined)
          expect(receivedRequestCount).toBe(requestsBeforeRevocation);
        const state = readEditState();
        expect(state).toEqual(before);
        expect(await readHead()).toEqual(beforeHead);
        checkpoints.push({ label, receivedRequestCount, editState: state });
      };
      const setTimelineWrite = async (allowed: boolean) => {
        await page.locator('.app-menu-trigger').filter({ hasText: 'Joy Code' }).click();
        await page.getByRole('menuitem', { name: 'Joy Code Settings…', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Joy Code Settings' });
        await dialog.getByRole('button', { name: 'Tools and permissions', exact: true }).click();
        const permissions = dialog.getByRole('button', { name: /What Joy Code may change/ });
        if ((await permissions.getAttribute('aria-expanded')) !== 'true') await permissions.click();
        const timelineWrite = dialog.getByRole('checkbox', {
          name: 'Change the timeline',
          exact: true,
        });
        await expect(timelineWrite).toBeChecked({ checked: !allowed });
        await timelineWrite.setChecked(allowed);
        await expect(timelineWrite).toBeChecked({ checked: allowed });
        await expect
          .poll(() =>
            page.evaluate(() => {
              const policy: unknown = JSON.parse(
                localStorage.getItem('joy-media.agent-policy.v2') ?? 'null',
              );
              return typeof policy === 'object' &&
                policy !== null &&
                'allowedCapabilities' in policy &&
                Array.isArray(policy.allowedCapabilities)
                ? policy.allowedCapabilities.includes('timeline.write')
                : undefined;
            }),
          )
          .toBe(allowed);
        await dialog.getByRole('button', { name: 'Done' }).click();
      };

      await openJoyCode(page);
      await configureLocalModel(page, observedBaseUrl);
      const composer = page.getByLabel('Message Joy Code');
      const proposal = page.getByRole('region', { name: 'JOY Agent live proposal' });
      const approve = page.getByRole('button', { name: /Approve & apply/ });
      await composer.fill('STUB-PLAN BEFORE-POLICY-REVOCATION enable captions burn-in.');
      await composer.press('Enter');
      await expect(approve).toBeEnabled({ timeout: 30_000 });
      await expect(proposal).toHaveAttribute('data-agent-preview-ready', 'true');
      await expect(proposal).toHaveAttribute('data-agent-lifecycle-state', 'awaiting-approval');
      requestsBeforeRevocation = receivedRequestCount;
      await checkpoint('ready-before-policy-revocation');

      await setTimelineWrite(false);
      phase = 'permission-revoked-awaiting-automatic-invalidation';
      await checkpoint('persisted-permission-revoked');
      // Intended red on the old candidate: policy revocation must invalidate
      // the old preview without requiring the owner to click stale Apply.
      await expect(
        proposal,
        'Changing persisted timeline.write must immediately discard the prepared native preview.',
      ).toHaveCount(0);
      await expect(approve).toHaveCount(0);
      await expect(page.locator('[data-agent-preview="true"]')).toHaveCount(0);
      await expect(page.getByText(policyNotice, { exact: true })).toBeVisible();
      await expect(composer).toBeEditable();
      await checkpoint('automatically-invalidated-without-apply');
      for (let quietCheck = 1; quietCheck <= 4; quietCheck += 1) {
        await page.waitForTimeout(500);
        await expect(proposal).toHaveCount(0);
        await expect(approve).toHaveCount(0);
        await expect(page.locator('[data-agent-preview="true"]')).toHaveCount(0);
        await checkpoint('revoked-policy-live-check-' + quietCheck);
      }

      await setTimelineWrite(true);
      phase = 'permission-restored-without-old-authority';
      await expect(proposal).toHaveCount(0);
      await expect(approve).toHaveCount(0);
      await page.waitForTimeout(500);
      await expect(proposal).toHaveCount(0);
      await expect(approve).toHaveCount(0);
      await checkpoint('permission-restored-no-resurrected-approval');

      // Re-enabling permission never revives the discarded handle. A fresh
      // request and fresh explicit approval prove that the write slot is free.
      phase = 'fresh-request-positive-control';
      await composer.fill('STUB-PLAN FRESH-AFTER-POLICY-RESTORE enable captions burn-in.');
      await composer.press('Enter');
      await expect(approve).toBeEnabled({ timeout: 30_000 });
      await expect(proposal).toHaveAttribute('data-agent-preview-ready', 'true');
      await expect(proposal).toHaveAttribute('data-agent-lifecycle-state', 'awaiting-approval');
      expect(receivedRequestCount).toBeGreaterThan(requestsBeforeRevocation);
      expect(readEditState()).toEqual(before);
      checkpoints.push({
        label: 'fresh-preview-before-explicit-apply',
        receivedRequestCount,
        editState: readEditState(),
      });
      await approve.last().click();
      await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled({
        timeout: 30_000,
      });
      await expect.poll(() => readEditState().head['revision']).not.toBe(before.head['revision']);
      const applied = readEditState();
      expect(applied.receipts).toHaveLength(before.receipts.length + 1);
      expect(
        JSON.parse(String(applied.head['bundle_json'])).visual.pluginData[CAPTION_BURN_IN_KEY],
      ).toBe(true);
      await expect(proposal).toHaveCount(0);
      checkpoints.push({ label: 'fresh-explicit-apply', receivedRequestCount, editState: applied });

      phase = 'fresh-approval-undo';
      await page.getByRole('button', { name: 'Undo', exact: true }).click();
      await expect.poll(() => readEditState().head['bundle_json']).toBe(before.head['bundle_json']);
      const undone = readEditState();
      expect(undone.receipts).toHaveLength(applied.receipts.length + 1);
      checkpoints.push({ label: 'fresh-explicit-undo', receivedRequestCount, editState: undone });
      const requestsBeforeClose = receivedRequestCount;
      await app.close();
      app = undefined;
      expect(receivedRequestCount).toBe(requestsBeforeClose);
      expect(readEditState()).toEqual(undone);
      expect(forwardingFailures).toEqual([]);
      checkpoints.push({
        label: 'after-native-process-close',
        receivedRequestCount,
        editState: readEditState(),
      });
      phase = 'completed';
      completed = true;
    } finally {
      await app?.close().catch(() => undefined);
      if (recorder !== undefined) {
        const observer = recorder;
        observer.closeAllConnections();
        await new Promise<void>((resolveClosed) => observer.close(() => resolveClosed()));
      }
      await stub?.stop().catch(() => undefined);
      let finalEditState: unknown;
      let finalEditStateReadFailed = false;
      try {
        finalEditState = readFinalEditState?.();
      } catch {
        // A diagnostic read must not replace the primary regression failure.
        finalEditStateReadFailed = true;
      }
      await test.info().attach('native-policy-revocation-evidence', {
        body: JSON.stringify(
          {
            phase,
            requestsBeforeRevocation,
            receivedRequestCount,
            forwardingFailures,
            checkpoints,
            finalEditState,
            finalEditStateReadFailed,
            ...(completed ? {} : { preservedSyntheticProfile: profile }),
          },
          null,
          2,
        ),
        contentType: 'application/json',
      });
      if (completed) rmSync(profile, { recursive: true, force: true });
    }
  });

  test('cancels one pending model response and does not resume it or reveal a stale proposal after restart', async () => {
    test.setTimeout(180_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-native-cancel-restart-'));
    let stub: LocalStub | undefined;
    let app: ElectronApplication | undefined;
    try {
      const marker = 'STUB-CANCEL-PENDING';
      stub = await startLocalStub(
        profile,
        {
          marker,
          delayMs: 5_000,
          toolCalls: [
            {
              id: 'call-delayed-context',
              type: 'function',
              function: {
                name: 'read_project_context',
                arguments: JSON.stringify({ domain: 'overview', pageSize: 1 }),
              },
            },
          ],
        },
        [
          {
            id: 'approved-3d-scene',
            dependsOn: [],
            kind: 'scene.placePreset',
            presetId: 'stylized-character',
            targetTrack: 'new-visual-track',
            startUs: 5_000_000,
            durationUs: 4_000_000,
            camera: 'full-body-three-quarter',
          },
        ],
      );
      app = await launchIsolatedFolderProjectEditor(profile);
      let page = await openEditorPage(app);
      const projectTitle = `JoyCancelRestart${Date.now()}`;
      await createProject(page, projectTitle);
      await openPanel(page, 'Text');
      await page.getByRole('button', { name: 'Add Clean Title', exact: true }).click();
      const titleContent = 'JOY Media · می‌سازیم';
      await page.getByRole('textbox', { name: 'Text content' }).fill(titleContent);
      await openJoyCode(page);
      await configureLocalModel(page, stub.baseUrl);

      const projectId = await page.evaluate(() => {
        const active = JSON.parse(
          window.localStorage.getItem('joy-media.active-project.v1') ?? 'null',
        ) as { projectId?: unknown } | null;
        return typeof active?.projectId === 'string' ? active.projectId : undefined;
      });
      expect(projectId).toBeTruthy();
      const { DatabaseSync } = await import('node:sqlite');
      const catalog = new DatabaseSync(join(profile, 'joy-media.sqlite3'), { readOnly: true });
      try {
        const row = catalog
          .prepare('SELECT folder_root FROM project_folder_catalog WHERE project_id = ?')
          .get(projectId ?? '');
        expect(typeof row?.folder_root).toBe('string');
        const folder = normalize(String(row?.folder_root));
        expect(dirname(folder)).toBe(join(profile, 'projects'));
        expect(folder.endsWith('.joyproj')).toBe(true);
        expect(existsSync(join(folder, 'project.sqlite'))).toBe(true);
      } finally {
        catalog.close();
      }
      const readHead = () =>
        page.evaluate(
          async (id) =>
            window.joyDesktop!.invoke('desktop.media.project.head.get', {
              version: 1,
              projectId: id,
            }) as Promise<NativeHead>,
          projectId,
        );
      await expect.poll(async () => (await readHead()).kind).toBe('found');
      await expect
        .poll(async () => JSON.stringify((await readHead()).bundle))
        .toContain(titleContent);
      const titleClipId = await page
        .locator('.timeline-clip[data-element-kind="text"]')
        .getAttribute('data-clip-id');
      expect(titleClipId).toBeTruthy();
      const titleClip = () => page.locator(`.timeline-clip[data-clip-id="${titleClipId}"]`);
      await expect(titleClip()).toBeVisible();
      const composer = page.getByLabel('Message Joy Code');
      await composer.fill('STUB-PLAN Add a four-second stylized character scene at 5 seconds.');
      await composer.press('Enter');
      await page.getByRole('button', { name: /Approve & apply/ }).click();
      await expect
        .poll(async () => JSON.stringify((await readHead()).bundle))
        .toContain('preset-stylized-character');
      await expect(titleClip()).toBeVisible();
      await titleClip().click();
      await expect(titleClip()).toHaveAttribute('aria-pressed', 'true');
      const timecode = page.getByRole('textbox', { name: 'Timecode' });
      await timecode.fill('00:00:06:00');
      await timecode.press('Enter');
      await expect(timecode).toHaveValue('00:00:06:00');
      await expect(titleClip()).toHaveAttribute('aria-pressed', 'true');
      const before = await readHead();
      const requestLog = join(profile, 'stub-requests.jsonl');
      const countPosts = () =>
        readFileSync(requestLog, 'utf8')
          .split(/\r?\n/u)
          .filter((line) => line.includes('"method":"POST"')).length;
      const priorRequests = countPosts();
      await composer.fill(
        `${marker} Search stock videos for ocean waves and import one to the timeline.`,
      );
      await composer.press('Enter');
      await expect.poll(() => countPosts()).toBe(priorRequests + 1);
      const stop = page.getByRole('button', { name: 'Stop Joy Code inspecting' });
      await expect(stop).toBeVisible();
      await stop.click();
      await expect(page.getByText('JOY run cancelled.', { exact: true })).toBeVisible();
      await expect(titleClip()).toBeVisible();
      await expect(page.getByRole('button', { name: /Approve & apply/ })).toHaveCount(0);
      expect(await readHead()).toEqual(before);

      // Let the scripted response reach its release point while the cancelled app is still alive.
      await page.waitForTimeout(6_000);
      await expect(page.getByRole('button', { name: /Approve & apply/ })).toHaveCount(0);
      expect(countPosts()).toBe(priorRequests + 1);
      expect(await readHead()).toEqual(before);

      await app.close();
      app = await launchIsolatedFolderProjectEditor(profile);
      page = await openEditorPage(app, true);
      await openJoyCode(page);
      await expect(titleClip()).toBeVisible();
      await expect(page.getByLabel('Message Joy Code')).toBeVisible();
      await page.waitForTimeout(6_000);
      await expect(page.getByRole('button', { name: /Approve & apply/ })).toHaveCount(0);
      expect(countPosts()).toBe(priorRequests + 1);
      expect(await readHead()).toEqual(before);
    } finally {
      await app?.close().catch(() => undefined);
      await stub?.stop().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('recovers an unapproved prepared edit after the packaged renderer crashes without replaying it', async () => {
    test.setTimeout(240_000);
    const { DatabaseSync } = await import('node:sqlite');
    const { chromium } = await import('@playwright/test');
    const profile = mkdtempSync(join(tmpdir(), 'joy-native-renderer-crash-'));
    let stub: LocalStub | undefined;
    let app: ElectronApplication | undefined;
    let recoveryBrowser: Awaited<ReturnType<typeof chromium.connectOverCDP>> | undefined;
    const attachJson = (name: string, value: unknown) =>
      test.info().attach(name, {
        body: JSON.stringify(value, null, 2),
        contentType: 'application/json',
      });
    try {
      stub = await startLocalStub(profile);
      app = await launchPackagedEditor(profile);
      let page = await openEditorPage(app);
      await createProject(page, 'JoyRendererCrash' + Date.now());
      const projectId = await page.evaluate(() => {
        const active = JSON.parse(
          localStorage.getItem('joy-media.active-project.v1') ?? 'null',
        ) as { projectId?: unknown } | null;
        if (typeof active?.projectId !== 'string') throw new Error('Missing native project ID');
        return active.projectId;
      });
      const readHead = () =>
        page.evaluate(
          async (id) =>
            window.joyDesktop!.invoke('desktop.media.project.head.get', {
              version: 1,
              projectId: id,
            }) as Promise<NativeHead>,
          projectId,
        );
      await expect.poll(async () => (await readHead()).kind).toBe('found');
      // This reader lives in the test process, independently of the renderer.
      // Session history may persist while preparing: compare only edit state.
      const readEditState = () => {
        const db = new DatabaseSync(join(profile, 'joy-media.sqlite3'), { readOnly: true });
        try {
          const head = db
            .prepare('SELECT revision, bundle_json FROM project_heads WHERE project_id = ?')
            .get(projectId);
          if (typeof head?.['revision'] !== 'string' || typeof head['bundle_json'] !== 'string')
            throw new Error('Missing durable native head');
          const receipts = db
            .prepare(
              'SELECT * FROM project_head_receipts WHERE project_id = ? ORDER BY request_key_digest',
            )
            .all(projectId);
          const undo = db
            .prepare('SELECT * FROM project_head_undo WHERE project_id = ?')
            .all(projectId);
          expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
          return { head, receipts, undo };
        } finally {
          db.close();
        }
      };
      const before = readEditState();
      await attachJson('renderer-crash-before-edit-state', before);
      await openJoyCode(page);
      await configureLocalModel(page, stub.baseUrl);
      const firstPrompt = 'STUB-PLAN PREPARED-BEFORE-CRASH enable captions burn-in.';
      await page.getByLabel('Message Joy Code').fill(firstPrompt);
      await page.getByLabel('Message Joy Code').press('Enter');
      await expect(page.getByRole('button', { name: /Approve & apply/ })).toBeEnabled({
        timeout: 30_000,
      });
      const proposal = page.getByRole('region', { name: 'JOY Agent live proposal' });
      await expect(proposal).toHaveAttribute('data-agent-preview-ready', 'true');
      await expect(proposal).toHaveAttribute('data-agent-lifecycle-state', 'awaiting-approval');
      expect(readEditState()).toEqual(before);
      const sessionId = await page.getByLabel('Project session').inputValue();
      const requestLog = join(profile, 'stub-requests.jsonl');
      const countPosts = () =>
        readFileSync(requestLog, 'utf8')
          .split(/\r?\n/u)
          .filter((line) => line.includes('"method":"POST"')).length;
      const requestsAtCrash = countPosts();
      await attachJson('renderer-crash-prepared', {
        projectId,
        sessionId,
        requestsAtCrash,
        editState: readEditState(),
      });

      const launcherPid = app.process().pid;
      const mainPid = await app.evaluate(() => process.pid);
      expect(mainPid).toBeGreaterThan(0);
      await attachJson('renderer-crash-process-identity', { launcherPid, mainPid });
      const crash = await app.evaluate(async ({ BrowserWindow }) => {
        const windows = BrowserWindow.getAllWindows();
        if (windows.length !== 1) throw new Error('Renderer fault requires one owned window');
        const contents = windows[0]!.webContents;
        if (!contents.getURL().startsWith('joy-media-app://renderer/'))
          throw new Error('Renderer fault refused outside the packaged editor');
        const rendererPid = contents.getOSProcessId();
        if (rendererPid <= 0 || rendererPid === process.pid)
          throw new Error('Renderer process identity is invalid');
        const webContentsId = contents.id;
        return new Promise<{
          mainPid: number;
          rendererPid: number;
          webContentsId: number;
          reason: string;
          exitCode: number;
        }>((resolveCrash, rejectCrash) => {
          const timer = setTimeout(
            () => rejectCrash(new Error('No render-process-gone event after injected crash')),
            15_000,
          );
          contents.once('render-process-gone', (_event, details) => {
            clearTimeout(timer);
            resolveCrash({
              mainPid: process.pid,
              rendererPid,
              webContentsId,
              reason: details.reason,
              exitCode: details.exitCode,
            });
          });
          contents.forcefullyCrashRenderer();
        });
      });
      await attachJson('renderer-crash-observed', crash);
      expect(crash.mainPid).toBe(mainPid);
      expect(['killed', 'crashed']).toContain(crash.reason);
      expect(readEditState()).toEqual(before);
      expect(countPosts()).toBe(requestsAtCrash);

      // Keep native preparation authority in the same main process while the
      // crashed renderer is replaced; quitting the whole app cannot prove this.
      const recovered = await app.evaluate(async ({ BrowserWindow }, webContentsId) => {
        const windows = BrowserWindow.getAllWindows();
        if (windows.length !== 1) throw new Error('Renderer recovery requires one owned window');
        const contents = windows[0]!.webContents;
        if (contents.id !== webContentsId)
          throw new Error('Renderer recovery lost the owned webContents');
        return new Promise<{
          mainPid: number;
          rendererPid: number;
          webContentsId: number;
          url: string;
        }>((resolveRecovery, rejectRecovery) => {
          const timer = setTimeout(
            () => rejectRecovery(new Error('No did-finish-load event after renderer recovery')),
            30_000,
          );
          contents.once('did-finish-load', () => {
            clearTimeout(timer);
            resolveRecovery({
              mainPid: process.pid,
              rendererPid: contents.getOSProcessId(),
              webContentsId: contents.id,
              url: contents.getURL(),
            });
          });
          contents.reload();
        });
      }, crash.webContentsId);
      expect(recovered.mainPid).toBe(crash.mainPid);
      expect(recovered.webContentsId).toBe(crash.webContentsId);
      expect(recovered.rendererPid).toBeGreaterThan(0);
      expect(recovered.rendererPid).not.toBe(crash.rendererPid);
      expect(recovered.url).toMatch(/^joy-media-app:\/\/renderer\//u);
      const nativeDocument = await app.evaluate(async ({ webContents }, webContentsId) => {
        const contents = webContents.fromId(webContentsId);
        if (contents === undefined || contents.isDestroyed())
          throw new Error('Recovered webContents is unavailable for native diagnostics');
        return {
          mainPid: process.pid,
          rendererPid: contents.getOSProcessId(),
          webContentsId: contents.id,
          document: await contents.executeJavaScript(`({
            url: location.href,
            title: document.title,
            readyState: document.readyState,
            bodyText: document.body?.innerText.slice(0, 6000) ?? ''
          })`),
        };
      }, crash.webContentsId);
      await attachJson('renderer-crash-native-reload-document', nativeDocument);

      // Playwright permanently disposes a Page when it crashes. Reattach its
      // automation connection to the same live native window after recovery.
      const [portLine, socketPath] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8')
        .trim()
        .split(/\r?\n/u);
      const debugPort = Number(portLine);
      if (
        !/^\d{1,5}$/u.test(portLine ?? '') ||
        debugPort < 1 ||
        debugPort > 65_535 ||
        !/^\/devtools\/browser\/[a-f\d-]+$/iu.test(socketPath ?? '')
      )
        throw new Error('Invalid debugging endpoint in the isolated profile');
      recoveryBrowser = await chromium.connectOverCDP(`ws://127.0.0.1:${debugPort}${socketPath}`, {
        timeout: 15_000,
        isLocal: true,
        noDefaults: true,
      });
      const recoveredPages = recoveryBrowser.contexts().flatMap((context) => context.pages());
      expect(recoveredPages).toHaveLength(1);
      page = recoveredPages[0]!;
      const targetSession = await page.context().newCDPSession(page);
      const targetInfo = await targetSession.send('Target.getTargetInfo');
      await targetSession.detach();
      const reattached = await app.evaluate(({ webContents }, targetId) => {
        const contents = webContents.fromDevToolsTargetId(targetId);
        if (contents === undefined || contents.isDestroyed())
          throw new Error('Reattached automation target has no live native webContents');
        return {
          mainPid: process.pid,
          rendererPid: contents.getOSProcessId(),
          webContentsId: contents.id,
          url: contents.getURL(),
        };
      }, targetInfo.targetInfo.targetId);
      await attachJson('renderer-crash-cdp-reattachment', {
        ...reattached,
        targetId: targetInfo.targetInfo.targetId,
        debugPort,
      });
      expect(reattached).toEqual(recovered);
      await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      await openJoyCode(page);
      await expect(page.getByLabel('Project session')).toHaveValue(sessionId);
      await expect(page.getByLabel('Message Joy Code')).toBeVisible();
      await expect(page.getByRole('button', { name: /Approve & apply/ })).toHaveCount(0);
      await expect(page.locator('[data-agent-preview="true"]')).toHaveCount(0);
      await page.waitForTimeout(6_000);
      await expect(page.getByRole('button', { name: /Approve & apply/ })).toHaveCount(0);
      await expect(page.locator('[data-agent-preview="true"]')).toHaveCount(0);
      expect(countPosts()).toBe(requestsAtCrash);
      expect(readEditState()).toEqual(before);
      await attachJson('renderer-crash-recovered-in-place', {
        ...recovered,
        requestsAtCrash,
        requestsAfterRecovery: countPosts(),
        editState: readEditState(),
      });

      await recoveryBrowser.close();
      recoveryBrowser = undefined;
      expect(await app.evaluate(() => process.pid)).toBe(crash.mainPid);
      await app.close();
      app = undefined;
      expect(readEditState()).toEqual(before);

      app = await launchPackagedEditor(profile);
      page = await openEditorPage(app, true);
      await openJoyCode(page);
      await expect(page.getByLabel('Project session')).toHaveValue(sessionId);
      await expect(page.getByLabel('Message Joy Code')).toBeVisible();
      await expect(page.getByRole('button', { name: /Approve & apply/ })).toHaveCount(0);
      await expect(page.locator('[data-agent-preview="true"]')).toHaveCount(0);
      await page.waitForTimeout(6_000);
      await expect(page.getByRole('button', { name: /Approve & apply/ })).toHaveCount(0);
      await expect(page.locator('[data-agent-preview="true"]')).toHaveCount(0);
      expect(countPosts()).toBe(requestsAtCrash);
      expect(readEditState()).toEqual(before);
      const reopened = await app.evaluate(({ BrowserWindow }) => {
        const windows = BrowserWindow.getAllWindows();
        if (windows.length !== 1) throw new Error('Unexpected reopened window count');
        return {
          mainPid: process.pid,
          rendererPid: windows[0]!.webContents.getOSProcessId(),
          url: windows[0]!.webContents.getURL(),
        };
      });
      expect(reopened.rendererPid).toBeGreaterThan(0);
      expect(reopened.rendererPid).not.toBe(crash.rendererPid);
      await attachJson('renderer-crash-reopened', {
        ...reopened,
        requestsAtCrash,
        requestsAfterRestart: countPosts(),
        editState: readEditState(),
      });

      // Custom endpoint acknowledgement belongs to the renderer session. Only
      // restore it after proving that recovery did not replay the prepared edit.
      await expect(
        page.getByRole('heading', { name: 'No model connected', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Connect a model', exact: true }),
      ).toBeEnabled();
      await configureLocalModel(page, stub.baseUrl);
      const requestsAfterReconnect = countPosts();
      expect(requestsAfterReconnect).toBeGreaterThan(requestsAtCrash);
      expect(readEditState()).toEqual(before);
      await expect(page.getByRole('button', { name: /Approve & apply/ })).toHaveCount(0);
      await expect(page.locator('[data-agent-preview="true"]')).toHaveCount(0);
      await attachJson('renderer-crash-explicit-reconnection', {
        sessionId,
        requestsAtCrash,
        requestsAfterReconnect,
        editState: readEditState(),
      });

      // Only a new, explicitly submitted request can create fresh approval
      // authority. The abandoned preview itself is never resumed or applied.
      await page
        .getByLabel('Message Joy Code')
        .fill('STUB-PLAN FRESH-AFTER-CRASH enable captions burn-in.');
      await page.getByLabel('Message Joy Code').press('Enter');
      await expect(page.getByRole('button', { name: /Approve & apply/ })).toBeEnabled({
        timeout: 30_000,
      });
      expect(countPosts()).toBeGreaterThan(requestsAfterReconnect);
      expect(readEditState()).toEqual(before);
      await page
        .getByRole('button', { name: /Approve & apply/ })
        .last()
        .click();
      await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled({
        timeout: 30_000,
      });
      await expect.poll(() => readEditState().head['revision']).not.toBe(before.head['revision']);
      const applied = readEditState();
      expect(applied.receipts).toHaveLength(before.receipts.length + 1);
      expect(
        JSON.parse(String(applied.head['bundle_json'])).visual.pluginData[CAPTION_BURN_IN_KEY],
      ).toBe(true);
      await attachJson('renderer-crash-fresh-approval', applied);
      await page.getByRole('button', { name: 'Undo', exact: true }).click();
      await expect.poll(() => readEditState().head['bundle_json']).toBe(before.head['bundle_json']);
      const undone = readEditState();
      expect(undone.receipts).toHaveLength(applied.receipts.length + 1);
      await attachJson('renderer-crash-fresh-undo', undone);
    } finally {
      await recoveryBrowser?.close().catch(() => undefined);
      await app?.close().catch(() => undefined);
      await stub?.stop().catch(() => undefined);
      const requestLog = join(profile, 'stub-requests.jsonl');
      if (existsSync(requestLog))
        await test.info().attach('renderer-crash-loopback-requests', {
          body: readFileSync(requestLog),
          contentType: 'application/x-ndjson',
        });
      rmSync(profile, { recursive: true, force: true });
    }
  });
});
