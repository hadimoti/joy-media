/** The unity post-mix input; the caller owns any injected downstream node and its output. */
export function createPreviewMixBus(
  context: AudioContext,
  output: AudioNode = context.destination,
): GainNode {
  const input = context.createGain();
  input.connect(output);
  return input;
}

/** Route every source through the shared mix. */
export function connectPreviewMixSource(source: AudioNode, input: AudioNode): void {
  source.connect(input);
}

/** The meter reads the final output without adding a second route to the speakers. */
export function createPreviewMeteredOutput(
  context: AudioContext,
  analyser: AnalyserNode,
): GainNode {
  const output = context.createGain();
  output.connect(context.destination);
  output.connect(analyser);
  return output;
}
