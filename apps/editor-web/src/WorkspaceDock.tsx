import { useEffect, useRef, type FunctionComponent } from 'react';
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

const idleHosts: HTMLDivElement[] = [];
let expireHosts: ReturnType<typeof setTimeout> | undefined;

function takeHost(): HTMLDivElement {
  const cached = idleHosts.pop();
  if (cached !== undefined) return cached;
  const host = document.createElement('div');
  host.className = 'dv-react-part';
  host.style.width = '100%';
  host.style.height = '100%';
  return host;
}

function returnHost(host: HTMLDivElement): void {
  // React first removes the old portal and disposes its project-owned subtree.
  queueMicrotask(() => {
    if (host.isConnected || host.hasChildNodes() || host.ownerDocument !== document) return;
    if (idleHosts.length < 48) idleHosts.push(host);
    if (expireHosts !== undefined) return;
    expireHosts = setTimeout(() => {
      idleHosts.length = 0;
      expireHosts = undefined;
    }, 2_000);
  });
}

function panelPart<P extends IDockviewPanelProps>(
  component: FunctionComponent<P>,
  store: ReactPortalStore,
  deferUntilVisible = false,
) {
  const element = takeHost();
  let part: ReactPart<P> | undefined;
  let disposed = false;
  let deferredProps: P | undefined;
  let visibility: DockviewIDisposable | undefined;
  return {
    element,
    init(props: P) {
      if (!deferUntilVisible || props.api.isVisible) {
        part = new ReactPart(element, store, component, props);
        return;
      }
      deferredProps = props;
      visibility = props.api.onDidVisibilityChange(({ isVisible }) => {
        if (!isVisible || deferredProps === undefined) return;
        visibility?.dispose();
        visibility = undefined;
        part = new ReactPart(element, store, component, deferredProps);
        deferredProps = undefined;
      });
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
      returnHost(element);
    },
  };
}

function headerActions(
  component: FunctionComponent<IDockviewHeaderActionsProps>,
  store: ReactPortalStore,
  group: DockviewGroupPanel,
) {
  const element = takeHost();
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
      part = new ReactPart(element, store, component, readGroup());
      const sync = () => part?.update(readGroup());
      events = new DockviewCompositeDisposable(
        group.model.onDidAddPanel(sync),
        group.model.onDidRemovePanel(sync),
        group.model.onDidActivePanelChange(sync),
        api.onDidActiveChange(sync),
      );
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      events?.dispose();
      events = undefined;
      part?.dispose();
      part = undefined;
      returnHost(element);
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
  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const store = { addPortal };
    const api = createDockview(container, {
      className: 'workspace',
      defaultTabComponent: 'props.defaultTabComponent',
      createComponent: ({ id, name }) => {
        if (name !== 'editor-panel') throw new Error(`Unknown workspace panel component: ${name}`);
        // These views edit through the workspace and only own presentation.
        // Once opened, they keep their established state when changing tabs.
        return panelPart(panel, store, id === 'flow' || id === 'scene3d');
      },
      createTabComponent: ({ name }) => {
        if (name !== 'props.defaultTabComponent')
          throw new Error(`Unknown workspace tab component: ${name}`);
        return panelPart(tab, store);
      },
      createRightHeaderActionComponent: (group) => headerActions(actions, store, group),
    });
    api.layout(container.clientWidth, container.clientHeight);
    onReady({ api });
    return () => api.dispose();
  }, [actions, addPortal, onReady, panel, tab]);
  return (
    <div ref={containerRef} style={{ height: '100%', width: '100%' }}>
      {portals}
    </div>
  );
}
