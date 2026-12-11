/** Straight RGBA keying contract shared by the software paths and Pixi shader. */
export function chromaKeyParams(params: Readonly<Record<string, number>>) {
  const unit = (value: number | undefined, fallback: number) =>
    Math.max(0, Math.min(1, Number.isFinite(value) ? value! : fallback));
  return {
    blue: params.screen === 1,
    similarity: unit(params.similarity, 0.1),
    blend: unit(params.blend, 0.1),
    spill: unit(params.spill, 0),
  };
}

export function chromaKeyColor(
  r: number,
  g: number,
  b: number,
  a: number,
  params: ReturnType<typeof chromaKeyParams>,
): readonly [number, number, number, number] {
  const distance =
    Math.hypot(r, g - (params.blue ? 0 : 255), b - (params.blue ? 255 : 0)) / (255 * Math.sqrt(3));
  const matte =
    params.blend === 0
      ? Number(distance > params.similarity)
      : Math.max(0, Math.min(1, (distance - params.similarity) / params.blend));
  if (params.blue) b -= params.spill * Math.max(b - Math.max(r, g), 0);
  else g -= params.spill * Math.max(g - Math.max(r, b), 0);
  return [r, g, b, a * matte];
}
