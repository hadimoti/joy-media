import { useEffect, useState } from 'react';
import type { HumanInputRequest } from '@joy-media/workflow-engine';
import type { EditorSession } from './editor-session.js';
import {
  extractWorkflowInputs,
  loadWorkflow,
  listWorkflows,
  deleteWorkflow,
  type RecordedWorkflow,
  type WorkflowStorage,
} from './workflow-recorder.js';
import {
  loadFirstPartyWorkflows,
  getFirstPartyWorkflowVersion,
  detectDerivedFrom,
} from './first-party-workflows.js';
import {
  discardParkedWorkflowRun,
  listParkedWorkflowRuns,
  type WorkflowRunOutcome,
} from './workflow-runner.js';
import { CloseIcon, PlayIcon, RefreshIcon, TrashIcon, BadgeIcon } from './icons.js';
import { PanelShell, type PanelTabSpec } from './PanelShell.js';
import { panelTabIconUrl } from './panel-tab-icons.js';

const TABS: readonly PanelTabSpec[] = [
  { id: 'saved', label: 'Saved' },
  { id: 'system', label: 'System' },
];

export interface WorkflowInputParameter {
  readonly name: string;
  readonly type: 'string' | 'number';
  readonly description: string;
  readonly default?: unknown;
}

interface ApprovalState {
  readonly runId: string;
  readonly workflowId: string;
  readonly nodeId: string;
  readonly request: HumanInputRequest;
  readonly selected: ReadonlySet<string>;
}

export function parametersFromSchema(
  schema: Record<string, unknown>,
  selectedClip:
    | {
        readonly trackId: string;
        readonly clip: {
          readonly id: string;
          readonly startUs: number;
          readonly durationUs: number;
        };
      }
    | undefined,
): WorkflowInputParameter[] {
  const properties = (schema.properties as Record<string, unknown> | undefined) ?? {};
  const required = (schema.required as string[] | undefined) ?? [];
  const names = required.length > 0 ? required : Object.keys(properties);

  return names.map((name) => {
    const propertySchema = (properties[name] as Record<string, unknown> | undefined) ?? {};
    let defaultValue = propertySchema.default;
    if (defaultValue === undefined) {
      if (name === 'trackId' && selectedClip !== undefined) defaultValue = selectedClip.trackId;
      else if (name === 'clipId' && selectedClip !== undefined) defaultValue = selectedClip.clip.id;
      else if (name === 'clipStartUs' && selectedClip !== undefined)
        defaultValue = selectedClip.clip.startUs;
      else if (name === 'clipDurationUs' && selectedClip !== undefined)
        defaultValue = selectedClip.clip.durationUs;
      else if (name === 'clipSourceInUs') defaultValue = 0;
      else if ((name === 'atUs' || name === 'newStartUs') && selectedClip !== undefined)
        defaultValue = selectedClip.clip.startUs;
      else if (name === 'newEndUs' && selectedClip !== undefined)
        defaultValue = selectedClip.clip.startUs + selectedClip.clip.durationUs;
      else if (name === 'newClipId' && selectedClip !== undefined)
        defaultValue = `${selectedClip.clip.id}-split-${selectedClip.clip.startUs}`;
    }
    const schemaType = propertySchema.type;
    const type: 'string' | 'number' =
      schemaType === 'number' || schemaType === 'integer' ? 'number' : 'string';
    return {
      name: name === 'asset' ? 'assetId' : name,
      type,
      description:
        name === 'asset'
          ? ((propertySchema.description as string | undefined) ?? 'Opaque source video asset id')
          : ((propertySchema.description as string | undefined) ?? name),
      default: defaultValue,
    };
  });
}

function candidateKey(candidate: unknown, index: number): string {
  if (typeof candidate === 'object' && candidate !== null) {
    const record = candidate as Record<string, unknown>;
    if (typeof record.title === 'string') return record.title;
    if (typeof record.id === 'string') return record.id;
  }
  return `candidate-${String(index)}`;
}

export function approvalItemsFromPayload(payload: unknown): readonly unknown[] {
  if (typeof payload !== 'object' || payload === null) return [];
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.speakers)) return record.speakers;
  if (Array.isArray(record.candidates)) return record.candidates;
  return [];
}

interface WorkflowOutcomeSignals {
  readonly hasDeferredOutput: boolean;
  readonly hasFixtureOutput: boolean;
}

function collectOutcomeSignals(value: unknown, seen = new Set<object>()): WorkflowOutcomeSignals {
  if (value === null || value === undefined) {
    return { hasDeferredOutput: false, hasFixtureOutput: false };
  }
  if (Array.isArray(value)) {
    return value.reduce<WorkflowOutcomeSignals>(
      (combined, item) => {
        const next = collectOutcomeSignals(item, seen);
        return {
          hasDeferredOutput: combined.hasDeferredOutput || next.hasDeferredOutput,
          hasFixtureOutput: combined.hasFixtureOutput || next.hasFixtureOutput,
        };
      },
      { hasDeferredOutput: false, hasFixtureOutput: false },
    );
  }
  if (typeof value !== 'object') {
    return { hasDeferredOutput: false, hasFixtureOutput: false };
  }
  if (seen.has(value)) {
    return { hasDeferredOutput: false, hasFixtureOutput: false };
  }
  seen.add(value);
  const record = value as Record<string, unknown>;
  let hasDeferredOutput =
    record.deferred === true ||
    record.deferredToEditor === true ||
    typeof record.deferredEndpoint === 'string' ||
    typeof record.deferredJobType === 'string' ||
    typeof record.deferredCommand === 'string' ||
    record.inMemoryManifest === true;
  let hasFixtureOutput = record.method === 'fixture';
  for (const nested of Object.values(record)) {
    const next = collectOutcomeSignals(nested, seen);
    hasDeferredOutput ||= next.hasDeferredOutput;
    hasFixtureOutput ||= next.hasFixtureOutput;
  }
  return { hasDeferredOutput, hasFixtureOutput };
}

export function summarizeWorkflowOutcome(outcome: WorkflowRunOutcome): string {
  if (outcome.status === 'waiting_for_input') {
    return `Awaiting approval: ${outcome.request.kind}${outcome.recovery === 'session-only' ? '. Browser storage is unavailable or full; this approval may be lost on reload.' : ''}`;
  }
  if (outcome.status === 'failed') {
    return `Workflow run failed: ${outcome.error}`;
  }
  const signals = collectOutcomeSignals(outcome.outputs);
  if (signals.hasDeferredOutput && signals.hasFixtureOutput) {
    return `Workflow ${outcome.workflowId} completed with deferred and fixture-backed outputs. Inspect the result before treating it as finished.`;
  }
  if (signals.hasDeferredOutput) {
    return `Workflow ${outcome.workflowId} completed with deferred outputs. Inspect the result before treating it as finished.`;
  }
  if (signals.hasFixtureOutput) {
    return `Workflow ${outcome.workflowId} completed with fixture-backed outputs. Inspect the result before treating it as finished.`;
  }
  return `Workflow ${outcome.workflowId} finished.`;
}

/** Map each approval request to the response shape its workflow declares. */
export function humanInputsForApproval(
  request: HumanInputRequest,
  nodeId: string,
  selected: ReadonlySet<string>,
): Record<string, unknown> {
  const payload =
    typeof request.payload === 'object' && request.payload !== null
      ? (request.payload as Record<string, unknown>)
      : {};

  if (request.kind === 'choose-candidates') {
    const field = Array.isArray(payload.speakers)
      ? 'speakers'
      : Array.isArray(payload.candidates)
        ? 'candidates'
        : 'candidates';
    const values = Array.isArray(payload[field]) ? payload[field] : [];
    return {
      [nodeId]: {
        [field]: values.filter((candidate, index) => selected.has(candidateKey(candidate, index))),
      },
    };
  }

  if (request.kind === 'approve-render') {
    return { [nodeId]: { approved: Array.isArray(payload.items) ? payload.items : [] } };
  }

  if (request.kind === 'accept-edit-diff') {
    // The podcast workflow consumes `response.ranges`; sending the generic
    // `{approved: true}` shape leaves trim's reference unresolved.
    return { [nodeId]: { ranges: Array.isArray(payload.ranges) ? payload.ranges : [] } };
  }

  return { [nodeId]: { approved: true } };
}

export function WorkflowsPanel({
  session,
  storage,
  selectedClipIds,
  playheadUs,
  onRun,
  onResume,
}: {
  readonly session: EditorSession;
  readonly storage: WorkflowStorage;
  readonly selectedClipIds: readonly string[];
  readonly playheadUs: number;
  readonly onRun: (
    workflowId: string,
    inputs: Record<string, unknown>,
  ) => Promise<WorkflowRunOutcome>;
  readonly onResume: (
    runId: string,
    humanInputs: Record<string, unknown>,
  ) => Promise<WorkflowRunOutcome>;
}) {
  const [workflows, setWorkflows] = useState(() => listWorkflows(session, storage));
  const [tab, setTab] = useState('saved');
  const [runModal, setRunModal] = useState<
    { workflowId: string; parameters: WorkflowInputParameter[] } | undefined
  >(undefined);
  const [runInputs, setRunInputs] = useState<Record<string, string>>({});
  const [approval, setApproval] = useState<ApprovalState | undefined>(undefined);
  const [statusMessage, setStatusMessage] = useState<string | undefined>(undefined);

  void playheadUs;

  const handleDelete = (workflowId: string) => {
    deleteWorkflow(session, workflowId, storage);
    setWorkflows(listWorkflows(session, storage));
  };

  const selectedClip = (() => {
    if (selectedClipIds.length === 0) return undefined;
    const composition = session.timelineProject.compositions.root;
    if (composition === undefined) return undefined;
    for (const track of composition.tracks) {
      const clip = track.clips.find((c) => c.id === selectedClipIds[0]);
      if (clip !== undefined) return { trackId: track.id, clip };
    }
    return undefined;
  })();

  const systemWorkflows = loadFirstPartyWorkflows();
  const systemWorkflowVersion = getFirstPartyWorkflowVersion();

  function applyOutcome(outcome: WorkflowRunOutcome): void {
    if (outcome.status === 'waiting_for_input') {
      const candidates = approvalItemsFromPayload(outcome.request.payload);
      setApproval({
        runId: outcome.runId,
        workflowId: outcome.workflowId,
        nodeId: outcome.nodeId,
        request: outcome.request,
        selected: new Set(
          candidates.map((candidate, index) => candidateKey(candidate, index)).slice(0, 2),
        ),
      });
      setStatusMessage(summarizeWorkflowOutcome(outcome));
      return;
    }
    setApproval(undefined);
    setStatusMessage(summarizeWorkflowOutcome(outcome));
  }

  useEffect(() => {
    setApproval(undefined);
    const parked = listParkedWorkflowRuns(session, storage)[0];
    if (parked === undefined) return;
    const candidates = approvalItemsFromPayload(parked.request.payload);
    setApproval({
      runId: parked.runId,
      workflowId: parked.workflowId,
      nodeId: parked.nodeId,
      request: parked.request,
      selected: new Set(
        candidates.map((candidate, index) => candidateKey(candidate, index)).slice(0, 2),
      ),
    });
    setStatusMessage(
      summarizeWorkflowOutcome({
        status: 'waiting_for_input',
        workflowId: parked.workflowId,
        runId: parked.runId,
        nodeId: parked.nodeId,
        request: parked.request,
        checkpoint: parked.checkpoint,
      }),
    );
  }, [session, storage]);

  function openRunModal(workflowId: string) {
    const recorded = loadWorkflow(session, workflowId, storage);
    let schema: Record<string, unknown>;
    if (recorded !== undefined) {
      schema = extractWorkflowInputs(recorded.workflow.nodes);
    } else {
      const systemWf = systemWorkflows.find((entry) => entry.workflow.id === workflowId);
      if (systemWf === undefined) return;
      schema = systemWf.workflow.inputs as Record<string, unknown>;
    }
    const parameters = parametersFromSchema(schema, selectedClip);
    const initial: Record<string, string> = {};
    for (const parameter of parameters) {
      initial[parameter.name] = parameter.default !== undefined ? String(parameter.default) : '';
    }
    setRunInputs(initial);
    setRunModal({ workflowId, parameters });
  }

  async function submitRun() {
    if (runModal === undefined) return;
    const inputs: Record<string, unknown> = {};
    for (const parameter of runModal.parameters) {
      const raw = runInputs[parameter.name];
      if (raw === undefined || raw === '') {
        if (parameter.default !== undefined) {
          inputs[parameter.name] = parameter.default;
        }
        continue;
      }
      inputs[parameter.name] = parameter.type === 'number' ? Number(raw) : raw;
    }
    const workflowId = runModal.workflowId;
    setRunModal(undefined);
    setRunInputs({});
    const outcome = await onRun(workflowId, inputs);
    applyOutcome(outcome);
  }

  async function submitApproval() {
    if (approval === undefined) return;
    const humanInputs = humanInputsForApproval(
      approval.request,
      approval.nodeId,
      approval.selected,
    );

    const outcome = await onResume(approval.runId, humanInputs);
    applyOutcome(outcome);
  }

  function toggleCandidate(key: string) {
    setApproval((current) => {
      if (current === undefined) return current;
      const next = new Set(current.selected);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return { ...current, selected: next };
    });
  }

  function renderRecordedRow(recorded: RecordedWorkflow) {
    const derivedFrom = detectDerivedFrom(recorded);
    const hasInputs =
      Object.keys(
        (extractWorkflowInputs(recorded.workflow.nodes).properties as Record<string, unknown>) ??
          {},
      ).length > 0;
    return (
      <li key={recorded.workflow.id} className="workflow-row">
        <div className="workflow-row-main">
          <strong>{recorded.workflow.name}</strong>
          <span>v{recorded.workflow.version}</span>
          {derivedFrom !== undefined && (
            <span className="derived-badge" title={`Derived from: ${derivedFrom}`}>
              <BadgeIcon />
              derived from: {derivedFrom.replace('joy.first-party.', '')}
            </span>
          )}
        </div>
        <div className="workflow-row-actions">
          <button
            className="icon-button"
            onClick={() =>
              hasInputs
                ? openRunModal(recorded.workflow.id)
                : void onRun(recorded.workflow.id, {}).then(applyOutcome)
            }
            aria-label={`Run ${recorded.workflow.name}`}
            title={`Run ${recorded.workflow.name}`}
          >
            <PlayIcon />
          </button>
          <button
            className="icon-button"
            onClick={() => handleDelete(recorded.workflow.id)}
            aria-label={`Delete ${recorded.workflow.name}`}
            title={`Delete ${recorded.workflow.name}`}
          >
            <TrashIcon />
          </button>
        </div>
      </li>
    );
  }

  function renderSystemRow(entry: {
    readonly workflow: {
      readonly id: string;
      readonly name: string;
      readonly version: string;
      readonly inputs: Record<string, unknown>;
    };
  }) {
    const properties =
      (entry.workflow.inputs.properties as Record<string, unknown> | undefined) ?? {};
    const hasInputs = Object.keys(properties).length > 0;
    return (
      <li key={entry.workflow.id} className="workflow-row">
        <div className="workflow-row-main">
          <strong>{entry.workflow.name}</strong>
          <span>v{entry.workflow.version}</span>
        </div>
        <div className="workflow-row-actions">
          <button
            className="icon-button"
            onClick={() =>
              hasInputs
                ? openRunModal(entry.workflow.id)
                : void onRun(entry.workflow.id, {}).then(applyOutcome)
            }
            aria-label={`Run ${entry.workflow.name}`}
            title={`Run with inputs`}
          >
            <PlayIcon />
          </button>
        </div>
      </li>
    );
  }

  const approvalCandidates =
    approval?.request.kind === 'choose-candidates'
      ? approvalItemsFromPayload(approval.request.payload)
      : [];

  const isEmpty = workflows.length === 0 && systemWorkflows.length === 0;
  const parkedRuns = listParkedWorkflowRuns(session, storage);
  const approvalIsStale =
    approval !== undefined &&
    parkedRuns.find((run) => run.runId === approval.runId)?.baseRevision !==
      session.projectRevisionId;

  return (
    <PanelShell
      title="Workflows"
      iconUrl={panelTabIconUrl('workflows')}
      className="workflows-panel"
      tabs={TABS}
      activeTab={tab}
      onTabChange={setTab}
      {...(statusMessage !== undefined
        ? { note: statusMessage }
        : isEmpty
          ? { note: 'Run and save an Agent action to create your first workflow.' }
          : {})}
      actions={
        <button
          type="button"
          className="icon-button"
          aria-label="Refresh workflow list"
          title="Refresh workflow list"
          onClick={() => setWorkflows(listWorkflows(session, storage))}
        >
          <RefreshIcon />
        </button>
      }
    >
      {parkedRuns.length > 0 && (
        <section aria-label="Saved workflow approvals">
          <h4>Pending approvals in this project</h4>
          <p>Saved in this browser. Review each request before continuing.</p>
          <ul className="workflow-list">
            {parkedRuns.map((run) => (
              <li className="workflow-row" key={run.runId}>
                <span>
                  {run.workflow.name} — {run.request.kind}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    applyOutcome({
                      status: 'waiting_for_input',
                      ...run,
                    })
                  }
                >
                  Review approval
                </button>
                <button
                  type="button"
                  onClick={() => {
                    discardParkedWorkflowRun(session, run.runId, storage);
                    if (approval?.runId === run.runId) setApproval(undefined);
                    setStatusMessage('Saved workflow run discarded. No further steps were run.');
                  }}
                >
                  Discard saved run
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {runModal !== undefined && (
        <div className="workflow-run-modal" role="dialog" aria-label="Run workflow inputs">
          <h4>Run: {runModal.workflowId}</h4>
          {runModal.parameters.map((parameter) => (
            <label key={parameter.name}>
              {parameter.description}
              <input
                type={parameter.type === 'number' ? 'number' : 'text'}
                value={runInputs[parameter.name] ?? ''}
                onChange={(event) =>
                  setRunInputs((current) => ({ ...current, [parameter.name]: event.target.value }))
                }
                dir="ltr"
              />
            </label>
          ))}
          <div className="workflow-run-actions">
            <button
              className="icon-button icon-button-labeled"
              onClick={() => void submitRun()}
              title="Run workflow"
            >
              <PlayIcon />
              Run
            </button>
            <button
              className="icon-button"
              onClick={() => setRunModal(undefined)}
              title="Cancel"
              aria-label="Cancel"
            >
              <CloseIcon />
            </button>
          </div>
        </div>
      )}

      {approval !== undefined && (
        <div className="workflow-run-modal" role="dialog" aria-label="Workflow approval">
          <h4>{approval.request.prompt}</h4>
          {approvalIsStale && (
            <p role="alert">
              Project changed since this approval was prepared. Discard the saved run and start it
              again.
            </p>
          )}
          {approval.request.kind === 'choose-candidates' ? (
            <ul className="workflow-candidate-list">
              {approvalCandidates.map((candidate, index) => {
                const key = candidateKey(candidate, index);
                const title =
                  typeof candidate === 'object' && candidate !== null
                    ? 'name' in candidate && candidate.name !== undefined
                      ? String((candidate as { name: unknown }).name)
                      : 'title' in candidate && candidate.title !== undefined
                        ? String((candidate as { title: unknown }).title)
                        : key
                    : key;
                return (
                  <li key={key}>
                    <label className="workflow-candidate-option">
                      <input
                        type="checkbox"
                        checked={approval.selected.has(key)}
                        onChange={() => toggleCandidate(key)}
                      />
                      <span>{title}</span>
                    </label>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="empty-hint">Review the {approval.request.kind} request and continue.</p>
          )}
          <div className="workflow-run-actions">
            <button
              className="icon-button icon-button-labeled"
              onClick={() => void submitApproval()}
              title="Continue workflow"
              disabled={approvalIsStale}
            >
              <PlayIcon />
              Continue
            </button>
            <button
              className="icon-button"
              onClick={() => setApproval(undefined)}
              title="Dismiss"
              aria-label="Dismiss approval"
            >
              <CloseIcon />
            </button>
          </div>
        </div>
      )}

      {tab === 'saved' &&
        (workflows.length === 0 ? (
          <div className="workflow-empty-state" role="status">
            <strong>No saved workflows</strong>
            <span>Run and save an Agent action to make it reusable here.</span>
          </div>
        ) : (
          <ul className="workflow-list">{workflows.map((wf) => renderRecordedRow(wf))}</ul>
        ))}

      {tab === 'system' && (
        <>
          <div className="workflow-section-header">
            <h4>Bundled with JOY Media</h4>
            <span className="system-version-badge" title="FIRST_PARTY_WORKFLOWS_VERSION">
              v{systemWorkflowVersion}
            </span>
          </div>
          <p className="workflow-experimental-note" role="note">
            <strong>Experimental</strong> — bundled recipes may return deferred or fixture-backed
            outputs. Inspect the result before treating a run as a finished media export.
          </p>
          <ul className="workflow-list">{systemWorkflows.map((wf) => renderSystemRow(wf))}</ul>
        </>
      )}
    </PanelShell>
  );
}
