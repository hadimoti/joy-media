// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExportDialog } from './ExportDialog.js';
import type {
  ExportCodecCapabilities,
  ExportStageContext,
  FrozenExportApproval,
} from './export-draft.js';

const exportDialogCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'ExportDialog.css'),
  'utf8',
);

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeStage(overrides?: Partial<ExportStageContext>): ExportStageContext {
  return {
    projectId: 'proj-dialog',
    projectTitle: 'Winter Trip',
    rootCompositionId: 'comp-root',
    projectRevision: 'rev-5',
    historyCursorSequence: 9,
    canvas: { width: 1920, height: 1080 },
    sequenceFrameRate: { num: 24, den: 1 },
    monitorGuide: { aspectLabel: '9:16 Safe' },
    sequenceDurationUs: 10_000_000,
    defaultPresetId: 'youtube-1080',
    markedRange: { startUs: 1_000_000, endUs: 4_000_000 },
    selectedRanges: [
      { startUs: 0, endUs: 2_000_000 },
      { startUs: 5_000_000, endUs: 8_000_000 },
    ],
    playheadTimeUs: 2_500_000,
    ...overrides,
  };
}

describe('ExportDialog (7B.1-01..04 integrated UI behavior)', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  function mount(props: {
    readonly open?: boolean;
    readonly stage?: ExportStageContext;
    readonly capabilities?: ExportCodecCapabilities;
    readonly onCancel?: () => void;
    readonly onApprove?: (
      approval: FrozenExportApproval,
    ) => { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
  }) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onCancel = props.onCancel ?? vi.fn();
    const onApprove = props.onApprove ?? vi.fn(() => ({ ok: true }));
    const stage = props.stage ?? makeStage();
    const capabilities = props.capabilities ?? {
      codecVerifierAvailable: { hevc: false, vp9: true },
    };
    act(() => {
      root?.render(
        <ExportDialog
          open={props.open ?? true}
          stage={stage}
          capabilities={capabilities}
          onCancel={onCancel}
          onApprove={onApprove}
        />,
      );
    });
    return { onCancel, onApprove, stage };
  }

  it('shows separated Canvas/Seq/Delivery/Guide specs, exclusive range modes, and deterministic batch naming without unimplemented wireframe options', () => {
    mount({});

    const specs = container!.querySelector('[data-testid="export-stage-specs"]')!;
    expect(specs.textContent).toContain('Canvas 1920×1080 (16:9)');
    expect(specs.textContent).toContain('Seq 24 fps');
    expect(specs.textContent).toContain('Delivery 30 fps');
    expect(specs.textContent).toContain('Guide 9:16 Safe');

    // No unimplemented wireframe promises (-14 LUFS, JPEG, Quality tier)
    expect(container!.textContent).toContain('Normalize audio (−23 LUFS)');
    expect(container!.textContent).not.toContain('-14 LUFS');
    expect(container!.textContent).not.toContain('JPEG');
    expect(container!.textContent).not.toContain('Quality');

    // Switch exclusive range mode to Selected (2) -> shows deterministic batch filename preview
    const radios = [...container!.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios.map((r) => r.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    act(() => {
      radios[2]!.click();
    });
    expect(radios.map((r) => r.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true']);
    expect(container!.querySelector('[data-testid="export-batch-preview"]')?.textContent).toBe(
      'Winter Trip-part-01.mp4 … Winter Trip-part-02.mp4 (2 files)',
    );
  });

  it('preserves draft edits and shows actionable alert on failed submit, and approves Still PNG cleanly', async () => {
    const onApprove = vi.fn(async (approval: FrozenExportApproval) => {
      if (approval.targetKind === 'mp4') {
        return { ok: false, error: 'Destination drive is full.' };
      }
      return { ok: true };
    });
    mount({ onApprove });

    // Toggle -23 LUFS normalization and submit -> downstream failure keeps draft + alert
    const checkbox = container!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    act(() => {
      checkbox.click();
    });
    expect(checkbox.checked).toBe(true);

    const submitBtn = [...container!.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === 'Export MP4',
    )!;
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
    });
    expect(onApprove).toHaveBeenCalledOnce();
    expect(onApprove.mock.calls[0]![0].manifest.audioNormalization).toBe('ebu-r128');
    expect(container!.querySelector('[role="alert"]')?.textContent).toBe(
      'Destination drive is full.',
    );
    expect(checkbox.checked).toBe(true);

    // Switch to Still Frame (PNG) tab -> clears error on edit and submits frozen Still PNG approval
    const stillTab = [...container!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (t) => t.textContent === 'Still Frame (PNG)',
    )!;
    act(() => {
      stillTab.click();
    });
    expect(container!.querySelector('[role="alert"]')).toBeNull();
    const exportPngBtn = [...container!.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === 'Export PNG',
    )!;
    await act(async () => {
      exportPngBtn.click();
      await Promise.resolve();
    });
    expect(onApprove).toHaveBeenCalledTimes(2);
    expect(onApprove.mock.calls[1]![0]).toMatchObject({
      targetKind: 'still-png',
      filename: 'Winter Trip.png',
      playheadTimeUs: 2_500_000,
      frameCount: 1,
    });
  });

  it('discards uncommitted edits when cancelled and reopened, without mutating stage', () => {
    const stage = makeStage();
    const stageBefore = structuredClone(stage);
    const onCancel = vi.fn();
    mount({ stage, onCancel });

    const checkbox = container!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    act(() => {
      checkbox.click();
    });
    expect(checkbox.checked).toBe(true);

    const cancelBtn = [...container!.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === 'Cancel',
    )!;
    act(() => {
      cancelBtn.click();
    });
    expect(onCancel).toHaveBeenCalledOnce();
    expect(stage).toEqual(stageBefore);

    // Close and reopen -> fresh draft restores untouched defaults (checkbox unchecked)
    act(() => {
      root?.render(
        <ExportDialog
          open={false}
          stage={stage}
          capabilities={{ codecVerifierAvailable: { hevc: false, vp9: true } }}
          onCancel={onCancel}
          onApprove={vi.fn(() => ({ ok: true }))}
        />,
      );
    });
    act(() => {
      root?.render(
        <ExportDialog
          open={true}
          stage={stage}
          capabilities={{ codecVerifierAvailable: { hevc: false, vp9: true } }}
          onCancel={onCancel}
          onApprove={vi.fn(() => ({ ok: true }))}
        />,
      );
    });
    const reopenedCheckbox = container!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(reopenedCheckbox.checked).toBe(false);
  });

  it('enforces opaque #000000 controls, full-width rows, keyboard focus, forced-colors, and live footer summary (7B.1-05)', () => {
    const onCancel = vi.fn();
    mount({ onCancel });

    // CSS contract: opaque #000000 surfaces, adaptive 460px viewport width, visible keyboard focus, forced-colors
    expect(exportDialogCss).toContain('width: min(460px, calc(100vw - 24px));');
    expect(exportDialogCss).toContain('container-type: inline-size;');
    expect(exportDialogCss).toContain('grid-template-columns: repeat(2, minmax(0, 1fr));');
    expect(exportDialogCss).toContain('grid-auto-columns: minmax(0, 1fr);');
    expect(exportDialogCss).toMatch(/\.export-dialog-input\s*\{[^}]*background:\s*#000000/);
    expect(exportDialogCss).toMatch(/\.export-dialog-checkbox\s*\{[^}]*background:\s*#000000/);
    expect(exportDialogCss).toMatch(
      /\.export-dialog-checkbox:checked\s*\{[^}]*background:\s*#000000/,
    );
    expect(exportDialogCss).toContain(':focus-visible:not([data-joy-pointer-focus])');
    expect(exportDialogCss).toContain('@media (forced-colors: active)');

    // Footer summary dynamically reflects Full -> In/Out -> Selected -> Still PNG
    const summary = () =>
      container!.querySelector('[data-testid="export-dialog-summary"]')?.textContent;
    expect(summary()).toBe('1920×1080 · 30 fps · 00:10.00');

    const radios = [...container!.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    act(() => radios[1]!.click()); // In/Out: 1s..4s = 3.00s
    expect(summary()).toBe('1920×1080 · 30 fps · 00:03.00');

    act(() => radios[2]!.click()); // Selected: 2s + 3s = 5.00s
    expect(summary()).toBe('1920×1080 · 30 fps · 00:05.00');

    const stillTab = [...container!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (t) => t.textContent === 'Still Frame (PNG)',
    )!;
    act(() => stillTab.click());
    expect(summary()).toBe('1920×1080 · Frame 00:02.50');

    // Escape closes dialog cleanly
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('enforces single-flight submission so rapid double-click can never enqueue two export jobs (7B.1-06)', async () => {
    let release!: () => void;
    const pending = new Promise<{ readonly ok: true }>((resolve) => {
      release = () => resolve({ ok: true });
    });
    const onApprove = vi.fn(() => pending);
    mount({ onApprove });

    const submit = container!.querySelector<HTMLButtonElement>(
      '[data-testid="export-dialog-submit"]',
    )!;
    act(() => {
      submit.click();
      submit.click();
    });
    expect(onApprove).toHaveBeenCalledTimes(1);

    await act(async () => {
      release();
      await pending;
    });
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  it('BUG-P11-JC-25: passes user-edited Output stem cleanly as approval.filename for Save As defaultPath', async () => {
    const approvals: FrozenExportApproval[] = [];
    const onApprove = vi.fn((approval: FrozenExportApproval) => {
      approvals.push(approval);
      return { ok: true };
    });
    mount({
      stage: makeStage({ projectTitle: 'hadii-p11-v123-not-that-candle' }),
      onApprove,
    });

    const input = container!.querySelector<HTMLInputElement>('input[type="text"]')!;
    expect(input.value).toBe('hadii-p11-v123-not-that-candle');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, 'project11-v123-final');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const submit = container!.querySelector<HTMLButtonElement>(
      '[data-testid="export-dialog-submit"]',
    )!;
    await act(async () => {
      submit.click();
    });

    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.filenameStem).toBe('project11-v123-final');
    expect(approvals[0]!.filename).toBe('project11-v123-final.mp4');
  });
});
