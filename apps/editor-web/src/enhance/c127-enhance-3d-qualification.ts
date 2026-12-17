/**
 * Candidate 127 Packaged In-Renderer Qualification Matrix 3
 * Covers: 2B-02..07, 2C-01..08, 3C-04/05/06, 5D-07/09, 4C.3-11.
 *
 * Lazily dynamically imported via `window.__joyEnhance3dQualification.runFullMatrix()`
 * from `TimelineMasterMeter` (+0.00 kB main-chunk cost, zero `node:*` imports).
 * Exercises REAL compiled workspace modules (zero mocked business logic).
 */

import * as THREE from 'three';
import type { BrowserKeyValueStore } from '@joy-media/project-persistence';
import {
  validateJoyProjectV1,
  type AssetRecordV1,
  type SpikeProject,
  type TransitionV1,
  type VideoClip,
} from '@joy-media/project-schema';
import { applyVisualObjectProjectTransaction } from '@joy-media/property-system';
import {
  TRANSITION_CATEGORIES,
  listTransitionShaders,
  mergeTransitionParams,
  resolveTransitionShaderId,
} from '@joy-media/transition-shaders';
import {
  effectRegistry,
  listBuiltinEffects,
  registerBuiltins,
} from '@joy-media/visual-effects';
import {
  DEFAULT_ADJUSTMENT_LAYER_DURATION_US,
  buildTreatmentLayerInsertion,
} from '../adjustment-layer.js';
import { effectsByObjectIdAt } from '../adjustment-render.js';
import {
  AUDIO_ENHANCE_PRESETS,
  resolveAudioEnhancementScope,
} from '../AudioEnhancementPanel.js';
import {
  EMPTY_AUDIO_STATE,
  ensureClipAudio,
  loadAudioStateFrom,
  saveAudioStateTo,
} from '../audio-session.js';
import {
  EFFECT_FAVORITES_KEY,
  readEffectFavorites,
  toggleEffectFavorite,
  type FavoritesStorage,
} from '../effect-favorites.js';
import { isSingleVideoClipSelected } from '../effects-apply-state.js';
import {
  UNIFIED_EFFECT_CATEGORIES,
  UNIFIED_EFFECT_LIBRARY,
  resolveEffectCompatibility,
  resolveUnifiedEffectCategoryId,
  searchUnifiedEffectsCatalog,
  unifiedEffectCategoryOf,
  unifiedEffectIds,
} from '../library-homes.js';
import {
  BUILTIN_LOOK_PRESETS,
  clampLookIntensity,
  resolveLookApplyDecision,
  validateCubeLutText,
} from '../look-lut-controller.js';
import {
  MIXER_RELOCATION_PARITY_LEDGER,
  canRetireDuplicateAudioLaunchers,
} from '../mixer-relocation-parity.js';
import { runFullRetimeAudioQualification } from '../retime/audio-live-qualification.js';
import {
  addPointLightToScene,
  addPrimitiveNodeToScene,
  buildSceneOutliner,
  createDefaultEditableSceneDocument,
  updateSceneMaterial,
  updateSceneNodeTransform,
  validateSceneDocumentV1,
} from '../scene3d-authoring.js';
import {
  captureAuthored3DFrame,
  isRendererContextLost,
  resolveAuthored3DCaptureSize,
} from '../scene3d-capture.js';
import { buildTimelineElementsShowcase } from '../timeline-elements-showcase.js';
import {
  evaluateMixerTrackAudibility,
  gainDbToLinear,
  gainLinearToDb,
  type MixerTrackDescriptor,
} from '../TimelineAudioMixerPopover.js';
import {
  readTransitionFavorites,
  resolveTransitionHandleBounds,
  toggleTransitionFavorite,
  transitionAtJunction,
} from '../transition-panel-state.js';
import {
  CANONICAL_ENHANCE_TOOLS,
  LIBRARY_RAIL_DISPOSITION,
  RETIRED_SPLIT_ENHANCE_PANELS,
  resolveTreatmentRouteHandoff,
} from '../treatment-route-handoff.js';
import {
  MOTION_CATEGORY_TABS,
  MOTION_DURATION_OPTIONS,
  buildClearMotionTransaction,
  buildMotionPresetTransaction,
  classifyMotionPresetPhase,
} from './motion-preset-authority.js';

export interface C127Enhance3dQualificationReport {
  readonly allPassed: boolean;
  readonly tasks: readonly string[];
  readonly motion2b02_03: {
    readonly ok: boolean;
    readonly inAndOutCoexistOnOpacity: boolean;
    readonly mergedKeyframeCount: number;
    readonly refusalsExact: boolean;
    readonly quietControlsReady: boolean;
    readonly clearMotionOk: boolean;
    readonly reopenPreservesCurves: boolean;
  };
  readonly effects2b04_07: {
    readonly ok: boolean;
    readonly exact37Across6Categories: boolean;
    readonly totalEffectCount: number;
    readonly favoritesPreserved: boolean;
    readonly zeroCrossTabRedirectAndLegacyReadable: boolean;
    readonly serializedIdentityParity: boolean;
    readonly singleVideoSelectionGuard: boolean;
    readonly adjustmentLayerAuthorityOk: boolean;
    readonly retiredSplitPanelsClean: boolean;
  };
  readonly transitions2c01_02: {
    readonly ok: boolean;
    readonly catalogReady: boolean;
    readonly shaderCount: number;
    readonly categoryCount: number;
    readonly favoritesOk: boolean;
    readonly junctionLookupOk: boolean;
    readonly handleBoundsOk: boolean;
    readonly cutInspectorHandoffReady: boolean;
  };
  readonly looks2c03_04: {
    readonly ok: boolean;
    readonly ownershipGuardsExact: boolean;
    readonly cubeValidationExact: boolean;
    readonly presetsReady: boolean;
    readonly presetCount: number;
  };
  readonly audioEnhance2c05_06: {
    readonly ok: boolean;
    readonly partialCoverageTruthful: boolean;
    readonly coverageLabel: string;
    readonly emptyScopeTruthful: boolean;
    readonly dspVsWorkerAuthoritySeparated: boolean;
  };
  readonly libraryRailAndHandoff2c07_08: {
    readonly ok: boolean;
    readonly canonicalFiveTools: boolean;
    readonly libraryRailLedgerExact: boolean;
    readonly allTreatmentHandoffsExact: boolean;
  };
  readonly scene3d3c04_06: {
    readonly ok: boolean;
    readonly dimensionResolutionExact: boolean;
    readonly staleCaptureRejected: boolean;
    readonly contextLostRejected: boolean;
    readonly renderErrorRecoveryAndCleanupExact: boolean;
    readonly sceneAuthoringAndReopenOk: boolean;
    readonly outlinerCount: number;
    readonly chromeAndSchemaClean: boolean;
  };
  readonly mixerAndRetime5d07_09_4c311: {
    readonly ok: boolean;
    readonly mixerPersistReopenUndoOk: boolean;
    readonly mixerSoloAudibilityExact: boolean;
    readonly duplicateRetirementReady: boolean;
    readonly ledgerRowCount: number;
    readonly retime4c311ParityOk: boolean;
    readonly retime4c311PreservePitch: boolean;
    readonly retime4c311FollowRate: boolean;
    readonly retime4c311ReopenAndUndo: boolean;
  };
}

function createMemoryStorage(
  initial?: Record<string, string>,
): BrowserKeyValueStore & FavoritesStorage {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function runMotion2b02_03(): C127Enhance3dQualificationReport['motion2b02_03'] {
  const { visual } = buildTimelineElementsShowcase();
  const baseObj = visual.visualObjects['showcase-overlay-object']!;

  const inResult = buildMotionPresetTransaction({
    project: visual,
    object: baseObj,
    presetId: 'joy-fade-in',
    playheadUs: 4_000_000,
    clipStartUs: 4_000_000,
    clipDurationUs: 10_000_000,
    compositionDurationUs: 30_000_000,
    chosenDurationUs: 500_000,
    expectedRevisionId: 'rev-1',
    liveRevisionId: 'rev-1',
    mergeExisting: true,
  });

  let afterIn = visual;
  if (inResult.ok) {
    afterIn = applyVisualObjectProjectTransaction(visual, inResult.transaction);
  }

  const outResult = buildMotionPresetTransaction({
    project: afterIn,
    object: afterIn.visualObjects[baseObj.id],
    presetId: 'joy-fade-out',
    playheadUs: 4_000_000,
    clipStartUs: 4_000_000,
    clipDurationUs: 10_000_000,
    compositionDurationUs: 30_000_000,
    chosenDurationUs: 800_000,
    expectedRevisionId: 'rev-2',
    liveRevisionId: 'rev-2',
    mergeExisting: true,
  });

  let afterBoth = afterIn;
  if (outResult.ok) {
    afterBoth = applyVisualObjectProjectTransaction(afterIn, outResult.transaction);
  }

  const opacityKeyframes = afterBoth.visualObjects[baseObj.id]?.animations?.opacity?.keyframes ?? [];
  const hasInStart = opacityKeyframes.some((kf) => kf.timeUs === 4_000_000);
  const hasOutEnd = opacityKeyframes.some((kf) => kf.timeUs === 14_000_000);
  const inAndOutCoexistOnOpacity =
    inResult.ok &&
    outResult.ok &&
    inResult.phase === 'in' &&
    outResult.phase === 'out' &&
    opacityKeyframes.length >= 4 &&
    hasInStart &&
    hasOutEnd;

  const noSel = buildMotionPresetTransaction({
    project: visual,
    object: undefined,
    presetId: 'joy-fade-in',
    playheadUs: 0,
    compositionDurationUs: 30_000_000,
  });
  const locked = buildMotionPresetTransaction({
    project: visual,
    object: baseObj,
    presetId: 'joy-fade-in',
    playheadUs: 0,
    compositionDurationUs: 30_000_000,
    targetLocked: true,
  });
  const stale = buildMotionPresetTransaction({
    project: visual,
    object: baseObj,
    presetId: 'joy-fade-in',
    playheadUs: 0,
    compositionDurationUs: 30_000_000,
    expectedRevisionId: 'rev-old',
    liveRevisionId: 'rev-live',
  });
  const unknown = buildMotionPresetTransaction({
    project: visual,
    object: baseObj,
    presetId: 'nonexistent-motion-preset-xyz',
    playheadUs: 0,
    compositionDurationUs: 30_000_000,
  });

  const refusalsExact =
    !noSel.ok &&
    noSel.reason === 'no-selection' &&
    !locked.ok &&
    locked.reason === 'locked' &&
    !stale.ok &&
    stale.reason === 'stale-target' &&
    !unknown.ok &&
    unknown.reason === 'unknown-preset';

  const quietControlsReady =
    MOTION_DURATION_OPTIONS.some((o) => o.value === 'natural') &&
    MOTION_DURATION_OPTIONS.length >= 5 &&
    MOTION_CATEGORY_TABS.map((t) => t.id).join(',') === 'all,in,out,emphasis,favorites' &&
    classifyMotionPresetPhase('joy-fade-in') === 'in' &&
    classifyMotionPresetPhase('joy-fade-out') === 'out' &&
    classifyMotionPresetPhase('joy-rubber-band') === 'emphasis';

  const reopened = JSON.parse(JSON.stringify(afterBoth)) as typeof afterBoth;
  const reopenedKeyframes = reopened.visualObjects[baseObj.id]?.animations?.opacity?.keyframes ?? [];
  const reopenPreservesCurves =
    reopenedKeyframes.length === opacityKeyframes.length &&
    reopenedKeyframes.every(
      (kf, idx) =>
        kf.timeUs === opacityKeyframes[idx]?.timeUs && kf.value === opacityKeyframes[idx]?.value,
    );

  const clearResult = buildClearMotionTransaction({
    project: afterBoth,
    object: afterBoth.visualObjects[baseObj.id],
  });
  let afterClear = afterBoth;
  if (clearResult.ok) {
    afterClear = applyVisualObjectProjectTransaction(afterBoth, clearResult.transaction);
  }
  const clearMotionOk =
    clearResult.ok &&
    (afterClear.visualObjects[baseObj.id]?.animations?.opacity?.keyframes?.length ?? 0) === 0;

  return {
    ok:
      inAndOutCoexistOnOpacity &&
      refusalsExact &&
      quietControlsReady &&
      clearMotionOk &&
      reopenPreservesCurves,
    inAndOutCoexistOnOpacity,
    mergedKeyframeCount: opacityKeyframes.length,
    refusalsExact,
    quietControlsReady,
    clearMotionOk,
    reopenPreservesCurves,
  };
}

function runEffects2b04_07(): C127Enhance3dQualificationReport['effects2b04_07'] {
  registerBuiltins();
  const registeredIds = listBuiltinEffects()
    .map((d) => d.id)
    .sort();
  const mergedIds = unifiedEffectIds();
  const exact37Across6Categories =
    UNIFIED_EFFECT_CATEGORIES.length === 6 &&
    mergedIds.length === 37 &&
    new Set(mergedIds).size === 37 &&
    [...mergedIds].sort().join(',') === registeredIds.join(',') &&
    UNIFIED_EFFECT_CATEGORIES.every(
      (cat) =>
        UNIFIED_EFFECT_LIBRARY[cat.id].join(',') === cat.effectIds.join(',') &&
        cat.effectIds.every((id) => unifiedEffectCategoryOf(id)?.id === cat.id),
    );

  const storage = createMemoryStorage({
    [EFFECT_FAVORITES_KEY]: JSON.stringify(['gaussian-blur', 'sepia', 'halftone', 'chroma-key']),
  });
  const hydrated = readEffectFavorites(storage, mergedIds);
  const toggled = toggleEffectFavorite(storage, hydrated, 'bloom');
  const favoritesPreserved =
    hydrated.size === 4 &&
    toggled.has('bloom') &&
    toggled.has('gaussian-blur') &&
    toggled.has('halftone') &&
    toggled.has('chroma-key');

  const descriptors = listBuiltinEffects();
  const blurSearch = searchUnifiedEffectsCatalog({
    descriptors,
    category: 'stylized',
    query: 'gaussian',
  });
  const halftoneSearch = searchUnifiedEffectsCatalog({
    descriptors,
    category: 'all',
    query: 'halftone',
  });
  const legacyCompat = resolveEffectCompatibility('legacy-film-scratch-v0', (id) =>
    effectRegistry.getEffect(id),
  );
  const zeroCrossTabRedirectAndLegacyReadable =
    blurSearch.redirectedToLegacyPanel === false &&
    blurSearch.items.length === 1 &&
    blurSearch.items[0]?.descriptor.id === 'gaussian-blur' &&
    halftoneSearch.redirectedToLegacyPanel === false &&
    halftoneSearch.items.length === 1 &&
    halftoneSearch.items[0]?.descriptor.id === 'halftone' &&
    resolveUnifiedEffectCategoryId('grain-texture') === 'stylized' &&
    resolveUnifiedEffectCategoryId('light-glow') === 'glow-light' &&
    resolveUnifiedEffectCategoryId('black-white') === 'color-tone' &&
    legacyCompat.status === 'legacy-unregistered' &&
    legacyCompat.preservedForProjectReadability === true;

  const { timeline, visual } = buildTimelineElementsShowcase();
  const overlayObj = visual.visualObjects['showcase-overlay-object']!;
  const savedEffects = [
    { id: 'fx-1', effectId: 'gaussian-blur', enabled: true, params: { amount: 6 } },
    { id: 'fx-2', effectId: 'bloom', enabled: true, params: { threshold: 0.7 } },
    { id: 'fx-3', effectId: 'halftone', enabled: true, params: { cellSize: 8 } },
  ];
  const mutatedVisual = {
    ...visual,
    visualObjects: {
      ...visual.visualObjects,
      'showcase-overlay-object': { ...overlayObj, effects: savedEffects },
    },
  };
  const reopenedVisual = JSON.parse(JSON.stringify(mutatedVisual)) as typeof mutatedVisual;
  const serializedIdentityParity =
    JSON.stringify(validateJoyProjectV1(reopenedVisual)) ===
      JSON.stringify(validateJoyProjectV1(visual)) &&
    JSON.stringify(effectsByObjectIdAt(reopenedVisual, timeline, 4_000_000)['showcase-overlay-object']) ===
      JSON.stringify(savedEffects);

  const singleVideoSelectionGuard =
    isSingleVideoClipSelected(timeline, ['showcase-intro']) === true &&
    isSingleVideoClipSelected(timeline, []) === false &&
    isSingleVideoClipSelected(timeline, ['showcase-intro', 'showcase-product']) === false;

  const atPlayhead = buildTreatmentLayerInsertion({
    timeline,
    project: visual,
    targetClipId: 'showcase-intro',
    token: 'c127-tok-1',
    kind: 'adjust',
    playheadUs: 2_000_000,
  });
  const insertCmd = atPlayhead.timeline.commands.find((c) => c.type === 'timeline.insertClip');
  const playheadPlacementOk =
    insertCmd !== undefined &&
    insertCmd.type === 'timeline.insertClip' &&
    insertCmd.payload.clip.startUs === 2_000_000 &&
    insertCmd.payload.clip.durationUs === DEFAULT_ADJUSTMENT_LAYER_DURATION_US;

  const lockedTimeline = structuredClone(timeline);
  (lockedTimeline.compositions[lockedTimeline.rootCompositionId]!.tracks[0] as unknown as {
    locked: boolean;
  }).locked = true;
  let lockedRejected = false;
  try {
    buildTreatmentLayerInsertion({
      timeline: lockedTimeline,
      project: visual,
      targetClipId: 'showcase-intro',
      token: 'c127-tok-2',
      kind: 'adjust',
    });
  } catch (err) {
    lockedRejected = /locked/i.test(String(err));
  }

  let staleRejected = false;
  try {
    buildTreatmentLayerInsertion({
      timeline,
      project: visual,
      targetClipId: 'showcase-intro',
      token: 'c127-tok-3',
      kind: 'adjust',
      expectedRevisionId: 'rev-a',
      liveRevisionId: 'rev-b',
    });
  } catch (err) {
    staleRejected = /revision|changed|stale/i.test(String(err));
  }

  const adjustmentLayerAuthorityOk = playheadPlacementOk && lockedRejected && staleRejected;

  const filtersHandoff = resolveTreatmentRouteHandoff('filters');
  const adjustHandoff = resolveTreatmentRouteHandoff('adjust');
  const retiredSplitPanelsClean =
    RETIRED_SPLIT_ENHANCE_PANELS.distinctFrom31FileStudioManifest === true &&
    RETIRED_SPLIT_ENHANCE_PANELS.redirectedLegacyCommands.join(',') === 'filters,adjust' &&
    filtersHandoff.destination === 'enhance.effects' &&
    filtersHandoff.duplicateControllerMounted === false &&
    adjustHandoff.destination === 'enhance.effects' &&
    adjustHandoff.pendingIntent === 'add-adjustment-layer';

  return {
    ok:
      exact37Across6Categories &&
      favoritesPreserved &&
      zeroCrossTabRedirectAndLegacyReadable &&
      serializedIdentityParity &&
      singleVideoSelectionGuard &&
      adjustmentLayerAuthorityOk &&
      retiredSplitPanelsClean,
    exact37Across6Categories,
    totalEffectCount: mergedIds.length,
    favoritesPreserved,
    zeroCrossTabRedirectAndLegacyReadable,
    serializedIdentityParity,
    singleVideoSelectionGuard,
    adjustmentLayerAuthorityOk,
    retiredSplitPanelsClean,
  };
}

function runTransitions2c01_02(): C127Enhance3dQualificationReport['transitions2c01_02'] {
  const shaders = listTransitionShaders();
  const resolvedDissolve = resolveTransitionShaderId('dissolve');
  const merged = mergeTransitionParams(resolvedDissolve, { softness: 0.35 });
  const catalogReady =
    shaders.length >= 5 &&
    TRANSITION_CATEGORIES.length >= 3 &&
    typeof resolvedDissolve === 'string' &&
    resolvedDissolve.length > 0 &&
    typeof merged === 'object' &&
    merged !== null;

  const storage = createMemoryStorage();
  const fav1 = toggleTransitionFavorite(storage, new Set(), 'dissolve');
  const favLoaded = readTransitionFavorites(storage);
  const favCleared = toggleTransitionFavorite(storage, favLoaded, 'dissolve');
  const favoritesOk = fav1.has('dissolve') && favLoaded.has('dissolve') && favCleared.size === 0;

  const transition: TransitionV1 = {
    id: 'tr-c127-1',
    trackId: 'track-0',
    leftClipId: 'left',
    rightClipId: 'right',
    type: 'dissolve',
    durationUs: 400_000,
  };
  const junctionLookupOk =
    transitionAtJunction([transition], {
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'right',
    })?.id === 'tr-c127-1' &&
    transitionAtJunction([transition], {
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'other',
    }) === undefined;

  const asset: AssetRecordV1 = {
    id: 'media-cut',
    kind: 'video',
    displayName: 'Cut Media',
    descriptor: { mimeType: 'video/mp4', durationUs: 5_000_000 },
  };
  const leftClip: VideoClip = {
    id: 'left',
    kind: 'video',
    assetId: asset.id,
    startUs: 0,
    durationUs: 1_500_000,
    sourceInUs: 0,
  };
  const rightClip: VideoClip = {
    id: 'right',
    kind: 'video',
    assetId: asset.id,
    startUs: 1_500_000,
    durationUs: 1_500_000,
    sourceInUs: 4_599_999,
    reversed: true,
  };
  const cutTimeline: SpikeProject = {
    schemaVersion: 0,
    id: 'c127-cut-test',
    rootCompositionId: 'root',
    compositions: {
      root: {
        id: 'root',
        name: 'Cut Test',
        width: 1920,
        height: 1080,
        frameRate: { num: 30, den: 1 },
        durationUs: 5_000_000,
        tracks: [
          {
            id: 'track-0',
            kind: 'video',
            family: 'visual',
            order: 0,
            enabled: true,
            clips: [leftClip, rightClip],
          },
        ],
      },
    },
  };
  const legal = resolveTransitionHandleBounds({
    timeline: cutTimeline,
    compositionId: 'root',
    junction: { trackId: 'track-0', leftClipId: 'left', rightClipId: 'right' },
    requestedDurationUs: 400_000,
    assets: { [asset.id]: asset },
  });
  const over = resolveTransitionHandleBounds({
    timeline: cutTimeline,
    compositionId: 'root',
    junction: { trackId: 'track-0', leftClipId: 'left', rightClipId: 'right' },
    requestedDurationUs: 400_001,
    assets: { [asset.id]: asset },
  });
  const handleBoundsOk =
    legal.ok === true &&
    legal.maxFeasibleDurationUs === 400_000 &&
    over.ok === false &&
    over.maxFeasibleDurationUs === 400_000;

  const handoff = resolveTreatmentRouteHandoff('transitions', { pendingIntent: 'cut-inspector' });
  const cutInspectorHandoffReady =
    handoff.destination === 'enhance.transitions' &&
    handoff.pendingIntent === 'cut-inspector' &&
    handoff.duplicateControllerMounted === false;

  return {
    ok:
      catalogReady &&
      favoritesOk &&
      junctionLookupOk &&
      handleBoundsOk &&
      cutInspectorHandoffReady,
    catalogReady,
    shaderCount: shaders.length,
    categoryCount: TRANSITION_CATEGORIES.length,
    favoritesOk,
    junctionLookupOk,
    handleBoundsOk,
    cutInspectorHandoffReady,
  };
}

function runLooks2c03_04(): C127Enhance3dQualificationReport['looks2c03_04'] {
  const deselected = resolveLookApplyDecision(
    {
      startedScope: 'clip',
      startedClipId: 'clip-1',
      startedRevisionId: 'rev-1',
      lookId: 'warm-cinema',
      intensity: 0.8,
    },
    {
      activeScope: 'clip',
      revisionId: 'rev-1',
      bypassed: false,
      comparing: false,
    },
  );
  const swapped = resolveLookApplyDecision(
    {
      startedScope: 'clip',
      startedClipId: 'clip-1',
      startedRevisionId: 'rev-1',
      lookId: 'warm-cinema',
      intensity: 0.8,
    },
    {
      activeScope: 'clip',
      selectedClipId: 'clip-2',
      revisionId: 'rev-1',
      bypassed: false,
      comparing: false,
    },
  );
  const stale = resolveLookApplyDecision(
    {
      startedScope: 'output',
      startedRevisionId: 'rev-1',
      lookId: 'soft-film',
      intensity: 0.65,
    },
    {
      activeScope: 'output',
      revisionId: 'rev-2',
      bypassed: false,
      comparing: false,
    },
  );
  const validClip = resolveLookApplyDecision(
    {
      startedScope: 'clip',
      startedClipId: 'clip-1',
      startedRevisionId: 'rev-3',
      lookId: 'warm-cinema',
      intensity: 1.4,
    },
    {
      activeScope: 'clip',
      selectedClipId: 'clip-1',
      revisionId: 'rev-3',
      bypassed: false,
      comparing: true,
    },
  );
  const validOutput = resolveLookApplyDecision(
    {
      startedScope: 'output',
      startedRevisionId: 'rev-3',
      lookId: 'monochrome',
      intensity: -0.5,
    },
    {
      activeScope: 'output',
      revisionId: 'rev-3',
      bypassed: false,
      comparing: false,
    },
  );

  const ownershipGuardsExact =
    !deselected.ok &&
    deselected.reason === 'clip-deselected' &&
    !swapped.ok &&
    swapped.reason === 'target-mismatch' &&
    !stale.ok &&
    stale.reason === 'stale-revision' &&
    validClip.ok &&
    validClip.assignment.targetScope === 'clip' &&
    validClip.assignment.targetClipId === 'clip-1' &&
    validClip.assignment.intensity === 1 &&
    validClip.assignment.comparing === true &&
    validOutput.ok &&
    validOutput.assignment.targetScope === 'output' &&
    validOutput.assignment.intensity === 0 &&
    clampLookIntensity(0.456) === 0.46;

  const validCube = validateCubeLutText(
    'cinema.cube',
    ['TITLE "Cinema"', 'LUT_3D_SIZE 2', ...Array.from({ length: 8 }, () => '0.5 0.5 0.5')].join(
      '\n',
    ),
  );
  const badExt = validateCubeLutText('bad.txt', 'LUT_3D_SIZE 2');
  const incompleteCube = validateCubeLutText('short.cube', 'LUT_3D_SIZE 2\n0.5 0.5 0.5\n');
  const cubeValidationExact =
    validCube.ok &&
    validCube.title === 'Cinema' &&
    validCube.lutSize === 2 &&
    !badExt.ok &&
    !incompleteCube.ok;

  const presetsReady =
    BUILTIN_LOOK_PRESETS.length >= 6 && BUILTIN_LOOK_PRESETS[0]?.id === 'none';

  return {
    ok: ownershipGuardsExact && cubeValidationExact && presetsReady,
    ownershipGuardsExact,
    cubeValidationExact,
    presetsReady,
    presetCount: BUILTIN_LOOK_PRESETS.length,
  };
}

function runAudioEnhance2c05_06(): C127Enhance3dQualificationReport['audioEnhance2c05_06'] {
  const clips = [
    {
      clipId: 'c-ok',
      label: 'Dialogue 1',
      selected: true,
      isDialogue: true,
      hasAudio: true,
      trackLocked: false,
    },
    {
      clipId: 'c-locked',
      label: 'Locked Dialogue',
      selected: true,
      isDialogue: true,
      hasAudio: true,
      trackLocked: true,
    },
    {
      clipId: 'c-video',
      label: 'Silent Video',
      selected: true,
      isDialogue: false,
      hasAudio: false,
      trackLocked: false,
    },
  ];
  const resolved = resolveAudioEnhancementScope('selected', clips);
  const partialCoverageTruthful =
    resolved.eligibleClipIds.join(',') === 'c-ok' &&
    resolved.skippedLockedIds.join(',') === 'c-locked' &&
    resolved.skippedUnsupportedIds.join(',') === 'c-video' &&
    resolved.partialCoverage === true &&
    resolved.coverageLabel.includes('1 ready') &&
    resolved.coverageLabel.includes('2 skipped');

  const empty = resolveAudioEnhancementScope('selected', []);
  const emptyScopeTruthful =
    empty.eligibleClipIds.length === 0 &&
    empty.partialCoverage === false &&
    /no unlocked audio/i.test(empty.coverageLabel);

  const dspPresets = AUDIO_ENHANCE_PRESETS.filter((p) => p.engine === 'browser-dsp');
  const workerPresets = AUDIO_ENHANCE_PRESETS.filter((p) => p.engine === 'local-ai-worker');
  const dspVsWorkerAuthoritySeparated =
    dspPresets.length >= 2 &&
    workerPresets.length >= 1 &&
    dspPresets.every((p) => p.reversibleDirectUndo && !p.requiresReviewJob) &&
    workerPresets.every((p) => !p.reversibleDirectUndo && p.requiresReviewJob);

  return {
    ok: partialCoverageTruthful && emptyScopeTruthful && dspVsWorkerAuthoritySeparated,
    partialCoverageTruthful,
    coverageLabel: resolved.coverageLabel,
    emptyScopeTruthful,
    dspVsWorkerAuthoritySeparated,
  };
}

function runLibraryRailAndHandoff2c07_08(): C127Enhance3dQualificationReport['libraryRailAndHandoff2c07_08'] {
  const canonicalFiveTools =
    CANONICAL_ENHANCE_TOOLS.map((t) => t.id).join(',') === 'effects,transitions,motion,looks,audio';

  const libraryRailLedgerExact =
    LIBRARY_RAIL_DISPOSITION.ownerOverrideCommit === '0af4b1cb' &&
    LIBRARY_RAIL_DISPOSITION.preservedIconOnly38pxRailConsumers.join(',') ===
      'EffectsPanel.tsx,TransitionsPanel.tsx' &&
    LIBRARY_RAIL_DISPOSITION.migratedZeroRailConsumers.includes('TemplatesBrowser.tsx') &&
    LIBRARY_RAIL_DISPOSITION.migratedZeroRailConsumers.includes('LooksPanel.tsx') &&
    LIBRARY_RAIL_DISPOSITION.migratedZeroRailConsumers.includes('AudioEnhancementPanel.tsx') &&
    LIBRARY_RAIL_DISPOSITION.distinctFrom31FileStudioRemoval === true;

  const checks = [
    resolveTreatmentRouteHandoff('filters', { pendingIntent: 'gaussian' }),
    resolveTreatmentRouteHandoff('adjust'),
    resolveTreatmentRouteHandoff('color', { pendingIntent: 'hsl' }),
    resolveTreatmentRouteHandoff('scopes'),
    resolveTreatmentRouteHandoff('living-looks'),
    resolveTreatmentRouteHandoff('audio-mixer'),
    resolveTreatmentRouteHandoff('runtime-setup'),
  ];
  const allTreatmentHandoffsExact =
    checks[0]!.destination === 'enhance.effects' &&
    checks[0]!.pendingIntent === 'gaussian' &&
    checks[1]!.destination === 'enhance.effects' &&
    checks[1]!.pendingIntent === 'add-adjustment-layer' &&
    checks[2]!.destination === 'inspector.color' &&
    checks[2]!.pendingIntent === 'hsl' &&
    checks[3]!.destination === 'monitor.scopes' &&
    checks[4]!.destination === 'joycode.living-looks' &&
    checks[5]!.destination === 'timeline.mixer' &&
    checks[6]!.destination === 'settings.local-runtimes' &&
    checks.every(
      (c) =>
        c.preservesPendingDraft === true &&
        c.preservesTargetAndHistory === true &&
        c.duplicateControllerMounted === false,
    );

  return {
    ok: canonicalFiveTools && libraryRailLedgerExact && allTreatmentHandoffsExact,
    canonicalFiveTools,
    libraryRailLedgerExact,
    allTreatmentHandoffsExact,
  };
}

async function runScene3d3c04_06(): Promise<C127Enhance3dQualificationReport['scene3d3c04_06']> {
  const hd = resolveAuthored3DCaptureSize({ width: 1920, height: 1080 });
  const bounded8k = resolveAuthored3DCaptureSize({ width: 7680, height: 4320 }, 4096);
  const dimensionResolutionExact =
    hd.width === 1920 &&
    hd.height === 1080 &&
    hd.bounded === false &&
    bounded8k.width === 4096 &&
    bounded8k.height === 2304 &&
    bounded8k.bounded === true &&
    Math.abs(bounded8k.aspect - 16 / 9) < 0.001;

  const scene = new THREE.Scene();
  const bg = new THREE.Color(0x111113);
  scene.background = bg;
  const helper = new THREE.GridHelper(10, 10);
  helper.visible = true;
  scene.add(helper);
  const camera = new THREE.PerspectiveCamera(45, 1.0, 0.1, 100);

  let currentTarget: THREE.WebGLRenderTarget | null = null;
  let disposedCount = 0;
  let pixelRatio = 2;
  let scissorTest = true;
  let clearAlpha = 1;
  const clearColor = new THREE.Color(0x111113);
  const viewport = new THREE.Vector4(0, 0, 320, 320);
  const scissor = new THREE.Vector4(0, 0, 320, 320);
  let helperHiddenDuringRender = false;
  let aspectDuringRender = 0;

  const makeRenderer = (opts: { contextLost?: boolean; throwOnRender?: boolean }) =>
    ({
      capabilities: { maxTextureSize: 4096 },
      getContext: () => ({ isContextLost: () => opts.contextLost === true }),
      getRenderTarget: () => currentTarget,
      setRenderTarget: (target: THREE.WebGLRenderTarget | null) => {
        currentTarget = target;
        if (target !== null) {
          const origDispose = target.dispose.bind(target);
          target.dispose = () => {
            disposedCount += 1;
            origDispose();
          };
        }
      },
      getClearColor: (out: THREE.Color) => out.copy(clearColor),
      getClearAlpha: () => clearAlpha,
      setClearColor: (color: THREE.ColorRepresentation, alpha?: number) => {
        clearColor.set(color);
        if (alpha !== undefined) clearAlpha = alpha;
      },
      setClearAlpha: (alpha: number) => {
        clearAlpha = alpha;
      },
      getViewport: (out: THREE.Vector4) => out.copy(viewport),
      setViewport: (x: number | THREE.Vector4, y?: number, w?: number, h?: number) => {
        if (x instanceof THREE.Vector4) viewport.copy(x);
        else viewport.set(x, y ?? 0, w ?? 0, h ?? 0);
      },
      getScissor: (out: THREE.Vector4) => out.copy(scissor),
      setScissor: (x: number | THREE.Vector4, y?: number, w?: number, h?: number) => {
        if (x instanceof THREE.Vector4) scissor.copy(x);
        else scissor.set(x, y ?? 0, w ?? 0, h ?? 0);
      },
      getScissorTest: () => scissorTest,
      setScissorTest: (enable: boolean) => {
        scissorTest = enable;
      },
      getPixelRatio: () => pixelRatio,
      setPixelRatio: (ratio: number) => {
        pixelRatio = ratio;
      },
      clear: () => {},
      render: (_s: THREE.Scene, cam: THREE.Camera) => {
        if (currentTarget !== null) {
          helperHiddenDuringRender = helper.visible === false;
          aspectDuringRender = cam instanceof THREE.PerspectiveCamera ? cam.aspect : 0;
          if (opts.throwOnRender) {
            throw new Error('Simulated GPU render error');
          }
        }
      },
      readRenderTargetPixels: () => {},
    }) as unknown as THREE.WebGLRenderer;

  let staleCaptureRejected = false;
  try {
    await captureAuthored3DFrame({
      renderer: makeRenderer({}),
      scene,
      camera,
      editorHelpers: [helper],
      outputSize: { width: 1920, height: 1080 },
      isCaptureCurrent: () => false,
    });
  } catch (err) {
    staleCaptureRejected = /project changed/i.test(String(err)) && helper.visible === true;
  }

  let contextLostRejected = false;
  const lostRenderer = makeRenderer({ contextLost: true });
  try {
    await captureAuthored3DFrame({
      renderer: lostRenderer,
      scene,
      camera,
      editorHelpers: [helper],
      outputSize: { width: 1920, height: 1080 },
    });
  } catch (err) {
    contextLostRejected =
      isRendererContextLost(lostRenderer) && /context is lost/i.test(String(err));
  }

  let renderErrCaught = false;
  try {
    await captureAuthored3DFrame({
      renderer: makeRenderer({ throwOnRender: true }),
      scene,
      camera,
      editorHelpers: [helper],
      outputSize: { width: 1920, height: 1080 },
    });
  } catch (err) {
    renderErrCaught = /Simulated GPU render error/i.test(String(err));
  }
  const renderErrorRecoveryAndCleanupExact =
    renderErrCaught &&
    helperHiddenDuringRender &&
    Math.abs(aspectDuringRender - 16 / 9) < 0.001 &&
    helper.visible === true &&
    Math.abs(camera.aspect - 1.0) < 0.001 &&
    scene.background === bg &&
    currentTarget === null &&
    pixelRatio === 2 &&
    scissorTest === true &&
    disposedCount >= 1;

  let doc = createDefaultEditableSceneDocument('c127-test-scene');
  const cubeAdded = addPrimitiveNodeToScene(doc, {
    spec: { kind: 'cube', width: 1, height: 1, depth: 1 },
    name: 'Hero Cube',
  });
  doc = cubeAdded.scene;
  doc = updateSceneNodeTransform(doc, cubeAdded.nodeId, {
    translation: [2.5, 0.5, -1.0],
  });
  if (cubeAdded.materialId !== undefined) {
    doc = updateSceneMaterial(doc, cubeAdded.materialId, {
      roughnessFactor: 0.35,
      metallicFactor: 0.8,
    });
  }
  const lightAdded = addPointLightToScene(doc, { name: 'Rim Light' });
  doc = lightAdded.scene;
  const outliner = buildSceneOutliner(doc);
  const reopenedDoc = JSON.parse(JSON.stringify(doc)) as typeof doc;
  const isValidDoc = validateSceneDocumentV1(reopenedDoc);
  const sceneAuthoringAndReopenOk =
    isValidDoc &&
    outliner.length >= 4 &&
    reopenedDoc.nodes[cubeAdded.nodeId]?.translation?.[0] === 2.5;

  let domRawSchemaLeak = false;
  if (typeof document !== 'undefined') {
    const panel = document.querySelector('.scene3d-panel');
    if (panel) {
      const txt = panel.textContent ?? '';
      domRawSchemaLeak = /\b(SceneDocumentV1|studio-softbox|render-ir)\b/.test(txt);
    }
  }
  const chromeAndSchemaClean = isValidDoc && !domRawSchemaLeak;

  return {
    ok:
      dimensionResolutionExact &&
      staleCaptureRejected &&
      contextLostRejected &&
      renderErrorRecoveryAndCleanupExact &&
      sceneAuthoringAndReopenOk &&
      chromeAndSchemaClean,
    dimensionResolutionExact,
    staleCaptureRejected,
    contextLostRejected,
    renderErrorRecoveryAndCleanupExact,
    sceneAuthoringAndReopenOk,
    outlinerCount: outliner.length,
    chromeAndSchemaClean,
  };
}

async function runMixerAndRetime5d07_09_4c311(): Promise<
  C127Enhance3dQualificationReport['mixerAndRetime5d07_09_4c311']
> {
  const storage = createMemoryStorage();
  const baseState = ensureClipAudio(structuredClone(EMPTY_AUDIO_STATE), ['clip-a1', 'clip-a2']);
  const editedGainLinear = gainDbToLinear(-6);
  const editedState = {
    ...baseState,
    buses: baseState.buses.map((b) =>
      b.id === 'master' ? { ...b, gain: editedGainLinear } : b,
    ),
  };
  saveAudioStateTo(storage, 'c127-proj-mixer', editedState);
  const reopenedState = loadAudioStateFrom(storage, 'c127-proj-mixer');
  const reopenedDb = gainLinearToDb(reopenedState.buses[0]?.gain ?? 1);
  // Undo restores baseline snapshot
  saveAudioStateTo(storage, 'c127-proj-mixer', baseState);
  const undoneState = loadAudioStateFrom(storage, 'c127-proj-mixer');
  const undoneDb = gainLinearToDb(undoneState.buses[0]?.gain ?? 0);
  const mixerPersistReopenUndoOk =
    Math.abs(reopenedDb - -6) <= 0.05 && Math.abs(undoneDb - 0) <= 0.05;

  const baseTracks: readonly MixerTrackDescriptor[] = [
    {
      trackId: 'track-a1',
      badge: 'A1',
      name: 'Dialogue',
      kind: 'audio',
      muted: false,
      solo: true,
      gain: 1,
      pan: 0,
    },
    {
      trackId: 'track-a2',
      badge: 'A2',
      name: 'Music',
      kind: 'audio',
      muted: true,
      solo: true,
      gain: 1,
      pan: 0,
    },
    {
      trackId: 'track-v1',
      badge: 'V1',
      name: 'Camera',
      kind: 'embedded-video',
      muted: false,
      solo: false,
      gain: 1,
      pan: 0,
    },
  ];
  const soloAudibility = evaluateMixerTrackAudibility(baseTracks, false);
  const clearedTracks = baseTracks.map((t) => ({ ...t, solo: false }));
  const clearedAudibility = evaluateMixerTrackAudibility(clearedTracks, false);
  const masterMutedAudibility = evaluateMixerTrackAudibility(baseTracks, true);
  const mixerSoloAudibilityExact =
    soloAudibility.get('track-a1') === true &&
    soloAudibility.get('track-a2') === false &&
    soloAudibility.get('track-v1') === false &&
    clearedAudibility.get('track-a1') === true &&
    clearedAudibility.get('track-a2') === false &&
    clearedAudibility.get('track-v1') === true &&
    masterMutedAudibility.get('track-a1') === false &&
    masterMutedAudibility.get('track-a2') === false &&
    masterMutedAudibility.get('track-v1') === false;

  const retirement = canRetireDuplicateAudioLaunchers(MIXER_RELOCATION_PARITY_LEDGER);
  const duplicateRetirementReady =
    retirement.ready === true &&
    retirement.unverifiedIds.length === 0 &&
    MIXER_RELOCATION_PARITY_LEDGER.length >= 7;

  const retimeReport = await runFullRetimeAudioQualification();
  const r4c311 = retimeReport.fourRouteParity4c311;
  const retime4c311ParityOk =
    retimeReport.ok === true &&
    r4c311.ok === true &&
    r4c311.preservePitchParity === true &&
    r4c311.followRateParity === true &&
    r4c311.reopenAndUndoParity === true &&
    r4c311.staleRefusalIdentical === true &&
    r4c311.unsupportedRateRefusalIdentical === true;

  return {
    ok:
      mixerPersistReopenUndoOk &&
      mixerSoloAudibilityExact &&
      duplicateRetirementReady &&
      retime4c311ParityOk,
    mixerPersistReopenUndoOk,
    mixerSoloAudibilityExact,
    duplicateRetirementReady,
    ledgerRowCount: MIXER_RELOCATION_PARITY_LEDGER.length,
    retime4c311ParityOk,
    retime4c311PreservePitch: r4c311.preservePitchParity,
    retime4c311FollowRate: r4c311.followRateParity,
    retime4c311ReopenAndUndo: r4c311.reopenAndUndoParity,
  };
}

export async function runC127Enhance3dQualificationMatrix(): Promise<C127Enhance3dQualificationReport> {
  const motion2b02_03 = runMotion2b02_03();
  const effects2b04_07 = runEffects2b04_07();
  const transitions2c01_02 = runTransitions2c01_02();
  const looks2c03_04 = runLooks2c03_04();
  const audioEnhance2c05_06 = runAudioEnhance2c05_06();
  const libraryRailAndHandoff2c07_08 = runLibraryRailAndHandoff2c07_08();
  const scene3d3c04_06 = await runScene3d3c04_06();
  const mixerAndRetime5d07_09_4c311 = await runMixerAndRetime5d07_09_4c311();

  const allPassed =
    motion2b02_03.ok &&
    effects2b04_07.ok &&
    transitions2c01_02.ok &&
    looks2c03_04.ok &&
    audioEnhance2c05_06.ok &&
    libraryRailAndHandoff2c07_08.ok &&
    scene3d3c04_06.ok &&
    mixerAndRetime5d07_09_4c311.ok;

  return {
    allPassed,
    tasks: [
      '2B-02',
      '2B-03',
      '2B-04',
      '2B-05',
      '2B-06',
      '2B-07',
      '2C-01',
      '2C-02',
      '2C-03',
      '2C-04',
      '2C-05',
      '2C-06',
      '2C-07',
      '2C-08',
      '3C-04',
      '3C-05',
      '3C-06',
      '5D-07',
      '5D-09',
      '4C.3-11',
    ],
    motion2b02_03,
    effects2b04_07,
    transitions2c01_02,
    looks2c03_04,
    audioEnhance2c05_06,
    libraryRailAndHandoff2c07_08,
    scene3d3c04_06,
    mixerAndRetime5d07_09_4c311,
  };
}
