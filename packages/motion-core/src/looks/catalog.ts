import { LOOK_OPERATION_KINDS, type LookDefinition, type LookOperationKind } from './types.js';
import { validateLookDefinition } from './validate.js';
export interface LookCatalogEntry {
  readonly definition: LookDefinition;
  readonly available: boolean;
  readonly missingOperationKinds: readonly LookOperationKind[];
  readonly missingFonts: readonly string[];
  readonly definitionDiagnostics: readonly string[];
}

export interface LookCatalogContext {
  /** Operation kinds this runtime advertises (defaults to the full canonical set). */
  readonly availableOperationKinds?: readonly string[];
  /** Bundled font families available to the editor. */
  readonly availableFonts: readonly string[];
}

const CANONICAL_KINDS = new Set<string>(LOOK_OPERATION_KINDS);

/** Read-only: the honest availability matrix for a set of Look definitions. */
export function catalog(
  definitions: readonly LookDefinition[],
  context: LookCatalogContext,
): readonly LookCatalogEntry[] {
  const availableKinds = new Set<string>(context.availableOperationKinds ?? LOOK_OPERATION_KINDS);
  const availableFonts = new Set(context.availableFonts);

  return definitions.map((definition) => {
    const definitionDiagnostics = validateLookDefinition(definition).map(
      (d) => `${d.path}: ${d.message}`,
    );
    const missingOperationKinds = definition.requiredOperationKinds.filter(
      (kind) => !CANONICAL_KINDS.has(kind) || !availableKinds.has(kind),
    ) as readonly LookOperationKind[];
    const missingFonts = definition.requiredFonts.filter((font) => !availableFonts.has(font));
    return {
      definition,
      available:
        definitionDiagnostics.length === 0 &&
        missingOperationKinds.length === 0 &&
        missingFonts.length === 0,
      missingOperationKinds,
      missingFonts,
      definitionDiagnostics,
    };
  });
}
