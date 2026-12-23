/**
 * Motion panel: redesigned with a library-first approach.
 * Includes:
 *  - Library view with search, filter, categories, favorites
 *  - Built-in, user-created, recent sections
 *  - + button to create new motions in Motion Studio
 *  - Existing presets/keyframe/spatial subtabs preserved beneath
 */

import {
  useEffect,
  useRef,
  useState,
  useMemo,
  useCallback,
  useContext,
  type MutableRefObject,
  type CSSProperties,
  type ComponentType,
} from 'react';
import type {
  AnimationCurveV1,
  AnimatablePropertyV1,
  JoyProjectV1,
  VisualObjectV1,
} from '@joy-media/project-schema';
import { ANIMATABLE_PROPERTIES } from '@joy-media/project-schema';
import {
  isVisualTransformAnimationProperty,
  resolveVisualTransformAnimation,
  type ResolvedVisualTransformAnimation,
  type VisualObjectTransaction,
  type VisualTransformAnimationProperty,
} from '@joy-media/property-system';
import {
  JOY_MOTION_PRESETS,
  parentChain,
  sampleCurve,
  MotionRegistry,
  registerBuiltinMotions,
  type MotionDescriptor,
} from '@joy-media/motion-core';
import type { SetSpatialPathCommand } from '@joy-media/motion-core';
import {
  createScenePreviewHost,
  defaultVariablesForScene,
  type ScenePreviewHost,
} from '@joy-media/html-scene-runtime/browser';
import {
  FIRST_PARTY_SCENES,
  findFirstPartyScene,
  type FirstPartySceneId,
  type FirstPartyScenePackage,
} from '@joy-media/html-scene-runtime/first-party';
import {
  CheckIcon,
  CloseIcon,
  InfoIcon,
  LibraryIcon,
  MotionPathIcon,
  PlusIcon,
  SaveIcon,
  ScenesIcon,
  SpatialIcon,
  StarIcon,
  StarFilledIcon,
} from './icons.js';
import { GraphEditor } from './GraphEditor.js';
import { focusCoverTransform, getFirstPartySceneThumbUrl } from './html-scene-thumbs.js';
import { EditorPanelContext } from './editor-panel-context.js';
import {
  currentVisualObjectEditProject,
  visualObjectEditBlockReason,
} from './visual-object-edit-scope.js';
import { JOY_COLORS } from './theme.js';
import { PanelShell } from './PanelShell.js';
import { objectDisplayLabel, objectDisplayLabels } from './object-display-label.js';
import type { BrowserKeyValueStore } from '@joy-media/project-persistence';
import {
  buildClearMotionTransaction,
  buildMotionPresetTransaction,
  classifyMotionPresetPhase,
  MOTION_CATEGORY_TABS,
  MOTION_DURATION_OPTIONS,
  MOTION_PRESET_DRAG_MIME,
  type MotionCategoryTabId,
} from './enhance/motion-preset-authority.js';
import './MotionPanel.css';

interface MotionPanelProps {
  readonly object: VisualObjectV1 | undefined;
  readonly allObjects: Readonly<Record<string, VisualObjectV1>>;
  readonly compositionDurationUs: number;
  readonly playheadUs: number;
  readonly onSeek: (timeUs: number) => void;
  readonly onDispatch: (transaction: VisualObjectTransaction) => void;
  readonly selectedClipId?: string;
  readonly onAddHtmlSceneToSelection: (sceneId: FirstPartySceneId) => void;
}

const LANE_WIDTH = 280;
const PRESET_DURATION_US = 1_000_000;
const LIVE_TILE_W = 90;
const LIVE_TILE_H = 160;
const INFO_PREVIEW_W = 168;
const INFO_PREVIEW_H = 298;
const LIVE_LOOP_MS = 3_200;

type LiveProgressListener = (progress: number) => void;

/* ─── Global motion registry (singleton) ─── */

const motionRegistry = new MotionRegistry();
registerBuiltinMotions(motionRegistry);

/* ─── Favorites persistence (root writer-gated storage) ─── */

function loadFavorites(storage: BrowserKeyValueStore | undefined): Set<string> {
  if (storage === undefined) return new Set();
  try {
    const raw = storage.getItem('joy-media.motion-favorites');
    if (raw === null) return new Set();
    return new Set(JSON.parse(raw) as string[]);
  } catch {
    return new Set();
  }
}

function saveFavorites(storage: BrowserKeyValueStore | undefined, favorites: Set<string>): void {
  if (storage === undefined) return;
  storage.setItem('joy-media.motion-favorites', JSON.stringify([...favorites]));
}

/* ─── Categories ─── */

/* ─── Subtab model ─── */

type LibrarySubtab = 'library' | 'presets' | 'spatial' | 'html-scenes';

/** Stand-in bound by the Motion/Spatial tabs when nothing is selected (§3c). */
const IDLE_OBJECT: VisualObjectV1 = {
  id: '',
  kind: 'null',
  transform: {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  },
};

const LIBRARY_SUBTABS: readonly {
  readonly id: LibrarySubtab;
  readonly label: string;
  readonly icon: ComponentType;
}[] = [
  { id: 'library', label: 'Library', icon: LibraryIcon },
  { id: 'html-scenes', label: 'Scenes', icon: ScenesIcon },
  { id: 'presets', label: 'Presets', icon: StarIcon },
  { id: 'spatial', label: 'Spatial', icon: SpatialIcon },
];

/* ─── Motion Card ─── */

/**
 * Card preview per built-in motion: the `@keyframes` name in `app.css` plus its
 * timing function. Play forward so the direction of an exit stays unambiguous.
 */
const MOTION_CARD_PREVIEWS: Readonly<Record<string, readonly [string, string]>> = {
  'joy-fade-in': ['m-fade-in', 'ease-in'],
  'joy-fade-out': ['m-fade-out', 'ease-out'],
  'joy-pop-in': ['m-pop-in', 'ease-out'],
  'joy-pop-out': ['m-pop-out', 'ease-in'],
  'joy-zoom-in': ['m-zoom-in', 'ease-out'],
  'joy-zoom-out': ['m-zoom-out', 'ease-in'],
  'joy-punch-in': ['m-punch-in', 'cubic-bezier(0.2, 0.9, 0.25, 1)'],
  'joy-slide-up': ['m-slide-up', 'ease-out'],
  'joy-slide-down': ['m-slide-down', 'ease-out'],
  'joy-slide-in-left': ['m-slide-in-left', 'ease-out'],
  'joy-slide-in-right': ['m-slide-in-right', 'ease-out'],
  'joy-slide-out-up': ['m-slide-out-up', 'ease-in'],
  'joy-slide-out-left': ['m-slide-out-left', 'ease-in'],
  'joy-slide-out-right': ['m-slide-out-right', 'ease-in'],
  'joy-bounce-in': ['m-bounce-in', 'cubic-bezier(0.28, 0.84, 0.42, 1)'],
  'joy-bounce-out': ['m-bounce-out', 'cubic-bezier(0.6, 0.04, 0.98, 0.34)'],
  'joy-bounce-drop': ['m-bounce-drop', 'cubic-bezier(0.3, 0.8, 0.4, 1)'],
  'joy-rubber-band': ['m-rubber-band', 'ease-in-out'],
  'joy-spin-in': ['m-spin-in', 'ease-out'],
  'joy-spin-out': ['m-spin-out', 'ease-in'],
  'joy-swing-in': ['m-swing-in', 'ease-out'],
  'joy-roll-in': ['m-roll-in', 'ease-out'],
  'joy-roll-out': ['m-roll-out', 'ease-in'],
  'joy-arc-in': ['m-arc-in', 'ease-out'],
  'joy-flip-in-x': ['m-flip-in-x', 'ease-out'],
  'joy-flip-in-y': ['m-flip-in-y', 'ease-out'],
  'joy-flip-out-y': ['m-flip-out-y', 'ease-in'],
  'joy-depth-push-in': ['m-depth-push-in', 'ease-out'],
  'joy-depth-pull-out': ['m-depth-pull-out', 'ease-in'],
  'joy-fly-through-out': ['m-fly-through-out', 'cubic-bezier(0.5, 0, 0.9, 0.4)'],
};

function motionTrail(id: string): string {
  if (id.includes('bounce')) return 'M0 16 Q21 96 39 48 T69 47 Q77 58 99 32';
  if (id.includes('spin') || id.includes('roll'))
    return 'M7 68 C87 101 107 7 51 18 S15 81 59 64 Q74 56 74 40';
  if (id.includes('swing') || id.includes('arc')) return 'M3 31 Q54 107 97 25';
  if (id.includes('flip-in-x')) return 'M50 4 C93 4 93 71 50 71 S9 4 50 4';
  if (id.includes('flip')) return 'M5 43 C5 18 95 18 95 43 S5 68 5 43';
  if (id.includes('slide') && /up|down/.test(id)) return 'M50 2 V78';
  if (id.includes('slide')) return 'M2 42 H98';
  if (id.includes('rubber')) return 'M1 43 Q12 19 24 43 T48 43 T72 43 T99 43';
  if (/zoom|depth|punch|pop|fly/.test(id)) return 'M14 9 L86 75 M14 75 L86 9';
  return 'M4 64 Q40 64 79 16';
}

function previewAnimationValue(motion: MotionDescriptor, durationUs?: number): string | undefined {
  const preview = MOTION_CARD_PREVIEWS[motion.id];
  if (preview === undefined) return undefined;
  const [keyframes, easing] = preview;
  const ms = durationUs === undefined ? motion.durationMs : durationUs / 1000;
  // Avoid rapid flashing on the shortest overrides. Replay on the next hover.
  return `${keyframes} ${ms}ms ${easing} ${ms < 650 ? 1 : 'infinite'}`;
}

function MotionCard({
  motion,
  isFavorite,
  isActive,
  canApply,
  chosenDurationUs,
  onApply,
  onToggleFavorite,
}: {
  readonly motion: MotionDescriptor;
  readonly isFavorite: boolean;
  readonly isActive: boolean;
  readonly canApply: boolean;
  readonly chosenDurationUs?: number;
  readonly onApply: (motion: MotionDescriptor) => void;
  readonly onToggleFavorite: (id: string) => void;
}) {
  const [previewActive, setPreviewActive] = useState(false);
  const animValue = previewAnimationValue(motion, chosenDurationUs);
  const phase = classifyMotionPresetPhase(motion.id);
  const cardStyle =
    animValue === undefined
      ? undefined
      : ({ '--joy-motion-preview-anim': animValue } as CSSProperties);

  return (
    <div
      className={`motion-card is-quiet${isActive ? ' is-active' : ''}`}
      role="listitem"
      data-motion-id={motion.id}
      data-motion-phase={phase}
      data-active-preset={isActive ? 'true' : 'false'}
      data-preview-animating={previewActive ? 'true' : 'false'}
      style={cardStyle}
      onMouseEnter={() => setPreviewActive(true)}
      onMouseLeave={() => setPreviewActive(false)}
      onFocus={() => setPreviewActive(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setPreviewActive(false);
        }
      }}
    >
      <button
        type="button"
        className="motion-card-apply-surface"
        aria-label={`Apply ${motion.name}`}
        aria-pressed={isActive}
        title={canApply ? `Apply ${motion.name}` : `Select a clip to apply ${motion.name}`}
        draggable
        onDragStart={(event) => {
          event.dataTransfer.effectAllowed = 'copy';
          event.dataTransfer.setData(
            MOTION_PRESET_DRAG_MIME,
            JSON.stringify({
              presetId: motion.id,
              ...(chosenDurationUs === undefined ? {} : { durationUs: chosenDurationUs }),
            }),
          );
        }}
        onClick={() => onApply(motion)}
      >
        <div className="motion-card-preview" aria-hidden="true">
          <svg className="motion-card-trail" viewBox="0 0 100 80" fill="none" focusable="false">
            <path
              d={motionTrail(motion.id)}
              stroke="currentColor"
              strokeDasharray="2 4"
              strokeLinecap="round"
            />
          </svg>
          <div className="motion-card-live">
            <img
              src="/assets/motion-plane.webp"
              alt=""
              draggable={false}
              width="192"
              height="192"
            />
          </div>
          <span className="motion-card-duration">
            {((chosenDurationUs ?? motion.durationMs * 1000) / 1000000).toFixed(1)}s
          </span>
        </div>
        <div className="motion-card-body">
          <span className="motion-card-name" title={motion.name}>
            {motion.name}
          </span>
        </div>
      </button>
      <div className="motion-card-actions">
        <button
          type="button"
          className={`icon-button motion-fav-btn${isFavorite ? ' favored' : ''}`}
          aria-label={
            isFavorite ? `Remove ${motion.name} from favorites` : `Add ${motion.name} to favorites`
          }
          title={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
          onClick={() => onToggleFavorite(motion.id)}
        >
          {isFavorite ? <StarFilledIcon /> : <StarIcon />}
        </button>
      </div>
    </div>
  );
}

/* ─── Library Section ─── */

function MotionLibrarySection({
  motions,
  label,
  hideHeading = false,
  emptyMessage,
  favorites,
  activePresetIds,
  canApply,
  chosenDurationUs,
  onApply,
  onToggleFavorite,
}: {
  readonly motions: readonly MotionDescriptor[];
  readonly label: string;
  readonly hideHeading?: boolean;
  readonly emptyMessage: string;
  readonly favorites: Set<string>;
  readonly activePresetIds: ReadonlySet<string>;
  readonly canApply: boolean;
  readonly chosenDurationUs?: number;
  readonly onApply: (motion: MotionDescriptor) => void;
  readonly onToggleFavorite: (id: string) => void;
}) {
  if (motions.length === 0) {
    return (
      <section className="motion-library-section">
        {!hideHeading && <h4 className="motion-library-section-title">{label}</h4>}
        <p className="motion-library-empty">{emptyMessage}</p>
      </section>
    );
  }
  return (
    <section className="motion-library-section">
      {!hideHeading && <h4 className="motion-library-section-title">{label}</h4>}
      <div className="motion-library-grid" role="list" aria-label={label}>
        {motions.map((motion) => (
          <MotionCard
            key={motion.id}
            motion={motion}
            isFavorite={favorites.has(motion.id)}
            isActive={activePresetIds.has(motion.id)}
            canApply={canApply}
            {...(chosenDurationUs === undefined ? {} : { chosenDurationUs })}
            onApply={onApply}
            onToggleFavorite={onToggleFavorite}
          />
        ))}
      </div>
    </section>
  );
}

/* ─── Library tab ─── */

function LibraryTab({
  registry,
  favorites,
  activePresetIds,
  canApply,
  hasExistingMotion,
  category,
  onChangeCategory,
  durationChoice,
  onChangeDurationChoice,
  chosenDurationUs,
  onApply,
  onClearMotion,
  onToggleFavorite,
  favoritesOnly,
  query,
  feedback,
}: {
  readonly registry: MotionRegistry;
  readonly favorites: Set<string>;
  readonly activePresetIds: ReadonlySet<string>;
  readonly canApply: boolean;
  readonly hasExistingMotion: boolean;
  readonly category: MotionCategoryTabId;
  readonly onChangeCategory: (category: MotionCategoryTabId) => void;
  readonly durationChoice: string;
  readonly onChangeDurationChoice: (value: string) => void;
  readonly chosenDurationUs?: number;
  readonly onApply: (motion: MotionDescriptor) => void;
  readonly onClearMotion: () => void;
  readonly onToggleFavorite: (id: string) => void;
  readonly favoritesOnly: boolean;
  readonly query: string;
  readonly feedback?: string;
}) {
  const allMotions = useMemo(() => registry.getAll(), [registry]);
  const effectiveCategory: MotionCategoryTabId = favoritesOnly ? 'favorites' : category;

  const matching = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allMotions.filter((motion) => {
      if (effectiveCategory === 'favorites' && !favorites.has(motion.id)) return false;
      if (
        effectiveCategory !== 'all' &&
        effectiveCategory !== 'favorites' &&
        classifyMotionPresetPhase(motion.id) !== effectiveCategory
      ) {
        return false;
      }
      if (q === '') return true;
      return motion.name.toLowerCase().includes(q) || motion.id.toLowerCase().includes(q);
    });
  }, [allMotions, effectiveCategory, favorites, query]);

  return (
    <div className="motion-library" data-testid="enhance-motion-browser">
      <div className="motion-browser-bar">
        <div className="motion-category-strip" role="tablist" aria-label="Motion categories">
          {MOTION_CATEGORY_TABS.map((tab) => {
            const active = effectiveCategory === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                className={`motion-category-pill${active ? ' is-active' : ''}`}
                aria-selected={active}
                data-motion-category={tab.id}
                onClick={() => onChangeCategory(tab.id)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
        <div className="motion-duration-row">
          <label className="motion-duration-label" htmlFor="motion-preset-duration-select">
            Duration
            <select
              id="motion-preset-duration-select"
              className="motion-duration-select"
              aria-label="Motion preset duration"
              value={durationChoice}
              onChange={(event) => onChangeDurationChoice(event.currentTarget.value)}
            >
              {MOTION_DURATION_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="motion-clear-btn"
            aria-label="Clear motion"
            title="Clear motion keyframes from selected clip"
            disabled={!canApply || !hasExistingMotion}
            onClick={onClearMotion}
          >
            Clear
          </button>
        </div>
      </div>
      {feedback !== undefined && (
        <p className="motion-feedback-bar" role="status">
          {feedback}
        </p>
      )}
      <div className="motion-library-scroll">
        {matching.length === 0 ? (
          <p className="motion-library-empty">
            {effectiveCategory === 'favorites'
              ? 'No favorite motions yet.'
              : 'No motions available.'}
          </p>
        ) : (
          <MotionLibrarySection
            motions={matching}
            label="Motions"
            hideHeading={true}
            emptyMessage=""
            favorites={favorites}
            activePresetIds={activePresetIds}
            canApply={canApply}
            {...(chosenDurationUs === undefined ? {} : { chosenDurationUs })}
            onApply={onApply}
            onToggleFavorite={onToggleFavorite}
          />
        )}
      </div>
    </div>
  );
}

/* ─── Legacy HTML scenes tab (unchanged) ─── */

function HtmlSceneListThumb({
  sceneId,
  height = 64,
}: {
  readonly sceneId: string;
  readonly height?: number;
}) {
  const [url, setUrl] = useState<string | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    void getFirstPartySceneThumbUrl(sceneId, height).then((next) => {
      if (!cancelled) setUrl(next);
    });
    return () => {
      cancelled = true;
    };
  }, [sceneId, height]);
  const width = Math.max(1, Math.round((height * 9) / 16));
  if (url === undefined) {
    return (
      <span
        className="html-scene-thumb-placeholder html-scene-thumb-portrait"
        style={{ width, height }}
        aria-hidden="true"
      />
    );
  }
  return (
    <img
      className="html-scene-thumb-img html-scene-thumb-portrait"
      src={url}
      width={width}
      height={height}
      alt=""
      draggable={false}
    />
  );
}

function HtmlSceneLiveThumb({
  scene,
  listenersRef,
  tileW = LIVE_TILE_W,
  tileH = LIVE_TILE_H,
  instancePrefix = 'live-thumb',
  className = 'html-scene-live-thumb',
}: {
  readonly scene: FirstPartyScenePackage;
  readonly listenersRef: MutableRefObject<Set<LiveProgressListener>>;
  readonly tileW?: number;
  readonly tileH?: number;
  readonly instancePrefix?: string;
  readonly className?: string;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const mount = mountRef.current;
    const root = rootRef.current;
    if (mount === null || root === null) return;
    const listeners = listenersRef.current;
    let cancelled = false;
    const variables = defaultVariablesForScene(scene.id);
    const viewport = scene.manifest.viewport;
    const { scale, tx, ty } = focusCoverTransform(
      viewport.width,
      viewport.height,
      tileW,
      tileH,
      scene.previewFocus,
    );

    const host: ScenePreviewHost = createScenePreviewHost({
      instanceId: `${instancePrefix}-${scene.id}`,
      scene,
      parent: mount,
      placement: 'inline',
    });
    host.iframe.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    host.iframe.setAttribute('tabindex', '-1');
    host.iframe.setAttribute('aria-hidden', 'true');

    const onProgress: LiveProgressListener = (progress) => {
      if (cancelled) return;
      const durationUs = scene.manifest.durationUs;
      const timeUs = Math.max(0, Math.min(durationUs, Math.floor(progress * durationUs)));
      host.update(timeUs, variables);
      root.dataset.liveProgress = progress.toFixed(3);
    };

    void host.ready.then(
      () => {
        if (cancelled) return;
        listeners.add(onProgress);
        onProgress(0.12);
        setReady(true);
      },
      () => {
        // The effect cleanup destroys the host, which rejects `ready`. That is
        // an expected teardown, so swallow it here rather than let the derived
        // promise surface as an unhandled rejection.
      },
    );

    return () => {
      cancelled = true;
      listeners.delete(onProgress);
      host.destroy();
    };
  }, [scene, listenersRef, tileW, tileH, instancePrefix]);

  return (
    <div
      ref={rootRef}
      className={className}
      data-scene-id={scene.id}
      style={{ width: tileW, height: tileH }}
      aria-hidden="true"
    >
      <div ref={mountRef} className="html-scene-live-thumb-mount" />
      {!ready && <span className="html-scene-thumb-placeholder html-scene-thumb-portrait" />}
    </div>
  );
}

function HtmlSceneInfoPanel({ scene }: { readonly scene: FirstPartyScenePackage }) {
  const durationSec = (scene.manifest.durationUs / 1_000_000).toFixed(1);
  const { width, height } = scene.manifest.viewport;
  const focus = scene.previewFocus;
  return (
    <div className="html-scene-info-panel" role="dialog" aria-label={`${scene.name} scene data`}>
      <dl className="html-scene-info-dl">
        <div>
          <dt>Name</dt>
          <dd>{scene.name}</dd>
        </div>
        <div>
          <dt>Kind</dt>
          <dd>HTML scene</dd>
        </div>
        <div>
          <dt>Duration</dt>
          <dd dir="ltr">{durationSec}s</dd>
        </div>
        <div>
          <dt>Viewport</dt>
          <dd dir="ltr">
            {width} × {height}
          </dd>
        </div>
        <div>
          <dt>Preview focus</dt>
          <dd dir="ltr">
            x {focus.x.toFixed(2)} · y {focus.y.toFixed(2)} · w {focus.w.toFixed(2)} · h{' '}
            {focus.h.toFixed(2)}
          </dd>
        </div>
      </dl>
      <h4 className="html-scene-info-vars-title">Variables</h4>
      {Object.keys(scene.variableSchema).length === 0 ? (
        <p className="html-scene-info-empty">No variables.</p>
      ) : (
        <ul className="html-scene-info-vars">
          {Object.entries(scene.variableSchema).map(([key, def]) => (
            <li key={key}>
              <span className="html-scene-info-var-key" dir="ltr">
                {key}
              </span>
              <span className="html-scene-info-var-meta">
                {def.label ?? key} · {def.type} · default{' '}
                <code dir="ltr">{String(def.default)}</code>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ─── HTML Scenes Section ─── */

function HtmlSceneAddButton({
  scene,
  onAdd,
  canAdd,
  listenersRef,
  catalogLive,
  infoActive,
  onOpenInfo,
}: {
  readonly scene: FirstPartyScenePackage;
  readonly onAdd: (sceneId: FirstPartySceneId) => void;
  readonly canAdd: boolean;
  readonly listenersRef: MutableRefObject<Set<LiveProgressListener>>;
  readonly catalogLive: boolean;
  readonly infoActive: boolean;
  readonly onOpenInfo: () => void;
}) {
  return (
    <div className={infoActive ? 'html-scene-card info-active' : 'html-scene-card'}>
      <div className="html-scene-thumb" data-guide={scene.name} title={scene.name}>
        {catalogLive ? (
          <HtmlSceneLiveThumb scene={scene} listenersRef={listenersRef} />
        ) : (
          <HtmlSceneListThumb sceneId={scene.id} height={LIVE_TILE_H} />
        )}
        <span className="html-scene-thumb-label">{scene.name}</span>
      </div>
      <button
        type="button"
        className="icon-button html-scene-info-btn"
        data-guide="Scene data"
        aria-label={`Show data for ${scene.name}`}
        aria-expanded={infoActive}
        title={`Data · ${scene.name}`}
        onClick={onOpenInfo}
      >
        <InfoIcon />
      </button>
      <button
        type="button"
        className="icon-button html-scene-add-btn"
        data-guide={canAdd ? 'Add to selection' : 'Select a timeline clip'}
        aria-label={
          canAdd
            ? `Add ${scene.name} to selected clip`
            : `Select a timeline clip to add ${scene.name}`
        }
        title={canAdd ? `Add · ${scene.name}` : 'Select a timeline clip'}
        disabled={!canAdd}
        onClick={() => onAdd(scene.id)}
      >
        <PlusIcon />
      </button>
    </div>
  );
}

function resolveInfoScene(
  infoKey: string | undefined,
  allObjects: Readonly<Record<string, VisualObjectV1>>,
): FirstPartyScenePackage | undefined {
  if (infoKey === undefined) return undefined;
  if (infoKey.startsWith('inst:')) {
    const object = allObjects[infoKey.slice(5)];
    const packageId = object?.scenePackageId;
    return packageId !== undefined ? findFirstPartyScene(packageId) : undefined;
  }
  return findFirstPartyScene(infoKey);
}

function HtmlSceneInfoTab({
  scene,
  listenersRef,
  onClose,
}: {
  readonly scene: FirstPartyScenePackage;
  readonly listenersRef: MutableRefObject<Set<LiveProgressListener>>;
  readonly onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    closeRef.current?.focus();
  }, [scene.id]);
  return (
    <div
      className="html-scene-info-tab"
      role="dialog"
      aria-modal="true"
      aria-label={`${scene.name} scene info`}
    >
      <header className="html-scene-info-tab-bar">
        <span className="html-scene-info-tab-title">{scene.name}</span>
        <button
          ref={closeRef}
          type="button"
          className="icon-button"
          data-guide="Close"
          title="Close scene info"
          aria-label="Close scene info"
          onClick={onClose}
        >
          <CloseIcon />
        </button>
      </header>
      <div className="html-scene-info-tab-body">
        <div className="html-scene-info-tab-preview">
          <HtmlSceneLiveThumb
            scene={scene}
            listenersRef={listenersRef}
            tileW={INFO_PREVIEW_W}
            tileH={INFO_PREVIEW_H}
            instancePrefix="live-info"
            className="html-scene-live-thumb html-scene-info-live"
          />
        </div>
        <HtmlSceneInfoPanel scene={scene} />
      </div>
    </div>
  );
}

function HtmlScenesSection({
  allObjects,
  onDispatch,
  selectedClipId,
  onAddHtmlSceneToSelection,
}: {
  readonly allObjects: Readonly<Record<string, VisualObjectV1>>;
  readonly onDispatch: (transaction: VisualObjectTransaction) => void;
  readonly selectedClipId?: string;
  readonly onAddHtmlSceneToSelection: (sceneId: FirstPartySceneId) => void;
}) {
  const existing = Object.values(allObjects).filter((item) => item.kind === 'html-scene');
  const catalogListenersRef = useRef<Set<LiveProgressListener>>(new Set());
  const infoListenersRef = useRef<Set<LiveProgressListener>>(new Set());
  const [infoSceneId, setInfoSceneId] = useState<string | undefined>(undefined);
  const infoScene = resolveInfoScene(infoSceneId, allObjects);
  const catalogLive = infoScene === undefined;
  const canAdd = selectedClipId !== undefined;

  useEffect(() => {
    let raf = 0;
    let start: number | undefined;
    let lastEmit = 0;
    const MIN_FRAME_MS = 50;
    const tick = (now: number) => {
      if (document.visibilityState === 'visible') {
        if (start === undefined) start = now;
        if (now - lastEmit >= MIN_FRAME_MS) {
          lastEmit = now;
          const progress = ((now - start) % LIVE_LOOP_MS) / LIVE_LOOP_MS;
          const active =
            infoListenersRef.current.size > 0
              ? infoListenersRef.current
              : catalogListenersRef.current;
          for (const listener of active) listener(progress);
        }
      } else {
        start = undefined;
        lastEmit = 0;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    if (infoSceneId === undefined) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setInfoSceneId(undefined);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [infoSceneId]);

  const openInfo = (key: string) => {
    setInfoSceneId((current) => (current === key ? undefined : key));
  };

  return (
    <section
      className={
        infoScene !== undefined ? 'html-scenes-section info-tab-open' : 'html-scenes-section'
      }
    >
      <div className="html-scenes-layer" aria-hidden={infoScene !== undefined}>
        <h3 className="html-scenes-heading sr-only">HTML scenes</h3>
        <div className="html-scene-actions" role="list" aria-label="HTML scene catalog">
          {FIRST_PARTY_SCENES.map((scene) => (
            <div key={scene.id} role="listitem">
              <HtmlSceneAddButton
                scene={scene}
                onAdd={onAddHtmlSceneToSelection}
                canAdd={canAdd}
                listenersRef={catalogListenersRef}
                catalogLive={catalogLive}
                infoActive={infoScene?.id === scene.id}
                onOpenInfo={() => openInfo(scene.id)}
              />
            </div>
          ))}
        </div>
        {existing.length > 0 && (
          <ul className="html-scene-list">
            {existing.map((scene) => {
              const packageId = scene.scenePackageId ?? '';
              const pkg = findFirstPartyScene(packageId);
              // Names only: the scene's name, or "HTML scene" when its package is unknown.
              const label = pkg?.name ?? 'HTML scene';
              const removeName = pkg === undefined ? label : `HTML scene ${pkg.name}`;
              const listInfoActive = infoSceneId === `inst:${scene.id}`;
              return (
                <li key={scene.id} dir="ltr">
                  <HtmlSceneListThumb sceneId={packageId} height={56} />
                  <span className="html-scene-list-label">{label}</span>
                  {pkg !== undefined && (
                    <button
                      type="button"
                      className="icon-button"
                      data-guide="Scene data"
                      title={`Data · ${label}`}
                      aria-label={`Show data for ${label}`}
                      aria-expanded={listInfoActive}
                      onClick={() => openInfo(`inst:${scene.id}`)}
                    >
                      <InfoIcon />
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-button"
                    title={`Remove ${removeName}`}
                    aria-label={`Remove ${removeName}`}
                    onClick={() =>
                      onDispatch({
                        label: `Remove ${removeName}`,
                        commands: [{ type: 'htmlScene.remove', payload: { objectId: scene.id } }],
                      })
                    }
                  >
                    <CloseIcon />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {infoScene !== undefined && (
        <HtmlSceneInfoTab
          scene={infoScene}
          listenersRef={infoListenersRef}
          onClose={() => setInfoSceneId(undefined)}
        />
      )}
    </section>
  );
}

/* ─── Preset+Keyframe subtab content (restored from original) ─── */

function motionAnimationState(
  object: VisualObjectV1 | undefined,
  project: JoyProjectV1 | undefined,
) {
  const curves: Partial<Record<AnimatablePropertyV1, AnimationCurveV1>> = {};
  const transforms: Partial<
    Record<VisualTransformAnimationProperty, ResolvedVisualTransformAnimation>
  > = {};
  const errors: string[] = [];
  if (object !== undefined) {
    for (const channel of ANIMATABLE_PROPERTIES) {
      if (project !== undefined && isVisualTransformAnimationProperty(channel)) {
        try {
          const resolved = resolveVisualTransformAnimation(project, object.id, channel);
          transforms[channel] = resolved;
          if (resolved.curve !== undefined) curves[channel] = resolved.curve;
        } catch (error) {
          errors.push(
            error instanceof Error ? error.message : 'This animation could not be edited.',
          );
        }
      } else if (object.animations?.[channel] !== undefined) {
        curves[channel] = object.animations[channel];
      }
    }
  }
  return { curves, transforms, errors };
}

function SpatialPathPreview({
  xCurve,
  yCurve,
  duration,
  playheadUs,
}: {
  readonly xCurve: AnimationCurveV1 | undefined;
  readonly yCurve: AnimationCurveV1 | undefined;
  readonly duration: number;
  readonly playheadUs: number;
}) {
  if (xCurve === undefined || yCurve === undefined) {
    return (
      <section className="motion-spatial">
        <p className="empty-hint">Animate both X and Y to preview a 2D motion path.</p>
      </section>
    );
  }
  const samples = 48;
  const points: { x: number; y: number }[] = [];
  for (let i = 0; i <= samples; i += 1) {
    const t = (duration * i) / samples;
    points.push({ x: sampleCurve(xCurve, t), y: sampleCurve(yCurve, t) });
  }
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = maxX - minX || 1;
  const spanY = maxY - minY || 1;
  const w = 280;
  const h = 100;
  const px = (v: number) => ((v - minX) / spanX) * (w - 16) + 8;
  const py = (v: number) => h - 8 - ((v - minY) / spanY) * (h - 16);
  const d = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${px(p.x).toFixed(1)},${py(p.y).toFixed(1)}`)
    .join(' ');
  const now = { x: sampleCurve(xCurve, playheadUs), y: sampleCurve(yCurve, playheadUs) };
  return (
    <section className="motion-spatial">
      <svg viewBox={`0 0 ${w} ${h}`} width={w} height={h} role="img" aria-label="XY motion path">
        <path d={d} fill="none" stroke={JOY_COLORS.textSecondary} strokeWidth={1.5} />
        <circle cx={px(now.x)} cy={py(now.y)} r={4} fill={JOY_COLORS.accent} />
      </svg>
    </section>
  );
}

/* ─── Main export ─── */

export function MotionPanel({
  object,
  allObjects,
  compositionDurationUs,
  playheadUs,
  onSeek,
  onDispatch,
  selectedClipId,
  onAddHtmlSceneToSelection,
}: MotionPanelProps) {
  const editorContext = useContext(EditorPanelContext);
  const storage = editorContext?.storage;
  const project = editorContext?.visualProject;
  const ownerLockReason =
    object === undefined
      ? undefined
      : visualObjectEditBlockReason(editorContext, project, object.id);
  const [motionError, setMotionError] = useState<string | undefined>(undefined);
  const [motionFeedback, setMotionFeedback] = useState<string | undefined>(undefined);
  const [subtab, setSubtab] = useState<LibrarySubtab>('library');
  const [libraryCategory, setLibraryCategory] = useState<MotionCategoryTabId>('all');
  const [durationChoice, setDurationChoice] = useState<string>('natural');
  const [activePresetIds, setActivePresetIds] = useState<ReadonlySet<string>>(() => new Set());
  const [graphChannel, setGraphChannel] = useState<AnimatablePropertyV1 | undefined>(undefined);
  const [presetId, setPresetId] = useState<string>(JOY_MOTION_PRESETS[0]!.id);
  const [favorites, setFavorites] = useState<Set<string>>(() => loadFavorites(storage));
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  // Was `searchOpen` plus a ref, driving an input with no value/onChange — the
  // box rendered and filtered nothing. PanelShell owns the toggle now and this
  // is the query it feeds.
  const [query, setQuery] = useState('');

  const chosenDurationUs = useMemo(
    () => MOTION_DURATION_OPTIONS.find((option) => option.value === durationChoice)?.durationUs,
    [durationChoice],
  );

  useEffect(() => {
    setActivePresetIds(new Set());
    setMotionFeedback(undefined);
  }, [object?.id]);

  const animationGraphFocus = editorContext?.animationGraphFocus;

  // Like other docked panels, Motion can render once before the provider is
  // attached. Hydrate when a writer-gated adapter arrives rather than using
  // raw browser storage during that frame.
  useEffect(() => {
    if (storage !== undefined) setFavorites(loadFavorites(storage));
  }, [storage]);

  useEffect(() => {
    if (animationGraphFocus === undefined || object?.id !== animationGraphFocus.objectId) return;
    setSubtab('presets');
    setGraphChannel(animationGraphFocus.channel);
  }, [animationGraphFocus, object?.id]);

  const duration = Math.max(1, compositionDurationUs);
  const timeToX = (timeUs: number) =>
    (Math.min(duration, Math.max(0, timeUs)) / duration) * LANE_WIDTH;
  const animationState = useMemo(() => motionAnimationState(object, project), [object, project]);
  const channels = ANIMATABLE_PROPERTIES.filter(
    (channel) => animationState.curves[channel] !== undefined,
  );
  const activeGraph =
    object !== undefined && graphChannel !== undefined && channels.includes(graphChannel)
      ? graphChannel
      : channels[0];

  const toggleFavorite = useCallback(
    (id: string) => {
      setFavorites((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        saveFavorites(storage, next);
        return next;
      });
    },
    [storage],
  );

  const applyMotionPresetById = useCallback(
    (targetPresetId: string, naturalDurationMs?: number, mergeExisting = true) => {
      if (object === undefined) {
        setMotionFeedback('Select a visual clip to apply a motion preset.');
        return;
      }
      if (ownerLockReason !== undefined) {
        setMotionFeedback(ownerLockReason);
        setMotionError(ownerLockReason);
        return;
      }
      try {
        const latestProject = currentVisualObjectEditProject(editorContext, project, object.id);
        const latestObject = latestProject?.visualObjects[object.id] ?? object;
        const resolvedClipTiming = (() => {
          const tl = editorContext?.timelineProject;
          const candidateClipIds = new Set<string>();
          if (selectedClipId !== undefined) candidateClipIds.add(selectedClipId);
          const rawBindings = latestProject?.pluginData?.['joy.clipObjects'];
          if (
            rawBindings !== null &&
            typeof rawBindings === 'object' &&
            !Array.isArray(rawBindings)
          ) {
            for (const [cid, oid] of Object.entries(rawBindings as Record<string, unknown>)) {
              if (oid === latestObject.id) candidateClipIds.add(cid);
            }
          }
          for (const item of latestProject?.universalTimeline?.items ?? []) {
            if (
              candidateClipIds.has(item.id) ||
              (item.source.kind === 'object' && item.source.id === latestObject.id)
            ) {
              candidateClipIds.add(item.id);
            }
          }
          if (tl !== undefined) {
            for (const comp of Object.values(tl.compositions)) {
              for (const tr of comp.tracks) {
                for (const c of tr.clips) {
                  if (candidateClipIds.has(c.id)) {
                    return { startUs: c.startUs, durationUs: c.durationUs };
                  }
                }
              }
            }
          }
          for (const item of latestProject?.universalTimeline?.items ?? []) {
            if (candidateClipIds.has(item.id)) {
              return { startUs: item.startUs, durationUs: item.durationUs };
            }
          }
          if (latestProject !== undefined) {
            for (const comp of Object.values(latestProject.compositions)) {
              for (const tr of comp.tracks) {
                for (const c of tr.clips) {
                  if (candidateClipIds.has(c.id)) {
                    return { startUs: c.startUs, durationUs: c.durationUs };
                  }
                }
              }
            }
          }
          return undefined;
        })();
        const result = buildMotionPresetTransaction({
          project: latestProject,
          object: latestObject,
          presetId: targetPresetId,
          playheadUs,
          naturalDurationUs: (naturalDurationMs ?? 1000) * 1000,
          ...(chosenDurationUs === undefined ? {} : { chosenDurationUs }),
          ...(resolvedClipTiming === undefined
            ? {}
            : {
                clipStartUs: resolvedClipTiming.startUs,
                clipDurationUs: resolvedClipTiming.durationUs,
              }),
          compositionDurationUs: duration,
          mergeExisting,
          ...(ownerLockReason === undefined
            ? {}
            : { targetLocked: true, lockReason: ownerLockReason }),
        });
        if (!result.ok) {
          setMotionFeedback(result.message);
          setMotionError(result.message);
          return;
        }
        onDispatch(result.transaction);
        setActivePresetIds((prev) => {
          const next = new Set(prev);
          next.add(targetPresetId);
          return next;
        });
        setMotionFeedback(undefined);
        setMotionError(undefined);
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'This motion could not be applied.';
        setMotionFeedback(msg);
        setMotionError(msg);
      }
    },
    [
      chosenDurationUs,
      duration,
      editorContext,
      object,
      onDispatch,
      ownerLockReason,
      playheadUs,
      project,
      selectedClipId,
    ],
  );

  const applyPreset = () => {
    applyMotionPresetById(presetId, PRESET_DURATION_US / 1000, false);
  };

  const clearAllMotion = useCallback(() => {
    if (object === undefined) {
      setMotionFeedback('Select a visual clip to clear motion.');
      return;
    }
    try {
      const latestProject = currentVisualObjectEditProject(editorContext, project, object.id);
      const latestObject = latestProject?.visualObjects[object.id] ?? object;
      const result = buildClearMotionTransaction({
        project: latestProject,
        object: latestObject,
        ...(ownerLockReason === undefined
          ? {}
          : { targetLocked: true, lockReason: ownerLockReason }),
      });
      if (!result.ok) {
        setMotionFeedback(result.message);
        return;
      }
      onDispatch(result.transaction);
      setActivePresetIds(new Set());
      setMotionFeedback(undefined);
      setMotionError(undefined);
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Motion could not be cleared.';
      setMotionFeedback(msg);
      setMotionError(msg);
    }
  }, [editorContext, object, onDispatch, ownerLockReason, project]);

  const setParent = (parentId: string) => {
    if (object === undefined) return;
    try {
      currentVisualObjectEditProject(editorContext, project, object.id);
      onDispatch({
        label: 'Set parent',
        commands: [
          {
            type: 'object.setParent',
            payload: parentId === '' ? { objectId: object.id } : { objectId: object.id, parentId },
          },
        ],
      });
      setMotionError(undefined);
    } catch (error) {
      setMotionError(error instanceof Error ? error.message : String(error));
    }
  };

  const saveSpatialPath = () => {
    if (object === undefined || !canSaveSpatial) return;
    try {
      const latestProject = currentVisualObjectEditProject(editorContext, project, object.id);
      const latestObject = latestProject?.visualObjects[object.id] ?? object;
      const current = motionAnimationState(latestObject, latestProject);
      const xCurve = current.curves.x;
      const yCurve = current.curves.y;
      if (xCurve === undefined || yCurve === undefined) return;
      if (
        latestProject !== undefined &&
        (current.transforms.x?.source !== 'legacy' || current.transforms.y?.source !== 'legacy')
      ) {
        setMotionError('Spatial path conversion is unavailable for this animation.');
        return;
      }
      const samples = 48;
      const keyframes = [];
      for (let i = 0; i <= samples; i += 1) {
        const timeUs = Math.round((duration * i) / samples);
        const point = { x: sampleCurve(xCurve, timeUs), y: sampleCurve(yCurve, timeUs) };
        keyframes.push({ timeUs, point, interpolation: 'linear' as const });
      }
      const command: SetSpatialPathCommand = {
        type: 'object.setSpatialPath',
        payload: { objectId: object.id, spatialPath: { keyframes } },
      };
      onDispatch({ label: 'Save spatial path', commands: [command] });
      setMotionError(undefined);
    } catch (error) {
      setMotionError(error instanceof Error ? error.message : String(error));
    }
  };

  const parentCandidates =
    object === undefined
      ? []
      : Object.values(allObjects).filter(
          (candidate) =>
            candidate.id !== object.id &&
            !parentChain(candidate.id, allObjects).some((ancestor) => ancestor.id === object.id),
        );
  const hasSpatialCurves =
    animationState.curves.x !== undefined && animationState.curves.y !== undefined;
  // Saving a path still uses the legacy conversion. V2 position would keep
  // precedence over that path, so do not offer an ineffective conversion.
  const canSaveSpatial =
    object !== undefined &&
    hasSpatialCurves &&
    (project === undefined ||
      (animationState.transforms.x?.source === 'legacy' &&
        animationState.transforms.y?.source === 'legacy'));

  // 3c: Motion and Spatial need a selected visual clip. They keep their
  // controls on screen and disable them rather than swapping in a sentence.
  const needsSelection = subtab === 'presets' || subtab === 'spatial';
  const inactive = needsSelection && object === undefined;
  const target = object ?? IDLE_OBJECT;
  const objectLabels = objectDisplayLabels(Object.values(allObjects));
  const targetLabel = objectLabels.get(target.id) ?? objectDisplayLabel(target);

  return (
    <PanelShell
      title="Animate"
      icon={<MotionPathIcon />}
      className="motion-panel"
      search={{ value: query, onChange: setQuery, placeholder: 'Search motions…' }}
      actions={
        <button
          type="button"
          className="icon-button"
          aria-label={favoritesOnly ? 'Show all motions' : 'Show favorites only'}
          title={favoritesOnly ? 'Show all motions' : 'Show favorites only'}
          aria-pressed={favoritesOnly}
          onClick={() => setFavoritesOnly((v) => !v)}
        >
          {favoritesOnly ? <StarFilledIcon /> : <StarIcon />}
        </button>
      }
    >
      <div className="templates-content">
        <aside className="templates-sidebar" aria-label="Motion sections">
          <div className="templates-sidebar-tabs" role="tablist" aria-label="Motion sections">
            {LIBRARY_SUBTABS.map((item) => {
              const SubtabIcon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  className="templates-sidebar-tab"
                  aria-label={item.label}
                  title={item.label}
                  aria-selected={subtab === item.id}
                  onClick={() => setSubtab(item.id)}
                >
                  <span className="templates-sidebar-tab-svg" aria-hidden="true">
                    <SubtabIcon />
                  </span>
                </button>
              );
            })}
          </div>
        </aside>
        <div className="templates-main">
          {subtab === 'library' && (
            <LibraryTab
              registry={motionRegistry}
              favorites={favorites}
              activePresetIds={activePresetIds}
              canApply={object !== undefined && ownerLockReason === undefined}
              hasExistingMotion={channels.length > 0}
              category={libraryCategory}
              onChangeCategory={(next) => {
                setFavoritesOnly(next === 'favorites');
                setLibraryCategory(next);
              }}
              durationChoice={durationChoice}
              onChangeDurationChoice={setDurationChoice}
              {...(chosenDurationUs === undefined ? {} : { chosenDurationUs })}
              onApply={(motion) => applyMotionPresetById(motion.id, motion.durationMs)}
              onClearMotion={clearAllMotion}
              onToggleFavorite={toggleFavorite}
              favoritesOnly={favoritesOnly}
              query={query}
              {...(motionFeedback === undefined ? {} : { feedback: motionFeedback })}
            />
          )}

          {subtab === 'presets' && (
            <div className="motion-presets">
              <header className="motion-presets-target">
                <span className="motion-presets-target-label">Target</span>
                <p className="motion-object-id" title={inactive ? undefined : targetLabel}>
                  {inactive ? 'Select a clip' : targetLabel}
                </p>
              </header>
              <div className="motion-controls motion-presets-toolbar">
                <label className="motion-field">
                  Parent
                  <select
                    value={target.parentId ?? ''}
                    disabled={inactive || ownerLockReason !== undefined}
                    onChange={(event) => setParent(event.target.value)}
                  >
                    <option value="">(none)</option>
                    {parentCandidates.map((candidate) => (
                      <option key={candidate.id} value={candidate.id}>
                        {objectLabels.get(candidate.id) ?? objectDisplayLabel(candidate)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="motion-field motion-field-grow">
                  Preset
                  <select
                    value={presetId}
                    disabled={inactive}
                    onChange={(event) => setPresetId(event.target.value)}
                  >
                    {JOY_MOTION_PRESETS.map((preset) => (
                      <option key={preset.id} value={preset.id}>
                        {preset.name}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="field-action">
                  <span className="field-action-label">Apply</span>
                  <div className="field-action-row">
                    <button
                      type="button"
                      className="icon-button motion-preset-apply"
                      data-guide="Apply preset"
                      aria-label="Apply motion preset"
                      disabled={inactive || ownerLockReason !== undefined}
                      onClick={applyPreset}
                    >
                      <CheckIcon />
                    </button>
                  </div>
                </div>
              </div>
              {motionError !== undefined && (
                <p className="motion-empty" role="alert">
                  {motionError}
                </p>
              )}
              {animationState.errors.map((error, index) => (
                <p key={index} className="motion-empty" role="status">
                  {error}
                </p>
              ))}
              {ownerLockReason !== undefined && activeGraph === undefined && (
                <p className="motion-empty" role="status">
                  {ownerLockReason}
                </p>
              )}
              <section className="motion-presets-channels" aria-label="Animation channels">
                {channels.length === 0 ? (
                  <p className="motion-empty">
                    No keyframes yet; add them in Inspector or apply a preset above.
                  </p>
                ) : (
                  <div className="motion-lanes">
                    {channels.map((channel) => {
                      const curve = animationState.curves[channel]!;
                      return (
                        <div key={channel} className="motion-lane">
                          <button
                            type="button"
                            className={
                              activeGraph === channel
                                ? 'motion-lane-label active'
                                : 'motion-lane-label'
                            }
                            onClick={() => setGraphChannel(channel)}
                            title="Show this channel in the graph"
                          >
                            {channel}
                          </button>
                          <svg
                            className="motion-lane-track"
                            viewBox={`0 0 ${LANE_WIDTH} 16`}
                            width={LANE_WIDTH}
                            height={16}
                            role="img"
                            aria-label={`${channel} keyframes`}
                          >
                            <line
                              x1={0}
                              y1={8}
                              x2={LANE_WIDTH}
                              y2={8}
                              stroke={JOY_COLORS.border}
                              strokeWidth={1}
                            />
                            <line
                              x1={timeToX(playheadUs)}
                              y1={0}
                              x2={timeToX(playheadUs)}
                              y2={16}
                              stroke={JOY_COLORS.accent}
                              strokeWidth={1}
                            />
                            {curve.keyframes.map((kf) => (
                              <rect
                                key={kf.timeUs}
                                x={timeToX(kf.timeUs) - 4}
                                y={4}
                                width={8}
                                height={8}
                                transform={`rotate(45 ${timeToX(kf.timeUs)} 8)`}
                                fill={JOY_COLORS.textSecondary}
                                style={{ cursor: 'pointer' }}
                                onClick={() => onSeek(kf.timeUs)}
                              >
                                <title>{`${channel} @ ${(kf.timeUs / 1_000_000).toFixed(2)}s = ${kf.value}`}</title>
                              </rect>
                            ))}
                          </svg>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
              {activeGraph !== undefined && (
                <GraphEditor
                  object={target}
                  {...(project === undefined ? {} : { project })}
                  channel={activeGraph}
                  duration={duration}
                  playheadUs={playheadUs}
                  onSeek={onSeek}
                  onDispatch={onDispatch}
                />
              )}
            </div>
          )}

          {subtab === 'spatial' && (
            <>
              {ownerLockReason !== undefined && (
                <p className="motion-empty" role="status">
                  {ownerLockReason}
                </p>
              )}
              {motionError !== undefined && motionError !== ownerLockReason && (
                <p className="motion-empty" role="alert">
                  {motionError}
                </p>
              )}
              <div className="motion-spatial-actions">
                <button
                  type="button"
                  className="icon-button"
                  data-guide="Save spatial path"
                  aria-label="Save spatial path"
                  title="Save spatial path"
                  disabled={inactive || !canSaveSpatial || ownerLockReason !== undefined}
                  onClick={saveSpatialPath}
                >
                  <SaveIcon />
                </button>
              </div>
              {hasSpatialCurves && !canSaveSpatial && (
                <p className="motion-empty">
                  Spatial path conversion is unavailable for this animation. Edit its X and Y curves
                  in Motion.
                </p>
              )}
              <SpatialPathPreview
                xCurve={animationState.curves.x}
                yCurve={animationState.curves.y}
                duration={duration}
                playheadUs={playheadUs}
              />
            </>
          )}

          {subtab === 'html-scenes' && (
            <HtmlScenesSection
              allObjects={allObjects}
              onDispatch={onDispatch}
              {...(selectedClipId !== undefined ? { selectedClipId } : {})}
              onAddHtmlSceneToSelection={onAddHtmlSceneToSelection}
            />
          )}
        </div>
      </div>
    </PanelShell>
  );
}
