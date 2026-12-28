import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { SlidingTabFrame } from './SlidingTabFrame.js';
import {
  AudioIcon,
  AutoCaptionIcon,
  ColorWheelIcon,
  EffectsUiIcon,
  FilterIcon,
  LayersIcon,
  LibraryIcon,
  SlidersIcon,
  StarIcon,
  TextTabIcon,
  TransitionUiIcon,
  VideoIcon,
  VoiceIcon,
  WorkflowPathIcon,
} from './icons.js';
import {
  CANONICAL_CREATE_TOOLS,
  CANONICAL_ENHANCE_TOOLS,
  FEATURE_HUBS,
  type FeatureHubId,
  type FeatureToolId,
} from './feature-architecture.js';
import { useAgentPanelPresence, useAgentSectionPresence } from './agent-presence.js';

function FeatureGlyph({ id }: { readonly id: FeatureToolId }) {
  switch (id) {
    case 'media':
      return <VideoIcon />;
    case 'text':
      return <TextTabIcon />;
    case 'captions':
      return <AutoCaptionIcon />;
    case 'audio':
      return <AudioIcon />;
    case 'templates':
      return <LibraryIcon />;
    case 'voices':
      return <VoiceIcon />;
    case 'generate':
      return <StarIcon />;
    case 'motion':
      return <WorkflowPathIcon />;
    case 'transitions':
      return <TransitionUiIcon />;
    case 'effects':
      return <EffectsUiIcon />;
    case 'filters':
      return <FilterIcon />;
    case 'color':
    case 'looks':
      return <ColorWheelIcon />;
    case 'adjust':
      return <SlidersIcon />;
    default:
      return <LayersIcon />;
  }
}

function FeatureToolPresence({
  hub,
  toolId,
}: {
  readonly hub: FeatureHubId;
  readonly toolId: FeatureToolId;
}) {
  const panelId = hub === 'create' ? 'media' : 'effects';
  const direct = useAgentSectionPresence(panelId, toolId);
  const legacyCaptions = useAgentSectionPresence('media', 'captions');
  const presence =
    hub === 'create' && toolId === 'voices' && !direct.active && legacyCaptions.active
      ? legacyCaptions
      : direct;
  if (!presence.active) return null;
  return (
    <span
      className="feature-hub-agent-marker"
      aria-label={presence.awaitingApproval ? 'Agent needs approval' : `Agent ${presence.phase}`}
      title={presence.awaitingApproval ? 'Agent needs approval' : `Agent ${presence.phase}`}
    >
      <span aria-hidden="true" />
    </span>
  );
}

/** Compact primary navigation above the mature feature panels. */
export function FeatureHub({
  hub,
  activeTool,
  onToolChange,
  canonicalCreate = false,
  canonicalEnhance = false,
  children,
}: {
  readonly hub: FeatureHubId;
  readonly activeTool: FeatureToolId;
  readonly onToolChange: (id: FeatureToolId) => void;
  readonly canonicalCreate?: boolean;
  readonly canonicalEnhance?: boolean;
  readonly children: ReactNode;
}) {
  const baseDefinition = FEATURE_HUBS[hub];
  const definition =
    hub === 'create' && canonicalCreate
      ? { ...baseDefinition, tools: CANONICAL_CREATE_TOOLS }
      : hub === 'enhance' && canonicalEnhance
        ? { ...baseDefinition, tools: CANONICAL_ENHANCE_TOOLS }
        : baseDefinition;
  const contentId = `feature-hub-${hub}-content`;
  const hasActiveTool = definition.tools.some((tool) => tool.id === activeTool);
  const panelPresence = useAgentPanelPresence(hub === 'create' ? 'media' : 'effects');
  const navRef = useRef<HTMLElement | null>(null);
  const [compactTabs, setCompactTabs] = useState(false);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (nav === null) return;
    let expandedWidth = 0;

    const updateTabLayout = () => {
      const tabs = Array.from(nav.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      if (!nav.classList.contains('is-compact')) {
        expandedWidth = Math.max(
          expandedWidth,
          tabs.reduce((total, tab) => total + tab.scrollWidth, 0) + 2 * tabs.length,
        );
      }
      const availableWidth = nav.clientWidth;
      if (availableWidth > 0) setCompactTabs(availableWidth < expandedWidth);
    };

    // The initial observation arrives after layout. Measuring here also forces
    // a synchronous layout while the full editor workspace is mounting.
    const observer = new ResizeObserver(updateTabLayout);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [definition.tools]);

  return (
    <section
      className={`feature-hub feature-hub--${hub}${panelPresence.active ? ' is-agent-active' : ''}`}
      aria-label={`${definition.label} tools`}
      data-agent-active={panelPresence.active ? 'true' : undefined}
      data-agent-phase={panelPresence.active ? panelPresence.phase : undefined}
    >
      <nav
        ref={navRef}
        className={`feature-hub-nav${compactTabs ? ' is-compact' : ''}`}
        role="tablist"
        aria-label={`${definition.label} tools`}
      >
        <SlidingTabFrame activeKey={`${activeTool}:${compactTabs ? 'c' : 'f'}`} />
        {definition.tools.map((tool, index) => (
          <button
            key={tool.id}
            type="button"
            role="tab"
            aria-selected={activeTool === tool.id}
            aria-controls={contentId}
            tabIndex={activeTool === tool.id || (!hasActiveTool && index === 0) ? 0 : -1}
            aria-label={tool.label}
            title={tool.label}
            data-feature-tool={tool.id}
            onClick={() => onToolChange(tool.id)}
            onKeyDown={(event) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              const buttons = Array.from(
                event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                  '[role="tab"]:not(:disabled)',
                ) ?? [],
              );
              if (buttons.length === 0) return;
              event.preventDefault();
              const current = buttons.indexOf(event.currentTarget);
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? buttons.length - 1
                    : (current + (event.key === 'ArrowLeft' ? -1 : 1) + buttons.length) %
                      buttons.length;
              buttons[next]?.focus();
              const nextId = buttons[next]?.dataset.featureTool;
              if (nextId !== undefined) onToolChange(nextId as FeatureToolId);
            }}
          >
            <span className="feature-hub-icon" aria-hidden="true">
              <FeatureGlyph id={tool.id} />
            </span>
            <span className="feature-hub-label">{tool.shortLabel}</span>
            <FeatureToolPresence hub={hub} toolId={tool.id} />
          </button>
        ))}
      </nav>
      <div
        id={contentId}
        role="tabpanel"
        aria-label={`${definition.label} tools`}
        className="feature-hub-content"
      >
        {children}
      </div>
    </section>
  );
}
