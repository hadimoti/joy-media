import {
  createEmptyEditorProject,
  DEFAULT_TEXT_STYLE_V1,
  emptyLookInstancesDocument,
  isValidPlaybackRate,
  rational,
  resolveContentFontFamily,
  textDocumentFromString,
  textDocumentToString,
  UNIVERSAL_TIMELINE_SCHEMA_VERSION,
  type AssetRecordV1,
  type Clip,
  type JoyProjectV1,
  type LookInstancesDocument,
  type MarkerV1,
  type ProjectAudioClipV1,
  type SpikeProject,
  type Track,
  type TrackV1,
  type UniversalTimelineItem,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import {
  inferTextDirection,
  isRecord,
  linearGainToDb,
  type InterchangeIssue,
  type InterchangeMarker,
  type InterchangeMediaAsset,
  type InterchangeTimelineClip,
  type InterchangeTimelineDocument,
  type InterchangeTimelineTrack,
  type InterchangeTransform,
} from './interchange-types.js';

export interface JoyProjectBundleInput {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
  readonly lookInstances?: LookInstancesDocument;
}

export interface JoyInterchangeToProjectOptions {
  readonly projectId: string;
  readonly title?: string;
  readonly now?: string;
  readonly resolvedAssets?: Readonly<
    Record<
      string,
      {
        readonly assetId: string;
        readonly sha256?: string;
        readonly bytes?: number;
        readonly mimeType?: string;
        readonly displayName?: string;
        readonly kind?: 'video' | 'audio' | 'image';
      }
    >
  >;
}

export interface JoyInterchangeProjectResult {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
  readonly lookInstances: LookInstancesDocument;
  readonly losses: readonly InterchangeIssue[];
}

function stringMap(raw: unknown): Readonly<Record<string, string>> {
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' && v.length > 0) out[k] = v;
  }
  return out;
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function safeIdSlug(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'item';
}

/** Extract a full multi-track InterchangeTimelineDocument from a saved JOY project bundle. */
export function joyProjectToInterchangeTimeline(
  bundle: JoyProjectBundleInput,
  options: {
    readonly trackId?: string;
    readonly mediaPaths?: Readonly<Record<string, string>>;
  } = {},
): {
  readonly document: InterchangeTimelineDocument;
  readonly losses: readonly InterchangeIssue[];
} {
  const { timeline, visual } = bundle;
  const rootId = timeline.rootCompositionId;
  const comp = timeline.compositions[rootId];
  const vComp = visual.compositions[visual.rootCompositionId];
  if (!comp) {
    throw new Error(`Root composition "${rootId}" is missing from timeline.`);
  }

  const losses: InterchangeIssue[] = [];
  const clipObjects = stringMap(visual.pluginData['joy.clipObjects']);
  const elementKinds = stringMap(visual.pluginData['joy.timelineElementKinds']);
  const audioClips = visual.audio?.clips ?? {};
  const usedAssets = new Map<string, InterchangeMediaAsset>();
  const unsupportedEffects: Array<{
    readonly name: string;
    readonly path: string;
    readonly reason: string;
  }> = [];

  if (visual.colorGrade !== undefined) {
    unsupportedEffects.push({
      name: 'Master Color Grade',
      path: '$.colorGrade',
      reason: 'Master color grade parameters are not exported to external NLE timelines.',
    });
  }
  if (visual.transitions && visual.transitions.length > 0) {
    for (const tr of visual.transitions) {
      if (options.trackId && tr.trackId !== options.trackId) continue;
      unsupportedEffects.push({
        name: tr.type,
        path: `$.transitions.${tr.id}`,
        reason: `Transition "${tr.type}" is not exported as an active NLE transition.`,
      });
    }
  }
  if (visual.sceneDocuments && Object.keys(visual.sceneDocuments).length > 0) {
    unsupportedEffects.push({
      name: '3D Scene Documents',
      path: '$.sceneDocuments',
      reason: '3D scene documents are outside external NLE timeline interchange.',
    });
  }

  const registerAsset = (assetId: string): InterchangeMediaAsset | undefined => {
    if (usedAssets.has(assetId)) return usedAssets.get(assetId);
    const asset = visual.assets[assetId];
    if (!asset || asset.kind === 'lut' || asset.kind === 'other') return undefined;
    const relPath = options.mediaPaths?.[assetId];
    const mapped: InterchangeMediaAsset = {
      id: asset.id,
      kind: asset.kind,
      name: asset.displayName || asset.id,
      ...(relPath ? { relativePath: relPath } : {}),
      ...(asset.sha256 ? { sha256: asset.sha256 } : {}),
      ...(asset.bytes ? { bytes: asset.bytes } : {}),
      ...(asset.descriptor?.width ? { width: asset.descriptor.width } : {}),
      ...(asset.descriptor?.height ? { height: asset.descriptor.height } : {}),
      ...(asset.descriptor?.durationUs ? { durationUs: asset.descriptor.durationUs } : {}),
      frameRate: { numerator: comp.frameRate.num, denominator: comp.frameRate.den },
      hasVideo: asset.kind === 'video' || asset.kind === 'image',
      hasAudio: asset.kind === 'video' || asset.kind === 'audio',
    };
    usedAssets.set(assetId, mapped);
    return mapped;
  };

  const selectedTracks = comp.tracks
    .filter((t) => options.trackId === undefined || t.id === options.trackId)
    .sort((a, b) => a.order - b.order);

  const tracks: InterchangeTimelineTrack[] = [];
  let nextVideoLane = 0;
  let nextAudioLane = -1;

  for (const track of selectedTracks) {
    const isAudioTrack = track.family === 'audio';
    const clips: InterchangeTimelineClip[] = [];

    for (const clip of [...track.clips].sort(
      (a, b) => a.startUs - b.startUs || a.id.localeCompare(b.id),
    )) {
      if (clip.kind === 'composition') {
        losses.push({
          code: 'compound-clip-omitted',
          path: `$.tracks.${track.id}.clips.${clip.id}`,
          message: `Nested composition clip "${clip.id}" is omitted from flat timeline interchange.`,
        });
        continue;
      }

      const objId = clipObjects[clip.id];
      const obj = objId ? visual.visualObjects[objId] : undefined;
      const explicitKind = elementKinds[clip.id];
      const isText =
        explicitKind === 'text' || obj?.kind === 'text' || clip.assetId.startsWith('joy.text:');
      const assetMeta = !isText ? registerAsset(clip.assetId) : undefined;
      const clipAudio = audioClips[clip.id];
      const clipUnsupported: Array<{
        readonly name: string;
        readonly effectId?: string;
        readonly category: string;
      }> = [];

      if (obj?.effects) {
        for (const eff of obj.effects) {
          if (eff.enabled) {
            clipUnsupported.push({
              name: eff.label ?? eff.effectId,
              effectId: eff.effectId,
              category: 'visual-effect',
            });
          }
        }
      }
      if (visual.clipColorGrades?.[clip.id]) {
        clipUnsupported.push({ name: 'Clip Color Grade', category: 'color' });
      }
      if (
        (obj?.animations && Object.keys(obj.animations).length > 0) ||
        (obj?.expressions && Object.keys(obj.expressions).length > 0) ||
        obj?.spatialPath ||
        Object.values(visual.propertyAnimations ?? {}).some(
          (anim) =>
            anim.binding.ownerId === clip.id ||
            (objId !== undefined && anim.binding.ownerId === objId),
        )
      ) {
        clipUnsupported.push({ name: 'Property Animation', category: 'animation' });
      }
      if (clip.timeRemap !== undefined) {
        clipUnsupported.push({ name: 'Time Remap', category: 'time-remap' });
      }

      let transform: InterchangeTransform | undefined;
      if (obj?.transform) {
        transform = {
          x: obj.transform.x - comp.width / 2,
          y: obj.transform.y - comp.height / 2,
          scaleX: obj.transform.scaleX,
          scaleY: obj.transform.scaleY,
          rotationDeg: obj.transform.rotationDeg,
          ...(obj.transform.anchorX !== undefined ? { anchorX: obj.transform.anchorX } : {}),
          ...(obj.transform.anchorY !== undefined ? { anchorY: obj.transform.anchorY } : {}),
          ...(obj.transform.opacity !== 1 ? { opacity: obj.transform.opacity } : {}),
        };
      }

      if (isText) {
        const text =
          obj?.textDocument !== undefined
            ? textDocumentToString(obj.textDocument)
            : (obj?.text ?? clip.id);
        const style = obj?.textStyle;
        clips.push({
          id: clip.id,
          kind: 'title',
          name: text.slice(0, 48) || clip.id,
          startUs: clip.startUs,
          durationUs: clip.durationUs,
          sourceInUs: 0,
          ...(transform ? { transform } : {}),
          title: {
            text,
            ...(style?.fontFamily ? { fontFamily: style.fontFamily } : {}),
            ...(style?.fontSizePx ? { fontSizePx: style.fontSizePx } : {}),
            ...(style?.direction
              ? { direction: style.direction }
              : { direction: inferTextDirection(text) }),
            ...(style?.align ? { align: style.align } : {}),
            ...(style && style.fontWeight >= 700 ? { bold: true } : {}),
            ...(style?.italic ? { italic: true } : {}),
          },
          ...(clipUnsupported.length > 0 ? { unsupportedEffects: clipUnsupported } : {}),
        });
      } else {
        const clipKind: InterchangeTimelineClip['kind'] =
          isAudioTrack || assetMeta?.kind === 'audio'
            ? 'audio'
            : assetMeta?.kind === 'image'
              ? 'image'
              : 'video';
        clips.push({
          id: clip.id,
          kind: clipKind,
          name: assetMeta?.name ?? clip.id,
          assetId: clip.assetId,
          startUs: clip.startUs,
          durationUs: clip.durationUs,
          sourceInUs: clip.sourceInUs,
          ...(clipAudio
            ? {
                gain: clipAudio.gain,
                gainDb: linearGainToDb(clipAudio.gain),
                pan: clipAudio.pan,
                mute: clipAudio.mute,
              }
            : {}),
          ...(clip.playbackRate !== undefined && clip.playbackRate !== 1
            ? { playbackRate: clip.playbackRate }
            : {}),
          ...(clip.reversed === true ? { reversed: true } : {}),
          ...(transform ? { transform } : {}),
          ...(clipUnsupported.length > 0 ? { unsupportedEffects: clipUnsupported } : {}),
        });
      }
    }

    // Also include visual caption tracks if present and not filtered out by trackId
    const trackKind: InterchangeTimelineTrack['kind'] = isAudioTrack
      ? 'audio'
      : clips.length > 0 && clips.every((c) => c.kind === 'title')
        ? 'title'
        : 'video';

    const lane = isAudioTrack ? nextAudioLane-- : nextVideoLane++;
    tracks.push({
      id: track.id,
      kind: trackKind,
      name: track.name ?? track.id,
      order: track.order,
      lane,
      enabled: track.enabled,
      locked: track.locked === true,
      ...(track.muted === true ? { muted: true } : {}),
      clips,
    });
  }

  // Export caption clips from visual composition as title tracks when not restricted to a single non-caption track.
  if (vComp) {
    for (const vTrack of vComp.tracks) {
      if (vTrack.kind !== 'caption') continue;
      if (options.trackId !== undefined && options.trackId !== vTrack.id) continue;
      const titleClips: InterchangeTimelineClip[] = [];
      for (const clip of vTrack.clips) {
        if (clip.kind !== 'caption') continue;
        const doc = visual.captionDocuments[clip.captionDocumentId];
        if (!doc) continue;
        const text = doc.segments
          .map(
            (seg) =>
              seg.textOverride ?? seg.wordIds.map((wid) => doc.words[wid]?.text ?? '').join(' '),
          )
          .filter(Boolean)
          .join('\n');
        titleClips.push({
          id: clip.id,
          kind: 'title',
          name: `Caption ${clip.id}`,
          startUs: clip.startUs,
          durationUs: clip.durationUs,
          sourceInUs: 0,
          role: 'captions',
          title: {
            text: text || clip.id,
            direction: doc.direction,
            align: 'center',
          },
        });
      }
      if (titleClips.length > 0) {
        tracks.push({
          id: vTrack.id,
          kind: 'title',
          name: vTrack.name,
          order: tracks.length,
          lane: nextVideoLane++,
          role: 'captions',
          enabled: vTrack.enabled,
          locked: vTrack.locked,
          clips: titleClips,
        });
      }
    }
  }

  const markers: InterchangeMarker[] = visual.markers.map((m) => ({
    id: m.id,
    timeUs: m.timeUs,
    label: m.label,
    ...(m.color ? { color: m.color } : {}),
    ...(m.kind ? { kind: m.kind } : {}),
  }));

  return {
    document: {
      name: visual.title || comp.name || timeline.id,
      width: comp.width,
      height: comp.height,
      frameRate: { numerator: comp.frameRate.num, denominator: comp.frameRate.den },
      durationUs: comp.durationUs,
      assets: [...usedAssets.values()],
      tracks,
      markers,
      ...(unsupportedEffects.length > 0 ? { unsupportedEffects } : {}),
    },
    losses,
  };
}

/** Convert an imported InterchangeTimelineDocument into a schema-valid JOY project bundle. */
export function interchangeTimelineToJoyProject(
  doc: InterchangeTimelineDocument,
  options: JoyInterchangeToProjectOptions,
): JoyInterchangeProjectResult {
  const now = options.now ?? '1970-01-01T00:00:00.000Z';
  const title = (options.title ?? doc.name).trim() || 'Imported Timeline';
  const frameRate = rational(doc.frameRate.numerator, doc.frameRate.denominator);
  const maxClipEnd = doc.tracks.reduce(
    (max, track) => Math.max(max, ...track.clips.map((c) => c.startUs + c.durationUs)),
    0,
  );
  const durationUs = Math.max(doc.durationUs, maxClipEnd, 1_000_000);
  const approxFps = Math.max(
    1,
    Math.min(240, Math.round(doc.frameRate.numerator / doc.frameRate.denominator)),
  );

  const empty = createEmptyEditorProject({
    projectId: options.projectId,
    title,
    now,
    width: doc.width,
    height: doc.height,
    fps: approxFps,
    durationUs,
  });

  const losses: InterchangeIssue[] = [];
  const assets: Record<string, AssetRecordV1> = {};
  const assetIdMap = new Map<string, string>();

  doc.assets.forEach((asset, index) => {
    const resolved = options.resolvedAssets?.[asset.id];
    if (resolved) {
      assetIdMap.set(asset.id, resolved.assetId);
      assets[resolved.assetId] = {
        id: resolved.assetId,
        kind: resolved.kind ?? asset.kind,
        displayName: resolved.displayName ?? asset.name,
        ...(resolved.sha256 ? { sha256: resolved.sha256 } : {}),
        ...(resolved.bytes ? { bytes: resolved.bytes } : {}),
        descriptor: {
          mimeType:
            resolved.mimeType ??
            (asset.kind === 'audio'
              ? 'audio/wav'
              : asset.kind === 'image'
                ? 'image/png'
                : 'video/mp4'),
          ...(asset.durationUs !== undefined && asset.durationUs > 0
            ? { durationUs: asset.durationUs }
            : {}),
          ...(asset.width !== undefined && asset.width > 0 ? { width: asset.width } : {}),
          ...(asset.height !== undefined && asset.height > 0 ? { height: asset.height } : {}),
        },
      };
    } else {
      const unresolvedId = `unresolved-import-${index + 1}-${safeIdSlug(asset.id)}`;
      assetIdMap.set(asset.id, unresolvedId);
      assets[unresolvedId] = {
        id: unresolvedId,
        kind: asset.kind,
        displayName: asset.name || unresolvedId,
        originalIdentity: { state: 'unresolved-import' },
        ...(asset.width || asset.height || asset.durationUs
          ? {
              descriptor: {
                mimeType:
                  asset.kind === 'audio'
                    ? 'audio/wav'
                    : asset.kind === 'image'
                      ? 'image/png'
                      : 'video/mp4',
                ...(asset.durationUs !== undefined && asset.durationUs > 0
                  ? { durationUs: asset.durationUs }
                  : {}),
                ...(asset.width !== undefined && asset.width > 0 ? { width: asset.width } : {}),
                ...(asset.height !== undefined && asset.height > 0 ? { height: asset.height } : {}),
              },
            }
          : {}),
      };
    }
  });

  const visualObjects: Record<string, VisualObjectV1> = {};
  const clipObjects: Record<string, string> = {};
  const elementKinds: Record<string, string> = {};
  const audioClipMix: Record<string, ProjectAudioClipV1> = {};
  const seenTrackIds = new Set<string>();
  const seenClipIds = new Set<string>();
  const tracks: Track[] = [];
  const universalItems: UniversalTimelineItem[] = [];

  doc.tracks.forEach((srcTrack, ti) => {
    let trackId = srcTrack.id || `track-${ti}`;
    if (seenTrackIds.has(trackId)) trackId = `${trackId}-${ti}`;
    seenTrackIds.add(trackId);
    const family = srcTrack.kind === 'audio' ? ('audio' as const) : ('visual' as const);
    const clips: Clip[] = [];
    let withinTrackOrder = 0;

    srcTrack.clips.forEach((srcClip, ci) => {
      let clipId = srcClip.id || `${trackId}-clip-${ci}`;
      if (seenClipIds.has(clipId)) clipId = `${clipId}-${ti}-${ci}`;
      seenClipIds.add(clipId);

      const startUs = Math.max(0, Math.round(srcClip.startUs));
      const clipDurUs = Math.max(1, Math.round(srcClip.durationUs));
      const sourceInUs = Math.max(0, Math.round(srcClip.sourceInUs));

      let playbackRate = srcClip.playbackRate;
      if (playbackRate !== undefined && playbackRate !== 1 && !isValidPlaybackRate(playbackRate)) {
        losses.push({
          code: 'playback-rate-clamped',
          path: `$.tracks[${ti}].clips[${ci}]`,
          message: `Clip "${srcClip.name}" playback rate (${playbackRate}x) is outside JOY [0.1, 8] and was reset to 1x.`,
        });
        playbackRate = undefined;
      }

      if (srcClip.kind === 'title') {
        const textContent = srcClip.title?.text || srcClip.name || 'Title';
        const requestedFont = srcClip.title?.fontFamily;
        const resolvedFont = resolveContentFontFamily(requestedFont);
        if (requestedFont && resolvedFont !== requestedFont) {
          losses.push({
            code: 'font-substituted',
            path: `$.tracks[${ti}].clips[${ci}].title.fontFamily`,
            message: `Font "${requestedFont}" is not bundled; mapped to "${resolvedFont}".`,
          });
        }
        const objectId = `obj-${clipId}`;
        const tr = srcClip.transform;
        visualObjects[objectId] = {
          id: objectId,
          kind: 'text',
          text: textContent,
          textDocument: textDocumentFromString(textContent, `${objectId}-block`),
          textStyle: {
            ...DEFAULT_TEXT_STYLE_V1,
            fontFamily: resolvedFont,
            fontSizePx:
              srcClip.title?.fontSizePx !== undefined && srcClip.title.fontSizePx > 0
                ? srcClip.title.fontSizePx
                : DEFAULT_TEXT_STYLE_V1.fontSizePx,
            fontWeight: srcClip.title?.bold ? 700 : 400,
            italic: Boolean(srcClip.title?.italic),
            direction: srcClip.title?.direction ?? inferTextDirection(textContent),
            align: srcClip.title?.align ?? 'center',
          },
          transform: {
            x: doc.width / 2 + (tr?.x ?? 0),
            y: doc.height / 2 + (tr?.y ?? 0),
            scaleX: tr?.scaleX && tr.scaleX > 0 ? tr.scaleX : 1,
            scaleY: tr?.scaleY && tr.scaleY > 0 ? tr.scaleY : 1,
            rotationDeg: tr?.rotationDeg ?? 0,
            opacity: tr?.opacity !== undefined ? clamp(tr.opacity, 0, 1) : 1,
            ...(tr?.anchorX !== undefined ? { anchorX: clamp(tr.anchorX, -1, 2) } : {}),
            ...(tr?.anchorY !== undefined ? { anchorY: clamp(tr.anchorY, -1, 2) } : {}),
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        };
        clipObjects[clipId] = objectId;
        elementKinds[clipId] = 'text';
        clips.push({
          id: clipId,
          kind: 'video',
          assetId: 'joy.text:interchange',
          startUs,
          durationUs: clipDurUs,
          sourceInUs: 0,
        });
        universalItems.push({
          id: clipId,
          compositionId: 'root',
          trackId,
          elementKind: 'text',
          startUs,
          durationUs: clipDurUs,
          source: { kind: 'object', id: objectId },
          withinTrackOrder: withinTrackOrder++,
        });
      } else {
        const mappedAssetId =
          (srcClip.assetId ? assetIdMap.get(srcClip.assetId) : undefined) ??
          `unresolved-import-missing-${safeIdSlug(clipId)}`;
        if (!assets[mappedAssetId]) {
          assets[mappedAssetId] = {
            id: mappedAssetId,
            kind: srcClip.kind === 'audio' ? 'audio' : srcClip.kind === 'image' ? 'image' : 'video',
            displayName: srcClip.name || mappedAssetId,
            originalIdentity: { state: 'unresolved-import' },
          };
        }
        if (srcClip.transform !== undefined || srcClip.kind === 'image') {
          const tr = srcClip.transform;
          const objectId = `obj-${clipId}`;
          visualObjects[objectId] = {
            id: objectId,
            kind: srcClip.kind === 'image' ? 'image' : 'null',
            assetId: mappedAssetId,
            transform: {
              x: doc.width / 2 + (tr?.x ?? 0),
              y: doc.height / 2 + (tr?.y ?? 0),
              scaleX: tr?.scaleX && tr.scaleX > 0 ? tr.scaleX : 1,
              scaleY: tr?.scaleY && tr.scaleY > 0 ? tr.scaleY : 1,
              rotationDeg: tr?.rotationDeg ?? 0,
              opacity: tr?.opacity !== undefined ? clamp(tr.opacity, 0, 1) : 1,
              ...(tr?.anchorX !== undefined ? { anchorX: clamp(tr.anchorX, -1, 2) } : {}),
              ...(tr?.anchorY !== undefined ? { anchorY: clamp(tr.anchorY, -1, 2) } : {}),
              crop: { left: 0, top: 0, right: 0, bottom: 0 },
            },
          };
          clipObjects[clipId] = objectId;
        }
        if (srcClip.gain !== undefined || srcClip.mute === true || srcClip.pan !== undefined) {
          const rawGain = srcClip.gain ?? 1;
          const clampedGain = clamp(rawGain, 0, 2);
          if (rawGain > 2) {
            losses.push({
              code: 'audio-gain-clamped',
              path: `$.tracks[${ti}].clips[${ci}].gain`,
              message: `Clip "${srcClip.name}" gain (${rawGain}) clamped to JOY maximum (2.0).`,
            });
          }
          audioClipMix[clipId] = {
            gain: clampedGain,
            pan: clamp(srcClip.pan ?? 0, -1, 1),
            mute: Boolean(srcClip.mute),
            solo: false,
          };
        }
        clips.push({
          id: clipId,
          kind: 'video',
          assetId: mappedAssetId,
          startUs,
          durationUs: clipDurUs,
          sourceInUs,
          ...(playbackRate !== undefined && playbackRate !== 1 ? { playbackRate } : {}),
          ...(srcClip.reversed === true ? { reversed: true } : {}),
        });
        universalItems.push({
          id: clipId,
          compositionId: 'root',
          trackId,
          elementKind:
            family === 'audio' || srcClip.kind === 'audio'
              ? 'audio'
              : srcClip.kind === 'image'
                ? 'image'
                : 'video',
          startUs,
          durationUs: clipDurUs,
          sourceInUs,
          source:
            srcClip.kind === 'image' && clipObjects[clipId]
              ? { kind: 'object', id: clipObjects[clipId]! }
              : { kind: 'asset', id: mappedAssetId },
          withinTrackOrder: withinTrackOrder++,
        });
      }
    });

    tracks.push({
      id: trackId,
      kind: 'video',
      family,
      name: srcTrack.name || trackId,
      order: srcTrack.order,
      enabled: srcTrack.enabled,
      locked: srcTrack.locked,
      ...(srcTrack.muted === true ? { muted: true } : {}),
      clips,
    });
  });

  if (tracks.length === 0) {
    tracks.push(...empty.timeline.compositions.root!.tracks);
  }

  const markers: MarkerV1[] = doc.markers.map((m, idx) => ({
    id: m.id || `marker-${idx + 1}`,
    timeUs: Math.max(0, Math.round(m.timeUs)),
    label: m.label || `Marker ${idx + 1}`,
    ...(m.color ? { color: m.color } : {}),
    ...(m.kind ? { kind: m.kind } : {}),
  }));

  const timeline: SpikeProject = {
    ...empty.timeline,
    compositions: {
      ...empty.timeline.compositions,
      root: {
        ...empty.timeline.compositions.root!,
        width: doc.width,
        height: doc.height,
        frameRate,
        durationUs,
        tracks,
      },
    },
  };

  const baseVisualRoot = empty.visual.compositions.root!;
  const captionTracks = baseVisualRoot.tracks.filter((t) => t.kind === 'caption');

  const visualWithoutUniversal: JoyProjectV1 = {
    ...empty.visual,
    assets,
    markers,
    visualObjects,
    ...(Object.keys(audioClipMix).length > 0
      ? { audio: { clips: audioClipMix, buses: [], effects: [] } }
      : {}),
    pluginData: {
      ...empty.visual.pluginData,
      ...(Object.keys(clipObjects).length > 0 ? { ['joy.clipObjects']: clipObjects } : {}),
      ...(Object.keys(elementKinds).length > 0
        ? { ['joy.timelineElementKinds']: elementKinds }
        : {}),
    },
    timelineTrackDeck: {
      schemaVersion: 1,
      rows: tracks.map((t) => ({
        compositionId: 'root',
        trackId: t.id,
        family: t.family ?? 'visual',
        name: t.name ?? t.id,
        order: t.order,
        enabled: t.enabled,
        locked: t.locked ?? false,
        ...(t.muted !== undefined ? { muted: t.muted } : {}),
      })),
    },
    compositions: {
      ...empty.visual.compositions,
      root: {
        ...baseVisualRoot,
        width: doc.width,
        height: doc.height,
        frameRate,
        durationUs,
        tracks: [
          ...tracks.map((t): TrackV1 => ({
            id: t.id,
            kind: 'video',
            ...(t.family ? { family: t.family } : {}),
            name: t.name ?? t.id,
            order: t.order ?? 0,
            enabled: t.enabled ?? true,
            locked: t.locked ?? false,
            clips: t.clips,
          })),
          ...captionTracks,
        ],
      },
    },
  };

  const visual: JoyProjectV1 = {
    ...visualWithoutUniversal,
    universalTimeline: {
      schemaVersion: UNIVERSAL_TIMELINE_SCHEMA_VERSION,
      items: universalItems,
    },
  };

  return {
    timeline,
    visual,
    lookInstances: emptyLookInstancesDocument(options.projectId),
    losses,
  };
}
