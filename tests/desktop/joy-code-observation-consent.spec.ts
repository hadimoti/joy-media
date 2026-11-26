import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import {
  PROVIDER_MEDIA_CAPABILITY_PROBE_ACK,
  PROVIDER_TOOL_PROBE_CONTINUATION_TOKEN,
} from '../../apps/editor-web/src/joy-agent/provider-capabilities.js';
import { featureActivationRoute } from '../../apps/editor-web/src/feature-architecture.js';
import { packagedUserHome, verifyPackagedLibraryRoot } from './support/packaged-profile.js';

const desktopRoot = resolve('apps/desktop');
const packageRoot = resolve(
  process.env.JOY_MEDIA_TEST_WORKING_DIRECTORY ?? join(desktopRoot, 'dist/joy-media-unpacked'),
);
const installedExecutable = process.env.JOY_MEDIA_TEST_EXECUTABLE;
const desktopRequire = createRequire(join(desktopRoot, 'package.json'));
const apiBaseUrl = `http://127.0.0.1:${process.env.JOY_MEDIA_E2E_API_PORT ?? '4174'}`;
const modelId = 'joy-stub-model';
const scenarioMarker = 'PACKAGED-OBSERVATION-CONSENT';
const observationPrompt = 'Review only the explicitly approved image evidence.';
const observationAnswer = 'The approved source samples show a multicolored test pattern.';
const fixtureVideo = resolve('packages/test-fixtures/media/video.mp4');

type JsonRecord = Record<string, unknown>;

interface NativeHead {
  readonly version: 1;
  readonly kind: 'found' | 'missing';
  readonly projectId: string;
  readonly revision?: string;
  readonly bundle?: {
    readonly timeline: {
      readonly rootCompositionId: string;
      readonly compositions: Readonly<
        Record<
          string,
          {
            readonly tracks: readonly {
              readonly id: string;
              readonly clips: readonly { readonly id: string; readonly assetId?: string }[];
            }[];
          }
        >
      >;
    };
    readonly [key: string]: unknown;
  };
}

interface EditScope {
  readonly assetId: string;
  readonly clipId: string;
  readonly trackId: string;
  readonly compositionId: string;
}

interface ImageSample {
  readonly mimeType: string;
  readonly bytes: Buffer;
  readonly sha256: string;
}

interface ModelRequest {
  readonly index: number;
  kind: 'control' | 'capability-image' | 'observation-image' | 'unexpected-image';
  readonly images: readonly ImageSample[];
  replyTool?: string;
  unexpectedToolReply?: JsonRecord;
}

interface LocalModel {
  readonly baseUrl: string;
  readonly receivedRequestCount: number;
  readonly requests: ModelRequest[];
  readonly failures: string[];
  close(): Promise<void>;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function records(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** Fixed diagnostic fields only; never retain tool payload, paths, prompts or error text. */
function describeUnexpectedToolReply(content: unknown): JsonRecord {
  if (typeof content !== 'string') return { shape: 'non-text' };
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return { shape: 'invalid-json' };
  }
  if (!isRecord(value)) return { shape: 'non-record' };
  const permittedCodes = new Set([
    'JOY_AGENT_RPC_CANONICAL_REJECTED',
    'JOY_AGENT_INVALID_PROPOSAL',
    'JOY_AGENT_VALIDATE_PROPOSAL_UNAVAILABLE',
    'JOY_AGENT_CANONICAL_COMPILER_REJECTED',
    'JOY_AGENT_HOST_REVOKED',
    'JOY_CODE_STALE_REVISION',
    'JOY_CODE_COMPOUND_TIMELINE_REJECTED',
  ]);
  const safeCode = (code: unknown) =>
    code === undefined
      ? 'missing'
      : typeof code === 'string' && permittedCodes.has(code)
        ? code
        : 'unrecognized';
  const safeBoolean = (flag: unknown) =>
    typeof flag === 'boolean' ? flag : 'missing-or-nonboolean';
  const facts = isRecord(value.facts) ? value.facts : undefined;
  return {
    shape: 'record',
    ok: safeBoolean(value.ok),
    applied: safeBoolean(value.applied),
    repairable: safeBoolean(value.repairable),
    code: safeCode(value.code),
    compilerCode: safeCode(facts?.compilerCode),
    operation: value.operation === 'validate_proposal' ? 'validate_proposal' : 'other-or-missing',
    field: value.field === 'operations' || value.field === 'run' ? value.field : 'other-or-missing',
  };
}

function userText(messages: readonly JsonRecord[]): string {
  const content = messages.findLast((message) => message.role === 'user')?.content;
  if (typeof content === 'string') return content;
  return records(content)
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('\n');
}

function imageSamples(messages: readonly JsonRecord[]): ImageSample[] {
  return messages.flatMap((message) =>
    records(message.content)
      .filter((part) => part.type === 'image_url')
      .map((part) => {
        const url = isRecord(part.image_url) ? part.image_url.url : undefined;
        const match =
          typeof url === 'string'
            ? /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/u.exec(url)
            : null;
        if (match === null) throw new Error('The fixture received a non-inline image.');
        const bytes = Buffer.from(match[2]!, 'base64');
        if (bytes.length === 0) throw new Error('The fixture received an empty image.');
        return {
          mimeType: match[1]!,
          bytes,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        };
      }),
  );
}

/**
 * The loopback protocol follows tooling/qa/stub-model/settings-flow-script.mjs and
 * the browser's fake-openai-provider tool sequence. The native provider broker is
 * untouched. Captured image bytes are only this test's newly imported synthetic
 * video; evidence attachments contain counts, digests and decode results.
 */
async function startLocalModel(scope: EditScope): Promise<LocalModel> {
  const requests: ModelRequest[] = [];
  const failures: string[] = [];
  let receivedRequestCount = 0;
  const server: Server = createServer(async (request, response) => {
    receivedRequestCount += 1;
    const respond = (status: number, body: unknown) => {
      response.writeHead(status, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'authorization, content-type',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      });
      response.end(JSON.stringify(body));
    };
    if (request.method === 'OPTIONS') return respond(200, {});
    if (request.method === 'GET' && request.url === '/v1/models')
      return respond(200, { object: 'list', data: [{ id: modelId, object: 'model' }] });
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions')
      return respond(404, { error: { message: 'Unknown fixture route.' } });
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        bytes += data.length;
        if (bytes > 32 * 1024 * 1024) throw new Error('Fixture request exceeded its bound.');
        chunks.push(data);
      }
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!isRecord(parsed) || parsed.model !== modelId)
        throw new Error('Unexpected fixture model or envelope.');
      const messages = records(parsed.messages);
      const text = userText(messages);
      const images = imageSamples(messages);
      const offered = records(parsed.tools).flatMap((tool) =>
        isRecord(tool.function) && typeof tool.function.name === 'string'
          ? [tool.function.name]
          : [],
      );
      const record: ModelRequest = { index: requests.length, kind: 'control', images };
      requests.push(record);
      const tool = (name: string, args: JsonRecord): JsonRecord => {
        if (!offered.includes(name)) throw new Error('The required fixture tool was not offered.');
        record.replyTool = name;
        return {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: `packaged-consent-${requests.length}`,
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        };
      };
      let message: JsonRecord;
      if (images.length > 0 && text.includes('synthetic image capability test')) {
        record.kind = 'capability-image';
        message = { role: 'assistant', content: PROVIDER_MEDIA_CAPABILITY_PROBE_ACK };
      } else if (images.length > 0 && text.startsWith(observationPrompt)) {
        record.kind = 'observation-image';
        const imageOnlyContent = messages.every(
          (entry) =>
            Array.isArray(entry.content) &&
            entry.content.every(
              (part: unknown) =>
                isRecord(part) &&
                ((part.type === 'text' && typeof part.text === 'string') ||
                  part.type === 'image_url'),
            ),
        );
        if (offered.length !== 0 || images.length > 4 || !imageOnlyContent)
          throw new Error('The private observation exceeded its image-only scope.');
        message = { role: 'assistant', content: observationAnswer };
      } else if (images.length > 0) {
        record.kind = 'unexpected-image';
        throw new Error('Image bytes arrived outside the named probe or private review.');
      } else if (text.includes('synthetic audio capability test')) {
        return respond(400, {
          error: { message: 'Audio is unsupported by this fixture.', code: 'unsupported_media' },
        });
      } else if (text.includes('synthetic video capability test')) {
        message = { role: 'assistant', content: PROVIDER_MEDIA_CAPABILITY_PROBE_ACK };
      } else if (offered.includes('joy_probe')) {
        message =
          messages.at(-1)?.role === 'tool'
            ? { role: 'assistant', content: PROVIDER_TOOL_PROBE_CONTINUATION_TOKEN }
            : tool('joy_probe', {});
      } else if (text.includes('plan-only text mode')) {
        message = { role: 'assistant', content: 'Plan-only text mode is available.' };
      } else if (text.includes(scenarioMarker)) {
        const replies = messages.filter((entry) => entry.role === 'tool');
        if (replies.length === 0) message = tool('read_project_context', { domain: 'overview' });
        else if (replies.length === 1) message = tool('read_project_context', { domain: 'assets' });
        else if (replies.length === 2)
          message = tool('media_observe', {
            assetId: scope.assetId,
            range: { startUs: 0, endUs: 3_000_000 },
            mode: 'overview',
            maxFrames: 4,
            maxMetadataBytes: 4096,
          });
        else if (replies.length === 3) {
          const raw = replies[2]!.content;
          const observation: unknown = typeof raw === 'string' ? JSON.parse(raw) : undefined;
          if (
            !isRecord(observation) ||
            !isRecord(observation.evidence) ||
            typeof observation.evidence.observationId !== 'string' ||
            typeof observation.evidence.manifestId !== 'string'
          )
            throw new Error('Native source observation did not return an evidence manifest.');
          message = tool('validate_proposal', {
            summary: 'Trim the synthetic source opening after owner approval.',
            operations: [
              {
                id: 'trim-native-source',
                dependsOn: [],
                kind: 'timeline.trimClip',
                compositionId: scope.compositionId,
                trackId: scope.trackId,
                clipId: scope.clipId,
                newStartUs: 0,
                newEndUs: 1_500_000,
              },
            ],
          });
        } else {
          record.unexpectedToolReply = describeUnexpectedToolReply(replies.at(-1)?.content);
          throw new Error('Unexpected additional agent turn after the prepared proposal.');
        }
      } else throw new Error('Unexpected fixture prompt.');
      respond(200, {
        id: `packaged-consent-response-${requests.length}`,
        object: 'chat.completion',
        model: modelId,
        choices: [
          {
            index: 0,
            message,
            finish_reason: Array.isArray(message.tool_calls) ? 'tool_calls' : 'stop',
          },
        ],
      });
    } catch (error) {
      failures.push(error instanceof Error ? error.message : 'Unknown fixture failure.');
      respond(503, { error: { message: 'The packaged consent fixture rejected this request.' } });
    }
  });
  server.keepAliveTimeout = 1000;
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('The fixture did not bind to a loopback TCP port.');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    get receivedRequestCount() {
      return receivedRequestCount;
    },
    requests,
    failures,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.closeAllConnections();
        server.close((error) => (error === undefined ? resolveClose() : rejectClose(error)));
      }),
  };
}

async function launchPackagedEditor(profile: string): Promise<ElectronApplication> {
  if (installedExecutable === undefined && !existsSync(join(packageRoot, 'package.json')))
    throw new Error('Provide the packaged executable and working directory before this test.');
  for (const name of ['downloads', 'temp', 'appdata', 'localappdata'])
    mkdirSync(join(profile, name), { recursive: true });
  const app = await electron.launch({
    executablePath: installedExecutable ?? (desktopRequire('electron') as string),
    cwd: packageRoot,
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
  // Fail closed before project creation, import, or provider configuration.
  return verifyPackagedLibraryRoot(app, profile);
}

async function openProjectAndImport(
  app: ElectronApplication,
): Promise<{ page: Page; scope: EditScope }> {
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  expect(page.url()).toMatch(/^joy-media-app:\/\/renderer\//u);
  await page.evaluate(() => localStorage.setItem('joy-media-session-token', 'joy-media-e2e-token'));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByPlaceholder('Project name').fill(`NativeConsent${Date.now()}`);
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
  // Same compact-hub route as wp29-r5-harness.openPanel('Assets') and the
  // passing packaged mixed-media journey; Assets is a tool within Create.
  const route = featureActivationRoute('media');
  if (route === undefined) throw new Error('No asset import feature route.');
  const hubLabel = route.hub === 'create' ? 'Create' : 'Enhance';
  const dockTab = page.locator(`.panel-tab[aria-label="${hubLabel}"]`).first();
  await expect(dockTab).toBeVisible();
  await dockTab.click();
  const hub = page.locator(`.feature-hub--${route.hub}`);
  if (!(await hub.isVisible())) {
    await page
      .locator('.app-menubar button.app-menu-trigger')
      .getByText('View', { exact: true })
      .click();
    await page.getByRole('menuitem', { name: hubLabel, exact: true }).click();
  }
  await expect(hub).toBeVisible();
  await hub.locator(`[data-feature-tool="${route.toolId}"]`).click();
  await expect(hub.getByRole('article', { name: 'Assets', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Import media' }).first().click();
  const drawer = page.getByRole('dialog', { name: 'Import media' });
  const name = `native-consent-${Date.now()}.mp4`;
  await drawer.locator('input[type="file"][aria-label="Media file"]').setInputFiles({
    name,
    mimeType: 'video/mp4',
    buffer: readFileSync(fixtureVideo),
  });
  await drawer.getByRole('button', { name: 'Confirm import' }).click();
  const card = page.locator('.asset-card').filter({ hasText: name });
  await expect(card).toHaveCount(1);
  const assetId = await card.getAttribute('data-asset-id');
  if (assetId === null) throw new Error('The native import did not expose its asset identity.');
  await card.getByRole('button', { name: `Add ${name} to timeline` }).click();
  const clip = page.locator('.timeline-clip[data-clip-id]').last();
  await expect(clip).toBeVisible();
  const clipId = await clip.getAttribute('data-clip-id');
  if (clipId === null) throw new Error('The imported clip has no identity.');
  const findScope = (head: NativeHead): EditScope | undefined => {
    const timeline = head.bundle?.timeline;
    if (timeline === undefined) return undefined;
    const composition = timeline.compositions[timeline.rootCompositionId];
    const track = composition?.tracks.find((entry) =>
      entry.clips.some((item) => item.id === clipId && item.assetId === assetId),
    );
    return track === undefined
      ? undefined
      : { assetId, clipId, trackId: track.id, compositionId: timeline.rootCompositionId };
  };
  await expect.poll(async () => findScope(await readHead(page))).toBeDefined();
  const scope = findScope(await readHead(page));
  if (scope === undefined)
    throw new Error('The native saved head did not contain the imported clip.');
  return { page, scope };
}

async function readHead(page: Page): Promise<NativeHead> {
  return page.evaluate(async () => {
    const active: unknown = JSON.parse(
      localStorage.getItem('joy-media.active-project.v1') ?? 'null',
    );
    if (typeof active !== 'object' || active === null || !('projectId' in active))
      throw new Error('No active synthetic project.');
    const bridge = (
      window as unknown as {
        joyDesktop: { invoke(channel: string, payload: unknown): Promise<NativeHead> };
      }
    ).joyDesktop;
    return bridge.invoke('desktop.media.project.head.get', {
      version: 1,
      projectId: active.projectId,
    });
  });
}

async function configureLocalModel(page: Page, baseUrl: string): Promise<void> {
  await page
    .getByRole('navigation', { name: 'Application menu' })
    .getByRole('button', { name: 'Joy Code', exact: true })
    .click();
  await page.getByRole('menuitem', { name: 'Open Joy Code', exact: true }).click();
  await page.locator('.app-menu-trigger').filter({ hasText: 'Joy Code' }).click();
  await page.getByRole('menuitem', { name: 'Joy Code Settings…', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Joy Code Settings' });
  await dialog.getByRole('button', { name: 'AI models', exact: true }).click();
  const connection = dialog.getByRole('button', { name: /Connection and sign-in/ }).first();
  if ((await connection.getAttribute('aria-expanded')) !== 'true') await connection.click();
  await dialog.locator('.joy-own-key select').first().selectOption('openai-compatible');
  await dialog.getByRole('textbox', { name: 'Service address (base URL)' }).fill(baseUrl);
  await dialog.getByLabel('Your API key').fill('synthetic-local-consent-key');
  await dialog
    .getByRole('checkbox', {
      name: 'I understand that custom services may log requests according to their own policy.',
    })
    .check();
  await dialog.getByRole('textbox', { name: 'Model ID' }).fill(modelId);
  await dialog.getByRole('button', { name: 'Connect model', exact: true }).click();
  await expect(dialog.getByText(/Connected successfully/)).toBeVisible({ timeout: 30_000 });
  // This sends only the product's explicit synthetic capability probes.
  await dialog.getByRole('button', { name: 'Check media support', exact: true }).click();
  await expect(
    dialog.locator('.agent-media-capability-result').getByText('Supported').first(),
  ).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Done' }).click();
}

test.describe('packaged Desktop private observation consent', () => {
  test.describe.configure({ mode: 'serial' });

  for (const decision of ['allow', 'cancel', 'revoke-policy'] as const) {
    test(
      decision === 'allow'
        ? 'shares decoded native source samples only after post-proposal consent without changing the saved edit'
        : decision === 'cancel'
          ? 'cancels native source review before transfer without image dispatch or saved-head mutation'
          : 'revokes an open native image review when media-read permission changes before Allow',
      async () => {
        test.setTimeout(180_000);
        const profile = mkdtempSync(join(tmpdir(), 'joy-packaged-observation-consent-'));
        let app: ElectronApplication | undefined;
        let model: LocalModel | undefined;
        let completed = false;
        const checkpoints: JsonRecord[] = [];
        let decodedImages: unknown = [];
        try {
          app = await launchPackagedEditor(profile);
          const { page, scope } = await openProjectAndImport(app);
          model = await startLocalModel(scope);
          await configureLocalModel(page, model.baseUrl);
          const localModel = model;
          const baseline = await readHead(page);
          expect(baseline.kind).toBe('found');
          expect(baseline.revision).toEqual(expect.any(String));
          const probes = localModel.requests.filter((entry) => entry.kind === 'capability-image');
          expect(probes).toHaveLength(1);
          expect(probes[0]!.images).toHaveLength(1);
          const observationRequests = () =>
            localModel.requests.filter((entry) => entry.kind === 'observation-image');
          let revokedRequestCounts: { received: number; completed: number } | undefined;
          const checkpoint = async (label: string, allowedRequests: number) => {
            expect(localModel.failures).toEqual([]);
            if (revokedRequestCounts !== undefined) {
              expect(localModel.receivedRequestCount).toBe(revokedRequestCounts.received);
              expect(localModel.requests).toHaveLength(revokedRequestCounts.completed);
            }
            expect(
              localModel.requests.filter((entry) => entry.kind === 'unexpected-image'),
            ).toEqual([]);
            expect(
              localModel.requests.filter((entry) => entry.kind === 'capability-image'),
            ).toHaveLength(1);
            expect(observationRequests()).toHaveLength(allowedRequests);
            const head = await readHead(page);
            expect(head).toEqual(baseline);
            checkpoints.push({
              label,
              receivedRequestCount: localModel.receivedRequestCount,
              requestCount: localModel.requests.length,
              ...(revokedRequestCounts === undefined ? {} : { revokedRequestCounts }),
              observationRequests: observationRequests().length,
              nativeRevision: head.revision,
              nativeHeadSha256: createHash('sha256').update(JSON.stringify(head)).digest('hex'),
            });
          };
          await checkpoint('after-explicit-capability-probe', 0);
          const composer = page.getByLabel('Message Joy Code');
          await composer.fill(
            `${scenarioMarker} Inspect the imported source video and trim its opening.`,
          );
          await composer.press('Enter');
          const preview = page.getByRole('region', { name: 'JOY Agent live proposal' });
          await expect(preview).toHaveAttribute('data-agent-preview-ready', 'true', {
            timeout: 45_000,
          });
          await expect(composer).toBeEditable();
          expect(
            localModel.requests.flatMap((entry) =>
              entry.replyTool === undefined || entry.replyTool === 'joy_probe'
                ? []
                : [entry.replyTool],
            ),
          ).toEqual([
            'read_project_context',
            'read_project_context',
            'media_observe',
            'validate_proposal',
          ]);
          const review = page.getByRole('region', { name: 'Optional image evidence review' });
          await expect(review).toBeVisible();
          // Proposal generation has finished. No source image can be sent merely
          // because the Worker finished or the optional review card is visible.
          await checkpoint('completed-proposal-before-consent', 0);
          await review.getByRole('button', { name: 'Review image scope', exact: true }).click();
          const consent = page.getByRole('region', { name: 'Review what JOY may share' });
          await expect(consent).toBeVisible();
          await expect(consent.getByText(modelId, { exact: false })).toBeVisible();
          await expect(consent.getByText('source', { exact: true })).toBeVisible();
          const selection = await consent.getByText(/^\d+ opaque items?$/u).innerText();
          const approvedCount = Number.parseInt(selection, 10);
          expect(approvedCount).toBeGreaterThan(0);
          expect(approvedCount).toBeLessThanOrEqual(4);
          await checkpoint('consent-open-before-decision', 0);

          if (decision === 'allow') {
            await consent.getByRole('button', { name: 'Allow this review', exact: true }).click();
            await expect(review).toHaveAttribute('data-observation-review-status', 'reviewed', {
              timeout: 45_000,
            });
            await expect(review.getByText(observationAnswer, { exact: true })).toBeVisible();
            await checkpoint('reviewed-after-explicit-allow', 1);
            const images = observationRequests()[0]!.images;
            expect(images).toHaveLength(approvedCount);
            for (const sample of images) {
              expect(sample.bytes.length).toBeGreaterThan(128);
              expect(sample.sha256).not.toBe(probes[0]!.images[0]!.sha256);
            }
            // Decode with the candidate's own Electron image decoder. The
            // committed 320x180 testsrc video is varied, unlike the 1px probe.
            const decoded = await app.evaluate(
              ({ nativeImage }, samples) =>
                samples.map((base64) => {
                  const image = nativeImage.createFromBuffer(Buffer.from(base64, 'base64'));
                  const size = image.getSize();
                  if (image.isEmpty()) return { ...size, empty: true, distinctColors: 0 };
                  const bitmap = image.resize({ width: 32 }).toBitmap();
                  const colors = new Set<number>();
                  for (let offset = 0; offset + 3 < bitmap.length; offset += 4)
                    colors.add(
                      (bitmap[offset]! << 16) | (bitmap[offset + 1]! << 8) | bitmap[offset + 2]!,
                    );
                  return { ...size, empty: false, distinctColors: colors.size };
                }),
              images.map((sample) => sample.bytes.toString('base64')),
            );
            decodedImages = decoded;
            for (const image of decoded) {
              expect(image.empty).toBe(false);
              expect(image.width).toBeGreaterThan(8);
              expect(image.height).toBeGreaterThan(8);
              expect(image.distinctColors).toBeGreaterThan(16);
            }
            await expect(preview).toHaveAttribute('data-agent-preview-ready', 'true');
            await expect(
              review.getByRole('button', { name: 'Allow this review', exact: true }),
            ).toHaveCount(0);
          } else if (decision === 'cancel') {
            await consent.getByRole('button', { name: 'Cancel review', exact: true }).click();
            await expect(consent).toHaveCount(0);
            await expect(review).toHaveCount(0);
            await checkpoint('cancelled-before-transfer', 0);
            // Keep the real app alive while a delayed extraction/dispatch could
            // surface. Closing it immediately would weaken this denial check.
            for (let quietCheck = 1; quietCheck <= 4; quietCheck += 1) {
              await page.waitForTimeout(500);
              await expect(consent).toHaveCount(0);
              await expect(review).toHaveCount(0);
              await checkpoint(`cancelled-live-check-${quietCheck}`, 0);
            }
          } else {
            // Revoke the captured review policy through the real Settings UI.
            // Count every received HTTP request, including a request whose body
            // has not completed, so a denied dispatch cannot hide in parsing.
            revokedRequestCounts = {
              received: localModel.receivedRequestCount,
              completed: localModel.requests.length,
            };
            await expect(review).toHaveAttribute(
              'data-observation-review-status',
              'consent-required',
            );
            await checkpoint('before-policy-revocation', 0);
            await page.locator('.app-menu-trigger').filter({ hasText: 'Joy Code' }).click();
            await page.getByRole('menuitem', { name: 'Joy Code Settings…', exact: true }).click();
            const dialog = page.getByRole('dialog', { name: 'Joy Code Settings' });
            await dialog
              .getByRole('button', { name: 'Tools and permissions', exact: true })
              .click();
            const permissions = dialog.getByRole('button', { name: /What Joy Code may change/ });
            if ((await permissions.getAttribute('aria-expanded')) !== 'true')
              await permissions.click();
            const mediaRead = dialog.getByRole('checkbox', {
              name: 'Read your media',
              exact: true,
            });
            await expect(mediaRead).toBeChecked();
            await mediaRead.uncheck();
            await expect(mediaRead).not.toBeChecked();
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
                    ? policy.allowedCapabilities.includes('assets.read')
                    : undefined;
                }),
              )
              .toBe(false);
            await dialog.getByRole('button', { name: 'Done' }).click();
            // The open card must survive Settings; a panel unmount must not
            // substitute for the controller's stale-authority denial at Allow.
            await expect(consent).toBeVisible();
            await expect(review).toHaveAttribute(
              'data-observation-review-status',
              'consent-required',
            );
            await checkpoint('policy-revoked-before-stale-allow', 0);
            await consent.getByRole('button', { name: 'Allow this review', exact: true }).click();
            await expect(review).toHaveAttribute('data-observation-review-status', 'cancelled');
            await expect(
              review.getByText('Image review was cancelled.', { exact: true }),
            ).toBeVisible();
            await expect(consent).toHaveCount(0);
            await checkpoint('stale-allow-cancelled-before-transfer', 0);
            for (let quietCheck = 1; quietCheck <= 4; quietCheck += 1) {
              await page.waitForTimeout(500);
              await expect(review).toHaveAttribute('data-observation-review-status', 'cancelled');
              await expect(consent).toHaveCount(0);
              await expect(review.getByText(observationAnswer, { exact: true })).toHaveCount(0);
              await checkpoint(`revoked-policy-live-check-${quietCheck}`, 0);
            }
          }
          await checkpoint('before-app-close', decision === 'allow' ? 1 : 0);
          await app.close();
          app = undefined;
          // The native process is now gone; a queued fire-and-forget transfer
          // cannot escape a final no-sharing checkpoint during shutdown.
          expect(localModel.failures).toEqual([]);
          if (revokedRequestCounts !== undefined) {
            expect(localModel.receivedRequestCount).toBe(revokedRequestCounts.received);
            expect(localModel.requests).toHaveLength(revokedRequestCounts.completed);
          }
          expect(observationRequests()).toHaveLength(decision === 'allow' ? 1 : 0);
          expect(localModel.requests.filter((entry) => entry.kind === 'unexpected-image')).toEqual(
            [],
          );
          checkpoints.push({
            label: 'after-native-process-close',
            receivedRequestCount: localModel.receivedRequestCount,
            requestCount: localModel.requests.length,
            ...(revokedRequestCounts === undefined ? {} : { revokedRequestCounts }),
            observationRequests: observationRequests().length,
          });
          completed = true;
        } finally {
          await app?.close().catch(() => undefined);
          await model?.close();
          await test.info().attach('packaged-observation-consent-evidence', {
            contentType: 'application/json',
            body: Buffer.from(
              JSON.stringify(
                {
                  decision,
                  packageRoot,
                  executable: installedExecutable ?? 'unpacked Electron package',
                  fixtureSha256: createHash('sha256')
                    .update(readFileSync(fixtureVideo))
                    .digest('hex'),
                  checkpoints,
                  decodedImages,
                  failures: model?.failures ?? [],
                  requests:
                    model?.requests.map(({ images, ...request }) => ({
                      ...request,
                      images: images.map((sample) => ({
                        mimeType: sample.mimeType,
                        bytes: sample.bytes.length,
                        sha256: sample.sha256,
                      })),
                    })) ?? [],
                  ...(completed ? {} : { preservedSyntheticProfile: profile }),
                },
                null,
                2,
              ),
            ),
          });
          if (completed) rmSync(profile, { recursive: true, force: true });
        }
      },
    );
  }
});
