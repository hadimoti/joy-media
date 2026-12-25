import { applyTransaction, type SpikeCommand } from '@joy-media/commands';
import {
  buildTextDocumentWithHighlights,
  canonicalizeContentFontFamily,
  estimateCenteredTextTopY,
  isContentFontFamily,
  textTemplateById,
  textTemplateStyleForCanvas,
  universalTimelineForProject,
  type TextFillV1,
  type TextHighlightSpanV1,
  type TextShadowV1,
} from '@joy-media/project-schema';
import type { ProjectDocumentBundle } from './index.js';
import type { ProjectHead } from './project-head-store.js';
import { PreparedEditError } from './prepared-edit-execution.js';

export interface TextInsertTemplateOperation {
  readonly kind: 'text.insertTemplate';
  readonly templateId: string;
  readonly content: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly placementPreset: 'center' | 'top' | 'upper' | 'bottom' | 'lower-third';
  readonly fontFamily?: string;
  readonly fontWeight?: number;
  readonly fontSizePx?: number;
  readonly italic?: boolean;
  readonly color?: string;
  readonly fill?: TextFillV1;
  readonly maxWidthPx?: number;
  readonly shadow?: TextShadowV1;
  readonly accentWord?: string;
  readonly accentColor?: string;
  readonly accentFontFamily?: string;
  readonly accentItalic?: boolean;
  readonly accentFontWeight?: number;
  readonly accentFontSizePx?: number;
  readonly accentFill?: TextFillV1;
  readonly highlightSpans?: readonly TextHighlightSpanV1[];
  readonly xPx?: number;
  readonly yPx?: number;
  readonly anchorY?: 'center' | 'top';
}

const HEX_COLOR_RE = /^#(?:[\da-f]{3}|[\da-f]{6})$/iu;

function validatePreparedTextFill(fill: TextFillV1, fieldName: string): void {
  if (fill.kind === 'solid') {
    if (typeof fill.color !== 'string' || !HEX_COLOR_RE.test(fill.color)) {
      throw new PreparedEditError(
        'EDIT_TEXT_STYLE_INVALID',
        `${fieldName}.color must be #RGB or #RRGGBB.`,
      );
    }
    return;
  }
  if (
    fill.kind !== 'linear-gradient' ||
    typeof fill.angleDeg !== 'number' ||
    !Number.isFinite(fill.angleDeg) ||
    Math.abs(fill.angleDeg) > 3600 ||
    !Array.isArray(fill.stops) ||
    fill.stops.length < 2 ||
    fill.stops.length > 8
  ) {
    throw new PreparedEditError(
      'EDIT_TEXT_STYLE_INVALID',
      `${fieldName} must be a valid solid or linear-gradient fill with 2..8 stops.`,
    );
  }
  for (const stop of fill.stops) {
    if (
      typeof stop.offset !== 'number' ||
      !Number.isFinite(stop.offset) ||
      stop.offset < 0 ||
      stop.offset > 1 ||
      typeof stop.color !== 'string' ||
      !HEX_COLOR_RE.test(stop.color)
    ) {
      throw new PreparedEditError(
        'EDIT_TEXT_STYLE_INVALID',
        `${fieldName}.stops entries require offset in 0..1 and #RGB/#RRGGBB color.`,
      );
    }
  }
}

export function compileTitleInsertion(
  head: ProjectHead,
  operation: TextInsertTemplateOperation,
  planId: string,
): ProjectDocumentBundle {
  const template = textTemplateById(operation.templateId);
  if (template === undefined)
    throw new PreparedEditError(
      'EDIT_TEMPLATE_UNAVAILABLE',
      'The requested text template is not in the local catalog.',
    );
  const timelineComposition =
    head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId];
  const visualComposition = head.bundle.visual.compositions[head.bundle.visual.rootCompositionId];
  if (
    timelineComposition === undefined ||
    visualComposition === undefined ||
    timelineComposition.id !== visualComposition.id
  )
    throw new PreparedEditError(
      'EDIT_COMPOSITION_MISMATCH',
      'The project timeline and visual document do not share a root composition.',
    );
  if (
    operation.durationUs < 500_000 ||
    operation.durationUs > 10_000_000 ||
    operation.startUs + operation.durationUs > timelineComposition.durationUs
  )
    throw new PreparedEditError(
      'EDIT_RANGE_INVALID',
      'The title must fit within the composition and last between 0.5 and 10 seconds.',
    );

  const objectId = `text-${template.id}-${planId}-0`;
  const clipId = `clip-${objectId}`;
  const trackId = `text-track-${planId}`;
  const visual = head.bundle.visual;
  const metadataKeys = [
    'joy.clipObjects',
    'joy.timelineElementKinds',
    'joy.clipMediaKinds',
  ] as const;
  const metadata = metadataKeys.map((key) => {
    const value = visual.pluginData[key];
    const record =
      value === undefined
        ? {}
        : typeof value === 'object' && value !== null && !Array.isArray(value)
          ? value
          : undefined;
    if (record === undefined)
      throw new PreparedEditError(
        'EDIT_TITLE_METADATA_MALFORMED',
        'The saved clip metadata is opaque and cannot be safely extended.',
      );
    return record;
  });
  const [clipObjects, elementKinds] = metadata;
  const universalItems = visual.universalTimeline?.items ?? [];
  const allTracks = [
    ...Object.values(head.bundle.timeline.compositions).flatMap(
      (composition) => composition.tracks,
    ),
    ...Object.values(visual.compositions).flatMap((composition) => composition.tracks),
  ];
  if (
    Object.hasOwn(visual.visualObjects, objectId) ||
    Object.values(visual.visualObjects).some((object) => object.id === objectId) ||
    allTracks.some(
      (track) => track.id === trackId || track.clips.some((entry) => entry.id === clipId),
    ) ||
    universalItems.some(
      (item) =>
        item.id === clipId ||
        item.trackId === trackId ||
        (item.source.kind === 'object' && item.source.id === objectId),
    ) ||
    metadata.some((record) => Object.hasOwn(record, clipId)) ||
    Object.values(clipObjects!).some((value) => value === objectId)
  )
    throw new PreparedEditError(
      'EDIT_TITLE_ID_COLLISION',
      'The generated title identifiers are already owned by saved project content.',
    );
  const trackOrder =
    timelineComposition.tracks.reduce((highest, track) => Math.max(highest, track.order), -1) + 1;
  const clip = {
    id: clipId,
    kind: 'video' as const,
    assetId: `joy.text:${template.id}`,
    startUs: operation.startUs,
    durationUs: operation.durationUs,
    sourceInUs: 0,
  };
  const timelineCommands: SpikeCommand[] = [
    {
      type: 'timeline.addTrack',
      payload: {
        compositionId: timelineComposition.id,
        track: {
          id: trackId,
          kind: 'video',
          family: 'visual',
          name: 'Text',
          order: trackOrder,
          enabled: true,
          clips: [],
        },
      },
    },
    {
      type: 'timeline.insertClip',
      payload: {
        compositionId: timelineComposition.id,
        trackId,
        expectedFamily: 'visual',
        clip,
      },
    },
  ];
  let timeline: ProjectHead['bundle']['timeline'];
  try {
    timeline = applyTransaction(head.bundle.timeline, {
      label: `Add text ${template.label}`,
      commands: timelineCommands,
    }).project;
  } catch (error) {
    throw new PreparedEditError(
      'EDIT_OPERATION_REJECTED',
      error instanceof Error ? error.message : 'The edit was rejected by the shared command rules.',
    );
  }

  const baseScaledStyle = textTemplateStyleForCanvas(
    template.style,
    visualComposition.width,
    visualComposition.height,
  );
  if (operation.fontFamily !== undefined) {
    const canonicalFont = canonicalizeContentFontFamily(operation.fontFamily);
    if (!isContentFontFamily(canonicalFont)) {
      throw new PreparedEditError(
        'EDIT_TEXT_STYLE_INVALID',
        `Unsupported fontFamily "${operation.fontFamily}". Use a bundled font family (e.g., "Inter Variable", "Vazirmatn Variable", "Noto Sans Arabic", "Noto Naskh Arabic", or "system-ui").`,
      );
    }
  }
  if (
    operation.fontWeight !== undefined &&
    (!Number.isInteger(operation.fontWeight) ||
      operation.fontWeight < 100 ||
      operation.fontWeight > 900)
  ) {
    throw new PreparedEditError(
      'EDIT_TEXT_STYLE_INVALID',
      'fontWeight must be an integer between 100 and 900.',
    );
  }
  if (
    operation.fontSizePx !== undefined &&
    (!Number.isInteger(operation.fontSizePx) ||
      operation.fontSizePx < 8 ||
      operation.fontSizePx > 512)
  ) {
    throw new PreparedEditError(
      'EDIT_TEXT_STYLE_INVALID',
      'fontSizePx must be an integer between 8 and 512.',
    );
  }
  if (operation.color !== undefined && !HEX_COLOR_RE.test(operation.color)) {
    throw new PreparedEditError('EDIT_TEXT_STYLE_INVALID', 'color must be #RGB or #RRGGBB.');
  }
  if (operation.fill !== undefined) {
    validatePreparedTextFill(operation.fill, 'fill');
  }
  if (operation.accentFill !== undefined) {
    validatePreparedTextFill(operation.accentFill, 'accentFill');
  }
  let resolvedAccentFontFamily: string | undefined;
  if (operation.accentFontFamily !== undefined) {
    const canonicalFont = canonicalizeContentFontFamily(operation.accentFontFamily);
    if (!isContentFontFamily(canonicalFont)) {
      throw new PreparedEditError(
        'EDIT_TEXT_STYLE_INVALID',
        `Unsupported accentFontFamily "${operation.accentFontFamily}". Use a bundled font family.`,
      );
    }
    resolvedAccentFontFamily = canonicalFont;
  }
  if (
    operation.accentFontWeight !== undefined &&
    (!Number.isInteger(operation.accentFontWeight) ||
      operation.accentFontWeight < 100 ||
      operation.accentFontWeight > 900)
  ) {
    throw new PreparedEditError(
      'EDIT_TEXT_STYLE_INVALID',
      'accentFontWeight must be an integer between 100 and 900.',
    );
  }
  if (
    operation.accentFontSizePx !== undefined &&
    (!Number.isInteger(operation.accentFontSizePx) ||
      operation.accentFontSizePx < 8 ||
      operation.accentFontSizePx > 512)
  ) {
    throw new PreparedEditError(
      'EDIT_TEXT_STYLE_INVALID',
      'accentFontSizePx must be an integer between 8 and 512.',
    );
  }
  let normalizedHighlightSpans: readonly TextHighlightSpanV1[] | undefined;
  if (operation.highlightSpans !== undefined) {
    normalizedHighlightSpans = operation.highlightSpans.map((span) => {
      if (span.fill !== undefined) validatePreparedTextFill(span.fill, 'highlightSpans[].fill');
      if (
        span.fontWeight !== undefined &&
        (!Number.isInteger(span.fontWeight) || span.fontWeight < 100 || span.fontWeight > 900)
      ) {
        throw new PreparedEditError(
          'EDIT_TEXT_STYLE_INVALID',
          'highlightSpans[].fontWeight must be an integer between 100 and 900.',
        );
      }
      if (
        span.fontSizePx !== undefined &&
        (!Number.isInteger(span.fontSizePx) || span.fontSizePx < 8 || span.fontSizePx > 512)
      ) {
        throw new PreparedEditError(
          'EDIT_TEXT_STYLE_INVALID',
          'highlightSpans[].fontSizePx must be an integer between 8 and 512.',
        );
      }
      if (span.fontFamily === undefined) return span;
      const canonical = canonicalizeContentFontFamily(span.fontFamily);
      if (!isContentFontFamily(canonical)) {
        throw new PreparedEditError(
          'EDIT_TEXT_STYLE_INVALID',
          `Unsupported highlight span fontFamily "${span.fontFamily}".`,
        );
      }
      return { ...span, fontFamily: canonical };
    });
  }
  if (
    operation.maxWidthPx !== undefined &&
    (!Number.isFinite(operation.maxWidthPx) ||
      operation.maxWidthPx < 16 ||
      operation.maxWidthPx > 8192)
  ) {
    throw new PreparedEditError(
      'EDIT_TEXT_STYLE_INVALID',
      'maxWidthPx must be a number between 16 and 8192.',
    );
  }
  if (
    operation.xPx !== undefined &&
    (!Number.isFinite(operation.xPx) || Math.abs(operation.xPx) > 100_000)
  ) {
    throw new PreparedEditError(
      'EDIT_TEXT_STYLE_INVALID',
      'xPx must be a finite number between -100000 and 100000.',
    );
  }
  if (
    operation.yPx !== undefined &&
    (!Number.isFinite(operation.yPx) || Math.abs(operation.yPx) > 100_000)
  ) {
    throw new PreparedEditError(
      'EDIT_TEXT_STYLE_INVALID',
      'yPx must be a finite number between -100000 and 100000.',
    );
  }
  const scaledTextStyle = {
    ...baseScaledStyle,
    ...(operation.fontFamily === undefined
      ? {}
      : { fontFamily: canonicalizeContentFontFamily(operation.fontFamily) }),
    ...(operation.fontWeight === undefined ? {} : { fontWeight: operation.fontWeight }),
    ...(operation.fontSizePx === undefined ? {} : { fontSizePx: operation.fontSizePx }),
    ...(operation.italic === undefined ? {} : { italic: operation.italic }),
    ...(operation.fill !== undefined
      ? { fill: operation.fill }
      : operation.color === undefined
        ? {}
        : { fill: { kind: 'solid' as const, color: operation.color } }),
    ...(operation.maxWidthPx === undefined ? {} : { maxWidth: operation.maxWidthPx }),
    ...(operation.shadow === undefined ? {} : { shadow: operation.shadow }),
  };
  let textDocument;
  try {
    textDocument = buildTextDocumentWithHighlights(operation.content, `${objectId}-block`, {
      ...(operation.accentWord === undefined ? {} : { accentWord: operation.accentWord }),
      ...(operation.accentColor === undefined ? {} : { accentColor: operation.accentColor }),
      ...(resolvedAccentFontFamily === undefined
        ? {}
        : { accentFontFamily: resolvedAccentFontFamily }),
      ...(operation.accentItalic === undefined ? {} : { accentItalic: operation.accentItalic }),
      ...(operation.accentFontWeight === undefined
        ? {}
        : { accentFontWeight: operation.accentFontWeight }),
      ...(operation.accentFontSizePx === undefined
        ? {}
        : { accentFontSizePx: operation.accentFontSizePx }),
      ...(operation.accentFill === undefined ? {} : { accentFill: operation.accentFill }),
      ...(normalizedHighlightSpans === undefined
        ? {}
        : { highlightSpans: normalizedHighlightSpans }),
    });
  } catch (error) {
    throw new PreparedEditError(
      'EDIT_TEXT_STYLE_INVALID',
      error instanceof Error ? error.message : 'Invalid text highlight options.',
    );
  }
  // Match @joy-media/render-ir resolveTextDirection (first-strong-letter detection).
  const resolveFirstStrongDirection = (
    text: string,
    requested: 'ltr' | 'rtl' | 'auto' | undefined,
  ): 'ltr' | 'rtl' => {
    if (requested === 'ltr' || requested === 'rtl') return requested;
    const rtlLetter =
      /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;
    const unicodeLetter = /\p{Letter}/u;
    const rtlDigit = /[\u0660-\u0669\u06f0-\u06f9\u{10e60}-\u{10e7f}]/u;
    let hasRtlDigit = false;
    for (const ch of text) {
      if (unicodeLetter.test(ch)) return rtlLetter.test(ch) ? 'rtl' : 'ltr';
      if (rtlDigit.test(ch)) hasRtlDigit = true;
    }
    return hasRtlDigit ? 'rtl' : 'ltr';
  };
  const effectiveDirection = resolveFirstStrongDirection(
    operation.content,
    scaledTextStyle.direction,
  );
  const rawAlign: string | undefined = scaledTextStyle.align;
  const physicalAlign =
    rawAlign === 'center'
      ? 'center'
      : rawAlign === 'right'
        ? 'right'
        : rawAlign === 'left'
          ? 'left'
          : rawAlign === 'end'
            ? effectiveDirection === 'rtl'
              ? 'left'
              : 'right'
            : rawAlign === 'start'
              ? effectiveDirection === 'rtl'
                ? 'right'
                : 'left'
              : 'center';
  const isVerticalCanvas = visualComposition.height > visualComposition.width;
  const presetX =
    physicalAlign === 'right'
      ? Math.round(visualComposition.width * 0.9)
      : physicalAlign === 'left'
        ? Math.round(visualComposition.width * 0.1)
        : visualComposition.width / 2;
  const presetY =
    operation.placementPreset === 'upper'
      ? Math.round(visualComposition.height * (isVerticalCanvas ? 320 / 1920 : 0.2))
      : operation.placementPreset === 'top'
        ? Math.round(visualComposition.height * (isVerticalCanvas ? 240 / 1920 : 0.12))
        : operation.placementPreset === 'bottom'
          ? Math.round(visualComposition.height * (isVerticalCanvas ? 1360 / 1920 : 0.8))
          : operation.placementPreset === 'lower-third'
            ? Math.round(visualComposition.height * (isVerticalCanvas ? 1320 / 1920 : 0.72))
            : visualComposition.height / 2;
  const resolvedY =
    operation.yPx === undefined
      ? presetY
      : operation.anchorY === 'top'
        ? operation.yPx
        : estimateCenteredTextTopY(
            operation.yPx,
            operation.content,
            scaledTextStyle.fontSizePx,
            scaledTextStyle.lineHeight ?? 1.25,
            scaledTextStyle.maxWidth,
          );
  const object = {
    id: objectId,
    kind: 'text' as const,
    text: operation.content,
    textDocument,
    textStyle: scaledTextStyle,
    transform: {
      x: operation.xPx ?? presetX,
      y: resolvedY,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    },
  };
  const normalized = universalTimelineForProject(head.bundle.visual);
  const nextWithinTrackOrder =
    normalized.items
      .filter((item) => item.compositionId === visualComposition.id && item.trackId === trackId)
      .reduce((highest, item) => Math.max(highest, item.withinTrackOrder), -1) + 1;
  const updatedVisual = {
    ...head.bundle.visual,
    visualObjects: { ...head.bundle.visual.visualObjects, [objectId]: object },
    compositions: {
      ...head.bundle.visual.compositions,
      [visualComposition.id]: {
        ...visualComposition,
        tracks: [
          ...visualComposition.tracks,
          {
            id: trackId,
            kind: 'video' as const,
            family: 'visual' as const,
            name: 'Text',
            order: trackOrder,
            enabled: true,
            locked: false,
            clips: [clip],
          },
        ],
      },
    },
    pluginData: {
      ...head.bundle.visual.pluginData,
      ['joy.clipObjects']: { ...clipObjects, [clipId]: objectId },
      ['joy.timelineElementKinds']: { ...elementKinds, [clipId]: 'text' },
    },
    universalTimeline: {
      ...normalized,
      items: [
        ...normalized.items.filter((item) => item.id !== clipId),
        {
          id: clipId,
          compositionId: visualComposition.id,
          trackId,
          elementKind: 'text' as const,
          startUs: operation.startUs,
          durationUs: operation.durationUs,
          source: { kind: 'object' as const, id: objectId },
          withinTrackOrder: nextWithinTrackOrder,
        },
      ],
    },
  };
  return { ...head.bundle, timeline, visual: updatedVisual };
}
