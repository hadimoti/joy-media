import { useState } from 'react';
import {
  evaluateTransitionHandleBounds,
  type TransitionHandleEvaluation,
  type TrimMediaAssets,
} from '@joy-media/commands';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { AccessibleSelect, type AccessibleSelectOption } from '../components/AccessibleSelect.js';
import { SectionAccordion } from '../components/SectionAccordion.js';
import './receivers.css';

export type TransitionAlignment = 'centered' | 'start-on-cut' | 'end-on-cut';

export interface TransitionUniformDescriptor {
  readonly name: string;
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly defaultValue: number;
}

export interface TransitionReceiverTarget {
  readonly transitionId: string;
  readonly shaderId: string;
  readonly label: string;
  readonly compositionId: string;
  readonly trackId: string;
  readonly leftClipId: string;
  readonly rightClipId: string;
  readonly durationUs: number;
  readonly alignment: TransitionAlignment;
  readonly swapped?: boolean;
  readonly uniforms: Readonly<Record<string, number>>;
  readonly uniformDescriptors: readonly TransitionUniformDescriptor[];
}

export interface TransitionHandleAuthorityContext {
  readonly timeline: SpikeProject;
  readonly assets: TrimMediaAssets;
  readonly visual?: JoyProjectV1 | Pick<JoyProjectV1, 'pluginData' | 'transitions'>;
}

export interface TransitionInspectorReceiverProps {
  readonly target: TransitionReceiverTarget;
  readonly handleAuthority: TransitionHandleAuthorityContext;
  readonly locked?: boolean;
  readonly onCommitTransition: (
    transitionId: string,
    patch: {
      readonly durationUs?: number;
      readonly alignment?: TransitionAlignment;
      readonly swapped?: boolean;
      readonly uniforms?: Readonly<Record<string, number>>;
    },
  ) => void;
}

const ALIGNMENT_OPTIONS: readonly AccessibleSelectOption[] = [
  { value: 'centered', label: 'Centered on Cut' },
  { value: 'start-on-cut', label: 'Start on Cut' },
  { value: 'end-on-cut', label: 'End on Cut' },
];

/**
 * Validates a transition duration request using the EXACT same `evaluateTransitionHandleBounds`
 * boundary used by the timeline engine (5A-09 / 4D-07).
 */
export function validateTransitionDurationChange(
  target: TransitionReceiverTarget,
  requestedDurationUs: number,
  authority: TransitionHandleAuthorityContext,
): TransitionHandleEvaluation {
  return evaluateTransitionHandleBounds({
    timeline: authority.timeline,
    compositionId: target.compositionId,
    trackId: target.trackId,
    leftClipId: target.leftClipId,
    rightClipId: target.rightClipId,
    requestedDurationUs,
    assets: authority.assets,
    ...(authority.visual === undefined ? {} : { visual: authority.visual }),
  });
}

/**
 * Contextual Inspector Transition receiver (4D-07):
 * - Exposes duration, alignment, swap, and all supported shader uniforms in contextual accordions.
 * - Validates duration edits through `evaluateTransitionHandleBounds` (shared timeline authority),
 *   refusing invalid handle requests with an actionable message rather than bypassing bounds.
 */
export function TransitionInspectorReceiver({
  target,
  handleAuthority,
  locked = false,
  onCommitTransition,
}: TransitionInspectorReceiverProps) {
  const [timingOpen, setTimingOpen] = useState(true);
  const [paramsOpen, setParamsOpen] = useState(true);
  const [durationSecondsInput, setDurationSecondsInput] = useState(
    (target.durationUs / 1_000_000).toFixed(2),
  );
  const [handleError, setHandleError] = useState<string | undefined>(undefined);

  const commitDurationSeconds = (raw: string) => {
    setDurationSecondsInput(raw);
    if (locked) return;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setHandleError('Transition duration must be positive.');
      return;
    }
    const requestedDurationUs = Math.round(parsed * 1_000_000);
    const evaluation = validateTransitionDurationChange(
      target,
      requestedDurationUs,
      handleAuthority,
    );
    if (!evaluation.ok || requestedDurationUs > evaluation.maxFeasibleDurationUs) {
      const maxSec = (evaluation.maxFeasibleDurationUs / 1_000_000).toFixed(2);
      setHandleError(
        evaluation.maxFeasibleDurationUs > 0
          ? `Handle limit exceeded (max ${maxSec}s available).`
          : 'Insufficient source handles for this transition.',
      );
      return;
    }
    setHandleError(undefined);
    onCommitTransition(target.transitionId, { durationUs: requestedDurationUs });
  };

  return (
    <div
      className="joy-receiver-stack"
      data-receiver="inspector.transition"
      data-transition-id={target.transitionId}
      data-shader-id={target.shaderId}
    >
      <SectionAccordion
        title="Timing & Alignment"
        summary={target.label}
        open={timingOpen}
        onOpenChange={setTimingOpen}
        anchorId="inspector.transition.timing"
      >
        <div className="joy-receiver-row-2">
          <div className="joy-receiver-field">
            <label className="joy-receiver-label" htmlFor="transition-duration-seconds">
              Duration (s)
            </label>
            <input
              id="transition-duration-seconds"
              type="number"
              step={0.05}
              min={0.05}
              className="joy-receiver-input"
              disabled={locked}
              value={durationSecondsInput}
              onChange={(event) => commitDurationSeconds(event.target.value)}
            />
          </div>
          <div className="joy-receiver-field">
            <span className="joy-receiver-label">Alignment</span>
            <AccessibleSelect
              id="transition-alignment-select"
              ariaLabel="Transition alignment"
              disabled={locked}
              value={target.alignment}
              options={ALIGNMENT_OPTIONS}
              onChange={(next) => {
                if (locked) return;
                const alignment: TransitionAlignment =
                  next === 'start-on-cut' || next === 'end-on-cut' ? next : 'centered';
                onCommitTransition(target.transitionId, { alignment });
              }}
            />
          </div>
        </div>

        <button
          type="button"
          className="joy-receiver-btn"
          disabled={locked}
          aria-pressed={target.swapped === true}
          onClick={() => {
            if (locked) return;
            onCommitTransition(target.transitionId, { swapped: !(target.swapped === true) });
          }}
        >
          {target.swapped === true ? 'Direction: Swapped (B → A)' : 'Swap Direction (A → B)'}
        </button>

        {handleError !== undefined && (
          <p className="joy-receiver-error" role="alert" data-handle-refused="true">
            {handleError}
          </p>
        )}
      </SectionAccordion>

      <SectionAccordion
        title="Shader Parameters"
        open={paramsOpen}
        onOpenChange={setParamsOpen}
        anchorId="inspector.transition.parameters"
      >
        {target.uniformDescriptors.length === 0 ? (
          <p className="joy-receiver-hint">This transition has no adjustable shader parameters.</p>
        ) : (
          target.uniformDescriptors.map((uniform) => {
            const value = target.uniforms[uniform.name] ?? uniform.defaultValue;
            const inputId = `transition-uniform-${uniform.name}`;
            return (
              <div key={uniform.name} className="joy-receiver-field">
                <label className="joy-receiver-label" htmlFor={inputId}>
                  {uniform.label}
                </label>
                <input
                  id={inputId}
                  type="number"
                  className="joy-receiver-input"
                  min={uniform.min}
                  max={uniform.max}
                  step={uniform.step}
                  disabled={locked}
                  value={value}
                  onChange={(event) => {
                    if (locked) return;
                    const parsed = Number(event.target.value);
                    if (!Number.isFinite(parsed)) return;
                    const clamped = Math.min(uniform.max, Math.max(uniform.min, parsed));
                    onCommitTransition(target.transitionId, {
                      uniforms: { ...target.uniforms, [uniform.name]: clamped },
                    });
                  }}
                />
              </div>
            );
          })
        )}
      </SectionAccordion>
    </div>
  );
}
