/** Resolve optional media used only while playback is active. */
export function resolveOptionalPlaybackSource<Source>(
  playbackRequested: boolean,
  assetId: string | undefined,
  resolve: (assetId: string) => Promise<Source>,
): Promise<Source | undefined> {
  if (!playbackRequested || assetId === undefined) return Promise.resolve(undefined);
  return resolve(assetId);
}
