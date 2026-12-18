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
import type { LocalDatabase } from '../../../store/local-database.js';
import type {
  GenerationCreditQuote,
  GenerationDiscoverySnapshot,
  GenerationMediaKind,
} from './adapter-contract.js';
import {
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
  readonly providerId: PersonalMcpProviderId;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly modelId: string;
  readonly mediaKind: GenerationMediaKind;
  readonly prompt: string;
  readonly durationSeconds?: number | undefined;
  readonly aspectRatio?: string | undefined;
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
  readonly quoteId?: string | undefined;
  readonly estimatedCredits?: number | undefined;
  readonly approvalDigest: string;
}

export interface PersonalGenerationOrchestratorDeps {
  readonly database: Pick<
    LocalDatabase,
    'getSetting' | 'setSetting' | 'getAssetLibraryDirectories'
  >;
  readonly mcpService: PersonalMcpService;
  readonly adapters: Readonly<Record<PersonalMcpProviderId, PersonalMcpGenerationAdapter>>;
  readonly probeMedia: PersonalMediaProbe;
  readonly defaultLibraryRoot: () => string;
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

export function createPersonalGenerationOrchestrator(deps: PersonalGenerationOrchestratorDeps) {
  const now = deps.now ?? (() => Date.now());
  const queue = new DurableGenerationJobQueue({ nowMs: now });
  const jobsMap = new Map<string, PersonalGenerationJobPublic>();
  const activePollers = new Set<string>();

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

  async function resolveApprovedRootDir(approvedRootId: string): Promise<string> {
    const dirs = deps.database.getAssetLibraryDirectories?.() ?? [];
    const matched = dirs.find((d) => d === approvedRootId);
    const rootDir =
      matched ??
      (approvedRootId && path.isAbsolute(approvedRootId)
        ? approvedRootId
        : deps.defaultLibraryRoot());
    await fs.mkdir(path.join(rootDir, 'generated'), { recursive: true });
    return rootDir;
  }

  async function downloadVerifyAndImport(
    job: PersonalGenerationJobPublic,
  ): Promise<PersonalGenerationJobPublic> {
    const adapter = deps.adapters[job.providerId];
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

      const dl = await adapter.download({
        durableJobId: current.durableJobId,
        accountRefId: current.originalAccountRefId,
        connectionGeneration: current.originalConnectionGeneration,
        resultRef,
        mediaKind: current.mediaKind,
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

        const adapter = deps.adapters[current.providerId];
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
      const bound = deps.mcpService.getBoundAccount(providerId);
      if (!bound) {
        throw new Error(`${providerId} personal account is not connected.`);
      }
      const res = await deps.adapters[providerId].discover({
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
    }): Promise<PersonalGenerationQuotePayload> {
      const bound = deps.mcpService.getBoundAccount(input.providerId);
      if (!bound) {
        throw new Error(`${input.providerId} personal account is not connected.`);
      }
      const durableJobId = `pajob_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
      const approvedRootId = input.approvedRootId ?? deps.defaultLibraryRoot();

      const quoteRes = await deps.adapters[input.providerId].quote({
        accountRefId: bound.accountRefId,
        connectionGeneration: bound.connectionGeneration,
        mediaKind: input.mediaKind,
        modelId: input.modelId,
        prompt: input.prompt,
        ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
        ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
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
        opaqueInputAssetRefs: [],
        quantity: 1,
        ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
        ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
        ...(quoteRes.data.known
          ? { quoteId: quoteRes.data.quoteId, estimatedCredits: quoteRes.data.estimatedCredits }
          : {}),
      });

      return {
        durableJobId,
        providerId: input.providerId,
        accountRefId: bound.accountRefId,
        connectionGeneration: bound.connectionGeneration,
        modelId: input.modelId,
        mediaKind: input.mediaKind,
        prompt: input.prompt,
        ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
        ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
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
        opaqueInputAssetRefs: [],
        quantity: 1,
        ...(payload.durationSeconds !== undefined
          ? { durationSeconds: payload.durationSeconds }
          : {}),
        ...(payload.aspectRatio ? { aspectRatio: payload.aspectRatio } : {}),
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
        unitLabel: 'credits',
        phase: 'submitting',
        lifecycle: createSeparatedJobLifecycle(payload.durableJobId),
        importedOutputs: [],
        createdAt,
        updatedAt: createdAt,
      });

      const subRes = await deps.adapters[payload.providerId].submit({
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
        ...(payload.quoteId ? { quoteId: payload.quoteId } : {}),
      });

      if (subRes.status !== 'succeeded') {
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
        return await pollUntilTerminal(pollingJob.durableJobId);
      }

      void pollUntilTerminal(pollingJob.durableJobId).catch(() => undefined);
      return pollingJob;
    },

    async cancelOrStop(
      durableJobId: string,
      mode: 'cancel' | 'stop-tracking',
    ): Promise<PersonalGenerationJobPublic> {
      const current = jobsMap.get(durableJobId);
      if (!current) throw new Error('Generation job not found.');

      if (mode === 'stop-tracking') {
        return saveJob({
          ...current,
          phase: 'cancelled',
          lifecycle: transitionSeparatedJobLifecycle(current.lifecycle, { type: 'stop-tracking' }),
        });
      }

      if (!current.providerTaskRef) {
        return saveJob({
          ...current,
          phase: 'cancelled',
          lifecycle: transitionSeparatedJobLifecycle(current.lifecycle, {
            type: 'cancel-before-send',
          }),
        });
      }

      const cancelRes = await deps.adapters[current.providerId].cancel({
        durableJobId: current.durableJobId,
        accountRefId: current.originalAccountRefId,
        connectionGeneration: current.originalConnectionGeneration,
        providerTaskRef: current.providerTaskRef,
      });

      if (cancelRes.status === 'unsupported') {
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
        return await pollUntilTerminal(durableJobId);
      }
      return current;
    },
  };
}

export type PersonalGenerationOrchestrator = ReturnType<
  typeof createPersonalGenerationOrchestrator
>;
