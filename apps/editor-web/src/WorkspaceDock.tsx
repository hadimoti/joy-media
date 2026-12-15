import { useEffect, useRef, useState, type FunctionComponent } from 'react';
import { MonitorHeaderContext, MonitorHeaderRefContext } from './editor-panel-context.js';
import {
  createDockview,
  DockviewCompositeDisposable,
  ReactPart,
  usePortalsLifecycle,
  type DockviewIDisposable,
  type DockviewReadyEvent,
  type DockviewGroupPanel,
  type IDockviewHeaderActionsProps,
  type IDockviewPanelHeaderProps,
  type IDockviewPanelProps,
  type IGroupHeaderProps,
  type ReactPortalStore,
} from 'dockview';

const idleHosts = new Map<string, HTMLDivElement>();
let expireHosts: ReturnType<typeof setTimeout> | undefined;

function takeHost(key: string): HTMLDivElement {
  const cached = idleHosts.get(key);
  if (cached !== undefined) {
    idleHosts.delete(key);
    return cached;
  }
  const host = document.createElement('div');
  host.className = 'dv-react-part';
  host.style.width = '100%';
  host.style.height = '100%';
  return host;
}

function returnHost(key: string, host: HTMLDivElement): void {
  // React first removes the old portal and disposes its project-owned subtree.
  queueMicrotask(() => {
    if (host.isConnected || host.hasChildNodes() || host.ownerDocument !== document) return;
    if (idleHosts.size < 64 || idleHosts.has(key)) idleHosts.set(key, host);
    if (expireHosts !== undefined) return;
    expireHosts = setTimeout(() => {
      idleHosts.clear();
      expireHosts = undefined;
    }, 2_000);
  });
}

function panelPart<P extends IDockviewPanelProps>(
  key: string,
  component: FunctionComponent<P>,
  store: ReactPortalStore,
  deferUntilVisible = false,
) {
  const element = takeHost(key);
  let part: ReactPart<P> | undefined;
  let disposed = false;
  let deferredProps: P | undefined;
  let visibility: DockviewIDisposable | undefined;
  let visibilityQueued = false;
  const mountVisible = () => {
    if (visibilityQueued) return;
    visibilityQueued = true;
    queueMicrotask(() => {
      visibilityQueued = false;
      if (deferredProps === undefined || !deferredProps.api.isVisible) return;
      visibility?.dispose();
      visibility = undefined;
      part = new ReactPart(element, store, component, deferredProps);
      deferredProps = undefined;
    });
  };
  return {
    element,
    init(props: P) {
      if (!deferUntilVisible) {
        part = new ReactPart(element, store, component, props);
        return;
      }
      deferredProps = props;
      visibility = props.api.onDidVisibilityChange(({ isVisible }) => {
        if (isVisible) mountVisible();
      });
      // Initial deserialization temporarily activates tabs while restoring
      // each group's saved selection. Use visibility after that layout call.
      mountVisible();
    },
    update(event: { readonly params: P['params'] }) {
      if (deferredProps !== undefined) deferredProps = { ...deferredProps, params: event.params };
      part?.update({ params: event.params });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      visibility?.dispose();
      deferredProps = undefined;
      part?.dispose();
      part = undefined;
      returnHost(key, element);
    },
  };
}

function headerActions(
  component: FunctionComponent<IDockviewHeaderActionsProps>,
  store: ReactPortalStore,
  group: DockviewGroupPanel,
) {
  const key = `header:${group.id}`;
  const element = takeHost(key);
  let part: ReactPart<IDockviewHeaderActionsProps> | undefined;
  let events: DockviewCompositeDisposable | undefined;
  let disposed = false;
  return {
    element,
    init({ api, containerApi }: IGroupHeaderProps) {
      const readGroup = () => ({
        api,
        containerApi,
        group,
        panels: group.model.panels,
        activePanel: group.model.activePanel,
        isGroupActive: api.isActive,
      });
      // Dockview can create and discard a group in one layout call. Mount its
      // React header only after that synchronous layout has finished.
      queueMicrotask(() => {
        if (disposed) return;
        part = new ReactPart(element, store, component, readGroup());
        const sync = () => part?.update(readGroup());
        events = new DockviewCompositeDisposable(
          group.model.onDidAddPanel(sync),
          group.model.onDidRemovePanel(sync),
          group.model.onDidActivePanelChange(sync),
          api.onDidActiveChange(sync),
        );
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      events?.dispose();
      events = undefined;
      part?.dispose();
      part = undefined;
      returnHost(key, element);
    },
  };
}

/** Reuse empty portal containers across project switches while the dock and all
 * project-owned React subtrees still mount and unmount with their own project. */
export function WorkspaceDock({
  panel,
  tab,
  actions,
  onReady,
}: {
  readonly panel: FunctionComponent<IDockviewPanelProps>;
  readonly tab: FunctionComponent<IDockviewPanelHeaderProps>;
  readonly actions: FunctionComponent<IDockviewHeaderActionsProps>;
  readonly onReady: (event: DockviewReadyEvent) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [portals, addPortal] = usePortalsLifecycle();
  const [monitorHeader, setMonitorHeader] = useState<HTMLSpanElement | null>(null);
  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const store = { addPortal };
    let api: ReturnType<typeof createDockview> | undefined;
    const firstLayout = new ResizeObserver(([entry]) => {
      if (entry === undefined || api !== undefined) return;
      const { width, height } = entry.contentRect;
      if (width <= 0 || height <= 0) return;
      firstLayout.disconnect();
      api = createDockview(container, {
        className: 'workspace',
        defaultTabComponent: 'props.defaultTabComponent',
        createComponent: ({ id, name }) => {
          if (name !== 'editor-panel')
            throw new Error(`Unknown workspace panel component: ${name}`);
          // Mount the contents on first visibility. From then on normal tab
          // switches retain the open view and its state for this project.
          return panelPart(`panel:${id}`, panel, store, true);
        },
        createTabComponent: ({ id, name }) => {
          if (name !== 'props.defaultTabComponent')
            throw new Error(`Unknown workspace tab component: ${name}`);
          return panelPart(`tab:${id}`, tab, store);
        },
        createRightHeaderActionComponent: (group) => headerActions(actions, store, group),
      });
      api.layout(width, height);
      onReady({ api });
    });
    firstLayout.observe(container);
    return () => {
      firstLayout.disconnect();
      api?.dispose();
    };
  }, [actions, addPortal, onReady, panel, tab]);
  return (
    <div ref={containerRef} style={{ height: '100%', width: '100%' }}>
      <MonitorHeaderRefContext.Provider value={setMonitorHeader}>
        <MonitorHeaderContext.Provider value={monitorHeader}>
          {portals}
        </MonitorHeaderContext.Provider>
      </MonitorHeaderRefContext.Provider>
    </div>
  );
}
