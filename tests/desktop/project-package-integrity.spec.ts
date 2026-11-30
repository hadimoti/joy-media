import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openPanel } from '../e2e/wp29-r5-harness.js';

import { packagedUserHome, verifyPackagedLibraryRoot } from './support/packaged-profile.js';

const desktopRoot = resolve('apps/desktop');
const unpackedPackage = resolve(desktopRoot, 'dist/joy-media-unpacked');
const fixtureDirectory = resolve('packages/test-fixtures/media');
const apiBaseUrl = `http://127.0.0.1:${process.env.JOY_MEDIA_E2E_API_PORT ?? '4174'}`;
const desktopRequire = createRequire(resolve(desktopRoot, 'package.json'));
const electronExecutable = desktopRequire('electron') as string;
const installedExecutable = process.env.JOY_MEDIA_TEST_EXECUTABLE;

interface PortableMediaEntry {
  readonly status?: string;
  readonly dataBase64?: string;
  readonly missingReason?: string;
  readonly asset?: { readonly id?: string; readonly displayName?: string };
}

interface PortablePackage {
  readonly format?: string;
  readonly source?: { readonly id?: string; readonly title?: string };
  readonly media?: readonly PortableMediaEntry[];
  readonly documents?: {
    readonly timeline?: unknown;
    readonly visual?: unknown;
    readonly graph?: unknown;
    readonly artifacts?: unknown;
    readonly lookInstances?: unknown;
  };
}

// Launch helper copied from fresh-profile.spec.ts. Importing that spec would
// register its unrelated acceptance test as well.
async function launchPackagedEditor(profile: string): Promise<ElectronApplication> {
  if (!installedExecutable && !existsSync(join(unpackedPackage, 'package.json'))) {
    throw new Error('Missing unpacked desktop package. Run package:unpacked before this test.');
  }
  for (const name of ['downloads', 'temp', 'appdata', 'localappdata']) {
    mkdirSync(join(profile, name), { recursive: true });
  }
  const application = await electron.launch({
    executablePath: installedExecutable ?? electronExecutable,
    cwd: process.env.JOY_MEDIA_TEST_WORKING_DIRECTORY ?? unpackedPackage,
    args: [
      ...(installedExecutable ? [] : ['.']),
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

async function openEditorPage(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  expect(page.url()).toMatch(/^joy-media-app:\/\/renderer\//u);
  expect(
    await page.evaluate(
      () => (window as unknown as Record<string, unknown>).__JOY_MEDIA_API_BASE__,
    ),
  ).toBe(apiBaseUrl);
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
  return page;
}

function waitForPackagedDownload(app: ElectronApplication, filename: string): Promise<void> {
  return app.evaluate(
    ({ session }, expectedFilename) =>
      new Promise<void>((resolveDownload, rejectDownload) => {
        const downloads = session.defaultSession;
        const timeout = setTimeout(() => {
          downloads.removeListener('will-download', onWillDownload);
          rejectDownload(new Error(`Timed out waiting for packaged download ${expectedFilename}.`));
        }, 30_000);
        const onWillDownload = (_event: Electron.Event, item: Electron.DownloadItem): void => {
          if (item.getFilename() !== expectedFilename) return;
          item.once('done', (_doneEvent, state) => {
            clearTimeout(timeout);
            downloads.removeListener('will-download', onWillDownload);
            if (state === 'completed') resolveDownload();
            else
              rejectDownload(
                new Error(`Packaged download ${expectedFilename} ended in state ${state}.`),
              );
          });
        };
        downloads.on('will-download', onWillDownload);
      }),
    filename,
  );
}

function isInside(parent: string, child: string): boolean {
  const fromParent = relative(resolve(parent), resolve(child));
  return fromParent === '' || (!fromParent.startsWith('..') && !isAbsolute(fromParent));
}

async function libraryProjectCount(page: Page): Promise<number> {
  const tab = page.getByRole('button', { name: /^Projects \(\d+\)$/ });
  await expect(tab).toBeVisible();
  const match = /^Projects \((\d+)\)$/u.exec((await tab.getAttribute('aria-label')) ?? '');
  if (match?.[1] === undefined) throw new Error('Project library did not show a project count.');
  return Number(match[1]);
}

async function createHostProject(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByPlaceholder('Project name').fill(title);
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
}

async function activeCatalogId(page: Page): Promise<string> {
  return page.evaluate(() => {
    const raw = localStorage.getItem('joy-media.active-project.v1');
    if (raw === null) throw new Error('Fixture project has no active catalog ID');
    return (JSON.parse(raw) as { projectId: string }).projectId;
  });
}

async function createPackagedVideoProject(
  page: Page,
  projectTitle: string,
  mediaName: string,
): Promise<void> {
  await createHostProject(page, projectTitle);
  await placePackagedVideo(page, mediaName);
}

async function placePackagedVideo(page: Page, mediaName: string): Promise<void> {
  await placePackagedMedia(
    page,
    mediaName,
    'video/mp4',
    readFileSync(join(fixtureDirectory, 'video.mp4')),
  );
}

async function placePackagedMedia(
  page: Page,
  mediaName: string,
  mimeType: string,
  buffer: Buffer,
): Promise<void> {
  await openPanel(page, 'Assets');
  const importDialog = page.getByRole('dialog', { name: 'Import media' });
  await page.getByRole('button', { name: 'Import media' }).first().click();
  await importDialog.locator('input[type="file"][aria-label="Media file"]').setInputFiles({
    name: mediaName,
    mimeType,
    buffer,
  });
  await expect(importDialog.getByText(mediaName, { exact: true })).toBeVisible();
  await importDialog.getByRole('button', { name: 'Confirm import' }).click();
  const assetCard = page.locator('.asset-card', { hasText: mediaName }).first();
  await expect(assetCard).toBeVisible();
  await assetCard.getByRole('button', { name: `Add ${mediaName} to timeline` }).click();
  await expect(
    page.locator(`.timeline-clip[aria-label^="${mediaName.replace(/\.[^.]+$/u, '')},"]`).first(),
  ).toBeVisible();
}

async function exportEditableProject(
  app: ElectronApplication,
  page: Page,
  profile: string,
  projectTitle: string,
): Promise<string> {
  const packageFilename = `${projectTitle}.joyproject.json`;
  const packagePath = join(profile, 'downloads', packageFilename);
  const downloadFinished = waitForPackagedDownload(app, packageFilename);
  const exportedNotice = page
    .getByRole('alert')
    .filter({ hasText: 'Editable project package downloaded with all media.' });
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Export Editable Project…', exact: true }).click();
  await Promise.all([downloadFinished, expect(exportedNotice).toBeVisible()]);
  await expect.poll(() => existsSync(packagePath)).toBe(true);
  return packagePath;
}

async function importEditableProject(page: Page, packagePath: string): Promise<void> {
  await page.getByRole('button', { name: 'File', exact: true }).click();
  const fileChooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Import Editable Project…', exact: true }).click();
  await (await fileChooser).setFiles(packagePath);
}

async function catalogTitleCount(page: Page, title: string): Promise<number> {
  const titles = await page.evaluate(() => {
    // The catalog lives in the editor origin's localStorage (App.tsx guards it); the old
    // joyDesktop.projectStorage bridge no longer exists.
    const raw = window.localStorage.getItem('joy-media.project-catalog.v1');
    if (raw == null) return [] as string[];
    const parsed = JSON.parse(raw) as {
      projects?: Record<string, { title?: string; trashedAt?: string }>;
    };
    return Object.values(parsed.projects ?? {})
      .filter((entry) => entry.trashedAt === undefined && typeof entry.title === 'string')
      .map((entry) => entry.title ?? '');
  });
  return titles.filter((entry) => entry === title).length;
}

// The editor shows no project name outside the Projects library, so "this project is
// open" is read from the stored catalog plus content only the imported project has.
async function expectProjectStored(page: Page, title: string): Promise<void> {
  await expect.poll(() => catalogTitleCount(page, title)).toBe(1);
}

async function expectRestoredProject(
  page: Page,
  projectTitle: string,
  mediaName: string,
): Promise<void> {
  await expectProjectStored(page, projectTitle);
  await expect(
    page.locator(`.timeline-clip[aria-label^="${mediaName.replace(/\.mp4$/, '')},"]`),
  ).toHaveCount(1);
}

function readPackage(packagePath: string): PortablePackage {
  return JSON.parse(readFileSync(packagePath, 'utf8')) as PortablePackage;
}

async function invokeProjectHead(
  page: Page,
  action: 'get' | 'put' | 'commit-approved' | 'receipt' | 'retire-approved',
  payload: object,
): Promise<unknown> {
  return invokeDesktopChannel(page, `desktop.media.project.head.${action}`, payload);
}

async function invokeDesktopChannel(
  page: Page,
  channel: string,
  payload: object,
): Promise<unknown> {
  return page.evaluate(
    ({ channel, payload }) => {
      const bridge = (
        window as unknown as {
          joyDesktop: { invoke(channel: string, payload: object): Promise<unknown> };
        }
      ).joyDesktop;
      return bridge.invoke(channel, payload);
    },
    { channel, payload },
  );
}

function commitHeadInSeparateProcess(
  profile: string,
  request: object,
): { resultingRevision: string } {
  const storeModule = pathToFileURL(resolve('packages/project-persistence/dist/desktop.js')).href;
  const program = `
    import { readFileSync } from 'node:fs';
    const { SqliteProjectHeadStore } = await import(process.argv[1]);
    const store = new SqliteProjectHeadStore(process.argv[2]);
    try {
      const request = JSON.parse(readFileSync(0, 'utf8'));
      console.log(JSON.stringify(store.commit(request)));
    } finally {
      store.close();
    }
  `;
  return JSON.parse(
    execFileSync(
      process.execPath,
      ['--input-type=module', '--eval', program, storeModule, join(profile, 'joy-media.sqlite3')],
      {
        input: JSON.stringify(request),
        encoding: 'utf8',
        timeout: 12_000,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    ),
  ) as { resultingRevision: string };
}

function readSavedHeadFromCli(profile: string, projectId: string): unknown {
  return runFixtureCli(profile, ['project', 'open', projectId]);
}

function runFixtureCli(profile: string, args: readonly string[], standalone = false): unknown {
  const output = execFileSync(
    process.execPath,
    [
      resolve(standalone ? 'apps/cli/dist/joy-media-bundle.mjs' : 'apps/cli/bin/joy-media.mjs'),
      ...args,
      '--sqlite-path',
      join(profile, 'joy-media.sqlite3'),
      '--json',
    ],
    {
      encoding: 'utf8',
      env: {
        ...packagedUserHome(profile),
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
        JOY_MEDIA_HOME: profile,
        TEMP: join(profile, 'temp'),
        TMP: join(profile, 'temp'),
      },
      timeout: 20_000,
      windowsHide: true,
    },
  );
  return JSON.parse(output);
}

function runPackagedMachineCli(
  profile: string,
  args: readonly string[],
  timeout = 20_000,
): unknown {
  const packageRoot = installedExecutable === undefined ? undefined : dirname(installedExecutable);
  const systemRoot = process.env.SystemRoot;
  const output = execFileSync(
    packageRoot === undefined ? process.execPath : join(packageRoot, 'bin', 'joy-cli-node.exe'),
    [
      packageRoot === undefined
        ? resolve('apps/cli/dist/joy-media-bundle.mjs')
        : join(packageRoot, 'resources', 'app', 'cli', 'joy-media-bundle.mjs'),
      ...args,
      '--sqlite-path',
      join(profile, 'joy-media.sqlite3'),
      '--format=json',
    ],
    {
      encoding: 'utf8',
      env: {
        ...packagedUserHome(profile),
        SystemRoot: systemRoot,
        WINDIR: process.env.WINDIR,
        ...packagedUserHome(profile),
        PATH:
          systemRoot === undefined
            ? ''
            : [join(systemRoot, 'System32'), systemRoot].join(delimiter),
        JOY_MEDIA_HOME: profile,
        JOY_MEDIA_EDGE_URL: 'off',
        ...(packageRoot === undefined
          ? {
              JOY_MEDIA_TEST_RENDER_APP: unpackedPackage,
              JOY_MEDIA_TEST_RENDER_ELECTRON: electronExecutable,
            }
          : {}),
        TEMP: join(profile, 'temp'),
        TMP: join(profile, 'temp'),
      },
      timeout,
      windowsHide: true,
    },
  );
  const response = JSON.parse(output) as { schemaVersion: number; ok: boolean; result: unknown };
  expect(response).toMatchObject({ schemaVersion: 1, ok: true });
  return response.result;
}

test.describe('desktop.file-project-package', () => {
  test('plays library-only audio from the equalizer card and stops it when switching previews', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-library-audio-'));
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createHostProject(page, 'LibraryAudioFixture');
      await openPanel(page, 'Assets');
      const upload = async (name: string, original: string, mimeType: string) => {
        await page.getByRole('button', { name: 'Import media' }).first().click();
        const dialog = page.getByRole('dialog', { name: 'Import media' });
        await dialog.locator('input[type="file"][aria-label="Media file"]').setInputFiles({
          name,
          mimeType,
          buffer: readFileSync(join(fixtureDirectory, original)),
        });
        await expect(dialog.getByText(name, { exact: true })).toBeVisible();
        await dialog.getByRole('button', { name: 'Confirm import' }).click();
        await expect(dialog).toBeHidden();
        const card = page.locator('.asset-card', { hasText: name });
        await expect(card).toBeVisible();
        const assetId = await card.getAttribute('data-asset-id');
        if (assetId === null || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(assetId))
          throw new Error('Invalid audio fixture asset ID');
        await page.evaluate(async (id) => {
          try {
            const root = await navigator.storage.getDirectory();
            const originals = await root.getDirectoryHandle('joy-media-assets');
            await originals.removeEntry(`${id}.bin`);
          } catch (error) {
            if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error;
          }
        }, assetId);
        return card;
      };
      const wav = await upload('Audition-WAV.wav', 'audio.wav', 'audio/wav');
      const mp3 = await upload('Audition-MP3.mp3', 'audio.mp3', 'audio/mpeg');
      await expect(wav.locator('.asset-audio-bars span')).toHaveCount(7);
      await expect(mp3.locator('.asset-audio-bars span')).toHaveCount(7);

      await wav.getByRole('button', { name: 'Preview Audition-WAV.wav' }).click();
      const audio = page.locator('.asset-preview audio');
      await expect(audio).toHaveAttribute('src', /^joy-asset:\/\/library\/audio\//u);
      await expect
        .poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime))
        .toBeGreaterThan(0.05);
      await expect(wav.locator('.asset-audio-bars')).toHaveClass(/is-playing/u);

      await mp3.getByRole('button', { name: 'Preview Audition-MP3.mp3' }).click();
      await expect(page.getByRole('region', { name: 'Preview: Audition-MP3.mp3' })).toBeVisible();
      await expect(audio).toHaveCount(1);
      await expect(audio).toHaveAttribute('src', /^joy-asset:\/\/library\/audio\//u);
      await expect
        .poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime))
        .toBeGreaterThan(0.05);
      await expect(wav.locator('.asset-audio-bars')).not.toHaveClass(/is-playing/u);
      await expect(page.locator('.timeline-clip[aria-label^="Audition-"]')).toHaveCount(0);
      await mp3.getByRole('button', { name: 'Stop preview of Audition-MP3.mp3' }).click();
      await expect(audio).toHaveCount(0);
      await mp3.getByRole('button', { name: 'Add Audition-MP3.mp3 to timeline' }).click();
      await expect(page.locator('.timeline-clip[aria-label^="Audition-MP3,"]')).toHaveCount(1);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('detaches a video source window onto an audio lane and undoes the saved edit once', async () => {
    test.setTimeout(120_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-detached-audio-'));
    const projectTitle = 'PackagedDetachAudio';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createHostProject(page, projectTitle);
      await placePackagedVideo(page, 'DetachSource.mp4');
      const savedPackage = readPackage(
        await exportEditableProject(app, page, profile, projectTitle),
      );
      const projectId = savedPackage.source?.id;
      if (projectId === undefined) throw new Error('Detach fixture has no saved project ID.');
      type Clip = {
        id: string;
        assetId: string;
        startUs: number;
        sourceInUs: number;
        durationUs: number;
      };
      type Track = { family?: string; clips: Clip[] };
      type Head = {
        revision: string;
        bundle: {
          timeline: {
            rootCompositionId: string;
            compositions: Record<string, { tracks: Track[] }>;
          };
          visual: { audio?: { clips: Record<string, { mute: boolean }> } };
        };
      };
      const readHead = async () =>
        (await invokeProjectHead(page, 'get', {
          version: 1,
          projectId,
        })) as Head;
      const tracks = (head: Head) =>
        head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId]!.tracks;
      await expect.poll(async () => (await readHead()).bundle?.timeline !== undefined).toBe(true);
      const before = await readHead();
      const clip = tracks(before).find((track) => track.family === 'visual')?.clips[0];
      if (clip === undefined)
        throw new Error('The video placement did not reach the saved timeline.');
      const placed = page.locator('.timeline-clip[aria-label^="DetachSource,"]').first();
      await placed.click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Detach embedded audio', exact: true }).click();
      const detachedId = `${clip.id}-detached-audio`;
      await expect
        .poll(async () => {
          const head = await readHead();
          const source = tracks(head).find((track) => track.family === 'visual')?.clips[0];
          const extracted = tracks(head)
            .find((track) => track.family === 'audio')
            ?.clips.find(({ id }) => id === detachedId);
          return {
            source,
            extracted,
            sourceMuted: head.bundle.visual.audio?.clips[clip.id]?.mute,
            extractedMuted: head.bundle.visual.audio?.clips[detachedId]?.mute,
          };
        })
        .toMatchObject({
          source: clip,
          extracted: { ...clip, id: detachedId },
          sourceMuted: true,
          extractedMuted: false,
        });
      const detached = await readHead();
      expect(detached.revision).not.toBe(before.revision);
      await page.getByRole('button', { name: 'Undo', exact: true }).click();
      await expect
        .poll(async () => {
          const head = await readHead();
          return {
            tracks: tracks(head),
            sourceMuted: head.bundle.visual.audio?.clips[clip.id]?.mute ?? false,
            detachedConfigPresent: head.bundle.visual.audio?.clips[detachedId] !== undefined,
          };
        })
        .toEqual({ tracks: tracks(before), sourceMuted: false, detachedConfigPresent: false });
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('preserves a stale Desktop draft beside the native winner for recovery', async () => {
    test.setTimeout(90_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-native-open-'));
    const projectTitle = 'NativeOpenFixture';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createHostProject(page, projectTitle);
      const originalPath = await exportEditableProject(app, page, profile, projectTitle);
      const original = readPackage(originalPath);
      const projectId = original.source?.id;
      if (projectId === undefined) throw new Error('Fixture project has no catalog ID');
      const readHead = () => invokeProjectHead(page, 'get', { version: 1, projectId });
      await expect.poll(readHead).toMatchObject({ kind: 'found', bundle: original.documents });
      const initialHead = (await readHead()) as {
        kind: string;
        revision: string;
      };
      expect(initialHead).toMatchObject({ kind: 'found' });
      const visual = original.documents?.visual as Record<string, unknown>;
      const readLegacyLogs = () =>
        page.evaluate(() => [
          localStorage.getItem('joy-media.timeline-project-log.v1'),
          localStorage.getItem('joy-media.visual-object-project-log.v1'),
        ]);
      const nativeBundle = {
        ...original.documents,
        visual: { ...visual, title: 'Native Winner' },
      };
      const saved = commitHeadInSeparateProcess(profile, {
        projectId,
        expectedRevision: initialHead.revision,
        requestKey: 'fixture-native-open',
        policyDigest: 'fixture-policy-v1',
        operationDigest: 'fixture-native-write-v1',
        bundle: nativeBundle,
      });

      await placePackagedVideo(page, 'stale-desktop-fixture.mp4');
      await expect(
        page.getByRole('status').filter({ hasText: 'A newer saved revision is available.' }),
      ).toBeVisible();
      expect(await readHead()).toMatchObject({
        revision: saved.resultingRevision,
        bundle: nativeBundle,
      });
      const legacyLogs = await readLegacyLogs();
      await page.getByRole('button', { name: 'Check saved revision', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Native Winner', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'File', exact: true })).toHaveCount(0);
      const download = waitForPackagedDownload(app, 'Native-Winner-recovery.joyproject.json');
      await page.getByRole('button', { name: 'Download editable recovery package' }).click();
      await download;
      const recovered = readPackage(
        join(profile, 'downloads', 'Native-Winner-recovery.joyproject.json'),
      );
      expect(recovered.source).toMatchObject({ id: projectId, title: 'Native Winner' });
      expect(recovered.documents).toEqual(nativeBundle);
      const localDownload = waitForPackagedDownload(
        app,
        `${projectTitle}-local-draft.joyproject.json`,
      );
      await page.getByRole('button', { name: 'Download local draft', exact: true }).click();
      await localDownload;
      const draft = readPackage(
        join(profile, 'downloads', `${projectTitle}-local-draft.joyproject.json`),
      );
      expect(draft.source).toMatchObject({ id: projectId, title: projectTitle });
      expect(draft.media).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: 'embedded',
            asset: expect.objectContaining({ displayName: 'stale-desktop-fixture.mp4' }),
          }),
        ]),
      );
      expect(await readLegacyLogs()).toEqual(legacyLogs);

      await page.getByRole('button', { name: 'Projects Library', exact: true }).click();
      commitHeadInSeparateProcess(profile, {
        projectId,
        expectedRevision: saved.resultingRevision,
        requestKey: 'fixture-unbound-native-open',
        policyDigest: 'fixture-policy-v1',
        operationDigest: 'fixture-native-write-v1',
        bundle: { ...nativeBundle, visual: { ...nativeBundle.visual, id: 'unbound-visual' } },
      });
      await page
        .getByRole('button', { name: new RegExp(projectTitle) })
        .first()
        .click();
      await expect(
        page.getByRole('status').filter({ hasText: 'Could not verify the saved revision.' }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Download editable recovery package' }),
      ).toHaveCount(0);
      expect(await readLegacyLogs()).toEqual(legacyLogs);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('saves a normal Desktop timeline edit to the native head and reopens it after restart', async () => {
    test.setTimeout(90_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-editor-head-'));
    const projectTitle = 'DesktopEditFixture';
    const mediaName = 'native-editor-fixture.mp4';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createHostProject(page, projectTitle);
      const projectId = await activeCatalogId(page);
      const readHead = (window: Page) =>
        invokeProjectHead(window, 'get', { version: 1, projectId });
      expect(await readHead(page)).toMatchObject({ kind: 'found', projectId });
      await placePackagedVideo(page, mediaName);
      const editedPath = await exportEditableProject(app, page, profile, projectTitle);
      const edited = readPackage(editedPath);
      await expect
        .poll(() => readHead(page))
        .toMatchObject({
          kind: 'found',
          projectId,
          bundle: edited.documents,
        });
      const savedHead = (await readHead(page)) as { revision: string };
      expect(readSavedHeadFromCli(profile, projectId)).toMatchObject({
        version: 1,
        kind: 'project-head',
        projectId,
        revision: savedHead.revision,
        counts: { clips: 1, assets: 1 },
      });
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      await app.close();
      app = undefined;

      app = await launchPackagedEditor(profile);
      const reopened = await openEditorPage(app);
      await reopened
        .getByRole('button', { name: new RegExp(projectTitle) })
        .first()
        .click();
      await expect(reopened.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      await expect(
        reopened.locator('.timeline-clip[aria-label^="native-editor-fixture,"]').first(),
      ).toBeVisible();
      expect(await readHead(reopened)).toEqual(savedHead);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('permanently deletes the saved revision and reopens an editable backup as a new project', async () => {
    test.setTimeout(90_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-native-purge-'));
    const title = 'NativePurgeFixture';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createHostProject(page, title);
      const projectId = await activeCatalogId(page);
      const backup = await exportEditableProject(app, page, profile, title);
      const request = { version: 1, projectId };
      expect(await invokeProjectHead(page, 'get', request)).toMatchObject({ kind: 'found' });
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();

      const actions = page.getByRole('button', {
        name: `Project actions for ${title}`,
        exact: true,
      });
      await actions.click();
      await page.getByRole('menuitem', { name: 'Move to Trash' }).click();
      await page.getByRole('button', { name: 'Move to Trash' }).click();
      await expect(page.getByText('Project moved to Trash.', { exact: true })).toBeVisible();
      expect(await invokeProjectHead(page, 'get', request)).toMatchObject({ kind: 'found' });
      await page.getByRole('button', { name: /^Trash/ }).click();
      await actions.click();
      await page.getByRole('menuitem', { name: 'Delete permanently' }).click();
      const dialog = page.getByRole('dialog', { name: new RegExp(`Delete “${title}”`) });
      await dialog.getByRole('textbox').fill(title);
      await dialog.getByRole('button', { name: 'Delete permanently' }).click();
      await expect(page.getByText('Project permanently deleted.', { exact: true })).toBeVisible();
      await expect(actions).toHaveCount(0);
      expect(await invokeProjectHead(page, 'get', request)).toEqual({
        ...request,
        kind: 'missing',
      });
      await app.close();
      app = undefined;

      app = await launchPackagedEditor(profile);
      const reopened = await openEditorPage(app);
      expect(await invokeProjectHead(reopened, 'get', request)).toEqual({
        ...request,
        kind: 'missing',
      });
      await createHostProject(reopened, 'BackupRestoreHost');
      const hostId = await activeCatalogId(reopened);
      await importEditableProject(reopened, backup);
      await expect.poll(() => activeCatalogId(reopened)).not.toBe(hostId);
      await expect.poll(() => catalogTitleCount(reopened, title)).toBe(1);
      await expect(reopened.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      const replacementId = await activeCatalogId(reopened);
      expect(replacementId).not.toBe(projectId);
      expect(
        await invokeProjectHead(reopened, 'get', { version: 1, projectId: replacementId }),
      ).toMatchObject({ kind: 'found' });
      expect(await invokeProjectHead(reopened, 'get', request)).toEqual({
        ...request,
        kind: 'missing',
      });
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('keeps a newer legacy document visible before native promotion', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-legacy-head-'));
    const title = 'LegacyBrowserTitle';
    const priorTitle = 'LegacyNewerTitle';
    const projectId = 'legacy-upgrade-fixture';
    const controlPlaneProjectId = 'legacy-document-upgrade-fixture';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createHostProject(page, 'LegacyTemplate');
      const template = readPackage(
        await exportEditableProject(app, page, profile, 'LegacyTemplate'),
      );
      const visual = template.documents?.visual as Record<string, unknown>;
      const lookInstances = template.documents?.lookInstances as Record<string, unknown>;
      const document = { ...visual, id: projectId, title: priorTitle };
      const looks = { ...lookInstances, id: projectId };
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      const oldSave = await page.evaluate(
        async (fixture) => {
          const catalogKey = 'joy-media.project-catalog.v1';
          const raw = localStorage.getItem(catalogKey);
          if (raw === null) throw new Error('Fixture has no project catalog.');
          const catalog = JSON.parse(raw) as { projects: Record<string, unknown> };
          const { projectId, controlPlaneProjectId, title, document, looks } = fixture;
          catalog.projects[projectId] = {
            id: projectId,
            title,
            createdAt: '2026-11-24T00:00:00.000Z',
            updatedAt: '2026-11-24T00:00:00.000Z',
            timelineProjectId: projectId,
            visualProjectId: projectId,
          };
          localStorage.setItem(catalogKey, JSON.stringify(catalog));
          localStorage.setItem(
            'joy-media.control-plane-project-bindings.v1',
            JSON.stringify({
              version: 2,
              bindingsByOwner: {
                local: {
                  [projectId]: {
                    editorProjectId: projectId,
                    controlPlaneProjectId,
                    title,
                    documentRevisionId: 'legacy-1',
                  },
                },
              },
            }),
          );
          const bridge = (
            window as unknown as {
              joyDesktop: { invoke(channel: string, payload: object): Promise<unknown> };
            }
          ).joyDesktop;
          return bridge.invoke('desktop.media.project.document.put', {
            projectId: controlPlaneProjectId,
            revisionId: 'legacy-1',
            baseRevisionId: '',
            document,
            lookInstances: looks,
          });
        },
        { projectId, controlPlaneProjectId, title, document, looks },
      );
      expect(oldSave).toMatchObject({ kind: 'saved', revisionId: 'legacy-1' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      await page
        .getByRole('button', { name: new RegExp(title) })
        .first()
        .click();
      await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      // The existing visual project bootstrap must recover the newer saved content.
      await expect
        .poll(() =>
          page.evaluate((projectId) => {
            const raw = localStorage.getItem('joy-media.visual-object-project-log.v1');
            return raw === null
              ? undefined
              : (JSON.parse(raw) as { projects: Record<string, unknown> }).projects[projectId];
          }, projectId),
        )
        .toEqual(
          expect.objectContaining({
            snapshots: expect.arrayContaining([
              expect.objectContaining({ payload: expect.objectContaining({ title: priorTitle }) }),
            ]),
          }),
        );
      expect(await invokeProjectHead(page, 'get', { version: 1, projectId })).toMatchObject({
        kind: 'missing',
      });
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('preserves the active edit and reacquires write access after repeated reloads', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-reload-'));
    const projectTitle = 'ReloadFixture';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createHostProject(page, projectTitle);
      const fileMenu = page.getByRole('button', { name: 'File', exact: true });
      const readFence = () =>
        page.evaluate(() => Number(localStorage.getItem('joy-media.project-writer-fence.v1')));
      let fence = await readFence();
      expect(fence).toBeGreaterThan(0);

      for (let reload = 0; reload < 5; reload += 1) {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect(fileMenu).toBeVisible();
        const nextFence = await readFence();
        expect(nextFence).toBeGreaterThan(fence);
        fence = nextFence;
      }

      const exported = readPackage(await exportEditableProject(app, page, profile, projectTitle));
      expect(exported.source?.title).toBe(projectTitle);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('native Desktop head rejects a stale save after an external writer and survives restart', async () => {
    test.setTimeout(90_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-shared-head-'));
    const projectTitle = 'NativeHeadFixture';
    const projectId = 'native-head-fixture';
    const read = { version: 1, projectId };
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createHostProject(page, projectTitle);
      const exported = readPackage(await exportEditableProject(app, page, profile, projectTitle));
      expect(exported.documents?.lookInstances).toBeTruthy();
      const visual = exported.documents?.visual as Record<string, unknown>;
      const base = {
        ...read,
        policyDigest: 'fixture-policy-v1',
        operationDigest: 'fixture-native-write-v1',
        requestKey: 'desktop-first-save',
        expectedRevision: null,
        bundle: exported.documents,
      };
      expect(await invokeProjectHead(page, 'get', read)).toEqual({ ...read, kind: 'missing' });
      const first = (await invokeProjectHead(page, 'put', base)) as {
        version: number;
        kind: string;
        receipt: { projectId: string; baseRevision: null; resultingRevision: string };
      };
      expect(first).toMatchObject({
        version: 1,
        kind: 'saved',
        receipt: { projectId, baseRevision: null },
      });
      const frozenRevision = first.receipt.resultingRevision;
      const externalBundle = { ...base.bundle, visual: { ...visual, title: 'External winner' } };
      const external = commitHeadInSeparateProcess(profile, {
        ...base,
        requestKey: 'external-writer',
        expectedRevision: frozenRevision,
        bundle: externalBundle,
      });
      expect(
        await invokeProjectHead(page, 'put', {
          ...base,
          requestKey: 'desktop-stale-save',
          expectedRevision: frozenRevision,
          bundle: { ...base.bundle, visual: { ...visual, title: 'Staged Desktop edit' } },
        }),
      ).toEqual({ version: 1, kind: 'stale', currentRevision: external.resultingRevision });
      expect(await invokeProjectHead(page, 'put', base)).toEqual(first);
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      await app.close();
      app = undefined;

      app = await launchPackagedEditor(profile);
      const reopened = await openEditorPage(app);
      expect(await invokeProjectHead(reopened, 'get', read)).toEqual({
        ...read,
        kind: 'found',
        revision: external.resultingRevision,
        bundle: externalBundle,
      });
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('reopens a pre-Looks project package with its hidden graph and artifacts', async () => {
    test.setTimeout(90_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-dual-lens-'));
    const projectTitle = 'Legacy-Bundle-Fixture';
    const sourceId = 'legacy bundle fixture';
    const timestamp = '2026-11-24T00:00:00.000Z';
    const graph = {
      schemaVersion: 1,
      nodes: [
        {
          id: 'fixture-step',
          type: 'transform.trim',
          label: 'Fixture trim',
          schemaVersion: 1,
          inputs: [],
          outputs: [],
          config: {},
          executionPolicy: { requiredCapabilities: [], requiresApproval: false },
        },
      ],
      edges: [],
    };
    const artifacts = {
      artifacts: {
        'fixture-script': {
          id: 'fixture-script',
          kind: 'script',
          schemaVersion: 1,
          revision: 1,
          label: 'Fixture script',
          contentRef: { type: 'inline', value: 'Synthetic project notes' },
          binding: { type: 'none' },
          provenance: {
            sourceArtifactIds: [],
            inputHashes: [],
            createdBy: { type: 'human', id: 'fixture' },
          },
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      },
      versions: {},
    };
    const legacyPackage = join(profile, 'legacy.joyproject.json');
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createHostProject(page, 'ImportHost');
      const hostPackage = readPackage(
        await exportEditableProject(app, page, profile, 'ImportHost'),
      );
      writeFileSync(
        legacyPackage,
        JSON.stringify({
          ...hostPackage,
          app: 'JOY Studio',
          source: { id: sourceId, title: projectTitle, createdAt: timestamp, updatedAt: timestamp },
          documents: { ...hostPackage.documents, lookInstances: undefined, graph, artifacts },
        }),
      );
      await importEditableProject(page, legacyPackage);
      await expectProjectStored(page, projectTitle);
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      await app.close();
      app = undefined;

      app = await launchPackagedEditor(profile);
      const reopened = await openEditorPage(app);
      expect(
        await reopened.evaluate(() => localStorage.getItem('joy-media.dual-lens-graph')),
      ).not.toBe('on');
      await reopened
        .getByRole('button', { name: new RegExp(projectTitle) })
        .first()
        .click();
      const output = await exportEditableProject(app, reopened, profile, projectTitle);
      const saved = readPackage(output);
      expect(saved.documents?.graph).toEqual(graph);
      expect(saved.documents?.artifacts).toEqual(artifacts);
      expect(saved.documents?.lookInstances).toMatchObject({ instances: {} });
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('connects a saved workflow graph through the bundled CLI and exports it from Desktop', async () => {
    test.setTimeout(120_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-cli-graph-'));
    const title = 'SavedGraphCliFixture';
    const graph = {
      schemaVersion: 1,
      nodes: ['source', 'target'].map((id) => ({
        id,
        type: 'transform.trim',
        schemaVersion: 1,
        label: id,
        inputs: [{ id: 'in', label: 'In', dataType: 'VideoArtifact', required: true }],
        outputs: [{ id: 'out', label: 'Out', dataType: 'VideoArtifact', required: true }],
        config: { note: 'synthetic-graph-config-sentinel' },
        executionPolicy: { requiredCapabilities: ['timeline.write'], requiresApproval: false },
      })),
      edges: [],
    };
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      let page = await openEditorPage(app);
      await createHostProject(page, 'SyntheticGraphPackageSource');
      const hostPackage = readPackage(
        await exportEditableProject(app, page, profile, 'SyntheticGraphPackageSource'),
      );
      const draft = join(profile, 'saved workflow.joyproject.json');
      writeFileSync(
        draft,
        JSON.stringify({
          ...hostPackage,
          source: { ...hostPackage.source, title },
          documents: { ...hostPackage.documents, graph },
        }),
      );
      await importEditableProject(page, draft);
      await expectProjectStored(page, title);
      const projectId = await activeCatalogId(page);
      const readHead = () =>
        invokeProjectHead(page, 'get', { version: 1, projectId }) as Promise<{
          revision: string;
          bundle: { graph?: unknown };
        }>;
      await expect.poll(async () => (await readHead()).bundle?.graph).toEqual(graph);
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      const before = await readHead();
      await app.close();
      app = undefined;

      const scope = ['--project', projectId];
      const queried = runPackagedMachineCli(profile, ['graph', 'inspect', ...scope]);
      expect(queried).toMatchObject({ baseRevision: before.revision, total: 2 });
      expect(JSON.stringify(queried)).not.toContain('synthetic-graph-config-sentinel');
      const plan = runPackagedMachineCli(profile, [
        'edit',
        'prepare',
        'graph.edge.connect',
        'source',
        'out',
        'target',
        'in',
        '--expected-revision',
        before.revision,
        ...scope,
      ]) as { operation: { edge: { id: string } } };
      const planPath = join(profile, 'Reviewed workflow connection.json');
      writeFileSync(planPath, JSON.stringify(plan), 'utf8');
      const apply = [
        'edit',
        'apply',
        planPath,
        '--apply',
        '--expected-revision',
        before.revision,
        ...scope,
      ];
      const applied = runPackagedMachineCli(profile, apply) as {
        receipt: { resultingRevision: string };
      };
      expect(runPackagedMachineCli(profile, apply)).toEqual(applied);
      const expectedGraph = { ...graph, edges: [plan.operation.edge] };

      app = await launchPackagedEditor(profile);
      page = await openEditorPage(app);
      await page
        .getByRole('button', { name: new RegExp(title) })
        .first()
        .click();
      await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      const opened = await readHead();
      expect(opened.revision).toBe(applied.receipt.resultingRevision);
      expect(opened.bundle.graph).toEqual(expectedGraph);
      const exported = readPackage(await exportEditableProject(app, page, profile, title));
      expect(exported.documents?.graph).toEqual(expectedGraph);
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      await app.close();
      app = undefined;

      const undo = [
        'edit',
        'undo',
        planPath,
        '--apply',
        '--expected-revision',
        opened.revision,
        ...scope,
      ];
      const reverted = runPackagedMachineCli(profile, undo) as {
        receipt: { resultingRevision: string };
      };
      expect(runPackagedMachineCli(profile, undo)).toEqual(reverted);
      const afterUndo = runPackagedMachineCli(profile, ['graph', 'inspect', ...scope]);
      expect(afterUndo).toMatchObject({
        baseRevision: reverted.receipt.resultingRevision,
        total: 2,
      });
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    }
  });

  test('opens a feature-off legacy project with a corrupt graph and refuses incomplete export', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-corrupt-graph-'));
    const projectTitle = 'CorruptGraphFixture';
    const graphKey = 'joy-media.workflow-graph-log.v1';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      const raw = await page.evaluate(
        ({ graphKey, projectTitle }) => {
          const catalogKey = 'joy-media.project-catalog.v1';
          const catalog = JSON.parse(localStorage.getItem(catalogKey) ?? '{}') as {
            projects: Record<string, unknown>;
          };
          const id = 'legacy-corrupt-graph-fixture';
          catalog.projects[id] = {
            id,
            title: projectTitle,
            timelineProjectId: id,
            visualProjectId: id,
            createdAt: '2026-11-24T00:00:00.000Z',
            updatedAt: '2026-11-24T00:00:00.000Z',
          };
          localStorage.setItem(catalogKey, JSON.stringify(catalog));
          const corruptGraph = JSON.stringify({
            projects: {
              [id]: {
                // The checksum matches JSON null, which still violates the document schema.
                snapshots: [{ revision: 0, schemaVersion: 1, checksum: '77074ba4', payload: null }],
                transactions: [],
              },
            },
          });
          localStorage.setItem(graphKey, corruptGraph);
          return corruptGraph;
        },
        { graphKey, projectTitle },
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();

      await page
        .getByRole('button', { name: new RegExp(projectTitle) })
        .first()
        .click();
      const fileMenu = page.getByRole('button', { name: 'File', exact: true });
      await expect(fileMenu).toBeVisible();
      await fileMenu.click();
      await page.getByRole('menuitem', { name: 'Export Editable Project…', exact: true }).click();
      await expect(
        page
          .getByRole('alert')
          .filter({ hasText: /Project package export failed:.*workflow graph log/ }),
      ).toBeVisible();
      expect(await page.evaluate((key) => localStorage.getItem(key), graphKey)).toBe(raw);
      expect(
        await invokeProjectHead(page, 'get', {
          version: 1,
          projectId: 'legacy-corrupt-graph-fixture',
        }),
      ).toMatchObject({ kind: 'missing' });
      expect(existsSync(join(profile, 'downloads', `${projectTitle}.joyproject.json`))).toBe(false);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('cross-device round trip restores the project, clip, and media in a new profile', async () => {
    test.setTimeout(360_000);
    const suffix = `${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
    const projectTitle = `PkgCross${suffix}`;
    const hostTitle = `PkgCrossHost${suffix}`;
    const mediaName = `pkg-cross-${suffix}.mp4`;
    const sourceProfile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-source-'));
    const freshProfile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-fresh-'));
    const otherDeviceDir = mkdtempSync(join(tmpdir(), 'joy-media-other-device-'));
    let app: ElectronApplication | undefined;

    try {
      app = await launchPackagedEditor(sourceProfile);
      const page = await openEditorPage(app);
      await createPackagedVideoProject(page, projectTitle, mediaName);
      const packagePath = await exportEditableProject(app, page, sourceProfile, projectTitle);
      const packaged = readPackage(packagePath);
      const embedded = packaged.media?.find(
        (entry) => entry.status === 'embedded' && entry.asset?.displayName === mediaName,
      );
      expect(packaged.format).toBe('joy-media-project');
      expect(packaged.source?.title).toBe(projectTitle);
      expect(embedded?.dataBase64).toEqual(expect.any(String));
      expect(embedded?.asset?.id).toEqual(expect.any(String));
      expect(JSON.stringify(packaged.documents?.timeline)).toContain(embedded?.asset?.id);

      const otherDevicePackage = join(otherDeviceDir, `${projectTitle}.joyproject.json`);
      copyFileSync(packagePath, otherDevicePackage);
      expect(isInside(sourceProfile, otherDevicePackage)).toBe(false);
      expect(isInside(freshProfile, otherDevicePackage)).toBe(false);

      await app.close();
      app = undefined;
      app = await launchPackagedEditor(freshProfile);
      const freshPage = await openEditorPage(app);
      await createHostProject(freshPage, hostTitle);
      await importEditableProject(freshPage, otherDevicePackage);
      await expectRestoredProject(freshPage, projectTitle, mediaName);
      const restored = readPackage(
        await exportEditableProject(app, freshPage, freshProfile, projectTitle),
      );
      const restoredMedia = restored.media?.find((entry) => entry.asset?.displayName === mediaName);
      expect(restoredMedia).toMatchObject({
        status: 'embedded',
        asset: { displayName: mediaName },
        dataBase64: embedded?.dataBase64,
      });
      expect(restoredMedia?.asset?.id).toEqual(expect.any(String));
      expect(restoredMedia?.asset?.id).not.toBe(embedded?.asset?.id);
      expect(JSON.stringify(restored.documents?.timeline)).toContain(restoredMedia?.asset?.id);
      const importedProjectId = await activeCatalogId(freshPage);

      // Native headless rendering uses the SQLite local_assets binding and checksum-addressed
      // original. The import must keep this project-private instead of publishing to the library.
      await app.close();
      app = undefined;
      const importedAssetId = restoredMedia?.asset?.id;
      const importedHash =
        restoredMedia?.dataBase64 === undefined
          ? undefined
          : createHash('sha256')
              .update(Buffer.from(restoredMedia.dataBase64, 'base64'))
              .digest('hex');
      expect(importedAssetId).toEqual(expect.any(String));
      expect(importedHash).toEqual(expect.any(String));
      const nativeDatabase = new DatabaseSync(join(freshProfile, 'joy-media.sqlite3'), {
        readOnly: true,
      });
      try {
        const nativeAsset = nativeDatabase
          .prepare(
            'SELECT kind, sha256, bytes, stored_path, internal FROM local_assets WHERE asset_id = ?',
          )
          .get(importedAssetId) as
          | {
              kind: string;
              sha256: string;
              bytes: number;
              stored_path: string | null;
              internal: number;
            }
          | undefined;
        expect(nativeAsset).toMatchObject({
          kind: 'video',
          sha256: importedHash,
          bytes: Buffer.from(restoredMedia!.dataBase64!, 'base64').byteLength,
          stored_path: join(freshProfile, 'media', 'originals', `${importedHash}.bin`),
          internal: 1,
        });
        expect(readFileSync(nativeAsset!.stored_path!)).toEqual(
          Buffer.from(restoredMedia!.dataBase64!, 'base64'),
        );
      } finally {
        nativeDatabase.close();
      }
      expect(existsSync(join(freshProfile, 'joy-media-assets', 'catalog.json'))).toBe(false);

      const framePath = join(freshProfile, 'downloads', `${projectTitle}-native.png`);
      let frame: { kind?: string; sha256?: string; width?: number; height?: number };
      try {
        frame = runPackagedMachineCli(freshProfile, [
          'monitor',
          'frame',
          '--project',
          importedProjectId,
          '--start',
          '0.4',
          '--output',
          framePath,
        ]) as typeof frame;
      } catch (error) {
        if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string')
          throw new Error(`Native project frame failed: ${error.stdout.trim()}`, { cause: error });
        throw error;
      }
      expect(frame).toMatchObject({ kind: 'sampled-frame', sha256: expect.any(String) });
      expect(frame.width).toBeGreaterThan(0);
      expect(frame.height).toBeGreaterThan(0);
      const encodedFrame = readFileSync(framePath).toString('base64');
      app = await launchPackagedEditor(freshProfile);
      const framePage = await app.firstWindow();
      await framePage.waitForLoadState('domcontentloaded');
      const decodedFrame = await framePage.evaluate(async (base64) => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext('2d');
        if (context === null) throw new Error('PNG canvas could not be created');
        context.drawImage(image, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        const colors = new Set<string>();
        for (let index = 0; index < pixels.length; index += 4 * 64) {
          colors.add(`${pixels[index]},${pixels[index + 1]},${pixels[index + 2]}`);
        }
        return { width: canvas.width, height: canvas.height, colorCount: colors.size };
      }, encodedFrame);
      expect(decodedFrame).toMatchObject({ width: frame.width, height: frame.height });
      expect(decodedFrame.colorCount).toBeGreaterThan(1);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(sourceProfile, { recursive: true, force: true });
      rmSync(freshProfile, { recursive: true, force: true });
      rmSync(otherDeviceDir, { recursive: true, force: true });
    }
  });

  test('import reports one media file that needs relinking when the package has no media bytes', async () => {
    test.setTimeout(360_000);
    const suffix = `${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
    const projectTitle = `PkgMissing${suffix}`;
    const hostTitle = `PkgMissingHost${suffix}`;
    const mediaName = `pkg-missing-${suffix}.mp4`;
    const sourceProfile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-missing-source-'));
    const freshProfile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-missing-fresh-'));
    const otherDeviceDir = mkdtempSync(join(tmpdir(), 'joy-media-missing-device-'));
    let app: ElectronApplication | undefined;

    try {
      app = await launchPackagedEditor(sourceProfile);
      const page = await openEditorPage(app);
      await createPackagedVideoProject(page, projectTitle, mediaName);
      const packagePath = await exportEditableProject(app, page, sourceProfile, projectTitle);
      const packaged = readPackage(packagePath);
      if (!Array.isArray(packaged.media) || packaged.media.length === 0) {
        throw new Error('Exported package has no media manifest to strip.');
      }
      const stripped: PortablePackage = {
        ...packaged,
        media: packaged.media.map((entry) => ({
          asset: entry.asset,
          status: 'missing',
          missingReason: 'unavailable',
        })),
      };
      const strippedPath = join(otherDeviceDir, `${projectTitle}.joyproject.json`);
      writeFileSync(strippedPath, JSON.stringify(stripped));
      expect(JSON.stringify(readPackage(strippedPath).media)).not.toContain('dataBase64');

      await app.close();
      app = undefined;
      app = await launchPackagedEditor(freshProfile);
      const freshPage = await openEditorPage(app);
      await createHostProject(freshPage, hostTitle);
      await importEditableProject(freshPage, strippedPath);

      // The import keeps the project and does not open a relink dialog. The
      // durable place to see what needs relinking is the Missing media section,
      // not the import toast, which disappears after about four seconds.
      await openPanel(freshPage, 'Assets');
      const missingRegion = freshPage.getByRole('region', { name: 'Missing media' });
      await expect(missingRegion).toBeVisible();
      // The rows live in the Review dialog, so open it to see the file.
      await missingRegion.getByRole('button', { name: 'Review', exact: true }).click();
      const review = freshPage.getByRole('dialog', { name: 'Missing media' });
      await expect(review.locator('[data-missing-asset-id]', { hasText: mediaName })).toHaveCount(
        1,
      );
      await review.getByRole('button', { name: 'Close missing media' }).click();
      await expect(freshPage.getByRole('dialog')).toHaveCount(0);
      await expectProjectStored(freshPage, projectTitle);
      await expect(
        freshPage.locator(`.timeline-clip[aria-label^="${mediaName.replace(/\.mp4$/, '')},"]`),
      ).toHaveCount(1);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(sourceProfile, { recursive: true, force: true });
      rmSync(freshProfile, { recursive: true, force: true });
      rmSync(otherDeviceDir, { recursive: true, force: true });
    }
  });

  test('importing the same package twice creates a distinct project and does not overwrite', async () => {
    test.setTimeout(360_000);
    const suffix = `${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
    const projectTitle = `PkgCollision${suffix}`;
    const hostTitle = `PkgCollisionHost${suffix}`;
    const mediaName = `pkg-collision-${suffix}.mp4`;
    const sourceProfile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-collision-source-'));
    const destinationProfile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-collision-dest-'));
    let app: ElectronApplication | undefined;

    try {
      app = await launchPackagedEditor(sourceProfile);
      const sourcePage = await openEditorPage(app);
      await createPackagedVideoProject(sourcePage, projectTitle, mediaName);
      const packagePath = await exportEditableProject(app, sourcePage, sourceProfile, projectTitle);
      await app.close();
      app = undefined;

      app = await launchPackagedEditor(destinationProfile);
      const page = await openEditorPage(app);
      const startCount = await libraryProjectCount(page);
      await createHostProject(page, hostTitle);
      await importEditableProject(page, packagePath);
      await expectProjectStored(page, projectTitle);
      await importEditableProject(page, packagePath);
      await expect.poll(() => catalogTitleCount(page, projectTitle)).toBe(2);
      await expect(page.getByRole('dialog')).toHaveCount(0);

      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      expect(await libraryProjectCount(page)).toBe(startCount + 3);
      await expect(page.locator('.project-library-card', { hasText: projectTitle })).toHaveCount(2);
      await expect(page.locator('.project-library-card', { hasText: hostTitle })).toHaveCount(1);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(sourceProfile, { recursive: true, force: true });
      rmSync(destinationProfile, { recursive: true, force: true });
    }
  });

  test('a truncated project package is rejected and the library stays unchanged', async () => {
    test.setTimeout(360_000);
    const suffix = `${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
    const hostTitle = `PkgMalformedHost${suffix}`;
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-malformed-'));
    const badPackage = join(profile, 'truncated.joyproject.json');
    let app: ElectronApplication | undefined;

    try {
      writeFileSync(
        badPackage,
        '{"format":"joy-media-project","schemaVersion":1,"app":"JOY Media"',
      );
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      const startCount = await libraryProjectCount(page);
      await createHostProject(page, hostTitle);
      await importEditableProject(page, badPackage);

      await expect(
        page.getByRole('alert').filter({ hasText: 'Project import failed:' }),
      ).toBeVisible();
      await expectProjectStored(page, hostTitle);

      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      expect(await libraryProjectCount(page)).toBe(startCount + 1);
      await expect(page.locator('.project-library-card', { hasText: hostTitle })).toHaveCount(1);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('discards an inline Monitor title draft on Escape and undoes a committed edit', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-monitor-title-'));
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createHostProject(page, 'MonitorTitleDraftFixture');
      const projectId = await activeCatalogId(page);
      await openPanel(page, 'Text');
      await page.getByRole('button', { name: 'Add Clean Title', exact: true }).click();

      type SavedTitle = { readonly id: string; readonly kind: string; readonly text?: string };
      const readTitle = async () => {
        const head = (await invokeProjectHead(page, 'get', { version: 1, projectId })) as {
          revision?: string;
          bundle?: { visual: { visualObjects: Record<string, SavedTitle> } };
        };
        return {
          revision: head.revision,
          title: Object.values(head.bundle?.visual.visualObjects ?? {}).find(
            (object) => object.kind === 'text',
          ),
        };
      };
      await expect.poll(async () => (await readTitle()).title?.kind).toBe('text');
      const initial = await readTitle();
      if (initial.title?.text === undefined) throw new Error('No saved editable title');
      const outline = page.locator(
        `.monitor-selection-outline[data-node-id="${initial.title.id}"]`,
      );
      const editor = page.getByRole('textbox', { name: 'Edit text on Monitor' });
      const openInlineEditor = async () => {
        await expect(outline).toBeVisible();
        const box = await outline.boundingBox();
        if (box === null) throw new Error('No rendered title outline in the Program Monitor');
        await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
        await expect(editor).toBeFocused();
      };

      await openInlineEditor();
      await expect(editor).toHaveValue(initial.title.text);
      await editor.fill('متن آزمایشی که باید دور انداخته شود');
      await editor.press('Escape');
      await expect(editor).toBeHidden();
      expect(await readTitle()).toEqual(initial);
      await openInlineEditor();
      await expect(editor).toHaveValue(initial.title.text);

      const committedText = 'ویرایش Monitor Česko';
      await editor.fill(committedText);
      const saveText = page.getByRole('button', { name: 'Save text', exact: true });
      await editor.press('F6');
      await expect(editor).toBeVisible();
      await expect(saveText).toBeFocused();
      expect(await readTitle()).toEqual(initial);
      await editor.focus();
      await editor.press('Tab');
      await expect(editor).toBeVisible();
      await expect(saveText).toBeFocused();
      expect(await readTitle()).toEqual(initial);
      await saveText.press('Enter');
      await expect(editor).toBeHidden();
      await expect.poll(async () => (await readTitle()).title?.text).toBe(committedText);
      expect((await readTitle()).revision).not.toBe(initial.revision);

      await page.getByRole('button', { name: 'Edit', exact: true }).click();
      await page.getByRole('menuitem', { name: /^Undo/u }).click();
      await expect.poll(async () => (await readTitle()).title).toEqual(initial.title);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    }
  });

  test('applies a prepared CLI edit offline and reopens its editable title in Desktop', async () => {
    test.setTimeout(90_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-cli-edit-'));
    const title = 'CrossHostTitleFixture';
    const content = 'عنوان صادر شده از خط فرمان';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createHostProject(page, title);
      const projectId = await activeCatalogId(page);
      await openPanel(page, 'Text');
      await page.getByRole('button', { name: 'Add Clean Title', exact: true }).click();

      type TextObject = { readonly kind: string; readonly id: string; readonly text?: string };
      const readTextHead = async () => {
        const head = (await invokeProjectHead(page, 'get', { version: 1, projectId })) as {
          revision?: string;
          bundle?: { visual: { visualObjects: Record<string, TextObject> } };
        };
        return {
          revision: head.revision,
          object: Object.values(head.bundle?.visual.visualObjects ?? {}).find(
            (object) => object.kind === 'text',
          ),
        };
      };
      await expect.poll(async () => (await readTextHead()).object?.kind).toBe('text');
      const initial = await readTextHead();
      if (initial.object === undefined || initial.revision === undefined)
        throw new Error('Fixture title was not saved');
      await expect
        .poll(() =>
          page.evaluate((id) => {
            const raw = localStorage.getItem('joy-media.project-head-binding.v1:' + id);
            return raw === null ? undefined : (JSON.parse(raw) as { revision: string }).revision;
          }, projectId),
        )
        .toBe(initial.revision);
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      const readLegacyVisual = (window: Page) =>
        window.evaluate(() => localStorage.getItem('joy-media.visual-object-project-log.v1'));
      const legacyVisual = await readLegacyVisual(page);
      await app.close();
      app = undefined;

      const plan = runFixtureCli(profile, [
        'edit',
        'prepare',
        'text.setContent',
        initial.object.id,
        content,
        '--project',
        projectId,
      ]);
      expect(plan).toMatchObject({
        kind: 'prepared-edit',
        projectId,
        baseRevision: initial.revision,
      });
      const planPath = join(profile, 'Approved title edit.json');
      writeFileSync(planPath, '\ufeff' + JSON.stringify(plan));
      const apply = ['edit', 'apply', planPath, '--project', projectId, '--apply'];
      const saved = runFixtureCli(profile, apply, true) as {
        receipt: { resultingRevision: string };
      };
      expect(saved).toMatchObject({
        kind: 'edit-receipt',
        receipt: { projectId, baseRevision: initial.revision },
      });
      expect(runFixtureCli(profile, apply)).toEqual(saved);

      app = await launchPackagedEditor(profile);
      const reopened = await openEditorPage(app);
      await reopened
        .getByRole('button', { name: new RegExp(title) })
        .first()
        .click();
      await expect(reopened.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      const editable = readPackage(await exportEditableProject(app, reopened, profile, title));
      expect(editable.documents?.visual).toMatchObject({
        visualObjects: {
          [initial.object.id]: {
            text: content,
            textDocument: { blocks: [{ runs: [{ text: content }] }] },
          },
        },
      });
      expect(await readLegacyVisual(reopened)).toBe(legacyVisual);
      expect(readSavedHeadFromCli(profile, projectId)).toMatchObject({
        revision: saved.receipt.resultingRevision,
      });
      await reopened.getByRole('button', { name: 'File', exact: true }).click();
      await reopened.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();

      const actions = (name: string) =>
        reopened.getByRole('button', { name: `Project actions for ${name}`, exact: true });
      const renamed = 'RenamedCrossHostTitle';
      await actions(title).click();
      await reopened.getByRole('menuitem', { name: 'Rename' }).click();
      const rename = reopened.getByRole('dialog', { name: 'Rename project' });
      await rename.getByRole('textbox').fill(renamed);
      await rename.getByRole('button', { name: 'Rename' }).click();
      await expect(reopened.getByText('Project renamed.', { exact: true })).toBeVisible();
      expect(readSavedHeadFromCli(profile, projectId)).toMatchObject({ title: renamed });
      expect(await readLegacyVisual(reopened)).toBe(legacyVisual);

      const copyTitle = 'CrossHostEditableCopy';
      await actions(renamed).click();
      await reopened.getByRole('menuitem', { name: 'Duplicate' }).click();
      const duplicate = reopened.getByRole('dialog', { name: 'Duplicate project' });
      await duplicate.getByRole('textbox').fill(copyTitle);
      await duplicate.getByRole('button', { name: 'Duplicate' }).click();
      await expect(reopened.getByText('Project duplicated.', { exact: true })).toBeVisible();
      await reopened
        .getByRole('button', { name: new RegExp(copyTitle) })
        .first()
        .click();
      const copy = readPackage(await exportEditableProject(app, reopened, profile, copyTitle));
      expect(copy.source?.id).not.toBe(projectId);
      expect(copy.documents?.visual).toMatchObject({
        visualObjects: { [initial.object.id]: { text: content } },
      });
      await reopened.getByRole('button', { name: 'File', exact: true }).click();
      await reopened.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();

      const adoptedKeys = () =>
        reopened.evaluate((id) => {
          const segment = encodeURIComponent(id);
          return Object.keys(localStorage).filter(
            (key) =>
              key === `joy-media.native-editor-draft.v1:pointer:${segment}` ||
              key.startsWith(`joy-media.native-editor-draft.v1:data:${segment}:`),
          );
        }, projectId);
      expect((await adoptedKeys()).length).toBeGreaterThan(1);
      await actions(renamed).click();
      await reopened.getByRole('menuitem', { name: 'Move to Trash' }).click();
      await reopened.getByRole('button', { name: 'Move to Trash' }).click();
      await expect(reopened.getByText('Project moved to Trash.', { exact: true })).toBeVisible();
      await reopened.getByRole('button', { name: /^Trash/ }).click();
      await actions(renamed).click();
      await reopened.getByRole('menuitem', { name: 'Delete permanently' }).click();
      const purge = reopened.getByRole('dialog', { name: new RegExp(`Delete “${renamed}”`) });
      await purge.getByRole('textbox').fill(renamed);
      await purge.getByRole('button', { name: 'Delete permanently' }).click();
      await expect(
        reopened.getByText('Project permanently deleted.', { exact: true }),
      ).toBeVisible();
      expect(await adoptedKeys()).toEqual([]);
      expect(await invokeProjectHead(reopened, 'get', { version: 1, projectId })).toMatchObject({
        kind: 'missing',
      });
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('opens a prepared CLI MP4 placement without changing the revision needed for Undo', async () => {
    test.skip(
      installedExecutable === undefined,
      'H.264 import needs the packaged Windows renderer.',
    );
    test.setTimeout(90_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-cli-mp4-open-'));
    mkdirSync(join(profile, 'temp'));
    let app: ElectronApplication | undefined;
    try {
      const { projectId } = runPackagedMachineCli(profile, [
        'project',
        'create',
        'Cross-host MP4 fixture',
        '--native',
      ]) as { projectId: string };
      const scope = ['--project', projectId];
      const { assetId, revision } = runPackagedMachineCli(
        profile,
        ['assets', 'import', join(fixtureDirectory, 'video.mp4'), ...scope],
        60_000,
      ) as { assetId: string; revision: string };
      const plan = runPackagedMachineCli(profile, [
        'edit',
        'prepare',
        'timeline.insertExistingAsset',
        '--asset',
        assetId,
        '--track',
        'track-0',
        '--start',
        '0.2',
        '--duration',
        '1.2',
        '--expected-revision',
        revision,
        ...scope,
      ]);
      const planPath = join(profile, 'MP4 placement.json');
      writeFileSync(planPath, JSON.stringify(plan));
      const applied = runPackagedMachineCli(profile, [
        'edit',
        'apply',
        planPath,
        '--apply',
        '--expected-revision',
        revision,
        ...scope,
      ]) as { receipt: { resultingRevision: string } };
      const placed = runPackagedMachineCli(profile, ['timeline', 'query', ...scope]) as {
        items: { id: string; elementKind: string }[];
      };
      expect(placed.items).toEqual([expect.objectContaining({ elementKind: 'video' })]);
      const clipId = placed.items[0]!.id;

      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await page.getByRole('button', { name: 'Open saved project', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Open saved project' });
      await dialog.getByRole('textbox').fill(projectId);
      await dialog.getByRole('button', { name: 'Open', exact: true }).click();
      await expect(page.locator(`.timeline-clip[data-clip-id="${clipId}"]`)).toBeVisible();
      await page.getByRole('button', { name: 'Seek forward 1s', exact: true }).click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            Array.from(document.querySelectorAll('video')).some(
              (video) =>
                video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
                video.videoWidth > 0 &&
                video.currentTime >= 0.6 &&
                video.getVideoPlaybackQuality().totalVideoFrames > 0,
            ),
          ),
        )
        .toBe(true);
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      await app.close();
      app = undefined;

      const reopened = runPackagedMachineCli(profile, ['project', 'open', projectId]);
      expect(reopened).toMatchObject({ revision: applied.receipt.resultingRevision });
      runPackagedMachineCli(profile, [
        'edit',
        'undo',
        planPath,
        '--apply',
        '--expected-revision',
        applied.receipt.resultingRevision,
        ...scope,
      ]);
      expect(runPackagedMachineCli(profile, ['timeline', 'query', ...scope])).toMatchObject({
        items: [],
      });
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    }
  });

  test('reopens a CLI-imported still from the managed library with editable Monitor Crop', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-cli-image-open-'));
    mkdirSync(join(profile, 'temp'));
    let app: ElectronApplication | undefined;
    try {
      const { projectId } = runPackagedMachineCli(profile, [
        'project',
        'create',
        'Cross-host managed still fixture',
        '--native',
        '--width',
        '320',
        '--height',
        '180',
      ]) as { projectId: string };
      const scope = ['--project', projectId];
      const { assetId, revision } = runPackagedMachineCli(profile, [
        'assets',
        'import',
        join(fixtureDirectory, 'image.png'),
        ...scope,
      ]) as { assetId: string; revision: string };
      const plan = runPackagedMachineCli(profile, [
        'edit',
        'prepare',
        'timeline.insertExistingAsset',
        '--asset',
        assetId,
        '--track',
        'track-0',
        '--start',
        '0',
        '--duration',
        '1.2',
        '--expected-revision',
        revision,
        ...scope,
      ]);
      const planPath = join(profile, 'Still placement.json');
      writeFileSync(planPath, JSON.stringify(plan));
      const applied = runPackagedMachineCli(profile, [
        'edit',
        'apply',
        planPath,
        '--apply',
        '--expected-revision',
        revision,
        ...scope,
      ]) as { receipt: { resultingRevision: string } };
      const placed = runPackagedMachineCli(profile, ['timeline', 'query', ...scope]) as {
        items: { id: string; elementKind: string }[];
      };
      expect(placed.items).toEqual([expect.objectContaining({ elementKind: 'image' })]);
      const clipId = placed.items[0]!.id;

      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await page.getByRole('button', { name: 'Open saved project', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Open saved project' });
      await dialog.getByRole('textbox').fill(projectId);
      await dialog.getByRole('button', { name: 'Open', exact: true }).click();
      const clip = page.locator('.timeline-clip[data-clip-id="' + clipId + '"]');
      await expect(clip).toBeVisible();
      await expect(clip).not.toHaveClass(/\bis-missing\b/u);
      await clip.click();
      const monitor = page.locator('.monitor-panel');
      const crop = monitor.getByRole('button', { name: 'Crop', exact: true });
      await expect(crop).toBeEnabled();
      await crop.click();
      await expect(monitor.getByRole('button', { name: 'Crop left edge' })).toBeVisible();
      await expect(monitor.getByRole('button', { name: 'Crop right edge' })).toBeVisible();
      await monitor.getByRole('button', { name: 'Done', exact: true }).click();
      expect(await invokeProjectHead(page, 'get', { version: 1, projectId })).toMatchObject({
        revision: applied.receipt.resultingRevision,
      });
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    }
  });

  test('shares Trash and Restore between the Projects Library and CLI without changing content', async () => {
    test.setTimeout(90_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-project-lifecycle-'));
    const title = 'Cross-host Trash fixture';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createHostProject(page, title);
      const projectId = await activeCatalogId(page);
      const readHead = () =>
        invokeProjectHead(page, 'get', { version: 1, projectId }) as Promise<{ revision?: string }>;
      await expect.poll(async () => (await readHead()).revision).toBeTruthy();
      const openLibrary = async () => {
        await page.getByRole('button', { name: 'File', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      };
      await openLibrary();
      const status = () =>
        runPackagedMachineCli(profile, ['project', 'status', projectId]) as {
          generation: number;
          revision: string;
          status: string;
        };
      const saved = status();
      expect(saved).toMatchObject({ status: 'found', generation: 0 });
      const transition = (action: 'trash' | 'restore', generation: number) =>
        runPackagedMachineCli(profile, [
          'project',
          action,
          projectId,
          '--expected-revision',
          saved.revision,
          '--expected-generation',
          String(generation),
          '--idempotency-key',
          `packaged-${action}-${generation}`,
          '--apply',
        ]);
      const actions = () => page.getByRole('button', { name: `Project actions for ${title}` });
      await actions().click();
      await page.getByRole('menuitem', { name: 'Move to Trash' }).click();
      await page.getByRole('button', { name: 'Move to Trash', exact: true }).click();
      await expect(page.getByText('Project moved to Trash.', { exact: true })).toBeVisible();
      expect(status()).toMatchObject({
        status: 'trashed',
        generation: 1,
        revision: saved.revision,
      });
      transition('restore', 1);
      await page.reload();
      await expect(actions()).toBeVisible();
      expect(status()).toEqual({
        ...saved,
        generation: 2,
        lifecycleRevision: saved.revision,
      });

      await page
        .getByRole('button', { name: new RegExp(title) })
        .first()
        .click();
      await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      transition('trash', 2);
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      await expect(actions()).toHaveCount(0);
      await page.getByRole('button', { name: /^Trash \(/ }).click();
      await actions().click();
      await page.getByRole('menuitem', { name: 'Restore', exact: true }).click();
      await expect(page.getByText('Project restored.', { exact: true })).toBeVisible();
      expect(status()).toEqual({
        ...saved,
        generation: 4,
        lifecycleRevision: saved.revision,
      });
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    }
  });

  test('duplicates a Desktop project through the bundled CLI and opens the saved copy', async () => {
    test.setTimeout(120_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-cli-duplicate-'));
    const originalTitle = 'Desktop duplicate source';
    const copyTitle = 'Editable copy שלום';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      let page = await openEditorPage(app);
      await createHostProject(page, originalTitle);
      await placePackagedVideo(page, 'DuplicateSource.mp4');
      const sourceId = await activeCatalogId(page);
      const clipId = await page
        .locator('.timeline-clip[aria-label^="DuplicateSource,"]')
        .first()
        .getAttribute('data-clip-id');
      if (clipId === null) throw new Error('The placed media has no clip identity.');

      type Head = {
        revision: string;
        bundle: {
          timeline: {
            id: string;
            rootCompositionId: string;
            compositions: Record<string, { tracks: { clips: { id: string }[] }[] }>;
          };
          visual: { id: string; title: string; assets: Record<string, unknown> };
          lookInstances: { id: string };
          graph?: unknown;
          artifacts?: unknown;
        };
      };
      const readHead = (projectId: string) =>
        invokeProjectHead(page, 'get', { version: 1, projectId }) as Promise<Head>;
      const hasClip = (head: Head) => {
        const timeline = head.bundle?.timeline;
        return timeline?.compositions[timeline.rootCompositionId]?.tracks.some((track) =>
          track.clips.some(({ id }) => id === clipId),
        );
      };
      await expect.poll(async () => hasClip(await readHead(sourceId))).toBe(true);
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      const source = await readHead(sourceId);
      await app.close();
      app = undefined;

      const duplicate = [
        'project',
        'duplicate',
        sourceId,
        copyTitle,
        '--expected-revision',
        source.revision,
        '--idempotency-key',
        'packaged-desktop-duplicate',
        '--apply',
      ];
      const receipt = runPackagedMachineCli(profile, duplicate) as {
        projectId: string;
        resultingRevision: string;
      };
      expect(receipt).toMatchObject({
        sourceProjectId: sourceId,
        title: copyTitle,
        replayed: false,
      });
      expect(receipt.projectId).not.toBe(sourceId);
      expect(runPackagedMachineCli(profile, duplicate)).toEqual({ ...receipt, replayed: true });

      app = await launchPackagedEditor(profile);
      page = await openEditorPage(app);
      await page.getByRole('button', { name: 'Open saved project', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Open saved project' });
      await dialog.getByRole('textbox').fill(receipt.projectId);
      await dialog.getByRole('button', { name: 'Open', exact: true }).click();
      await expect(page.locator(`.timeline-clip[data-clip-id="${clipId}"]`)).toBeVisible();
      expect(await activeCatalogId(page)).toBe(receipt.projectId);
      const copy = await readHead(receipt.projectId);
      expect(copy.revision).toBe(receipt.resultingRevision);
      expect(copy.bundle.timeline).toEqual({ ...source.bundle.timeline, id: receipt.projectId });
      expect(copy.bundle.visual).toMatchObject({
        id: receipt.projectId,
        title: copyTitle,
        assets: source.bundle.visual.assets,
      });
      expect(copy.bundle.lookInstances).toEqual({
        ...source.bundle.lookInstances,
        id: receipt.projectId,
      });
      expect(copy.bundle.graph).toEqual(source.bundle.graph);
      expect(copy.bundle.artifacts).toEqual(source.bundle.artifacts);
      expect(await readHead(sourceId)).toEqual(source);
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('button', { name: new RegExp(copyTitle) }).first()).toBeVisible();
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    }
  });

  test('refreshes an existing Desktop library title after CLI rename and verified reopen', async () => {
    test.setTimeout(100_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-cli-rename-'));
    const original = 'NativeRenameFixtureBefore';
    const renamed = 'NativeRenameFixtureAfter';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      let page = await openEditorPage(app);
      await createHostProject(page, original);
      const projectId = await activeCatalogId(page);
      const readHead = () =>
        invokeProjectHead(page, 'get', { version: 1, projectId }) as Promise<{
          revision?: string;
          bundle?: { visual: { title: string } };
        }>;
      await expect.poll(async () => (await readHead()).revision).toBeTruthy();
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      const before = (await readHead()).revision!;
      await app.close();
      app = undefined;

      const rename = runPackagedMachineCli(profile, [
        'project',
        'rename',
        projectId,
        renamed,
        '--expected-revision',
        before,
        '--idempotency-key',
        'packaged-native-rename',
        '--apply',
      ]) as { resultingRevision: string };
      app = await launchPackagedEditor(profile);
      page = await openEditorPage(app);
      await page
        .getByRole('button', { name: new RegExp(original) })
        .first()
        .click();
      await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      expect(await readHead()).toMatchObject({
        revision: rename.resultingRevision,
        bundle: { visual: { title: renamed } },
      });
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.locator('.project-library-card', { hasText: renamed })).toHaveCount(1);
      await expect(page.locator('.project-library-card', { hasText: original })).toHaveCount(0);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('grades a Desktop-placed still through the bundled CLI and undoes it exactly', async () => {
    test.setTimeout(120_000);
    const testInfo = test.info();
    mkdirSync(testInfo.outputDir, { recursive: true });
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-cli-grade-still-'));
    const title = 'CrossHostStillGradeFixture';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      let page = await openEditorPage(app);
      await createHostProject(page, title);
      // A 64-by-64 red and green PNG makes zero saturation observable in the rendered frame.
      const swatches = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAWElEQVR42u3PMQ0AMAgAMDTMAjamYuqnAwVI4OJrUgONurnq/LcqBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBASmQAMEkmktq+GmFwAAAABJRU5ErkJggg==',
        'base64',
      );
      await placePackagedMedia(page, 'GradeStill.png', 'image/png', swatches);
      const projectId = await activeCatalogId(page);
      const placed = page.locator('.timeline-clip[aria-label^="GradeStill,"]').first();
      const clipId = await placed.getAttribute('data-clip-id');
      if (clipId === null) throw new Error('The placed still has no clip identity.');

      type Head = {
        revision: string;
        bundle: {
          visual: {
            universalTimeline: {
              items: { id: string; trackId: string; elementKind: string; startUs: number }[];
            };
            clipColorGrades?: Record<string, unknown>;
          };
        };
      };
      const readHead = () =>
        invokeProjectHead(page, 'get', { version: 1, projectId }) as Promise<Head>;
      const findItem = (head: Head) =>
        head.bundle?.visual.universalTimeline?.items.find(({ id }) => id === clipId);
      await expect.poll(async () => findItem(await readHead())?.trackId).toBeDefined();
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      const before = await readHead();
      const item = findItem(before)!;
      expect(item.elementKind).toBe('video'); // The Desktop form of a saved still.
      await app.close();
      app = undefined;

      const scope = ['--project', projectId];
      const sample = (label: string, revision: string) => {
        const fileName = `${label}.png`;
        const output = join(profile, fileName);
        try {
          const result = runPackagedMachineCli(
            profile,
            [
              'monitor',
              'frame',
              '--start',
              String(item.startUs / 1_000_000 + 0.2),
              '--output',
              output,
              '--expected-revision',
              revision,
              ...scope,
            ],
            45_000,
          ) as { sha256: string };
          copyFileSync(output, testInfo.outputPath(fileName));
          return result;
        } catch (error) {
          if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string')
            throw new Error(`Could not sample the synthetic still. ${error.stdout.trim()}`, {
              cause: error,
            });
          throw error;
        }
      };
      const originalFrame = sample('grade-still-before', before.revision);
      const plan = runPackagedMachineCli(profile, [
        'edit',
        'prepare',
        'color.setClipGrade',
        '--clip',
        clipId,
        '--track',
        item.trackId,
        '--saturation',
        '0',
        '--expected-revision',
        before.revision,
        ...scope,
      ]);
      const planPath = join(profile, 'Reviewed still image grade.json');
      writeFileSync(planPath, JSON.stringify(plan), 'utf8');
      const apply = [
        'edit',
        'apply',
        planPath,
        '--expected-revision',
        before.revision,
        '--apply',
        ...scope,
      ];
      const applied = runPackagedMachineCli(profile, apply) as {
        receipt: { resultingRevision: string };
      };
      expect(runPackagedMachineCli(profile, apply)).toEqual(applied);
      const gradedFrame = sample('grade-still-after', applied.receipt.resultingRevision);
      expect(gradedFrame.sha256).not.toBe(originalFrame.sha256);

      app = await launchPackagedEditor(profile);
      page = await openEditorPage(app);
      await page
        .getByRole('button', { name: new RegExp(title) })
        .first()
        .click();
      await expect(page.locator(`.timeline-clip[data-clip-id="${clipId}"]`)).toBeVisible();
      const graded = await readHead();
      expect(graded.revision).toBe(applied.receipt.resultingRevision);
      expect(graded.bundle.visual.clipColorGrades?.[clipId]).toMatchObject({
        adjust: { saturation: 0 },
      });
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      await app.close();
      app = undefined;

      const undo = [
        'edit',
        'undo',
        planPath,
        '--expected-revision',
        graded.revision,
        '--apply',
        ...scope,
      ];
      const undone = runPackagedMachineCli(profile, undo) as {
        receipt: { resultingRevision: string };
      };
      expect(runPackagedMachineCli(profile, undo)).toEqual(undone);
      const restored = sample('grade-still-undone', undone.receipt.resultingRevision);
      expect(restored.sha256).toBe(originalFrame.sha256);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('splits a Desktop-placed asset clip through the bundled CLI and reopens its two source windows', async () => {
    test.setTimeout(120_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-cli-split-'));
    const title = 'CrossHostClipSplitFixture';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      let page = await openEditorPage(app);
      await createHostProject(page, title);
      await placePackagedVideo(page, 'NativeSplitSource.mp4');
      const projectId = await activeCatalogId(page);
      const firstClip = page.locator('.timeline-clip[aria-label^="NativeSplitSource,"]').first();
      const clipId = await firstClip.getAttribute('data-clip-id');
      if (clipId === null) throw new Error('The placed media has no clip identity.');
      type Clip = {
        id: string;
        assetId: string;
        startUs: number;
        sourceInUs: number;
        durationUs: number;
      };
      type Head = {
        revision: string;
        bundle: {
          timeline: {
            rootCompositionId: string;
            compositions: Record<string, { tracks: { id: string; clips: Clip[] }[] }>;
          };
          visual: {
            assets: Record<string, unknown>;
            pluginData: { 'joy.clipObjects': Record<string, string> };
          };
        };
      };
      const readHead = () =>
        invokeProjectHead(page, 'get', { version: 1, projectId }) as Promise<Head>;
      const tracksOf = (head: Head) => {
        const timeline = head.bundle?.timeline;
        return timeline?.compositions[timeline.rootCompositionId]?.tracks ?? [];
      };
      await expect
        .poll(async () =>
          tracksOf(await readHead()).some((track) => track.clips.some(({ id }) => id === clipId)),
        )
        .toBe(true);
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      const before = await readHead();
      const track = tracksOf(before).find((track) => track.clips.some(({ id }) => id === clipId))!;
      const clip = track.clips.find(({ id }) => id === clipId)!;
      const splitOffsetUs = Math.floor(clip.durationUs / 2);
      const splitAtUs = clip.startUs + splitOffsetUs;
      await app.close();
      app = undefined;

      const scope = ['--project', projectId];
      const plan = runPackagedMachineCli(profile, [
        'edit',
        'prepare',
        'timeline.splitClip',
        '--clip',
        clipId,
        '--track',
        track.id,
        '--at',
        String(splitAtUs / 1_000_000),
        '--expected-revision',
        before.revision,
        ...scope,
      ]) as { operation: { newClipId: string } };
      const rightClipId = plan.operation.newClipId;
      const planPath = join(profile, 'Reviewed desktop placement split.json');
      writeFileSync(planPath, JSON.stringify(plan), 'utf8');
      const apply = [
        'edit',
        'apply',
        planPath,
        '--expected-revision',
        before.revision,
        '--apply',
        ...scope,
      ];
      const applied = runPackagedMachineCli(profile, apply) as {
        receipt: { resultingRevision: string };
      };
      expect(runPackagedMachineCli(profile, apply)).toEqual(applied);

      app = await launchPackagedEditor(profile);
      page = await openEditorPage(app);
      await page
        .getByRole('button', { name: new RegExp(title) })
        .first()
        .click();
      await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      const split = await readHead();
      expect(split.revision).toBe(applied.receipt.resultingRevision);
      const restoredTrack = tracksOf(split).find((row) => row.id === track.id)!;
      expect(restoredTrack.clips).toEqual([
        { ...clip, durationUs: splitOffsetUs },
        {
          ...clip,
          id: rightClipId,
          startUs: splitAtUs,
          durationUs: clip.durationUs - splitOffsetUs,
          sourceInUs: clip.sourceInUs + splitOffsetUs,
        },
      ]);
      const controllers = split.bundle.visual.pluginData['joy.clipObjects'];
      expect(controllers[clipId]).toBe(before.bundle.visual.pluginData['joy.clipObjects'][clipId]);
      expect(controllers[rightClipId]).not.toBe(controllers[clipId]);
      expect(typeof controllers[rightClipId]).toBe('string');
      expect(split.bundle.visual.assets).toEqual(before.bundle.visual.assets);
      for (const id of [clipId, rightClipId]) {
        await expect(page.locator(`.timeline-clip[data-clip-id="${id}"]`)).toBeVisible();
      }
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('removes a Desktop-placed asset clip through the bundled CLI and reopens exact Undo', async () => {
    test.setTimeout(150_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-cli-remove-'));
    const title = 'CrossHostClipRemovalFixture';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      let page = await openEditorPage(app);
      await createHostProject(page, title);
      await placePackagedVideo(page, 'NativeRemoveSource.mp4');
      const projectId = await activeCatalogId(page);
      type SavedMediaHead = {
        revision: string;
        bundle: {
          timeline: {
            rootCompositionId: string;
            compositions: Record<
              string,
              { tracks: { id: string; clips: { id: string; assetId?: string }[] }[] }
            >;
          };
          visual: { assets: Record<string, unknown> };
        };
      };
      const readHead = () =>
        invokeProjectHead(page, 'get', { version: 1, projectId }) as Promise<SavedMediaHead>;
      const placed = () =>
        page.locator('.timeline-clip[aria-label^="NativeRemoveSource,"]').first();
      await expect(placed()).toBeVisible();
      const clipId = await placed().getAttribute('data-clip-id');
      if (clipId === null) throw new Error('The placed media has no clip identity.');
      const containingTrack = (head: SavedMediaHead) => {
        const timeline = head.bundle?.timeline;
        return timeline?.compositions[timeline.rootCompositionId]?.tracks.find(({ clips }) =>
          clips.some(({ id }) => id === clipId),
        );
      };
      await expect.poll(async () => containingTrack(await readHead())?.id).toBeTruthy();
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      const before = await readHead();
      const track = containingTrack(before)!;
      expect(track).toBeDefined();
      await app.close();
      app = undefined;

      const scope = ['--project', projectId];
      const reviewed = runPackagedMachineCli(profile, [
        'edit',
        'prepare',
        'timeline.removeClip',
        '--clip',
        clipId,
        '--track',
        track.id,
        '--expected-revision',
        before.revision,
        ...scope,
      ]);
      expect(reviewed).toMatchObject({
        kind: 'prepared-edit',
        baseRevision: before.revision,
        operation: { clipId, trackId: track.id, ripple: false },
      });
      const planPath = join(profile, 'Reviewed native removal.json');
      writeFileSync(planPath, JSON.stringify(reviewed), 'utf8');
      const apply = [
        'edit',
        'apply',
        planPath,
        '--expected-revision',
        before.revision,
        '--apply',
        ...scope,
      ];
      const removal = runPackagedMachineCli(profile, apply) as {
        receipt: { resultingRevision: string };
      };
      expect(runPackagedMachineCli(profile, apply)).toEqual(removal);

      app = await launchPackagedEditor(profile);
      page = await openEditorPage(app);
      await page
        .getByRole('button', { name: new RegExp(title) })
        .first()
        .click();
      await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      await expect(placed()).toHaveCount(0);
      const removed = await readHead();
      expect(removed.revision).toBe(removal.receipt.resultingRevision);
      expect(containingTrack(removed)).toBeUndefined();
      expect(removed.bundle.visual.assets).toEqual(before.bundle.visual.assets);
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      await app.close();
      app = undefined;

      const undo = [
        'edit',
        'undo',
        planPath,
        '--expected-revision',
        removal.receipt.resultingRevision,
        '--apply',
        ...scope,
      ];
      const restored = runPackagedMachineCli(profile, undo) as {
        receipt: { resultingRevision: string };
      };
      expect(runPackagedMachineCli(profile, undo)).toEqual(restored);
      app = await launchPackagedEditor(profile);
      page = await openEditorPage(app);
      await page
        .getByRole('button', { name: new RegExp(title) })
        .first()
        .click();
      await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      await expect(placed()).toBeVisible();
      expect(await readHead()).toMatchObject({ revision: restored.receipt.resultingRevision });
      expect((await readHead()).bundle).toEqual(before.bundle);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('reopens CLI-imported captions on the editable Classic timeline and exports a Desktop cue edit', async () => {
    test.setTimeout(120_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-cli-caption-'));
    const title = 'CrossHostCaptionFixture';
    const originalCue = 'حالا می‌رویم';
    const revisedCue = 'حالا برمی‌گردیم';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      let page = await openEditorPage(app);
      await createHostProject(page, title);
      const projectId = await activeCatalogId(page);
      const readHead = async () =>
        (await invokeProjectHead(page, 'get', { version: 1, projectId })) as {
          revision?: string;
          bundle?: {
            visual: {
              captionDocuments: Record<string, { segments: { textOverride?: string }[] }>;
            };
          };
        };
      await expect.poll(async () => (await readHead()).revision).toBeTruthy();
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      const before = (await readHead()).revision!;
      await app.close();
      app = undefined;

      const srt = join(profile, 'Synthetic Persian captions.srt');
      writeFileSync(srt, `\uFEFF1\r\n00:00:00,100 --> 00:00:01,250\r\n${originalCue}\r\n`, 'utf8');
      const scope = ['--project', projectId];
      const importArgs = [
        'caption',
        'import',
        srt,
        '--start',
        '2',
        '--expected-revision',
        before,
        '--idempotency-key',
        'windows-caption-round-trip',
        '--apply',
        ...scope,
      ];
      const imported = runPackagedMachineCli(profile, importArgs) as {
        clipId: string;
        documentId: string;
        resultingRevision: string;
      };
      expect(imported).toMatchObject({ baseRevision: before, cueCount: 1, replayed: false });
      expect(runPackagedMachineCli(profile, importArgs)).toEqual({ ...imported, replayed: true });
      expect(
        runPackagedMachineCli(profile, ['timeline', 'query', '--clip', imported.clipId, ...scope]),
      ).toMatchObject({
        baseRevision: imported.resultingRevision,
        items: [{ id: imported.clipId, elementKind: 'caption', startUs: 2_000_000 }],
      });

      app = await launchPackagedEditor(profile);
      page = await openEditorPage(app);
      await page
        .getByRole('button', { name: new RegExp(title) })
        .first()
        .click();
      await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      const clip = page.locator(`.timeline-clip[data-clip-id="${imported.clipId}"]`);
      await expect(clip).toBeVisible();
      await expect(clip).toHaveAttribute('data-element-kind', 'caption');
      await expect(clip).toHaveAttribute('data-start-us', '2000000');
      await openPanel(page, 'Captions');
      const cue = page.getByRole('textbox', { name: 'Caption text 1', exact: true });
      await expect(cue).toHaveValue(originalCue);
      await cue.fill(revisedCue);
      await cue.press('Tab');
      await expect
        .poll(
          async () =>
            (await readHead()).bundle?.visual.captionDocuments[imported.documentId]?.segments[0]
              ?.textOverride,
        )
        .toBe(revisedCue);
      const revised = (await readHead()).revision!;
      expect(revised).not.toBe(imported.resultingRevision);
      await app.close();
      app = undefined;

      const vtt = join(profile, 'Desktop cue revision.vtt');
      expect(
        runPackagedMachineCli(profile, [
          'caption',
          'export',
          '--clip',
          imported.clipId,
          '--expected-revision',
          revised,
          '--output',
          vtt,
          ...scope,
        ]),
      ).toMatchObject({ revision: revised, timeBase: 'clip-relative', cueCount: 1 });
      expect(readFileSync(vtt, 'utf8')).toContain(`00:00:00.100 --> 00:00:01.250\n${revisedCue}`);
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('scopes native Joy Code session commits to the current project revision and recovers after restart', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-joy-code-session-'));
    const title = 'JoyCodeScopeFixture';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createHostProject(page, title);
      const projectId = await activeCatalogId(page);
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      const head = (await invokeProjectHead(page, 'get', { version: 1, projectId })) as {
        revision: string;
      };
      expect(head.revision).toMatch(/^revision-/);
      const sessionId = 'synthetic-session';
      const timestamp = '2026-11-24T10:00:00.000Z';
      const record = {
        schemaVersion: 3,
        projectId,
        revision: 0,
        activeSessionId: sessionId,
        sessions: [
          {
            id: sessionId,
            createdAt: timestamp,
            updatedAt: timestamp,
            conversation: {
              version: 1,
              id: sessionId,
              status: 'draft',
              messages: [],
              updatedAt: timestamp,
            },
          },
        ],
        events: [],
      };
      const scope = {
        schemaVersion: 1,
        projectId,
        sessionId,
        expectedProjectRevision: head.revision,
      };
      const commit = {
        ...scope,
        expectedSessionRevision: null,
        sessionRevision: 'session-revision-one',
        operationId: 'synthetic-session-op',
        record,
      };
      expect(
        await invokeDesktopChannel(page, 'desktop.joy-code.session.commit', {
          ...commit,
          expectedProjectRevision: 'revision-outdated',
        }),
      ).toMatchObject({ status: 'stale-project' });
      expect(
        await invokeDesktopChannel(page, 'desktop.joy-code.session.read', scope),
      ).toMatchObject({ status: 'missing' });
      expect(
        await invokeDesktopChannel(page, 'desktop.joy-code.session.commit', commit),
      ).toMatchObject({ status: 'committed', projectId, sessionId });
      expect(
        await invokeDesktopChannel(page, 'desktop.joy-code.session.commit', commit),
      ).toMatchObject({ status: 'replayed', projectId, sessionId });
      await app.close();
      app = undefined;

      app = await launchPackagedEditor(profile);
      const reopened = await openEditorPage(app);
      expect(
        await invokeDesktopChannel(reopened, 'desktop.joy-code.session.read', scope),
      ).toMatchObject({
        status: 'ready',
        projectId,
        sessionId,
        projectRevision: head.revision,
        sessionRevision: commit.sessionRevision,
        record,
      });
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('opening Joy Code migrates a legacy conversation into the verified native project', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-joy-code-migration-'));
    const title = 'JoyCodeMigrationFixture';
    const sessionId = 'legacy-conversation-fixture';
    const timestamp = '2026-11-24T10:00:00.000Z';
    const message = {
      id: 'synthetic-note',
      role: 'user',
      body: 'Keep this local synthetic title note.',
      createdAt: timestamp,
    };
    const conversation = JSON.stringify({
      version: 1,
      id: sessionId,
      status: 'draft',
      messages: [message],
      updatedAt: timestamp,
    });
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      const page = await openEditorPage(app);
      await createHostProject(page, title);
      const projectId = await activeCatalogId(page);
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      const legacyKey = `joy-media.joy-code-conversation.v1:${projectId}`;
      await page.evaluate(
        ({ legacyKey, conversation }) => localStorage.setItem(legacyKey, conversation),
        { legacyKey, conversation },
      );
      await page
        .getByRole('button', { name: new RegExp(title) })
        .first()
        .click();
      await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      await openPanel(page, 'Joy Code');

      const readNative = async (currentPage: Page) => {
        const head = (await invokeProjectHead(currentPage, 'get', { version: 1, projectId })) as {
          kind: string;
          revision?: string;
        };
        if (head.kind !== 'found') return undefined;
        return invokeDesktopChannel(currentPage, 'desktop.joy-code.project.read', {
          schemaVersion: 1,
          projectId,
          expectedProjectRevision: head.revision,
        });
      };
      const expectedMigration = {
        status: 'ready',
        projectId,
        record: {
          schemaVersion: 3,
          projectId,
          activeSessionId: sessionId,
          sessions: [{ id: sessionId, conversation: { messages: [message] } }],
        },
      };
      await expect.poll(() => readNative(page)).toMatchObject(expectedMigration);
      expect(await page.evaluate((key) => localStorage.getItem(key), legacyKey)).toBe(conversation);
      await app.close();
      app = await launchPackagedEditor(profile);
      const reopened = await app.firstWindow();
      await reopened.waitForLoadState('domcontentloaded');
      await expect(reopened.getByRole('button', { name: 'File', exact: true })).toBeVisible();
      expect(await activeCatalogId(reopened)).toBe(projectId);
      await expect.poll(() => readNative(reopened)).toMatchObject(expectedMigration);
      expect(await reopened.evaluate((key) => localStorage.getItem(key), legacyKey)).toBe(
        conversation,
      );
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });

  test('keeps approved-head receipts and retirements terminal across a packaged restart', async () => {
    test.setTimeout(120_000);
    const profile = mkdtempSync(join(tmpdir(), 'joy-media-pkg-approved-head-'));
    const projectTitle = 'ApprovedHeadFixture';
    let app: ElectronApplication | undefined;
    try {
      app = await launchPackagedEditor(profile);
      let page = await openEditorPage(app);
      await createHostProject(page, projectTitle);
      const projectId = await activeCatalogId(page);
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Projects Library…', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
      const readHead = async () =>
        invokeProjectHead(page, 'get', { version: 1, projectId }) as Promise<{
          kind: string;
          revision?: string;
          bundle?: Record<string, unknown>;
        }>;
      const initial = await readHead();
      expect(initial.kind).toBe('found');
      if (initial.revision === undefined || initial.bundle === undefined)
        throw new Error('Packaged project did not expose its complete native head');
      const initialRevision = initial.revision;
      const initialBundle = initial.bundle;
      const approvedBundle = {
        ...initialBundle,
        visual: {
          ...(initialBundle.visual as Record<string, unknown>),
          title: 'Approved fixture winner',
        },
      };
      const approvedRequest = {
        version: 1,
        projectId,
        requestKey: 'e2e-approved-request',
        expectedRevision: initialRevision,
        policyDigest: 'e2e-policy-sha256',
        operationDigest: 'e2e-operation-sha256',
        bundle: approvedBundle,
      };

      await expect(readHead()).resolves.toEqual(initial);
      await expect(invokeProjectHead(page, 'receipt', approvedRequest)).resolves.toEqual({
        version: 1,
        kind: 'missing',
      });
      await expect(readHead()).resolves.toEqual(initial);

      const committed = (await invokeProjectHead(page, 'commit-approved', approvedRequest)) as {
        kind: string;
        receipt?: Record<string, unknown>;
      };
      expect(committed.kind).toBe('saved');
      if (committed.receipt === undefined) throw new Error('Approved commit omitted its receipt');
      const approvedReceipt = committed.receipt;
      await expect(invokeProjectHead(page, 'commit-approved', approvedRequest)).resolves.toEqual(
        committed,
      );
      await expect(invokeProjectHead(page, 'receipt', approvedRequest)).resolves.toEqual({
        version: 1,
        kind: 'found',
        receipt: approvedReceipt,
      });

      const changedRequest = {
        ...approvedRequest,
        bundle: {
          ...approvedBundle,
          visual: {
            ...(approvedBundle.visual as Record<string, unknown>),
            title: 'Changed same-key input',
          },
        },
      };
      await expect(invokeProjectHead(page, 'receipt', changedRequest)).resolves.toEqual({
        version: 1,
        kind: 'request-conflict',
      });
      await expect(invokeProjectHead(page, 'commit-approved', changedRequest)).resolves.toEqual({
        version: 1,
        kind: 'request-conflict',
      });

      const afterApproved = await readHead();
      if (afterApproved.revision === undefined || afterApproved.bundle === undefined)
        throw new Error('Approved project head disappeared');
      const retiredRequest = {
        ...approvedRequest,
        requestKey: 'e2e-retired-request',
        expectedRevision: afterApproved.revision,
        operationDigest: 'e2e-retired-operation-sha256',
        bundle: {
          ...afterApproved.bundle,
          visual: {
            ...(afterApproved.bundle.visual as Record<string, unknown>),
            title: 'Retired candidate',
          },
        },
      };
      await expect(invokeProjectHead(page, 'retire-approved', retiredRequest)).resolves.toEqual({
        version: 1,
        kind: 'retired',
      });
      await expect(invokeProjectHead(page, 'receipt', retiredRequest)).resolves.toEqual({
        version: 1,
        kind: 'retired',
      });
      const beforeLateCommit = await readHead();
      if (beforeLateCommit.revision === undefined || beforeLateCommit.bundle === undefined)
        throw new Error('Retired request changed or removed the native project head');
      await expect(invokeProjectHead(page, 'commit-approved', retiredRequest)).resolves.toEqual({
        version: 1,
        kind: 'request-conflict',
      });
      await expect(readHead()).resolves.toEqual(beforeLateCommit);
      await expect(
        invokeProjectHead(page, 'retire-approved', {
          ...retiredRequest,
          bundle: approvedBundle,
        }),
      ).resolves.toEqual({ version: 1, kind: 'request-conflict' });

      const freshRequest = {
        ...retiredRequest,
        requestKey: 'e2e-fresh-approved-request',
        expectedRevision: beforeLateCommit.revision,
        operationDigest: 'e2e-fresh-operation-sha256',
        bundle: {
          ...beforeLateCommit.bundle,
          visual: {
            ...(beforeLateCommit.bundle?.visual as Record<string, unknown>),
            title: 'Fresh approved winner',
          },
        },
      };
      const freshCommit = (await invokeProjectHead(page, 'commit-approved', freshRequest)) as {
        kind: string;
        receipt?: Record<string, unknown>;
      };
      expect(freshCommit.kind).toBe('saved');
      expect(freshCommit.receipt).toMatchObject({
        projectId,
        baseRevision: beforeLateCommit.revision,
      });
      await expect(invokeProjectHead(page, 'receipt', freshRequest)).resolves.toEqual({
        version: 1,
        kind: 'found',
        receipt: freshCommit.receipt,
      });

      const beforeRestart = await readHead();
      if (beforeRestart.revision === undefined || beforeRestart.bundle === undefined)
        throw new Error('Fresh approved project head disappeared');
      const externalBundle = {
        ...beforeRestart.bundle,
        visual: {
          ...(beforeRestart.bundle.visual as Record<string, unknown>),
          title: 'External newer winner',
        },
      };
      await app.close();
      app = undefined;
      const externalReceipt = commitHeadInSeparateProcess(profile, {
        projectId,
        requestKey: 'e2e-external-newer-head',
        expectedRevision: beforeRestart.revision,
        policyDigest: 'e2e-policy-sha256',
        operationDigest: 'e2e-external-operation-sha256',
        bundle: externalBundle,
      });

      app = await launchPackagedEditor(profile);
      page = await openEditorPage(app);
      await expect(invokeProjectHead(page, 'receipt', approvedRequest)).resolves.toEqual({
        version: 1,
        kind: 'found',
        receipt: approvedReceipt,
      });
      await expect(invokeProjectHead(page, 'receipt', retiredRequest)).resolves.toEqual({
        version: 1,
        kind: 'retired',
      });
      await expect(invokeProjectHead(page, 'receipt', freshRequest)).resolves.toEqual({
        version: 1,
        kind: 'found',
        receipt: freshCommit.receipt,
      });
      await expect(readHead()).resolves.toMatchObject({
        kind: 'found',
        revision: externalReceipt.resultingRevision,
        bundle: externalBundle,
      });
    } finally {
      await app?.close().catch(() => undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  });
});
