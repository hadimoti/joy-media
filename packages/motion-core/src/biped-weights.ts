import { MAX_VERTEX_INFLUENCES } from '@joy-media/project-schema';
import type { BipedRigV1 } from '@joy-media/project-schema';

type Influences = BipedRigV1['weights'][number];

/** Replace one vertex's influences with normalized positive relative weights. */
export function setBipedVertexWeights(
  rig: BipedRigV1,
  vertexIndex: number,
  influences: Influences,
): BipedRigV1 {
  if (!Number.isInteger(vertexIndex) || vertexIndex < 0 || vertexIndex >= rig.weights.length) {
    throw new RangeError('Invalid vertex index');
  }
  if (influences.length === 0 || influences.length > MAX_VERTEX_INFLUENCES) {
    throw new RangeError('Invalid influence count');
  }
  const joints = new Set(rig.joints.map((joint) => joint.id));
  const seen = new Set<string>();
  for (const influence of influences) {
    if (
      !joints.has(influence.jointId) ||
      seen.has(influence.jointId) ||
      !Number.isFinite(influence.weight) ||
      influence.weight <= 0
    ) {
      throw new RangeError('Invalid joint influence');
    }
    seen.add(influence.jointId);
  }
  // Scale first so large finite relative weights cannot overflow their sum.
  const max = Math.max(...influences.map((influence) => influence.weight));
  const scaled = influences.map((influence) => influence.weight / max);
  const total = scaled.reduce((sum, weight) => sum + weight, 0);
  const normalized = influences.map((influence, index) => ({
    ...influence,
    weight: scaled[index]! / total,
  }));
  if (normalized.some((influence) => influence.weight === 0)) {
    throw new RangeError('Weight is too small to normalize');
  }
  const weights = rig.weights.slice();
  weights[vertexIndex] = normalized;
  return { ...rig, weights };
}

/**
 * Update one joint's influence weight on a vertex while proportionally rebalancing
 * the remaining joint influences so total weight remains strictly normalized (`1.0`).
 */
export function rebalanceJointWeights(
  rig: BipedRigV1,
  vertexIndex: number,
  jointId: string,
  newWeight: number,
): BipedRigV1 {
  if (!Number.isInteger(vertexIndex) || vertexIndex < 0 || vertexIndex >= rig.weights.length) {
    throw new RangeError('Invalid vertex index');
  }
  if (!rig.joints.some((j) => j.id === jointId)) {
    throw new RangeError(`Unknown joint "${jointId}"`);
  }
  if (!Number.isFinite(newWeight) || newWeight <= 0 || newWeight > 1) {
    throw new RangeError('Target weight must be finite in (0, 1]');
  }
  const current = rig.weights[vertexIndex]!;
  const others = current.filter((inf) => inf.jointId !== jointId);
  if (newWeight >= 1 - 1e-12 || others.length === 0) {
    return setBipedVertexWeights(rig, vertexIndex, [{ jointId, weight: 1 }]);
  }
  const keptOthers =
    others.length >= MAX_VERTEX_INFLUENCES
      ? others
          .slice()
          .sort((a, b) => b.weight - a.weight)
          .slice(0, MAX_VERTEX_INFLUENCES - 1)
      : others;
  const otherSum = keptOthers.reduce((acc, item) => acc + item.weight, 0);
  const remaining = 1 - newWeight;
  const nextInfluences = [
    { jointId, weight: newWeight },
    ...keptOthers.map((item) => ({
      jointId: item.jointId,
      weight: otherSum > 0 ? (item.weight / otherSum) * remaining : remaining / keptOthers.length,
    })),
  ];
  return setBipedVertexWeights(rig, vertexIndex, nextInfluences);
}
