/* global process, setTimeout, clearTimeout */
import { randomBytes } from 'node:crypto';
import {
  CEILING_JOY_AGENT_POLICY,
  DEFAULT_JOY_AGENT_POLICY,
  JoyAgentEngine,
  JoyHostEnginePort,
  assertNonDeferredCapability,
  createJoyAgentPermissionPolicy,
  resolveJoyAgentPolicy,
  type HostPortExecutionContext,
  type JoyAgentBudgetPolicyInput,
  type JoyAgentExecutionMode,
  type JoyAgentPermissionPolicy,
  type JoyAgentSafeEvent,
  type JoyAgentSlotSettings,
  type JoyAgentTaskKind,
  type JoyDocumentOperation,
  type JoyTimelineOperation,
} from '@joy-media/joy-agent-engine';
import { type AgentSlot, USAGE_LIMIT_MESSAGE } from '@joy-media/provider-sdk';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import type { StockDownloadResult } from '@joy-media/project-persistence/stock-providers';
import { c } from '../utils/logger.js';
import { CliJoyAgentToolBridge, type StagedOperationsSummary } from './bridge.js';
import { createAgentOutput, type AgentOutput } from './output.js';
import { readCliLocalBridgesConfig } from '../commands/bridges-cmd.js';
import { loadAgentSlot } from './agent-slots.js';
import { checkWanGpLocalOnlyPrivacy, createAgentLocalVisualTools } from './local-visual-tools.js';
import { createAgentStockTools } from './stock-tools.js';
import {
  createModelFromConfig,
  resolveAgentConfig,
  resolveAgentRouteOptions,
  type ProviderTraffic,
  type ResolveProviderOptions,
} from './provider.js';

export interface RunAgentOptions {
  readonly project: JoyProjectV1;
  readonly revision: number | string;
  readonly timeline?: SpikeProject | undefined;
  readonly libraryDirectory?: string | undefined;
  readonly prompt: string;
  readonly taskKind?: JoyAgentTaskKind | undefined;
  readonly apply?: boolean | undefined;
  readonly providerOptions?: ResolveProviderOptions | undefined;
  readonly onEvent?: ((event: JoyAgentSafeEvent) => void) | undefined;
  readonly onStagedChange?: ((summary: StagedOperationsSummary) => void) | undefined;
  readonly output?: AgentOutput | undefined;
  readonly executionMode?: JoyAgentExecutionMode | undefined;
  readonly budgetPolicy?: JoyAgentBudgetPolicyInput | undefined;
  readonly permissionPolicy?: JoyAgentPermissionPolicy | undefined;
  readonly requestedCapabilities?: readonly string[] | undefined;
}

export interface ApplyOutcome {
  /** True only when EVERY staged operation applied cleanly. */
  readonly applied: boolean;
  /** The edited project when `applied`, otherwise the untouched input project. */
  readonly updatedProject: JoyProjectV1;
  readonly appliedCount: number;
  readonly errors: string[];
}

export interface RunAgentOutput extends ApplyOutcome {
  readonly resultText: string;
  readonly capability: string;
  readonly steps: number;
  readonly staged: StagedOperationsSummary;
  readonly stagedStock: ReadonlyMap<string, StockDownloadResult>;
  readonly modelId: string;
  readonly provider: string;
  /**
   * Apply exactly the operations this run staged (all-or-nothing, no new
   * model call). Used by the REPL once the user approves the proposal.
   */
  readonly applyStaged: () => ApplyOutcome;
}

/** A provider/model failure, with a human explanation (never a secret). */
export class AgentRunError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus?: number | undefined,
  ) {
    super(message);
    this.name = 'AgentRunError';
  }
}

const DEFAULT_TIMEOUT_MS = DEFAULT_JOY_AGENT_POLICY.activeTimeMs;

/** `JOY_AGENT_TIMEOUT_MS` bounds one agent run within the unified engine ceiling (300 s default, 600 s ceiling). */
export function agentTimeoutMs(): number {
  const raw = process.env.JOY_AGENT_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0
    ? Math.min(value, CEILING_JOY_AGENT_POLICY.activeTimeMs)
    : DEFAULT_TIMEOUT_MS;
}

/**
 * Creates a reversible single-loop CLI host port (`6B.2-01`) sharing the exact
 * unified budget/permission policy and deferred-capability guards with Desktop.
 */
export function createCliHostEnginePort<
  TInput = RunAgentOptions,
  TOutput = RunAgentOutput,
>(runners?: {
  readonly runCurrentHost?: (input: TInput, context: HostPortExecutionContext) => Promise<TOutput>;
  readonly runCommonEngine?: (input: TInput, context: HostPortExecutionContext) => Promise<TOutput>;
}): JoyHostEnginePort<TInput, TOutput> {
  const defaultRun = (async (input: TInput, context: HostPortExecutionContext) =>
    runJoyAgent({
      ...(input as unknown as RunAgentOptions),
      budgetPolicy: context.policy,
      permissionPolicy: context.permissionPolicy,
    })) as (input: TInput, context: HostPortExecutionContext) => Promise<TOutput>;

  return new JoyHostEnginePort<TInput, TOutput>({
    host: 'cli',
    runCurrentHost: runners?.runCurrentHost ?? defaultRun,
    runCommonEngine: runners?.runCommonEngine ?? defaultRun,
  });
}

function explainFailure(
  code: string,
  traffic: ProviderTraffic,
  baseUrl: string,
  modelId: string,
  timedOut: boolean,
  timeoutMs: number,
): string {
  const status = traffic.lastStatus;
  if (timedOut) {
    return `No complete answer from the provider within ${Math.round(timeoutMs / 1000)}s; gave up (set JOY_AGENT_TIMEOUT_MS to change the limit).`;
  }
  if (status !== undefined && status >= 400) {
    if (status === 401 || status === 403) {
      return `The provider rejected the API key (HTTP ${status}). Check the key configured for this provider.`;
    }
    if (status === 404) {
      return `The provider answered HTTP 404. Check that the URL is the API base (usually ending in /v1) and that model "${modelId}" exists.`;
    }
    if (status === 429) {
      return USAGE_LIMIT_MESSAGE;
    }
    if (status >= 500) return `The provider had a server error (HTTP ${status}). Retry later.`;
    return `The provider answered HTTP ${status}.`;
  }
  if (traffic.networkErrorCode && traffic.lastStatus === undefined) {
    return `Could not reach the provider at ${new URL(baseUrl).origin} (${traffic.networkErrorCode}).`;
  }
  switch (code) {
    case 'JOY_AGENT_ABORTED':
      return 'The agent run was cancelled.';
    case 'JOY_AGENT_TIMEOUT':
      return 'The provider timed out.';
    case 'JOY_AGENT_RESPONSE_TOO_LARGE':
      return 'The provider response was too large.';
    case 'JOY_AGENT_INVALID_TOOL':
      return 'The model produced an invalid tool call or an oversized answer.';
    case 'JOY_AGENT_AUTH_FAILED':
      return 'The provider rejected the credentials.';
    case 'JOY_AGENT_CORS_OR_NETWORK':
      return 'A network error occurred while talking to the provider.';
    case 'JOY_AGENT_EMPTY_ANSWER':
      return 'The model used its whole output budget without sending an answer.';
    default:
      return 'The provider returned something JOY could not use (is it an OpenAI-compatible chat-completions endpoint, and does the model support tool calls?).';
  }
}

export async function probeAgent(
  providerOptions?: ResolveProviderOptions,
): Promise<{ capability: string; provider: string; modelId: string; httpStatus?: number }> {
  const config = await resolveAgentConfig(providerOptions);
  const traffic: ProviderTraffic = { requests: 0 };
  const model = createModelFromConfig(config, traffic);
  const bridge = new CliJoyAgentToolBridge(
    {
      schemaVersion: 1,
      id: 'probe',
      title: 'Probe',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      rootCompositionId: 'root',
      settings: { defaultLocale: 'en' },
      compositions: {
        root: {
          id: 'root',
          name: 'Root',
          width: 1920,
          height: 1080,
          pixelAspectRatio: { num: 1, den: 1 },
          frameRate: { num: 30, den: 1 },
          durationUs: 1000000,
          background: '#000',
          tracks: [],
        },
      },
      assets: {},
      variables: {},
      markers: [],
      visualObjects: {},
      captionDocuments: {},
      pluginData: {},
    },
    1,
  );

  const engine = new JoyAgentEngine({ model, bridge });
  const probeResult = await engine.probe();
  if (probeResult.capability === 'incompatible') {
    // The engine swallows the cause; report what the HTTP layer saw.
    throw new AgentRunError(
      'JOY_AGENT_PROVIDER_INCOMPATIBLE',
      explainFailure(
        'JOY_AGENT_PROVIDER_INCOMPATIBLE',
        traffic,
        config.baseUrl,
        config.modelId,
        false,
        0,
      ),
      traffic.lastStatus !== undefined && traffic.lastStatus >= 400
        ? traffic.lastStatus
        : undefined,
    );
  }
  return {
    capability: probeResult.capability,
    provider: config.provider,
    modelId: config.modelId,
  };
}

/** One-line, human description of a staged operation. */
export function describeOperation(op: JoyTimelineOperation | JoyDocumentOperation): string {
  const sec = (us: number): string => `${(us / 1_000_000).toFixed(2)}s`;
  switch (op.kind) {
    case 'insert':
      return `insert clip ${op.id} (asset ${op.assetId}) on track ${op.trackId} at ${sec(op.startUs)} for ${sec(op.durationUs)}`;
    case 'remove':
      return `remove clip ${op.clipId}`;
    case 'move':
      return `move clip ${op.clipId} to track ${op.trackId} at ${sec(op.startUs)}`;
    case 'trim':
      return `trim clip ${op.clipId} to ${sec(op.startUs)}-${sec(op.endUs)}`;
    case 'split':
      return `split clip ${op.clipId} at ${sec(op.atUs)}`;
    case 'set-text':
      return `set text of ${op.objectId}`;
    case 'set-property':
      return `set ${op.property} of ${op.objectId}`;
    case 'add-effect':
      return `add effect ${op.effectId} to ${op.objectId}`;
  }
}

function applyAllOrNothing(bridge: CliJoyAgentToolBridge, original: JoyProjectV1): ApplyOutcome {
  const result = bridge.applyStaged();
  if (result.errors.length > 0) {
    return { applied: false, updatedProject: original, appliedCount: 0, errors: result.errors };
  }
  return {
    applied: true,
    updatedProject: result.updatedProject,
    appliedCount: result.appliedCount,
    errors: [],
  };
}

export async function runJoyAgent(options: RunAgentOptions): Promise<RunAgentOutput> {
  for (const cap of options.requestedCapabilities ?? []) {
    assertNonDeferredCapability(cap);
  }
  const out = options.output ?? createAgentOutput(false);
  const providerOptions = resolveAgentRouteOptions(options.providerOptions);
  const config = await resolveAgentConfig(providerOptions);
  const traffic: ProviderTraffic = { requests: 0 };
  const model = createModelFromConfig(config, traffic);

  const bridge = new CliJoyAgentToolBridge(
    options.project,
    options.revision,
    options.onStagedChange,
    options.timeline,
  );

  const eventLogger = (event: JoyAgentSafeEvent): void => {
    options.onEvent?.(event);
    if (event.type === 'activity') {
      out.step('Agent Phase', `${event.phase} (${event.activityCode})`);
    } else if (event.type === 'text-delta') {
      out.write(event.text);
    } else if (event.type === 'proposal') {
      out.line();
      out.info(`Staged proposal: ${event.operationCount} operations (hash: ${event.proposalHash})`);
    } else if (event.type === 'usage') {
      out.step(
        'Token Usage',
        `Prompt: ${event.inputTokens} | Output: ${event.outputTokens} | Total: ${event.totalTokens}`,
      );
    }
  };

  const slotSettings =
    providerOptions.slot === undefined
      ? undefined
      : slotSettingsFor(loadAgentSlot(providerOptions.slot));
  const stagedStock = new Map<string, StockDownloadResult>();
  if (options.timeline !== undefined) {
    const stockIds = new Map<string, string>();
    Object.assign(
      bridge,
      createAgentStockTools(options.libraryDirectory, (downloaded) => {
        const existing = stockIds.get(downloaded.assetId);
        if (existing !== undefined) return existing;
        const id = 'folder-import-570caa11' + randomBytes(12).toString('hex');
        stockIds.set(downloaded.assetId, id);
        stagedStock.set(id, downloaded);
        if (!downloaded.alreadyInLibrary)
          out.info('Stock media saved in the local Asset Library. Project edits require approval.');
        return id;
      }),
    );
  }
  const wangpEnabled = readCliLocalBridgesConfig().config.wangp.enabled;
  const unifiedPolicy = resolveJoyAgentPolicy(options.budgetPolicy);
  const unifiedPermissionPolicy =
    options.permissionPolicy ??
    createJoyAgentPermissionPolicy({
      executionMode:
        options.executionMode ?? (options.apply ? 'auto-apply-low-risk' : 'preview-and-approve'),
    });
  if (wangpEnabled) {
    Object.assign(
      bridge,
      createAgentLocalVisualTools({
        libraryDirectory: options.libraryDirectory,
        privacyMode: unifiedPermissionPolicy.privacyMode,
      }),
    );
  }
  const engine = new JoyAgentEngine({
    model,
    bridge,
    policy: unifiedPolicy,
    permissionPolicy: unifiedPermissionPolicy,
    // CLI proposal tools only stage operations in memory; stock tools save only into the local
    // Asset Library (and remain denied in local-only mode by policy); local_visual_* tools talk
    // only to the configured local WanGP bridge (and refuse off-device LAN bridges in local-only
    // mode) and stage outputs outside project folders.
    // Disk project writes are gated explicitly by --apply after full schema & project validation.
    isApproved: ({ toolId }) =>
      toolId === 'propose_timeline_operations' ||
      toolId === 'propose_document_operations' ||
      toolId === 'submit_plan' ||
      (options.timeline !== undefined &&
        (toolId === 'stock_search' || toolId === 'stock_import')) ||
      (wangpEnabled &&
        (toolId === 'local_visual_models' ||
          toolId === 'local_visual_generate' ||
          toolId === 'local_visual_status') &&
        checkWanGpLocalOnlyPrivacy(readCliLocalBridgesConfig().config.wangp, {
          privacyMode: unifiedPermissionPolicy.privacyMode,
        }) === undefined),
    onEvent: eventLogger,
    ...(slotSettings === undefined ? {} : { slot: slotSettings }),
  });

  const runId = `cli-${Date.now().toString(36)}`;
  out.info(
    `Connecting to Joy Agent with model ${c(config.modelId, 'bold')} (${config.provider})...`,
  );

  // Our own deadline (<= the engine's 180 s cap). The engine reports an abort
  // that lands mid-body as an unrelated error code, so remember it ourselves.
  const timeoutMs = agentTimeoutMs();
  const deadline = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    deadline.abort();
  }, timeoutMs);
  let runResult;
  try {
    runResult = await engine.run(
      {
        taskKind: options.taskKind ?? 'joy-code-edit',
        runId,
        baseRevision:
          typeof options.revision === 'number' ? `rev-${options.revision}` : options.revision,
        request: options.prompt,
        context: {
          projectId: options.project.id,
          title: options.project.title,
        },
      },
      deadline.signal,
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : 'JOY_AGENT_PROVIDER_INCOMPATIBLE';
    const status = traffic.lastStatus;
    throw new AgentRunError(
      timedOut ? 'JOY_AGENT_TIMEOUT' : code,
      explainFailure(code, traffic, config.baseUrl, config.modelId, timedOut, timeoutMs),
      status !== undefined && status >= 400 ? status : undefined,
    );
  } finally {
    clearTimeout(timer);
  }

  out.line(); // newline after text-deltas
  out.success(`Joy Agent finished in ${runResult.steps} step(s).`);

  const staged = bridge.getStagedOperations();
  const applyStaged = (): ApplyOutcome => applyAllOrNothing(bridge, options.project);

  let outcome: ApplyOutcome = {
    applied: false,
    updatedProject: options.project,
    appliedCount: 0,
    errors: [],
  };
  if (options.apply) {
    out.info('Applying staged operations to project...');
    outcome = applyStaged();
    if (outcome.errors.length > 0) {
      out.warn(
        `Refusing to apply: ${outcome.errors.length} staged operation(s) are invalid, so nothing was changed:`,
      );
      for (const err of outcome.errors) out.line(`  ${c('!', 'yellow')} ${err}`);
    } else {
      out.success(`Successfully applied ${outcome.appliedCount} operation(s).`);
    }
  }

  return {
    ...outcome,
    resultText: runResult.text,
    capability: runResult.capability,
    steps: runResult.steps,
    staged,
    stagedStock,
    modelId: config.modelId,
    provider: config.provider,
    applyStaged,
  };
}

/** The part of a slot that a run applies: its instructions and its settings. */
function slotSettingsFor(slot: AgentSlot): JoyAgentSlotSettings {
  return {
    ...(slot.instructions === '' ? {} : { instructions: slot.instructions }),
    ...(slot.settings.temperature === undefined ? {} : { temperature: slot.settings.temperature }),
    ...(slot.settings.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: slot.settings.maxOutputTokens }),
  };
}
