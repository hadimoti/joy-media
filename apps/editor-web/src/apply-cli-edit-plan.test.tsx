// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditPlanStatus, runApplyCliEditPlan } from './apply-cli-edit-plan.js';
import type { DesktopProjectSaveStatus, PreparedPlanImportResult } from './desktop-project-open.js';

type ImportPlan = NonNullable<DesktopProjectSaveStatus['pairedTitle']>['importPlan'];
afterEach(() => {
  document.body.innerHTML = '';
});

describe('File menu edit plan feedback', () => {
  it.each([
    [{ kind: 'applied' }, 'Edit plan applied.'],
    [{ kind: 'already-applied' }, 'This edit plan was already applied.'],
    [
      { kind: 'already-applied-head-moved' },
      'This edit plan was already applied, but the saved project changed. Check saved revision.',
    ],
    [
      { kind: 'rejected', reason: 'unsafe-path' },
      'Choose a plan file stored directly on a local drive.',
    ],
    [
      { kind: 'rejected', reason: 'request-conflict' },
      'This edit plan conflicts with an earlier request.',
    ],
    [
      { kind: 'rejected', reason: 'request-retired' },
      'This edit plan was already used and retired. Prepare a new plan.',
    ],
    [{ kind: 'busy' }, 'Another project operation is in progress.'],
    [{ kind: 'unknown' }, 'The edit plan outcome could not be confirmed. Check saved revision.'],
    [{ kind: 'cancelled' }, undefined],
  ] as const)('awaits and displays %j', async (result, message) => {
    let resolve!: (value: PreparedPlanImportResult) => void;
    const importPlan = vi.fn(
      () =>
        new Promise<PreparedPlanImportResult>((r) => {
          resolve = r;
        }),
    ) as ImportPlan;
    function Harness() {
      const [status, setStatus] = useState<string | undefined>('old');
      return (
        <>
          <button
            onClick={() =>
              void runApplyCliEditPlan({
                importPlan,
                revision: 'rev-1',
                readDraft: () => undefined,
                projection: {} as Parameters<ImportPlan>[2],
                setStatus,
              })
            }
          >
            Apply
          </button>
          <EditPlanStatus status={status} />
        </>
      );
    }
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Harness />);
    });
    await act(async () => {
      container.querySelector('button')!.click();
    });
    expect(container.querySelector('[role=status]')).toBeNull();
    await act(async () => {
      resolve(result);
    });
    expect(container.querySelector('[role=status]')?.textContent).toBe(message);
    await act(async () => {
      root.unmount();
    });
  });

  it('reports a thrown import as unavailable', async () => {
    function Harness() {
      const [status, setStatus] = useState<string>();
      return (
        <>
          <button
            onClick={() =>
              void runApplyCliEditPlan({
                importPlan: async () => {
                  throw new Error('failed');
                },
                revision: 'rev-1',
                readDraft: () => undefined,
                projection: {} as Parameters<ImportPlan>[2],
                setStatus,
              })
            }
          >
            Apply
          </button>
          <EditPlanStatus status={status} />
        </>
      );
    }
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Harness />);
    });
    await act(async () => {
      container.querySelector('button')!.click();
    });
    expect(container.querySelector('[role=status]')?.textContent).toBe(
      'Edit plan import is unavailable.',
    );
    await act(async () => {
      root.unmount();
    });
  });
});
