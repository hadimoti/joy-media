/* global process */
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { CliFlags } from '../cli.js';
import { c, logError, logLine, logSuccess, printJson } from '../utils/logger.js';
import {
  MAX_GENERATED_IMAGE_BYTES,
  MAX_GENERATED_VIDEO_BYTES,
  buildWanGpSettingsFromInput,
  controlStrataVram,
  createCliWanGpMcpClient,
  downloadVerifiedWanGpFile,
  extractWanGpFinalMediaIds,
  extractWanGpJobProgress,
  generateRequestId,
  isWanGpAsyncUnsupportedError,
  readCliLocalBridgesConfig,
  resolvePinnedWanGpTransferUrl,
  type BridgeFetch,
} from './bridges-cmd.js';

const MAX_START_IMAGE_BYTES = 64 * 1024 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_TIMEOUT_MS = 600_000;

export interface GenerateWorkflowOptions {
  readonly providerId?: string | undefined;
  readonly kind: 'video' | 'image';
  readonly prompt: string;
  readonly modelId?: string | undefined;
  readonly templateId?: string | undefined;
  readonly projectDir?: string | undefined;
  readonly aspectRatio?: string | undefined;
  readonly resolution?: string | undefined;
  readonly durationSeconds?: number | undefined;
  readonly fps?: number | undefined;
  readonly seed?: number | undefined;
  readonly steps?: number | undefined;
  readonly negativePrompt?: string | undefined;
  readonly startImagePath?: string | undefined;
  readonly outputPath?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly awaitCompletion?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly configPath?: string | undefined;
  readonly fetchFn?: BridgeFetch | undefined;
  readonly onProgress?:
    | ((info: {
        readonly jobId: string;
        readonly status: string;
        readonly progressPercent?: number | undefined;
        readonly phase?: string | undefined;
      }) => void)
    | undefined;
}

export type GenerateWorkflowResult =
  | {
      readonly ok: true;
      readonly providerId: 'wangp';
      readonly kind: 'video' | 'image';
      readonly jobId: string;
      readonly status: 'done' | 'running';
      readonly outputPath?: string | undefined;
      readonly sha256?: string | undefined;
      readonly bytes?: number | undefined;
      readonly mediaId?: string | undefined;
      readonly modelId?: string | undefined;
      readonly templateId?: string | undefined;
      readonly endpointKind: 'loopback' | 'lan-bridge';
      readonly localOnly: boolean;
      readonly preflight?: unknown;
      readonly strataYielded?: boolean | undefined;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly jobId?: string | undefined;
      readonly details?: unknown;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function suggestExtension(kind: 'video' | 'image', contentType: string, filename?: string): string {
  const ext = filename ? extname(filename).toLowerCase() : '';
  if (ext && /^\.(?:mp4|webm|mov|mkv|png|jpe?g|webp)$/u.test(ext)) {
    return ext === '.jpeg' ? '.jpg' : ext;
  }
  const ct = contentType.toLowerCase();
  if (kind === 'video') {
    if (ct.includes('webm')) return '.webm';
    if (ct.includes('quicktime')) return '.mov';
    return '.mp4';
  }
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg';
  if (ct.includes('webp')) return '.webp';
  return '.png';
}

function resolveStartImageSafe(
  rawPath: string,
):
  | {
      readonly ok: true;
      readonly bytes: Uint8Array;
      readonly sha256: string;
      readonly filename: string;
    }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  if (!rawPath || rawPath.includes('\0') || /^\\\\[?.][\\/]/u.test(rawPath)) {
    return {
      ok: false,
      code: 'INVALID_START_IMAGE',
      message: 'Refused unsafe --start-image path syntax.',
    };
  }
  const abs = resolve(rawPath);
  if (!existsSync(abs)) {
    return { ok: false, code: 'START_IMAGE_MISSING', message: `Start image not found: ${abs}` };
  }
  let stat;
  try {
    stat = lstatSync(abs);
  } catch {
    return {
      ok: false,
      code: 'START_IMAGE_UNREADABLE',
      message: `Cannot stat start image: ${abs}`,
    };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {
      ok: false,
      code: 'START_IMAGE_SYMLINK_REFUSED',
      message: 'Refused symlink or non-file --start-image.',
    };
  }
  if (stat.size === 0 || stat.size > MAX_START_IMAGE_BYTES) {
    return {
      ok: false,
      code: 'START_IMAGE_SIZE_INVALID',
      message: `Start image size (${stat.size} bytes) must be between 1 byte and ${MAX_START_IMAGE_BYTES} bytes.`,
    };
  }
  const canonical = realpathSync(abs);
  const bytes = new Uint8Array(readFileSync(canonical));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { ok: true, bytes, sha256, filename: basename(canonical) };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

function resolveOutputDestination(
  options: GenerateWorkflowOptions,
  ext: string,
  jobId: string,
): string {
  if (options.outputPath && options.outputPath.trim().length > 0) {
    return resolve(options.outputPath.trim());
  }
  const safeJob = jobId.replace(/[^A-Za-z0-9._-]+/gu, '-').slice(0, 48) || 'output';
  const baseDir = options.projectDir
    ? join(resolve(options.projectDir), 'generated')
    : join(process.cwd(), 'generated');
  return join(baseDir, `wangp-${options.kind}-${safeJob}${ext}`);
}

export async function runGenerateWorkflow(
  options: GenerateWorkflowOptions,
): Promise<GenerateWorkflowResult> {
  const provider = (options.providerId ?? 'wangp').toLowerCase();
  if (provider !== 'wangp') {
    return {
      ok: false,
      code: 'UNSUPPORTED_PROVIDER',
      message: `Unsupported CLI generate provider "${provider}". Currently only local "wangp" is supported.`,
    };
  }

  const loaded = readCliLocalBridgesConfig(options.configPath);
  const wangp = loaded.config.wangp;
  const created = createCliWanGpMcpClient(wangp, {
    projectId: options.projectDir ? basename(resolve(options.projectDir)) : undefined,
    fetchFn: options.fetchFn,
    timeoutMs: Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 60_000),
  });
  if (!created.ok) {
    return { ok: false, code: created.code, message: created.message };
  }
  const { client } = created;
  const fetchFn: BridgeFetch = options.fetchFn ?? ((url, init) => fetch(url, init));

  const effectiveModelId =
    options.modelId?.trim() ||
    (options.kind === 'video' ? wangp.defaultVideoModelId : wangp.defaultImageModelId);
  const effectiveTemplateId =
    options.templateId?.trim() ||
    (options.kind === 'video' ? wangp.defaultTemplateVideo : wangp.defaultTemplateImage);

  const settings = buildWanGpSettingsFromInput({
    kind: options.kind,
    prompt: options.prompt,
    modelId: effectiveTemplateId ? undefined : effectiveModelId,
    templateId: effectiveTemplateId,
    aspectRatio: options.aspectRatio,
    resolution: options.resolution,
    durationSeconds: options.durationSeconds,
    fps: options.fps,
    seed: options.seed,
    steps: options.steps,
    negativePrompt: options.negativePrompt,
  });

  // Read optional start image before touching remote server.
  let startImage:
    { readonly bytes: Uint8Array; readonly sha256: string; readonly filename: string } | undefined;
  if (options.startImagePath) {
    const resolved = resolveStartImageSafe(options.startImagePath);
    if (!resolved.ok) return resolved;
    startImage = resolved;
  }

  try {
    await client.initialize();
  } catch (error) {
    return {
      ok: false,
      code: 'WANGP_CONNECT_FAILED',
      message: error instanceof Error ? error.message : String(error),
    };
  }

  // Optional I2V start-image upload staging (pinned to WanGP MCP origin).
  if (startImage) {
    try {
      const ticketRes = await client.callTool('wangp_session', {
        action: 'create_file_upload',
        arguments: {
          filename: startImage.filename,
          size_bytes: startImage.bytes.byteLength,
          sha256: startImage.sha256,
        },
      });
      if (ticketRes.isError) {
        return { ok: false, code: 'UPLOAD_TICKET_FAILED', message: ticketRes.text };
      }
      const ticket = isRecord(ticketRes.parsed) ? ticketRes.parsed : {};
      const uploadUrl = asNonEmptyString(ticket.upload_url) ?? asNonEmptyString(ticket.url);
      const docRef =
        asNonEmptyString(ticket.document_ref) ??
        asNonEmptyString(ticket.path) ??
        `@documents/${startImage.filename}`;
      if (!uploadUrl) {
        return {
          ok: false,
          code: 'UPLOAD_URL_MISSING',
          message: 'WanGP create_file_upload response did not include an upload_url.',
        };
      }
      const pinned = resolvePinnedWanGpTransferUrl(uploadUrl, client.pinnedOrigin);
      const putRes = await fetchFn(pinned.toString(), {
        method: 'PUT',
        headers: {
          ...client.getAuthHeaders(),
          'content-type': 'application/octet-stream',
          'content-length': String(startImage.bytes.byteLength),
        },
        body: Buffer.from(startImage.bytes),
        redirect: 'manual',
      });
      if (!putRes.ok) {
        return {
          ok: false,
          code: 'UPLOAD_FAILED',
          message: `WanGP start-image upload failed (HTTP ${putRes.status}).`,
        };
      }
      settings.image_start = docRef;
    } catch (error) {
      return {
        ok: false,
        code: 'UPLOAD_FAILED',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // Preflight validation via wangp_validate before yielding VRAM or submitting GPU work.
  let preflight: unknown;
  try {
    const valRes = await client.callTool('wangp_validate', { settings });
    preflight = valRes.parsed ?? valRes.text;
    const valObj = isRecord(valRes.parsed) ? valRes.parsed : undefined;
    if (valRes.isError || valObj?.valid === false) {
      const msg =
        asNonEmptyString(valObj?.error) ??
        asNonEmptyString(valObj?.message) ??
        (Array.isArray(valObj?.errors) ? valObj.errors.join('; ') : undefined) ??
        valRes.text ??
        'WanGP validation rejected the generation settings.';
      return {
        ok: false,
        code: 'PREFLIGHT_REJECTED',
        message: msg,
        details: preflight,
      };
    }
  } catch (error) {
    return {
      ok: false,
      code: 'PREFLIGHT_FAILED',
      message: error instanceof Error ? error.message : String(error),
    };
  }

  // Optional single-GPU Strata VRAM yield -> always restored in finally.
  const strataCfg = loaded.config.strata;
  let strataYielded = false;
  let restoreAction: 'load' | 'vram-restore' | undefined;
  if (strataCfg.enabled && strataCfg.gpuCoexistenceMode !== 'keep-loaded') {
    const yieldAction =
      strataCfg.gpuCoexistenceMode === 'unload-during-visual' ? 'unload' : 'vram-shrink';
    restoreAction =
      strataCfg.gpuCoexistenceMode === 'unload-during-visual' ? 'load' : 'vram-restore';
    const yieldRes = await controlStrataVram(strataCfg, yieldAction, { fetchFn: options.fetchFn });
    if (yieldRes.ok) {
      strataYielded = true;
    } else {
      restoreAction = undefined;
    }
  }

  const restoreStrata = async (): Promise<void> => {
    if (!strataYielded || !restoreAction) return;
    const action = restoreAction;
    restoreAction = undefined;
    try {
      await controlStrataVram(strataCfg, action, { fetchFn: options.fetchFn });
    } catch {
      // Non-fatal restore error must not fail verified generation output.
    }
  };

  try {
    const requestId = options.idempotencyKey?.trim() || generateRequestId();
    let genRes = await client.callTool('wangp_generate', {
      settings,
      request_id: requestId,
      wait: false,
    });
    if (genRes.isError && isWanGpAsyncUnsupportedError(genRes.text)) {
      genRes = await client.callTool('wangp_generate', {
        settings,
        request_id: requestId,
        wait: true,
        timeout_s: Math.max(10, Math.round((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)),
      });
    }
    if (genRes.isError) {
      return {
        ok: false,
        code: 'GENERATION_SUBMIT_FAILED',
        message: genRes.text || 'WanGP rejected generation submission.',
      };
    }

    const genObj = isRecord(genRes.parsed) ? genRes.parsed : {};
    const jobId = asNonEmptyString(genObj.job_id) ?? asNonEmptyString(genObj.jobId) ?? requestId;
    const immediateFinals = extractWanGpFinalMediaIds(genRes.parsed);
    const shouldAwait = options.awaitCompletion !== false;

    if (!shouldAwait && immediateFinals.length === 0) {
      return {
        ok: true,
        providerId: 'wangp',
        kind: options.kind,
        jobId,
        status: 'running',
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        ...(effectiveTemplateId ? { templateId: effectiveTemplateId } : {}),
        endpointKind: client.endpointKind,
        localOnly: client.localOnly,
        preflight,
        strataYielded,
      };
    }

    let finals = immediateFinals;
    if (finals.length === 0) {
      const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const pollMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
      for (;;) {
        if (Date.now() > deadline) {
          return {
            ok: false,
            code: 'GENERATION_TIMEOUT',
            message: `WanGP job "${jobId}" did not finish before timeout.`,
            jobId,
          };
        }
        const pollRes = await client.callTool('wangp_session', {
          action: 'get_job',
          arguments: { job_id: jobId, event_limit: 0 },
        });
        if (pollRes.isError) {
          return {
            ok: false,
            code: 'GENERATION_POLL_FAILED',
            message: pollRes.text || `Failed to poll job "${jobId}".`,
            jobId,
          };
        }
        const info = extractWanGpJobProgress(pollRes.parsed);
        options.onProgress?.({
          jobId,
          status: info.status,
          progressPercent: info.progressPercent,
          phase: info.phase,
        });
        if (info.status === 'done' || info.status === 'succeeded' || info.status === 'completed') {
          finals = extractWanGpFinalMediaIds(pollRes.parsed);
          break;
        }
        if (info.status === 'failed' || info.status === 'error') {
          return {
            ok: false,
            code: 'GENERATION_FAILED',
            message: info.error ?? `WanGP job "${jobId}" failed.`,
            jobId,
          };
        }
        if (info.status === 'cancelled' || info.status === 'canceled') {
          return {
            ok: false,
            code: 'GENERATION_CANCELLED',
            message: `WanGP job "${jobId}" was cancelled.`,
            jobId,
          };
        }
        await sleepMs(pollMs);
      }
    }

    if (finals.length === 0) {
      return {
        ok: false,
        code: 'NO_FINAL_OUTPUT',
        message: `WanGP job "${jobId}" completed without returning any final gallery item.`,
        jobId,
      };
    }

    const finalItem = finals[0]!;
    const dlRes = await client.callTool('wangp_session', {
      action: 'create_file_download',
      arguments: { source: finalItem.mediaId, include_sha256: true },
    });
    if (dlRes.isError) {
      return {
        ok: false,
        code: 'DOWNLOAD_TICKET_FAILED',
        message: dlRes.text || 'WanGP create_file_download failed.',
        jobId,
      };
    }
    const dlObj = isRecord(dlRes.parsed) ? dlRes.parsed : {};
    const downloadUrl = asNonEmptyString(dlObj.download_url) ?? asNonEmptyString(dlObj.url);
    const expectedSha256 = asNonEmptyString(dlObj.sha256);
    if (!downloadUrl) {
      return {
        ok: false,
        code: 'DOWNLOAD_URL_MISSING',
        message: 'WanGP create_file_download did not return a download_url.',
        jobId,
      };
    }

    const maxBytes =
      options.kind === 'video' ? MAX_GENERATED_VIDEO_BYTES : MAX_GENERATED_IMAGE_BYTES;
    const downloaded = await downloadVerifiedWanGpFile(downloadUrl, client.pinnedOrigin, {
      expectedSha256,
      maxBytes,
      headers: client.getAuthHeaders(),
      fetchFn: options.fetchFn,
      timeoutMs: Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 120_000),
    });

    const ext = suggestExtension(options.kind, downloaded.contentType, finalItem.filename);
    const outputPath = resolveOutputDestination(options, ext, jobId);
    mkdirSync(dirname(outputPath), { recursive: true });
    const partPath = `${outputPath}.${process.pid}.${Date.now().toString(36)}.part`;
    try {
      writeFileSync(partPath, downloaded.bytes);
      renameSync(partPath, outputPath);
    } catch (error) {
      try {
        unlinkSync(partPath);
      } catch {
        // Ignore cleanup failure.
      }
      throw error;
    }

    return {
      ok: true,
      providerId: 'wangp',
      kind: options.kind,
      jobId,
      status: 'done',
      outputPath,
      sha256: downloaded.sha256,
      bytes: downloaded.bytes.byteLength,
      mediaId: finalItem.mediaId,
      ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
      ...(effectiveTemplateId ? { templateId: effectiveTemplateId } : {}),
      endpointKind: client.endpointKind,
      localOnly: client.localOnly,
      preflight,
      strataYielded,
    };
  } catch (error) {
    return {
      ok: false,
      code: 'GENERATION_ERROR',
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await restoreStrata();
  }
}

export async function handleGenerateCommand(
  _subArgs: readonly string[],
  flags: Partial<CliFlags>,
  deps: {
    readonly configPath?: string | undefined;
    readonly fetchFn?: BridgeFetch | undefined;
    readonly pollIntervalMs?: number | undefined;
  } = {},
): Promise<number> {
  const provider = (flags.provider ?? 'wangp').toLowerCase();
  if (provider !== 'wangp') {
    const msg = `Unsupported --provider "${provider}". Expected "wangp".`;
    if (flags.json) printJson({ ok: false, code: 'UNSUPPORTED_PROVIDER', message: msg });
    else logError(msg);
    return 2;
  }
  if (flags.kind !== 'video' && flags.kind !== 'image') {
    const msg = 'Missing or invalid --kind. Expected --kind <video|image>.';
    if (flags.json) printJson({ ok: false, code: 'INVALID_KIND', message: msg });
    else logError(msg);
    return 2;
  }
  if (!flags.prompt || flags.prompt.trim().length === 0) {
    const msg = 'Missing required --prompt "...".';
    if (flags.json) printJson({ ok: false, code: 'MISSING_PROMPT', message: msg });
    else logError(msg);
    return 2;
  }

  const result = await runGenerateWorkflow({
    providerId: provider,
    kind: flags.kind,
    prompt: flags.prompt.trim(),
    modelId: flags.model,
    templateId: flags.template,
    projectDir: flags.projectFolder ?? flags.project,
    aspectRatio: flags.aspect,
    resolution: flags.resolution,
    durationSeconds: flags.duration,
    fps: flags.fps,
    seed: flags.seed,
    steps: flags.steps,
    negativePrompt: flags.negativePrompt,
    startImagePath: flags.startImage,
    outputPath: flags.output ?? flags.out,
    idempotencyKey: flags.idempotencyKey,
    timeoutMs: flags.timeoutMs,
    configPath: deps.configPath,
    fetchFn: deps.fetchFn,
    pollIntervalMs: deps.pollIntervalMs,
    onProgress: flags.json
      ? undefined
      : (info) => {
          const pct = info.progressPercent !== undefined ? ` ${info.progressPercent}%` : '';
          const phase = info.phase ? ` (${info.phase})` : '';
          logLine(`  ${c(`[${info.jobId}]`, 'cyan')} ${info.status}${pct}${phase}`);
        },
  });

  if (flags.json) {
    printJson(result);
    return result.ok ? 0 : 1;
  }

  if (!result.ok) {
    logError(`Generation failed (${result.code}): ${result.message}`);
    return 1;
  }
  logSuccess(
    `Generated ${result.kind} via WanGP (0 credits): ${result.outputPath ?? result.jobId} (${result.bytes ?? 0} bytes, sha256=${result.sha256?.slice(0, 12) ?? 'n/a'})`,
  );
  return 0;
}
