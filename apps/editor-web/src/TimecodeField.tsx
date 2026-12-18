import { useRef, useState } from 'react';
import type { MonitorTransportControls } from './monitor/useMonitorTransportControls.js';
import { formatMonitorTimecode, parseMonitorTimecode } from './monitor/monitor-timecode.js';

type TimecodeControls = Pick<MonitorTransportControls, 'playheadUs' | 'frameRate' | 'seekTo'>;

/** The shared transport timecode. Enter or leaving the field commits; Escape cancels. */
export function TimecodeField({ controls }: { readonly controls: TimecodeControls }) {
  const current = formatMonitorTimecode(controls.playheadUs, controls.frameRate);
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const [invalid, setInvalid] = useState(false);
  const cancelOnBlur = useRef(false);
  const shown = draft ?? current;
  const commit = () => {
    if (draft === undefined) return;
    const parsed = parseMonitorTimecode(draft, controls.frameRate);
    if (parsed === undefined) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setDraft(undefined);
    controls.seekTo(parsed);
  };
  return (
    <input
      className={`monitor-timecode${invalid ? ' is-invalid' : ''}`}
      type="text"
      inputMode="numeric"
      aria-label="Timecode"
      aria-invalid={invalid}
      title="Type hh:mm:ss:ff, mm:ss:ff or a frame number, then Enter to jump there"
      value={shown}
      onChange={(event) => {
        setDraft(event.target.value);
        setInvalid(false);
      }}
      onFocus={() => {
        cancelOnBlur.current = false;
      }}
      onBlur={() => {
        if (cancelOnBlur.current || invalid) {
          cancelOnBlur.current = false;
          setDraft(undefined);
          setInvalid(false);
          return;
        }
        commit();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commit();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          // blur fires before React applies the state updates below. Do not
          // commit the cancelled draft from that synchronous blur handler.
          cancelOnBlur.current = true;
          setDraft(undefined);
          setInvalid(false);
          event.currentTarget.blur();
        }
      }}
    />
  );
}
