// @vitest-environment jsdom
import { act, createContext, StrictMode, useContext, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import { MonitorHeaderContext, MonitorHeaderRefContext } from './editor-panel-context.js';
import type { DockviewApi, DockviewReadyEvent, IDockviewPanelProps } from 'dockview';
import { expect, it, vi } from 'vitest';
import { WorkspaceDock, clearIdlePortalHosts, idlePortalHostCount } from './WorkspaceDock.js';

const project = createContext('');
const headerDocument = createContext<HTMLElement | null>(null);
function Panel({ api }: IDockviewPanelProps) {
  const title = useContext(project);
  const header = useContext(MonitorHeaderContext);
  const [clicks, setClicks] = useState(0);
  const [headerClicks, setHeaderClicks] = useState(0);
  return (
    <>
      <button data-panel-count="" onClick={() => setClicks((count) => count + 1)}>
        {title} {api.id} {clicks}
      </button>
      {header &&
        api.id === 'editor' &&
        createPortal(
          <button data-header-count="" onClick={() => setHeaderClicks((count) => count + 1)}>
            {title} controls {headerClicks}
          </button>,
          header,
        )}
    </>
  );
}
const Tab = () => <span>Tab</span>;
function Actions() {
  const setHeader = useContext(MonitorHeaderRefContext);
  const popout = useContext(headerDocument);
  const slot = <span data-slot="" ref={setHeader} />;
  return popout === null ? slot : createPortal(slot, popout);
}

async function verifyWorkspaceLifecycle(strict: boolean) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(
        private readonly callback: (
          entries: { contentRect: { width: number; height: number } }[],
        ) => void,
      ) {}
      observe(element: HTMLElement) {
        if (element.parentElement?.tagName === 'MAIN') {
          this.callback([{ contentRect: { width: 1200, height: 900 } }]);
        }
      }
      unobserve() {}
      disconnect() {}
    },
  );
  const element = document.createElement('main');
  const iframe = document.createElement('iframe');
  document.body.append(element, iframe);
  const foreign = iframe.contentDocument!.body;
  const root = createRoot(element);
  let dock: DockviewApi | undefined;
  const onReady = ({ api }: DockviewReadyEvent) => {
    dock = api;
    api.addPanel({ id: 'editor', component: 'editor-panel' });
    api.addPanel({
      id: 'flow',
      component: 'editor-panel',
      inactive: true,
      position: { referencePanel: 'editor', direction: 'within' },
    });
    api.addPanel({
      id: 'inspector',
      component: 'editor-panel',
      inactive: true,
      position: { referencePanel: 'editor', direction: 'within' },
    });
  };
  const render = (title: string, headerOutlet: HTMLElement | null = null) =>
    act(async () => {
      const workspace = (
        <project.Provider value={title}>
          <headerDocument.Provider value={headerOutlet}>
            <WorkspaceDock panel={Panel} tab={Tab} actions={Actions} onReady={onReady} />
          </headerDocument.Provider>
        </project.Provider>
      );
      root.render(strict ? <StrictMode>{workspace}</StrictMode> : workspace);
    });
  try {
    await render('First');
    expect(element.querySelector('.workspace')).not.toBeNull();
    expect(element.textContent).toContain('First editor 0');
    const firstControl = element.querySelector<HTMLButtonElement>('[data-header-count]')!;
    const firstHeader = firstControl.parentElement!;
    expect(firstHeader.textContent).toBe('First controls 0');
    firstControl.focus();
    await act(async () => firstControl.click());
    expect(firstHeader.textContent).toBe('First controls 1');
    expect(element.textContent).not.toContain('First flow');
    expect(element.textContent).not.toContain('First inspector');
    await act(async () => dock?.getPanel('flow')?.api.setActive());
    const firstButton = element.querySelector<HTMLButtonElement>('[data-panel-count]')!;
    expect(firstButton.textContent).toBe('First flow 0');
    await act(async () => firstButton.click());
    expect(firstButton.textContent).toBe('First flow 1');
    const previous = [...element.querySelectorAll('.dv-react-part')];
    await act(async () => root.render(null));
    expect(previous.every((host) => !host.hasChildNodes() && !host.isConnected)).toBe(true);
    expect(firstHeader.isConnected).toBe(false);
    expect(firstHeader.textContent).toBe('');
    expect(document.activeElement).not.toBe(firstControl);
    const reusedHostAdds = vi.spyOn(firstHeader, 'addEventListener');

    await render('Popout', foreign);
    const popoutControl = foreign.querySelector<HTMLButtonElement>('[data-header-count]')!;
    const popoutHeader = popoutControl.parentElement!;
    expect(popoutHeader).not.toBe(firstHeader);
    expect(popoutHeader.ownerDocument).toBe(iframe.contentDocument);
    expect(popoutHeader.textContent).toBe('Popout controls 0');
    await act(async () => popoutControl.click());
    expect(popoutHeader.textContent).toBe('Popout controls 1');
    await act(async () => root.render(null));
    expect(popoutHeader.isConnected).toBe(false);
    expect(popoutHeader.textContent).toBe('');

    await render('Second');
    const secondControl = element.querySelector<HTMLButtonElement>('[data-header-count]')!;
    expect(secondControl.parentElement).not.toBe(popoutHeader);
    if (!strict) {
      expect(secondControl.parentElement).toBe(firstHeader);
      expect(reusedHostAdds).not.toHaveBeenCalled();
    }
    expect(secondControl.textContent).toBe('Second controls 0');
    expect(document.activeElement).not.toBe(secondControl);
    await act(async () => secondControl.click());
    expect(secondControl.textContent).toBe('Second controls 1');
    expect(element.textContent).toContain('Second editor 0');
    const current = [...element.querySelectorAll('.dv-react-part')];
    if (!strict) expect(current.some((host) => previous.includes(host))).toBe(true);
    await act(async () => dock?.getPanel('flow')?.api.setActive());
    const secondButton = element.querySelector<HTMLButtonElement>('[data-panel-count]')!;
    expect(secondButton.textContent).toBe('Second flow 0');
    await act(async () => secondButton.click());
    expect(secondButton.textContent).toBe('Second flow 1');
    await act(async () => dock?.getPanel('inspector')?.api.setActive());
    expect(element.querySelector('[data-panel-count]')?.textContent).toBe('Second inspector 0');
    expect(element.textContent).not.toContain('First');
  } finally {
    await act(async () => root.unmount());
    element.remove();
    iframe.remove();
    vi.unstubAllGlobals();
  }
}

it.each([false, true])(
  'isolates recycled portal hosts and deferred panels (StrictMode %s)',
  verifyWorkspaceLifecycle,
);

it('slides portal host expiry across rapid closes and clears idle hosts after 2s idle', async () => {
  clearIdlePortalHosts();
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(
        private readonly callback: (
          entries: { contentRect: { width: number; height: number } }[],
        ) => void,
      ) {}
      observe(element: HTMLElement) {
        if (element.parentElement?.tagName === 'MAIN') {
          this.callback([{ contentRect: { width: 1200, height: 900 } }]);
        }
      }
      unobserve() {}
      disconnect() {}
    },
  );
  const element = document.createElement('main');
  document.body.append(element);
  const root = createRoot(element);
  const onReady = ({ api }: DockviewReadyEvent) => {
    api.addPanel({ id: 'editor', component: 'editor-panel' });
  };
  const mount = (title: string) =>
    act(async () => {
      root.render(
        <project.Provider value={title}>
          <headerDocument.Provider value={null}>
            <WorkspaceDock panel={Panel} tab={Tab} actions={Actions} onReady={onReady} />
          </headerDocument.Provider>
        </project.Provider>,
      );
    });
  try {
    await mount('One');
    const firstHosts = [...element.querySelectorAll('.dv-react-part')];
    await act(async () => root.render(null));
    expect(idlePortalHostCount()).toBeGreaterThan(0);

    // Advance 1500ms (still inside 2s window), reopen and close again — timer must slide!
    vi.advanceTimersByTime(1_500);
    await mount('Two');
    expect(idlePortalHostCount()).toBe(0);
    const secondHosts = [...element.querySelectorAll('.dv-react-part')];
    expect(secondHosts.some((host) => firstHosts.includes(host))).toBe(true);
    await act(async () => root.render(null));
    expect(idlePortalHostCount()).toBeGreaterThan(0);

    // 1000ms after the second close (2500ms after the first), hosts must still be cached.
    vi.advanceTimersByTime(1_000);
    expect(idlePortalHostCount()).toBeGreaterThan(0);

    // After a full 2s idle without reopen, all cached portal hosts expire cleanly.
    vi.advanceTimersByTime(1_100);
    expect(idlePortalHostCount()).toBe(0);
  } finally {
    await act(async () => root.unmount());
    vi.advanceTimersByTime(2_500);
    expect(idlePortalHostCount()).toBe(0);
    element.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
