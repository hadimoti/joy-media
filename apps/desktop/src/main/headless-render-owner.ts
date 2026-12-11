/** A caller's expected revision is a constraint, not evidence of ownership. */
export function assertHeadlessRenderOwner(
  projectId: string,
  revision: string,
  current: { readonly projectId: string; readonly revision: string } | undefined,
): void {
  if (current === undefined || current.projectId !== projectId || current.revision !== revision)
    throw new Error('The saved project revision changed during encoding.');
}
