// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadBrowserTextFile } from './browser-text-download.js';
import { JoyCodeSessionDiagnostics } from './JoyCodeSessionDiagnostics.js';
import type { JoyCodeSessionSupportReport } from './joy-code-diagnostics.js';

vi.mock('./browser-text-download.js', () => ({
  downloadBrowserTextFile: vi.fn(),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const report: JoyCodeSessionSupportReport = {
  schemaVersion: 1,
  status: 'ready',
  scope: { sessionId: 'session-safe-1', runId: 'run-safe-1' },
  session: {
    revision: 4,
    status: 'failed',
    messageCount: 3,
    draftPresent: true,
    eventCount: 1,
    truncatedEventCount: 0,
  },
  events: [
    {
      sequence: 4,
      revision: 4,
      kind: 'run.failed',
      summaryCode: 'workflow-run',
      runId: 'run-safe-1',
    },
  ],
  run: {
    runId: 'run-safe-1',
    epoch: 1,
    sequence: 7,
    stage: 'failed',
    errorCode: 'JOY_AGENT_TIMEOUT',
    changeSetVersion: 1,
    phase: 'planning',
    phaseElapsedMs: 1_250,
  },
};

const timedReport: JoyCodeSessionSupportReport = {
  ...report,
  run: {
    ...report.run!,
    stage: 'preparing',
    phaseStartedAt: '2026-11-24T10:00:00.000Z',
  },
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function mount(value: JoyCodeSessionSupportReport = report) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(<JoyCodeSessionDiagnostics report={value} />));
}

function button(name: string): HTMLButtonElement {
  const found = [...(container?.querySelectorAll('button') ?? [])].find(
    (candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent) === name,
  );
  if (found === undefined) throw new Error(`missing button: ${name}`);
  return found;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.mocked(downloadBrowserTextFile).mockReset();
});

describe('Joy Code session diagnostics UI', () => {
  it('shows the report contents and closes with Escape', () => {
    mount();
    act(() => button('Support info').click());
    const dialog = container?.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Session ID');
    expect(dialog?.textContent).toContain('Run stage and code');
    expect(dialog?.textContent).toContain(
      'Prompts, messages, assets, and file paths are excluded.',
    );
    expect(dialog?.querySelector('pre')?.textContent).toContain('JOY_AGENT_TIMEOUT');
    expect(dialog?.textContent).toContain('Current phase elapsedUnavailable');
    expect(document.activeElement).toBe(button('Close'));
    act(() => dialog?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })));
    expect(document.activeElement).toBe(button('Copy report'));
    act(() =>
      dialog?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }),
      ),
    );
    expect(document.activeElement).toBe(button('Close'));
    act(() =>
      dialog?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    );
    expect(container?.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(button('Support info'));
  });

  it('uses the trusted desktop copy bridge and never retries denial in the browser', async () => {
    const copySupportReport = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const writeText = vi.fn();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.stubGlobal('joyDesktop', { copySupportReport });
    mount();
    act(() => button('Support info').click());
    await act(async () => button('Copy report').click());
    expect(copySupportReport).toHaveBeenCalledWith(container?.querySelector('pre')?.textContent);
    expect(container?.textContent).toContain('Report copied.');
    await act(async () => button('Copy report').click());
    expect(container?.textContent).toContain('Copy was denied.');
    expect(writeText).not.toHaveBeenCalled();
  });

  it('copies the exact scoped JSON and reports clipboard denial safely', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    mount();
    act(() => button('Support info').click());
    const expected = container?.querySelector('pre')?.textContent;
    await act(async () => button('Copy report').click());
    expect(writeText).toHaveBeenCalledWith(expected);
    expect(container?.textContent).toContain('Report copied.');

    writeText.mockRejectedValueOnce(new Error('secret clipboard implementation detail'));
    await act(async () => button('Copy report').click());
    expect(container?.textContent).toContain(
      'Copy was denied. You can export the JSON file instead.',
    );
    expect(container?.textContent).not.toContain('secret clipboard implementation detail');
  });

  it('refreshes the visible elapsed snapshot after ordinary renders and serializes actions at click time', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T10:00:02.000Z'));
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    mount(timedReport);
    act(() => button('Support info').click());

    const displayedAtOpen = JSON.parse(container?.querySelector('pre')?.textContent ?? '{}');
    const timersAtOpen = vi.getTimerCount();
    expect(displayedAtOpen.run.phaseElapsedMs).toBe(2_000);
    expect(container?.textContent).toContain('2.0 seconds (planning)');

    vi.setSystemTime(new Date('2026-11-24T10:00:08.000Z'));
    expect(
      JSON.parse(container?.querySelector('pre')?.textContent ?? '{}').run.phaseElapsedMs,
    ).toBe(2_000);
    await act(async () => button('Copy report').click());
    expect(JSON.parse(writeText.mock.calls[0]![0]!).run.phaseElapsedMs).toBe(8_000);
    expect(
      JSON.parse(container?.querySelector('pre')?.textContent ?? '{}').run.phaseElapsedMs,
    ).toBe(8_000);

    vi.setSystemTime(new Date('2026-11-24T10:00:12.000Z'));
    act(() => button('Export JSON').click());
    const exported = vi.mocked(downloadBrowserTextFile).mock.calls.at(-1)?.[1];
    expect(JSON.parse(exported ?? '{}').run.phaseElapsedMs).toBe(12_000);
    expect(
      JSON.parse(container?.querySelector('pre')?.textContent ?? '{}').run.phaseElapsedMs,
    ).toBe(12_000);
    expect(vi.getTimerCount()).toBe(timersAtOpen);
  });

  it('keeps session, run stage, and phase data aligned when current props change while open', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T10:00:02.000Z'));
    mount(timedReport);
    act(() => button('Support info').click());

    const completedReport: JoyCodeSessionSupportReport = {
      ...timedReport,
      scope: { sessionId: 'session-safe-2', runId: 'run-safe-2' },
      session: {
        ...timedReport.session!,
        revision: 5,
        status: 'completed',
      },
      run: {
        ...timedReport.run!,
        runId: 'run-safe-2',
        stage: 'completed',
      },
    };
    vi.setSystemTime(new Date('2026-11-24T10:00:08.000Z'));
    act(() => root?.render(<JoyCodeSessionDiagnostics report={completedReport} />));

    const serialized = JSON.parse(container?.querySelector('pre')?.textContent ?? '{}');
    expect(container?.textContent).toContain('session-safe-2');
    expect(container?.textContent).toContain('completed');
    expect(serialized.scope).toMatchObject({ sessionId: 'session-safe-2', runId: 'run-safe-2' });
    expect(serialized.run).toMatchObject({ runId: 'run-safe-2', stage: 'completed' });
    expect(serialized.run).not.toHaveProperty('phase');
    expect(serialized.run).not.toHaveProperty('phaseElapsedMs');
    expect(container?.textContent).toContain('Current phase elapsedUnavailable');
  });

  it('exports a JSON file using a fixed filename without exposing project data in the name', () => {
    mount();
    act(() => button('Support info').click());
    act(() => button('Export JSON').click());
    expect(downloadBrowserTextFile).toHaveBeenCalledOnce();
    expect(downloadBrowserTextFile).toHaveBeenCalledWith(
      'joy-code-session-support.json',
      expect.any(String),
    );
    expect(JSON.parse(vi.mocked(downloadBrowserTextFile).mock.calls[0]![1]!)).toMatchObject({
      scope: { sessionId: 'session-safe-1', runId: 'run-safe-1' },
    });
    expect(container?.textContent).toContain('JSON export prepared.');
  });

  it('reports an export denial without showing platform error details', () => {
    vi.mocked(downloadBrowserTextFile).mockImplementation(() => {
      throw new Error('C:\\private\\export-failure');
    });
    mount();
    act(() => button('Support info').click());
    act(() => button('Export JSON').click());
    expect(container?.textContent).toContain('JSON export is unavailable in this browser.');
    expect(container?.textContent).not.toContain('private');
    expect(container?.textContent).not.toContain('export-failure');
  });
});
