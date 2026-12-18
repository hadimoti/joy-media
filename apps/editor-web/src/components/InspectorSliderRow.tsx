import { useId, type ReactNode } from 'react';
import { CompactField, CompactFieldGroup } from './CompactField.js';
import {
  NumericPropertyControl,
  SliderPropertyControl,
  type TransientControlAdapter,
} from './PropertyControlAdapters.js';

export interface InspectorSliderRowProps {
  readonly label: string;
  readonly value: number;
  readonly adapter: TransientControlAdapter<number>;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly unit?: string;
  readonly disabled?: boolean;
  readonly actions?: ReactNode;
}

/** One value/slider pair shares the existing transient edit and scrub transaction. */
export function InspectorSliderRow({
  label,
  value,
  adapter,
  min,
  max,
  step,
  unit,
  disabled = false,
  actions,
}: InspectorSliderRowProps) {
  const id = useId();
  return (
    <CompactFieldGroup label={label} className="inspector-slider-row">
      <CompactField
        label={label}
        controlId={id}
        {...(unit !== undefined ? { unit } : {})}
        actions={actions}
        inlineLabel
        readableValues={[String(min), String(max), String(value)]}
        secondary={
          <div className="inspector-slider-row-slider">
            <SliderPropertyControl
              ariaLabel={`${label} slider`}
              value={value}
              adapter={adapter}
              min={min}
              max={max}
              step={step}
              disabled={disabled}
            />
          </div>
        }
      >
        <NumericPropertyControl
          id={id}
          ariaLabel={label}
          value={value}
          adapter={adapter}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          scrub
          preserveNativeDraft
        />
      </CompactField>
    </CompactFieldGroup>
  );
}
