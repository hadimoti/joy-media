import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalDatabase } from '../../store/local-database.js';
import { SqliteTelegramStateStore } from '../../store/telegram-state.js';
import { createElectronSecretStore } from '../secrets/electron-secret-store.js';
import type {
  TelegramHttpResponse,
  TelegramHttpTransport,
  TelegramMultipartHttpRequest,
  TelegramMultipartTransport,
} from './bot-client.js';
import { GENERATED_TELEGRAM_BOT_COMMANDS, renderTelegramHelp } from './command-registry.js';
import {
  createTelegramGateway,
  MAX_TELEGRAM_VIDEO_BYTES,
  TARGET_TELEGRAM_PREVIEW_BYTES,
  type CompressVideoForTelegramFn,
  type RunHeadlessExportCallback,
  type TelegramSafeStorageLike,
  type VerifiedExportDeliverable,
} from './gateway.js';
import { CHANNEL_CONTRACT_VERSION, type ChannelOutcome, type TelegramUpdate } from './types.js';

const BOT_TOKEN = '123456789:AAHfakeToken_ForExportDeliveryTests_1234567890';
const tempDirs: string[] = [];

function makeTempDir(prefix = 'joy-tg-export-'): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows handle lag.
    }
  }
});

async function drainReadable(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function makeDeliverableFromFile(
  filePath: string,
  overrides: Partial<VerifiedExportDeliverable> = {},
): VerifiedExportDeliverable {
  const real = realpathSync(filePath);
  const st = lstatSync(real);
  return {
    exportId: 'exp_test_1',
    canonicalOutputPath: real,
    fileName: path.basename(real),
    bytes: st.size,
    durationSec: 18,
    width: 1080,
    height: 1920,
    fps: 30,
    dev: st.dev,
    ino: st.ino,
    mtimeMs: st.mtimeMs,
    ...overrides,
  };
}

interface SentMessageCall {
  readonly method: string;
  readonly body: Record<string, unknown>;
}

interface SentUploadCall {
  readonly req: TelegramMultipartHttpRequest;
  readonly payload: Buffer;
}

async function createExportHarness(options?: {
  readonly compressVideoForTelegram?: CompressVideoForTelegramFn;
  readonly runHeadlessExport?: RunHeadlessExportCallback;
  readonly listVerifiedExports?: (scope?: {
    readonly catalogProjectId?: string;
    readonly projectId?: string;
  }) => readonly { readonly canonicalOutputPath: string; readonly fileName: string }[];
  readonly failUpload?: boolean;
  readonly attachSession?: boolean;
}) {
  let clockMs = 1_760_000_000_000;
  let nextUpdateId = 800;
  let nextMsgId = 1200;
  let activePromptReqId: string | undefined;

  const sentMessages: SentMessageCall[] = [];
  const sentUploads: SentUploadCall[] = [];
  const dir = makeTempDir();
  const db = new DatabaseSync(path.join(dir, 'state.sqlite3'));
  const stateStore = new SqliteTelegramStateStore(db, { nowMs: () => clockMs });
  const localDb = new LocalDatabase({ filePath: ':memory:' });
  const safeStorage: TelegramSafeStorageLike = {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
    getSelectedStorageBackend: () => 'dpapi',
  };
  const secretStore = createElectronSecretStore(localDb, safeStorage);

  const transport: TelegramHttpTransport = async (req) => {
    const method = req.url.split('/').pop() ?? '';
    const body = JSON.parse(req.body || '{}') as Record<string, unknown>;
    sentMessages.push({ method, body });
    if (method === 'getMe') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          result: { id: 123456789, is_bot: true, first_name: 'Joy', username: 'joy_test_bot' },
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
      return new Promise<TelegramHttpResponse>((_, reject) => {
        const abortErr = () => reject(new DOMException('Aborted', 'AbortError'));
        if (req.signal?.aborted) {
          abortErr();
          return;
        }
        req.signal?.addEventListener('abort', abortErr, { once: true });
      });
    }
    if (method === 'sendMessage' || method === 'editMessageText') {
      const msgId =
        method === 'editMessageText' ? Number(body['message_id'] ?? nextMsgId) : nextMsgId++;
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          result: {
            message_id: msgId,
            date: Math.floor(clockMs / 1000),
            chat: { id: Number(body['chat_id'] ?? 777), type: 'private' },
          },
        }),
      };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ ok: true, result: true }) };
  };

  const multipartTransport: TelegramMultipartTransport = vi.fn(async (req) => {
    if (options?.failUpload) {
      throw new Error('simulated network reset during upload');
    }
    const payload = await drainReadable(req.createBodyStream());
    sentUploads.push({ req, payload });
    return {
      status: 200,
      headers: {},
      body: JSON.stringify({
        ok: true,
        result: {
          message_id: nextMsgId++,
          date: Math.floor(clockMs / 1000),
          chat: { id: 777, type: 'private' },
        },
      }),
    };
  });

  const senderIdentity = {
    windowId: 1,
    frameId: 1,
    origin: 'joy-media-app://renderer',
    isMainFrame: true,
  };

  const gateway = createTelegramGateway({
    profileId: 'profile_1',
    stateStore,
    secretStore,
    safeStorage,
    transport,
    multipartTransport,
    nowMs: () => clockMs,
    ...(options?.compressVideoForTelegram !== undefined
      ? { compressVideoForTelegram: options.compressVideoForTelegram }
      : {}),
    ...(options?.runHeadlessExport !== undefined
      ? { runHeadlessExport: options.runHeadlessExport }
      : {}),
    ...(options?.listVerifiedExports !== undefined
      ? { listVerifiedExports: options.listVerifiedExports }
      : {}),
  });

  await gateway.connectBot({ token: BOT_TOKEN });
  const begin = gateway.beginPairing();
  if (!begin.ok) throw new Error('beginPairing failed');

  const sendUpdate = async (update: TelegramUpdate) => gateway.processUpdateForTesting(update);
  const sendText = async (text: string) =>
    sendUpdate({
      update_id: nextUpdateId++,
      message: {
        message_id: nextMsgId++,
        date: Math.floor(clockMs / 1000),
        chat: { id: '777', type: 'private' },
        from: { id: '777', is_bot: false, first_name: 'Owner' },
        text,
      },
    });
  const tapCallback = async (data: string, sourceMessageId: number) =>
    sendUpdate({
      update_id: nextUpdateId++,
      callback_query: {
        id: `cb_${nextUpdateId}`,
        from: { id: '777', is_bot: false, first_name: 'Owner' },
        message: {
          message_id: sourceMessageId,
          date: Math.floor(clockMs / 1000),
          chat: { id: '777', type: 'private' },
        },
        data,
      },
    });

  await sendText(`/start ${begin.startToken}`);
  const confirm = gateway.confirmPairing({
    challengeId: begin.challengeId,
    confirmationCode: begin.confirmationCode,
  });
  if (!confirm.ok) throw new Error('confirmPairing failed');

  gateway.shareSession({
    grantId: 'grant_1',
    catalogProjectId: 'cat_proj_1',
    timelineProjectId: 'tl_proj_1',
    sessionId: 'sess_1',
    alias: 'Project 15 Final Cut',
    approvedRoute: {
      engineKind: 'acp',
      acpAgentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      modelLabel: 'Qwen Code · Qwen3.8-Flash',
      configGeneration: 1,
      continuationMode: 'exact',
      bindingRefId: 'acpb_1',
      bindingRevision: 1,
      policy: 'timeline-editing',
      allowAutoSafeAdditions: true,
    },
  });

  const emitOutcome = (outcome: ChannelOutcome) => {
    gateway.receiveEditorOutcome(senderIdentity, outcome);
  };

  gateway.registerEditor({
    ...senderIdentity,
    sendRequest: (req) => {
      if (req.intent.kind === 'list') {
        queueMicrotask(() =>
          emitOutcome({
            version: CHANNEL_CONTRACT_VERSION,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'session-list',
            sessions: [
              {
                grantId: 'grant_1',
                alias: 'Project 15 Final Cut',
                modelLabel: 'Qwen Code · Qwen3.8-Flash',
                routeKind: 'acp',
                continuationMode: 'exact',
                policy: 'timeline-editing',
                allowAutoSafeAdditions: true,
              },
            ],
          }),
        );
      } else if (req.intent.kind === 'select') {
        queueMicrotask(() =>
          emitOutcome({
            version: CHANNEL_CONTRACT_VERSION,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'selected',
            bindingId: 'bind_1',
            grantId: 'grant_1',
            alias: 'Project 15 Final Cut',
            modelLabel: 'Qwen Code · Qwen3.8-Flash',
            routeKind: 'acp',
            continuationMode: 'exact',
            policy: 'timeline-editing',
            allowAutoSafeAdditions: true,
          }),
        );
      } else if (req.intent.kind === 'prompt') {
        activePromptReqId = req.requestId;
        queueMicrotask(() =>
          emitOutcome({
            version: CHANNEL_CONTRACT_VERSION,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'prompt-accepted',
            bindingId: 'bind_1',
            runId: 'run_1',
            epoch: 1,
            userMessageId: 'u_1',
            assistantMessageId: 'a_1',
            stage: 'dispatch-started',
          }),
        );
      }
      return true;
    },
  });

  if (options?.attachSession !== false) {
    await sendText('/sessions');
    const pickerCall = [...sentMessages]
      .reverse()
      .find((s) => s.method === 'sendMessage' && s.body['reply_markup']);
    const markup = pickerCall?.body['reply_markup'] as {
      inline_keyboard: Array<Array<{ callback_data: string }>>;
    };
    await tapCallback(markup.inline_keyboard[0]![0]!.callback_data, nextMsgId - 1);
    clockMs += 2_000;
  }

  return {
    dir,
    gateway,
    stateStore,
    secretStore,
    sentMessages,
    sentUploads,
    multipartTransport,
    sendText,
    completeActivePrompt: (text: string) => {
      if (!activePromptReqId) return;
      const reqId = activePromptReqId;
      activePromptReqId = undefined;
      emitOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: reqId,
        editorGeneration: 1,
        kind: 'prompt-completed',
        bindingId: 'bind_1',
        runId: 'run_1',
        messageId: 'a_1',
        text,
        kindDetail: 'answer',
      });
    },
    cleanup: async () => {
      await gateway.shutdown();
      db.close();
      localDb.close();
    },
  };
}

describe('Telegram /rc automatic export delivery & /export command', () => {
  it('registers /export in the Telegram command menu and contextual help', () => {
    expect(GENERATED_TELEGRAM_BOT_COMMANDS.some((c) => c.command === 'export')).toBe(true);
    const help = renderTelegramHelp('export');
    expect(help.plain).toContain('/export [encode|draft|master]');
  });

  it('streams verified MP4 <= 49 MiB directly via sendVideoStream with supports_streaming and safe caption', async () => {
    const h = await createExportHarness();
    try {
      const exportsDir = path.join(h.dir, 'exports');
      mkdirSync(exportsDir, { recursive: true });
      const mp4Path = path.join(exportsDir, 'project15-v123-final.mp4');
      const payloadBytes = Buffer.from('FAKE_MP4_HEADER_BYTES_FOR_STREAMING_TEST_0123456789');
      writeFileSync(mp4Path, payloadBytes);

      const record = makeDeliverableFromFile(mp4Path);
      const res = await h.gateway.deliverVerifiedExport({
        profileId: 'profile_1',
        catalogProjectId: 'cat_proj_1',
        projectId: 'tl_proj_1',
        sessionId: 'sess_1',
        record,
      });

      expect(res).toEqual({ sent: true, compressed: false });
      expect(h.sentUploads).toHaveLength(1);
      const upload = h.sentUploads[0]!;
      expect(new URL(upload.req.url).pathname).toContain('/sendVideo');
      expect(upload.req.file.fileName).toBe('project15-v123-final.mp4');
      expect(upload.payload.byteLength).toBe(upload.req.contentLength);
      expect(upload.payload.indexOf(payloadBytes)).toBeGreaterThan(0);

      const fields = new Map(upload.req.fields.map((f) => [f.name, f.value]));
      expect(fields.get('supports_streaming')).toBe('true');
      expect(fields.get('width')).toBe('1080');
      expect(fields.get('height')).toBe('1920');
      expect(fields.get('duration')).toBe('18');
      const caption = fields.get('caption') ?? '';
      expect(caption).toContain('project15-v123-final.mp4');
      expect(caption).toContain('1080×1920');
      // Zero raw local paths in caption
      expect(caption).not.toContain(h.dir);
    } finally {
      await h.cleanup();
    }
  });

  it('compresses MP4 > 49 MiB into a temp preview in os.tmpdir(), sends with preview caption, and always cleans up temp file', async () => {
    const observedTempPaths: string[] = [];
    const compressSpy = vi.fn<CompressVideoForTelegramFn>(async (input) => {
      observedTempPaths.push(input.outputPath);
      expect(input.targetBytes).toBe(TARGET_TELEGRAM_PREVIEW_BYTES);
      expect(path.dirname(input.outputPath).toLowerCase()).toBe(
        path.resolve(tmpdir()).toLowerCase(),
      );
      writeFileSync(input.outputPath, Buffer.from('COMPRESSED_PREVIEW_MP4_PAYLOAD'));
      return { ok: true };
    });

    const h = await createExportHarness({ compressVideoForTelegram: compressSpy });
    try {
      const exportsDir = path.join(h.dir, 'exports');
      mkdirSync(exportsDir, { recursive: true });
      const bigMp4Path = path.join(exportsDir, 'master-60mb.mp4');
      writeFileSync(bigMp4Path, Buffer.alloc(0));
      const overLimitBytes = MAX_TELEGRAM_VIDEO_BYTES + 2 * 1024 * 1024; // 51 MiB
      truncateSync(bigMp4Path, overLimitBytes);

      const record = makeDeliverableFromFile(bigMp4Path);
      const res = await h.gateway.deliverVerifiedExport({
        profileId: 'profile_1',
        catalogProjectId: 'cat_proj_1',
        projectId: 'tl_proj_1',
        sessionId: 'sess_1',
        record,
      });

      expect(res).toEqual({ sent: true, compressed: true });
      expect(compressSpy).toHaveBeenCalledTimes(1);
      expect(h.sentUploads).toHaveLength(1);
      const fields = new Map(h.sentUploads[0]!.req.fields.map((f) => [f.name, f.value]));
      const caption = fields.get('caption') ?? '';
      expect(caption).toContain('Telegram preview copy (full 51.0 MB master saved on desktop)');
      expect(caption).not.toContain(h.dir);
      // Temp preview file MUST be deleted after upload!
      expect(observedTempPaths).toHaveLength(1);
      expect(existsSync(observedTempPaths[0]!)).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  it('cleans up temp preview even on upload failure, and sends safe text notice with zero raw local path when ffmpeg fails', async () => {
    // Subcase A: Upload fails after compression -> temp file STILL cleaned up in finally
    const failedTempPaths: string[] = [];
    const hUploadFail = await createExportHarness({
      failUpload: true,
      compressVideoForTelegram: async (input) => {
        failedTempPaths.push(input.outputPath);
        writeFileSync(input.outputPath, Buffer.from('PREVIEW_BYTES'));
        return { ok: true };
      },
    });
    try {
      const bigFile = path.join(hUploadFail.dir, 'upload-fail.mp4');
      writeFileSync(bigFile, Buffer.alloc(0));
      truncateSync(bigFile, MAX_TELEGRAM_VIDEO_BYTES + 1024 * 1024);
      const res = await hUploadFail.gateway.deliverVerifiedExport({
        profileId: 'profile_1',
        catalogProjectId: 'cat_proj_1',
        projectId: 'tl_proj_1',
        sessionId: 'sess_1',
        record: makeDeliverableFromFile(bigFile),
      });
      expect(res.sent).toBe(false);
      expect(failedTempPaths).toHaveLength(1);
      expect(existsSync(failedTempPaths[0]!)).toBe(false);
    } finally {
      await hUploadFail.cleanup();
    }

    // Subcase B: ffmpeg unavailable -> safe text notice with basename/dimensions/size & ZERO raw local path
    const hNoFfmpeg = await createExportHarness({
      compressVideoForTelegram: async () => ({ ok: false, reason: 'ffmpeg-unavailable' }),
    });
    try {
      const bigFile = path.join(hNoFfmpeg.dir, 'large-master.mp4');
      writeFileSync(bigFile, Buffer.alloc(0));
      truncateSync(bigFile, 50 * 1024 * 1024);
      const beforeCount = hNoFfmpeg.sentMessages.length;

      const res = await hNoFfmpeg.gateway.deliverVerifiedExport({
        profileId: 'profile_1',
        catalogProjectId: 'cat_proj_1',
        projectId: 'tl_proj_1',
        sessionId: 'sess_1',
        record: makeDeliverableFromFile(bigFile),
      });
      expect(res).toEqual({ sent: false, compressed: false, reason: 'ffmpeg-unavailable' });
      expect(hNoFfmpeg.sentUploads).toHaveLength(0);
      const notice = hNoFfmpeg.sentMessages
        .slice(beforeCount)
        .find((m) => m.method === 'sendMessage');
      const noticeText = String(notice?.body['text'] ?? '');
      expect(noticeText).toContain('large-master.mp4');
      expect(noticeText).toContain('1080×1920');
      expect(noticeText).toContain('50.0 MB');
      expect(noticeText).not.toContain(hNoFfmpeg.dir);
    } finally {
      await hNoFfmpeg.cleanup();
    }
  });

  it('enforces fail-closed rejection on localOnly, paused, revoked grant, symlink/junction, .joyproj/.ssh paths, non-mp4, and TOCTOU mismatches', async () => {
    const h = await createExportHarness();
    try {
      const validFile = path.join(h.dir, 'good.mp4');
      writeFileSync(validFile, Buffer.from('VALID_MP4_DATA'));
      const validRecord = makeDeliverableFromFile(validFile);

      // 1. Non-.mp4 rejected
      const txtFile = path.join(h.dir, 'secret.txt');
      writeFileSync(txtFile, 'not a video');
      expect(
        await h.gateway.deliverVerifiedExport({
          profileId: 'profile_1',
          catalogProjectId: 'cat_proj_1',
          projectId: 'tl_proj_1',
          sessionId: 'sess_1',
          record: makeDeliverableFromFile(txtFile),
        }),
      ).toMatchObject({ sent: false, reason: 'non-mp4-rejected' });

      // 2. Inside .joyproj rejected
      const joyprojDir = path.join(h.dir, 'MyProject.joyproj', 'exports');
      mkdirSync(joyprojDir, { recursive: true });
      const insideJoyproj = path.join(joyprojDir, 'leak.mp4');
      writeFileSync(insideJoyproj, Buffer.from('LEAK'));
      expect(
        await h.gateway.deliverVerifiedExport({
          profileId: 'profile_1',
          catalogProjectId: 'cat_proj_1',
          projectId: 'tl_proj_1',
          sessionId: 'sess_1',
          record: makeDeliverableFromFile(insideJoyproj),
        }),
      ).toMatchObject({ sent: false, reason: 'disallowed-export-path' });

      // 3. Inside .ssh rejected
      const sshDir = path.join(h.dir, '.ssh');
      mkdirSync(sshDir, { recursive: true });
      const insideSsh = path.join(sshDir, 'fake.mp4');
      writeFileSync(insideSsh, Buffer.from('SECRET'));
      expect(
        await h.gateway.deliverVerifiedExport({
          profileId: 'profile_1',
          catalogProjectId: 'cat_proj_1',
          projectId: 'tl_proj_1',
          sessionId: 'sess_1',
          record: makeDeliverableFromFile(insideSsh),
        }),
      ).toMatchObject({ sent: false, reason: 'disallowed-export-path' });

      // 4. Symlink or Windows directory junction rejected
      const realTargetDir = path.join(h.dir, 'real-target');
      mkdirSync(realTargetDir, { recursive: true });
      const targetMp4 = path.join(realTargetDir, 'target.mp4');
      writeFileSync(targetMp4, Buffer.from('TARGET_MP4'));
      const linkDir = path.join(h.dir, 'junction-dir');
      symlinkSync(realTargetDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      const viaJunctionPath = path.join(linkDir, 'target.mp4');
      const targetStat = lstatSync(targetMp4);
      expect(
        await h.gateway.deliverVerifiedExport({
          profileId: 'profile_1',
          catalogProjectId: 'cat_proj_1',
          projectId: 'tl_proj_1',
          sessionId: 'sess_1',
          record: {
            exportId: 'exp_junc',
            canonicalOutputPath: viaJunctionPath,
            fileName: 'target.mp4',
            bytes: targetStat.size,
            durationSec: 5,
            width: 1080,
            height: 1920,
            fps: 30,
          },
        }),
      ).toMatchObject({ sent: false, reason: 'toctou-realpath-mismatch' });

      // Also test direct file symlink if OS permits creating file symlinks
      const fileLinkPath = path.join(h.dir, 'file-link.mp4');
      let fileSymlinkCreated = false;
      try {
        symlinkSync(targetMp4, fileLinkPath, 'file');
        fileSymlinkCreated = true;
      } catch {
        // Windows without Developer Mode may disallow file symlinks (EPERM).
      }
      if (fileSymlinkCreated) {
        expect(
          await h.gateway.deliverVerifiedExport({
            profileId: 'profile_1',
            catalogProjectId: 'cat_proj_1',
            projectId: 'tl_proj_1',
            sessionId: 'sess_1',
            record: {
              exportId: 'exp_symlink',
              canonicalOutputPath: fileLinkPath,
              fileName: 'file-link.mp4',
              bytes: targetStat.size,
              durationSec: 5,
              width: 1080,
              height: 1920,
              fps: 30,
            },
          }),
        ).toMatchObject({ sent: false, reason: 'symlink-rejected' });
      }

      // 5. Anti-TOCTOU size, mtimeMs, and ino mismatches rejected
      expect(
        await h.gateway.deliverVerifiedExport({
          profileId: 'profile_1',
          catalogProjectId: 'cat_proj_1',
          projectId: 'tl_proj_1',
          sessionId: 'sess_1',
          record: { ...validRecord, bytes: validRecord.bytes + 1 },
        }),
      ).toMatchObject({ sent: false, reason: 'toctou-size-mismatch' });

      expect(
        await h.gateway.deliverVerifiedExport({
          profileId: 'profile_1',
          catalogProjectId: 'cat_proj_1',
          projectId: 'tl_proj_1',
          sessionId: 'sess_1',
          record: { ...validRecord, mtimeMs: (validRecord.mtimeMs ?? 0) - 5_000 },
        }),
      ).toMatchObject({ sent: false, reason: 'toctou-mtime-mismatch' });

      expect(
        await h.gateway.deliverVerifiedExport({
          profileId: 'profile_1',
          catalogProjectId: 'cat_proj_1',
          projectId: 'tl_proj_1',
          sessionId: 'sess_1',
          record: { ...validRecord, ino: (validRecord.ino ?? 1) + 999 },
        }),
      ).toMatchObject({ sent: false, reason: 'toctou-ino-mismatch' });

      // 6. Wrong profileId / wrong projectId / wrong sessionId rejected
      expect(
        await h.gateway.deliverVerifiedExport({
          profileId: 'other_profile',
          catalogProjectId: 'cat_proj_1',
          projectId: 'tl_proj_1',
          sessionId: 'sess_1',
          record: validRecord,
        }),
      ).toMatchObject({ sent: false, reason: 'profile-mismatch' });

      expect(
        await h.gateway.deliverVerifiedExport({
          profileId: 'profile_1',
          catalogProjectId: 'cat_other',
          projectId: 'tl_other',
          sessionId: 'sess_1',
          record: validRecord,
        }),
      ).toMatchObject({ sent: false, reason: 'no-matching-grant' });

      // 7. Paused rejected
      h.gateway.pause();
      expect(
        await h.gateway.deliverVerifiedExport({
          profileId: 'profile_1',
          catalogProjectId: 'cat_proj_1',
          projectId: 'tl_proj_1',
          sessionId: 'sess_1',
          record: validRecord,
        }),
      ).toMatchObject({ sent: false, reason: 'paused' });
      await h.gateway.resume();

      // 8. localOnly rejected
      h.gateway.setLocalOnlyPolicy(true);
      expect(
        await h.gateway.deliverVerifiedExport({
          profileId: 'profile_1',
          catalogProjectId: 'cat_proj_1',
          projectId: 'tl_proj_1',
          sessionId: 'sess_1',
          record: validRecord,
        }),
      ).toMatchObject({ sent: false, reason: 'local-only-policy' });
      h.gateway.setLocalOnlyPolicy(false);
      await h.gateway.resume();

      // 9. Revoked grant rejected
      h.gateway.revokeSessionGrant('grant_1');
      expect(
        await h.gateway.deliverVerifiedExport({
          profileId: 'profile_1',
          catalogProjectId: 'cat_proj_1',
          projectId: 'tl_proj_1',
          sessionId: 'sess_1',
          record: validRecord,
        }),
      ).toMatchObject({ sent: false, reason: 'no-matching-grant' });

      expect(h.sentUploads).toHaveLength(0);
    } finally {
      await h.cleanup();
    }
  });

  it('routes /export [encode|draft|master], handles missing binding/runner cleanly, and preserves verified export basename in Joy Code replies', async () => {
    // Subcase A: No binding selected
    const hUnbound = await createExportHarness({ attachSession: false });
    try {
      const noBindRes = await hUnbound.sendText('/export');
      expect(noBindRes.disposition).toBe('export-no-binding');
    } finally {
      await hUnbound.cleanup();
    }

    // Subcase B: Bound session, no export runner injected
    const hNoRunner = await createExportHarness();
    try {
      const invalidRes = await hNoRunner.sendText('/export ultra');
      expect(invalidRes.disposition).toBe('export-invalid-args');
      const noRunnerRes = await hNoRunner.sendText('/export draft');
      expect(noRunnerRes.disposition).toBe('export-runner-unavailable');
    } finally {
      await hNoRunner.cleanup();
    }

    // Subcase C: Bound session + runHeadlessExport wired -> renders, delivers MP4, AND preserves basename in subsequent Joy Code reply!
    let renderedPath = '';
    const runHeadlessExport = vi.fn<RunHeadlessExportCallback>(async (input) => {
      const outDir = path.join(h.dir, 'exports');
      mkdirSync(outDir, { recursive: true });
      renderedPath = path.join(outDir, input.suggestedFileName);
      writeFileSync(renderedPath, Buffer.from(`MP4_${input.profile}_CONTENT`));
      return makeDeliverableFromFile(renderedPath);
    });

    const h = await createExportHarness({ runHeadlessExport });
    try {
      const exportRes = await h.sendText('/export master');
      expect(exportRes.disposition).toBe('export-delivered');
      expect(runHeadlessExport).toHaveBeenCalledTimes(1);
      const callArg = runHeadlessExport.mock.calls[0]![0];
      expect(callArg).toMatchObject({
        profileId: 'profile_1',
        catalogProjectId: 'cat_proj_1',
        projectId: 'tl_proj_1',
        sessionId: 'sess_1',
        profile: 'master',
      });
      expect(callArg.suggestedFileName).toMatch(/^project-15-final-cut-\d{8}-\d{6}\.mp4$/);
      expect(h.sentUploads).toHaveLength(1);

      // Now simulate a Joy Code turn whose final reply mentions the exact verified export path:
      // Telegram MUST receive the full summary with basename instead of "View this reply on desktop."!
      const promptRes = await h.sendText('Summarize the export.');
      expect(promptRes.disposition).toBe('prompt-in-flight');
      const beforeReplyCount = h.sentMessages.length;
      h.completeActivePrompt(
        `Finished rendering all 3 scenes cleanly to ${renderedPath} (1080x1920, 30fps).`,
      );
      await new Promise((r) => setTimeout(r, 50));

      const replyMsg = h.sentMessages
        .slice(beforeReplyCount)
        .find((m) => m.method === 'sendMessage');
      const replyText = String(replyMsg?.body['text'] ?? '');
      expect(replyText).toContain('Finished rendering all 3 scenes cleanly');
      expect(replyText).toContain(path.basename(renderedPath));
      expect(replyText).not.toContain(h.dir);
      expect(replyText).not.toBe('View this reply on desktop.');

      // Meanwhile, a reply mentioning an arbitrary unverified local path MUST STILL be censored!
      const promptRes2 = await h.sendText('Show another path.');
      expect(promptRes2.disposition).toBe('prompt-in-flight');
      const beforeReply2 = h.sentMessages.length;
      h.completeActivePrompt(
        `Exported ${renderedPath} but also read D:\\Private\\secrets.env on disk.`,
      );
      await new Promise((r) => setTimeout(r, 50));

      const replyMsg2 = h.sentMessages.slice(beforeReply2).find((m) => m.method === 'sendMessage');
      expect(String(replyMsg2?.body['text'] ?? '')).toBe('View this reply on desktop.');
    } finally {
      await h.cleanup();
    }
  });

  it('redacts raw local paths when /export runner throws and supports external listVerifiedExports scoped to the active project', async () => {
    const hErr = await createExportHarness({
      runHeadlessExport: async () => {
        throw new Error(
          'ffmpeg crashed reading C:\\Users\\Hadi\\Secret\\project.joyproj\\clip.mov',
        );
      },
    });
    try {
      const before = hErr.sentMessages.length;
      const failRes = await hErr.sendText('/export encode');
      expect(failRes.disposition).toBe('export-failed');
      const notices = hErr.sentMessages
        .slice(before)
        .filter((m) => m.method === 'sendMessage')
        .map((m) => String(m.body['text'] ?? ''));
      expect(notices.some((t) => t.includes('Export failed on desktop'))).toBe(true);
      for (const text of notices) {
        expect(text).not.toContain('C:\\Users\\Hadi');
        expect(text).not.toContain('.joyproj');
      }
    } finally {
      await hErr.cleanup();
    }

    // External listVerifiedExports scoped to active project preserves basename for matching project ONLY
    const registryPath = 'E:\\Exports\\scoped-registry-video.mp4';
    const hScoped = await createExportHarness({
      listVerifiedExports: (scope) =>
        scope?.catalogProjectId === 'cat_proj_1' && scope?.projectId === 'tl_proj_1'
          ? [{ canonicalOutputPath: registryPath, fileName: 'scoped-registry-video.mp4' }]
          : [],
    });
    try {
      const p1 = await hScoped.sendText('Where is the export?');
      expect(p1.disposition).toBe('prompt-in-flight');
      const before = hScoped.sentMessages.length;
      hScoped.completeActivePrompt(`Saved final video to ${registryPath} cleanly.`);
      await new Promise((r) => setTimeout(r, 50));
      const replyMsg = hScoped.sentMessages.slice(before).find((m) => m.method === 'sendMessage');
      const replyText = String(replyMsg?.body['text'] ?? '');
      expect(replyText).toContain('scoped-registry-video.mp4');
      expect(replyText).not.toContain('E:\\Exports');
    } finally {
      await hScoped.cleanup();
    }
  });

  it('P2-1b: scrubs secret tokens (pattern & secretStore) appearing in export filenames to export.mp4 in both caption and multipart filename (<= 49 MiB and > 49 MiB)', async () => {
    const leakedSecret = 'sk-proj-abcdef0123456789abcdef012345';
    const storedSecret = 'joyCustomSecretToken_9988776655443322';

    // Subcase A: <= 49 MiB direct upload with secret from secretStore in filename
    const hSmall = await createExportHarness();
    try {
      await hSmall.secretStore.set('provider.test.secret', storedSecret);
      const exportsDir = path.join(hSmall.dir, 'exports');
      mkdirSync(exportsDir, { recursive: true });
      const secretMp4 = path.join(exportsDir, `reel-${storedSecret}.mp4`);
      writeFileSync(secretMp4, Buffer.from('DIRECT_SECRET_FILENAME_MP4'));

      const res = await hSmall.gateway.deliverVerifiedExport({
        profileId: 'profile_1',
        catalogProjectId: 'cat_proj_1',
        projectId: 'tl_proj_1',
        sessionId: 'sess_1',
        record: makeDeliverableFromFile(secretMp4),
      });
      expect(res).toEqual({ sent: true, compressed: false });
      expect(hSmall.sentUploads).toHaveLength(1);
      const upload = hSmall.sentUploads[0]!;
      expect(upload.req.file.fileName).toBe('export.mp4');
      const fields = new Map(upload.req.fields.map((f) => [f.name, f.value]));
      const caption = fields.get('caption') ?? '';
      expect(caption).toContain('export.mp4');
      expect(caption).not.toContain(storedSecret);
      expect(upload.payload.toString('utf8')).not.toContain(storedSecret);
    } finally {
      await hSmall.cleanup();
    }

    // Subcase B: > 49 MiB compressed preview upload with secret in filename
    const hLarge = await createExportHarness({
      compressVideoForTelegram: async (input) => {
        writeFileSync(input.outputPath, Buffer.from('COMPRESSED_SECRET_FILENAME_PREVIEW'));
        return { ok: true };
      },
    });
    try {
      const exportsDir = path.join(hLarge.dir, 'exports');
      mkdirSync(exportsDir, { recursive: true });
      const bigSecretMp4 = path.join(exportsDir, `master-${leakedSecret}.mp4`);
      writeFileSync(bigSecretMp4, Buffer.alloc(0));
      truncateSync(bigSecretMp4, MAX_TELEGRAM_VIDEO_BYTES + 2 * 1024 * 1024);

      const res = await hLarge.gateway.deliverVerifiedExport({
        profileId: 'profile_1',
        catalogProjectId: 'cat_proj_1',
        projectId: 'tl_proj_1',
        sessionId: 'sess_1',
        record: makeDeliverableFromFile(bigSecretMp4),
      });
      expect(res).toEqual({ sent: true, compressed: true });
      expect(hLarge.sentUploads).toHaveLength(1);
      const upload = hLarge.sentUploads[0]!;
      expect(upload.req.file.fileName).toBe('export.mp4');
      const fields = new Map(upload.req.fields.map((f) => [f.name, f.value]));
      const caption = fields.get('caption') ?? '';
      expect(caption).toContain('export.mp4');
      expect(caption).toContain('Telegram preview copy (full 51.0 MB master saved on desktop)');
      expect(caption).not.toContain(leakedSecret);
      expect(upload.payload.toString('utf8')).not.toContain(leakedSecret);
    } finally {
      await hLarge.cleanup();
    }
  });
});
