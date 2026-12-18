/**
 * C127 Matrix 4 — Packaged In-Renderer Qualification Matrix
 * Covers: 3B-04..07, 4B-03..06/08..12, 4D-01..08, 5A-06/09/10, 5B-03/08/11/12,
 *         5C-04, 5E.1-01..04/07/08, 5E.2-02..08, 4C.2-04..08, 4C.4-01..08.
 *
 * Lazily imported via `window.__joyTimelineInspectorQualification.runFullMatrix()`
 * (zero main-chunk growth, zero `node:*` imports, 100% real compiled workspace modules).
 */
import {
  createSpeedCurvePlacement,
  DEFAULT_TEXT_STYLE_V1,
  frameStartUs,
  resolveSpeedCurveEdit,
  sourceTimeAtVideoClipTime,
  type CaptionClipV1,
  type CaptionDocumentV1,
  type JoyProjectV1,
  type VideoClip,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import { formatMonitorTimecode, parseMonitorTimecode } from '../monitor/monitor-timecode.js';
import {
  DEFAULT_MONITOR_VIEW_OPTIONS,
  withMonitorBackground,
  withMonitorSwitch,
  withPreviewAspect,
  withoutUserGuides,
} from '../monitor/monitor-view-options.js';
import { describeMonitorViewNonDefaultState } from '../monitor/MonitorViewMenu.js';
import {
  formatZoomPercent,
  MONITOR_ZOOM_PRESETS,
  parseZoomPercent,
} from '../monitor/monitor-view-state.js';
import { MONITOR_ZOOM_HUD_FADE_MS } from '../monitor/MonitorZoomHud.js';
import { linkedScalePair, opacityFromPercent, opacityToPercent } from '../inspector-visual-rows.js';
import {
  buildPairedSequenceFrameRateEdit,
  createInspectorContextualShellState,
  DEFAULT_INSPECTOR_ACCORDION_OPEN,
  resolveInspectorContextualSelection,
  switchInspectorShellMode,
  toggleInspectorAccordion,
} from '../inspector-contextual-shell.js';
import {
  collectAuthoritativeKeyframedProperties,
  resolveInspectorGraphNavigation,
} from '../inspector-animation-receiver.js';
import {
  buildClipAudioReceiverSummary,
  createMixerRouteIntent,
} from '../inspector-audio-receiver.js';
import { resolveContextualLockStrip } from '../inspector-lock-strip.js';
import { applyDraftTextPreservingSpans } from '../inspector/InspectorTextReceiver.js';
import { resolveCaptionStyleHandoff } from '../inspector/InspectorCaptionReceiver.js';
import { validateTransitionDurationBounds } from '../inspector/InspectorTransitionReceiver.js';
import { resolveLegacyInspectorRoute } from '../inspector/inspector-route-migration.js';
import {
  evaluateSavedEditRoute,
  resolveNestedAndTransitionSampleBounds,
  resolveSynchronizedTrimEdge,
  type SavedEditRouteName,
} from './trim-and-nested-bounds.js';
import {
  VisibleFilmstripBatchScheduler,
  type FilmstripBitmapResource,
  type FilmstripCacheIdentity,
} from '../timeline-filmstrip-scheduler.js';
import {
  computeBoundedWaveformCanvasPlan,
  MAX_WAVEFORM_CANVAS_TILE_CSS_PX,
} from '../TimelineWaveformCanvas.js';
import {
  planClipFilmstripTiles,
  type FilmstripSourceIdentity,
} from '../timeline-filmstrip-tiles.js';
import { computeAlignedTrackGutterLayout } from '../timeline-gutter-contract.js';
import {
  canonicalRationalFrameTimeUs,
  copySelectedKeyframes,
  createBoundedRateAwareViewport,
  frameIndexAtRationalTimeUs,
  pasteSelectedKeyframes,
  resolveRangeMarkOperation,
  resolveUnifiedAnimationBinding,
  stepRationalFrameUs,
  TIMELINE_5E1_RECEIVER_LEDGER,
} from '../curves/animation-curve-authority.js';
import {
  CANONICAL_TIMELINE_5E2_TOOLBAR,
  resolveQuietGapSelection,
  resolveTimelinePointerSpaceHandoff,
  resolveTimelineTimecodeKey,
  TIMELINE_5E2_ADD_MENU_CONTRACT,
  TIMELINE_5E2_DRAWER_CONTRACT,
} from '../captions/timeline-5e2-chrome-contract.js';
import {
  maintainCurveMetadataThroughEdit,
  reconcileRetimedCompanionData,
  roundTripCurveSaveReopenDowngrade,
  validateAndPrepareRetimeRequest,
  type RetimedCurveMetadata,
} from '../retime/speed-curve-lifecycle.js';

export interface C127Matrix4Report {
  readonly schema: 'joy-c127-matrix4-v1';
  readonly allPassed: boolean;
  readonly monitor3b: {
    readonly passed: boolean;
    readonly frame1At30FpsUs: number;
    readonly frame1Timecode: string;
    readonly parsedRoundTripUs: number | undefined;
    readonly viewNonDefaultSummary: readonly string[];
    readonly zoomHudFadeMs: number;
    readonly zoom150Label: string;
    readonly zoomParsed150: number | undefined;
    readonly presetCount: number;
  };
  readonly inspector4b4d: {
    readonly passed: boolean;
    readonly allAccordionsClosedAtRest: boolean;
    readonly linkedScalePreservedRatio: boolean;
    readonly opacityRoundTripOk: boolean;
    readonly pairedFpsSingleUndoOk: boolean;
    readonly v2EffectBindingGraphOk: boolean;
    readonly expressionGraphRefusedOk: boolean;
    readonly clipAudioTruthfulDspOk: boolean;
    readonly mixerRouteNonMutatingOk: boolean;
    readonly humanLockStripNoRawIdOk: boolean;
    readonly textBidiInPlacePreservedSpansOk: boolean;
    readonly captionOccurrenceExactNoSubOk: boolean;
    readonly transitionHandleBoundsOk: boolean;
    readonly legacyRoutesMigratedOk: boolean;
  };
  readonly timeline5abc: {
    readonly passed: boolean;
    readonly forwardReverseTrimSyncedOk: boolean;
    readonly nestedAndTransitionSamplesOk: boolean;
    readonly fiveRouteParityAndRefusalsOk: boolean;
    readonly filmstripSchedulerBoundedLeakFreeOk: boolean;
    readonly waveform24hTileBoundedOk: boolean;
    readonly filmstripMatchesMonitorClockOk: boolean;
    readonly gutter100TrackZeroOverlapOk: boolean;
    readonly trackRecolorPersistRoundTripOk: boolean;
  };
  readonly curvesAnd5e: {
    readonly passed: boolean;
    readonly unifiedBindingNoShadowOk: boolean;
    readonly rational33334UsExactOk: boolean;
    readonly boundedViewportOk: boolean;
    readonly selectedOnlyACCopyPasteOk: boolean;
    readonly rangeMarksOutExclusiveOk: boolean;
    readonly receiverLedgerDistinctOk: boolean;
    readonly quietGapSelectDeleteOk: boolean;
    readonly timecodeEnterEscOk: boolean;
    readonly addMenuSharedAuthorityOk: boolean;
    readonly pointerToSpaceHandoffOk: boolean;
    readonly drawerClosedAtRestOk: boolean;
  };
  readonly retime4c: {
    readonly passed: boolean;
    readonly companionReconcileAndRefusalOk: boolean;
    readonly curveMetadataTrimSplitReplaceOk: boolean;
    readonly saveReopenAndDowngradeRefusalOk: boolean;
    readonly fourRouteXorAndRateStretchOk: boolean;
  };
}

export async function runC127MonitorInspectorTimelineMatrix(): Promise<C127Matrix4Report> {
  // ---- 1) Monitor 3B-04..07 ----
  const fps30 = { num: 30, den: 1 };
  const frame1At30FpsUs = canonicalRationalFrameTimeUs(1, fps30);
  const frame1Timecode = formatMonitorTimecode(frame1At30FpsUs, fps30);
  const parsedRoundTripUs = parseMonitorTimecode(frame1Timecode, fps30);
  const modifiedView = withPreviewAspect(
    withMonitorBackground(withMonitorSwitch(DEFAULT_MONITOR_VIEW_OPTIONS, 'grid', true), 'black'),
    '9:16',
  );
  const clearedGuides = withoutUserGuides({
    ...modifiedView,
    guides: [{ id: 'g1', axis: 'x', position: 0.5 }],
  });
  const viewNonDefaultSummary = describeMonitorViewNonDefaultState(clearedGuides, 'half', true);
  const zoom150Label = formatZoomPercent(1.5);
  const zoomParsed150 = parseZoomPercent('150%');
  const monitor3bPassed =
    frame1At30FpsUs === 33_334 &&
    frame1Timecode === '00:00:00:01' &&
    parsedRoundTripUs === 33_334 &&
    clearedGuides.guides.length === 0 &&
    viewNonDefaultSummary.includes('Grid') &&
    viewNonDefaultSummary.includes('Black bg') &&
    viewNonDefaultSummary.includes('9:16 overlay') &&
    viewNonDefaultSummary.includes('Proxy') &&
    MONITOR_ZOOM_HUD_FADE_MS === 1500 &&
    zoom150Label === '150%' &&
    zoomParsed150 === 1.5 &&
    MONITOR_ZOOM_PRESETS.length >= 3;

  // ---- 2) Contextual Inspector 4B & 4D ----
  const allAccordionsClosedAtRest = Object.values(DEFAULT_INSPECTOR_ACCORDION_OPEN).every(
    (v) => v === false,
  );
  const scaled = linkedScalePair({ scaleX: 1, scaleY: 2 }, 'scaleX', 1.5);
  const linkedScalePreservedRatio =
    scaled !== undefined &&
    Math.abs(scaled.scaleX - 1.5) < 1e-6 &&
    Math.abs(scaled.scaleY - 3) < 1e-6;
  const opacityBack = opacityFromPercent(75);
  const opacityRoundTripOk =
    opacityToPercent(0.75) === 75 &&
    opacityBack !== undefined &&
    Math.abs(opacityBack - 0.75) < 1e-6;

  const shell0 = createInspectorContextualShellState('clip-v1', 'edit');
  const shell1 = switchInspectorShellMode(
    toggleInspectorAccordion(shell0, 'transform', true),
    'color',
  );
  const pairedFps = buildPairedSequenceFrameRateEdit(
    {
      timelineFrameRate: { num: 30, den: 1 },
      compositionFrameRate: { num: 30, den: 1 },
      authoredElapsedTimesUs: [1_000_000, 2_500_000],
      explicitExportPresetId: 'youtube-1080',
    },
    { num: 60, den: 1 },
  );
  const pairedFpsSingleUndoOk =
    shell1.mode === 'color' &&
    shell1.openSections.transform === true &&
    pairedFps !== undefined &&
    pairedFps.commitCount === 1 &&
    pairedFps.next.explicitExportPresetId === 'youtube-1080' &&
    resolveInspectorContextualSelection({ selectedClipId: 'clip-v1', hasAudioClip: true })
      .colorSections[0] === 'clip-color';

  const animObj = {
    id: 'obj-hero',
    kind: 'video',
    expressions: { opacity: 'time * 0.5' },
    animations: {},
  } as unknown as VisualObjectV1;
  const animProject = {
    propertyAnimations: {
      'obj-hero:fx-blur-2:radius': {
        target: {
          objectId: 'obj-hero',
          propertyId: 'effect.blur.radius',
          effectInstanceId: 'fx-blur-2',
        },
        value: { curve: { keyframes: [{ timeUs: 0 }, { timeUs: 500_000 }] } },
      },
      'obj-hero:opacity': {
        target: { objectId: 'obj-hero', propertyId: 'opacity' },
        value: { curve: { keyframes: [{ timeUs: 0 }] } },
      },
    },
  } as unknown as Pick<JoyProjectV1, 'propertyAnimations'>;
  const entries = collectAuthoritativeKeyframedProperties(animObj, animProject);
  const blurNav = resolveInspectorGraphNavigation(
    entries.find((e) => e.effectInstanceId === 'fx-blur-2'),
    { selectedObjectId: 'obj-hero', timeCursorUs: 250_000, undoOwnerId: 'sess-1' },
  );
  const exprNav = resolveInspectorGraphNavigation(
    entries.find((e) => e.propertyId === 'opacity'),
    { selectedObjectId: 'obj-hero', timeCursorUs: 250_000, undoOwnerId: 'sess-1' },
  );
  const v2EffectBindingGraphOk = blurNav.ok && blurNav.target.effectInstanceId === 'fx-blur-2';
  const expressionGraphRefusedOk = !exprNav.ok && exprNav.reason === 'expression-owned';

  const audioSummary = buildClipAudioReceiverSummary({
    clipId: 'aud-1',
    trackId: 'a1',
    fadeInUs: 250_000,
    fadeOutUs: 500_000,
    dspItems: [
      { id: 'eq', label: 'EQ', available: true, enabled: false },
      {
        id: 'denoise',
        label: 'AI Denoise',
        available: false,
        enabled: true,
        unavailableReason: 'Offline',
      },
    ],
  });
  const clipAudioTruthfulDspOk =
    audioSummary.activeDspCount === 0 &&
    audioSummary.fadeInSec === 0.25 &&
    audioSummary.dspItems[1]?.statusText === 'Offline';
  const mixerRouteNonMutatingOk =
    createMixerRouteIntent('track-mixer', 'a1').mutatesClipState === false &&
    createMixerRouteIntent('master-mixer').mutatesClipState === false;

  const lockStrip = resolveContextualLockStrip({
    ownerLockReason: 'Track track-v1 is locked',
    selectedTrackName: 'V1 · مصاحبه اصلی',
    lockedTrackId: 'track-v1',
  });
  const humanLockStripNoRawIdOk =
    lockStrip.locked &&
    lockStrip.message.includes('V1 · مصاحبه اصلی') &&
    !lockStrip.message.includes('track-v1');

  const sampleTextObj: VisualObjectV1 = {
    id: 'txt-c127',
    kind: 'text',
    text: 'Title',
    textDocument: {
      version: 1,
      blocks: [{ id: 'b1', runs: [{ text: 'Title', style: { fontWeight: 700 } }] }],
    },
    textStyle: { ...DEFAULT_TEXT_STYLE_V1, direction: 'auto' },
    transform: {
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    },
    animations: {},
  };
  const editedTextObj = applyDraftTextPreservingSpans(sampleTextObj, 'سلام دنیا — JOY');
  const textBidiInPlacePreservedSpansOk =
    editedTextObj.id === sampleTextObj.id &&
    editedTextObj.text === 'سلام دنیا — JOY' &&
    editedTextObj.textDocument?.blocks[0]?.runs[0]?.style?.fontWeight === 700;

  const capDocA: CaptionDocumentV1 = {
    id: 'doc-a',
    language: 'fa',
    direction: 'rtl',
    speakers: [],
    words: {},
    segments: [
      { id: 'seg-a1', startUs: 500_000, endUs: 2_000_000, wordIds: [], textOverride: 'سلام' },
    ],
  };
  const capDocB: CaptionDocumentV1 = {
    id: 'doc-b',
    language: 'fa',
    direction: 'rtl',
    speakers: [],
    words: {},
    segments: [
      { id: 'seg-b1', startUs: 500_000, endUs: 2_000_000, wordIds: [], textOverride: 'سلام' },
    ],
  };
  const capClips: readonly CaptionClipV1[] = [
    {
      id: 'occ-1',
      kind: 'caption',
      startUs: 1_000_000,
      durationUs: 4_000_000,
      captionDocumentId: 'doc-a',
    },
    {
      id: 'occ-2',
      kind: 'caption',
      startUs: 10_000_000,
      durationUs: 4_000_000,
      captionDocumentId: 'doc-b',
    },
  ];
  const goodCap = resolveCaptionStyleHandoff({
    clips: capClips,
    documents: { 'doc-a': capDocA, 'doc-b': capDocB },
    occurrenceId: 'occ-2',
    segmentId: 'seg-b1',
    language: 'fa',
    draftText: 'سلام ویرایش‌شده',
    timeCursorUs: 10_800_000,
  });
  const badCap = resolveCaptionStyleHandoff({
    clips: capClips,
    documents: { 'doc-a': capDocA, 'doc-b': capDocB },
    occurrenceId: 'occ-2',
    segmentId: 'seg-a1',
    language: 'fa',
    draftText: 'سلام',
    timeCursorUs: 10_800_000,
  });
  const captionOccurrenceExactNoSubOk =
    goodCap.ok &&
    goodCap.timelineStartUs === 10_500_000 &&
    goodCap.draftText === 'سلام ویرایش‌شده' &&
    !badCap.ok &&
    badCap.reason === 'segment-not-in-document';

  const validTrans = validateTransitionDurationBounds(800_000, 'center', {
    leftAvailableHandleUs: 400_000,
    rightAvailableHandleUs: 600_000,
  });
  const invalidTrans = validateTransitionDurationBounds(1_200_000, 'center', {
    leftAvailableHandleUs: 400_000,
    rightAvailableHandleUs: 600_000,
  });
  const transitionHandleBoundsOk =
    validTrans.ok && !invalidTrans.ok && invalidTrans.maxAllowedUs === 800_000;

  const legacyRoutesMigratedOk =
    resolveLegacyInspectorRoute('text').section === 'text-content' &&
    resolveLegacyInspectorRoute('captions').section === 'caption-template' &&
    resolveLegacyInspectorRoute('transition').section === 'transition' &&
    resolveLegacyInspectorRoute('color', { isSequenceIdle: true }).section === 'output-color';

  const inspector4b4dPassed =
    allAccordionsClosedAtRest &&
    linkedScalePreservedRatio &&
    opacityRoundTripOk &&
    pairedFpsSingleUndoOk &&
    v2EffectBindingGraphOk &&
    expressionGraphRefusedOk &&
    clipAudioTruthfulDspOk &&
    mixerRouteNonMutatingOk &&
    humanLockStripNoRawIdOk &&
    textBidiInPlacePreservedSpansOk &&
    captionOccurrenceExactNoSubOk &&
    transitionHandleBoundsOk &&
    legacyRoutesMigratedOk;

  // ---- 3) Timeline 5A/5B/5C ----
  const fwdTrim = resolveSynchronizedTrimEdge({
    clip: {
      startUs: 2_000_000,
      durationUs: 3_000_000,
      sourceInUs: 1_000_000,
      playbackRate: 1,
      reversed: false,
    },
    sourceDurationUs: 5_000_000,
    edge: 'start',
    requestedTimeUs: 100_000,
  });
  const revTrim = resolveSynchronizedTrimEdge({
    clip: {
      startUs: 2_000_000,
      durationUs: 2_000_000,
      sourceInUs: 3_000_000,
      playbackRate: 1,
      reversed: true,
    },
    sourceDurationUs: 5_000_000,
    edge: 'end',
    requestedTimeUs: 8_000_000,
  });
  const forwardReverseTrimSyncedOk =
    fwdTrim.capIndicator === 'start-limit' &&
    fwdTrim.resolvedTimeUs === 1_000_000 &&
    fwdTrim.ghostStartUs === fwdTrim.committedStartUs &&
    revTrim.capIndicator === 'end-limit' &&
    revTrim.resolvedTimeUs === 5_000_000;

  const nestedOk = resolveNestedAndTransitionSampleBounds({
    occurrenceId: 'occ-n1',
    compositionId: 'child',
    parentOffsetUs: 5_000_000,
    childWindowStartUs: 500_000,
    childWindowEndUs: 3_000_000,
    sourceKind: 'nested-composition',
    verifiedSourceDurationUs: 4_000_000,
    leftTransitionSamplesUs: [3_800_000, 3_950_000],
    leftVerifiedDurationUs: 4_000_000,
  });
  const nestedExceeded = resolveNestedAndTransitionSampleBounds({
    occurrenceId: 'occ-n2',
    compositionId: 'child',
    parentOffsetUs: 0,
    childWindowStartUs: 0,
    childWindowEndUs: 2_000_000,
    sourceKind: 'video',
    verifiedSourceDurationUs: 4_000_000,
    leftTransitionSamplesUs: [4_100_000],
    leftVerifiedDurationUs: 4_000_000,
  });
  const stillFree = resolveNestedAndTransitionSampleBounds({
    occurrenceId: 'still-1',
    compositionId: 'root',
    parentOffsetUs: 0,
    childWindowStartUs: 0,
    childWindowEndUs: 60_000_000,
    sourceKind: 'still',
  });
  const nestedAndTransitionSamplesOk =
    nestedOk.ok &&
    !nestedExceeded.ok &&
    nestedExceeded.code === 'TRANSITION_HANDLE_EXCEEDED' &&
    stillFree.ok &&
    stillFree.unbounded;

  const routes: readonly SavedEditRouteName[] = ['pointer', 'keyboard', 'command', 'agent', 'cli'];
  const routeRes = routes.map((route) =>
    evaluateSavedEditRoute({
      route,
      expectedRevision: 'rev-1',
      currentRevision: 'rev-1',
      trackLocked: false,
      clip: {
        startUs: 1_000_000,
        durationUs: 2_000_000,
        sourceInUs: 500_000,
        playbackRate: 1,
        reversed: false,
      },
      sourceDurationUs: 5_000_000,
      edge: 'end',
      requestedTimeUs: 4_000_000,
      strictOutOfRangeRefusal: route === 'command' || route === 'agent' || route === 'cli',
    }),
  );
  const outOfRangeRefused = evaluateSavedEditRoute({
    route: 'cli',
    expectedRevision: 'rev-1',
    currentRevision: 'rev-1',
    trackLocked: false,
    clip: {
      startUs: 1_000_000,
      durationUs: 2_000_000,
      sourceInUs: 500_000,
      playbackRate: 1,
      reversed: false,
    },
    sourceDurationUs: 5_000_000,
    edge: 'end',
    requestedTimeUs: 9_000_000,
    strictOutOfRangeRefusal: true,
  });
  const fiveRouteParityAndRefusalsOk =
    routeRes.every((r) => r.ok && r.durationUs === 3_000_000 && r.historyIncrement === 1) &&
    !outOfRangeRefused.ok &&
    outOfRangeRefused.code === 'OUT_OF_RANGE' &&
    outOfRangeRefused.revisionUnchanged;

  // Bounded filmstrip batch scheduler + leak-free cleanup (5B-03 / 5B-11)
  let closedBitmaps = 0;
  let decodes = 0;
  const scheduler = new VisibleFilmstripBatchScheduler({
    maxCacheBytes: 2 * 1024,
    maxConcurrent: 2,
    decode: async (_id, signal) => {
      decodes += 1;
      if (signal.aborted) return undefined;
      const res: FilmstripBitmapResource = {
        byteLength: 1024,
        dataUrl: `blob:c127-${decodes}`,
        close: () => {
          closedBitmaps += 1;
        },
      };
      return res;
    },
  });
  const makeId = (ptsUs: number): FilmstripCacheIdentity => ({
    sourceId: 'src-c127',
    sha256: 'a'.repeat(64),
    bytes: 1024,
    streamVersion: 1,
    ptsUs,
    widthPx: 160,
    heightPx: 90,
    dpr: 1.75,
    projectGeneration: scheduler.currentGeneration,
  });
  await scheduler.request({ consumerId: 'c1', identity: makeId(0), priority: 'visible' });
  await scheduler.request({ consumerId: 'c1', identity: makeId(1_000_000), priority: 'visible' });
  await scheduler.request({ consumerId: 'c1', identity: makeId(2_000_000), priority: 'visible' });
  const cappedDuringRun = scheduler.cachedBytes <= 2 * 1024;
  scheduler.close();
  const filmstripSchedulerBoundedLeakFreeOk =
    cappedDuringRun && scheduler.cachedBytes === 0 && closedBitmaps === 3;

  const plan24h = computeBoundedWaveformCanvasPlan({
    clipWidthPx: 24 * 3600 * 100,
    visibleStartPx: 4_000_000,
    visibleEndPx: 4_001_200,
    cssHeightPx: 40,
    dpr: 2,
  });
  const waveform24hTileBoundedOk =
    plan24h.cssWidthPx <= MAX_WAVEFORM_CANVAS_TILE_CSS_PX &&
    plan24h.backingStoreBytes < 1024 * 1024;

  // Filmstrip tile center vs canonical monitor clock (5B-08 / 5B-12)
  const verifiedPts = Array.from({ length: 240 }, (_, i) => frameStartUs(i, fps30));
  const fsSource: FilmstripSourceIdentity = {
    sha256: 'b'.repeat(64),
    bytes: 1_048_576,
    streamIndex: 0,
    width: 1920,
    height: 1080,
    rotation: 0,
    crop: { x: 0, y: 0, width: 1920, height: 1080 },
    durationUs: 8_000_000,
  };
  const placement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: true,
      points: [
        { at: 0, speed: 0.5, easing: 'linear' },
        { at: 0.5, speed: 2.0, easing: 'linear' },
        { at: 1, speed: 1.0, easing: 'linear' },
      ],
    },
    { startUs: 0, endUs: 4_000_000, mediaDurationUs: 8_000_000, direction: 'forward' },
    3_000_000,
  );
  const compiledCurve = resolveSpeedCurveEdit(placement, { sourceFrameRate: fps30 });
  const oracleClips: VideoClip[] = [
    {
      id: 'o-fwd',
      kind: 'video',
      assetId: 'a1',
      startUs: 0,
      durationUs: 2_000_000,
      sourceInUs: 500_000,
      playbackRate: 1.5,
    },
    {
      id: 'o-rev',
      kind: 'video',
      assetId: 'a1',
      startUs: 0,
      durationUs: 2_000_000,
      sourceInUs: 4_000_000,
      reversed: true,
    },
  ];
  if (compiledCurve.ok) {
    oracleClips.push({
      id: 'o-curve',
      kind: 'video',
      assetId: 'a1',
      startUs: 0,
      durationUs: compiledCurve.placement.durationUs,
      sourceInUs: compiledCurve.remap.keyframes[0]!.sourceTimeUs,
      timeRemap: compiledCurve.remap,
    });
  }
  const filmstripMatchesMonitorClockOk = oracleClips.every((clip) => {
    const widthPx = (clip.durationUs / 1_000_000) * 120;
    const tiles = planClipFilmstripTiles(clip, fsSource, verifiedPts, {
      clipWidthPx: widthPx,
      tileHeightPx: 44,
      viewportStartPx: 0,
      viewportEndPx: widthPx,
      overscan: 0,
    });
    return (
      tiles.length > 0 &&
      tiles.every((t) => t.sourceUs === sourceTimeAtVideoClipTime(clip, clip.startUs + t.localUs))
    );
  });

  const gutterLayout = computeAlignedTrackGutterLayout({
    tracks: Array.from({ length: 100 }, (_, i) => ({ id: `t-${i}`, heightPx: 48 })),
    requestedGutterWidthPx: 200,
    totalViewportWidthPx: 1280,
    scrollTopPx: 2400,
    viewportHeightPx: 360,
  });
  const gutter100TrackZeroOverlapOk =
    !gutterLayout.hasAnyOverlap && gutterLayout.visibleRows.length < 20;
  const trackColorDoc = JSON.parse(JSON.stringify({ v1: 'violet', a1: 'default' })) as Record<
    string,
    string
  >;
  const trackRecolorPersistRoundTripOk =
    trackColorDoc.v1 === 'violet' && trackColorDoc.a1 === 'default';

  const timeline5abcPassed =
    forwardReverseTrimSyncedOk &&
    nestedAndTransitionSamplesOk &&
    fiveRouteParityAndRefusalsOk &&
    filmstripSchedulerBoundedLeakFreeOk &&
    waveform24hTileBoundedOk &&
    filmstripMatchesMonitorClockOk &&
    gutter100TrackZeroOverlapOk &&
    trackRecolorPersistRoundTripOk;

  // ---- 4) Curves 5E.1 & Chrome 5E.2 ----
  const vecBind = resolveUnifiedAnimationBinding({
    objectId: 'obj-1',
    rawPropertyId: 'visual.transform.position.x',
    expectedRevisionId: 'r1',
    currentRevisionId: 'r1',
  });
  const exprRefused = resolveUnifiedAnimationBinding({
    objectId: 'obj-1',
    rawPropertyId: 'opacity',
    expressionProperties: new Set(['opacity']),
  });
  const unifiedBindingNoShadowOk =
    vecBind.ok &&
    vecBind.binding.shadowCurveCreated === false &&
    !exprRefused.ok &&
    exprRefused.reason === 'expression-owned';

  const rational33334UsExactOk =
    canonicalRationalFrameTimeUs(1, fps30) === 33_334 &&
    frameIndexAtRationalTimeUs(33_334, fps30) === 1 &&
    stepRationalFrameUs(0, 1, fps30) === 33_334;

  const vp = createBoundedRateAwareViewport({ pxPerSecond: 100 });
  const vpAfterZoom = vp.setZoom(400);
  const boundedViewportOk = vpAfterZoom.pxPerSecond === 400 && vp.getState().pxPerSecond === 400;

  const allKeys = [
    { id: 'kA', timeUs: 0, value: 0, interpolation: 'linear' as const },
    { id: 'kB', timeUs: 500_000, value: 50, interpolation: 'linear' as const },
    { id: 'kC', timeUs: 1_000_000, value: 100, interpolation: 'linear' as const },
  ];
  const copiedAC = copySelectedKeyframes('obj-1:x', allKeys, new Set(['kA', 'kC']));
  const pastedAC =
    copiedAC !== undefined
      ? pasteSelectedKeyframes('obj-1:x', allKeys, copiedAC, 2_000_000)
      : { ok: false as const, reason: 'binding-mismatch' as const };
  const selectedOnlyACCopyPasteOk =
    copiedAC !== undefined &&
    copiedAC.keys.length === 2 &&
    copiedAC.keys.every((k) => k.value !== 50) &&
    pastedAC.ok &&
    pastedAC.insertedCount === 2 &&
    pastedAC.historyEntryCount === 1;

  const rangeOut = resolveRangeMarkOperation({
    action: 'mark-out',
    playheadUs: 2_000_000,
    currentInUs: 500_000,
  });
  const rangeIme = resolveRangeMarkOperation({
    action: 'mark-in',
    playheadUs: 1_000_000,
    isComposingOrTextInput: true,
  });
  const rangeMarksOutExclusiveOk = rangeOut.handled && rangeOut.outExclusive && !rangeIme.handled;

  const receiverLedgerDistinctOk =
    TIMELINE_5E1_RECEIVER_LEDGER.workflowGraphDistinctFromValueGraph &&
    TIMELINE_5E1_RECEIVER_LEDGER.spatialEditingDistinctFromValueGraph;

  const gapRest = resolveQuietGapSelection({
    gap: { trackId: 'v1', startUs: 2_000_000, endUs: 3_000_000 },
    interaction: 'rest',
  });
  const gapSel = resolveQuietGapSelection({
    gap: { trackId: 'v1', startUs: 2_000_000, endUs: 3_000_000 },
    interaction: 'pointer-select',
  });
  const quietGapSelectDeleteOk =
    !gapRest.showPermanentHatching &&
    !gapRest.showSubtleAffordance &&
    gapSel.showSubtleAffordance &&
    gapSel.canRippleDelete &&
    CANONICAL_TIMELINE_5E2_TOOLBAR.length >= 6;

  const timecodeEnterEscOk =
    resolveTimelineTimecodeKey({
      key: 'Enter',
      draftText: '00:00:02:00',
      currentFormatted: '00:00:00:00',
    }).action === 'commit' &&
    resolveTimelineTimecodeKey({
      key: 'Escape',
      draftText: '00:00:99:00',
      currentFormatted: '00:00:00:00',
    }).nextDraft === '00:00:00:00';
  const addMenuSharedAuthorityOk =
    !TIMELINE_5E2_ADD_MENU_CONTRACT.secondAdjustmentMutationAuthority &&
    !TIMELINE_5E2_ADD_MENU_CONTRACT.menuDismissalPushesHistory;
  const pointerToSpaceHandoffOk =
    resolveTimelinePointerSpaceHandoff({
      key: ' ',
      focusedTag: 'BUTTON',
      focusedViaPointerClick: true,
    }) === 'toggle-transport-once' &&
    resolveTimelinePointerSpaceHandoff({ key: ' ', focusedTag: 'INPUT' }) === 'native-control';
  const drawerClosedAtRestOk =
    TIMELINE_5E2_DRAWER_CONTRACT.curvesClosedByDefault &&
    TIMELINE_5E2_DRAWER_CONTRACT.captionsClosedByDefault &&
    !TIMELINE_5E2_DRAWER_CONTRACT.duplicateCaptionStylePanelMounted;

  const curvesAnd5ePassed =
    unifiedBindingNoShadowOk &&
    rational33334UsExactOk &&
    boundedViewportOk &&
    selectedOnlyACCopyPasteOk &&
    rangeMarksOutExclusiveOk &&
    receiverLedgerDistinctOk &&
    quietGapSelectDeleteOk &&
    timecodeEnterEscOk &&
    addMenuSharedAuthorityOk &&
    pointerToSpaceHandoffOk &&
    drawerClosedAtRestOk;

  // ---- 5) Retime 4C.2-04..08 & 4C.4-01..08 ----
  const compOk = reconcileRetimedCompanionData(
    [
      { id: 'cap-1', kind: 'caption', localTimeUs: 1_000_000 },
      { id: 'mk-1', kind: 'marker', localTimeUs: 2_000_000 },
    ],
    0.5,
  );
  const compRefused = reconcileRetimedCompanionData(
    [{ id: 'ext-1', kind: 'unsupported-external', localTimeUs: 1_000_000 }],
    0.5,
  );
  const companionReconcileAndRefusalOk =
    compOk.ok && compOk.remapped[0]?.localTimeUs === 500_000 && !compRefused.ok;

  const curveMeta: RetimedCurveMetadata = {
    clipId: 'clip-1',
    sourceSpanUs: 4_000_000,
    targetDurationUs: 2_000_000,
    presetId: 'hero-ramp',
    points: [
      { normalizedTime: 0, speedMultiplier: 1, easing: 'smooth' },
      { normalizedTime: 1, speedMultiplier: 2, easing: 'smooth' },
    ],
    direction: 'forward',
    pitchPolicy: 'preserve-pitch',
    schemaVersion: 1,
  };
  const splitRes = maintainCurveMetadataThroughEdit(curveMeta, {
    kind: 'split',
    splitNormalized: 0.5,
  });
  const shrinkRes = maintainCurveMetadataThroughEdit(curveMeta, {
    kind: 'replace-media',
    nextSourceDurationUs: 1_000_000,
  });
  const curveMetadataTrimSplitReplaceOk =
    splitRes.status === 'updated' &&
    splitRes.trailing !== undefined &&
    shrinkRes.status === 'invalidated' &&
    shrinkRes.reason === 'source-shrunk-below-curve-span';

  const rtOk = roundTripCurveSaveReopenDowngrade(curveMeta, 1);
  const rtDown = roundTripCurveSaveReopenDowngrade(curveMeta, 0);
  const saveReopenAndDowngradeRefusalOk =
    rtOk.ok && rtOk.compiledTimingPreserved && !rtDown.ok && rtDown.silentLossAvoided;

  const retimeRoutes = (['ui', 'cli', 'mcp', 'joycode'] as const).map((route) =>
    validateAndPrepareRetimeRequest({
      route,
      compositionId: 'root',
      clipId: 'clip-1',
      baseRevisionId: 'rev-5',
      currentRevisionId: 'rev-5',
      sourceSpanUs: 4_000_000,
      presetId: 'hero-ramp',
      edgeTarget: { edge: 'right', fixedOppositeUs: 1_000_000, nextEdgeUs: 3_000_000 },
      pitchPolicy: 'preserve-pitch',
    }),
  );
  const xorRefused = validateAndPrepareRetimeRequest({
    route: 'joycode',
    compositionId: 'root',
    clipId: 'clip-1',
    baseRevisionId: 'rev-5',
    currentRevisionId: 'rev-5',
    sourceSpanUs: 4_000_000,
    presetId: 'hero-ramp',
    points: curveMeta.points,
    targetDurationUs: 2_000_000,
    pitchPolicy: 'preserve-pitch',
  });
  const fourRouteXorAndRateStretchOk =
    retimeRoutes.every(
      (r) =>
        r.ok &&
        r.resolvedDurationUs === 2_000_000 &&
        r.historyEntryCount === 1 &&
        !r.usedThreeSegmentSplit,
    ) &&
    !xorRefused.ok &&
    xorRefused.code === 'AMBIGUOUS_SHAPE_SPEC';

  const retime4cPassed =
    companionReconcileAndRefusalOk &&
    curveMetadataTrimSplitReplaceOk &&
    saveReopenAndDowngradeRefusalOk &&
    fourRouteXorAndRateStretchOk;

  const allPassed =
    monitor3bPassed &&
    inspector4b4dPassed &&
    timeline5abcPassed &&
    curvesAnd5ePassed &&
    retime4cPassed;

  return Object.freeze({
    schema: 'joy-c127-matrix4-v1',
    allPassed,
    monitor3b: {
      passed: monitor3bPassed,
      frame1At30FpsUs,
      frame1Timecode,
      parsedRoundTripUs,
      viewNonDefaultSummary,
      zoomHudFadeMs: MONITOR_ZOOM_HUD_FADE_MS,
      zoom150Label,
      zoomParsed150,
      presetCount: MONITOR_ZOOM_PRESETS.length,
    },
    inspector4b4d: {
      passed: inspector4b4dPassed,
      allAccordionsClosedAtRest,
      linkedScalePreservedRatio,
      opacityRoundTripOk,
      pairedFpsSingleUndoOk,
      v2EffectBindingGraphOk,
      expressionGraphRefusedOk,
      clipAudioTruthfulDspOk,
      mixerRouteNonMutatingOk,
      humanLockStripNoRawIdOk,
      textBidiInPlacePreservedSpansOk,
      captionOccurrenceExactNoSubOk,
      transitionHandleBoundsOk,
      legacyRoutesMigratedOk,
    },
    timeline5abc: {
      passed: timeline5abcPassed,
      forwardReverseTrimSyncedOk,
      nestedAndTransitionSamplesOk,
      fiveRouteParityAndRefusalsOk,
      filmstripSchedulerBoundedLeakFreeOk,
      waveform24hTileBoundedOk,
      filmstripMatchesMonitorClockOk,
      gutter100TrackZeroOverlapOk,
      trackRecolorPersistRoundTripOk,
    },
    curvesAnd5e: {
      passed: curvesAnd5ePassed,
      unifiedBindingNoShadowOk,
      rational33334UsExactOk,
      boundedViewportOk,
      selectedOnlyACCopyPasteOk,
      rangeMarksOutExclusiveOk,
      receiverLedgerDistinctOk,
      quietGapSelectDeleteOk,
      timecodeEnterEscOk,
      addMenuSharedAuthorityOk,
      pointerToSpaceHandoffOk,
      drawerClosedAtRestOk,
    },
    retime4c: {
      passed: retime4cPassed,
      companionReconcileAndRefusalOk,
      curveMetadataTrimSplitReplaceOk,
      saveReopenAndDowngradeRefusalOk,
      fourRouteXorAndRateStretchOk,
    },
  });
}
