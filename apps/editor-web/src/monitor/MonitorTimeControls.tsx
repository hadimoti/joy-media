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
  const isTransportActive = Boolean(controls.playing) || controls.jkl.direction !== 0;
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
            <path d="M4.5 4.5v11M14.5 4.5 7 10l7.5 5.5v-11Z" />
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
            <path d="M10 5 3.5 10 10 15V5ZM16.5 5 10 10l6.5 5V5Z" />
          </MonitorIcon>
        </button>
        <button
          type="button"
          className="monitor-time-btn monitor-time-play-btn"
          aria-label={isTransportActive ? 'Pause (Space)' : 'Play (Space)'}
          aria-pressed={isTransportActive}
          title={isTransportActive ? 'Pause (Space)' : 'Play (Space)'}
          onClick={() =>
            controls.togglePlayPause
              ? controls.togglePlayPause()
              : controls.pressJkl(isTransportActive ? 'k' : 'l')
          }
        >
          <MonitorIcon>
            {isTransportActive ? (
              <>
                <rect x="5.25" y="4.25" width="3" height="11.5" rx="0.75" />
                <rect x="11.75" y="4.25" width="3" height="11.5" rx="0.75" />
              </>
            ) : (
              <path d="M6 4.25 15.25 10 6 15.75V4.25Z" />
            )}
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
            <rect x="5" y="5" width="10" height="10" rx="0.8" />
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
            <path d="M3.5 5 10 10l-6.5 5V5ZM10 5l6.5 5-6.5 5V5Z" />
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
            <path d="M5.5 4.5 13 10l-7.5 5.5v-11ZM15.5 4.5v11" />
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
