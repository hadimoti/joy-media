export function effectiveTrackSolo(sources: {
  readonly deck?: { readonly solo?: boolean } | undefined;
  readonly creative?: { readonly solo?: boolean } | undefined;
  readonly classic?: { readonly solo?: boolean } | undefined;
}): boolean {
  return sources.deck?.solo ?? sources.creative?.solo ?? sources.classic?.solo ?? false;
}
