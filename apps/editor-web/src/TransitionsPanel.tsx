import { useMemo, useState, useCallback, useEffect, useId, useRef } from 'react';
import {
  canonicalBindingKey,
  type JoyProjectV1,
  type PropertyBindingV2,
  type SpikeProject,
  type TransitionV1,
} from '@joy-media/project-schema';
import { sampleCurve } from '@joy-media/motion-core';
import { resolvePropertyAnimationTime } from '@joy-media/evaluator';
import {
  TRANSITION_CATEGORIES,
  listTransitionShaders,
  listTransitionUniformDescriptors,
  mergeTransitionParams,
  resolveTransitionShaderId,
  transitionLocalTimeRange,
  type TransitionCategoryId,
} from '@joy-media/transition-shaders';
import type { VisualObjectTransaction } from '@joy-media/property-system';
import { beginEditorPointerDrag } from './editor-pointer-dnd.js';
import { LibraryCard } from './LibraryCard.js';
import { LibraryRail, libraryTabPanelProps, type LibraryRailItem } from './LibraryRail.js';
import { TransitionStripPreview } from './TransitionStripPreview.js';
import { CloseIcon, EnhanceIcon, LibraryIcon, StarIcon } from './icons.js';
import { AccessibleSelect, type AccessibleSelectOption } from './components/AccessibleSelect.js';
import { PanelToolbar } from './components/PanelToolbar.js';
import {
  readTransitionFavorites,
  toggleTransitionFavorite,
  transitionAtJunction,
} from './transition-panel-state.js';
import {
  NumericPropertyControl,
  useTransientPropertyControl,
} from './components/PropertyControlAdapters.js';
import { PropertyRow, type PropertyAnimationState } from './components/PropertyRow.js';
import type { BrowserKeyValueStore } from '@joy-media/project-persistence';
import './library-panels.css';
import './TransitionsPanel.css';

const SHADER_CATALOG = listTransitionShaders();

export const TRANSITION_DURATION_OPTIONS: readonly AccessibleSelectOption<string>[] = Object.freeze(
  [
    Object.freeze({ value: '300000', label: '0.3s' }),
    Object.freeze({ value: '500000', label: '0.5s' }),
    Object.freeze({ value: '800000', label: '0.8s' }),
    Object.freeze({ value: '1000000', label: '1.0s' }),
    Object.freeze({ value: '1500000', label: '1.5s' }),
  ],
);

export const DEFAULT_TRANSITION_DURATION_US = 500_000;

interface TransitionsPanelProps {
  readonly project: JoyProjectV1;
  readonly timelineProject: SpikeProject;
  readonly selectedClipIds: readonly string[];
  readonly onAddTransition: (transition: Omit<TransitionV1, 'id'>) => void;
  readonly onRemoveTransition: (transitionId: string) => void;
  readonly onUpdateTransition: (transitionId: string, updates: Partial<TransitionV1>) => void;
  readonly playheadUs?: number;
  readonly onDispatch?: (transaction: VisualObjectTransaction) => void;
  readonly showToast: (message: string, kind: 'info' | 'success' | 'error') => void;
  /** Root writer-gated adapter; omitted only for non-persistent isolated renders. */
  readonly storage?: BrowserKeyValueStore;
  /** 2C-02: Suppress duplicate inline SelectedTransitionInspector when contextual Cut Inspector is active. */
  readonly delegateInspectorEditing?: boolean;
  /** 2C-02: Route active cut transition editing to the right-hand Inspector. */
  readonly onOpenTransitionInspector?: (transitionId: string) => void;
}

function transitionBinding(transitionId: string, propertyId: string): PropertyBindingV2 {
  return {
    ownerKind: 'transition',
    ownerId: transitionId,
    propertyId,
    timeDomain: 'transition-local',
  };
}

function TransitionUniformRow({
  transition,
  propertyId,
  defaultValue,
  project,
  transitionTimeUs,
  onUpdateTransition,
  onDispatch,
}: {
  readonly transition: TransitionV1;
  readonly propertyId: string;
  readonly defaultValue: number;
  readonly project: JoyProjectV1;
  readonly transitionTimeUs: number;
  readonly onUpdateTransition: (transitionId: string, updates: Partial<TransitionV1>) => void;
  readonly onDispatch: ((transaction: VisualObjectTransaction) => void) | undefined;
}) {
  const binding = transitionBinding(transition.id, propertyId);
  const animation = project.propertyAnimations?.[canonicalBindingKey(binding)];
  const curve = animation?.value.kind === 'scalar' ? animation.value.curve : undefined;
  const staticValue = transition.params?.[propertyId] ?? defaultValue;
  const resolvedValue = curve === undefined ? staticValue : sampleCurve(curve, transitionTimeUs);
  const [previewValue, setPreviewValue] = useState(resolvedValue);
  useEffect(() => setPreviewValue(resolvedValue), [resolvedValue]);
  const keyed = curve?.keyframes.some((key) => key.timeUs === transitionTimeUs) === true;
  const animationState: PropertyAnimationState = keyed
    ? 'keyed'
    : curve === undefined
      ? 'none'
      : 'between';

  const commitValue = (next: number) => {
    if (!Number.isFinite(next)) return;
    if (curve !== undefined && onDispatch !== undefined) {
      onDispatch({
        label: `Set transition ${propertyId} keyframe`,
        commands: [
          {
            type: 'propertyAnimation.setKey',
            payload: {
              binding,
              key: {
                kind: 'scalar',
                keyframe: { timeUs: transitionTimeUs, value: next, interpolation: 'linear' },
              },
            },
          },
        ],
      });
      return;
    }
    const params = { ...(transition.params ?? {}), [propertyId]: next };
    onUpdateTransition(transition.id, { params });
  };
  const adapter = useTransientPropertyControl(
    {
      read: () => previewValue,
      preview: setPreviewValue,
      restore: setPreviewValue,
      commit: ({ next }) => commitValue(next),
    },
    `Set transition ${propertyId}`,
  );

  const toggleAnimation = () => {
    if (onDispatch === undefined) return;
    onDispatch({
      label: `${keyed ? 'Remove' : 'Add'} transition ${propertyId} keyframe`,
      commands: [
        keyed
          ? {
              type: 'propertyAnimation.removeKey',
              payload: { binding, timeUs: transitionTimeUs },
            }
          : curve === undefined
            ? {
                type: 'propertyAnimation.replace',
                payload: {
                  binding,
                  value: {
                    kind: 'scalar',
                    curve: {
                      keyframes: [
                        { timeUs: transitionTimeUs, value: previewValue, interpolation: 'linear' },
                      ],
                    },
                  },
                },
              }
            : {
                type: 'propertyAnimation.setKey',
                payload: {
                  binding,
                  key: {
                    kind: 'scalar',
                    keyframe: {
                      timeUs: transitionTimeUs,
                      value: previewValue,
                      interpolation: 'linear',
                    },
                  },
                },
              },
      ],
    });
  };

  return (
    <PropertyRow
      label={propertyId}
      controlId={`transition-${transition.id}-${propertyId}`}
      value={previewValue.toFixed(3)}
      onReset={() => {
        setPreviewValue(defaultValue);
        commitValue(defaultValue);
      }}
      {...(onDispatch === undefined ? {} : { onToggleAnimation: toggleAnimation })}
      animationState={animationState}
    >
      <NumericPropertyControl
        id={`transition-${transition.id}-${propertyId}`}
        value={previewValue}
        adapter={adapter}
        ariaLabel={propertyId}
        step={0.01}
      />
    </PropertyRow>
  );
}

function SelectedTransitionInspector({
  transition,
  project,
  transitionTimeUs,
  onUpdateTransition,
  onDispatch,
}: {
  readonly transition: TransitionV1;
  readonly project: JoyProjectV1;
  readonly transitionTimeUs: number;
  readonly onUpdateTransition: (transitionId: string, updates: Partial<TransitionV1>) => void;
  readonly onDispatch: ((transaction: VisualObjectTransaction) => void) | undefined;
}) {
  const params = mergeTransitionParams(transition.type, transition.params);
  const descriptors = listTransitionUniformDescriptors(transition.type).filter(
    (descriptor) => descriptor.animatable && descriptor.type === 'float',
  );
  return (
    <section className="transitions-subsection" aria-label="Selected transition inspector">
      <h4 className="panel-section-title" style={{ marginBottom: 'var(--space-1)' }}>
        Selected transition
      </h4>
      <p className="monitor-meta" dir="ltr">
        {transition.type} · {(transition.durationUs / 1_000_000).toFixed(2)}s · {descriptors.length}{' '}
        animated uniform{descriptors.length === 1 ? '' : 's'}
      </p>
      {descriptors.length === 0 ? (
        <p className="empty-hint">This transition has no animatable float uniforms.</p>
      ) : (
        descriptors.map((descriptor) => {
          const defaultValue = params[descriptor.propertyId];
          if (typeof defaultValue !== 'number') return null;
          return (
            <TransitionUniformRow
              key={descriptor.propertyId}
              transition={transition}
              propertyId={descriptor.propertyId}
              defaultValue={defaultValue}
              project={project}
              transitionTimeUs={transitionTimeUs}
              onUpdateTransition={onUpdateTransition}
              onDispatch={onDispatch}
            />
          );
        })
      )}
    </section>
  );
}

function transitionCategoryIcon(categoryId: TransitionCategoryId) {
  switch (categoryId) {
    case 'basic-fades':
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          aria-hidden="true"
        >
          <rect x="2.2" y="3.5" width="7.2" height="9" rx="1.2" />
          <rect x="6.6" y="3.5" width="7.2" height="9" rx="1.2" opacity="0.55" />
        </svg>
      );
    case 'wipes':
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.3" />
          <path d="M8 3.2v9.6M10.2 8h2M11.3 6.8 12.5 8l-1.2 1.2" />
        </svg>
      );
    case 'slides-pushes':
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M2.5 6h9.5m0 0-2.4-2.2M12 6l-2.4 2.2M13.5 10.5H4m0 0 2.4-2.2M4 10.5l2.4 2.2" />
        </svg>
      );
    case 'zooms-spins':
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12.8 8A4.8 4.8 0 1 1 11.4 4.6" />
          <path d="M11.8 2.4v2.6H9.2" />
          <circle cx="8" cy="8" r="1.4" />
        </svg>
      );
    case 'shapes-masks':
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          aria-hidden="true"
        >
          <circle cx="6.2" cy="7" r="3.4" />
          <path d="M10 6.4 13.4 10 10 13.6 6.6 10Z" />
        </svg>
      );
    case 'glitch-digital':
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M9.4 1.8 4.2 8.4h4l-1.6 5.8 5.2-6.6h-4l1.6-5.8Z" />
        </svg>
      );
    case 'light-glow':
      return (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="2.6" />
          <path d="M8 1.8v1.5M8 12.7v1.5M1.8 8h1.5M12.7 8h1.5M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1" />
        </svg>
      );
    case 'creative':
      return <EnhanceIcon />;
  }
}

function TransitionCard({
  entry,
  isActive,
  isFavorite,
  onAdd,
  onToggleFavorite,
}: {
  readonly entry: { readonly id: string; readonly label: string; readonly description?: string };
  readonly isActive: boolean;
  readonly isFavorite: boolean;
  readonly onAdd: () => void;
  readonly onToggleFavorite: () => void;
}) {
  const pointerOriginRef = useRef<{ readonly x: number; readonly y: number } | null>(null);
  return (
    <LibraryCard
      id={entry.id}
      name={entry.label}
      description={entry.description ?? entry.label}
      preview={(previewActive) => (
        <TransitionStripPreview
          transitionId={entry.id}
          label={entry.label}
          playing={previewActive}
        />
      )}
      isFavorite={isFavorite}
      onToggleFavorite={onToggleFavorite}
      onAdd={onAdd}
      hideActions={true}
      active={isActive}
      className="transition-card"
      title={`${entry.description === undefined ? entry.label : `${entry.label}: ${entry.description}`} — Click to apply or drag onto a cut.`}
      onPointerDown={(event) => {
        pointerOriginRef.current = { x: event.clientX, y: event.clientY };
        beginEditorPointerDrag(event.nativeEvent, event.currentTarget, {
          kind: 'transition',
          transitionId: entry.id,
        });
      }}
      onClick={(event) => {
        const origin = pointerOriginRef.current;
        pointerOriginRef.current = null;
        if (origin !== null && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 5) {
          return;
        }
        onAdd();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onAdd();
        }
      }}
    />
  );
}

export function TransitionsPanel({
  project,
  timelineProject,
  selectedClipIds,
  onAddTransition,
  onRemoveTransition,
  onUpdateTransition,
  playheadUs = 0,
  onDispatch,
  showToast,
  storage,
  delegateInspectorEditing = false,
  onOpenTransitionInspector,
}: TransitionsPanelProps) {
  const rootComp = timelineProject.compositions[timelineProject.rootCompositionId];
  const viewportId = useId();
  const [pendingType, setPendingType] = useState('gl:fade');
  const [defaultDurationUs, setDefaultDurationUs] = useState(DEFAULT_TRANSITION_DURATION_US);
  const [storedFavorites, setFavorites] = useState<Set<string>>(() =>
    storage === undefined ? new Set() : readTransitionFavorites(storage),
  );
  // Favourites saved before T-V08 may name a removed id (`dissolve`, `wipe`, `slide`).
  const favorites = useMemo(
    () => new Set([...storedFavorites].map(resolveTransitionShaderId)),
    [storedFavorites],
  );
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<TransitionCategoryId | 'all' | 'favorites'>('all');

  // Dockview may render a cached panel before its writer-gated provider is
  // attached. Hydrate only when that adapter exists; do not use raw storage
  // during the transition.
  useEffect(() => {
    if (storage !== undefined) setFavorites(readTransitionFavorites(storage));
  }, [storage]);

  const toggleFavorite = useCallback(
    (id: string) => {
      if (storage === undefined) return;
      try {
        setFavorites(toggleTransitionFavorite(storage, favorites, id));
      } catch {
        showToast('Could not save transition favorites in this browser.', 'error');
      }
    },
    [favorites, showToast, storage],
  );

  const availableJunctions = useMemo(() => {
    if (!rootComp || selectedClipIds.length === 0) return [];

    const junctions: {
      trackId: string;
      trackName: string;
      leftClipId: string;
      rightClipId: string;
    }[] = [];

    for (const track of rootComp.tracks) {
      if (track.kind !== 'video') continue;
      const sortedClips = [...track.clips].sort((a, b) => a.startUs - b.startUs);
      for (let i = 0; i < sortedClips.length - 1; i++) {
        const left = sortedClips[i];
        const right = sortedClips[i + 1];
        if (!left || !right) continue;
        // "Junction" = two clips that overlap or touch, with a small tolerance
        // so clips left a few ms apart by rounding/splits still count. Matches
        // the drag-to-timeline tolerance so click-add and drag agree.
        const gapUs = right.startUs - (left.startUs + left.durationUs);
        if (gapUs <= 1_000) {
          const selected = new Set(selectedClipIds);
          const isRelevant =
            selected.size === 1
              ? selected.has(left.id) || selected.has(right.id)
              : selected.has(left.id) && selected.has(right.id);
          if (!isRelevant) continue;
          junctions.push({
            trackId: track.id,
            trackName: track.id,
            leftClipId: left.id,
            rightClipId: right.id,
          });
        }
      }
    }
    return junctions;
  }, [rootComp, selectedClipIds]);

  const selectedJunction = availableJunctions[0] ?? null;
  const selectedTransition = transitionAtJunction(project.transitions ?? [], selectedJunction);
  const incoming =
    selectedTransition === undefined
      ? undefined
      : rootComp?.tracks
          .find((track) => track.id === selectedTransition.trackId)
          ?.clips.find((clip) => clip.id === selectedTransition.rightClipId);
  const selectedTransitionTimeUs =
    selectedTransition === undefined || incoming === undefined
      ? 0
      : resolvePropertyAnimationTime('transition-local', {
          compositionTimeUs: playheadUs,
          transition: transitionLocalTimeRange(incoming.startUs, selectedTransition.durationUs),
        }).timeUs;
  const selectedShaderId =
    selectedTransition === undefined
      ? undefined
      : resolveTransitionShaderId(selectedTransition.type);

  const handleAddTransition = useCallback(
    (type: string) => {
      if (!selectedJunction) {
        // Diagnostic: tell the user exactly why no junction is available.
        if (selectedClipIds.length < 2) {
          showToast('Select two adjacent clips on one video track to add a transition.', 'info');
        } else {
          showToast(
            'The selected clips are not adjacent on one video track. Drag a transition card to the gap or boundary between two clips on the timeline.',
            'info',
          );
        }
        return;
      }
      const targetTrack = rootComp?.tracks.find((track) => track.id === selectedJunction.trackId);
      if ((targetTrack as { readonly locked?: boolean } | undefined)?.locked === true) {
        showToast('Unlock the track to add or replace a transition.', 'info');
        return;
      }
      const entry = SHADER_CATALOG.find((item) => item.id === type);
      const params: Record<string, number> = {};
      if (entry !== undefined) {
        for (const [key, value] of Object.entries(entry.defaultParams)) {
          if (typeof value === 'number') params[key] = value;
        }
      }
      if (selectedTransition === undefined) {
        onAddTransition({
          trackId: selectedJunction.trackId,
          leftClipId: selectedJunction.leftClipId,
          rightClipId: selectedJunction.rightClipId,
          type,
          durationUs: defaultDurationUs,
          ...(Object.keys(params).length > 0 ? { params } : {}),
        });
        showToast(`Added ${entry?.label ?? type}`, 'success');
      } else {
        onUpdateTransition(selectedTransition.id, {
          type,
          ...(Object.keys(params).length > 0 ? { params } : { params: {} }),
        });
        showToast(`Replaced with ${entry?.label ?? type}`, 'success');
      }
      setPendingType(type);
      onOpenTransitionInspector?.(selectedTransition?.id ?? 'pending');
    },
    [
      defaultDurationUs,
      rootComp,
      selectedJunction,
      selectedTransition,
      selectedClipIds,
      onAddTransition,
      onUpdateTransition,
      onOpenTransitionInspector,
      showToast,
    ],
  );

  const q = query.trim().toLowerCase();
  const catalog = SHADER_CATALOG.filter(
    (entry) =>
      (category === 'all' || category === 'favorites' || q !== '' || entry.category === category) &&
      (category !== 'favorites' || favorites.has(entry.id)) &&
      (q === '' ||
        entry.label.toLowerCase().includes(q) ||
        entry.id.toLowerCase().includes(q) ||
        entry.description.toLowerCase().includes(q)),
  );
  // The labelled category rail (T-V08): the grid below is grouped under the same labels.
  const catalogGroups = TRANSITION_CATEGORIES.map((item) => ({
    ...item,
    entries: catalog.filter((entry) => entry.category === item.id),
  })).filter((group) => group.entries.length > 0);

  const railItems = useMemo<readonly LibraryRailItem[]>(
    () => [
      { id: 'all', label: 'All', icon: <LibraryIcon />, count: SHADER_CATALOG.length },
      { id: 'favorites', label: 'Favorites', icon: <StarIcon />, count: favorites.size },
      ...TRANSITION_CATEGORIES.map((item) => ({
        id: item.id,
        label: item.label,
        icon: transitionCategoryIcon(item.id),
        count: SHADER_CATALOG.filter((entry) => entry.category === item.id).length,
      })),
    ],
    [favorites.size],
  );

  return (
    <div
      className="joy-panel-root joy-single-scroll-host transitions-panel library-panel"
      data-testid="enhance-transitions-panel"
      data-delegate-inspector={delegateInspectorEditing ? 'true' : 'false'}
      data-default-duration-us={defaultDurationUs}
    >
      <div className="transitions-header">
        <PanelToolbar
          className="transitions-toolbar"
          actions={
            <>
              <AccessibleSelect<string>
                value={String(defaultDurationUs)}
                options={TRANSITION_DURATION_OPTIONS}
                ariaLabel="Default transition duration"
                className="transitions-duration-select"
                onChange={(value) => {
                  const parsed = Number(value);
                  if (Number.isSafeInteger(parsed) && parsed > 0) setDefaultDurationUs(parsed);
                }}
              />
              {selectedTransition !== undefined && (
                <button
                  type="button"
                  className="transitions-toolbar-btn"
                  aria-label="Remove selected transition"
                  title="Remove transition"
                  data-transition-id={selectedTransition.id}
                  onClick={() => {
                    onRemoveTransition(selectedTransition.id);
                    showToast('Transition removed', 'info');
                  }}
                >
                  <CloseIcon />
                </button>
              )}
            </>
          }
        >
          <input
            type="search"
            role="searchbox"
            className="transitions-search-input"
            value={query}
            placeholder="Search transitions…"
            aria-label="Search transitions"
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        </PanelToolbar>
      </div>
      <div className="library-browser transitions-browser">
        <LibraryRail
          label="Transition categories"
          panelId={viewportId}
          selectedId={category}
          onSelect={(id) => setCategory(id as TransitionCategoryId | 'all' | 'favorites')}
          items={railItems}
        />
        <div
          className="joy-single-scroll-viewport library-browser-main transition-category-groups"
          {...libraryTabPanelProps(viewportId, category)}
        >
          {catalogGroups.length === 0 && <p className="empty-hint">No transitions match.</p>}
          {catalogGroups.map((group) => (
            <section
              key={group.id}
              className="transition-category-section"
              data-transition-category={group.id}
              aria-label={group.label}
            >
              <h5 className="transition-category-heading">{group.label}</h5>
              <div className="transition-type-picker library-card-grid">
                {group.entries.map((entry) => (
                  <TransitionCard
                    key={entry.id}
                    entry={entry}
                    isActive={
                      selectedShaderId === entry.id ||
                      (selectedTransition === undefined && pendingType === entry.id)
                    }
                    isFavorite={favorites.has(entry.id)}
                    onAdd={() => handleAddTransition(entry.id)}
                    onToggleFavorite={() => toggleFavorite(entry.id)}
                  />
                ))}
              </div>
            </section>
          ))}
          {selectedTransition !== undefined && !delegateInspectorEditing && (
            <SelectedTransitionInspector
              transition={selectedTransition}
              project={project}
              transitionTimeUs={selectedTransitionTimeUs}
              onUpdateTransition={onUpdateTransition}
              onDispatch={onDispatch}
            />
          )}
        </div>
      </div>
    </div>
  );
}
