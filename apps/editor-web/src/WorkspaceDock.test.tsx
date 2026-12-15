// @vitest-environment jsdom
import { act, createContext, useContext, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import { MonitorHeaderContext, MonitorHeaderRefContext } from './editor-panel-context.js';
import type { DockviewApi, DockviewReadyEvent, IDockviewPanelProps } from 'dockview';
import { expect, it, vi } from 'vitest';
import { WorkspaceDock } from './WorkspaceDock.js';

const project = createContext('');
function Panel({ api }: IDockviewPanelProps) {
  const title = useContext(project);
  const header = useContext(MonitorHeaderContext);
  const [clicks, setClicks] = useState(0);
  return (
    <button onClick={() => setClicks((count) => count + 1)}>
      {title} {api.id} {clicks}
      {header && api.id === 'editor' && createPortal(<span>{title} controls</span>, header)}
    </button>
  );
}
const Tab = () => <span>Tab</span>;
function Actions() {
  const setHeader = useContext(MonitorHeaderRefContext);
  return <span data-slot="" ref={setHeader} />;
}

it('reuses empty hosts while project state and deferred panel lifetimes remain isolated', async () => {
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
  const render = (title: string) =>
    act(async () => {
      root.render(
        <project.Provider value={title}>
          <WorkspaceDock panel={Panel} tab={Tab} actions={Actions} onReady={onReady} />
        </project.Provider>,
      );
    });
  try {
    await render('First');
    expect(element.querySelector('.workspace')).not.toBeNull();
    expect(element.textContent).toContain('First editor 0');
    const firstHeader = element.querySelector('[data-slot]');
    expect(firstHeader?.textContent).toBe('First controls');
    expect(element.textContent).not.toContain('First flow');
    expect(element.textContent).not.toContain('First inspector');
    await act(async () => dock?.getPanel('flow')?.api.setActive());
    const firstButton = element.querySelector('button')!;
    expect(firstButton.textContent).toBe('First flow 0');
    await act(async () => firstButton.click());
    expect(firstButton.textContent).toBe('First flow 1');
    const previous = [...element.querySelectorAll('.dv-react-part')];
    await act(async () => root.render(null));
    expect(previous.every((host) => !host.hasChildNodes() && !host.isConnected)).toBe(true);

    await render('Second');
    expect(firstHeader?.isConnected).toBe(false);
    expect(firstHeader?.textContent).toBe('');
    expect(element.querySelector('[data-slot]')?.textContent).toBe('Second controls');
    expect(element.textContent).toContain('Second editor 0');
    const current = [...element.querySelectorAll('.dv-react-part')];
    expect(current.some((host) => previous.includes(host))).toBe(true);
    await act(async () => dock?.getPanel('flow')?.api.setActive());
    const secondButton = element.querySelector('button')!;
    expect(secondButton.textContent).toBe('Second flow 0');
    await act(async () => secondButton.click());
    expect(secondButton.textContent).toBe('Second flow 1');
    await act(async () => dock?.getPanel('inspector')?.api.setActive());
    expect(element.querySelector('button')?.textContent).toBe('Second inspector 0');
    expect(element.textContent).not.toContain('First');
  } finally {
    await act(async () => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});
