export function missingProjectFonts(
  families: readonly string[],
  declared: ReadonlySet<string>,
  loaded: (family: string) => boolean,
): string[] {
  return [
    ...new Set(
      families.filter(
        (family) =>
          family.startsWith('joy-project-') && (!declared.has(family) || !loaded(family)),
      ),
    ),
  ];
}
