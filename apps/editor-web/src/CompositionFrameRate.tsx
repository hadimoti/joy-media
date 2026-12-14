import type { Rational } from '@joy-media/project-schema';
import { frameRateLabel, timelineRates } from './composition-frame-rate.js';
import './composition-frame-rate.css';

export function CompositionFrameRate({
  rate,
  onChange,
}: {
  readonly rate: Rational;
  readonly onChange: (rate: Rational) => void;
}) {
  const rates = timelineRates.some((r) => r.num === rate.num && r.den === rate.den)
    ? timelineRates
    : [rate, ...timelineRates];
  const key = (r: Rational) => r.num + '/' + r.den;
  return (
    <label className="composition-frame-rate">
      <span>Frame rate</span>
      <select
        aria-label="Composition frame rate"
        dir="ltr"
        value={key(rate)}
        title={
          'Timeline frame rate · ' + key(rate) + ' fps. Clip and audio durations stay unchanged.'
        }
        onChange={(event) => {
          const selected = rates.find((r) => key(r) === event.currentTarget.value);
          if (selected) onChange(selected);
        }}
      >
        {rates.map((r) => (
          <option key={key(r)} value={key(r)}>
            {frameRateLabel(r)}
          </option>
        ))}
      </select>
    </label>
  );
}
