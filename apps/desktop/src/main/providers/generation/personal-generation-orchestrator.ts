/**
 * PA-Q / PA-V — Personal AI Media Generation Orchestrator (Runway & Kling).
 *
 * Main-process single submission authority unifying:
 * - `PersonalMcpService` (OAuth 2.1 + PKCE + DPAPI secrets + serialized refresh)
 * - `RunwayPersonalAdapter` & `KlingPersonalAdapter`
 * - `DurableGenerationJobQueue` (pre-submit approvalDigest persistence, uncertain-send fencing)
 * - `SeparatedJobLifecycleState` (remote cancel vs local stop-tracking vs download retry)
 * - `BoundedDownloadPublication` + real `ffprobe` / media decode verification
 * - Exactly-once automatic Library import + per-output provenance receipts persisted across restarts
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateEndpoint } from '@joy-media/provider-sdk';
import type { LocalDatabase } from '../../../store/local-database.js';
import type {
  GenerationCreditQuote,
  GenerationDiscoverySnapshot,
  GenerationMediaKind,
} from './adapter-contract.js';
import {
  collectOpaqueInputRefs,
  computeBoundedPollDelayMs,
  computeGenerationApprovalDigest,
  DurableGenerationJobQueue,
  DURABLE_GENERATION_JOB_SCHEMA_VERSION,
  type DurableGenerationJobPhase,
  type DurableGenerationJobRecord,
} from './durable-job-queue.js';
import {
  createSeparatedJobLifecycle,
  transitionSeparatedJobLifecycle,
  type SeparatedJobLifecycleState,
} from './cancellation-publication.js';
import type { PersonalMcpGenerationAdapter } from './personal-mcp-adapter-types.js';
import type { PersonalMcpProviderId, PersonalMcpService } from './personal-mcp-service.js';

export type PersonalMediaProbe = (
  filePath: string,
  expectedKind: GenerationMediaKind,
) => Promise<
  | {
      readonly ok: true;
      readonly width?: number | undefined;
      readonly height?: number | undefined;
      readonly durationSec?: number | undefined;
    }
  | { readonly ok: false; readonly reason: string }
>;

export const PERSONAL_GENERATION_JOBS_SETTING_KEY = 'joy-media.personal-gen-jobs.v1';

export interface PersonalGenerationImportedOutput {
  readonly outputIndex: number;
  readonly resultRef: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly localPath: string;
  readonly libraryAssetId: string;
  readonly mediaKind: GenerationMediaKind;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly durationSec?: number | undefined;
  readonly importedAt: string;
}

export interface PersonalGenerationJobPublic {
  readonly durableJobId: string;
  readonly projectId: string;
  readonly approvedRootId: string;
  readonly providerId: PersonalMcpProviderId;
  readonly modelId: string;
  readonly mediaKind: GenerationMediaKind;
  readonly prompt: string;
  readonly originalAccountRefId: string;
  readonly originalConnectionGeneration: number;
  readonly approvalDigest: string;
  readonly estimatedCredits?: number | undefined;
  readonly unitLabel?: string | undefined;
  readonly pricingSource?:
    'provider-quote' | 'provider-upper-bound' | 'free-local' | 'unknown' | undefined;
  readonly blocksCharge?: boolean | undefined;
  readonly startImageRef?: string | undefined;
  readonly endImageRef?: string | undefined;
  readonly referenceAssetRefs?: readonly string[] | undefined;
  readonly resolution?: string | undefined;
  readonly fps?: number | undefined;
  readonly seed?: number | undefined;
  readonly templateId?: string | undefined;
  readonly steps?: number | undefined;
  readonly negativePrompt?: string | undefined;
  readonly loraPreset?: string | undefined;
  readonly phase: DurableGenerationJobPhase;
  readonly providerTaskRef?: string | undefined;
  readonly progressPercent?: number | undefined;
  readonly safeError?: string | undefined;
  readonly lifecycle: SeparatedJobLifecycleState;
  readonly pendingResultRefs?: readonly string[] | undefined;
  readonly importedOutputs: readonly PersonalGenerationImportedOutput[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface PersistedPersonalGenState {
  readonly version: 1;
  readonly jobs: readonly PersonalGenerationJobPublic[];
}

export interface PersonalGenerationQuotePayload {
  readonly durableJobId: string;
  readonly approvedRootId: string;
  readonly providerId: PersonalMcpProviderId;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly modelId: string;
  readonly mediaKind: GenerationMediaKind;
  readonly prompt: string;
  readonly durationSeconds?: number | undefined;
  readonly aspectRatio?: string | undefined;
  readonly resolution?: string | undefined;
  readonly fps?: number | undefined;
  readonly seed?: number | undefined;
  readonly templateId?: string | undefined;
  readonly steps?: number | undefined;
  readonly negativePrompt?: string | undefined;
  readonly loraPreset?: string | undefined;
  readonly startImageRef?: string | undefined;
  readonly endImageRef?: string | undefined;
  readonly referenceAssetRefs?: readonly string[] | undefined;
  readonly quote: GenerationCreditQuote;
  readonly approvalDigest: string;
}

export interface PersonalGenerationSubmitPayload {
  readonly durableJobId: string;
  readonly projectId: string;
  readonly approvedRootId: string;
  readonly providerId: PersonalMcpProviderId;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly modelId: string;
  readonly mediaKind: GenerationMediaKind;
  readonly prompt: string;
  readonly durationSeconds?: number | undefined;
  readonly aspectRatio?: string | undefined;
  readonly resolution?: string | undefined;
  readonly fps?: number | undefined;
  readonly seed?: number | undefined;
  readonly templateId?: string | undefined;
  readonly steps?: number | undefined;
  readonly negativePrompt?: string | undefined;
  readonly loraPreset?: string | undefined;
  readonly startImageRef?: string | undefined;
  readonly endImageRef?: string | undefined;
  readonly referenceAssetRefs?: readonly string[] | undefined;
  readonly quoteId?: string | undefined;
  readonly estimatedCredits?: number | undefined;
  readonly pricingSource?:
    'provider-quote' | 'provider-upper-bound' | 'free-local' | 'unknown' | undefined;
  readonly blocksCharge?: boolean | undefined;
  readonly approvalDigest: string;
}

export interface LocalGpuHandoffCoordinator {
  readonly prepareForVisualGeneration: () => Promise<() => Promise<void>>;
}

export interface PersonalGenerationOrchestratorDeps {
  readonly database: Pick<
    LocalDatabase,
    'getSetting' | 'setSetting' | 'getAssetLibraryDirectories'
  >;
  readonly mcpService: PersonalMcpService;
  readonly adapters: Readonly<Record<'runway' | 'kling', PersonalMcpGenerationAdapter>> &
    Readonly<
      Partial<
        Record<Exclude<PersonalMcpProviderId, 'runway' | 'kling'>, PersonalMcpGenerationAdapter>
      >
    >;
  readonly probeMedia: PersonalMediaProbe;
  readonly defaultLibraryRoot: () => string;
  readonly localGpuHandoff?: LocalGpuHandoffCoordinator | undefined;
  readonly isLocalOnly?: (() => boolean) | undefined;
  readonly getWanGpEndpoint?:
    (() => { readonly mcpUrl: string; readonly allowLan: boolean }) | undefined;
  readonly registerImportedAsset?: (input: {
    readonly rootDir: string;
    readonly filePath: string;
    readonly mediaKind: GenerationMediaKind;
    readonly providerId: PersonalMcpProviderId;
    readonly modelId: string;
    readonly durableJobId: string;
    readonly sha256: string;
  }) => Promise<{ readonly libraryAssetId: string }>;
  readonly now?: (() => number) | undefined;
  readonly pollIntervalMsOverride?: number | undefined;
}

function defaultLibraryAssetId(
  providerId: string,
  durableJobId: string,
  outputIndex: number,
  sha256: string,
): string {
  return `pa_lib_${providerId}_${createHash('sha256').update(`${durableJobId}:${outputIndex}:${sha256}`).digest('hex').slice(0, 16)}`;
}

const QUOTE_CACHE_TTL_MS = 15 * 60 * 1000;
const QUOTE_CACHE_MAX_ENTRIES = 256;

interface RecordedQuoteEntry {
  readonly approvalDigest: string;
  readonly approvedRootId: string;
  readonly quote: GenerationCreditQuote;
  readonly expiresAtMs: number;
}

export function createPersonalGenerationOrchestrator(deps: PersonalGenerationOrchestratorDeps) {
  const now = deps.now ?? (() => Date.now());
  const queue = new DurableGenerationJobQueue({ nowMs: now });
  const jobsMap = new Map<string, PersonalGenerationJobPublic>();
  const quotedJobs = new Map<string, RecordedQuoteEntry>();
  const activePollers = new Set<string>();
  const gpuRestoreCallbacks = new Map<string, () => Promise<void>>();

  function pruneQuoteCache(currentMs: number): void {
    for (const [key, entry] of quotedJobs) {
      if (entry.expiresAtMs <= currentMs) {
        quotedJobs.delete(key);
      }
    }
    while (quotedJobs.size >= QUOTE_CACHE_MAX_ENTRIES) {
      const oldestKey = quotedJobs.keys().next().value;
      if (oldestKey === undefined) break;
      quotedJobs.delete(oldestKey);
    }
  }

  function recordQuote(durableJobId: string, entry: RecordedQuoteEntry): void {
    const currentMs = now();
    pruneQuoteCache(currentMs);
    quotedJobs.set(durableJobId, entry);
  }

  function assertLocalOnlyAllowed(providerId: PersonalMcpProviderId): void {
    if (deps.isLocalOnly?.() !== true) return;
    if (providerId !== 'wangp') {
      throw new Error(
        `Local-only privacy mode is enabled; remote ${providerId} generation is blocked.`,
      );
    }
    if (deps.getWanGpEndpoint) {
      const ep = deps.getWanGpEndpoint();
      const verdict = evaluateEndpoint('wangp', ep.mcpUrl, {
        allowExplicitLanBridge: ep.allowLan,
      });
      if (!verdict.allowed || verdict.kind !== 'loopback') {
        throw new Error(
          'Local-only privacy mode is enabled; only loopback WanGP endpoints are permitted.',
        );
      }
    }
  }

  function getAdapter(providerId: PersonalMcpProviderId): PersonalMcpGenerationAdapter {
    const adapter = deps.adapters[providerId];
    if (!adapter) {
      throw new Error(`${providerId} generation adapter is not configured.`);
    }
    return adapter;
  }

  function resolveAccountBinding(providerId: PersonalMcpProviderId): {
    readonly accountRefId: string;
    readonly connectionGeneration: number;
  } {
    const bound = deps.mcpService.getBoundAccount(providerId);
    if (bound) {
      return {
        accountRefId: bound.accountRefId,
        connectionGeneration: bound.connectionGeneration,
      };
    }
    if (providerId === 'wangp') {
      // Keyless loopback WanGP operates without requiring a Chrome OAuth binding.
      return { accountRefId: 'local_wangp', connectionGeneration: 1 };
    }
    throw new Error(`${providerId} personal account is not connected.`);
  }

  function isFreeLocalWanGpSubmission(payload: {
    readonly providerId: PersonalMcpProviderId;
    readonly estimatedCredits?: number | undefined;
    readonly pricingSource?: string | undefined;
    readonly blocksCharge?: boolean | undefined;
  }): boolean {
    return (
      payload.providerId === 'wangp' &&
      payload.estimatedCredits === 0 &&
      (payload.blocksCharge === false || payload.pricingSource === 'free-local')
    );
  }

  async function releaseGpuHandoffOnce(durableJobId: string): Promise<void> {
    const restore = gpuRestoreCallbacks.get(durableJobId);
    if (!restore) return;
    gpuRestoreCallbacks.delete(durableJobId);
    try {
      await restore();
    } catch {
      /* never fail completed/imported visual job due to local LLM reload error */
    }
  }

  function loadPersisted(): void {
    const raw = deps.database.getSetting(PERSONAL_GENERATION_JOBS_SETTING_KEY);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        (parsed as PersistedPersonalGenState).version === 1 &&
        Array.isArray((parsed as PersistedPersonalGenState).jobs)
      ) {
        for (const job of (parsed as PersistedPersonalGenState).jobs) {
          jobsMap.set(job.durableJobId, job);
          const qRec: DurableGenerationJobRecord = {
            schemaVersion: DURABLE_GENERATION_JOB_SCHEMA_VERSION,
            durableJobId: job.durableJobId,
            projectId: job.projectId,
            approvedRootId: job.approvedRootId,
            mediaKind: job.mediaKind,
            providerId: job.providerId,
            modelId: job.modelId,
            originalAccountRefId: job.originalAccountRefId,
            originalConnectionGeneration: job.originalConnectionGeneration,
            opaqueInputAssetRefs: [],
            approvalDigest: job.approvalDigest,
            phase: job.phase,
            ...(job.providerTaskRef ? { providerTaskRef: job.providerTaskRef } : {}),
            ...(job.progressPercent !== undefined ? { progressPercent: job.progressPercent } : {}),
            pollAttemptCount: 0,
            ...(job.safeError ? { safeError: job.safeError } : {}),
            updatedAtMs: Date.parse(job.updatedAt) || now(),
          };
          try {
            queue.hydrate(qRec);
          } catch {
            /* ignore corrupted legacy record */
          }
        }
      }
    } catch {
      /* ignore corrupt storage */
    }
  }

  function persistAll(): void {
    const state: PersistedPersonalGenState = {
      version: 1,
      jobs: [...jobsMap.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
    };
    deps.database.setSetting(PERSONAL_GENERATION_JOBS_SETTING_KEY, JSON.stringify(state));
  }

  function saveJob(job: PersonalGenerationJobPublic): PersonalGenerationJobPublic {
    const updated: PersonalGenerationJobPublic = Object.freeze({
      ...job,
      updatedAt: new Date(now()).toISOString(),
    });
    jobsMap.set(updated.durableJobId, updated);
    persistAll();
    return updated;
  }

  loadPersisted();

  function normalizeForRootCompare(p: string): string {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  function isUnsafeApprovedRootSyntax(raw: string): boolean {
    return (
      raw.includes('\0') ||
      raw.startsWith('\\\\') ||
      /^\/\/[^/]/.test(raw) ||
      /^\\\\[.?]\\/.test(raw) ||
      /\.joyproj(?:[\\/]|$)/i.test(raw)
    );
  }

  async function resolveApprovedRootDir(
    approvedRootId: string | undefined,
    options?: { readonly ensureDir?: boolean | undefined },
  ): Promise<string> {
    const defaultRoot = deps.defaultLibraryRoot();
    const trimmed = approvedRootId?.trim() ?? '';
    let chosenRoot: string | undefined;

    if (!trimmed || trimmed === 'default' || trimmed === 'default-library') {
      chosenRoot = defaultRoot;
    } else {
      if (isUnsafeApprovedRootSyntax(trimmed)) {
        throw new Error(
          'Refused unapproved generation output root: arbitrary, UNC, and .joyproj paths are not allowed.',
        );
      }
      const candidates = [defaultRoot, ...(deps.database.getAssetLibraryDirectories?.() ?? [])];
      const normalizedTrimmed = normalizeForRootCompare(trimmed);
      const realTrimmed = await fs.realpath(path.resolve(trimmed)).catch(() => undefined);
      for (const candidate of candidates) {
        if (!candidate || isUnsafeApprovedRootSyntax(candidate)) continue;
        if (normalizeForRootCompare(candidate) === normalizedTrimmed) {
          chosenRoot = candidate;
          break;
        }
        if (realTrimmed) {
          const realCandidate = await fs.realpath(path.resolve(candidate)).catch(() => undefined);
          if (
            realCandidate &&
            normalizeForRootCompare(realCandidate) === normalizeForRootCompare(realTrimmed)
          ) {
            chosenRoot = candidate;
            break;
          }
        }
      }
      if (!chosenRoot) {
        throw new Error(
          'Refused unapproved generation output root: approvedRootId must match an approved asset library directory.',
        );
      }
    }

    if (options?.ensureDir !== false) {
      await fs.mkdir(path.join(chosenRoot, 'generated'), { recursive: true });
    }
    return chosenRoot;
  }

  async function downloadVerifyAndImport(
    job: PersonalGenerationJobPublic,
  ): Promise<PersonalGenerationJobPublic> {
    const adapter = getAdapter(job.providerId);
    const refs = job.pendingResultRefs ?? [];
    if (refs.length === 0) {
      return saveJob({
        ...job,
        phase: 'failed',
        safeError: 'Provider completed without downloadable output references.',
      });
    }

    let current = saveJob({
      ...job,
      phase: 'downloading',
      lifecycle: { ...job.lifecycle, transferState: 'downloading' },
    });

    const rootDir = await resolveApprovedRootDir(current.approvedRootId);
    const imported: PersonalGenerationImportedOutput[] = [...current.importedOutputs];

    for (let idx = 0; idx < refs.length; idx += 1) {
      const resultRef = refs[idx]!;
      // Exactly-once import guarantee per output index/ref
      if (imported.some((o) => o.outputIndex === idx || o.resultRef === resultRef)) {
        continue;
      }

      assertLocalOnlyAllowed(current.providerId);
      const dl = await adapter.download({
        durableJobId: current.durableJobId,
        accountRefId: current.originalAccountRefId,
        connectionGeneration: current.originalConnectionGeneration,
        resultRef,
        mediaKind: current.mediaKind,
        ...(current.providerTaskRef ? { providerTaskRef: current.providerTaskRef } : {}),
      });

      if (dl.status !== 'succeeded') {
        const dlErr =
          dl.status === 'failed' || dl.status === 'refused' || dl.status === 'pending'
            ? dl.message
            : dl.reason;
        return saveJob({
          ...current,
          phase: 'failed',
          safeError: dlErr,
          lifecycle: transitionSeparatedJobLifecycle(current.lifecycle, {
            type: 'local-download-abort',
          }),
        });
      }

      current = saveJob({
        ...current,
        phase: 'importing',
        lifecycle: { ...current.lifecycle, transferState: 'verified' },
      });

      const fileName = `${current.providerId}-${current.durableJobId.slice(0, 12)}-out${idx + 1}-${dl.data.sha256.slice(0, 8)}${dl.data.suggestedExtension}`;
      const finalPath = path.join(rootDir, 'generated', fileName);
      const tmpPath = `${finalPath}.part`;
      await fs.writeFile(tmpPath, dl.data.bytes);
      await fs.rename(tmpPath, finalPath);

      const probe = await deps.probeMedia(finalPath, current.mediaKind);
      if (!probe.ok) {
        await fs.unlink(finalPath).catch(() => undefined);
        return saveJob({
          ...current,
          phase: 'failed',
          safeError: `Downloaded media failed independent decode verification: ${probe.reason}`,
          lifecycle: { ...current.lifecycle, transferState: 'failed' },
        });
      }

      const reg = deps.registerImportedAsset
        ? await deps.registerImportedAsset({
            rootDir,
            filePath: finalPath,
            mediaKind: current.mediaKind,
            providerId: current.providerId,
            modelId: current.modelId,
            durableJobId: current.durableJobId,
            sha256: dl.data.sha256,
          })
        : {
            libraryAssetId: defaultLibraryAssetId(
              current.providerId,
              current.durableJobId,
              idx,
              dl.data.sha256,
            ),
          };

      imported.push({
        outputIndex: idx,
        resultRef,
        sha256: dl.data.sha256,
        bytes: dl.data.bytes.byteLength,
        localPath: finalPath,
        libraryAssetId: reg.libraryAssetId,
        mediaKind: current.mediaKind,
        ...(probe.width !== undefined ? { width: probe.width } : {}),
        ...(probe.height !== undefined ? { height: probe.height } : {}),
        ...(probe.durationSec !== undefined ? { durationSec: probe.durationSec } : {}),
        importedAt: new Date(now()).toISOString(),
      });
    }

    return saveJob({
      ...current,
      phase: 'completed',
      progressPercent: 100,
      importedOutputs: imported,
      safeError: undefined,
      lifecycle: {
        ...current.lifecycle,
        transferState: 'verified',
        publicationState: 'published',
      },
    });
  }

  async function pollUntilTerminal(durableJobId: string): Promise<PersonalGenerationJobPublic> {
    if (activePollers.has(durableJobId)) {
      return jobsMap.get(durableJobId)!;
    }
    activePollers.add(durableJobId);
    try {
      let attempt = 0;
      while (attempt < 120) {
        const current = jobsMap.get(durableJobId);
        if (!current) throw new Error('Job not found.');
        if (
          current.phase === 'completed' ||
          current.phase === 'cancelled' ||
          current.phase === 'failed' ||
          current.lifecycle.cancellationState === 'stop-tracking'
        ) {
          return current;
        }
        if (!current.providerTaskRef) {
          return current;
        }

        assertLocalOnlyAllowed(current.providerId);
        const adapter = getAdapter(current.providerId);
        const pollRes = await adapter.poll({
          durableJobId: current.durableJobId,
          accountRefId: current.originalAccountRefId,
          connectionGeneration: current.originalConnectionGeneration,
          providerTaskRef: current.providerTaskRef,
        });

        if (pollRes.status !== 'succeeded') {
          if (pollRes.status === 'failed' && pollRes.retryable) {
            attempt += 1;
            const delay = deps.pollIntervalMsOverride ?? computeBoundedPollDelayMs(attempt);
            await new Promise((resolve) => setTimeout(resolve, delay));
            continue;
          }
          const pollErr =
            pollRes.status === 'failed' ||
            pollRes.status === 'refused' ||
            pollRes.status === 'pending'
              ? pollRes.message
              : pollRes.reason;
          return saveJob({
            ...current,
            phase: 'failed',
            safeError: pollErr,
          });
        }

        const snap = pollRes.data;
        if (snap.remoteState === 'succeeded') {
          const ready = saveJob({
            ...current,
            phase: 'downloading',
            ...(snap.progressPercent !== undefined
              ? { progressPercent: snap.progressPercent }
              : {}),
            pendingResultRefs: snap.resultRefs,
          });
          return await downloadVerifyAndImport(ready);
        }
        if (snap.remoteState === 'failed' || snap.remoteState === 'expired') {
          return saveJob({
            ...current,
            phase: 'failed',
            safeError: snap.message ?? `Provider task ${snap.remoteState}.`,
          });
        }
        if (snap.remoteState === 'cancelled') {
          return saveJob({
            ...current,
            phase: 'cancelled',
            lifecycle: transitionSeparatedJobLifecycle(current.lifecycle, {
              type: 'confirm-remote-cancel',
            }),
          });
        }

        saveJob({
          ...current,
          phase: 'polling',
          ...(snap.progressPercent !== undefined ? { progressPercent: snap.progressPercent } : {}),
        });

        attempt += 1;
        const delay =
          deps.pollIntervalMsOverride ?? computeBoundedPollDelayMs(attempt, snap.retryAfterMs);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }

      const timedOut = jobsMap.get(durableJobId)!;
      return saveJob({
        ...timedOut,
        phase: 'failed',
        safeError: 'Polling exceeded bounded wait limit; job remains reconcilable.',
      });
    } finally {
      activePollers.delete(durableJobId);
      await releaseGpuHandoffOnce(durableJobId);
    }
  }

  return {
    listJobs(): readonly PersonalGenerationJobPublic[] {
      return [...jobsMap.values()].sort(
        (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
      );
    },

    getJob(durableJobId: string): PersonalGenerationJobPublic | undefined {
      return jobsMap.get(durableJobId);
    },

    async discover(providerId: PersonalMcpProviderId): Promise<GenerationDiscoverySnapshot> {
      assertLocalOnlyAllowed(providerId);
      const bound = resolveAccountBinding(providerId);
      const res = await getAdapter(providerId).discover({
        accountRefId: bound.accountRefId,
        connectionGeneration: bound.connectionGeneration,
      });
      if (res.status !== 'succeeded') {
        throw new Error(
          res.status === 'failed' || res.status === 'refused' || res.status === 'pending'
            ? res.message
            : res.reason,
        );
      }
      return res.data;
    },

    async quote(input: {
      readonly projectId: string;
      readonly approvedRootId?: string | undefined;
      readonly providerId: PersonalMcpProviderId;
      readonly modelId: string;
      readonly mediaKind: GenerationMediaKind;
      readonly prompt: string;
      readonly durationSeconds?: number | undefined;
      readonly aspectRatio?: string | undefined;
      readonly resolution?: string | undefined;
      readonly fps?: number | undefined;
      readonly seed?: number | undefined;
      readonly templateId?: string | undefined;
      readonly steps?: number | undefined;
      readonly negativePrompt?: string | undefined;
      readonly loraPreset?: string | undefined;
      readonly startImageRef?: string | undefined;
      readonly endImageRef?: string | undefined;
      readonly referenceAssetRefs?: readonly string[] | undefined;
    }): Promise<PersonalGenerationQuotePayload> {
      assertLocalOnlyAllowed(input.providerId);
      const bound = resolveAccountBinding(input.providerId);
      const durableJobId = `pajob_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
      const approvedRootId = await resolveApprovedRootDir(input.approvedRootId, {
        ensureDir: false,
      });

      const quoteRes = await getAdapter(input.providerId).quote({
        accountRefId: bound.accountRefId,
        connectionGeneration: bound.connectionGeneration,
        mediaKind: input.mediaKind,
        modelId: input.modelId,
        prompt: input.prompt,
        ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
        ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
        ...(input.resolution ? { resolution: input.resolution } : {}),
        ...(input.fps !== undefined ? { fps: input.fps } : {}),
        ...(input.seed !== undefined ? { seed: input.seed } : {}),
        ...(input.templateId ? { templateId: input.templateId } : {}),
        ...(input.steps !== undefined ? { steps: input.steps } : {}),
        ...(input.negativePrompt !== undefined ? { negativePrompt: input.negativePrompt } : {}),
        ...(input.loraPreset ? { loraPreset: input.loraPreset } : {}),
        ...(input.startImageRef ? { startImageRef: input.startImageRef } : {}),
        ...(input.endImageRef ? { endImageRef: input.endImageRef } : {}),
        ...(input.referenceAssetRefs ? { referenceAssetRefs: input.referenceAssetRefs } : {}),
      });
      if (quoteRes.status !== 'succeeded') {
        throw new Error(
          quoteRes.status === 'failed' ||
            quoteRes.status === 'refused' ||
            quoteRes.status === 'pending'
            ? quoteRes.message
            : quoteRes.reason,
        );
      }

      const opaqueInputAssetRefs = collectOpaqueInputRefs(input);
      const approvalDigest = computeGenerationApprovalDigest({
        durableJobId,
        projectId: input.projectId,
        approvedRootId,
        accountRefId: bound.accountRefId,
        connectionGeneration: bound.connectionGeneration,
        providerId: input.providerId,
        modelId: input.modelId,
        mediaKind: input.mediaKind,
        prompt: input.prompt,
        opaqueInputAssetRefs,
        quantity: 1,
        ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
        ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
        ...(input.resolution ? { resolution: input.resolution } : {}),
        ...(input.fps !== undefined ? { fps: input.fps } : {}),
        ...(input.seed !== undefined ? { seed: input.seed } : {}),
        ...(input.templateId ? { templateId: input.templateId } : {}),
        ...(input.steps !== undefined ? { steps: input.steps } : {}),
        ...(input.negativePrompt !== undefined ? { negativePrompt: input.negativePrompt } : {}),
        ...(input.loraPreset ? { loraPreset: input.loraPreset } : {}),
        ...(quoteRes.data.known
          ? { quoteId: quoteRes.data.quoteId, estimatedCredits: quoteRes.data.estimatedCredits }
          : {}),
      });

      const currentMs = now();
      const quoteExpiresMs =
        quoteRes.data.known &&
        quoteRes.data.expiresAt !== undefined &&
        Number.isFinite(Date.parse(quoteRes.data.expiresAt))
          ? Math.min(currentMs + QUOTE_CACHE_TTL_MS, Date.parse(quoteRes.data.expiresAt))
          : currentMs + QUOTE_CACHE_TTL_MS;
      recordQuote(durableJobId, {
        approvalDigest,
        approvedRootId,
        quote: quoteRes.data,
        expiresAtMs: quoteExpiresMs,
      });

      return {
        durableJobId,
        approvedRootId,
        providerId: input.providerId,
        accountRefId: bound.accountRefId,
        connectionGeneration: bound.connectionGeneration,
        modelId: input.modelId,
        mediaKind: input.mediaKind,
        prompt: input.prompt,
        ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
        ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
        ...(input.resolution ? { resolution: input.resolution } : {}),
        ...(input.fps !== undefined ? { fps: input.fps } : {}),
        ...(input.seed !== undefined ? { seed: input.seed } : {}),
        ...(input.templateId ? { templateId: input.templateId } : {}),
        ...(input.steps !== undefined ? { steps: input.steps } : {}),
        ...(input.negativePrompt !== undefined ? { negativePrompt: input.negativePrompt } : {}),
        ...(input.loraPreset ? { loraPreset: input.loraPreset } : {}),
        ...(input.startImageRef ? { startImageRef: input.startImageRef } : {}),
        ...(input.endImageRef ? { endImageRef: input.endImageRef } : {}),
        ...(input.referenceAssetRefs ? { referenceAssetRefs: input.referenceAssetRefs } : {}),
        quote: quoteRes.data,
        approvalDigest,
      };
    },

    async submitApproved(
      payload: PersonalGenerationSubmitPayload,
      options?: { readonly awaitCompletion?: boolean | undefined },
    ): Promise<PersonalGenerationJobPublic> {
      const existing = jobsMap.get(payload.durableJobId);
      if (existing) {
        // Idempotent duplicate approval protection — NEVER double-submits or double-bills!
        return existing;
      }

      assertLocalOnlyAllowed(payload.providerId);
      await resolveApprovedRootDir(payload.approvedRootId, { ensureDir: false });

      const isFreeLocal = isFreeLocalWanGpSubmission(payload);
      // Fail-closed PA-Q spend gate for paid cloud providers (Runway & Kling).
      // Local 0-credit WanGP jobs bypass the paid-credit block.
      if (payload.providerId !== 'wangp') {
        if (payload.blocksCharge !== false) {
          throw new Error(
            `Refused chargeable ${payload.providerId} generation: credit quote must explicitly confirm blocksCharge=false.`,
          );
        }
        const recorded = quotedJobs.get(payload.durableJobId);
        if (!recorded || recorded.expiresAtMs <= now()) {
          if (recorded) quotedJobs.delete(payload.durableJobId);
          throw new Error(
            `Refused chargeable ${payload.providerId} generation: missing or expired Main-issued quote.`,
          );
        }
        if (
          !recorded.quote.known ||
          recorded.quote.blocksCharge !== false ||
          !Number.isFinite(recorded.quote.estimatedCredits) ||
          recorded.quote.estimatedCredits < 0
        ) {
          throw new Error(
            `Refused chargeable ${payload.providerId} generation: Main-issued quote does not authorize charge.`,
          );
        }
        if (payload.approvalDigest !== recorded.approvalDigest) {
          throw new Error(
            'Approval digest mismatch: request parameters changed after user approval.',
          );
        }
      } else if (!isFreeLocal && payload.blocksCharge === true) {
        throw new Error(`Refused ${payload.providerId} generation: credit quote blocks charge.`);
      }

      const opaqueInputAssetRefs = collectOpaqueInputRefs(payload);
      const expectedDigest = computeGenerationApprovalDigest({
        durableJobId: payload.durableJobId,
        projectId: payload.projectId,
        approvedRootId: payload.approvedRootId,
        accountRefId: payload.accountRefId,
        connectionGeneration: payload.connectionGeneration,
        providerId: payload.providerId,
        modelId: payload.modelId,
        mediaKind: payload.mediaKind,
        prompt: payload.prompt,
        opaqueInputAssetRefs,
        quantity: 1,
        ...(payload.durationSeconds !== undefined
          ? { durationSeconds: payload.durationSeconds }
          : {}),
        ...(payload.aspectRatio ? { aspectRatio: payload.aspectRatio } : {}),
        ...(payload.resolution ? { resolution: payload.resolution } : {}),
        ...(payload.fps !== undefined ? { fps: payload.fps } : {}),
        ...(payload.seed !== undefined ? { seed: payload.seed } : {}),
        ...(payload.templateId ? { templateId: payload.templateId } : {}),
        ...(payload.steps !== undefined ? { steps: payload.steps } : {}),
        ...(payload.negativePrompt !== undefined ? { negativePrompt: payload.negativePrompt } : {}),
        ...(payload.loraPreset ? { loraPreset: payload.loraPreset } : {}),
        ...(payload.quoteId ? { quoteId: payload.quoteId } : {}),
        ...(payload.estimatedCredits !== undefined
          ? { estimatedCredits: payload.estimatedCredits }
          : {}),
      });
      if (expectedDigest !== payload.approvalDigest) {
        throw new Error(
          'Approval digest mismatch: request parameters changed after user approval.',
        );
      }

      quotedJobs.delete(payload.durableJobId);

      const createdAt = new Date(now()).toISOString();
      const initialJob = saveJob({
        durableJobId: payload.durableJobId,
        projectId: payload.projectId,
        approvedRootId: payload.approvedRootId,
        providerId: payload.providerId,
        modelId: payload.modelId,
        mediaKind: payload.mediaKind,
        prompt: payload.prompt,
        originalAccountRefId: payload.accountRefId,
        originalConnectionGeneration: payload.connectionGeneration,
        approvalDigest: payload.approvalDigest,
        ...(payload.estimatedCredits !== undefined
          ? { estimatedCredits: payload.estimatedCredits }
          : {}),
        unitLabel: isFreeLocal ? 'local GPU (0 credits)' : 'credits',
        ...(payload.pricingSource ? { pricingSource: payload.pricingSource } : {}),
        ...(payload.blocksCharge !== undefined ? { blocksCharge: payload.blocksCharge } : {}),
        ...(payload.startImageRef ? { startImageRef: payload.startImageRef } : {}),
        ...(payload.endImageRef ? { endImageRef: payload.endImageRef } : {}),
        ...(payload.referenceAssetRefs ? { referenceAssetRefs: payload.referenceAssetRefs } : {}),
        ...(payload.resolution ? { resolution: payload.resolution } : {}),
        ...(payload.fps !== undefined ? { fps: payload.fps } : {}),
        ...(payload.seed !== undefined ? { seed: payload.seed } : {}),
        ...(payload.templateId ? { templateId: payload.templateId } : {}),
        ...(payload.steps !== undefined ? { steps: payload.steps } : {}),
        ...(payload.negativePrompt !== undefined ? { negativePrompt: payload.negativePrompt } : {}),
        ...(payload.loraPreset ? { loraPreset: payload.loraPreset } : {}),
        phase: 'submitting',
        lifecycle: createSeparatedJobLifecycle(payload.durableJobId),
        importedOutputs: [],
        createdAt,
        updatedAt: createdAt,
      });

      if (payload.providerId === 'wangp' && deps.localGpuHandoff) {
        const restore = await deps.localGpuHandoff.prepareForVisualGeneration();
        gpuRestoreCallbacks.set(payload.durableJobId, restore);
      }

      let subRes: Awaited<ReturnType<PersonalMcpGenerationAdapter['submit']>>;
      try {
        subRes = await getAdapter(payload.providerId).submit({
          durableJobId: payload.durableJobId,
          approvalDigest: payload.approvalDigest,
          accountRefId: payload.accountRefId,
          connectionGeneration: payload.connectionGeneration,
          mediaKind: payload.mediaKind,
          modelId: payload.modelId,
          prompt: payload.prompt,
          ...(payload.durationSeconds !== undefined
            ? { durationSeconds: payload.durationSeconds }
            : {}),
          ...(payload.aspectRatio ? { aspectRatio: payload.aspectRatio } : {}),
          ...(payload.resolution ? { resolution: payload.resolution } : {}),
          ...(payload.fps !== undefined ? { fps: payload.fps } : {}),
          ...(payload.seed !== undefined ? { seed: payload.seed } : {}),
          ...(payload.templateId ? { templateId: payload.templateId } : {}),
          ...(payload.steps !== undefined ? { steps: payload.steps } : {}),
          ...(payload.negativePrompt !== undefined
            ? { negativePrompt: payload.negativePrompt }
            : {}),
          ...(payload.loraPreset ? { loraPreset: payload.loraPreset } : {}),
          ...(payload.startImageRef ? { startImageRef: payload.startImageRef } : {}),
          ...(payload.endImageRef ? { endImageRef: payload.endImageRef } : {}),
          ...(payload.referenceAssetRefs ? { referenceAssetRefs: payload.referenceAssetRefs } : {}),
          ...(payload.quoteId ? { quoteId: payload.quoteId } : {}),
        });
      } catch (err) {
        await releaseGpuHandoffOnce(payload.durableJobId);
        throw err;
      }

      if (subRes.status !== 'succeeded') {
        await releaseGpuHandoffOnce(payload.durableJobId);
        const isUncertain = subRes.status === 'failed' && subRes.code === 'NETWORK_OR_TIMEOUT';
        const subErr =
          subRes.status === 'failed' || subRes.status === 'refused' || subRes.status === 'pending'
            ? subRes.message
            : subRes.reason;
        return saveJob({
          ...initialJob,
          phase: isUncertain ? 'uncertain-send' : 'failed',
          safeError: subErr,
        });
      }

      const pollingJob = saveJob({
        ...initialJob,
        phase: 'polling',
        providerTaskRef: subRes.data.providerTaskRef,
        lifecycle: createSeparatedJobLifecycle(payload.durableJobId, subRes.data.providerTaskRef),
      });

      if (options?.awaitCompletion) {
        try {
          return await pollUntilTerminal(pollingJob.durableJobId);
        } finally {
          await releaseGpuHandoffOnce(pollingJob.durableJobId);
        }
      }

      void pollUntilTerminal(pollingJob.durableJobId).catch(async () => {
        await releaseGpuHandoffOnce(pollingJob.durableJobId);
      });
      return pollingJob;
    },

    async cancelOrStop(
      durableJobId: string,
      mode: 'cancel' | 'stop-tracking',
    ): Promise<PersonalGenerationJobPublic> {
      const current = jobsMap.get(durableJobId);
      if (!current) throw new Error('Generation job not found.');

      if (mode === 'stop-tracking') {
        await releaseGpuHandoffOnce(durableJobId);
        return saveJob({
          ...current,
          phase: 'cancelled',
          lifecycle: transitionSeparatedJobLifecycle(current.lifecycle, { type: 'stop-tracking' }),
        });
      }

      if (!current.providerTaskRef) {
        await releaseGpuHandoffOnce(durableJobId);
        return saveJob({
          ...current,
          phase: 'cancelled',
          lifecycle: transitionSeparatedJobLifecycle(current.lifecycle, {
            type: 'cancel-before-send',
          }),
        });
      }

      assertLocalOnlyAllowed(current.providerId);

      const cancelRes = await getAdapter(current.providerId).cancel({
        durableJobId: current.durableJobId,
        accountRefId: current.originalAccountRefId,
        connectionGeneration: current.originalConnectionGeneration,
        providerTaskRef: current.providerTaskRef,
      });

      if (cancelRes.status === 'unsupported') {
        await releaseGpuHandoffOnce(durableJobId);
        return saveJob({
          ...current,
          safeError: cancelRes.reason,
          lifecycle: transitionSeparatedJobLifecycle(current.lifecycle, { type: 'stop-tracking' }),
        });
      }
      if (cancelRes.status !== 'succeeded') {
        return saveJob({
          ...current,
          safeError:
            cancelRes.status === 'failed' || cancelRes.status === 'refused'
              ? cancelRes.message
              : undefined,
        });
      }
      await releaseGpuHandoffOnce(durableJobId);
      return saveJob({
        ...current,
        phase: 'cancelled',
        lifecycle: transitionSeparatedJobLifecycle(current.lifecycle, {
          type: 'request-remote-cancel',
        }),
      });
    },

    async retryDownload(durableJobId: string): Promise<PersonalGenerationJobPublic> {
      const current = jobsMap.get(durableJobId);
      if (!current) throw new Error('Generation job not found.');
      assertLocalOnlyAllowed(current.providerId);
      if (!current.providerTaskRef) {
        throw new Error('No provider task reference exists; refusing to regenerate media.');
      }
      // Re-poll existing providerTaskRef to refresh short-lived in-memory signed URLs,
      // then download & verify — NEVER calls submit() or regenerates media!
      const resetForPoll = saveJob({
        ...current,
        phase: 'polling',
        safeError: undefined,
        pendingResultRefs: undefined,
      });
      return await pollUntilTerminal(resetForPoll.durableJobId);
    },

    async reconcileJob(durableJobId: string): Promise<PersonalGenerationJobPublic> {
      const current = jobsMap.get(durableJobId);
      if (!current) throw new Error('Generation job not found.');
      if (current.phase === 'uncertain-send') {
        // Never blindly resubmit! Keep fenced until user inspects provider account history.
        return saveJob({
          ...current,
          safeError:
            'Submission timed out with uncertain remote status. Check provider history before creating a new job.',
        });
      }
      if (
        current.providerTaskRef &&
        (current.phase === 'polling' ||
          current.phase === 'downloading' ||
          current.phase === 'importing')
      ) {
        assertLocalOnlyAllowed(current.providerId);
        return await pollUntilTerminal(durableJobId);
      }
      return current;
    },
  };
}

export type PersonalGenerationOrchestrator = ReturnType<
  typeof createPersonalGenerationOrchestrator
>;
