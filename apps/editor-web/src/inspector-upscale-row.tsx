import { useId } from 'react';
import './inspector-upscale-row.css';

export type UpscaleTargetKind = 'video' | 'image';
export type UpscalePresetId = 'balanced' | 'sharp' | 'anime' | 'denoise';
export type UpscaleScaleFactor = 2 | 4;
export type UpscaleMemoryBudget = 'auto' | 'low' | 'high';

export interface InspectorUpscaleState {
  readonly targetId: string;
  readonly targetKind: UpscaleTargetKind;
  readonly preset: UpscalePresetId;
  readonly scale: UpscaleScaleFactor;
  readonly memory: UpscaleMemoryBudget;
  readonly runtimeReady: boolean;
  readonly runtimeReason?: string;
  readonly activeJobId?: string;
  readonly progressPercent?: number;
  readonly failedReason?: string;
}

export interface InspectorUpscaleRowProps {
  readonly state: InspectorUpscaleState;
  readonly onChange: (
    patch: Partial<Pick<InspectorUpscaleState, 'preset' | 'scale' | 'memory'>>,
  ) => void;
  readonly onPreview: (targetId: string) => void;
  readonly onUpscale: (targetId: string) => void;
  readonly onCancelJob?: (jobId: string) => void;
  readonly onRetryRecovery?: (targetId: string) => void;
  readonly onOpenRuntimeSettings?: () => void;
}

/**
 * Compact AI Upscale receiver for Inspector (`4B-10`):
 * - Video targets render ONE full-width three-column row (`Preset | Scale | Memory`).
 * - Image targets render a balanced two-column row (`Preset | Scale`).
 * - Retains real job authority (`activeJobId`, cancel, retry recovery) and quiet runtime status.
 */
export function InspectorUpscaleRow({
  state,
  onChange,
  onPreview,
  onUpscale,
  onCancelJob,
  onRetryRecovery,
  onOpenRuntimeSettings,
}: InspectorUpscaleRowProps) {
  const idPrefix = useId();
  const isRunning = state.activeJobId !== undefined;
  const canRun = state.runtimeReady && !isRunning;

  return (
    <div
      className="inspector-upscale-panel"
      data-testid="inspector-upscale-panel"
      data-upscale-kind={state.targetKind}
    >
      <div
        className={
          state.targetKind === 'video'
            ? 'inspector-upscale-video-triplet'
            : 'inspector-upscale-image-pair'
        }
        data-testid={
          state.targetKind === 'video' ? 'upscale-video-triplet' : 'upscale-image-pair'
        }
      >
        <div className="inspector-upscale-field">
          <label htmlFor={`${idPrefix}-preset`}>Preset</label>
          <select
            id={`${idPrefix}-preset`}
            aria-label="Upscale preset"
            value={state.preset}
            disabled={isRunning}
            onChange={(event) =>
              onChange({ preset: event.currentTarget.value as UpscalePresetId })
            }
          >
            <option value="balanced">Balanced</option>
            <option value="sharp">Sharp</option>
            <option value="anime">Illustration</option>
            <option value="denoise">Denoise</option>
          </select>
        </div>

        <div className="inspector-upscale-field">
          <label htmlFor={`${idPrefix}-scale`}>Scale</label>
          <select
            id={`${idPrefix}-scale`}
            aria-label="Upscale factor"
            value={String(state.scale)}
            disabled={isRunning}
            onChange={(event) =>
              onChange({ scale: Number(event.currentTarget.value) === 4 ? 4 : 2 })
            }
          >
            <option value="2">2×</option>
            <option value="4">4×</option>
          </select>
        </div>

        {state.targetKind === 'video' && (
          <div className="inspector-upscale-field">
            <label htmlFor={`${idPrefix}-memory`}>Memory</label>
            <select
              id={`${idPrefix}-memory`}
              aria-label="Upscale memory mode"
              value={state.memory}
              disabled={isRunning}
              onChange={(event) =>
                onChange({ memory: event.currentTarget.value as UpscaleMemoryBudget })
              }
            >
              <option value="auto">Auto</option>
              <option value="low">Low VRAM</option>
              <option value="high">High VRAM</option>
            </select>
          </div>
        )}
      </div>

      <div className="inspector-upscale-actions">
        {isRunning && state.activeJobId !== undefined ? (
          <button
            type="button"
            onClick={() => onCancelJob?.(state.activeJobId!)}
            aria-label="Cancel upscale job"
          >
            Cancel ({state.progressPercent ?? 0}%)
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled={!canRun}
              title={!state.runtimeReady ? state.runtimeReason : 'Preview upscaled frame'}
              onClick={() => onPreview(state.targetId)}
            >
              Preview
            </button>
            <button
              type="button"
              disabled={!canRun}
              title={!state.runtimeReady ? state.runtimeReason : 'Upscale selected target'}
              onClick={() => onUpscale(state.targetId)}
            >
              Upscale
            </button>
          </>
        )}
      </div>

      {(!state.runtimeReady || state.failedReason !== undefined) && (
        <div className="inspector-upscale-status" role="status">
          <span dir="auto">
            {state.failedReason ?? state.runtimeReason ?? 'Local upscale runtime unavailable.'}
          </span>
          {state.failedReason !== undefined && onRetryRecovery !== undefined ? (
            <button
              type="button"
              className="button-secondary button-sm"
              onClick={() => onRetryRecovery(state.targetId)}
            >
              Retry
            </button>
          ) : (
            onOpenRuntimeSettings !== undefined && (
              <button
                type="button"
                className="button-secondary button-sm"
                onClick={onOpenRuntimeSettings}
              >
                Runtime setup
              </button>
            )
          )}
        </div>
      )}
    </div>
  );
}
