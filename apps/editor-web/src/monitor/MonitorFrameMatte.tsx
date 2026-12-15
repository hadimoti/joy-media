import type { CSSProperties } from 'react';
import type { MonitorBackground } from './monitor-view-options.js';

/** The frame underlay follows the same view rectangle as the rendered picture. */
export function MonitorFrameMatte({
  background,
  rect,
}: {
  readonly background: MonitorBackground;
  readonly rect: CSSProperties;
}) {
  return (
    <div
      className="monitor-frame-matte"
      data-background={background}
      style={rect}
      aria-hidden="true"
    />
  );
}
