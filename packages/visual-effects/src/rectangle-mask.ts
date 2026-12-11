/** Normalized local box parameters shared by the CPU and browser renderers. */
export function rectangleMaskGeometry(
  params: Readonly<Record<string, number>>,
  width: number,
  height: number,
) {
  const value = (key: string, fallback: number, min: number, max: number) => {
    const candidate = params[key];
    return Math.min(
      max,
      Math.max(min, candidate !== undefined && Number.isFinite(candidate) ? candidate : fallback),
    );
  };
  const centerX = value('x', 0.5, 0, 1) * width;
  const centerY = value('y', 0.5, 0, 1) * height;
  const halfWidth = (value('width', 0.5, 0, 1) * width) / 2;
  const halfHeight = (value('height', 0.5, 0, 1) * height) / 2;
  return {
    centerX,
    centerY,
    halfWidth,
    halfHeight,
    feather: value('feather', 0.05, 0, 0.5) * Math.min(width, height),
  };
}

export function rectangleMaskAlpha(
  geometry: ReturnType<typeof rectangleMaskGeometry>,
  x: number,
  y: number,
): number {
  const distance = Math.min(
    geometry.halfWidth - Math.abs(x - geometry.centerX),
    geometry.halfHeight - Math.abs(y - geometry.centerY),
  );
  if (distance <= 0) return 0;
  if (geometry.feather <= 0) return 1;
  const t = Math.min(1, distance / geometry.feather);
  return t * t * (3 - 2 * t);
}
