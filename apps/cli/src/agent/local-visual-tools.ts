import { join } from 'node:path';
import type { JoyAgentToolBridge } from '@joy-media/joy-agent-engine';
import {
  WANGP_PROVIDER_ID,
  evaluateEndpoint,
  type WanGpBridgeConfig,
} from '@joy-media/provider-sdk';
import { resolveAssetLibraryDirectory } from '../commands/assets-cmd.js';
import {
  createCliWanGpMcpClient,
  extractWanGpFinalMediaIds,
  extractWanGpJobProgress,
  probeWanGpServer,
  readCliLocalBridgesConfig,
  type BridgeFetch,
} from '../commands/bridges-cmd.js';
import { runGenerateWorkflow } from '../commands/generate-cmd.js';

export interface CreateAgentLocalVisualToolsOptions {
  readonly libraryDirectory?: string | undefined;
  readonly configPath?: string | undefined;
  readonly fetchFn?: BridgeFetch | undefined;
  readonly privacyMode?: 'ask-before-remote' | 'local-only' | undefined;
  readonly isLocalOnly?: (() => boolean) | undefined;
}

export function checkWanGpLocalOnlyPrivacy(
  wangp: WanGpBridgeConfig,
  options: Pick<CreateAgentLocalVisualToolsOptions, 'privacyMode' | 'isLocalOnly'>,
): { readonly ok: false; readonly code: string; readonly error: string } | undefined {
  const localOnly = options.isLocalOnly?.() ?? options.privacyMode === 'local-only';
  if (!localOnly) return undefined;
  const verdict = evaluateEndpoint(WANGP_PROVIDER_ID, wangp.mcpUrl, {
    allowExplicitLanBridge: wangp.allowLan,
  });
  if (!verdict.allowed) {
    return {
      ok: false,
      code: verdict.code,
      error: verdict.reason,
    };
  }
  if (verdict.kind !== 'loopback') {
    return {
      ok: false,
      code: 'PRIVACY_LOCAL_ONLY_BLOCKED',
      error:
        'Local-only privacy mode blocks off-device LAN WanGP bridge. Use a loopback (127.0.0.1 / localhost) WanGP endpoint or disable local-only privacy mode.',
    };
  }
  return undefined;
}

/**
 * Local 0-credit WanGP visual generation tools for the native CLI agent.
 * Outputs are staged inside the local Asset Library's `generated` folder;
 * timeline placement remains gated by explicit proposal approval.
 */
export function createAgentLocalVisualTools(
  options: CreateAgentLocalVisualToolsOptions = {},
): Pick<
  JoyAgentToolBridge,
  'listLocalVisualModels' | 'generateLocalVisual' | 'getLocalVisualStatus'
> {
  return {
    async listLocalVisualModels(input) {
      const loaded = readCliLocalBridgesConfig(options.configPath);
      const privacyDenied = checkWanGpLocalOnlyPrivacy(loaded.config.wangp, options);
      if (privacyDenied) return privacyDenied;
      const probed = await probeWanGpServer(loaded.config.wangp, {
        limit: 100,
        fetchFn: options.fetchFn,
      });
      if (!probed.ok) {
        return {
          ok: false,
          code: probed.code ?? 'PROBE_FAILED',
          error: probed.message ?? 'WanGP bridge unavailable.',
        };
      }
      const kind = input.kind ?? 'all';
      const search = input.query?.trim().toLowerCase();
      const filterItems = <
        T extends {
          readonly id: string;
          readonly displayName: string;
          readonly mediaKind: 'video' | 'image';
        },
      >(
        items: readonly T[],
      ): T[] =>
        items.filter((item) => {
          if (kind !== 'all' && item.mediaKind !== kind) return false;
          if (
            search &&
            !item.id.toLowerCase().includes(search) &&
            !item.displayName.toLowerCase().includes(search)
          ) {
            return false;
          }
          return true;
        });
      const models = filterItems(probed.models ?? []);
      const templates = filterItems(probed.templates ?? []);
      return {
        ok: true,
        providerId: 'wangp',
        pricingSource: 'free-local',
        endpointKind: probed.endpointKind,
        localOnly: probed.localOnly,
        models,
        templates,
      };
    },

    async generateLocalVisual(input) {
      const loaded = readCliLocalBridgesConfig(options.configPath);
      const privacyDenied = checkWanGpLocalOnlyPrivacy(loaded.config.wangp, options);
      if (privacyDenied) return privacyDenied;
      if (
        input.startAssetId !== undefined ||
        input.endAssetId !== undefined ||
        (input.referenceAssetIds !== undefined && input.referenceAssetIds.length > 0)
      ) {
        return {
          ok: false,
          code: 'ASSET_CONDITIONING_UNSUPPORTED',
          error:
            'Asset ID conditioning (startAssetId/endAssetId/referenceAssetIds) is not yet available in the native CLI agent; use joy-media generate --start-image <path>.',
        };
      }
      const outputRoot = join(resolveAssetLibraryDirectory(options.libraryDirectory), 'generated');
      const result = await runGenerateWorkflow({
        providerId: 'wangp',
        kind: input.mediaKind,
        prompt: input.prompt,
        modelId: input.modelId,
        templateId: input.templateId,
        aspectRatio: input.aspectRatio,
        resolution: input.resolution,
        durationSeconds: input.durationSeconds,
        fps: input.fps,
        seed: input.seed,
        steps: input.steps,
        negativePrompt: input.negativePrompt,
        allowedOutputRoots: [outputRoot],
        forbidJoyprojOutput: true,
        awaitCompletion: true,
        configPath: options.configPath,
        fetchFn: options.fetchFn,
      });
      if (!result.ok) {
        return { ok: false, code: result.code, error: result.message };
      }
      return {
        ok: true,
        providerId: 'wangp',
        pricingSource: 'free-local',
        jobId: result.jobId,
        status: result.status,
        outputPath: result.outputPath,
        sha256: result.sha256,
        bytes: result.bytes,
        mediaId: result.mediaId,
        modelId: result.modelId,
        templateId: result.templateId,
      };
    },

    async getLocalVisualStatus(input) {
      const loaded = readCliLocalBridgesConfig(options.configPath);
      const privacyDenied = checkWanGpLocalOnlyPrivacy(loaded.config.wangp, options);
      if (privacyDenied) return privacyDenied;
      const created = createCliWanGpMcpClient(loaded.config.wangp, {
        fetchFn: options.fetchFn,
      });
      if (!created.ok) {
        return { ok: false, code: created.code, error: created.message };
      }
      const { client } = created;
      try {
        await client.initialize();
        const action = input.action ?? (input.jobId ? 'status' : 'list');
        if (action === 'cancel') {
          if (!input.jobId) {
            return { ok: false, code: 'MISSING_JOB_ID', error: 'jobId is required to cancel.' };
          }
          const res = await client.callTool('wangp_session', {
            action: 'cancel_job',
            arguments: { job_id: input.jobId },
          });
          if (res.isError) {
            return {
              ok: false,
              code: 'CANCEL_FAILED',
              error: res.text || `Failed to cancel WanGP job "${input.jobId}".`,
            };
          }
          return {
            ok: true,
            providerId: 'wangp',
            action: 'cancel',
            jobId: input.jobId,
            status: 'cancelled',
          };
        }
        if (action === 'list') {
          const res = await client.callTool('wangp_session', {
            action: 'list_jobs',
            arguments: { limit: 20 },
          });
          if (res.isError) {
            return {
              ok: false,
              code: 'LIST_FAILED',
              error: res.text || 'Failed to list WanGP jobs.',
            };
          }
          const obj =
            res.parsed && typeof res.parsed === 'object' && !Array.isArray(res.parsed)
              ? (res.parsed as Record<string, unknown>)
              : undefined;
          const jobs = Array.isArray(res.parsed)
            ? res.parsed
            : Array.isArray(obj?.jobs)
              ? obj.jobs
              : [];
          return { ok: true, providerId: 'wangp', action: 'list', jobs };
        }
        if (!input.jobId) {
          return { ok: false, code: 'MISSING_JOB_ID', error: 'jobId is required for status.' };
        }
        const res = await client.callTool('wangp_session', {
          action: 'get_job',
          arguments: { job_id: input.jobId, event_limit: 0 },
        });
        if (res.isError) {
          return {
            ok: false,
            code: 'JOB_NOT_FOUND',
            error: res.text || `WanGP job "${input.jobId}" was not found.`,
          };
        }
        const info = extractWanGpJobProgress(res.parsed);
        const finals = extractWanGpFinalMediaIds(res.parsed);
        return {
          ok: true,
          providerId: 'wangp',
          action: 'status',
          jobId: input.jobId,
          ...info,
          finals,
        };
      } catch (error) {
        return {
          ok: false,
          code: 'STATUS_FAILED',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
