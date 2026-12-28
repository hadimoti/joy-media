import type { ReactNode } from 'react';
import {
  PanelPillStrip,
  PanelToolbar,
  SingleScrollShell,
  type PanelPillItem,
} from './components/PanelToolbar.js';
import {
  CANONICAL_CREATE_TOOLS,
  DEFAULT_CREATE_TOOL_ID,
  type CanonicalCreateToolId,
} from './feature-architecture.js';
import { AudioIcon, FilmIcon, LayersIcon, StarIcon, TextTabIcon } from './icons.js';
import { navigatePanelTabs } from './panel-tab-keyboard.js';
import './create-hub-chrome.css';

export interface CreateHubChromeProps {
  readonly activeTool?: CanonicalCreateToolId;
  readonly onSelectTool: (tool: CanonicalCreateToolId) => void;
  readonly toolbarLeading?: ReactNode;
  readonly toolbarContent?: ReactNode;
  readonly toolbarActions?: ReactNode;
  readonly scopePills?: readonly PanelPillItem[];
  readonly activeScopePillId?: string;
  readonly onSelectScopePill?: (id: string) => void;
  readonly scopeAriaLabel?: string;
  readonly children: ReactNode;
}

function CreateToolIcon({ id }: { readonly id: CanonicalCreateToolId }) {
  switch (id) {
    case 'templates':
      return <LayersIcon />;
    case 'text':
      return <TextTabIcon />;
    case 'voices':
      return <AudioIcon />;
    case 'generate':
      return <StarIcon />;
    case 'media':
    default:
      return <FilmIcon />;
  }
}

/**
 * Minimal Create hub chrome (1A-03):
 * - One 32px hub strip (`Media` default, `Templates`, `Text`, `Voices`) with monochrome inactive icons.
 * - One shared 34px `PanelToolbar`.
 * - Optional 28px `PanelPillStrip` (omitted when empty; zero nested `PanelShell` or duplicate scrollers).
 * - Single `SingleScrollShell` body filling to its true scroll edge at supported minimum width.
 */
export function CreateHubChrome({
  activeTool = DEFAULT_CREATE_TOOL_ID,
  onSelectTool,
  toolbarLeading,
  toolbarContent,
  toolbarActions,
  scopePills,
  activeScopePillId,
  onSelectScopePill,
  scopeAriaLabel = 'Create scope',
  children,
}: CreateHubChromeProps) {
  const showScopeRow =
    scopePills !== undefined &&
    scopePills.length > 0 &&
    activeScopePillId !== undefined &&
    onSelectScopePill !== undefined;

  const header = (
    <div className="create-hub-header" data-create-hub-chrome="true">
      <div
        className="create-hub-strip"
        role="tablist"
        aria-label="Create tools"
        aria-orientation="horizontal"
        data-create-hub-strip="true"
      >
        {CANONICAL_CREATE_TOOLS.map((tool) => {
          const selected = tool.id === activeTool;
          return (
            <button
              key={tool.id}
              type="button"
              role="tab"
              className={`create-hub-tab${selected ? ' is-active' : ''}`}
              aria-selected={selected}
              data-create-tool={tool.id}
              tabIndex={selected ? 0 : -1}
              onKeyDown={navigatePanelTabs}
              onClick={() => {
                if (tool.id !== activeTool) onSelectTool(tool.id);
              }}
            >
              <span className="create-hub-tab-icon" aria-hidden="true">
                <CreateToolIcon id={tool.id} />
              </span>
              <span className="create-hub-tab-label">{tool.shortLabel}</span>
            </button>
          );
        })}
      </div>
      <PanelToolbar
        className="create-hub-toolbar"
        leadingActions={toolbarLeading}
        actions={toolbarActions}
      >
        {toolbarContent}
      </PanelToolbar>
      {showScopeRow && (
        <PanelPillStrip
          className="create-hub-scope-strip"
          ariaLabel={scopeAriaLabel}
          items={scopePills}
          activeId={activeScopePillId}
          onSelect={onSelectScopePill}
        />
      )}
    </div>
  );

  return (
    <SingleScrollShell
      className="create-hub-shell"
      viewportClassName="create-hub-viewport"
      header={header}
    >
      {children}
    </SingleScrollShell>
  );
}
