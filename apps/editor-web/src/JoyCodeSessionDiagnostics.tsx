import { useRef, useState } from 'react';
import { downloadBrowserTextFile } from './browser-text-download.js';
import {
  serializeJoyCodeSessionSupportReport,
  type JoyCodeSessionSupportReport,
} from './joy-code-diagnostics.js';
import './JoyCodeSessionDiagnostics.css';

export function JoyCodeSessionDiagnostics({
  report,
}: {
  readonly report: JoyCodeSessionSupportReport;
}) {
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState<string | undefined>();
  const [openSnapshot, setOpenSnapshot] = useState<string | undefined>();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const serialized = openSnapshot ?? serializeJoyCodeSessionSupportReport(report);
  const serializedRun = (
    JSON.parse(serialized) as {
      readonly run?: { readonly phase?: string; readonly phaseElapsedMs?: number };
    }
  ).run;

  const close = () => {
    setOpen(false);
    setOpenSnapshot(undefined);
    setFeedback(undefined);
    triggerRef.current?.focus();
  };

  const copy = async () => {
    try {
      if (navigator.clipboard?.writeText === undefined) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(serializeJoyCodeSessionSupportReport(report, Date.now()));
      setFeedback('Report copied.');
    } catch {
      setFeedback('Copy was denied. You can export the JSON file instead.');
    }
  };

  const exportJson = () => {
    try {
      downloadBrowserTextFile(
        'joy-code-session-support.json',
        serializeJoyCodeSessionSupportReport(report, Date.now()),
      );
      setFeedback('JSON export prepared.');
    } catch {
      setFeedback('JSON export is unavailable in this browser.');
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-controls="joy-code-session-support-dialog"
        onClick={() => {
          setFeedback(undefined);
          setOpenSnapshot(serializeJoyCodeSessionSupportReport(report, Date.now()));
          setOpen(true);
        }}
      >
        Support info
      </button>
      {open && (
        <div className="joy-code-session-support-backdrop">
          <section
            id="joy-code-session-support-dialog"
            className="joy-code-session-support-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="joy-code-session-support-title"
            aria-describedby="joy-code-session-support-description"
            tabIndex={-1}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                close();
                return;
              }
              if (event.key !== 'Tab') return;
              const actions = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
              );
              const first = actions[0];
              const last = actions.at(-1);
              if (event.shiftKey && first !== undefined && document.activeElement === first) {
                event.preventDefault();
                last?.focus();
              } else if (!event.shiftKey && last !== undefined && document.activeElement === last) {
                event.preventDefault();
                first?.focus();
              }
            }}
          >
            <h2 id="joy-code-session-support-title">Joy Code support info</h2>
            <p id="joy-code-session-support-description">
              This report is scoped to the selected session and its current run. It includes safe
              session and run IDs, lifecycle stage, current phase elapsed time, error codes, event
              counts, and safe revisions when available. The on-screen JSON is a snapshot from when
              opened; copied and exported reports use the latest elapsed time. Prompts, messages,
              assets, and file paths are excluded.
            </p>
            <dl>
              <dt>Session ID</dt>
              <dd>{report.scope.sessionId ?? 'Unavailable'}</dd>
              <dt>Session status</dt>
              <dd>{report.session?.status ?? report.status}</dd>
              <dt>Session revision</dt>
              <dd>{report.session?.revision ?? 'Unavailable'}</dd>
              <dt>Run ID</dt>
              <dd>{report.run?.runId ?? report.scope.runId ?? 'No run available'}</dd>
              <dt>Run stage and code</dt>
              <dd>
                {report.run === undefined
                  ? 'No run details available'
                  : [report.run.stage, report.run.errorCode].filter(Boolean).join(' · ')}
              </dd>
              <dt>Session events</dt>
              <dd>{report.session?.eventCount ?? 0}</dd>
              <dt>Current phase elapsed</dt>
              <dd>
                {serializedRun?.phaseElapsedMs === undefined
                  ? 'Unavailable'
                  : `${(serializedRun.phaseElapsedMs / 1000).toFixed(1)} seconds (${serializedRun.phase})`}
              </dd>
              {report.run?.recoveryOutcome === 'interrupted' && (
                <>
                  <dt>Recovery outcome</dt>
                  <dd>Run interrupted; no recovery was claimed.</dd>
                </>
              )}
            </dl>
            <pre aria-label="Redacted support report">{serialized}</pre>
            <div role="group" aria-label="Support report actions">
              <button type="button" onClick={() => void copy()}>
                Copy report
              </button>
              <button type="button" onClick={exportJson}>
                Export JSON
              </button>
              <button type="button" autoFocus onClick={close}>
                Close
              </button>
            </div>
            {feedback !== undefined && (
              <div role="status" aria-live="polite">
                {feedback}
              </div>
            )}
          </section>
        </div>
      )}
    </>
  );
}
