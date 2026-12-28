import {
  useContext,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type { ColorGradeV1, ColorGradeV2, JoyProjectV1 } from '@joy-media/project-schema';
import {
  canonicalBindingKey,
  colorCurveToSnapshot,
  colorLutReferenceIdentity,
  colorPropertyBinding,
  createIdentityColorGrade,
  encodeColorLutReference,
  findColorPropertyDescriptor,
  IDENTITY_COLOR_ADJUSTMENTS,
  IDENTITY_COLOR_WHEELS,
  IDENTITY_HSL_BANDS,
  isColorLutReferenceAvailable,
} from '@joy-media/project-schema';
import { PanelShell, type PanelTabSpec } from './PanelShell.js';
import { PropertyRow, type PropertyAnimationState } from './components/PropertyRow.js';
import { builtInLookUrl, ProjectLookThumbnail } from './LookThumbnail.js';
import { ColorWheels } from './ColorWheels.js';
import { ColorCurves } from './ColorCurves.js';
import { ColorHsl } from './ColorHsl.js';
import { ColorCompareButton } from './ColorCompareButton.js';
import { panelTabIconUrl } from './panel-tab-icons.js';
import {
  readMonitorPixels as readLiveMonitorPixels,
  type MonitorPixelReader,
} from './monitor-readback.js';
import type { VisualObjectTransaction } from '@joy-media/property-system';
import { CloseIcon, ImportMediaIcon, LayersIcon, RefreshIcon } from './icons.js';
import { EditorPanelContext } from './editor-panel-context.js';
import {
  computeHistogram,
  computeParadeColumns,
  computeVectorscopePoints,
  computeWaveformColumns,
  sampleScopePixels,
  scopeAxisLabels,
  scopeLabel,
  VECTORSCOPE_HUE_MARKS,
  vectorscopeOffset,
  type ScopeKind,
  type ScopePixels,
  type ScopeSample,
} from './color-scopes.js';
import {
  clampColorScopesWindowGeometry,
  DEFAULT_COLOR_SCOPES_WINDOW_GEOMETRY,
  fitColorScopesWindowGeometry,
  loadColorScopesWindowGeometry,
  sameColorScopesWindowGeometry,
  saveColorScopesWindowGeometry,
  type ColorScopesWindowGeometry,
  type ViewportSize,
} from './color-scopes-window.js';

export type { ScopePixels };
/** The HSL bands, under the name the panel's section tests use. */
export { ColorHsl as HslSection } from './ColorHsl.js';

type TabId = 'adjust' | 'wheels' | 'curves' | 'hsl' | 'looks' | 'scopes';
const TABS: readonly PanelTabSpec[] = [
  { id: 'adjust', label: 'Adjust' },
  { id: 'wheels', label: 'Wheels' },
  { id: 'curves', label: 'Curves' },
  { id: 'hsl', label: 'HSL' },
  { id: 'looks', label: 'Looks' },
  { id: 'scopes', label: 'Scopes' },
];

const ADJUST_RANGES = [
  ['temperature', 'Temperature', -1, 1, 0],
  ['tint', 'Tint', -1, 1, 0],
  ['exposure', 'Exposure', -4, 4, 0],
  ['contrast', 'Contrast', -1, 1, 0],
  ['pivot', 'Pivot', 0, 1, 0.5],
  ['highlights', 'Highlights', -1, 1, 0],
  ['shadows', 'Shadows', -1, 1, 0],
  ['whites', 'Whites', -1, 1, 0],
  ['blacks', 'Blacks', -1, 1, 0],
  ['saturation', 'Saturation', 0, 2, 1],
  ['vibrance', 'Vibrance', -1, 1, 0],
  ['hue', 'Hue', -180, 180, 0],
] as const;

interface ColorPanelProps {
  readonly title?: string;
  readonly embedded?: boolean;
  readonly project: JoyProjectV1;
  readonly onChange: (next: JoyProjectV1) => void;
  readonly onDispatch?: (transaction: VisualObjectTransaction) => void;
  readonly selectedClipId?: string;
  readonly selectedClipName?: string;
  readonly selectedClipStartUs?: number;
  readonly selectedClipDurationUs?: number;
  readonly playheadUs?: number;
  readonly readMonitorPixels?: MonitorPixelReader;
  readonly onCreateFilterLayer?: () => void;
}

export const DEFAULT_GRADE: ColorGradeV1 = {
  lift: 0,
  gamma: 1,
  gain: 1,
  saturation: 1,
  lutId: 'none',
};

export function readColorGrade(project: JoyProjectV1): ColorGradeV1 {
  const raw = project.colorGrade;
  return raw !== undefined && 'version' in raw
    ? DEFAULT_GRADE
    : { ...DEFAULT_GRADE, ...(raw ?? {}) };
}

function v2From(value: ColorGradeV1 | ColorGradeV2 | undefined): ColorGradeV2 {
  if (value !== undefined && 'version' in value) return value;
  const legacy = value ?? DEFAULT_GRADE;
  return {
    ...createIdentityColorGrade(),
    wheels: {
      ...IDENTITY_COLOR_WHEELS,
      lift: { ...IDENTITY_COLOR_WHEELS.lift, master: legacy.lift },
      gamma: { ...IDENTITY_COLOR_WHEELS.gamma, master: legacy.gamma - 1 },
      gain: { ...IDENTITY_COLOR_WHEELS.gain, master: legacy.gain - 1 },
    },
    adjust: { ...IDENTITY_COLOR_ADJUSTMENTS, saturation: legacy.saturation },
    lut: { builtIn: legacy.lutId === 'contrast' ? 'clean-contrast' : 'none', intensity: 1 },
  };
}

/** The size of the screen the floating window has to stay inside. */
function scopesWindowViewport(): ViewportSize | undefined {
  if (typeof window === 'undefined') return undefined;
  return { width: window.innerWidth, height: window.innerHeight };
}

export function ColorPanel({
  title = 'Color',
  embedded = false,
  project,
  onChange,
  onDispatch,
  selectedClipId,
  selectedClipName,
  selectedClipStartUs,
  selectedClipDurationUs,
  playheadUs = 0,
  readMonitorPixels,
  onCreateFilterLayer,
}: ColorPanelProps) {
  // App only passes selectedClipId after resolving a gradeable video clip from
  // the timeline project. The visual project intentionally has a different
  // composition graph, so validating against it would disable Clip mode.
  const clipAvailable = selectedClipId !== undefined;
  const [target, setTarget] = useState<'clip' | 'output'>(clipAvailable ? 'clip' : 'output');
  const prevClipAvailableRef = useRef(clipAvailable);
  useEffect(() => {
    const wasAvailable = prevClipAvailableRef.current;
    prevClipAvailableRef.current = clipAvailable;
    if (!wasAvailable && clipAvailable) {
      setTarget('clip');
    } else if (embedded && !clipAvailable) {
      setTarget('output');
    }
  }, [clipAvailable, embedded]);
  const [tab, setTab] = useState<TabId>('adjust');
  const editorContext = useContext(EditorPanelContext);
  const showToast = editorContext?.showToast;
  const [scopesWindowOpen, setScopesWindowOpen] = useState(false);
  const scopesButtonRef = useRef<HTMLButtonElement>(null);
  const scopesWindowWasOpen = useRef(false);
  const [scopesWindowGeometry, setScopesWindowGeometry] = useState<ColorScopesWindowGeometry>(
    () => {
      // A position remembered on a bigger screen is fitted back into this one,
      // so the window never comes back where it cannot be reached.
      const viewport = scopesWindowViewport();
      const stored = loadColorScopesWindowGeometry(editorContext?.storage, viewport);
      if (stored !== undefined) return stored;
      return viewport === undefined
        ? DEFAULT_COLOR_SCOPES_WINDOW_GEOMETRY
        : fitColorScopesWindowGeometry(DEFAULT_COLOR_SCOPES_WINDOW_GEOMETRY, viewport);
    },
  );
  const source =
    target === 'clip'
      ? clipAvailable && selectedClipId !== undefined
        ? project.clipColorGrades?.[selectedClipId]
        : undefined
      : project.colorGrade;
  const committed = v2From(source);
  const [draft, setDraft] = useState<ColorGradeV2>(committed);
  const lutOwner = useRef({
    project,
    session: editorContext?.session,
    target,
    selectedClipId,
    draftKey: JSON.stringify(draft),
  });
  lutOwner.current = {
    project,
    session: editorContext?.session,
    target,
    selectedClipId,
    draftKey: JSON.stringify(draft),
  };
  const lutPicker = useRef<typeof lutOwner.current | undefined>(undefined);
  const lutMounted = useRef(true);
  useEffect(() => {
    lutMounted.current = true;
    return () => {
      lutMounted.current = false;
    };
  }, [editorContext?.session]);
  const lutCurrent = (snapshot: typeof lutOwner.current) =>
    lutMounted.current &&
    lutOwner.current.project === snapshot.project &&
    lutOwner.current.session === snapshot.session &&
    lutOwner.current.target === snapshot.target &&
    lutOwner.current.selectedClipId === snapshot.selectedClipId &&
    lutOwner.current.draftKey === snapshot.draftKey &&
    snapshot.session?.visualProject === snapshot.project;
  const importCube = async (file: File) => {
    const snapshot = lutPicker.current;
    lutPicker.current = undefined;
    if (
      snapshot === undefined ||
      snapshot.session === undefined ||
      (snapshot.target === 'clip' && snapshot.selectedClipId === undefined) ||
      !lutCurrent(snapshot)
    ) {
      showToast?.('Select an available color target before importing a LUT.', 'error');
      return;
    }
    try {
      const { importOwnedCube, retainedCubeNotice } = await import('./owned-cube-import.js');
      const { asset, cleanupWarning } = await importOwnedCube(file, snapshot.project.id, () =>
        lutCurrent(snapshot),
      );
      if (!lutCurrent(snapshot)) throw new Error(retainedCubeNotice(asset.id, cleanupWarning));
      const next = { ...draft, lut: { assetId: asset.id, sha256: asset.sha256, intensity: 1 } };
      const withAsset = {
        ...snapshot.project,
        assets: { ...snapshot.project.assets, [asset.id]: asset },
        updatedAt: new Date().toISOString(),
      };
      try {
        onChange(
          snapshot.target === 'clip'
            ? {
                ...withAsset,
                clipColorGrades: { ...withAsset.clipColorGrades, [snapshot.selectedClipId!]: next },
              }
            : { ...withAsset, colorGrade: next },
        );
      } catch {
        throw new Error(
          `Verified original ${asset.id} was stored; attachment was not confirmed${cleanupWarning ? '; staging cleanup pending' : ''}.`,
        );
      }
      setDraft(next);
      if (cleanupWarning)
        showToast?.('Project LUT imported; staging cleanup needs attention.', 'info');
    } catch (error) {
      showToast?.(error instanceof Error ? error.message : 'LUT import failed.', 'error');
    }
  };
  const selectCube = async (assetId: string) => {
    const snapshot = lutOwner.current;
    const asset = snapshot.project.assets[assetId];
    if (
      !asset ||
      asset.kind !== 'lut' ||
      typeof asset.sha256 !== 'string' ||
      editorContext === undefined ||
      (snapshot.target === 'clip' && snapshot.selectedClipId === undefined)
    ) {
      showToast?.('Select an available color target and project LUT.', 'error');
      return;
    }
    try {
      const blob = await editorContext.loadProjectAssetBlob(assetId);
      if (!blob) throw new Error('The project LUT original is unavailable.');
      const { validateCubeBlob } = await import('./owned-cube-import.js');
      if ((await validateCubeBlob(blob)) !== asset.sha256)
        throw new Error('The project LUT original changed.');
      if (!lutCurrent(snapshot)) throw new Error('The project or color target changed.');
      const next = { ...draft, lut: { assetId, sha256: asset.sha256, intensity: 1 } };
      setDraft(next);
      commit(next);
    } catch (error) {
      showToast?.(error instanceof Error ? error.message : 'LUT selection failed.', 'error');
    }
  };
  const committedKey = JSON.stringify(committed);
  const draftKey = useRef(committedKey);
  useEffect(() => {
    if (draftKey.current !== committedKey) {
      draftKey.current = committedKey;
      setDraft(committed);
    }
  }, [committedKey, committed, target, clipAvailable]);

  // The floating scopes window keeps its place between sessions, so a colourist
  // finds it where they left it. The write is debounced because dragging the
  // window reports a new geometry on every pointer move.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      saveColorScopesWindowGeometry(editorContext?.storage, scopesWindowGeometry);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [editorContext?.storage, scopesWindowGeometry]);

  // A window that was on screen when the viewport was larger has to follow
  // the screen down: it is pulled back inside whenever the viewport changes.
  useEffect(() => {
    const onResize = () => {
      const viewport = scopesWindowViewport();
      if (viewport === undefined) return;
      setScopesWindowGeometry((current) => {
        const next = fitColorScopesWindowGeometry(current, viewport);
        return sameColorScopesWindowGeometry(current, next) ? current : next;
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // The window takes the focus when it opens, so it has to give it back when
  // it closes: the colourist continues where they left off.
  useEffect(() => {
    if (scopesWindowWasOpen.current && !scopesWindowOpen) scopesButtonRef.current?.focus();
    scopesWindowWasOpen.current = scopesWindowOpen;
  }, [scopesWindowOpen]);

  const commit = (next: ColorGradeV2 = draft) => {
    if (target === 'clip' && (!clipAvailable || selectedClipId === undefined)) return;
    const nextKey = JSON.stringify(next);
    if (draftKey.current === nextKey) return;
    draftKey.current = nextKey;
    const updated = { ...project, updatedAt: new Date().toISOString() };
    if (onDispatch !== undefined) {
      onDispatch({
        label: `${target === 'clip' ? 'Clip' : 'Output'} color grade`,
        commands: [
          {
            type: 'color.setGrade',
            payload: {
              target:
                target === 'clip' && selectedClipId !== undefined && clipAvailable
                  ? { scope: 'clip', clipId: selectedClipId }
                  : { scope: 'output' },
              grade: next,
            },
          },
        ],
      });
    } else if (target === 'clip' && selectedClipId !== undefined && clipAvailable) {
      onChange({
        ...updated,
        clipColorGrades: { ...(project.clipColorGrades ?? {}), [selectedClipId]: next },
      });
    } else onChange({ ...updated, colorGrade: next });
  };
  const patchAdjust = (key: string, value: number, finalize = false) => {
    const next = {
      ...draft,
      adjust: { ...IDENTITY_COLOR_ADJUSTMENTS, ...(draft.adjust ?? {}), [key]: value },
    };
    setDraft(next);
    if (finalize) commit(next);
  };
  const animationStateFor = (propertyId: string): PropertyAnimationState => {
    if (target === 'clip' && selectedClipId === undefined) return 'none';
    const binding = colorPropertyBinding(
      target,
      propertyId,
      target === 'clip' ? selectedClipId : undefined,
    );
    const value = project.propertyAnimations?.[canonicalBindingKey(binding)]?.value;
    if (value === undefined) return 'none';
    const localTimeUs =
      target === 'clip'
        ? Math.max(
            0,
            Math.min(
              selectedClipDurationUs ?? Number.MAX_SAFE_INTEGER,
              playheadUs - (selectedClipStartUs ?? playheadUs),
            ),
          )
        : playheadUs;
    const hasKey =
      value.kind === 'scalar' || value.kind === 'angle' || value.kind === 'hue'
        ? value.curve.keyframes.some((key) => key.timeUs === localTimeUs)
        : value.kind === 'vector' || value.kind === 'color'
          ? Object.values(value.curve).some((curve) =>
              curve.keyframes.some((key) => key.timeUs === localTimeUs),
            )
          : value.kind === 'boolean' || value.kind === 'string'
            ? value.keys.some((key) => key.timeUs === localTimeUs)
            : value.samples.some((sample) => sample.timeUs === localTimeUs);
    return hasKey ? 'keyed' : 'between';
  };
  const toggleNumericAnimation = (
    propertyId: string,
    value: number,
    kind: 'scalar' | 'hue' = 'scalar',
  ) => {
    if (onDispatch === undefined) return;
    if (target === 'clip' && selectedClipId === undefined) return;
    const binding = colorPropertyBinding(
      target,
      propertyId,
      target === 'clip' ? selectedClipId : undefined,
    );
    const localTimeUs =
      target === 'clip'
        ? Math.max(
            0,
            Math.min(
              selectedClipDurationUs ?? Number.MAX_SAFE_INTEGER,
              playheadUs - (selectedClipStartUs ?? playheadUs),
            ),
          )
        : playheadUs;
    const current = project.propertyAnimations?.[canonicalBindingKey(binding)];
    // Saved HSL hue shifts used hue-kind curves. Keep their keys and let the
    // shared setKey command migrate only this registered signed displacement.
    const isCurrentKind =
      current?.value.kind === kind ||
      (current?.value.kind === 'hue' &&
        kind === 'scalar' &&
        propertyId.startsWith('hsl.') &&
        propertyId.endsWith('.hueShift') &&
        findColorPropertyDescriptor(propertyId)?.valueKind === 'scalar');
    const hasKey =
      isCurrentKind &&
      'curve' in current.value &&
      current.value.curve.keyframes.some((frame) => frame.timeUs === localTimeUs);
    onDispatch({
      label: `${hasKey ? 'Remove' : 'Add'} Color ${propertyId} keyframe`,
      commands: [
        hasKey
          ? { type: 'propertyAnimation.removeKey', payload: { binding, timeUs: localTimeUs } }
          : isCurrentKind
            ? {
                type: 'propertyAnimation.setKey',
                payload: {
                  binding,
                  key: {
                    kind,
                    keyframe: { timeUs: localTimeUs, value, interpolation: 'linear' },
                  },
                },
              }
            : {
                type: 'propertyAnimation.replace',
                payload: {
                  binding,
                  value: {
                    kind,
                    curve: { keyframes: [{ timeUs: localTimeUs, value, interpolation: 'linear' }] },
                  },
                },
              },
      ],
    });
  };
  const toggleCurveAnimation = (
    channel: 'rgb' | 'red' | 'green' | 'blue',
    curves: ColorGradeV2['curves'],
  ) => {
    if (onDispatch === undefined || curves === undefined) return;
    if (target === 'clip' && selectedClipId === undefined) return;
    const binding = colorPropertyBinding(
      target,
      `curves.${channel}`,
      target === 'clip' ? selectedClipId : undefined,
    );
    const localTimeUs =
      target === 'clip'
        ? Math.max(
            0,
            Math.min(
              selectedClipDurationUs ?? Number.MAX_SAFE_INTEGER,
              playheadUs - (selectedClipStartUs ?? playheadUs),
            ),
          )
        : playheadUs;
    const current = project.propertyAnimations?.[canonicalBindingKey(binding)];
    const isSnapshot = current?.value.kind === 'curve-snapshot';
    const hasKey =
      isSnapshot && current.value.samples.some((sample) => sample.timeUs === localTimeUs);
    const key = {
      kind: 'curve-snapshot' as const,
      timeUs: localTimeUs,
      channels: { [channel]: colorCurveToSnapshot(curves[channel]) },
      interpolation: 'linear',
    };
    onDispatch({
      label: `${hasKey ? 'Remove' : 'Add'} Color ${channel.toUpperCase()} curve keyframe`,
      commands: [
        hasKey
          ? { type: 'propertyAnimation.removeKey', payload: { binding, timeUs: localTimeUs } }
          : isSnapshot
            ? { type: 'propertyAnimation.setKey', payload: { binding, key } }
            : {
                type: 'propertyAnimation.replace',
                payload: {
                  binding,
                  value: { kind: 'curve-snapshot', samples: [key] },
                },
              },
      ],
    });
  };
  const toggleLutReferenceAnimation = () => {
    if (onDispatch === undefined || draft.lut === undefined) return;
    if (target === 'clip' && selectedClipId === undefined) return;
    const reference = colorLutReferenceIdentity(draft.lut);
    if (!isColorLutReferenceAvailable(reference, project.assets)) return;
    const binding = colorPropertyBinding(
      target,
      'lut.reference',
      target === 'clip' ? selectedClipId : undefined,
    );
    const localTimeUs =
      target === 'clip'
        ? Math.max(
            0,
            Math.min(
              selectedClipDurationUs ?? Number.MAX_SAFE_INTEGER,
              playheadUs - (selectedClipStartUs ?? playheadUs),
            ),
          )
        : playheadUs;
    const current = project.propertyAnimations?.[canonicalBindingKey(binding)];
    const isString = current?.value.kind === 'string';
    const hasKey = isString && current.value.keys.some((key) => key.timeUs === localTimeUs);
    const key = {
      kind: 'string' as const,
      timeUs: localTimeUs,
      value: encodeColorLutReference(draft.lut),
    };
    onDispatch({
      label: `${hasKey ? 'Remove' : 'Add'} Color look keyframe`,
      commands: [
        hasKey
          ? { type: 'propertyAnimation.removeKey', payload: { binding, timeUs: localTimeUs } }
          : isString
            ? { type: 'propertyAnimation.setKey', payload: { binding, key } }
            : {
                type: 'propertyAnimation.replace',
                payload: { binding, value: { kind: 'string', keys: [key] } },
              },
      ],
    });
  };
  const reset = () => {
    const next = createIdentityColorGrade();
    setDraft(next);
    commit(next);
  };
  /**
   * A reset throws away every colour control at once, so it offers an Undo:
   * the toast puts the grade the colourist had back.
   */
  const resetWithUndo = () => {
    const previous = draft;
    reset();
    showToast?.('Colour grade reset.', 'info', {
      label: 'Undo',
      run: () => {
        setDraft(previous);
        commit(previous);
      },
    });
  };
  const gradeIsIdentity = JSON.stringify(draft) === JSON.stringify(createIdentityColorGrade());

  return (
    <PanelShell
      title={title}
      panelId="color"
      iconUrl={panelTabIconUrl('color')}
      className={embedded ? 'color-panel color-panel--embedded' : 'color-panel'}
      tabs={TABS}
      activeTab={tab}
      onTabChange={(id) => setTab(id as TabId)}
      actions={
        <>
          {title === 'Filters' && (
            <button
              type="button"
              className="icon-button"
              aria-label="Add Filters layer"
              title="Add a parented Filters layer"
              disabled={onCreateFilterLayer === undefined}
              onClick={onCreateFilterLayer}
            >
              <LayersIcon />
            </button>
          )}
          <ColorCompareButton />
          <button
            type="button"
            ref={scopesButtonRef}
            className="color-header-button"
            aria-pressed={scopesWindowOpen}
            title="Open the scopes in a window you can move and resize"
            onClick={() => setScopesWindowOpen((open) => !open)}
          >
            ◒ Scopes
          </button>
          <button
            type="button"
            className="color-header-button"
            aria-label="Reset all color controls"
            title="Reset all color controls"
            disabled={gradeIsIdentity}
            onClick={resetWithUndo}
          >
            <RefreshIcon /> Reset all
          </button>
        </>
      }
    >
      <div className="color-target-bar" role="group" aria-label="Color target">
        <button
          type="button"
          className={target === 'clip' ? 'is-active' : ''}
          title="Grade only the selected clip"
          onClick={() => setTarget('clip')}
          disabled={!clipAvailable}
        >
          Clip{selectedClipName ? ` · ${selectedClipName}` : ''}
        </button>
        <button
          type="button"
          className={target === 'output' ? 'is-active' : ''}
          title="Grade the whole program output"
          onClick={() => setTarget('output')}
        >
          Output
        </button>
        <div className="color-target-actions">
          {tab === 'hsl' && (
            <button
              type="button"
              className="color-hsl-reset-btn"
              aria-label="Reset hue bands"
              title="Reset hue bands"
              onClick={() => {
                const next = { ...draft, hsl: IDENTITY_HSL_BANDS };
                setDraft(next);
                commit(next);
              }}
            >
              <RefreshIcon />
            </button>
          )}
          <button
            type="button"
            className="color-bypass"
            aria-label="Bypass current grade"
            title={
              draft.enabled ? 'Turn the grade off without losing it' : 'Turn the grade back on'
            }
            onClick={() => {
              const next = { ...draft, enabled: !draft.enabled };
              setDraft(next);
              commit(next);
            }}
          >
            {draft.enabled ? 'Bypass' : 'Enable'}
          </button>
        </div>
      </div>
      {target === 'clip' && !clipAvailable && (
        <p className="color-empty">Select one visual clip to grade it.</p>
      )}
      <fieldset
        className="color-controls"
        disabled={target === 'clip' && !clipAvailable}
        aria-label={target === 'clip' && !clipAvailable ? 'Color controls disabled' : undefined}
      >
        {tab === 'adjust' && (
          <AdjustSection
            draft={draft}
            onPatch={patchAdjust}
            onCommit={commit}
            animationStateFor={animationStateFor}
            onToggleAnimation={toggleNumericAnimation}
            canAnimate={onDispatch !== undefined}
          />
        )}
        {tab === 'wheels' && (
          <ColorWheels
            draft={draft}
            onChange={setDraft}
            onCommit={commit}
            animationStateFor={animationStateFor}
            onToggleAnimation={toggleNumericAnimation}
            canAnimate={onDispatch !== undefined}
            scope={target === 'clip' ? 'clip' : 'output'}
            clipId={target === 'clip' ? selectedClipId : undefined}
          />
        )}
        {tab === 'curves' && (
          <ColorCurves
            draft={draft}
            onChange={setDraft}
            onCommit={commit}
            animationStateFor={animationStateFor}
            onToggleAnimation={toggleCurveAnimation}
            canAnimate={onDispatch !== undefined}
            scope={target === 'clip' ? 'clip' : 'output'}
            clipId={target === 'clip' ? selectedClipId : undefined}
          />
        )}
        {tab === 'hsl' && (
          <ColorHsl
            draft={draft}
            onChange={setDraft}
            onCommit={commit}
            animationStateFor={animationStateFor}
            onToggleAnimation={toggleNumericAnimation}
            canAnimate={onDispatch !== undefined}
            scope={target === 'clip' ? 'clip' : 'output'}
            clipId={target === 'clip' ? selectedClipId : undefined}
          />
        )}
        {tab === 'looks' && (
          <LooksSection
            draft={draft}
            onChange={setDraft}
            onCommit={commit}
            animationStateFor={animationStateFor}
            onToggleReference={toggleLutReferenceAnimation}
            onToggleAnimation={toggleNumericAnimation}
            canAnimate={onDispatch !== undefined}
            customLuts={Object.values(project.assets).filter(
              (asset) =>
                asset.kind === 'lut' &&
                asset.descriptor?.mimeType === 'application/x-cube' &&
                typeof asset.sha256 === 'string',
            )}
            onImportCube={(file) => {
              void importCube(file);
            }}
            onBeginCubePick={() => {
              lutPicker.current = lutOwner.current;
            }}
            onSelectCube={(id) => {
              void selectCube(id);
            }}
            {...(draft.lut?.assetId === undefined ||
            project.assets[draft.lut.assetId]?.displayName === undefined
              ? {}
              : { customLutName: project.assets[draft.lut.assetId]!.displayName })}
            referenceAvailable={
              draft.lut === undefined
                ? true
                : isColorLutReferenceAvailable(colorLutReferenceIdentity(draft.lut), project.assets)
            }
          />
        )}
        {tab === 'scopes' && (
          <ScopeSection {...(readMonitorPixels === undefined ? {} : { readMonitorPixels })} />
        )}
      </fieldset>
      {scopesWindowOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <FloatingScopesWindow
            readMonitorPixels={readMonitorPixels ?? readLiveMonitorPixels}
            geometry={scopesWindowGeometry}
            onGeometryChange={setScopesWindowGeometry}
            onClose={() => setScopesWindowOpen(false)}
          />,
          document.body,
        )}
    </PanelShell>
  );
}

export function AdjustSection({
  draft,
  onPatch,
  onCommit: _onCommit,
  animationStateFor,
  onToggleAnimation,
  canAnimate,
}: {
  draft: ColorGradeV2;
  onPatch: (key: string, value: number, finalize?: boolean) => void;
  onCommit: (next: ColorGradeV2) => void;
  animationStateFor: (propertyId: string) => PropertyAnimationState;
  onToggleAnimation: (propertyId: string, value: number, kind?: 'scalar' | 'hue') => void;
  canAnimate: boolean;
}) {
  const adjust = { ...IDENTITY_COLOR_ADJUSTMENTS, ...(draft.adjust ?? {}) };
  return (
    <section className="color-section">
      <h3>Primary adjustments</h3>
      {ADJUST_RANGES.map(([key, label, min, max, step]) => (
        <PropertyRow
          key={key}
          label={label}
          controlId={`color-adjust-${key}`}
          value={key === 'hue' ? `${adjust[key].toFixed(0)}°` : adjust[key].toFixed(2)}
          onReset={() => onPatch(key, step, true)}
          {...(!canAnimate
            ? {}
            : {
                animationState: animationStateFor(`adjust.${key}`),
                onToggleAnimation: () =>
                  onToggleAnimation(`adjust.${key}`, adjust[key], key === 'hue' ? 'hue' : 'scalar'),
              })}
        >
          <input
            id={`color-adjust-${key}`}
            type="range"
            min={min}
            max={max}
            step={key === 'hue' ? 1 : 0.01}
            value={adjust[key]}
            aria-label={label}
            onChange={(event) => onPatch(key, event.currentTarget.valueAsNumber)}
            onPointerUp={(event) => onPatch(key, event.currentTarget.valueAsNumber, true)}
            onBlur={(event) => onPatch(key, event.currentTarget.valueAsNumber, true)}
            onKeyUp={(event) => {
              if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End')
                onPatch(key, event.currentTarget.valueAsNumber, true);
            }}
            onDoubleClick={() => onPatch(key, step, true)}
          />
        </PropertyRow>
      ))}
    </section>
  );
}

/**
 * One line per built-in look, describing what it actually does to the picture.
 * Every line is pinned to the renderer's `applyBuiltInLook`
 * (`packages/renderer-pixi/src/color-grade-math.ts`) by
 * `color-look-notes.test.ts`, so the words cannot drift away from the maths.
 */
export const LOOK_NOTES = {
  none: 'No look: the picture is left exactly as the grade made it.',
  'clean-contrast':
    'Every channel is stretched 1.22× about the mid grey: more contrast, stronger colours, grey stays grey.',
  'soft-film':
    'Lifts the blacks to about 3 %, rolls the highlights off below white and warms the picture: red is raised, blue is pulled down.',
  'warm-cinema':
    'Adds red to the shadows and takes blue out of the highlights: warm shadows, cool highlights.',
  'cool-fade':
    'Lifts the shadows and adds the most blue there, leaving the highlights nearly alone: a cool, faded look.',
  monochrome: 'Turns the picture into grey, keeping the grade’s own light and contrast.',
} as const;

export function LooksSection({
  draft,
  onChange,
  onCommit,
  animationStateFor,
  onToggleReference,
  onToggleAnimation,
  canAnimate,
  customLutName,
  referenceAvailable,
  customLuts = [],
  onImportCube,
  onBeginCubePick,
  onSelectCube,
}: {
  draft: ColorGradeV2;
  onChange: (next: ColorGradeV2) => void;
  onCommit: (next: ColorGradeV2) => void;
  animationStateFor: (propertyId: string) => PropertyAnimationState;
  onToggleReference: () => void;
  onToggleAnimation: (propertyId: string, value: number, kind?: 'scalar' | 'hue') => void;
  canAnimate: boolean;
  customLutName?: string;
  referenceAvailable: boolean;
  customLuts?: readonly { readonly id: string; readonly displayName: string }[];
  onImportCube?: (file: File) => void;
  onBeginCubePick?: () => void;
  onSelectCube?: (id: string) => void;
}) {
  const builtInLooks = [
    ['none', 'None'],
    ['clean-contrast', 'Clean Contrast'],
    ['soft-film', 'Soft Film'],
    ['warm-cinema', 'Warm Cinema'],
    ['cool-fade', 'Cool Fade'],
    ['monochrome', 'Monochrome'],
  ] as const;
  const customId = draft.lut?.assetId === undefined ? undefined : `asset:${draft.lut.assetId}`;
  const selected = customId ?? draft.lut?.builtIn ?? 'none';
  const intensity = draft.lut?.intensity ?? 1;
  const updateIntensity = (value: number, finalize = false) => {
    const next = { ...draft, lut: { ...(draft.lut ?? {}), intensity: value } };
    onChange(next);
    if (finalize) onCommit(next);
  };
  return (
    <section className="color-section">
      <h3>Looks & LUTs</h3>
      <PropertyRow
        label="Look or LUT"
        layout="two-line"
        value={selected}
        disabled={!referenceAvailable}
        {...(!canAnimate || !referenceAvailable
          ? {}
          : {
              animationState: animationStateFor('lut.reference'),
              onToggleAnimation: onToggleReference,
            })}
      >
        <div className="looks-grid">
          {builtInLooks.map(([id, label]) => (
            <button
              type="button"
              className={`look-card${selected === id ? ' is-active' : ''}`}
              key={id}
              onClick={() => {
                const next = { ...draft, lut: { builtIn: id, intensity: 1 } };
                onChange(next);
                onCommit(next);
              }}
            >
              <img
                className={`look-thumb look-thumb--${id}`}
                src={builtInLookUrl(id)}
                alt=""
                loading="lazy"
                decoding="async"
                draggable={false}
              />
              <span className="look-card-label">{label}</span>
              <span className="look-card-note sr-only">{LOOK_NOTES[id]}</span>
            </button>
          ))}
          {customLuts.map((asset) => (
            <button
              type="button"
              key={asset.id}
              className={`look-card${customId === `asset:${asset.id}` ? ' is-active' : ''}`}
              onClick={() => onSelectCube?.(asset.id)}
            >
              <ProjectLookThumbnail assetId={asset.id} />
              <span className="look-card-label" title={asset.displayName}>
                {asset.displayName}
              </span>
            </button>
          ))}
          {customId !== undefined &&
            !customLuts.some((asset) => `asset:${asset.id}` === customId) && (
              <div className="look-card look-option is-active">
                <span className="look-thumb look-thumb--custom">Missing LUT</span>
                <span className="look-card-label">{customLutName ?? 'Custom LUT'}</span>
                <span className="look-card-note sr-only">A LUT file from the project library.</span>
              </div>
            )}
        </div>
      </PropertyRow>
      {onImportCube !== undefined && (
        <label className="color-lut-import-row">
          <span className="color-lut-import-copy">
            <strong>Import project LUT</strong>
            <small>{customLutName ?? '.cube file'}</small>
          </span>
          <span className="color-lut-import-btn" aria-hidden="true">
            <ImportMediaIcon />
            <span>Choose file</span>
          </span>
          <input
            type="file"
            accept=".cube"
            className="color-lut-file-input"
            aria-label="Import project LUT"
            onClick={() => onBeginCubePick?.()}
            onDrop={() => onBeginCubePick?.()}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) onImportCube(file);
            }}
          />
        </label>
      )}
      <PropertyRow
        label="LUT intensity"
        controlId="color-lut-intensity"
        value={intensity.toFixed(2)}
        disabled={!referenceAvailable}
        onReset={() => updateIntensity(1, true)}
        {...(!canAnimate || !referenceAvailable
          ? {}
          : {
              animationState: animationStateFor('lut.intensity'),
              onToggleAnimation: () => onToggleAnimation('lut.intensity', intensity),
            })}
      >
        <input
          id="color-lut-intensity"
          aria-label="LUT intensity"
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={intensity}
          disabled={!referenceAvailable}
          onChange={(event) => updateIntensity(event.currentTarget.valueAsNumber)}
          onPointerUp={(event) => updateIntensity(event.currentTarget.valueAsNumber, true)}
          onBlur={(event) => updateIntensity(event.currentTarget.valueAsNumber, true)}
          onKeyUp={(event) => {
            if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End')
              updateIntensity(event.currentTarget.valueAsNumber, true);
          }}
          onDoubleClick={() => updateIntensity(1, true)}
        />
      </PropertyRow>
      {!referenceAvailable && (
        <p className="color-empty" role="alert">
          Restore this LUT before previewing or exporting the grade.
        </p>
      )}
    </section>
  );
}

function ScopeSection({ readMonitorPixels }: { readMonitorPixels?: MonitorPixelReader }) {
  const [scope, setScope] = useState<ScopeKind>('waveform');
  return (
    <section className="color-section color-scopes-section">
      <h3>Program scopes</h3>
      <div className="scope-source scope-source--centered" role="group" aria-label="Scope source">
        <button type="button" className="is-active" aria-pressed="true">
          Program
        </button>
        <button
          type="button"
          disabled
          title="Selected Clip scopes need clip-stage monitor readback"
        >
          Selected clip
        </button>
      </div>
      <ScopeCanvas scope={scope} readMonitorPixels={readMonitorPixels ?? readLiveMonitorPixels} />
      <ScopeTypeButtons scope={scope} onScopeChange={setScope} />
    </section>
  );
}

/** The scope picker, shared by the Scopes tab and the floating window. */
function ScopeTypeButtons({
  scope,
  onScopeChange,
}: {
  scope: ScopeKind;
  onScopeChange: (scope: ScopeKind) => void;
}) {
  return (
    <div className="scope-source scope-source--centered" role="group" aria-label="Scope type">
      {(['waveform', 'parade', 'vectorscope', 'histogram'] as const).map((id) => (
        <button
          type="button"
          className={scope === id ? 'is-active' : ''}
          key={id}
          aria-pressed={scope === id}
          onClick={() => onScopeChange(id)}
        >
          {scopeLabel(id)}
        </button>
      ))}
    </div>
  );
}

const SCOPE_BACKGROUND = '#191919';
const SCOPE_GRID = '#323232';
const SCOPE_WAVEFORM = '#e9b529';
const SCOPE_RED = '#e66b70';
const SCOPE_GREEN = '#65c988';
const SCOPE_BLUE = '#6e9fe8';
const SCOPE_VECTOR = '#63d39b';
const SCOPE_LABEL = 'rgba(230, 230, 230, 0.72)';
const SCOPE_AXIS_FONT = '10px Inter, system-ui, sans-serif';

interface ScopePlot {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function drawScopeGrid(ctx: CanvasRenderingContext2D, plot: ScopePlot): void {
  ctx.strokeStyle = SCOPE_GRID;
  ctx.lineWidth = 1;
  for (let index = 1; index < 4; index += 1) {
    const y = Math.round((index * plot.height) / 4) + 0.5;
    ctx.beginPath();
    ctx.moveTo(plot.x, y);
    ctx.lineTo(plot.x + plot.width, y);
    ctx.stroke();
  }
}

function drawWaveform(
  ctx: CanvasRenderingContext2D,
  plot: ScopePlot,
  samples: readonly ScopeSample[],
  width: number,
): void {
  ctx.fillStyle = SCOPE_WAVEFORM;
  for (const column of computeWaveformColumns(samples, width)) {
    const x = plot.x + column.x * plot.width;
    const top = plot.y + (1 - column.high) * plot.height;
    const bottom = plot.y + (1 - column.low) * plot.height;
    ctx.fillRect(Math.round(x), Math.round(top), 1, Math.max(1, Math.round(bottom - top)));
  }
}

function drawParade(
  ctx: CanvasRenderingContext2D,
  plot: ScopePlot,
  samples: readonly ScopeSample[],
  width: number,
): void {
  const panelWidth = plot.width / 3;
  ctx.strokeStyle = SCOPE_GRID;
  ctx.lineWidth = 1;
  for (const panel of [1, 2]) {
    const x = Math.round(plot.x + panel * panelWidth) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, plot.y);
    ctx.lineTo(x, plot.y + plot.height);
    ctx.stroke();
  }
  const colours = [SCOPE_RED, SCOPE_GREEN, SCOPE_BLUE];
  for (const column of computeParadeColumns(samples, width)) {
    const x = plot.x + column.panel * panelWidth + column.x * panelWidth;
    const top = plot.y + (1 - column.high) * plot.height;
    const bottom = plot.y + (1 - column.low) * plot.height;
    ctx.fillStyle = colours[column.panel]!;
    ctx.fillRect(Math.round(x), Math.round(top), 1, Math.max(1, Math.round(bottom - top)));
  }
}

function drawHistogram(
  ctx: CanvasRenderingContext2D,
  plot: ScopePlot,
  samples: readonly ScopeSample[],
): void {
  const bins = computeHistogram(samples, 64);
  const peak = Math.max(1, ...bins);
  const barWidth = plot.width / bins.length;
  ctx.fillStyle = SCOPE_WAVEFORM;
  bins.forEach((value, index) => {
    const barHeight = (value / peak) * plot.height;
    ctx.fillRect(
      plot.x + index * barWidth,
      plot.y + plot.height - barHeight,
      Math.max(1, barWidth + 0.5),
      barHeight,
    );
  });
}

/**
 * The vectorscope plots chroma against a density grid: every sampled pixel
 * lands in a cell and the cell is drawn once, so a full frame stays cheap
 * enough to redraw twelve times a second.
 */
function drawVectorscope(
  ctx: CanvasRenderingContext2D,
  plot: ScopePlot,
  samples: readonly ScopeSample[],
): void {
  const radius = Math.max(1, Math.min(plot.width, plot.height) / 2 - 14);
  const centerX = plot.x + plot.width / 2;
  const centerY = plot.y + plot.height / 2;
  const grid = Math.max(8, Math.round(radius));
  const density = new Float32Array(grid * grid);
  for (const point of computeVectorscopePoints(samples)) {
    const cellX = Math.min(grid - 1, Math.max(0, Math.floor((point.x * 0.5 + 0.5) * grid)));
    const cellY = Math.min(grid - 1, Math.max(0, Math.floor((point.y * 0.5 + 0.5) * grid)));
    density[cellY * grid + cellX] = (density[cellY * grid + cellX] ?? 0) + 1;
  }
  const cellSize = (radius * 2) / grid;
  ctx.fillStyle = SCOPE_VECTOR;
  for (let cellY = 0; cellY < grid; cellY += 1) {
    for (let cellX = 0; cellX < grid; cellX += 1) {
      const value = density[cellY * grid + cellX] ?? 0;
      if (value === 0) continue;
      ctx.globalAlpha = Math.min(1, 0.3 + value / 40);
      ctx.fillRect(
        centerX - radius + cellX * cellSize,
        centerY - radius + cellY * cellSize,
        Math.max(1, cellSize),
        Math.max(1, cellSize),
      );
    }
  }
  ctx.globalAlpha = 1;
  ctx.strokeStyle = SCOPE_GRID;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(centerX, centerY, radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(centerX - radius, centerY);
  ctx.lineTo(centerX + radius, centerY);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(centerX, centerY - radius);
  ctx.lineTo(centerX, centerY + radius);
  ctx.stroke();
  ctx.font = SCOPE_AXIS_FONT;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const mark of VECTORSCOPE_HUE_MARKS) {
    const offset = vectorscopeOffset(mark.red, mark.green, mark.blue);
    const x = centerX + offset.x * radius;
    const y = centerY + offset.y * radius;
    ctx.strokeStyle = 'rgba(99, 211, 155, 0.4)';
    ctx.beginPath();
    ctx.moveTo(centerX, centerY);
    ctx.lineTo(x, y);
    ctx.stroke();
    ctx.fillStyle = SCOPE_VECTOR;
    ctx.beginPath();
    ctx.arc(x, y, 2.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = SCOPE_LABEL;
    ctx.fillText(mark.label, x + offset.x * 12, y + offset.y * 12);
  }
}

function drawScopeAxes(
  ctx: CanvasRenderingContext2D,
  plot: ScopePlot,
  scope: ScopeKind,
  width: number,
  height: number,
): void {
  ctx.fillStyle = SCOPE_LABEL;
  ctx.font = SCOPE_AXIS_FONT;
  if (scope === 'waveform' || scope === 'parade') {
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const percent of [100, 75, 50, 25, 0]) {
      const y = plot.y + (1 - percent / 100) * plot.height;
      ctx.fillText(percent === 100 ? '100 %' : String(percent), plot.x - 6, y);
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(
      scope === 'parade' ? 'red        green        blue' : 'image columns',
      plot.x + plot.width / 2,
      height - 4,
    );
    return;
  }
  if (scope === 'histogram') {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const percent of [0, 25, 50, 75, 100]) {
      const x = plot.x + (percent / 100) * plot.width;
      ctx.fillText(`${percent} %`, Math.min(width - 12, Math.max(12, x)), plot.y + plot.height + 3);
    }
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('luminance', plot.x + plot.width / 2, height - 3);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('pixels', plot.x + 3, plot.y + 2);
    return;
  }
  // The vectorscope is labelled by its hue marks; the ring is the 100 % mark.
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText('100 % ring', plot.x + 3, plot.y + 2);
}

function drawScope(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  scope: ScopeKind,
  pixels: ScopePixels | undefined,
): void {
  ctx.fillStyle = SCOPE_BACKGROUND;
  ctx.fillRect(0, 0, width, height);
  const gutterLeft = scope === 'waveform' || scope === 'parade' ? 38 : 6;
  const gutterRight = 6;
  const gutterTop = scope === 'waveform' || scope === 'parade' ? 12 : 6;
  const footer = scope === 'vectorscope' ? 6 : 18;
  const plot: ScopePlot = {
    x: gutterLeft,
    y: gutterTop,
    width: Math.max(1, width - gutterLeft - gutterRight),
    height: Math.max(1, height - gutterTop - footer),
  };
  drawScopeGrid(ctx, plot);
  if (pixels !== undefined) {
    const samples = sampleScopePixels(pixels);
    if (scope === 'histogram') drawHistogram(ctx, plot, samples);
    else if (scope === 'vectorscope') drawVectorscope(ctx, plot, samples);
    else if (scope === 'parade') drawParade(ctx, plot, samples, pixels.width);
    else drawWaveform(ctx, plot, samples, pixels.width);
  }
  drawScopeAxes(ctx, plot, scope, width, height);
}

/**
 * The scope canvas. It draws at the screen's pixel ratio so the trace stays
 * sharp on a high density display, and it labels its axes: 0 to 100 per cent
 * on the level scopes, hue marks on the vectorscope.
 */
export function ScopeCanvas({
  readMonitorPixels,
  scope = 'waveform',
  className,
}: {
  readMonitorPixels?: MonitorPixelReader;
  scope?: ScopeKind;
  className?: string;
}) {
  const editorContext = useContext(EditorPanelContext);
  const playing = editorContext?.state?.playing;
  const frameKey =
    editorContext?.state === undefined
      ? undefined
      : `${editorContext.state.playheadUs}|${editorContext.session?.projectRevisionId ?? ''}|${editorContext.previewVideoFrame?.node.sourceTimeUs ?? ''}|${editorContext.clipFrameTick ?? ''}|${scope}`;
  const ref = useRef<HTMLCanvasElement>(null);
  const lastReadKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    let active = true;
    let reading = false;
    const draw = (force: boolean) => {
      if (reading) return;
      if (
        !force &&
        playing === false &&
        frameKey !== undefined &&
        lastReadKeyRef.current === frameKey
      ) {
        return;
      }
      const rect = canvas.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      if (width <= 0 || height <= 0) return;
      const ratio = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
      const bufferWidth = Math.max(1, Math.round(width * ratio));
      const bufferHeight = Math.max(1, Math.round(height * ratio));
      if (canvas.width !== bufferWidth) canvas.width = bufferWidth;
      if (canvas.height !== bufferHeight) canvas.height = bufferHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      const pixels = readMonitorPixels?.();
      if (pixels instanceof Promise) {
        reading = true;
        void pixels
          .then((result) => {
            if (active) {
              drawScope(ctx, width, height, scope, result);
              lastReadKeyRef.current = frameKey;
            }
          })
          .catch(() => undefined)
          .finally(() => {
            reading = false;
          });
      } else {
        drawScope(ctx, width, height, scope, pixels);
        lastReadKeyRef.current = frameKey;
      }
    };
    const needsDraw = frameKey === undefined || lastReadKeyRef.current !== frameKey;
    if (needsDraw) draw(true);
    if (playing === false) {
      return () => {
        active = false;
      };
    }
    const timer = window.setInterval(() => draw(false), 84);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [readMonitorPixels, scope, playing, frameKey]);
  const axis = scopeAxisLabels(scope);
  return (
    <div className="scope-frame">
      <canvas
        ref={ref}
        width={420}
        height={180}
        className={className === undefined ? 'scope-canvas' : `scope-canvas ${className}`}
        role="img"
        aria-label={`${scopeLabel(scope)} scope analyzing final Program output`}
      />
      <p className="sr-only">
        {scopeLabel(scope)} scope. Horizontal axis: {axis.horizontal}. Vertical axis:{' '}
        {axis.vertical}.
      </p>
    </div>
  );
}

/**
 * The floating scopes window (T-K05).
 *
 * It follows the colourist across the sub-tabs: it stays open while the wheels,
 * curves or HSL bands are worked on, it can be dragged and resized, and it
 * comes back where it was left.
 */
function FloatingScopesWindow({
  readMonitorPixels,
  geometry,
  onGeometryChange,
  onClose,
}: {
  readonly readMonitorPixels?: MonitorPixelReader;
  readonly geometry: ColorScopesWindowGeometry;
  readonly onGeometryChange: (next: ColorScopesWindowGeometry) => void;
  readonly onClose: () => void;
}) {
  const [scope, setScope] = useState<ScopeKind>('waveform');
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const dragRef = useRef<
    | {
        readonly mode: 'move' | 'resize';
        readonly startX: number;
        readonly startY: number;
        readonly origin: ColorScopesWindowGeometry;
      }
    | undefined
  >(undefined);

  // The window takes the focus when it opens, so the colourist can reach every
  // scope control with the keyboard straight away.
  useEffect(() => {
    closeButtonRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const startDrag = (mode: 'move' | 'resize') => (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement).closest('button') !== null) return;
    event.preventDefault();
    dragRef.current = {
      mode,
      startX: event.clientX,
      startY: event.clientY,
      origin: geometry,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (drag === undefined) return;
    const deltaX = event.clientX - drag.startX;
    const deltaY = event.clientY - drag.startY;
    const viewport = scopesWindowViewport();
    if (viewport === undefined) return;
    onGeometryChange(
      clampColorScopesWindowGeometry(
        drag.mode === 'move'
          ? { ...drag.origin, x: drag.origin.x + deltaX, y: drag.origin.y + deltaY }
          : {
              ...drag.origin,
              width: drag.origin.width + deltaX,
              height: drag.origin.height + deltaY,
            },
        viewport,
      ),
    );
  };

  const stopDrag = (event: ReactPointerEvent<HTMLElement>) => {
    dragRef.current = undefined;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };

  return (
    <div
      className="scope-window"
      role="dialog"
      aria-label="Program scopes"
      style={{
        left: `${geometry.x}px`,
        top: `${geometry.y}px`,
        width: `${geometry.width}px`,
        height: `${geometry.height}px`,
      }}
    >
      <div
        className="scope-window-header"
        onPointerDown={startDrag('move')}
        onPointerMove={onPointerMove}
        onPointerUp={stopDrag}
        onPointerCancel={stopDrag}
      >
        <strong className="scope-window-title">Scopes</strong>
        <span className="scope-window-hint">Drag to move</span>
        <button
          type="button"
          ref={closeButtonRef}
          className="icon-button"
          aria-label="Close scopes window"
          title="Close the scopes window"
          onClick={onClose}
        >
          <CloseIcon />
        </button>
      </div>
      <div className="scope-window-body">
        <ScopeTypeButtons scope={scope} onScopeChange={setScope} />
        <ScopeCanvas
          scope={scope}
          {...(readMonitorPixels === undefined ? {} : { readMonitorPixels })}
          className="scope-window-canvas"
        />
      </div>
      <div
        className="scope-window-resize"
        aria-hidden="true"
        onPointerDown={startDrag('resize')}
        onPointerMove={onPointerMove}
        onPointerUp={stopDrag}
        onPointerCancel={stopDrag}
      />
    </div>
  );
}
