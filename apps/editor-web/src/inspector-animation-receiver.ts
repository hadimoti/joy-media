import type { JoyProjectV1, VisualObjectV1 } from '@joy-media/project-schema';

export interface AuthoritativeKeyframedProperty {
  readonly bindingKey: string;
  readonly objectId: string;
  readonly propertyId: string;
  readonly label: string;
  readonly authority: 'v2' | 'legacy';
  readonly keyframeCount: number;
  readonly effectInstanceId?: string;
  readonly expressionOwned: boolean;
  readonly spatialPathOwned: boolean;
}

export interface InspectorGraphNavigationRequest {
  readonly objectId: string;
  readonly bindingKey: string;
  readonly propertyId: string;
  readonly effectInstanceId?: string;
  readonly timeCursorUs: number;
  readonly undoOwnerId: string;
}

export type InspectorGraphNavigationResolution =
  | {
      readonly ok: true;
      readonly target: InspectorGraphNavigationRequest;
    }
  | {
      readonly ok: false;
      readonly reason: 'not-animated' | 'object-mismatch' | 'expression-owned';
    };

const HUMAN_PROPERTY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'visual.transform.position': 'Position',
  'visual.transform.scale': 'Scale',
  'visual.transform.rotation': 'Rotation',
  'visual.transform.opacity': 'Opacity',
  'visual.transform.anchor': 'Anchor',
  x: 'Position X',
  y: 'Position Y',
  scaleX: 'Scale X',
  scaleY: 'Scale Y',
  rotation: 'Rotation',
  opacity: 'Opacity',
});

function formatPropertyLabel(propertyId: string, effectInstanceId?: string): string {
  if (Object.hasOwn(HUMAN_PROPERTY_LABELS, propertyId)) {
    return HUMAN_PROPERTY_LABELS[propertyId]!;
  }
  const tail = propertyId.split('.').at(-1) ?? propertyId;
  const base = tail.charAt(0).toUpperCase() + tail.slice(1);
  return effectInstanceId !== undefined ? `${base} (${effectInstanceId})` : base;
}

function countAnimationKeys(entry: unknown): number {
  if (entry === null || typeof entry !== 'object') return 0;
  const rec = entry as Record<string, unknown>;
  if (Array.isArray(rec.keyframes)) return rec.keyframes.length;
  const val = rec.value as Record<string, unknown> | undefined;
  if (val !== undefined && typeof val === 'object' && val !== null) {
    const curve = val.curve as Record<string, unknown> | undefined;
    if (curve !== undefined && Array.isArray(curve.keyframes)) return curve.keyframes.length;
    if (Array.isArray(val.keyframes)) return val.keyframes.length;
  }
  return 0;
}

/**
 * Collects real keyframed properties owned by `object` from V2 `project.propertyAnimations`
 * (including distinct effect instances) and fallback legacy `object.animations` (`4B-08`).
 * Never invents empty legacy-only entries.
 */
export function collectAuthoritativeKeyframedProperties(
  object: VisualObjectV1,
  project: Pick<JoyProjectV1, 'propertyAnimations'> | undefined,
): readonly AuthoritativeKeyframedProperty[] {
  const results: AuthoritativeKeyframedProperty[] = [];
  const seenProperties = new Set<string>();
  const expressions =
    (object as { readonly expressions?: Readonly<Record<string, unknown>> }).expressions ?? {};
  const hasSpatialPath =
    (object as { readonly motionPath?: unknown }).motionPath !== undefined &&
    (object as { readonly motionPath?: unknown }).motionPath !== null;

  const v2Map = project?.propertyAnimations ?? {};
  for (const [bindingKey, anim] of Object.entries(v2Map)) {
    if (anim === undefined || anim === null || typeof anim !== 'object') continue;
    const record = anim as {
      readonly target?: {
        readonly objectId?: string;
        readonly propertyId?: string;
        readonly effectInstanceId?: string;
      };
    };
    const objId = record.target?.objectId;
    if (objId !== object.id) continue;
    const keyCount = countAnimationKeys(anim);
    if (keyCount <= 0) continue;
    const propertyId = record.target?.propertyId ?? bindingKey;
    const effectInstanceId = record.target?.effectInstanceId;
    seenProperties.add(propertyId);
    results.push(
      Object.freeze({
        bindingKey,
        objectId: object.id,
        propertyId,
        label: formatPropertyLabel(propertyId, effectInstanceId),
        authority: 'v2',
        keyframeCount: keyCount,
        ...(effectInstanceId === undefined ? {} : { effectInstanceId }),
        expressionOwned: Object.hasOwn(expressions, propertyId),
        spatialPathOwned: hasSpatialPath && propertyId.includes('position'),
      }),
    );
  }

  const legacyAnims =
    (object as { readonly animations?: Readonly<Record<string, unknown>> }).animations ?? {};
  for (const [channel, anim] of Object.entries(legacyAnims)) {
    if (seenProperties.has(channel) || seenProperties.has(`visual.transform.${channel}`)) continue;
    const keyCount = countAnimationKeys(anim);
    if (keyCount <= 0) continue;
    results.push(
      Object.freeze({
        bindingKey: `${object.id}:${channel}`,
        objectId: object.id,
        propertyId: channel,
        label: formatPropertyLabel(channel),
        authority: 'legacy',
        keyframeCount: keyCount,
        expressionOwned: Object.hasOwn(expressions, channel),
        spatialPathOwned: hasSpatialPath && (channel === 'x' || channel === 'y'),
      }),
    );
  }

  return Object.freeze(results);
}

/**
 * Validates and resolves a Graph Editor navigation request from the Inspector Animation accordion (`4B-08`).
 * Retains exact property, effect instance, time cursor, and Undo owner; never opens an empty legacy property.
 */
export function resolveInspectorGraphNavigation(
  entry: AuthoritativeKeyframedProperty | undefined,
  context: {
    readonly selectedObjectId: string;
    readonly timeCursorUs: number;
    readonly undoOwnerId: string;
  },
): InspectorGraphNavigationResolution {
  if (entry === undefined || entry.keyframeCount <= 0) {
    return { ok: false, reason: 'not-animated' };
  }
  if (entry.objectId !== context.selectedObjectId) {
    return { ok: false, reason: 'object-mismatch' };
  }
  if (entry.expressionOwned) {
    return { ok: false, reason: 'expression-owned' };
  }
  return {
    ok: true,
    target: Object.freeze({
      objectId: entry.objectId,
      bindingKey: entry.bindingKey,
      propertyId: entry.propertyId,
      ...(entry.effectInstanceId === undefined ? {} : { effectInstanceId: entry.effectInstanceId }),
      timeCursorUs: context.timeCursorUs,
      undoOwnerId: context.undoOwnerId,
    }),
  };
}
