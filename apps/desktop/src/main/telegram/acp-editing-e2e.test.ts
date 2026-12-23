import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  validateJoyProjectV1,
  type JoyProjectV1,
  type SpikeProject,
} from '@joy-media/project-schema';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { createFolderProject } from '@joy-media/project-persistence/desktop';
import { LocalDatabase } from '../../store/local-database.js';
import {
  createProjectFolderPorts,
  type ProjectFolderWorkerClient,
} from '../../store/project-folder-service.js';
import { createProjectFolderWorkerRuntime } from '../../store/project-folder-worker.js';
import { SqliteTelegramStateStore } from '../../store/telegram-state.js';
import { createJoyAcpBridge, type JoyAcpBridge } from '../acp/joy-acp-bridge.js';
import type { JoyLiveMcpBridge } from '../acp/joy-live-mcp-bridge.js';
import { createIpcHandlers, dispatchIpcRequest } from '../ipc-handlers.js';
import { createMediaChannelHandlers, type MediaChannelDeps } from '../media-channel.js';
import {
  createElectronSecretStore,
  type SafeStorageLike,
} from '../secrets/electron-secret-store.js';
import type { TelegramHttpResponse, TelegramHttpTransport } from './bot-client.js';
import { createTelegramGateway, type TelegramSafeStorageLike } from './gateway.js';
import type { TelegramInlineKeyboardButton } from './types.js';

const require = createRequire(import.meta.url);
const BOT_TOKEN = '987654321:ZYXWVUTSRQPONMLKJIHGFEDCBA_0123456';
const CHAT_ID = '777000222';
const SENDER_ID = '777000222';
const EDITOR_ORIGIN = 'joy-media-app://renderer';
const NOW_ISO = '2026-12-21T20:30:00.000Z';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

function makeFakeSafeStorage(): TelegramSafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'dpapi-stub',
    encryptString: (plainText) => Buffer.from(`enc:${plainText}`, 'utf8'),
    decryptString: (encrypted) => encrypted.toString('utf8').replace(/^enc:/, ''),
  };
}

function makeStubLiveMcp(): JoyLiveMcpBridge {
  return {
    getMcpServerDescriptor: () => ({
      type: 'http' as const,
      name: 'joy-media-live',
      url: 'http://127.0.0.1:19999/mcp',
    }),
    setWriteApprovalPolicy: vi.fn(),
  } as unknown as JoyLiveMcpBridge;
}

function createThreeClipBundle(projectId: string): {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
  readonly bundle: ProjectDocumentBundle;
} {
  const timeline: SpikeProject = {
    schemaVersion: 0,
    id: projectId,
    rootCompositionId: 'comp-main',
    compositions: {
      'comp-main': {
        id: 'comp-main',
        name: 'Main',
        width: 320,
        height: 180,
        frameRate: { num: 30, den: 1 },
        durationUs: 15_000_000,
        tracks: [
          {
            id: 'V1',
            kind: 'video',
            family: 'visual',
            name: 'V1',
            order: 0,
            enabled: true,
            clips: [
              {
                id: 'clip-1',
                kind: 'video',
                assetId: 'asset-1',
                startUs: 0,
                durationUs: 3_000_000,
                sourceInUs: 0,
              },
              {
                id: 'clip-2',
                kind: 'video',
                assetId: 'asset-2',
                startUs: 3_000_000,
                durationUs: 3_000_000,
                sourceInUs: 0,
              },
              {
                id: 'clip-3',
                kind: 'video',
                assetId: 'asset-3',
                startUs: 6_000_000,
                durationUs: 3_000_000,
                sourceInUs: 0,
              },
            ],
          },
        ],
      },
    },
  };
  const visual: JoyProjectV1 = {
    schemaVersion: 1,
    id: projectId,
    title: 'Editing Pilot Project',
    settings: { defaultLocale: 'en' },
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    rootCompositionId: 'comp-main',
    assets: {
      'asset-1': { id: 'asset-1', kind: 'video', displayName: 'Clip1.mp4' },
      'asset-2': { id: 'asset-2', kind: 'video', displayName: 'Clip2.mp4' },
      'asset-3': { id: 'asset-3', kind: 'video', displayName: 'Clip3.mp4' },
    },
    compositions: {
      'comp-main': {
        id: 'comp-main',
        name: 'Main',
        width: 320,
        height: 180,
        pixelAspectRatio: { num: 1, den: 1 },
        frameRate: { num: 30, den: 1 },
        durationUs: 15_000_000,
        background: '#000000',
        tracks: [],
      },
    },
    variables: {},
    markers: [],
    visualObjects: {},
    captionDocuments: {},
    pluginData: {},
  };
  return {
    timeline,
    visual,
    bundle: {
      timeline,
      visual,
      lookInstances: {
        schemaVersion: 1,
        id: timeline.id,
        instances: {},
      },
    },
  };
}

/**
 * Loads production editor-web modules dynamically without violating `apps/desktop/tsconfig.json`'s `rootDir: "src"`.
 */
async function loadEditorWebModules() {
  const root = path.resolve(import.meta.dirname, '../../../../editor-web/src');
  const pkgRoot = path.resolve(import.meta.dirname, '../../../../../packages');
  const imp = (rel: string) => import(pathToFileURL(path.join(root, rel)).href);
  const impPkg = (rel: string) => import(pathToFileURL(path.join(pkgRoot, rel)).href);
  const [
    editorSessionMod,
    hydrationMod,
    previewMod,
    policyMod,
    coordinatorMod,
    bridgeMod,
    sessionNativeMod,
    nativeHostMod,
    headClientMod,
    approvedClientMod,
    visualRendererMod,
    headlessMod,
  ] = await Promise.all([
    imp('editor-session.ts'),
    imp('editor-session-hydration.ts'),
    imp('preview-frame-helpers.ts'),
    imp('agent-policy-settings.ts'),
    imp('joy-agent/session-coordinator.ts'),
    imp('joy-agent/channel-bridge.ts'),
    imp('joy-code-session-native-adapter.ts'),
    imp('desktop-joy-code-native-approval-host.ts'),
    imp('project-head-client.ts'),
    imp('native-approved-project-head-client.ts'),
    impPkg('visual-object-renderer/src/index.ts'),
    impPkg('renderer-headless/src/index.ts'),
  ]);
  return {
    EditorSession: editorSessionMod.EditorSession as new (
      storage: unknown,
      timeline: SpikeProject,
      visual: JoyProjectV1,
      seed?: unknown,
      writer?: unknown,
    ) => {
      readonly timelineProject: SpikeProject;
      readonly visualProject: JoyProjectV1;
      readonly projectRevisionId: string;
      dispatchTimeline(tx: unknown): unknown;
      undo(): void;
    },
    readCompleteEditorSessionBundle: hydrationMod.readCompleteEditorSessionBundle as (
      session: unknown,
    ) => ProjectDocumentBundle | undefined,
    renderFrameOptions: previewMod.renderFrameOptions as (
      visual: JoyProjectV1,
      timeline: SpikeProject,
      timeUs: number,
    ) => Record<string, unknown>,
    DEFAULT_AGENT_POLICY: policyMod.DEFAULT_AGENT_POLICY,
    createJoyCodeSessionCoordinator: coordinatorMod.createJoyCodeSessionCoordinator,
    createJoyCodeTelegramChannelBridge: bridgeMod.createJoyCodeTelegramChannelBridge,
    createDesktopJoyCodeProjectSessionNativeHost:
      sessionNativeMod.createDesktopJoyCodeProjectSessionNativeHost,
    createDesktopJoyCodeNativeApprovalHost: nativeHostMod.createDesktopJoyCodeNativeApprovalHost,
    ProjectHeadClient: headClientMod.ProjectHeadClient,
    createDesktopProjectHeadTransport: headClientMod.createDesktopProjectHeadTransport,
    NativeApprovedProjectHeadClient: approvedClientMod.NativeApprovedProjectHeadClient,
    buildRenderFrameIR: visualRendererMod.buildRenderFrameIR as (
      compId: string,
      timeUs: number,
      width: number,
      height: number,
      resolvedObjects: ReadonlyArray<{ readonly object: unknown; readonly transform: unknown }>,
      frameOpts: Record<string, unknown>,
    ) => unknown,
    renderHeadlessFrame: headlessMod.renderHeadlessFrame as (ir: unknown) => {
      readonly width: number;
      readonly height: number;
      readonly pixels: Uint8Array;
    },
  };
}

/**
 * Fake Qwen CLI emitting real `qwen.exe` 1.0.0-preview.2 `system.init`
 * (`tools: []`, `mcp_servers: []`, `permissionMode: 'dontAsk'`, matching model),
 * reading prompt over stdin just like real `CliStreamSession`, and counting model calls.
 */
function writeFakeQwenEditPlanner(dir: string): {
  readonly cliPath: string;
  readonly countFile: string;
} {
  const scriptPath = path.join(dir, 'fake-qwen-edit.mjs');
  const countFile = path.join(dir, 'qwen-call-count.txt');
  fs.writeFileSync(countFile, '0', 'utf8');
  fs.writeFileSync(
    scriptPath,
    `
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('1.0.0-preview.2');
  process.exit(0);
}
let prompt = '';
for await (const chunk of process.stdin) {
  prompt += chunk.toString('utf8');
}
const countFile = ${JSON.stringify(countFile)};
const prev = Number(fs.readFileSync(countFile, 'utf8').trim() || '0');
fs.writeFileSync(countFile, String(prev + 1), 'utf8');
const getFlag = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const model = getFlag('--model') || 'qwen3.5-flash';
const sessionId = getFlag('--resume') || '550e8400-e29b-41d4-a716-446655440999';
const permFlag = getFlag('--permission-mode');
const initPermMode = permFlag === 'dont_ask' ? 'dontAsk' : (permFlag || 'default');

let reply = '';
if (!prompt.includes('READ-ONLY COMPOSITION SNAPSHOT')) {
  reply = 'Replies-only mode: I cannot modify the timeline here.';
} else if (/marker named Review/i.test(prompt)) {
  reply = JSON.stringify({
    version: 1,
    kind: 'edit_plan',
    summary: 'Add Review marker at 00:00:02.',
    operations: [{ id: 'mk1', kind: 'marker.add', timeUs: 2_000_000, label: 'Review' }],
  });
} else if (/How many clips|question/i.test(prompt)) {
  reply = JSON.stringify({
    version: 1,
    kind: 'answer',
    text: 'There are 3 clips in this composition. Removing them keeps all source media intact.',
  });
} else if (/JOY TEST/i.test(prompt)) {
  reply = JSON.stringify({
    version: 1,
    kind: 'edit_plan',
    summary: 'Remove all 3 clips and add a 5s red JOY TEST title card at 00:00:00.',
    operations: [
      { id: 'rm1', kind: 'timeline.removeClip', clipHandle: 'clip_1' },
      { id: 'rm2', kind: 'timeline.removeClip', clipHandle: 'clip_2' },
      { id: 'rm3', kind: 'timeline.removeClip', clipHandle: 'clip_3' },
      {
        id: 'tc1',
        kind: 'title.insertCard',
        text: 'JOY TEST',
        startUs: 0,
        durationUs: 5_000_000,
        backgroundColor: '#FF0000',
        textColor: '#FFFFFF',
      },
    ],
  });
} else {
  reply = JSON.stringify({
    version: 1,
    kind: 'clarification',
    question: 'Please specify the exact clip, time, and title details.',
  });
}

const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
write({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  model,
  tools: [],
  mcp_servers: [],
  permissionMode: initPermMode,
});
write({
  type: 'assistant',
  session_id: sessionId,
  message: { model, content: [{ type: 'text', text: reply }] },
});
write({
  type: 'result',
  subtype: 'success',
  session_id: sessionId,
  is_error: false,
  result: reply,
});
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, 'qwen.cmd');
    fs.writeFileSync(cmdPath, `@ECHO off\r\n"%_prog%"  "%dp0%\\fake-qwen-edit.mjs" %*\r\n`, 'utf8');
    return { cliPath: cmdPath, countFile };
  }
  const shPath = path.join(dir, 'qwen');
  fs.writeFileSync(
    shPath,
    `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(scriptPath).href)});\n`,
    { mode: 0o755 },
  );
  return { cliPath: shPath, countFile };
}

/** Genuine JSON-RPC 2.0 ACP protocol peer via `@agentclientprotocol/sdk`. */
function writeFakeNativeAcpEditPeer(dir: string): string {
  const sdkEntry = pathToFileURL(require.resolve('@agentclientprotocol/sdk')).href;
  const peerPath = path.join(dir, 'fake-acp-edit-peer.mjs');
  fs.writeFileSync(
    peerPath,
    `
import { Readable, Writable } from 'node:stream';
import * as acp from ${JSON.stringify(sdkEntry)};

let currentModel = 'claude-sonnet-4';
const sessionId = 'acp-native-edit-001';
const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const modelOption = () => ({
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: currentModel,
  options: [{ value: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
});

const agent = acp
  .agent({ name: 'native-edit-peer' })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: { name: 'native-edit-peer', version: '1.0.0' },
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { resume: {} },
      _meta: { joyMedia: { repliesOnlyEnforced: true } },
    },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId,
    configOptions: [modelOption()],
  }))
  .onRequest(acp.methods.agent.session.resume, async () => ({
    sessionId,
    configOptions: [modelOption()],
  }))
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    if (ctx.params.configId === 'model' && typeof ctx.params.value === 'string') {
      currentModel = ctx.params.value;
    }
    return { configOptions: [modelOption()] };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const plan = JSON.stringify({
      version: 1,
      kind: 'edit_plan',
      summary: 'Add Native Peer marker at 00:00:03.',
      operations: [{ id: 'mk_acp', kind: 'marker.add', timeUs: 3_000_000, label: 'NativePeer' }],
    });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: plan },
      },
    });
    return { stopReason: 'end_turn' };
  })
  .connect(stream);
void agent;
`,
    'utf8',
  );
  return peerPath;
}

const dirsToCleanup: string[] = [];
const handlesToCleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (handlesToCleanup.length > 0) {
    await handlesToCleanup.pop()!();
  }
  while (dirsToCleanup.length > 0) {
    const d = dirsToCleanup.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // Ignore Windows handle lag
    }
  }
});

async function runFullEditingScenario(storageKind: 'catalog' | 'folder') {
  const dir = fs.mkdtempSync(path.join(tmpdir(), `joy-tg-edit-${storageKind}-`));
  dirsToCleanup.push(dir);
  const { cliPath, countFile } = writeFakeQwenEditPlanner(dir);
  const readModelCalls = () => Number(fs.readFileSync(countFile, 'utf8').trim());
  const editorWeb = await loadEditorWebModules();

  let nowMs = Date.parse(NOW_ISO);
  const dbPath = path.join(dir, 'profile.sqlite');
  const tgDbPath = path.join(dir, 'tg-state.sqlite');
  const localDatabase = new LocalDatabase({ filePath: dbPath });
  const tgDb = new DatabaseSync(tgDbPath);
  const telegramStateStore = new SqliteTelegramStateStore(tgDb, {
    now: () => new Date(nowMs).toISOString(),
    nowMs: () => nowMs,
  });
  const safeStorage = makeFakeSafeStorage();
  const secretStore = createElectronSecretStore(localDatabase, safeStorage as SafeStorageLike);

  const activeCatalogProjectId = `proj_${storageKind}_edit`;
  const fixture = createThreeClipBundle(activeCatalogProjectId);

  let folderRuntime: ReturnType<typeof createProjectFolderWorkerRuntime> | undefined;
  let folderSeq = 0;
  let folderWorkerHost: Pick<ProjectFolderWorkerClient, 'request'> | undefined;
  let folderPorts: ReturnType<typeof createProjectFolderPorts> | undefined;

  if (storageKind === 'catalog') {
    const saved = localDatabase.projectHeads.commit({
      projectId: activeCatalogProjectId,
      requestKey: 'head-init-catalog-1',
      expectedRevision: null,
      bundle: fixture.bundle,
      policyDigest: 'policy-init',
      operationDigest: 'op-init',
    });
    expect(saved.resultingRevision).toBeTruthy();
  } else {
    const projectsRoot = path.join(dir, 'projects');
    fs.mkdirSync(projectsRoot, { recursive: true });
    const created = await createFolderProject({
      catalogPath: dbPath,
      projectsRoot,
      title: 'Editing Pilot Project',
      originals: [],
      commit: {
        projectId: activeCatalogProjectId,
        requestKey: 'head-init-1',
        expectedRevision: null,
        bundle: fixture.bundle,
        policyDigest: 'policy-init',
        operationDigest: 'op-init',
      },
    });
    if (!created.ok) throw new Error(created.message);
    folderRuntime = createProjectFolderWorkerRuntime({ catalogPath: dbPath, projectsRoot });
    folderWorkerHost = {
      request: async (projectId, operation, payload) => {
        const resp = await folderRuntime!.dispatch({
          version: 1,
          requestId: `fw_${++folderSeq}`,
          projectId,
          operation,
          payload,
        });
        if (!resp) throw new Error('Folder worker returned undefined');
        return resp;
      },
    };
    folderPorts = createProjectFolderPorts(
      folderWorkerHost as ProjectFolderWorkerClient,
      localDatabase.projectHeads,
      localDatabase.projectDocuments,
    );
  }

  handlesToCleanup.push(async () => {
    if (folderRuntime !== undefined) {
      await folderRuntime
        .dispatch({
          version: 1,
          requestId: `fw_shutdown_${++folderSeq}`,
          projectId: activeCatalogProjectId,
          operation: 'shutdown',
          payload: {},
        })
        .catch(() => undefined);
    }
    tgDb.close();
    localDatabase.close();
  });

  const sentMessages: Array<{
    readonly method: string;
    readonly text: string;
    readonly messageId: number;
    readonly buttons?: readonly (readonly TelegramInlineKeyboardButton[])[];
  }> = [];
  let nextMsgId = 500;
  const transport: TelegramHttpTransport = async (req): Promise<TelegramHttpResponse> => {
    const method = req.url.split('/').pop() ?? '';
    const body = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
    if (method === 'getMe') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          result: { id: 987654321, is_bot: true, first_name: 'Edit Bot', username: 'joy_edit_bot' },
        }),
      };
    }
    if (method === 'getWebhookInfo') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          result: { url: '', has_custom_certificate: false, pending_update_count: 0 },
        }),
      };
    }
    if (method === 'getUpdates') {
      return await new Promise<TelegramHttpResponse>((_, reject) => {
        req.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });
    }
    if (method === 'sendMessage') {
      const msgId = ++nextMsgId;
      const markup = body['reply_markup'] as
        { inline_keyboard?: TelegramInlineKeyboardButton[][] } | undefined;
      sentMessages.push({
        method,
        text: String(body['text'] ?? ''),
        messageId: msgId,
        ...(markup?.inline_keyboard ? { buttons: markup.inline_keyboard } : {}),
      });
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          result: {
            message_id: msgId,
            date: Math.floor(nowMs / 1000),
            chat: { id: Number(body['chat_id'] ?? CHAT_ID), type: 'private' },
          },
        }),
      };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ ok: true, result: true }) };
  };

  const statusListeners = new Set<(s: unknown) => void>();
  const requestListeners = new Set<(r: unknown) => void>();

  const acpBridge: JoyAcpBridge = createJoyAcpBridge({
    cwd: () => dir,
    liveMcpBridge: () => makeStubLiveMcp(),
    acpBindings: localDatabase.acpBindings,
    profileId: () => 'default',
    resolveCliPath: (id) => (id === 'qwen' ? cliPath : null),
    checkAgentAuth: () => true,
  });

  const gateway = createTelegramGateway({
    profileId: 'default',
    stateStore: telegramStateStore,
    secretStore,
    safeStorage,
    transport,
    nowMs: () => nowMs,
    sleep: async () => undefined,
    onStatusChange: (status) => {
      const cloned = structuredClone(status);
      queueMicrotask(() => {
        for (const l of statusListeners) l(cloned);
      });
    },
    onCancelRemoteAcpRun: (run) => {
      void acpBridge.cancelRemotePrompt({
        remoteRunId: run.runId,
        requestId: run.requestId,
        conversationId: run.conversationId,
      });
    },
  });
  handlesToCleanup.push(() => gateway.shutdown());

  const mediaChannel = createMediaChannelHandlers({
    projectHeads: localDatabase.projectHeads,
    projectDocuments: localDatabase.projectDocuments,
    ...(folderPorts !== undefined
      ? {
          asyncProjectHeads: folderPorts.heads,
          asyncProjectDocuments: folderPorts.documents,
        }
      : {}),
  } as unknown as MediaChannelDeps);

  const handlers = createIpcHandlers({
    localDatabase,
    mediaChannel,
    secretStore,
    acpBridge,
    ...(folderWorkerHost !== undefined ? { folderWorker: folderWorkerHost } : {}),
    telegramGateway: gateway,
    telegramAcpBroker: acpBridge,
    profileId: 'default',
  } as never);

  const telegramSender = {
    windowId: 1,
    frameId: 1,
    origin: EDITOR_ORIGIN,
    isMainFrame: true as const,
    sendRequest: (req: unknown) => {
      const cloned = structuredClone(req);
      queueMicrotask(() => {
        for (const l of requestListeners) l(cloned);
      });
      return true;
    },
  };

  const invokeBridge = async (channel: string, payload?: unknown): Promise<unknown> => {
    const res = await dispatchIpcRequest(
      handlers,
      { origin: EDITOR_ORIGIN, channel, payload },
      { telegramSender },
    );
    if (!res.ok) throw new Error(res.error);
    return res.data;
  };

  const fakeDesktopBridge = {
    channels: [
      'desktop.joy-code.project.read',
      'desktop.joy-code.project.commit',
      'desktop.media.project.head.get',
      'desktop.media.project.head.inspect',
      'desktop.media.project.head.commit-approved',
      'desktop.media.project.head.retire-approved',
      'desktop.media.project.head.receipt',
    ],
    invoke: invokeBridge,
  };

  // Connect bot & confirm pairing
  const connected = await gateway.connectBot({ token: BOT_TOKEN });
  expect(connected.ok).toBe(true);
  const challenge = gateway.beginPairing();
  if (!challenge.ok) throw new Error('pairing failed');
  await gateway.processUpdateForTesting({
    update_id: 1,
    message: {
      message_id: 1,
      date: Math.floor(nowMs / 1000),
      chat: { id: CHAT_ID, type: 'private' },
      from: { id: SENDER_ID, is_bot: false, first_name: 'Owner' },
      text: `/start ${challenge.startToken}`,
    },
  });
  expect(
    gateway.confirmPairing({
      challengeId: challenge.challengeId,
      confirmationCode: challenge.confirmationCode,
    }).ok,
  ).toBe(true);

  const storage = createMemoryStorage();
  const writer = { fence: 1, assertActive: () => {} };
  const editorSession = new editorWeb.EditorSession(
    storage,
    fixture.timeline,
    fixture.visual,
    {},
    writer,
  );

  const headClient = new editorWeb.ProjectHeadClient({
    transport: editorWeb.createDesktopProjectHeadTransport(fakeDesktopBridge),
    store: { read: async () => undefined, write: async () => {}, clear: async () => {} },
  });
  const pendingApprovedStore = new Map<string, string>();
  const approvedClient = new editorWeb.NativeApprovedProjectHeadClient(
    {
      read: async (id: string) => pendingApprovedStore.get(id),
      stage: async (id: string, serialized: string) => {
        if (pendingApprovedStore.has(id)) return false;
        pendingApprovedStore.set(id, serialized);
        return true;
      },
      remove: async (id: string, expected: string) => {
        if (pendingApprovedStore.get(id) !== expected) return false;
        pendingApprovedStore.delete(id);
        return true;
      },
    },
    {
      commit: (request: unknown) =>
        fakeDesktopBridge.invoke('desktop.media.project.head.commit-approved', request),
      receipt: (request: unknown) =>
        fakeDesktopBridge.invoke('desktop.media.project.head.receipt', request),
      retire: (request: unknown) =>
        fakeDesktopBridge.invoke('desktop.media.project.head.retire-approved', request),
    },
  );
  const catalogEntry = {
    id: activeCatalogProjectId,
    title: 'Editing Pilot Project',
    timelineProjectId: fixture.timeline.id,
    visualProjectId: fixture.visual.id,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
  const nativeApprovalHost = editorWeb.createDesktopJoyCodeNativeApprovalHost({
    entry: catalogEntry,
    session: editorSession,
    writer,
    native: {
      get: (id: string) => headClient.get(id),
      submit: (req: unknown, canDispatch: () => boolean, stop?: AbortSignal) =>
        approvedClient.submit(req, canDispatch, stop),
      reconcile: (id: string, isCurrent: () => boolean) => approvedClient.reconcile(id, isCurrent),
    },
  });

  let confirmedNativeRev: string | undefined;
  const initialHead = await headClient.get(activeCatalogProjectId);
  if (initialHead.kind !== 'found') {
    throw new Error(
      `initialHead failed: ${JSON.stringify(initialHead)} | raw=${JSON.stringify(await invokeBridge('desktop.media.project.head.get', { version: 1, projectId: activeCatalogProjectId }))}`,
    );
  }
  confirmedNativeRev = initialHead.revision;

  const makeNativeSessionHost = () =>
    editorWeb.createDesktopJoyCodeProjectSessionNativeHost({
      bridge: fakeDesktopBridge,
      browserProjectId: fixture.timeline.id,
      catalogProjectId: activeCatalogProjectId,
      resolveNativeHead: async () => {
        const head = await headClient.get(activeCatalogProjectId);
        if (head.kind !== 'found') throw new Error(`missing head: ${JSON.stringify(head)}`);
        return {
          browserProjectId: fixture.timeline.id,
          catalogProjectId: activeCatalogProjectId,
          projectRevision: head.revision,
          mappingVerified: true,
        };
      },
    });
  const probeRead = await makeNativeSessionHost().readProject();
  if (
    (probeRead as { status?: string })?.status !== 'missing' &&
    (probeRead as { status?: string })?.status !== 'ready'
  ) {
    throw new Error(`probeRead failed: ${JSON.stringify(probeRead)}`);
  }

  const coordinator = editorWeb.createJoyCodeSessionCoordinator({
    browserProjectId: fixture.timeline.id,
    catalogProjectId: activeCatalogProjectId,
    storage,
    writer,
    nativeProjectSessionHostFactory: async () => makeNativeSessionHost(),
  });
  await coordinator.waitForNativeReady();
  if (coordinator.getSnapshot().nativeMode !== 'ready') {
    throw new Error(
      `coordinator nativeMode=${coordinator.getSnapshot().nativeMode} notice=${coordinator.getSnapshot().persistenceNotice}`,
    );
  }
  handlesToCleanup.push(() => coordinator.dispose());

  const recordedOutcomes: unknown[] = [];
  let inWrite = false;
  const channelBridge = editorWeb.createJoyCodeTelegramChannelBridge({
    coordinator,
    getEditorSession: () => editorSession,
    getEngineClient: () => undefined,
    getSettings: () => editorWeb.DEFAULT_AGENT_POLICY,
    getAcpSelection: () => ({ agentId: 'qwen', modelOptionId: 'qwen3.5-flash' }),
    getNativeApproval: () => ({
      host: nativeApprovalHost,
      catalogProjectId: activeCatalogProjectId,
      observedRevision: confirmedNativeRev,
      beginApprovedWrite: () => {
        if (inWrite) return undefined;
        inWrite = true;
        return () => {
          inWrite = false;
        };
      },
      acceptProjectedHead: async (
        _bundle: unknown,
        resultingRevision: string,
        isCurrent: () => boolean,
      ) => {
        if (!isCurrent()) return false;
        confirmedNativeRev = resultingRevision;
        return true;
      },
    }),
    transport: {
      isAvailable: () => true,
      getStatus: () => invokeBridge('desktop.telegram.status'),
      subscribeStatus: (listener: (s: unknown) => void) => {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
      subscribeRequests: (listener: (r: unknown) => void) => {
        requestListeners.add(listener);
        return () => requestListeners.delete(listener);
      },
      registerEditor: () => invokeBridge('desktop.telegram.editor.register'),
      unregisterEditor: async () => {
        await invokeBridge('desktop.telegram.editor.unregister');
        return true;
      },
      notifyLocalSwitch: async () => {
        await invokeBridge('desktop.telegram.editor.local-switch');
        return true;
      },
      sendOutcome: async (outcome: unknown) => {
        recordedOutcomes.push(outcome);
        const res = (await invokeBridge('desktop.telegram.channel.outcome', outcome)) as {
          readonly accepted: boolean;
        };
        return res.accepted;
      },
      listGrants: (scope: unknown) => invokeBridge('desktop.telegram.grants.list', scope),
      shareSession: (input: unknown) => invokeBridge('desktop.telegram.grants.share', input),
      revokeGrant: (grantId: string) => invokeBridge('desktop.telegram.grants.revoke', { grantId }),
      setLocalOnly: (localOnly: boolean) =>
        invokeBridge('desktop.telegram.set-local-only', { localOnly }),
      executeRemoteAcp: (req: unknown) => invokeBridge('desktop.telegram.acp.execute', req),
      cancelRemoteAcp: (req: unknown) => invokeBridge('desktop.telegram.acp.cancel', req),
      decideEditProposal: (input: unknown) =>
        invokeBridge('desktop.telegram.proposals.decide', input),
    },
    nowMs: () => nowMs,
  });
  handlesToCleanup.push(() => channelBridge.dispose());

  for (let i = 0; i < 30 && !channelBridge.getSnapshot().registered; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  expect(channelBridge.getSnapshot().registered).toBe(true);

  const sessionId = coordinator.getSnapshot().activeSessionId as string;
  let nextUid = 10;
  const sendTgText = async (text: string) => {
    const uid = ++nextUid;
    nowMs += 2_000;
    return gateway.processUpdateForTesting({
      update_id: uid,
      message: {
        message_id: uid,
        date: Math.floor(nowMs / 1000),
        chat: { id: CHAT_ID, type: 'private' },
        from: { id: SENDER_ID, is_bot: false, first_name: 'Owner' },
        text,
      },
    });
  };
  const tapTgButton = async (messageId: number, data: string) => {
    const uid = ++nextUid;
    nowMs += 2_000;
    return gateway.processUpdateForTesting({
      update_id: uid,
      callback_query: {
        id: `cb_${uid}`,
        from: { id: SENDER_ID, is_bot: false, first_name: 'Owner' },
        message: {
          message_id: messageId,
          date: Math.floor(nowMs / 1000),
          chat: { id: CHAT_ID, type: 'private' },
        },
        data,
      },
    });
  };
  const waitUntil = async (
    pred: () => boolean,
    label = 'async Telegram flow',
    timeoutMs = 15_000,
  ) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${label} | lastSent=${JSON.stringify(sentMessages.slice(-4))} | lastOutcomes=${JSON.stringify(recordedOutcomes.slice(-5))} | pendingProposals=${JSON.stringify(gateway.getStatus().pendingProposals)}`,
        );
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const selectSharedSession = async () => {
    const beforeLen = sentMessages.length;
    await sendTgText('/sessions');
    const picker = sentMessages.slice(beforeLen).find((m) => m.buttons !== undefined)!;
    const tapRes = await tapTgButton(picker.messageId, picker.buttons![0]![0]!.callback_data);
    if (gateway.getStatus().activeBinding === undefined) {
      throw new Error(
        `selectSharedSession did not bind: tapRes=${JSON.stringify(tapRes)} nativeMode=${coordinator.getSnapshot().nativeMode} outcomes=${JSON.stringify(recordedOutcomes)}`,
      );
    }
    expect(gateway.getStatus().activeBinding).toBeDefined();
  };

  // STEP 1: Replies-only share refuses marker edits (zero mutation!)
  await channelBridge.shareSession({
    sessionId,
    alias: 'Pilot',
    approvedRoute: {
      engineKind: 'acp',
      acpAgentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.5-flash',
      modelLabel: 'Qwen Code · Qwen3.5-Flash',
      configGeneration: 1,
      continuationMode: 'history',
      policy: 'replies-only',
    },
  });
  await selectSharedSession();
  const countBeforeRo = sentMessages.length;
  await sendTgText('Add a marker named Review at 00:00:02.');
  await waitUntil(() => sentMessages.length > countBeforeRo);
  expect(sentMessages.at(-1)!.text).toContain('Replies-only');
  expect(editorSession.visualProject.markers).toHaveLength(0);

  // STEP 2: Enable Timeline editing on desktop (fresh grant invalidates old binding!)
  await channelBridge.shareSession({
    sessionId,
    alias: 'Pilot',
    approvedRoute: {
      engineKind: 'acp',
      acpAgentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.5-flash',
      modelLabel: 'Qwen Code · Qwen3.5-Flash',
      configGeneration: 1,
      continuationMode: 'history',
      policy: 'timeline-editing',
      allowAutoSafeAdditions: true,
    },
  });
  expect(gateway.getStatus().activeBinding).toBeUndefined();
  await selectSharedSession();
  expect(gateway.getStatus().activeBinding?.policy).toBe('timeline-editing');
  expect(gateway.getStatus().activeBinding?.approvalMode).toBe('off');

  // STEP 3: Safe marker under /approve off waits for approval -> Reject leaves 0 markers
  const beforeSafeOff = sentMessages.length;
  await sendTgText('Add a marker named Review at 00:00:02.');
  await waitUntil(() => sentMessages.length > beforeSafeOff);
  const safeCard = sentMessages.at(-1)!;
  expect(safeCard.buttons?.[0]?.[0]?.text).toBe('Approve once');
  expect(editorSession.visualProject.markers).toHaveLength(0);
  await tapTgButton(safeCard.messageId, safeCard.buttons![0]![1]!.callback_data);
  expect(editorSession.visualProject.markers).toHaveLength(0);

  // STEP 4: /approve auto -> safe marker commits ONCE automatically!
  await sendTgText('/approve auto');
  expect(gateway.getStatus().activeBinding?.approvalMode).toBe('auto-safe');
  const beforeAutoMarker = sentMessages.length;
  await sendTgText('Add a marker named Review at 00:00:02.');
  await waitUntil(() => editorSession.visualProject.markers.length === 1);
  await waitUntil(() => sentMessages.length > beforeAutoMarker);
  expect(editorSession.visualProject.markers[0]).toMatchObject({
    label: 'Review',
    timeUs: 2_000_000,
  });

  // STEP 5: Question about removing clips mutates NOTHING!
  const revBeforeQ = editorSession.projectRevisionId;
  const beforeQ = sentMessages.length;
  await sendTgText('How many clips are in this composition?');
  await waitUntil(() => sentMessages.length > beforeQ);
  expect(editorSession.projectRevisionId).toBe(revBeforeQ);
  expect(editorSession.timelineProject.compositions['comp-main']!.tracks[0]!.clips).toHaveLength(3);

  // STEP 6: Keep /approve auto ON -> compound destructive 3-clip removal + red JOY TEST title card MUST wait for approval!
  const beforeDest = sentMessages.length;
  await sendTgText(
    'Remove all three timeline clips in this composition and add a five-second title card at 00:00:00 with a solid red #FF0000 background and centered white text JOY TEST. Keep all source media.',
  );
  await waitUntil(() => sentMessages.length > beforeDest);
  const destCard = sentMessages.at(-1)!;
  expect(destCard.buttons?.[0]?.[0]?.text).toBe('Approve once - remove 3 clips');
  expect(destCard.text).toContain('Source files remain intact.');
  expect(editorSession.timelineProject.compositions['comp-main']!.tracks[0]!.clips).toHaveLength(3);

  // Reject -> 0 writes
  await tapTgButton(destCard.messageId, destCard.buttons![0]![1]!.callback_data);
  expect(editorSession.timelineProject.compositions['comp-main']!.tracks[0]!.clips).toHaveLength(3);

  // STEP 7: Fresh proposal -> deliberate desktop edit -> stale approval blocked!
  const beforeStale = sentMessages.length;
  await sendTgText(
    'Remove all three timeline clips in this composition and add a five-second title card at 00:00:00 with a solid red #FF0000 background and centered white text JOY TEST. Keep all source media.',
  );
  await waitUntil(() => sentMessages.length > beforeStale);
  const staleCard = sentMessages.at(-1)!;
  editorSession.dispatchTimeline({
    id: 'desktop-drift-1',
    label: 'Desktop manual edit',
    commands: [
      {
        type: 'timeline.moveClip',
        payload: {
          compositionId: 'comp-main',
          trackId: 'V1',
          clipId: 'clip-3',
          newStartUs: 6_500_000,
        },
      },
    ],
  });
  const staleTap = await tapTgButton(staleCard.messageId, staleCard.buttons![0]![0]!.callback_data);
  expect(staleTap.stage).toBe('rejected');
  expect(editorSession.timelineProject.compositions['comp-main']!.tracks[0]!.clips).toHaveLength(3);
  editorSession.undo();
  expect(
    editorSession.timelineProject.compositions['comp-main']!.tracks[0]!.clips[0]!.startUs,
  ).toBe(0);

  // STEP 8: Fresh accurate proposal -> Owner taps Approve once -> ZERO second model call, 1 atomic commit!
  const beforeFinal = sentMessages.length;
  await sendTgText(
    'Remove all three timeline clips in this composition and add a five-second title card at 00:00:00 with a solid red #FF0000 background and centered white text JOY TEST. Keep all source media.',
  );
  await waitUntil(() => sentMessages.length > beforeFinal);
  const finalCard = sentMessages.at(-1)!;
  const modelCallsBeforeApprove = readModelCalls();

  const approveTap = await tapTgButton(
    finalCard.messageId,
    finalCard.buttons![0]![0]!.callback_data,
  );
  expect(approveTap.stage).toBe('delivered');
  expect(readModelCalls()).toBe(modelCallsBeforeApprove);

  // Duplicate callback is a no-op!
  const dupTap = await tapTgButton(finalCard.messageId, finalCard.buttons![0]![0]!.callback_data);
  expect(dupTap.disposition).toBe('stale-or-replayed-callback');

  // Verify REAL timeline & visual state + schema validity + headless pixel render!
  expect(validateJoyProjectV1(editorSession.visualProject)).toEqual([]);
  const allClipsAfter = editorSession.timelineProject.compositions['comp-main']!.tracks.flatMap(
    (t) => t.clips,
  );
  expect(allClipsAfter.some((c) => ['clip-1', 'clip-2', 'clip-3'].includes(c.id))).toBe(false);
  expect(Object.keys(editorSession.visualProject.assets)).toEqual([
    'asset-1',
    'asset-2',
    'asset-3',
  ]);
  expect(editorSession.visualProject.markers).toHaveLength(1);
  expect(editorSession.visualProject.markers[0]!.label).toBe('Review');

  const activeObjects = Object.values(editorSession.visualProject.visualObjects);
  const resolved = activeObjects.map((object) => ({ object, transform: object.transform }));
  const frameOpts = editorWeb.renderFrameOptions(
    editorSession.visualProject,
    editorSession.timelineProject,
    1_000_000,
  );
  const ir = editorWeb.buildRenderFrameIR('comp-main', 1_000_000, 320, 180, resolved, frameOpts);
  const rendered = editorWeb.renderHeadlessFrame(ir);
  expect(rendered.pixels[0]).toBe(255);
  expect(rendered.pixels[1]).toBe(0);
  expect(rendered.pixels[2]).toBe(0);
  expect(rendered.pixels[3]).toBe(255);
  let redPixels = 0;
  let whitePixels = 0;
  for (let p = 0; p < rendered.pixels.length; p += 4) {
    const r = rendered.pixels[p]!;
    const g = rendered.pixels[p + 1]!;
    const b = rendered.pixels[p + 2]!;
    if (r === 255 && g === 0 && b === 0) redPixels += 1;
    else if (r === 255 && g === 255 && b === 255) whitePixels += 1;
  }
  const totalPixels = rendered.width * rendered.height;
  expect(redPixels / totalPixels).toBeGreaterThan(0.9);
  expect(whitePixels).toBeGreaterThan(20);

  // Verify persisted native store matches (cold read from SQLite catalog / .joyproj folder!)
  const persistedHead = await headClient.get(activeCatalogProjectId);
  expect(persistedHead.kind).toBe('found');
  expect(persistedHead.revision).toBe(confirmedNativeRev);
  const persistedClips = persistedHead.bundle.timeline.compositions['comp-main']!.tracks.flatMap(
    (t: { readonly clips: readonly { readonly id: string }[] }) => t.clips,
  );
  expect(
    persistedClips.some((c: { readonly id: string }) =>
      ['clip-1', 'clip-2', 'clip-3'].includes(c.id),
    ),
  ).toBe(false);
  expect(persistedHead.bundle.visual.markers).toHaveLength(1);
  expect(Object.keys(persistedHead.bundle.visual.assets)).toEqual([
    'asset-1',
    'asset-2',
    'asset-3',
  ]);

  // STEP 9: 1 single Undo restores the exact 3 original clips and removes the title card!
  editorSession.undo();
  const restoredClips = editorSession.timelineProject.compositions['comp-main']!.tracks.flatMap(
    (t) => t.clips,
  );
  expect(restoredClips.map((c) => c.id)).toEqual(['clip-1', 'clip-2', 'clip-3']);
  expect(Object.keys(editorSession.visualProject.visualObjects)).toHaveLength(0);
  expect(editorSession.visualProject.markers).toHaveLength(1);
  expect(editorWeb.readCompleteEditorSessionBundle(editorSession)).toBeDefined();
}

describe('Joined ACP + Telegram Timeline Editing E2E (catalog SQLite, .joyproj folder, and native ACP peer)', () => {
  it('completes the full replies-only -> timeline-editing -> /approve -> destructive 3-clip + red JOY TEST -> pixel render -> persist -> 1 Undo flow on catalog SQLite', async () => {
    await runFullEditingScenario('catalog');
  }, 60_000);

  it('completes the full replies-only -> timeline-editing -> /approve -> destructive 3-clip + red JOY TEST -> pixel render -> persist -> 1 Undo flow on .joyproj folder store', async () => {
    await runFullEditingScenario('folder');
  }, 60_000);

  it('runs the agent-independent editing pipeline over a genuine native JSON-RPC ACP protocol peer (acp-stdio)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'joy-tg-native-acp-edit-'));
    dirsToCleanup.push(dir);
    const peerPath = writeFakeNativeAcpEditPeer(dir);
    const localDb = new LocalDatabase({ filePath: path.join(dir, 'acp.sqlite') });
    handlesToCleanup.push(() => localDb.close());

    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      liveMcpBridge: () => makeStubLiveMcp(),
      acpBindings: localDb.acpBindings,
      profileId: () => 'default',
      checkAgentAuth: () => true,
      resolveCliPath: (id) => (id === 'claude' ? process.execPath : null),
      resolveSpawnOverride: (agentId) =>
        agentId === 'claude' ? { command: process.execPath, args: [peerPath] } : undefined,
      resolveRemoteCapability: (agentId) =>
        agentId === 'claude'
          ? {
              agentId: 'claude',
              adapterKind: 'acp-stdio',
              supportsRemotePlanOnly: true,
              exactResumeSupported: true,
              historyContinuationSupported: true,
              toolRestrictionMechanism: 'acp-verified-replies-only',
              reason: 'Verified native JSON-RPC ACP test peer',
            }
          : undefined,
    });

    const res = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'rem_acp_1',
      requestId: 'req_acp_1',
      profileId: 'default',
      catalogProjectId: 'proj_acp',
      timelineProjectId: 'tl_acp',
      sessionId: 'sess_acp',
      conversationId: 'sess_acp',
      agentId: 'claude',
      adapterKind: 'acp-stdio',
      modelId: 'claude-sonnet-4',
      continuationMode: 'history',
      expectedConfigGeneration: 1,
      promptText: 'Add a marker named NativePeer at 00:00:03.',
      remoteSystemPromptOverride: 'Respond with JSON edit_plan.',
    });

    if (!res.ok) {
      throw new Error(`Native ACP peer failed: ${JSON.stringify(res)}`);
    }
    expect(res.ok).toBe(true);
    expect(res.replyText).toContain('"kind":"edit_plan"');
    expect(res.replyText).toContain('NativePeer');
    expect(res.modelId).toBe('claude-sonnet-4');
  }, 15_000);
});
