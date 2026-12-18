import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { createPortal } from 'react-dom';
import { MonitorViewIcon } from '../icons.js';
import { ProfileSettingsError } from '@joy-media/project-persistence';
import { usePopup } from '../popup-manager.js';
import { POPUP_IDS } from '../popup-ids.js';
import {
  loadEditorUiPreferences,
  updateMonitorViewPreferences,
  type UiPreferenceStorage,
} from '../ui-preferences.js';
import {
  MONITOR_BACKGROUNDS,
  MONITOR_PREVIEW_ASPECTS,
  DEFAULT_MONITOR_VIEW_OPTIONS,
  withMonitorBackground,
  withMonitorSwitch,
  withPreviewAspect,
  withoutUserGuides,
  type MonitorBackground,
  type MonitorPreviewAspect,
  type MonitorViewOptions,
  type MonitorViewSwitch,
} from './monitor-view-options.js';
import { previewQualityLabel, type PreviewQuality } from '../preview-quality.js';

/** The id of the View popover, for `aria-controls`. */
export const MONITOR_VIEW_POPOVER_ID = 'monitor-view-menu';

const SWITCH_LABELS: Readonly<Record<MonitorViewSwitch, string>> = {
  titleSafe: 'Title safe area (80 %)',
  actionSafe: 'Action safe area (90 %)',
  grid: 'Grid',
  centreMarks: 'Centre marks',
  rulers: 'Rulers and guides',
  canvasBorder: 'Canvas border',
  pixelGrid: 'Pixel grid (from 800 %)',
  showPerformanceStats: 'Frame rate and dropped frames',
};

const SAFE_SWITCHES: readonly MonitorViewSwitch[] = ['titleSafe', 'actionSafe'];
const GUIDE_SWITCHES: readonly MonitorViewSwitch[] = [
  'grid',
  'centreMarks',
  'rulers',
  'canvasBorder',
  'pixelGrid',
];

const BACKGROUND_LABELS: Readonly<Record<MonitorBackground, string>> = {
  checkerboard: 'Checkerboard',
  black: 'Black',
  grey: 'Grey',
};

const ASPECT_LABELS: Readonly<Record<MonitorPreviewAspect, string>> = {
  none: 'None',
  '9:16': '9:16',
  '1:1': '1:1',
  '4:5': '4:5',
  '16:9': '16:9',
};

/**
 * The View options as React state, saved per user. A change is written to the
 * UI preferences at once; if the browser storage refuses, the view still works
 * for this session.
 */
export function useMonitorViewOptions(
  storage: UiPreferenceStorage,
): [MonitorViewOptions, Dispatch<SetStateAction<MonitorViewOptions>>] {
  const [options, setOptionsState] = useState<MonitorViewOptions>(() => {
    try {
      return loadEditorUiPreferences(storage).monitorView!;
    } catch {
      return loadEditorUiPreferences({ getItem: () => null, setItem: () => undefined })
        .monitorView!;
    }
  });
  const latest = useRef(options);
  const baseline = useRef(options);
  const setOptions = useCallback<Dispatch<SetStateAction<MonitorViewOptions>>>(
    (update) => {
      const previous = latest.current;
      const requested = typeof update === 'function' ? update(previous) : update;
      let next = requested;
      try {
        const result = updateMonitorViewPreferences(storage, baseline.current, requested);
        next = result.options;
        baseline.current = result.baseline;
      } catch (error) {
        if (error instanceof ProfileSettingsError && error.code === 'PROFILE_STALE_REVISION') {
          // A real authority conflict must show the current persisted guides;
          // an unsuccessful session-only save must not look like that conflict.
          try {
            next = loadEditorUiPreferences(storage).monitorView!;
            baseline.current = next;
          } catch {
            next = previous;
          }
        } else {
          next = requested;
        }
      }
      latest.current = next;
      setOptionsState(next);
    },
    [storage],
  );
  return [options, setOptions];
}

const QUALITY_OPTIONS: readonly PreviewQuality[] = ['auto', 'full', 'half', 'quarter'];

export function describeMonitorViewNonDefaultState(
  options: MonitorViewOptions,
  previewQuality?: PreviewQuality,
  proxyPlayback?: boolean,
): readonly string[] {
  const active: string[] = [];
  if (options.titleSafe !== DEFAULT_MONITOR_VIEW_OPTIONS.titleSafe) active.push('Title safe');
  if (options.actionSafe !== DEFAULT_MONITOR_VIEW_OPTIONS.actionSafe) active.push('Action safe');
  if (options.grid !== DEFAULT_MONITOR_VIEW_OPTIONS.grid) active.push('Grid');
  if (options.centreMarks !== DEFAULT_MONITOR_VIEW_OPTIONS.centreMarks) active.push('Centre marks');
  if (options.rulers !== DEFAULT_MONITOR_VIEW_OPTIONS.rulers) active.push('Rulers');
  if (options.canvasBorder !== DEFAULT_MONITOR_VIEW_OPTIONS.canvasBorder)
    active.push('Canvas border');
  if (options.pixelGrid !== DEFAULT_MONITOR_VIEW_OPTIONS.pixelGrid) active.push('Pixel grid');
  if (options.showPerformanceStats !== DEFAULT_MONITOR_VIEW_OPTIONS.showPerformanceStats) {
    active.push('FPS');
  }
  if (options.background !== DEFAULT_MONITOR_VIEW_OPTIONS.background) {
    active.push(`${BACKGROUND_LABELS[options.background]} bg`);
  }
  if (options.previewAspect !== DEFAULT_MONITOR_VIEW_OPTIONS.previewAspect) {
    active.push(`${options.previewAspect} overlay`);
  }
  if (previewQuality !== undefined && previewQuality !== 'auto') {
    active.push(`${previewQualityLabel(previewQuality)} quality`);
  }
  if (proxyPlayback === true) active.push('Proxy');
  return active;
}

/** The "View" menu of the Monitor bar: switches, playback quality, background and preview overlay. */
export function MonitorViewMenu({
  options,
  onChange,
  previewQuality,
  onPreviewQualityChange,
  proxyPlayback,
}: {
  readonly options: MonitorViewOptions;
  readonly onChange: (next: MonitorViewOptions) => void;
  readonly previewQuality?: PreviewQuality;
  readonly onPreviewQualityChange?: (next: PreviewQuality) => void;
  readonly proxyPlayback?: boolean;
}) {
  const nonDefaultItems = describeMonitorViewNonDefaultState(
    options,
    previewQuality,
    proxyPlayback,
  );
  const isModified = nonDefaultItems.length > 0;
  const triggerTitle = isModified
    ? `View (${nonDefaultItems.join(', ')}): safe areas, grid, rulers, playback and preview overlay`
    : 'View: safe areas, grid, rulers, background and the preview overlay';
  // The View popup: outside click, Escape and one popup open at a time (OB-18).
  const menu = usePopup(POPUP_IDS.monitorView);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties>();
  const fullscreenHost = menu.open ? document.fullscreenElement : null;

  useLayoutEffect(() => {
    if (!menu.open) return;
    const trigger = triggerRef.current;
    if (trigger === null) return;
    const header = trigger.closest('.monitor-header-scale');
    const panel = trigger.closest('.monitor-panel');
    const anchor = header ?? panel;
    const updatePosition = () => {
      const bounds = trigger.getBoundingClientRect();
      const availableWidth = Math.max(0, window.innerWidth - 16);
      const width = Math.min(248, availableWidth);
      const left = Math.max(8, Math.min(bounds.right - width, window.innerWidth - width - 8));
      if (header !== null) {
        const below = Math.max(bounds.bottom, header.getBoundingClientRect().bottom) + 4;
        const top = Math.max(8, Math.min(below, window.innerHeight - 8));
        const availableHeight = Math.max(0, window.innerHeight - top - 8);
        setPopoverStyle({ left, top, width, maxHeight: `min(20rem, ${availableHeight}px)` });
        return;
      }
      const panelTop = Math.max(8, (panel?.getBoundingClientRect().top ?? 0) + 8);
      const availableHeight = Math.max(0, bounds.top - 4 - panelTop);
      setPopoverStyle({
        left,
        bottom: Math.max(8, window.innerHeight - bounds.top + 4),
        width,
        maxHeight: `min(20rem, ${availableHeight}px)`,
      });
    };
    updatePosition();
    // Move focus once; resizing or switching an option must not steal it.
    dialogRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({
      preventScroll: true,
    });
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updatePosition);
    observer?.observe(trigger);
    if (anchor !== null) observer?.observe(anchor);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [menu.open]);

  const renderSwitch = (key: MonitorViewSwitch) => {
    const on = options[key];
    return (
      <button
        key={key}
        type="button"
        role="switch"
        aria-checked={on}
        className="monitor-view-switch"
        title={`${SWITCH_LABELS[key]}: click to turn it ${on ? 'off' : 'on'}`}
        data-monitor-view-switch={key}
        onClick={() => onChange(withMonitorSwitch(options, key, !on))}
      >
        <span>{SWITCH_LABELS[key]}</span>
        <span className="monitor-view-state" aria-hidden="true">
          {on ? 'On' : 'Off'}
        </span>
      </button>
    );
  };
  return (
    <div className="monitor-view-root" ref={menu.rootRef}>
      <button
        type="button"
        className="monitor-transport-btn monitor-view-trigger"
        data-testid="monitor-view-trigger"
        ref={triggerRef}
        aria-label="View options for Program Monitor"
        aria-description={
          isModified ? `Active view options: ${nonDefaultItems.join(', ')}` : undefined
        }
        aria-haspopup="dialog"
        aria-expanded={menu.open}
        aria-controls={MONITOR_VIEW_POPOVER_ID}
        aria-pressed={menu.open}
        title={triggerTitle}
        data-view-modified={isModified ? 'true' : 'false'}
        data-guide={menu.open ? undefined : 'View'}
        data-popup-trigger={POPUP_IDS.monitorView}
        onClick={(event) => menu.toggle(event.currentTarget)}
      >
        <MonitorViewIcon />
        {isModified && <span className="monitor-view-indicator-dot" aria-hidden="true" />}
      </button>
      {menu.open &&
        createPortal(
          <div
            id={MONITOR_VIEW_POPOVER_ID}
            className="monitor-view-menu"
            ref={dialogRef}
            role="dialog"
            aria-label="Monitor view"
            dir="ltr"
            style={popoverStyle}
            data-popup-trigger={POPUP_IDS.monitorView}
            onKeyDown={(event) => {
              if (event.key !== 'Tab') return;
              const buttons = [
                ...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
              ];
              const first = buttons[0];
              const last = buttons.at(-1);
              if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last?.focus();
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first?.focus();
              }
            }}
          >
            <div className="monitor-view-group" role="group" aria-label="Safe areas">
              <span className="monitor-view-group-label">Safe areas</span>
              {SAFE_SWITCHES.map(renderSwitch)}
            </div>
            <div className="monitor-view-group" role="group" aria-label="Guides and marks">
              <span className="monitor-view-group-label">Guides and marks</span>
              {GUIDE_SWITCHES.map(renderSwitch)}
              <button
                type="button"
                className="monitor-view-clear"
                title="Remove every guide you placed on the Monitor (your project is not changed)"
                disabled={options.guides.length === 0}
                onClick={() => onChange(withoutUserGuides(options))}
              >
                Clear guides
              </button>
            </div>
            <div className="monitor-view-group" role="group" aria-label="Performance">
              <span className="monitor-view-group-label">Performance</span>
              {(['showPerformanceStats'] as const).map(renderSwitch)}
              {previewQuality !== undefined && onPreviewQualityChange !== undefined && (
                <div
                  className="monitor-view-quality-group"
                  role="radiogroup"
                  aria-label="Playback quality"
                >
                  {QUALITY_OPTIONS.map((quality) => (
                    <button
                      key={quality}
                      type="button"
                      role="radio"
                      aria-checked={previewQuality === quality}
                      className="monitor-view-choice"
                      title={`Playback quality: ${previewQualityLabel(quality)}`}
                      data-monitor-quality-option={quality}
                      onClick={() => onPreviewQualityChange(quality)}
                    >
                      {previewQualityLabel(quality)}
                    </button>
                  ))}
                </div>
              )}
              {proxyPlayback !== undefined && (
                <div
                  className="monitor-view-proxy-status"
                  data-proxy-active={proxyPlayback ? 'true' : 'false'}
                >
                  <span>Proxy playback</span>
                  <strong>{proxyPlayback ? 'On (Canvas)' : 'Off'}</strong>
                </div>
              )}
            </div>
            <div
              className="monitor-view-group monitor-view-backgrounds"
              role="radiogroup"
              aria-label="Background"
            >
              <span className="monitor-view-group-label">Background</span>
              {MONITOR_BACKGROUNDS.map((background) => (
                <button
                  key={background}
                  type="button"
                  role="radio"
                  aria-checked={options.background === background}
                  className="monitor-view-choice"
                  title={`Background: ${BACKGROUND_LABELS[background]}`}
                  aria-label={BACKGROUND_LABELS[background]}
                  data-monitor-background-option={background}
                  onClick={() => onChange(withMonitorBackground(options, background))}
                >
                  {background === 'checkerboard' ? 'Checker' : BACKGROUND_LABELS[background]}
                </button>
              ))}
            </div>
            <div
              className="monitor-view-group monitor-view-aspects"
              role="radiogroup"
              aria-label="Preview overlay (does not change your project)"
            >
              <span className="monitor-view-group-label">
                Preview overlay (does not change your project)
              </span>
              {MONITOR_PREVIEW_ASPECTS.map((aspect) => (
                <button
                  key={aspect}
                  type="button"
                  role="radio"
                  aria-checked={options.previewAspect === aspect}
                  className="monitor-view-choice"
                  title={`Preview aspect: ${ASPECT_LABELS[aspect]}`}
                  data-monitor-preview-aspect={aspect}
                  onClick={() => onChange(withPreviewAspect(options, aspect))}
                >
                  {ASPECT_LABELS[aspect]}
                </button>
              ))}
            </div>
          </div>,
          // A body portal escapes the dock. In fullscreen, only the fullscreen host can show it.
          fullscreenHost?.contains(triggerRef.current) && !fullscreenHost.contains(document.body)
            ? fullscreenHost
            : document.body,
        )}
    </div>
  );
}
