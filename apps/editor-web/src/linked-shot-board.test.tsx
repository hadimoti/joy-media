// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import {
  buildLinkedShotCards,
  findWorkbenchFocus,
  followWouldReplaceWorkbench,
  LinkedShotBoard,
  workbenchFocusKey,
  workbenchOwnerPanel,
  type LinkedShotCard,
} from './LinkedShotBoard.js';
import { WorkspaceSwitcher, EDITOR_WORKBENCHES } from './WorkspaceSwitcher.js';
import { dockLayoutForReuse, seedDockLayout } from './dock-layout.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
async function render(node: React.ReactNode) {
  await act(async () => root.render(node));
}

describe('linked shot board workbench', () => {
  it('projects the real edit in chronological order without changing the project or selection', () => {
    const project = buildReferenceSpikeProject();
    const composition = project.compositions[project.rootCompositionId]!;
    const before = JSON.stringify(project);
    const cards = buildLinkedShotCards(project, INITIAL_EDITOR_PROJECT, composition);
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.map((card) => card.startUs)).toEqual(
      cards.map((card) => card.startUs).sort((a, b) => a - b),
    );
    expect(cards.map((card) => card.clipId).sort()).toEqual(
      composition.tracks.flatMap((track) => track.clips.map((clip) => clip.id)).sort(),
    );
    expect(JSON.stringify(project)).toBe(before);
  });
  it('reflects current selection and playhead, and navigates only on explicit owner activation', async () => {
    const cards: readonly LinkedShotCard[] = [
      {
        clipId: 'fa',
        trackId: 'v1',
        trackName: 'Visual',
        label: 'عنوان فارسی',
        startUs: 1000000,
        durationUs: 2000000,
      },
      {
        clipId: 'en',
        trackId: 'v1',
        trackName: 'Visual',
        label: 'Next shot',
        startUs: 3000000,
        durationUs: 1000000,
      },
    ];
    const navigate = vi.fn();
    const view = (selectedIds: readonly string[], playheadUs: number) => (
      <LinkedShotBoard
        cards={cards}
        compositionName="Root edit"
        revisionId="revision-a"
        selectedIds={selectedIds}
        playheadUs={playheadUs}
        playableSpan={{ startUs: 0, endUs: 4000000 }}
        onNavigate={navigate}
      />
    );
    await render(view(['fa'], 1500000));
    expect(host.textContent).toContain('revision-a');
    expect(host.textContent).toContain('0:01.50');
    expect(host.querySelector('button[data-selected="true"]')?.textContent).toContain(
      'عنوان فارسی',
    );
    expect(
      host.querySelector('.linked-shot-board-current')?.closest('button')?.textContent,
    ).toContain('عنوان فارسی');
    expect(navigate).not.toHaveBeenCalled();
    const second = host.querySelectorAll<HTMLButtonElement>('.linked-shot-board-card')[1]!;
    await act(async () => second.click());
    expect(navigate).toHaveBeenCalledExactlyOnceWith(cards[1]);
    await render(view(['en'], 3000000));
    expect(host.querySelector('button[data-selected="true"]')?.textContent).toContain('Next shot');
    expect(
      host.querySelector('.linked-shot-board-current')?.closest('button')?.textContent,
    ).toContain('Next shot');
    expect(navigate).toHaveBeenCalledTimes(1);
  });
  it('disables cards outside a trimmed instance and treats its end as exclusive', async () => {
    const cards: readonly LinkedShotCard[] = [
      {
        clipId: 'trimmed',
        trackId: 'v1',
        trackName: 'Visual',
        label: 'Trimmed',
        startUs: 0,
        durationUs: 1000000,
      },
      {
        clipId: 'partial',
        trackId: 'v1',
        trackName: 'Visual',
        label: 'Partial',
        startUs: 1000000,
        durationUs: 2000000,
      },
      {
        clipId: 'after',
        trackId: 'v1',
        trackName: 'Visual',
        label: 'After',
        startUs: 3000000,
        durationUs: 1000000,
      },
    ];
    const navigate = vi.fn();
    const view = (playheadUs: number | undefined) => (
      <LinkedShotBoard
        cards={cards}
        compositionName="Trimmed edit"
        revisionId="revision-b"
        selectedIds={[]}
        playheadUs={playheadUs}
        playableSpan={{ startUs: 1500000, endUs: 2500000 }}
        onNavigate={navigate}
      />
    );
    await render(view(1500000));
    const buttons = host.querySelectorAll<HTMLButtonElement>('.linked-shot-board-card');
    expect(Array.from(buttons, (button) => button.disabled)).toEqual([true, false, true]);
    expect(buttons[1]?.getAttribute('aria-label')).toContain('at playhead');
    await act(async () => {
      buttons[0]!.click();
      buttons[2]!.click();
    });
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => buttons[1]!.click());
    expect(navigate).toHaveBeenCalledExactlyOnceWith(cards[1]);
    await render(view(2500000));
    expect(host.querySelector('.linked-shot-board-at-playhead')).toBeNull();
    await render(view(undefined));
    expect(host.textContent).toContain('Outside active instance');
    expect(navigate).toHaveBeenCalledTimes(1);
  });
  it('restores a uniquely identified control after remount and refuses ambiguous identities', async () => {
    await render(
      <div>
        <input id="grade-exposure" type="range" aria-label="Exposure" />
        <button aria-label="Reset exposure">Reset</button>
      </div>,
    );
    const original = host.querySelector<HTMLInputElement>('input')!;
    const key = workbenchFocusKey(host, original);
    expect(key).not.toBeNull();
    await render(
      <div key="remount">
        <input id="grade-exposure" type="range" aria-label="Exposure" />
      </div>,
    );
    const replacement = host.querySelector<HTMLInputElement>('input')!;
    expect(replacement).not.toBe(original);
    expect(findWorkbenchFocus(host, key)).toBe(replacement);
    await render(
      <div>
        <input id="grade-exposure" type="range" />
        <input id="grade-exposure" type="range" />
      </div>,
    );
    expect(findWorkbenchFocus(host, key)).toBeUndefined();
    expect(workbenchFocusKey(host, host.querySelector('input')!)).toBeNull();
  });
  it('restores a remounted Look by its existing catalog class without editing ColorPanel', async () => {
    const card = (id: string) => (
      <button className="look-card">
        <span className={'look-thumb look-thumb--' + id} />
        <span>Look</span>
      </button>
    );
    await render(
      <div>
        {card('clean-contrast')}
        {card('warm')}
      </div>,
    );
    const original = host.querySelector<HTMLElement>('button')!;
    const key = workbenchFocusKey(host, original);
    expect(key).not.toBeNull();
    await render(
      <div key="new">
        {card('warm')}
        {card('clean-contrast')}
      </div>,
    );
    expect(
      findWorkbenchFocus(host, key)?.querySelector('.look-thumb--clean-contrast'),
    ).not.toBeNull();
    await render(
      <div>
        {card('clean-contrast')}
        {card('clean-contrast')}
      </div>,
    );
    expect(findWorkbenchFocus(host, key)).toBeUndefined();
  });
  it('protects portaled Scopes and re-evaluates the same deferred target at a safe workbench', async () => {
    await render(
      <>
        <div className="scope-window" aria-label="Program scopes">
          <button>Scope</button>
        </div>
        <div className="timeline-panel">
          <button>Edit</button>
        </div>
        <div className="linked-shot-board">
          <button>Shot</button>
        </div>
      </>,
    );
    const a = {},
      b = {};
    const scopes = host.querySelector('.scope-window button')!;
    const edit = host.querySelector('.timeline-panel button')!;
    const board = host.querySelector('.linked-shot-board button')!;
    expect(workbenchOwnerPanel(scopes)).toBe('effects');
    expect(
      followWouldReplaceWorkbench(workbenchOwnerPanel(scopes), 'effects', a, a, 'effects'),
    ).toBe(true);
    expect(followWouldReplaceWorkbench(workbenchOwnerPanel(scopes), 'effects', a, a, 'color')).toBe(
      false,
    );
    expect(
      followWouldReplaceWorkbench(workbenchOwnerPanel(board), 'monitor', a, a, undefined),
    ).toBe(true);
    expect(followWouldReplaceWorkbench(workbenchOwnerPanel(edit), 'monitor', b, a, undefined)).toBe(
      false,
    );
    expect(
      followWouldReplaceWorkbench(workbenchOwnerPanel(edit), 'monitor', b, undefined, undefined),
    ).toBe(true);
  });
  it('does not commit an active inline monitor draft through the switcher', async () => {
    const blur = vi.fn();
    const open = vi.fn();
    await render(
      <>
        <textarea
          data-monitor-draft-active=""
          data-monitor-text-editor=""
          onBlur={blur}
          defaultValue="Uncommitted"
        />
        <button data-monitor-draft-save="">Save text</button>
        <WorkspaceSwitcher
          value="edit"
          onChange={vi.fn()}
          onReset={vi.fn()}
          onOpenWorkbench={open}
        />
      </>,
    );
    const input = host.querySelector('textarea')!;
    input.focus();
    const trigger = host.querySelector<HTMLButtonElement>('button[title="Workspace preset"]')!;
    const down = new MouseEvent('pointerdown', { bubbles: true, cancelable: true });
    await act(async () => {
      trigger.dispatchEvent(down);
      trigger.click();
    });
    expect(down.defaultPrevented).toBe(true);
    const save = host.querySelector('[data-monitor-draft-save]');
    expect(document.activeElement).toBe(save);
    expect(document.body.querySelector('.workspace-switcher-menu')).toBeNull();
    expect(blur).toHaveBeenCalledOnce();
    // The real Monitor editor exempts this relatedTarget from its blur commit.
    expect(blur.mock.calls[0]![0].relatedTarget).toBe(save);
    expect(open).not.toHaveBeenCalled();
  });
  it('does not insert the board into any default grid', () => {
    for (const mode of ['vertical', 'widescreen'] as const) {
      const usable = dockLayoutForReuse(seedDockLayout(mode));
      expect(JSON.stringify(usable)).not.toContain('shot-board');
    }
  });
  it('offers real workbench destinations and supports keyboard navigation through the menu', async () => {
    const open = vi.fn();
    const select = vi.fn();
    const reset = vi.fn();
    await render(
      <WorkspaceSwitcher value="edit" onChange={select} onReset={reset} onOpenWorkbench={open} />,
    );
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[title="Workspace preset"]')!.click();
    });
    const menu = document.body.querySelector<HTMLElement>('.workspace-switcher-menu')!;
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.position).toBe('fixed');
    const board = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')].find(
      (b) => b.textContent?.includes('Linked Shot Board'),
    )!;
    expect(board).toBeTruthy();
    expect(EDITOR_WORKBENCHES.map((workbench) => workbench.panel)).toEqual([
      'timeline',
      'shot-board',
      'color',
      'monitor',
    ]);
    board.focus();
    await act(async () =>
      board.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
      ),
    );
    expect(document.activeElement?.textContent).toContain('Grade workbench');
    await act(async () => (document.activeElement as HTMLButtonElement).click());
    expect(open).toHaveBeenCalledExactlyOnceWith('grade');
    expect(select).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    const trigger = host.querySelector<HTMLButtonElement>('button[title="Workspace preset"]')!;
    await act(async () => trigger.click());
    const currentMenu = document.body.querySelector<HTMLElement>('.workspace-switcher-menu')!;
    const resetItem = [...currentMenu.querySelectorAll('button[role="menuitem"]')].find(
      (b) => b.textContent === 'Reset Workspace',
    );
    expect(resetItem).toBeTruthy();
    await act(async () =>
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
      ),
    );
    expect(document.body.querySelector('.workspace-switcher-menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
