import { useContext, type ReactNode } from 'react';
import { EditorPanelContext } from '../editor-panel-context.js';
import type { MonitorTransportControls } from './useMonitorTransportControls.js';
import { formatMonitorTimecode } from './monitor-timecode.js';
import { jklSpeed } from './monitor-transport-model.js';

function MonitorIcon({ children }: { readonly children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

function speedText(controls: MonitorTransportControls): string {
  if (controls.jkl.direction === 0) return '';
  const sign = controls.jkl.direction < 0 ? '-' : '';
  return `${sign}${jklSpeed(controls.jkl)}x`;
}

/**
 * The Monitor's frame, J K L, in and out, and loop controls (T-M10).
 * Master stereo audio level metering now lives on the Timeline right-side meter rail.
 */
export function MonitorTimeControls() {
  const context = useContext(EditorPanelContext);
  const controls = context?.monitorTransport;
  if (controls === undefined) return null;
  const speed = speedText(controls);
  const inText =
    controls.marks.inUs === undefined
      ? '--'
      : formatMonitorTimecode(controls.marks.inUs, controls.frameRate);
  const outText =
    controls.marks.outUs === undefined
      ? '--'
      : formatMonitorTimecode(controls.marks.outUs, controls.frameRate);
  return (
    <div className="monitor-time-controls">
      <div className="monitor-time-group" role="group" aria-label="Frame and speed">
        <button
          type="button"
          className="monitor-time-btn"
          aria-label="Step back one frame"
          title="Step back one frame (,)"
          onClick={() => controls.stepFrame(-1)}
        >
          <MonitorIcon>
            <path d="M14 4 6 10l8 6M4 4v12" />
          </MonitorIcon>
        </button>
        <button
          type="button"
          className="monitor-time-btn"
          aria-label="Reverse, press again to go faster (J)"
          aria-pressed={controls.jkl.direction === -1}
          title="Reverse (J). Press again to double the speed, up to 8x."
          onClick={() => controls.pressJkl('j')}
        >
          <MonitorIcon>
            <path d="m14 4-8 6 8 6V4ZM4 4v12" />
          </MonitorIcon>
        </button>
        <button
          type="button"
          className="monitor-time-btn"
          aria-label="Stop (K)"
          title="Stop (K)"
          onClick={() => controls.pressJkl('k')}
        >
          <MonitorIcon>
            <rect x="5" y="5" width="10" height="10" />
          </MonitorIcon>
        </button>
        <button
          type="button"
          className="monitor-time-btn"
          aria-label="Play forward, press again to go faster (L)"
          aria-pressed={controls.jkl.direction === 1}
          title="Play forward (L). Press again to double the speed, up to 8x."
          onClick={() => controls.pressJkl('l')}
        >
          <MonitorIcon>
            <path d="m6 4 8 6-8 6V4ZM16 4v12" />
          </MonitorIcon>
        </button>
        <button
          type="button"
          className="monitor-time-btn"
          aria-label="Step forward one frame"
          title="Step forward one frame (.)"
          onClick={() => controls.stepFrame(1)}
        >
          <MonitorIcon>
            <path d="m6 4 8 6-8 6M16 4v12" />
          </MonitorIcon>
        </button>
        <span className="monitor-time-speed" aria-live="polite" hidden={speed === ''}>
          {speed}
        </span>
      </div>
      <div className="monitor-time-group" role="group" aria-label="In and out points">
        <button
          type="button"
          className="monitor-time-btn"
          aria-label="Set in point (I)"
          title="Set in point at the playhead (I)"
          onClick={controls.setInPoint}
        >
          <MonitorIcon>
            <path d="M6 3v14M6 3h7M6 17h7" />
          </MonitorIcon>
        </button>
        <button
          type="button"
          className="monitor-time-btn"
          aria-label="Set out point (O)"
          title="Set out point at the playhead (O)"
          onClick={controls.setOutPoint}
        >
          <MonitorIcon>
            <path d="M14 3v14M14 3H7M14 17H7" />
          </MonitorIcon>
        </button>
        <span className="monitor-time-marks" title="In and out points" dir="ltr">
          <bdi>
            {inText} {outText}
          </bdi>
        </span>
        <button
          type="button"
          className="monitor-time-btn"
          aria-label="Clear in and out points (Shift+X)"
          title="Clear in and out points (Shift+X)"
          onClick={controls.clearMarks}
        >
          <MonitorIcon>
            <path d="M4 4l12 12M16 4 4 16" />
          </MonitorIcon>
        </button>
        <button
          type="button"
          className="monitor-time-btn"
          aria-label="Play in to out (/)"
          title="Play in to out (/)"
          onClick={controls.playInToOut}
        >
          <MonitorIcon>
            <path d="M3 4v12M17 4v12M6 10h8m-3-3 3 3-3 3" />
          </MonitorIcon>
        </button>
        <button
          type="button"
          className="monitor-time-btn"
          aria-label="Loop on or off (\)"
          aria-pressed={controls.loop}
          title="Loop on or off (\)"
          onClick={controls.toggleLoop}
        >
          <MonitorIcon>
            <path d="M4 8V6h11l-2-2m2 2-2 2M16 12v2H5l2 2m-2-2 2-2" />
          </MonitorIcon>
        </button>
      </div>
    </div>
  );
}
