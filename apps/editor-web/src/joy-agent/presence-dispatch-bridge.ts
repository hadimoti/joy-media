import type {
  AgentPresenceStore,
  AgentPresenceState,
  JoyAgentPhase,
  JoyAgentPresenceEvent,
  JoyAgentTarget,
} from '../agent-presence.js';
import {
  resolveValidatedOperationDispatch,
  semanticSurfaceSpec,
  type AgentTargetSnapshot,
  type JoyAgentOperationDispatchInput,
} from '../agent-ui-targets.js';
import { migrateLegacyPresenceIntent } from '../agent-surface-specs.js';
import {
  isAuthorizedPresenceOrigin,
  type JoyAgentActiveRunState,
  type JoyAgentLiveActivityTracker,
  type JoyAgentRunTargetSurface,
  type JoyAgentScopedTargetRef,
  type JoyAgentTargetOrigin,
} from './run-events.js';
import type { HostRpcHandlerContext, HostRpcMethod, HostRpcMethods } from './host-rpc.js';

export interface HostRpcPresenceDescriptor {
  readonly surface: JoyAgentRunTargetSurface;
  readonly target: JoyAgentTarget;
  readonly operationKind: string;
  readonly stepLabel: string;
  readonly autoOpenTarget: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Derive a trusted semantic target surface for a validated Host RPC tool call.
 * Uncommitted model proposals (`validate_proposal`) stay anchored at Composer
 * so proposal validation never fabricates target visits or auto-opens tabs.
 */
export function describeHostRpcPresence(
  methodName: string,
  args: unknown,
): HostRpcPresenceDescriptor | undefined {
  const obj = isPlainRecord(args) ? args : undefined;

  if (methodName === 'update_plan_steps') {
    return {
      surface: 'composer',
      target: { panelId: 'agent', sectionId: 'composer' },
      operationKind: 'tool.update_plan_steps',
      stepLabel: 'Updating plan in Joy Code',
      autoOpenTarget: false,
    };
  }

  if (methodName === 'read_project_context') {
    const scope =
      typeof obj?.section === 'string'
        ? obj.section
        : typeof obj?.scope === 'string'
          ? obj.scope
          : 'summary';
    if (scope === 'tracks' || scope === 'clips' || scope === 'timeline') {
      return {
        surface: 'timeline',
        target: { panelId: 'timeline', sectionId: 'timeline' },
        operationKind: 'tool.read_timeline',
        stepLabel: 'Inspecting cuts in Timeline',
        autoOpenTarget: true,
      };
    }
    if (scope === 'selection' || scope === 'inspector' || scope === 'visual') {
      return {
        surface: 'inspector',
        target: { panelId: 'inspector', sectionId: 'visual' },
        operationKind: 'tool.read_selection',
        stepLabel: 'Inspecting selection in Inspector',
        autoOpenTarget: true,
      };
    }
    if (scope === 'assets' || scope === 'media') {
      return {
        surface: 'media',
        target: { panelId: 'media', sectionId: 'media' },
        operationKind: 'tool.read_assets',
        stepLabel: 'Scanning assets in Assets',
        autoOpenTarget: true,
      };
    }
    return {
      surface: 'composer',
      target: { panelId: 'agent', sectionId: 'composer' },
      operationKind: 'tool.read_project',
      stepLabel: 'Reading project context in Joy Code',
      autoOpenTarget: false,
    };
  }

  if (methodName === 'validate_proposal') {
    return {
      surface: 'composer',
      target: { panelId: 'agent', sectionId: 'composer' },
      operationKind: 'proposal.validate',
      stepLabel: 'Validating proposal in Joy Code',
      autoOpenTarget: false,
    };
  }

  if (methodName === 'media_transcript') {
    const migrated = migrateLegacyPresenceIntent({
      panelId: 'media',
      sectionId: 'captions',
      operationKind: 'tool.media_transcript',
    });
    return {
      surface: migrated.surface,
      target: { panelId: migrated.panelId, sectionId: migrated.sectionId },
      operationKind: 'tool.create_captions',
      stepLabel: 'Inspecting transcript in Timeline CC',
      autoOpenTarget: true,
    };
  }

  if (
    methodName === 'media_frames' ||
    methodName === 'media_frames_view' ||
    methodName === 'media_contact_sheet' ||
    methodName === 'media_observe' ||
    methodName === 'qc_report_read'
  ) {
    return {
      surface: 'monitor',
      target: { panelId: 'monitor', sectionId: 'preview' },
      operationKind: `tool.${methodName}`,
      stepLabel: 'Inspecting video frames in Monitor',
      autoOpenTarget: true,
    };
  }

  if (methodName === 'qc_repair_run') {
    return {
      surface: 'timeline',
      target: { panelId: 'timeline', sectionId: 'timeline' },
      operationKind: 'tool.qc_repair_run',
      stepLabel: 'Checking QC timeline targets',
      autoOpenTarget: true,
    };
  }

  if (methodName === 'media_describe' || methodName === 'attach_generated_media') {
    return {
      surface: 'media',
      target: { panelId: 'media', sectionId: 'media' },
      operationKind: `tool.${methodName}`,
      stepLabel: 'Inspecting project media in Assets',
      autoOpenTarget: true,
    };
  }

  if (methodName === 'stock_search') {
    return {
      surface: 'media',
      target: { panelId: 'media', sectionId: 'media' },
      operationKind: 'tool.stock_search',
      stepLabel: 'Searching cloud stock media',
      autoOpenTarget: false,
    };
  }

  if (methodName === 'stock_import') {
    return {
      surface: 'media',
      target: { panelId: 'media', sectionId: 'media' },
      operationKind: 'tool.stock_import',
      stepLabel: 'Saving stock asset to Asset Library',
      autoOpenTarget: false,
    };
  }

  if (
    methodName === 'look_apply' ||
    methodName === 'look_update' ||
    methodName === 'look_reset_overrides' ||
    methodName === 'look_detach'
  ) {
    return {
      surface: 'inspector',
      target: { panelId: 'inspector', sectionId: 'visual' },
      operationKind: `tool.${methodName}`,
      stepLabel: 'Staging Look parameters in Inspector',
      autoOpenTarget: false,
    };
  }

  return undefined;
}

function lifecyclePhaseForPresence(phase: JoyAgentPhase): JoyAgentActiveRunState {
  switch (phase) {
    case 'connecting':
    case 'thinking':
    case 'inspecting':
      return 'inspecting';
    case 'planning':
      return 'preparing';
    case 'previewing':
      return 'preview-ready';
    case 'awaiting-approval':
      return 'awaiting-approval';
    case 'applying':
      return 'committing';
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    case 'failed':
      return 'failed';
  }
}

export interface JoyAgentPresenceBridgeOptions {
  readonly projectId: string;
  readonly runId: string;
  readonly store?: AgentPresenceStore | undefined;
  readonly tracker?: JoyAgentLiveActivityTracker | undefined;
}

export interface JoyAgentPresenceBridge {
  readonly projectId: string;
  readonly runId: string;
  begin(revision: number, at?: string, stepLabel?: string): void;
  nextSeq(hint?: number): number;
  emitActivity(input: {
    readonly seqHint?: number;
    readonly revision: number;
    readonly phase: JoyAgentPhase;
    readonly kind?: JoyAgentPresenceEvent['kind'];
    readonly at?: string;
    readonly stepLabel: string;
    readonly operationKind: string;
    readonly targetSurface: JoyAgentRunTargetSurface;
    readonly targets?: readonly JoyAgentTarget[];
    readonly autoOpenTarget?: boolean;
    readonly canStop?: boolean;
    readonly progress?: JoyAgentPresenceEvent['progress'];
    readonly preview?: JoyAgentPresenceEvent['preview'];
    readonly errorCode?: JoyAgentPresenceEvent['errorCode'];
    readonly origin?: JoyAgentTargetOrigin;
    readonly scopedTarget?: JoyAgentScopedTargetRef;
  }): AgentPresenceState | undefined;
  emitValidatedOperations(input: {
    readonly source: JoyAgentOperationDispatchInput['source'];
    readonly origin?: JoyAgentTargetOrigin;
    readonly scopedTarget?: JoyAgentScopedTargetRef;
    readonly operations?: JoyAgentOperationDispatchInput['operations'];
    readonly toolName?: string;
    readonly snapshot?: AgentTargetSnapshot;
    readonly revision: number;
    readonly phase: JoyAgentPhase;
    readonly at?: string;
    readonly canStop?: boolean;
  }): boolean;
  emitPreviewRender(input: {
    readonly revision: number;
    readonly at?: string;
    readonly targets?: readonly JoyAgentTarget[];
    readonly preview?: JoyAgentPresenceEvent['preview'];
  }): void;
  emitTerminal(input: {
    readonly status: 'completed' | 'cancelled' | 'failed';
    readonly revision: number;
    readonly at?: string;
    readonly stepLabel?: string;
    readonly operationKind?: string;
    readonly errorCode?: JoyAgentPresenceEvent['errorCode'];
    readonly targets?: readonly JoyAgentTarget[];
  }): void;
}

export function createJoyAgentPresenceBridge(
  options: JoyAgentPresenceBridgeOptions,
): JoyAgentPresenceBridge {
  const { projectId, runId, store, tracker } = options;
  let lastDispatchedSeq = -1;
  let begun = false;
  let terminalDispatched = false;

  const isOwnedRun = (): boolean => {
    if (!store) return true;
    const snap = store.getState();
    if (snap.projectId !== undefined && snap.projectId !== projectId) return false;
    if (snap.runId !== undefined && snap.runId !== runId) return false;
    return true;
  };

  const nextSeq = (hint?: number): number => {
    const storeSeq = store && isOwnedRun() ? store.getState().seq : -1;
    const trackerSeq =
      tracker && tracker.getSnapshot().runId === runId ? tracker.getSnapshot().sequence : 0;
    const base = Math.max(lastDispatchedSeq, storeSeq, trackerSeq);
    const candidate = hint !== undefined && Number.isSafeInteger(hint) ? hint : base + 1;
    const monotonic = candidate > base ? candidate : base + 1;
    lastDispatchedSeq = monotonic;
    return monotonic;
  };

  const begin = (
    revision: number,
    at = new Date().toISOString(),
    stepLabel = 'Starting Joy Code run',
  ) => {
    begun = true;
    terminalDispatched = false;
    lastDispatchedSeq = -1;
    store?.beginRun(runId, revision, projectId);
    tracker?.beginRun({
      projectId,
      runId,
      at,
      stepLabel,
      operationKind: 'run.start',
    });
  };

  const emitActivity: JoyAgentPresenceBridge['emitActivity'] = (input) => {
    if (!isOwnedRun() || terminalDispatched) return undefined;
    if (input.origin !== undefined && !isAuthorizedPresenceOrigin(input.origin)) {
      return undefined;
    }
    if (!begun) {
      begin(input.revision, input.at, input.stepLabel);
    }
    const at = input.at ?? new Date().toISOString();
    const seq = Math.max(1, nextSeq(input.seqHint));
    const kind =
      input.kind ??
      (input.phase === 'completed'
        ? 'completed'
        : input.phase === 'cancelled'
          ? 'cancelled'
          : input.phase === 'failed'
            ? 'failed'
            : input.phase === 'awaiting-approval'
              ? 'approval-required'
              : input.phase === 'previewing'
                ? 'preview'
                : 'activity');
    const isTerminal = kind === 'completed' || kind === 'cancelled' || kind === 'failed';
    if (isTerminal) terminalDispatched = true;

    const canStop = isTerminal ? false : (input.canStop ?? true);
    const targets = input.targets ?? [
      {
        panelId: semanticSurfaceSpec(input.targetSurface).panelId,
        sectionId: semanticSurfaceSpec(input.targetSurface).sectionId,
      },
    ];

    const effectiveRevision =
      store && isOwnedRun() ? Math.max(input.revision, store.getState().revision) : input.revision;
    const event: JoyAgentPresenceEvent = {
      protocolVersion: 1,
      projectId,
      runId,
      seq,
      at,
      revision: effectiveRevision,
      kind,
      phase: input.phase,
      targets,
      stepLabel: input.stepLabel,
      operationKind: input.operationKind,
      targetSurface: input.targetSurface,
      ...(input.autoOpenTarget === undefined ? {} : { autoOpenTarget: input.autoOpenTarget }),
      canStop,
      ...(input.progress === undefined ? {} : { progress: input.progress }),
      ...(input.preview === undefined ? {} : { preview: input.preview }),
      ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
    };

    store?.dispatch(event);
    tracker?.push({
      projectId,
      runId,
      sequence: seq,
      at,
      phase: lifecyclePhaseForPresence(input.phase),
      stepLabel: input.stepLabel,
      operationKind: input.operationKind,
      targetSurface: input.targetSurface,
      canStop,
      targetStatus: 'verified',
      ...(input.scopedTarget === undefined ? {} : { scopedTarget: input.scopedTarget }),
      ...(input.origin === undefined ? {} : { origin: input.origin }),
    });
    return store?.getState();
  };

  const emitValidatedOperations: JoyAgentPresenceBridge['emitValidatedOperations'] = (input) => {
    if (!isOwnedRun() || terminalDispatched) return false;
    const at = input.at ?? new Date().toISOString();
    const resolution = resolveValidatedOperationDispatch({
      source: input.source,
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      ...(input.scopedTarget === undefined ? {} : { scopedTarget: input.scopedTarget }),
      ...(input.operations === undefined ? {} : { operations: input.operations }),
      ...(input.toolName === undefined ? {} : { toolName: input.toolName }),
      ...(input.snapshot === undefined ? {} : { snapshot: input.snapshot }),
    });

    if (!resolution.accepted) {
      return false;
    }

    let emittedAny = false;
    for (const step of resolution.steps) {
      if (!step.verified) {
        const seq = Math.max(1, nextSeq());
        const reason =
          step.diagnosticReason ?? `${step.target.panelId} target could not be verified.`;
        const code = step.diagnosticCode ?? 'unverified-target';
        store?.dispatch({
          protocolVersion: 1,
          projectId,
          runId,
          seq,
          at,
          revision: input.revision,
          kind: 'activity',
          phase: input.phase,
          stepLabel: step.stepLabel,
          operationKind: step.operationKind,
          canStop: input.canStop ?? true,
          targetDiagnostic: {
            surface: step.surface,
            code,
            reason,
            operationKind: step.operationKind,
          },
        });
        tracker?.recordUnavailableTarget({
          projectId,
          runId,
          sequence: seq,
          at,
          phase: lifecyclePhaseForPresence(input.phase),
          stepLabel: step.stepLabel,
          operationKind: step.operationKind,
          targetSurface: step.surface,
          diagnosticCode: code,
          diagnosticReason: reason,
          canStop: input.canStop ?? true,
        });
        continue;
      }

      emitActivity({
        revision: input.revision,
        phase: input.phase,
        at,
        stepLabel: step.stepLabel,
        operationKind: step.operationKind,
        targetSurface: step.surface,
        targets: [step.target],
        autoOpenTarget: step.surface !== 'composer',
        canStop: input.canStop ?? true,
        ...(input.origin === undefined ? {} : { origin: input.origin }),
        ...(input.scopedTarget === undefined ? {} : { scopedTarget: input.scopedTarget }),
      });
      emittedAny = true;
    }
    return emittedAny;
  };

  const emitPreviewRender: JoyAgentPresenceBridge['emitPreviewRender'] = (input) => {
    emitActivity({
      revision: input.revision,
      phase: 'previewing',
      kind: 'preview',
      ...(input.at === undefined ? {} : { at: input.at }),
      stepLabel: 'Previewing edits in Monitor',
      operationKind: 'render.preview',
      targetSurface: 'monitor',
      targets: input.targets ?? [{ panelId: 'monitor', sectionId: 'preview' }],
      autoOpenTarget: true,
      canStop: true,
      ...(input.preview === undefined ? {} : { preview: input.preview }),
    });
  };

  const emitTerminal: JoyAgentPresenceBridge['emitTerminal'] = (input) => {
    const defaultLabel =
      input.status === 'completed'
        ? 'Completed edits — returning to Joy Code'
        : input.status === 'cancelled'
          ? 'Stopped run — returning to Joy Code'
          : 'Run failed — returning to Joy Code';
    const defaultOp =
      input.status === 'completed'
        ? 'run.complete'
        : input.status === 'cancelled'
          ? 'run.cancel'
          : 'run.fail';
    emitActivity({
      revision: input.revision,
      phase: input.status,
      kind: input.status,
      ...(input.at === undefined ? {} : { at: input.at }),
      stepLabel: input.stepLabel ?? defaultLabel,
      operationKind: input.operationKind ?? defaultOp,
      targetSurface: 'composer',
      targets:
        input.status === 'cancelled'
          ? []
          : (input.targets ?? [{ panelId: 'agent', sectionId: 'composer' }]),
      autoOpenTarget: false,
      canStop: false,
      ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
    });
  };

  return {
    projectId,
    runId,
    begin,
    nextSeq,
    emitActivity,
    emitValidatedOperations,
    emitPreviewRender,
    emitTerminal,
  };
}

export interface InstrumentedToolSettledEntry {
  readonly methodName: string;
  readonly label: string;
  readonly status: 'completed' | 'failed';
  readonly argsSummary?: string | undefined;
  readonly resultSummary?: string | undefined;
  readonly errorDetail?: string | undefined;
}

function summarizeToolPayload(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value.slice(0, 180);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    const serialized = JSON.stringify(value);
    return serialized.length > 180 ? `${serialized.slice(0, 177)}…` : serialized;
  } catch {
    return undefined;
  }
}

/**
 * Wrap validated Host RPC methods so active tool executions stream truthful,
 * run-scoped target activity without granting routing control to provider inputs.
 */
export function instrumentJoyAgentHostRpcMethods(
  methods: HostRpcMethods,
  deps: {
    readonly bridge: JoyAgentPresenceBridge;
    readonly getRevision: () => number;
    readonly isRunCurrent: () => boolean;
    readonly onToolSettled?: ((entry: InstrumentedToolSettledEntry) => void) | undefined;
  },
): HostRpcMethods {
  const wrapped: Record<string, HostRpcMethod<unknown, unknown>> = {};
  for (const [name, method] of Object.entries(methods) as [
    string,
    HostRpcMethod<unknown, unknown>,
  ][]) {
    if (!method) continue;
    wrapped[name] = {
      ...method,
      execute: (args: unknown, context: HostRpcHandlerContext) => {
        const descriptor = describeHostRpcPresence(name, args);
        if (deps.isRunCurrent()) {
          if (descriptor !== undefined) {
            deps.bridge.emitActivity({
              revision: deps.getRevision(),
              phase: name === 'validate_proposal' ? 'planning' : 'inspecting',
              stepLabel: descriptor.stepLabel,
              operationKind: descriptor.operationKind,
              targetSurface: descriptor.surface,
              targets: [descriptor.target],
              autoOpenTarget: descriptor.autoOpenTarget,
              canStop: true,
              origin: 'validated-tool-start',
            });
          }
        }
        const label = descriptor?.stepLabel ?? name;
        const argsSummary = summarizeToolPayload(args);
        const notifyOk = (res: unknown) => {
          if (!deps.isRunCurrent() || deps.onToolSettled === undefined) return;
          deps.onToolSettled({
            methodName: name,
            label,
            status: 'completed',
            argsSummary,
            resultSummary: summarizeToolPayload(res) ?? 'Completed',
          });
        };
        const notifyErr = (err: unknown) => {
          if (!deps.isRunCurrent() || deps.onToolSettled === undefined) return;
          deps.onToolSettled({
            methodName: name,
            label,
            status: 'failed',
            argsSummary,
            errorDetail: err instanceof Error ? err.message : String(err),
          });
        };
        try {
          const out = method.execute(args, context);
          if (
            out !== null &&
            typeof out === 'object' &&
            'then' in out &&
            typeof out.then === 'function'
          ) {
            return Promise.resolve(out).then(
              (resolved) => {
                notifyOk(resolved);
                return resolved;
              },
              (rejected) => {
                notifyErr(rejected);
                throw rejected;
              },
            );
          }
          notifyOk(out);
          return out;
        } catch (err) {
          notifyErr(err);
          throw err;
        }
      },
    };
  }
  return wrapped as HostRpcMethods;
}
