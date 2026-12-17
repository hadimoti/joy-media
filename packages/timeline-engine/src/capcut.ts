import {
  buildFidelityReport,
  hasMalformedSurrogates,
  inferTextDirection,
  isRecord,
  linearGainToDb,
  normalizeBundledMediaPath,
  resolveEffectiveGain,
  type InterchangeFidelityReport,
  type InterchangeIssue,
  type InterchangeMarker,
  type InterchangeMediaAsset,
  type InterchangeRational,
  type InterchangeTimelineClip,
  type InterchangeTimelineDocument,
  type InterchangeTimelineTrack,
  type InterchangeTransform,
} from './interchange-types.js';

export type CapcutVariant = 'capcut' | 'jianying';

export interface CapcutBakedOverlayAssetRef {
  readonly clipId: string;
  readonly assetId: string;
  readonly name: string;
  readonly relativePath: string;
  readonly absolutePath?: string | undefined;
  readonly width: number;
  readonly height: number;
  readonly durationUs: number;
  readonly frameRate: InterchangeRational;
  readonly hasAlpha: true;
  readonly hasAudio?: boolean | undefined;
  readonly codec: 'prores4444';
  readonly sourcePlateAssetId?: string | undefined;
  readonly sourcePlateClipName?: string | undefined;
}

export interface CapcutExportOptions {
  readonly bakedOverlayAssets?: Readonly<Record<string, CapcutBakedOverlayAssetRef>>;
  readonly includeDisabledSourcePlateTrack?: boolean;
}

export interface CapcutDraftBundle {
  readonly variant: CapcutVariant;
  readonly draftContent: Record<string, unknown>;
  readonly draftMetaInfo: Record<string, unknown>;
}

export type CapcutExportResult =
  | {
      readonly ok: true;
      readonly draft: CapcutDraftBundle;
      readonly fidelityReport: InterchangeFidelityReport;
      readonly losses: readonly InterchangeIssue[];
    }
  | {
      readonly ok: false;
      readonly losses: readonly InterchangeIssue[];
    };

export type CapcutImportResult =
  | {
      readonly ok: true;
      readonly variant: CapcutVariant;
      readonly document: InterchangeTimelineDocument;
      readonly fidelityReport: InterchangeFidelityReport;
      readonly losses: readonly InterchangeIssue[];
    }
  | {
      readonly ok: false;
      readonly losses: readonly InterchangeIssue[];
    };

const JIANYING_PLACEHOLDER_PREFIX_RE = /^##_draftpath_placeholder_[A-Za-z0-9-]+_##\/?/u;

class InvalidDraftTextError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(message);
    this.path = path;
  }
}

function cleanUtf8Text(value: unknown, path: string): string {
  if (typeof value !== 'string' || hasMalformedSurrogates(value)) {
    throw new InvalidDraftTextError(path, `Invalid UTF-8 string at ${path}.`);
  }
  return value;
}

function normalizeRationalFromCapcutFps(fps: unknown): InterchangeRational {
  if (typeof fps !== 'number' || !Number.isFinite(fps) || fps <= 0) {
    return { numerator: 30, denominator: 1 };
  }
  if (Number.isSafeInteger(fps)) return { numerator: fps, denominator: 1 };
  const ntscCandidates: readonly InterchangeRational[] = [
    { numerator: 24000, denominator: 1001 },
    { numerator: 30000, denominator: 1001 },
    { numerator: 60000, denominator: 1001 },
  ];
  for (const c of ntscCandidates) {
    if (Math.abs(fps - c.numerator / c.denominator) < 0.02) return c;
  }
  return { numerator: Math.round(fps * 1000), denominator: 1000 };
}

function aspectRatioLabel(width: number, height: number): string {
  if (width * 9 === height * 16) return '16:9';
  if (width * 16 === height * 9) return '9:16';
  if (width === height) return '1:1';
  if (width * 5 === height * 4) return '4:5';
  return 'custom';
}

function encodeTextMaterialContent(title: NonNullable<InterchangeTimelineClip['title']>): string {
  const payload = {
    text: title.text,
    styles: [
      {
        bold: Boolean(title.bold),
        italic: Boolean(title.italic),
        size: title.fontSizePx ?? 48,
        font: { id: '', path: '' },
        fill: {
          content: {
            solid: {
              color: [1, 1, 1],
            },
          },
        },
        range: [0, title.text.length],
      },
    ],
  };
  return JSON.stringify(payload);
}

function parseTextMaterialContent(raw: unknown): {
  readonly text: string;
  readonly fontSizePx?: number;
  readonly bold?: boolean;
  readonly italic?: boolean;
} {
  if (typeof raw !== 'string') return { text: '' };
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isRecord(parsed) && typeof parsed.text === 'string') {
        const firstStyle =
          Array.isArray(parsed.styles) && parsed.styles.length > 0 && isRecord(parsed.styles[0])
            ? parsed.styles[0]
            : undefined;
        return {
          text: parsed.text,
          ...(typeof firstStyle?.size === 'number' && firstStyle.size > 0
            ? { fontSizePx: firstStyle.size }
            : {}),
          ...(firstStyle?.bold === true ? { bold: true } : {}),
          ...(firstStyle?.italic === true ? { italic: true } : {}),
        };
      }
    } catch {
      // Fall through to plain-string text handling.
    }
  }
  return { text: raw };
}

function normalizeDraftPath(rawPath: string): {
  readonly isBundledRelative: boolean;
  readonly relativePath?: string;
  readonly relinkHint?: string;
} {
  const stripped = rawPath.replace(JIANYING_PLACEHOLDER_PREFIX_RE, '');
  const portableRel = normalizeBundledMediaPath(stripped);
  if (portableRel) {
    return { isBundledRelative: true, relativePath: portableRel };
  }
  return { isBundledRelative: false, relinkHint: rawPath };
}

function applyCapcutBakedOverlays(
  doc: InterchangeTimelineDocument,
  options: CapcutExportOptions = {},
): InterchangeTimelineDocument {
  const bakedMap = options.bakedOverlayAssets;
  if (!bakedMap || Object.keys(bakedMap).length === 0) return doc;
  const assetsById = new Map<string, InterchangeMediaAsset>(
    doc.assets.map((asset) => [asset.id, asset] as const),
  );
  const disabledPlateClips: InterchangeTimelineClip[] = [];
  let minVideoOrder = Number.POSITIVE_INFINITY;
  let anyReplaced = false;

  const updatedTracks: InterchangeTimelineTrack[] = doc.tracks.map((track) => {
    if (track.kind === 'video' || track.kind === 'title') {
      minVideoOrder = Math.min(minVideoOrder, track.order);
    }
    let trackReplaced = false;
    const updatedClips = track.clips.map((clip): InterchangeTimelineClip => {
      const baked = bakedMap[clip.id];
      if (!baked) return clip;
      anyReplaced = true;
      trackReplaced = true;
      if (!assetsById.has(baked.assetId)) {
        assetsById.set(baked.assetId, {
          id: baked.assetId,
          kind: 'video',
          name: baked.name,
          relativePath: baked.relativePath,
          width: baked.width,
          height: baked.height,
          durationUs: baked.durationUs,
          frameRate: baked.frameRate,
          hasVideo: true,
          hasAudio: baked.hasAudio ?? false,
        });
      }
      if (options.includeDisabledSourcePlateTrack) {
        const plateAssetId = baked.sourcePlateAssetId ?? clip.assetId;
        if (plateAssetId !== undefined) {
          disabledPlateClips.push({
            ...clip,
            id: `${clip.id}-source-plate`,
            kind: clip.kind === 'title' ? 'video' : clip.kind,
            name: baked.sourcePlateClipName
              ? `${baked.sourcePlateClipName} (Source Plate)`
              : `${clip.name} (Source Plate)`,
            assetId: plateAssetId,
            enabled: false,
          });
        }
      }
      return {
        ...clip,
        kind: 'video',
        assetId: baked.assetId,
        sourceInUs: 0,
      };
    });
    if (!trackReplaced) return track;
    return {
      ...track,
      kind: track.kind === 'title' ? 'video' : track.kind,
      clips: updatedClips,
    };
  });

  if (!anyReplaced) return doc;

  const tracksWithPlates: InterchangeTimelineTrack[] =
    options.includeDisabledSourcePlateTrack && disabledPlateClips.length > 0
      ? [
          {
            id: 'track-source-plates-disabled',
            kind: 'video',
            name: 'Source Plates (Disabled)',
            order: Number.isFinite(minVideoOrder) ? minVideoOrder - 1 : -1,
            enabled: false,
            locked: false,
            clips: disabledPlateClips,
          },
          ...updatedTracks,
        ]
      : updatedTracks;

  return {
    ...doc,
    assets: [...assetsById.values()],
    tracks: tracksWithPlates,
  };
}

function exportDraftInternal(
  rawDoc: InterchangeTimelineDocument,
  variant: CapcutVariant,
  options: CapcutExportOptions = {},
): CapcutExportResult {
  if (
    !isRecord(rawDoc) ||
    typeof rawDoc.name !== 'string' ||
    !rawDoc.name ||
    hasMalformedSurrogates(rawDoc.name) ||
    !Number.isSafeInteger(rawDoc.width) ||
    rawDoc.width < 1 ||
    !Number.isSafeInteger(rawDoc.height) ||
    rawDoc.height < 1 ||
    !isRecord(rawDoc.frameRate) ||
    !Number.isSafeInteger(rawDoc.frameRate.numerator) ||
    rawDoc.frameRate.numerator < 1 ||
    !Number.isSafeInteger(rawDoc.frameRate.denominator) ||
    rawDoc.frameRate.denominator < 1 ||
    !Number.isSafeInteger(rawDoc.durationUs) ||
    rawDoc.durationUs < 0 ||
    !Array.isArray(rawDoc.assets) ||
    !Array.isArray(rawDoc.tracks) ||
    !Array.isArray(rawDoc.markers)
  ) {
    return {
      ok: false,
      losses: [
        {
          code: 'invalid-input',
          path: '$',
          severity: 'error',
          message: 'Expected a valid interchange timeline document.',
        },
      ],
    };
  }

  const doc = applyCapcutBakedOverlays(rawDoc, options);

  const losses: InterchangeIssue[] = [];
  const draftId = `${variant}-draft-1`;
  const assetById = new Map(doc.assets.map((asset) => [asset.id, asset] as const));

  const videos: Record<string, unknown>[] = [];
  const audios: Record<string, unknown>[] = [];
  const texts: Record<string, unknown>[] = [];
  const speeds: Record<string, unknown>[] = [];
  const metaMaterials: Record<string, unknown>[] = [];
  const emittedMaterialIds = new Set<string>();

  const ensureMediaMaterial = (
    assetId: string,
    preferredKind: 'video' | 'audio' | 'image',
    path: string,
  ): string => {
    const matId = `mat-${assetId}`;
    if (emittedMaterialIds.has(matId)) return matId;
    emittedMaterialIds.add(matId);
    const asset = assetById.get(assetId);
    if (!asset) {
      losses.push({
        code: 'media-unresolved',
        path,
        assetId,
        message: `Clip references missing asset metadata "${assetId}"; exported with empty draft path.`,
      });
      if (preferredKind === 'audio') {
        audios.push({ id: matId, type: 'music', name: assetId, path: '', duration: 0 });
      } else {
        videos.push({
          id: matId,
          type: preferredKind === 'image' ? 'photo' : 'video',
          material_name: assetId,
          path: '',
          width: doc.width,
          height: doc.height,
          duration: 0,
          has_audio: false,
        });
      }
      return matId;
    }

    if (
      hasMalformedSurrogates(asset.name) ||
      (asset.relativePath && hasMalformedSurrogates(asset.relativePath)) ||
      (asset.relinkHint && hasMalformedSurrogates(asset.relinkHint))
    ) {
      losses.push({
        code: 'invalid-text',
        path: `$.assets.${asset.id}`,
        assetId: asset.id,
        message: 'Asset name or path contains malformed UTF-16 surrogates.',
      });
    }

    const materialPath = asset.relativePath ?? asset.relinkHint ?? '';
    if (!asset.relativePath) {
      losses.push({
        code: 'media-unresolved',
        path: `$.assets.${asset.id}`,
        assetId: asset.id,
        referenceName: asset.name,
        ...(asset.relinkHint ? { relinkHint: asset.relinkHint } : {}),
        message: asset.relinkHint
          ? `Asset "${asset.name}" is not bundled inside the draft; retained path hint "${asset.relinkHint}".`
          : `Asset "${asset.name}" has no path and requires manual relinking in ${variant === 'jianying' ? 'Jianying Pro' : 'CapCut'}.`,
      });
    }

    const durUs = asset.durationUs ?? doc.durationUs;
    if (asset.kind === 'audio' || preferredKind === 'audio') {
      audios.push({
        id: matId,
        type: 'music',
        name: asset.name,
        path: materialPath,
        duration: durUs,
      });
      metaMaterials.push({
        id: matId,
        file_Path: materialPath,
        extra_info: asset.name,
        duration: durUs,
        metetype: 'music',
      });
    } else {
      const matType = asset.kind === 'image' ? 'photo' : 'video';
      videos.push({
        id: matId,
        type: matType,
        material_name: asset.name,
        path: materialPath,
        width: asset.width ?? doc.width,
        height: asset.height ?? doc.height,
        duration: durUs,
        has_audio: asset.hasAudio ?? asset.kind === 'video',
      });
      metaMaterials.push({
        id: matId,
        file_Path: materialPath,
        extra_info: asset.name,
        width: asset.width ?? doc.width,
        height: asset.height ?? doc.height,
        duration: durUs,
        metetype: matType,
      });
    }
    return matId;
  };

  let textCounter = 0;
  let speedCounter = 0;

  const draftTracks = [...doc.tracks]
    .sort((a, b) => a.order - b.order)
    .map((track, ti) => {
      const trackType = track.kind === 'title' ? 'text' : track.kind;
      const attribute =
        (track.enabled === false || track.muted === true ? 1 : 0) | (track.locked ? 2 : 0);
      const segments = [...track.clips]
        .sort((a, b) => a.startUs - b.startUs || a.id.localeCompare(b.id))
        .map((clip, ci) => {
          const path = `$.tracks[${ti}].clips[${ci}]`;
          for (const eff of clip.unsupportedEffects ?? []) {
            losses.push({
              code: 'unsupported-effect',
              path,
              effectName: eff.name,
              message: `Effect "${eff.name}" (${eff.category}) is not portable to ${variant} drafts and was omitted.`,
            });
          }
          if (clip.markers && clip.markers.length > 0) {
            losses.push({
              code: 'markers-limited-support',
              path: `${path}.markers`,
              message: `Clip "${clip.id}" markers are stored in time_marks metadata but may not render in all ${variant} versions.`,
            });
          }

          let materialId: string;
          const extraMaterialRefs: string[] = [];

          if (clip.kind === 'title') {
            materialId = `text-${++textCounter}-${clip.id}`;
            const title = clip.title ?? { text: clip.name };
            texts.push({
              id: materialId,
              type: 'text',
              content: encodeTextMaterialContent(title),
              font_name: title.fontFamily ?? 'Vazirmatn Variable',
              font_path: '',
              font_size: title.fontSizePx ?? 48,
              alignment: title.align === 'start' ? 0 : title.align === 'end' ? 2 : 1,
              check_flag: 7,
            });
          } else {
            const mediaKind =
              clip.kind === 'audio' ? 'audio' : clip.kind === 'image' ? 'image' : 'video';
            materialId = clip.assetId
              ? ensureMediaMaterial(clip.assetId, mediaKind, path)
              : ensureMediaMaterial(clip.id, mediaKind, path);
          }

          const speedVal = clip.playbackRate ?? 1;
          if (speedVal !== 1) {
            const speedId = `speed-${++speedCounter}`;
            speeds.push({ id: speedId, mode: 0, speed: speedVal, type: 'speed' });
            extraMaterialRefs.push(speedId);
          }

          const transform = clip.transform ?? {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
          };
          const halfW = doc.width / 2;
          const halfH = doc.height / 2;
          const normX = transform.x / halfW;
          const normY = -transform.y / halfH;
          const gain = resolveEffectiveGain(clip);

          return {
            id: clip.id,
            material_id: materialId,
            target_timerange: { start: clip.startUs, duration: clip.durationUs },
            source_timerange:
              clip.kind === 'title' ? null : { start: clip.sourceInUs, duration: clip.durationUs },
            clip: {
              transform: { x: normX, y: normY === 0 ? 0 : normY },
              scale: { x: transform.scaleX, y: transform.scaleY },
              rotation: transform.rotationDeg,
              alpha: transform.opacity ?? 1,
              flip: { horizontal: false, vertical: false },
            },
            volume: gain.linear,
            speed: speedVal,
            reverse: Boolean(clip.reversed),
            visible: clip.enabled !== false,
            extra_material_refs: extraMaterialRefs,
            render_index: track.order,
            ...(clip.markers && clip.markers.length > 0 ? { time_marks: clip.markers } : {}),
          };
        });

      return {
        id: track.id,
        type: trackType,
        name: track.name,
        attribute,
        flag: attribute,
        segments,
      };
    });

  if (doc.markers.length > 0) {
    losses.push({
      code: 'markers-limited-support',
      path: '$.markers',
      message: `Timeline markers are stored in time_marks metadata but may not display in all ${variant} desktop builds.`,
    });
  }
  for (const eff of doc.unsupportedEffects ?? []) {
    losses.push({
      code: 'unsupported-effect',
      path: eff.path,
      effectName: eff.name,
      message: eff.reason,
    });
  }

  const maxClipEnd = doc.tracks.reduce(
    (max, track) =>
      Math.max(max, ...track.clips.map((c: InterchangeTimelineClip) => c.startUs + c.durationUs)),
    0,
  );
  const totalDurationUs = Math.max(doc.durationUs, maxClipEnd);
  const numericFps =
    Math.round((doc.frameRate.numerator / doc.frameRate.denominator) * 1000) / 1000;

  const draftContent: Record<string, unknown> = {
    id: draftId,
    name: doc.name,
    version: 360000,
    platform: {
      app_id: variant === 'jianying' ? 3704 : 359289,
      app_source: variant,
      app_version: '5.0.0',
      os: 'windows',
    },
    canvas_config: {
      width: doc.width,
      height: doc.height,
      ratio: aspectRatioLabel(doc.width, doc.height),
    },
    fps: numericFps,
    duration: totalDurationUs,
    materials: {
      videos,
      audios,
      texts,
      speeds,
      video_effects: [],
      audio_effects: [],
      transitions: [],
      material_animations: [],
    },
    tracks: draftTracks,
    ...(doc.markers.length > 0 ? { time_marks: doc.markers } : {}),
  };

  const draftMetaInfo: Record<string, unknown> = {
    draft_id: draftId,
    draft_name: doc.name,
    draft_fold_path: '.',
    draft_root_path: '.',
    tm_duration: totalDurationUs,
    draft_materials: [
      {
        type: 0,
        value: metaMaterials,
      },
    ],
  };

  const fidelityReport = buildFidelityReport(variant, 'export', doc, losses, [
    `${variant === 'jianying' ? 'Jianying Pro' : 'CapCut'} uses integer microsecond segments; rational NTSC rates are exported as decimal fps (${numericFps}).`,
  ]);
  return {
    ok: true,
    draft: { variant, draftContent, draftMetaInfo },
    fidelityReport,
    losses,
  };
}

function parseJsonOrObject(input: unknown, label: string): Record<string, unknown> {
  if (typeof input === 'string') {
    if (hasMalformedSurrogates(input)) {
      throw new Error(`${label} contains malformed UTF-16 surrogates.`);
    }
    const parsed = JSON.parse(input) as unknown;
    if (!isRecord(parsed)) throw new Error(`${label} must parse to a JSON object.`);
    return parsed;
  }
  if (!isRecord(input)) throw new Error(`${label} must be a JSON object or JSON string.`);
  return input;
}

function importDraftInternal(
  draftContentInput: unknown,
  draftMetaInfoInput: unknown | undefined,
  expectedVariant?: CapcutVariant,
): CapcutImportResult {
  let content: Record<string, unknown>;
  let metaInfo: Record<string, unknown> | undefined;
  try {
    content = parseJsonOrObject(draftContentInput, 'draft_content.json');
    if (draftMetaInfoInput !== undefined) {
      metaInfo = parseJsonOrObject(draftMetaInfoInput, 'draft_meta_info.json');
    }
  } catch (error) {
    return {
      ok: false,
      losses: [
        {
          code: 'invalid-draft-json',
          path: '$',
          severity: 'error',
          message: error instanceof Error ? error.message : 'Invalid CapCut/Jianying draft JSON.',
        },
      ],
    };
  }

  const platform = isRecord(content.platform) ? content.platform : undefined;
  const detectedVariant: CapcutVariant =
    expectedVariant ??
    (platform?.app_source === 'jianying' || metaInfo?.draft_materials !== undefined
      ? 'jianying'
      : 'capcut');

  const canvas = isRecord(content.canvas_config) ? content.canvas_config : undefined;
  const width =
    typeof canvas?.width === 'number' && Number.isSafeInteger(canvas.width) && canvas.width > 0
      ? canvas.width
      : 1920;
  const height =
    typeof canvas?.height === 'number' && Number.isSafeInteger(canvas.height) && canvas.height > 0
      ? canvas.height
      : 1080;
  const frameRate = normalizeRationalFromCapcutFps(content.fps);
  const draftNameRaw =
    typeof content.name === 'string' && content.name.length > 0
      ? content.name
      : typeof metaInfo?.draft_name === 'string' && metaInfo.draft_name.length > 0
        ? metaInfo.draft_name
        : `Imported ${detectedVariant === 'jianying' ? 'Jianying' : 'CapCut'} Draft`;

  const losses: InterchangeIssue[] = [];
  try {
    const draftName = cleanUtf8Text(draftNameRaw, '$.name');

    // Index draft_meta_info materials (used by Jianying Pro when draft_content omits or uses placeholder paths).
    const metaMaterialById = new Map<
      string,
      {
        readonly filePath?: string;
        readonly extraInfo?: string;
        readonly width?: number;
        readonly height?: number;
        readonly duration?: number;
        readonly metetype?: string;
      }
    >();
    if (metaInfo && Array.isArray(metaInfo.draft_materials)) {
      for (const group of metaInfo.draft_materials) {
        if (!isRecord(group) || !Array.isArray(group.value)) continue;
        for (const item of group.value) {
          if (!isRecord(item) || typeof item.id !== 'string') continue;
          metaMaterialById.set(item.id, {
            ...(typeof item.file_Path === 'string' ? { filePath: item.file_Path } : {}),
            ...(typeof item.extra_info === 'string' ? { extraInfo: item.extra_info } : {}),
            ...(typeof item.width === 'number' ? { width: item.width } : {}),
            ...(typeof item.height === 'number' ? { height: item.height } : {}),
            ...(typeof item.duration === 'number' ? { duration: item.duration } : {}),
            ...(typeof item.metetype === 'string' ? { metetype: item.metetype } : {}),
          });
        }
      }
    }

    const materials = isRecord(content.materials) ? content.materials : {};
    const videoMatMap = new Map<string, Record<string, unknown>>();
    const audioMatMap = new Map<string, Record<string, unknown>>();
    const textMatMap = new Map<string, Record<string, unknown>>();
    const speedMatMap = new Map<string, number>();
    const unsupportedRefMap = new Map<
      string,
      { readonly name: string; readonly category: string }
    >();

    const indexMaterials = (raw: unknown, target: Map<string, Record<string, unknown>>): void => {
      if (!Array.isArray(raw)) return;
      for (const item of raw) {
        if (isRecord(item) && typeof item.id === 'string') target.set(item.id, item);
      }
    };
    indexMaterials(materials.videos, videoMatMap);
    indexMaterials(materials.audios, audioMatMap);
    indexMaterials(materials.texts, textMatMap);

    if (Array.isArray(materials.speeds)) {
      for (const s of materials.speeds) {
        if (
          isRecord(s) &&
          typeof s.id === 'string' &&
          typeof s.speed === 'number' &&
          Number.isFinite(s.speed)
        ) {
          speedMatMap.set(s.id, s.speed);
        }
      }
    }

    const indexUnsupported = (raw: unknown, category: string): void => {
      if (!Array.isArray(raw)) return;
      for (const item of raw) {
        if (!isRecord(item) || typeof item.id !== 'string') continue;
        const rawName =
          (typeof item.name === 'string' && item.name) ||
          (typeof item.effect_id === 'string' && item.effect_id) ||
          category;
        const name = cleanUtf8Text(rawName, `$.materials.${category}[${item.id}]`);
        unsupportedRefMap.set(item.id, { name, category });
      }
    };
    indexUnsupported(materials.video_effects, 'video_effect');
    indexUnsupported(materials.audio_effects, 'audio_effect');
    indexUnsupported(materials.transitions, 'transition');
    indexUnsupported(materials.material_animations, 'animation');

    const assets = new Map<string, InterchangeMediaAsset>();
    const registerAsset = (
      matId: string,
      kind: 'video' | 'audio' | 'image',
      mat: Record<string, unknown> | undefined,
      path: string,
    ): string => {
      if (assets.has(matId)) return matId;
      const meta = metaMaterialById.get(matId);
      const rawName =
        (typeof mat?.material_name === 'string' && mat.material_name) ||
        (typeof mat?.name === 'string' && mat.name) ||
        meta?.extraInfo ||
        matId;
      const rawPath =
        (typeof mat?.path === 'string' && mat.path.length > 0 ? mat.path : undefined) ??
        (meta?.filePath && meta.filePath.length > 0 ? meta.filePath : undefined);
      const name = cleanUtf8Text(rawName, `${path}.name`);
      const cleanPath = rawPath !== undefined ? cleanUtf8Text(rawPath, `${path}.path`) : undefined;
      const normalized = cleanPath !== undefined ? normalizeDraftPath(cleanPath) : undefined;

      const matW = typeof mat?.width === 'number' && mat.width > 0 ? mat.width : meta?.width;
      const matH = typeof mat?.height === 'number' && mat.height > 0 ? mat.height : meta?.height;
      const matDur =
        typeof mat?.duration === 'number' && mat.duration > 0 ? mat.duration : meta?.duration;
      const resolvedKind: 'video' | 'audio' | 'image' =
        mat?.type === 'photo' || meta?.metetype === 'photo' ? 'image' : kind;

      assets.set(matId, {
        id: matId,
        kind: resolvedKind,
        name,
        ...(normalized?.isBundledRelative && normalized.relativePath
          ? { relativePath: normalized.relativePath }
          : normalized?.relinkHint
            ? { relinkHint: normalized.relinkHint }
            : {}),
        ...(matW !== undefined && matW > 0 ? { width: matW } : {}),
        ...(matH !== undefined && matH > 0 ? { height: matH } : {}),
        ...(matDur !== undefined && matDur > 0 ? { durationUs: Math.round(matDur) } : {}),
        hasVideo: resolvedKind !== 'audio',
        hasAudio: resolvedKind === 'audio' || mat?.has_audio !== false,
      });

      if (!normalized?.isBundledRelative) {
        losses.push({
          code: 'media-unresolved',
          path,
          assetId: matId,
          referenceName: name,
          ...(normalized?.relinkHint ? { relinkHint: normalized.relinkHint } : {}),
          message: normalized?.relinkHint
            ? `Draft media "${name}" is not bundled inside the draft and is preserved strictly as an untrusted relink hint.`
            : `Draft media "${name}" has no path and requires explicit relinking.`,
        });
      }
      return matId;
    };

    if (!Array.isArray(content.tracks)) {
      return {
        ok: false,
        losses: [
          {
            code: 'invalid-tracks',
            path: '$.tracks',
            severity: 'error',
            message: 'CapCut/Jianying draft missing tracks array.',
          },
        ],
      };
    }

    const tracks: InterchangeTimelineTrack[] = [];
    for (let ti = 0; ti < content.tracks.length; ti++) {
      const rawTrack = content.tracks[ti];
      const trackPath = `$.tracks[${ti}]`;
      if (!isRecord(rawTrack) || !Array.isArray(rawTrack.segments)) continue;
      const rawType = typeof rawTrack.type === 'string' ? rawTrack.type : 'video';
      if (rawType !== 'video' && rawType !== 'audio' && rawType !== 'text') {
        losses.push({
          code: 'unsupported-track-type',
          path: trackPath,
          effectName: rawType,
          message: `Unsupported ${detectedVariant} track type "${rawType}" skipped.`,
        });
        continue;
      }

      const attr = typeof rawTrack.attribute === 'number' ? rawTrack.attribute : 0;
      const enabled = (attr & 1) === 0;
      const locked = (attr & 2) !== 0;
      const trackKind: InterchangeTimelineTrack['kind'] = rawType === 'text' ? 'title' : rawType;
      const clips: InterchangeTimelineClip[] = [];

      for (let ci = 0; ci < rawTrack.segments.length; ci++) {
        const seg = rawTrack.segments[ci];
        const segPath = `${trackPath}.segments[${ci}]`;
        if (!isRecord(seg) || !isRecord(seg.target_timerange)) continue;
        const startUs = Number(seg.target_timerange.start);
        const durationUs = Number(seg.target_timerange.duration);
        if (
          !Number.isSafeInteger(startUs) ||
          startUs < 0 ||
          !Number.isSafeInteger(durationUs) ||
          durationUs <= 0
        ) {
          losses.push({
            code: 'invalid-timerange',
            path: `${segPath}.target_timerange`,
            message: 'Skipped segment with invalid target_timerange.',
          });
          continue;
        }
        const sourceInUs =
          isRecord(seg.source_timerange) &&
          Number.isSafeInteger(seg.source_timerange.start) &&
          Number(seg.source_timerange.start) >= 0
            ? Number(seg.source_timerange.start)
            : 0;
        const segId = typeof seg.id === 'string' && seg.id.length > 0 ? seg.id : `${ti}-${ci}`;
        const matId = typeof seg.material_id === 'string' ? seg.material_id : segId;

        let speed =
          typeof seg.speed === 'number' && Number.isFinite(seg.speed) && seg.speed >= 0
            ? seg.speed
            : 1;
        const unsupportedEffects: Array<{ readonly name: string; readonly category: string }> = [];
        if (Array.isArray(seg.extra_material_refs)) {
          for (const refId of seg.extra_material_refs) {
            if (typeof refId !== 'string') continue;
            const sp = speedMatMap.get(refId);
            if (sp !== undefined) {
              speed = sp;
              continue;
            }
            const unsup = unsupportedRefMap.get(refId);
            if (unsup) {
              unsupportedEffects.push(unsup);
              losses.push({
                code: 'unsupported-effect',
                path: `${segPath}.extra_material_refs`,
                effectName: unsup.name,
                message: `${detectedVariant} effect "${unsup.name}" (${unsup.category}) is not natively portable and was recorded as a loss.`,
              });
            }
          }
        }

        let transform: InterchangeTransform | undefined;
        if (isRecord(seg.clip)) {
          const tr = isRecord(seg.clip.transform) ? seg.clip.transform : undefined;
          const sc = isRecord(seg.clip.scale) ? seg.clip.scale : undefined;
          const x = typeof tr?.x === 'number' && Number.isFinite(tr.x) ? tr.x * (width / 2) : 0;
          const y = typeof tr?.y === 'number' && Number.isFinite(tr.y) ? -tr.y * (height / 2) : 0;
          const scaleX = typeof sc?.x === 'number' && sc.x > 0 ? sc.x : 1;
          const scaleY = typeof sc?.y === 'number' && sc.y > 0 ? sc.y : 1;
          const rotationDeg =
            typeof seg.clip.rotation === 'number' && Number.isFinite(seg.clip.rotation)
              ? seg.clip.rotation
              : 0;
          const alpha =
            typeof seg.clip.alpha === 'number' && Number.isFinite(seg.clip.alpha)
              ? Math.min(1, Math.max(0, seg.clip.alpha))
              : 1;
          transform = {
            x,
            y: y === 0 ? 0 : y,
            scaleX,
            scaleY,
            rotationDeg,
            ...(alpha !== 1 ? { opacity: alpha } : {}),
          };
        }

        const segMarkers: InterchangeMarker[] = Array.isArray(seg.time_marks)
          ? (seg.time_marks as unknown[]).filter(isRecord).map((m, mi) => ({
              id:
                typeof m.id === 'string'
                  ? cleanUtf8Text(m.id, `${segPath}.time_marks[${mi}].id`)
                  : `cc-m-${ti}-${ci}-${mi}`,
              timeUs: typeof m.timeUs === 'number' && Number.isSafeInteger(m.timeUs) ? m.timeUs : 0,
              label:
                typeof m.label === 'string'
                  ? cleanUtf8Text(m.label, `${segPath}.time_marks[${mi}].label`)
                  : 'Marker',
              ...(typeof m.note === 'string'
                ? { note: cleanUtf8Text(m.note, `${segPath}.time_marks[${mi}].note`) }
                : {}),
            }))
          : [];

        if (rawType === 'text') {
          const textMat = textMatMap.get(matId);
          const parsedContent = parseTextMaterialContent(textMat?.content);
          const textStr = cleanUtf8Text(parsedContent.text, `${segPath}.text`);
          const fontName =
            typeof textMat?.font_name === 'string' && textMat.font_name
              ? cleanUtf8Text(textMat.font_name, `${segPath}.font_name`)
              : undefined;
          const fontSize =
            parsedContent.fontSizePx ??
            (typeof textMat?.font_size === 'number' ? textMat.font_size : undefined);
          const alignNum = typeof textMat?.alignment === 'number' ? textMat.alignment : 1;
          const align: 'start' | 'center' | 'end' =
            alignNum === 0 ? 'start' : alignNum === 2 ? 'end' : 'center';
          clips.push({
            id: segId,
            kind: 'title',
            name: textStr.slice(0, 48) || segId,
            startUs,
            durationUs,
            sourceInUs: 0,
            enabled: seg.visible !== false,
            ...(transform ? { transform } : {}),
            title: {
              text: textStr,
              ...(fontName ? { fontFamily: fontName } : {}),
              ...(fontSize !== undefined && fontSize > 0 ? { fontSizePx: fontSize } : {}),
              direction: inferTextDirection(textStr),
              align,
              ...(parsedContent.bold ? { bold: true } : {}),
              ...(parsedContent.italic ? { italic: true } : {}),
            },
            ...(segMarkers.length > 0 ? { markers: segMarkers } : {}),
            ...(unsupportedEffects.length > 0 ? { unsupportedEffects } : {}),
          });
        } else {
          const mat = rawType === 'audio' ? audioMatMap.get(matId) : videoMatMap.get(matId);
          const assetKind: 'video' | 'audio' | 'image' =
            rawType === 'audio' ? 'audio' : mat?.type === 'photo' ? 'image' : 'video';
          const assetId = registerAsset(matId, assetKind, mat, `${segPath}.material`);
          const volume =
            typeof seg.volume === 'number' && Number.isFinite(seg.volume) && seg.volume >= 0
              ? seg.volume
              : 1;
          clips.push({
            id: segId,
            kind: assetKind,
            name: assets.get(assetId)?.name ?? segId,
            assetId,
            startUs,
            durationUs,
            sourceInUs,
            gain: volume,
            gainDb: linearGainToDb(volume),
            ...(volume === 0 ? { mute: true } : {}),
            ...(speed !== 1 ? { playbackRate: speed } : {}),
            ...(seg.reverse === true ? { reversed: true } : {}),
            enabled: seg.visible !== false,
            ...(transform ? { transform } : {}),
            ...(segMarkers.length > 0 ? { markers: segMarkers } : {}),
            ...(unsupportedEffects.length > 0 ? { unsupportedEffects } : {}),
          });
        }
      }

      tracks.push({
        id:
          typeof rawTrack.id === 'string' && rawTrack.id.length > 0
            ? rawTrack.id
            : `${detectedVariant}-track-${ti + 1}`,
        kind: trackKind,
        name:
          typeof rawTrack.name === 'string' && rawTrack.name.length > 0
            ? cleanUtf8Text(rawTrack.name, `${trackPath}.name`)
            : `${trackKind} ${ti + 1}`,
        order: ti,
        enabled,
        locked,
        ...(!enabled ? { muted: true } : {}),
        clips: clips.sort((a, b) => a.startUs - b.startUs || a.id.localeCompare(b.id)),
      });
    }

    // Record any unreferenced material effects/transitions as timeline losses.
    for (const [id, eff] of unsupportedRefMap) {
      const referenced = tracks.some((t) =>
        t.clips.some((c) => c.unsupportedEffects?.some((u) => u.name === eff.name)),
      );
      if (!referenced) {
        losses.push({
          code: 'unsupported-effect',
          path: `$.materials.${eff.category}[${id}]`,
          effectName: eff.name,
          message: `${detectedVariant} material "${eff.name}" (${eff.category}) is not supported and was skipped.`,
        });
      }
    }

    const markers: InterchangeMarker[] = Array.isArray(content.time_marks)
      ? (content.time_marks as unknown[]).filter(isRecord).map((m, mi) => ({
          id:
            typeof m.id === 'string'
              ? cleanUtf8Text(m.id, `$.time_marks[${mi}].id`)
              : `cc-tl-m-${mi}`,
          timeUs: typeof m.timeUs === 'number' && Number.isSafeInteger(m.timeUs) ? m.timeUs : 0,
          ...(typeof m.durationUs === 'number' &&
          Number.isSafeInteger(m.durationUs) &&
          m.durationUs > 0
            ? { durationUs: m.durationUs }
            : {}),
          label:
            typeof m.label === 'string'
              ? cleanUtf8Text(m.label, `$.time_marks[${mi}].label`)
              : 'Marker',
          ...(typeof m.note === 'string'
            ? { note: cleanUtf8Text(m.note, `$.time_marks[${mi}].note`) }
            : {}),
          ...(typeof m.kind === 'string' && (m.kind === 'marker' || m.kind === 'chapter')
            ? { kind: m.kind }
            : {}),
        }))
      : [];

    const maxClipEndUs = tracks.reduce(
      (max, track) => Math.max(max, ...track.clips.map((c) => c.startUs + c.durationUs)),
      0,
    );
    const declaredDur =
      typeof content.duration === 'number' && Number.isSafeInteger(content.duration)
        ? content.duration
        : 0;

    const document: InterchangeTimelineDocument = {
      name: draftName,
      width,
      height,
      frameRate,
      durationUs: Math.max(declaredDur, maxClipEndUs),
      assets: [...assets.values()],
      tracks,
      markers,
    };

    const fidelityReport = buildFidelityReport(detectedVariant, 'import', document, losses, [
      `${detectedVariant === 'jianying' ? 'Jianying Pro' : 'CapCut'} non-bundled paths are retained strictly as untrusted UTF-8 relink hints.`,
    ]);
    return { ok: true, variant: detectedVariant, document, fidelityReport, losses };
  } catch (error) {
    if (error instanceof InvalidDraftTextError) {
      return {
        ok: false,
        losses: [
          { code: 'invalid-text', path: error.path, severity: 'error', message: error.message },
        ],
      };
    }
    throw error;
  }
}

export function exportCapcutDraft(
  doc: InterchangeTimelineDocument,
  options: CapcutExportOptions = {},
): CapcutExportResult {
  return exportDraftInternal(doc, 'capcut', options);
}

export function importCapcutDraft(
  draftContentInput: unknown,
  draftMetaInfoInput?: unknown,
): CapcutImportResult {
  return importDraftInternal(draftContentInput, draftMetaInfoInput, 'capcut');
}

export function exportJianyingDraft(
  doc: InterchangeTimelineDocument,
  options: CapcutExportOptions = {},
): CapcutExportResult {
  return exportDraftInternal(doc, 'jianying', options);
}

export function importJianyingDraft(
  draftContentInput: unknown,
  draftMetaInfoInput?: unknown,
): CapcutImportResult {
  return importDraftInternal(draftContentInput, draftMetaInfoInput, 'jianying');
}
