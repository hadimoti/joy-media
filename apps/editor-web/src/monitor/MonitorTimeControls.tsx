import { useContext, useEffect, useState, type ReactNode } from 'react';
import { computeMeter } from '@joy-media/audio-core';
import { EditorPanelContext } from '../editor-panel-context.js';
import type { MonitorTransportControls } from './useMonitorTransportControls.js';
import { formatMonitorTimecode } from './monitor-timecode.js';
import { clipHoldUntil, isClipHeld, jklSpeed, meterFill } from './monitor-transport-model.js';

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

/** How often the level meter reads the preview audio tap. */
const METER_INTERVAL_MS = 100;

function speedText(controls: MonitorTransportControls): string {
  if (controls.jkl.direction === 0) return '';
  const sign = controls.jkl.direction < 0 ? '-' : '';
  return `${sign}${jklSpeed(controls.jkl)}x`;
}

/** A small peak meter with a clip mark that stays lit for two seconds. */
function LevelMeter({ read }: { readonly read: () => AnalyserNode | null }) {
  const [fill, setFill] = useState(0);
  const [clipping, setClipping] = useState(false);
  useEffect(() => {
    let holdUntil = 0;
    let scratch: Float32Array<ArrayBuffer> | undefined;
    const timer = window.setInterval(() => {
      const analyser = read();
      const now = performance.now();
      if (analyser === null) {
        setFill(0);
        setClipping(false);
        return;
      }
      if (scratch === undefined || scratch.length !== analyser.fftSize) {
        scratch = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
      }
      analyser.getFloatTimeDomainData(scratch);
      const reading = computeMeter(scratch);
      holdUntil = clipHoldUntil(holdUntil, reading.clipping, now);
      setFill(meterFill(reading.peakDb));
      setClipping(isClipHeld(holdUntil, now));
    }, METER_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [read]);
  const percent = Math.round(fill * 100);
  return (
    <div
      className="monitor-meter"
      role="meter"
      aria-label="Audio level"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      title="Audio level of the preview. The red mark lights when the signal clips."
    >
      <span className="monitor-meter-track" aria-hidden="true">
        <span className="monitor-meter-bar" style={{ width: `${percent}%` }} />
      </span>
      <span className={`monitor-meter-clip${clipping ? ' is-lit' : ''}`} aria-hidden="true">
        <MonitorIcon>
          <path d="M10 3 2 17h16L10 3Zm0 5v4m0 2v.1" />
        </MonitorIcon>
      </span>
    </div>
  );
}

/**
 * The Monitor's frame, J K L, in and out, loop and level controls
 * (T-M10). Each control is driven by the shared transport controls; the key
 * table uses the same functions, so a button and its key never disagree.
 */
export function MonitorTimeControls() {
  const context = useContext(EditorPanelContext);
  const controls = context?.monitorTransport;
  const readMeter = context?.readPreviewMeterAnalyser;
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
      {readMeter !== undefined && <LevelMeter read={readMeter} />}
    </div>
  );
}
