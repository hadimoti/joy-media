import { useId, useMemo, useState } from 'react';
import type { TransitionV1 } from '@joy-media/project-schema';
import {
  listTransitionUniformDescriptors,
  mergeTransitionParams,
  resolveTransitionShaderId,
} from '@joy-media/transition-shaders';
import { SectionAccordion } from '../components/SectionAccordion.js';
import type { InspectorAccordionSectionId } from '../inspector-contextual-shell.js';
import './inspector-receivers.css';

export type TransitionCutAlignment = 'center' | 'start' | 'end';

export interface TransitionHandleBounds {
  readonly leftAvailableHandleUs: number;
  readonly rightAvailableHandleUs: number;
  readonly minDurationUs?: number | undefined;
}

export type TransitionDurationValidation =
  | {
      readonly ok: true;
      readonly durationUs: number;
    }
  | {
      readonly ok: false;
      readonly maxAllowedUs: number;
      readonly reason: string;
    };

/**
 * Authoritative transition duration handle-bound validator (`4D-07`):
 * - Uses the exact same source-handle budget as the timeline junction boundary.
 * - Center requires half duration from each side; Start consumes right handle; End consumes left handle.
 */
export function validateTransitionDurationBounds(
  requestedDurationUs: number,
  alignment: TransitionCutAlignment,
  bounds?: TransitionHandleBounds,
): TransitionDurationValidation {
  const minUs = Math.max(100_000, bounds?.minDurationUs ?? 100_000);
  if (!Number.isFinite(requestedDurationUs) || requestedDurationUs < minUs) {
    return {
      ok: false,
      maxAllowedUs: minUs,
      reason: `Duration must be at least ${(minUs / 1_000_000).toFixed(2)}s.`,
    };
  }
  const rounded = Math.round(requestedDurationUs);
  if (bounds === undefined) return { ok: true, durationUs: rounded };

  const left = Math.max(0, Math.round(bounds.leftAvailableHandleUs));
  const right = Math.max(0, Math.round(bounds.rightAvailableHandleUs));
  const maxAllowedUs =
    alignment === 'center' ? Math.min(left, right) * 2 : alignment === 'start' ? right : left;

  if (rounded > maxAllowedUs) {
    return {
      ok: false,
      maxAllowedUs,
      reason: `Insufficient source handles for ${(rounded / 1_000_000).toFixed(2)}s (max ${(maxAllowedUs / 1_000_000).toFixed(2)}s for ${alignment} alignment).`,
    };
  }
  return { ok: true, durationUs: rounded };
}

export interface InspectorTransitionReceiverProps {
  readonly transition: TransitionV1;
  readonly alignment?: TransitionCutAlignment | undefined;
  readonly handleBounds?: TransitionHandleBounds | undefined;
  readonly disabled?: boolean | undefined;
  readonly isOpen: (section: InspectorAccordionSectionId) => boolean;
  readonly onToggleOpen: (section: InspectorAccordionSectionId, open: boolean) => void;
  readonly onUpdateTransition: (
    transitionId: string,
    updates: Partial<TransitionV1> & { readonly alignment?: TransitionCutAlignment },
    label: string,
  ) => void;
}

/**
 * Contextual Transition Cut Receiver inside Inspector (`4D-07`):
 * - Framed closed-by-default accordion with Duration (handle-bound validated),
 *   Alignment (Center/Start/End), Swap A <-> B, and all supported shader uniforms.
 */
export function InspectorTransitionReceiver({
  transition,
  alignment = 'center',
  handleBounds,
  disabled = false,
  isOpen,
  onToggleOpen,
  onUpdateTransition,
}: InspectorTransitionReceiverProps) {
  const idPrefix = useId();
  const [durationError, setDurationError] = useState<string | undefined>(undefined);

  const shaderId = useMemo(() => resolveTransitionShaderId(transition.type), [transition.type]);
  const uniforms = useMemo(() => listTransitionUniformDescriptors(shaderId), [shaderId]);
  const mergedParams = useMemo(
    () => mergeTransitionParams(shaderId, transition.params),
    [shaderId, transition.params],
  );

  const numericUniformRows = useMemo(() => {
    const rows: Array<{ readonly key: string; readonly label: string; readonly value: number }> =
      [];
    for (const uniform of uniforms) {
      const raw = mergedParams[uniform.propertyId];
      if (typeof raw === 'number') {
        rows.push({
          key: uniform.propertyId,
          label: uniform.propertyId,
          value: transition.params?.[uniform.propertyId] ?? raw,
        });
      } else if (Array.isArray(raw)) {
        const axes = raw.length === 4 ? ['r', 'g', 'b', 'a'] : ['x', 'y', 'z'];
        raw.forEach((component, idx) => {
          if (typeof component !== 'number') return;
          const axisKey = `${uniform.propertyId}.${axes[idx] ?? idx}`;
          rows.push({
            key: axisKey,
            label: axisKey,
            value: transition.params?.[axisKey] ?? component,
          });
        });
      }
    }
    return rows;
  }, [mergedParams, transition.params, uniforms]);

  const applyDurationSeconds = (seconds: number) => {
    const requestedUs = Math.round(seconds * 1_000_000);
    const check = validateTransitionDurationBounds(requestedUs, alignment, handleBounds);
    if (!check.ok) {
      setDurationError(check.reason);
      return;
    }
    setDurationError(undefined);
    onUpdateTransition(transition.id, { durationUs: check.durationUs }, 'Set transition duration');
  };

  const applyAlignment = (nextAlignment: TransitionCutAlignment) => {
    const check = validateTransitionDurationBounds(
      transition.durationUs,
      nextAlignment,
      handleBounds,
    );
    if (!check.ok) {
      setDurationError(check.reason);
      return;
    }
    setDurationError(undefined);
    onUpdateTransition(
      transition.id,
      { alignment: nextAlignment },
      `Set transition alignment ${nextAlignment}`,
    );
  };

  const swapDirection = () => {
    const currentParams = transition.params ?? {};
    const nextParams: Record<string, number> = { ...currentParams };
    const dir = mergedParams.direction;
    if (Array.isArray(dir) && typeof dir[0] === 'number') {
      nextParams['direction.x'] = -(transition.params?.['direction.x'] ?? dir[0]);
    }
    if (Array.isArray(dir) && typeof dir[1] === 'number') {
      nextParams['direction.y'] = -(transition.params?.['direction.y'] ?? dir[1]);
    }
    onUpdateTransition(
      transition.id,
      {
        leftClipId: transition.rightClipId,
        rightClipId: transition.leftClipId,
        params: nextParams,
      },
      'Swap transition direction',
    );
  };

  return (
    <div
      className="inspector-receiver-stack"
      data-testid="inspector-transition-receiver"
      data-transition-id={transition.id}
      data-transition-type={transition.type}
    >
      <SectionAccordion
        title="Transition"
        anchorId="inspector-transition"
        open={isOpen('transition')}
        onOpenChange={(open) => onToggleOpen('transition', open)}
      >
        <div className="inspector-receiver-stack">
          <div className="inspector-receiver-two-up">
            <div className="inspector-receiver-field">
              <label htmlFor={`${idPrefix}-trans-dur`}>Duration (s)</label>
              <input
                id={`${idPrefix}-trans-dur`}
                type="number"
                data-testid="inspector-transition-duration"
                min={0.1}
                max={10}
                step={0.1}
                disabled={disabled}
                defaultValue={(transition.durationUs / 1_000_000).toFixed(2)}
                key={`${transition.id}:${transition.durationUs}`}
                onBlur={(event) => {
                  const val = event.currentTarget.valueAsNumber;
                  if (Number.isFinite(val)) applyDurationSeconds(val);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    const val = event.currentTarget.valueAsNumber;
                    if (Number.isFinite(val)) applyDurationSeconds(val);
                  }
                }}
              />
            </div>

            <div className="inspector-receiver-field">
              <label htmlFor={`${idPrefix}-trans-swap`}>Direction</label>
              <button
                id={`${idPrefix}-trans-swap`}
                type="button"
                className="inspector-receiver-btn"
                data-testid="inspector-transition-swap"
                disabled={disabled}
                onClick={swapDirection}
              >
                Swap direction
              </button>
            </div>
          </div>

          <div className="inspector-receiver-row">
            <span className="inspector-receiver-label">Alignment</span>
            <div
              className="inspector-receiver-chip-group"
              role="group"
              aria-label="Transition alignment"
            >
              {(['center', 'start', 'end'] as const).map((choice) => (
                <button
                  key={choice}
                  type="button"
                  className="inspector-receiver-chip"
                  data-testid={`inspector-transition-align-${choice}`}
                  aria-pressed={alignment === choice}
                  disabled={disabled}
                  onClick={() => applyAlignment(choice)}
                >
                  {choice === 'center' ? 'Center' : choice === 'start' ? 'Start' : 'End'}
                </button>
              ))}
            </div>
          </div>

          {durationError !== undefined && (
            <p
              className="inspector-receiver-status is-error"
              role="alert"
              data-testid="inspector-transition-error"
            >
              {durationError}
            </p>
          )}

          {numericUniformRows.length > 0 && (
            <div className="inspector-receiver-stack" data-testid="inspector-transition-params">
              <span className="inspector-receiver-label">Parameters</span>
              {numericUniformRows.map((row) => {
                const paramId = `${idPrefix}-u-${row.key}`;
                return (
                  <div key={row.key} className="inspector-receiver-field">
                    <label htmlFor={paramId}>{row.label}</label>
                    <input
                      id={paramId}
                      type="number"
                      data-testid={`inspector-transition-param-${row.key}`}
                      step={0.05}
                      disabled={disabled}
                      value={row.value}
                      onChange={(event) => {
                        const next = event.currentTarget.valueAsNumber;
                        if (!Number.isFinite(next)) return;
                        onUpdateTransition(
                          transition.id,
                          { params: { ...(transition.params ?? {}), [row.key]: next } },
                          `Set transition ${row.label}`,
                        );
                      }}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </SectionAccordion>
    </div>
  );
}
