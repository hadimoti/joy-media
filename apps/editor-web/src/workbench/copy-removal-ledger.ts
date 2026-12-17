/**
 * 7A-11 — Named copy-removal ledger and bidi/technical-token isolation contract.
 *
 * Retires permanent developer/schema explainers and repeated coaching prose while
 * strictly preserving actionable copy (failures, recovery, permission/cost scope,
 * destructive warnings, one-line empty states, accessible names, and lock feedback).
 */

export type ActionableCopyClass =
  | 'error'
  | 'recovery'
  | 'permission-scope'
  | 'cost-scope'
  | 'destructive-warning'
  | 'one-line-empty-state'
  | 'accessible-name'
  | 'lock-validation';

export interface RetiredExplainerEntry {
  readonly id: string;
  readonly surface: string;
  readonly retiredPattern: RegExp;
  readonly reason: string;
  readonly preservedActionableClass: ActionableCopyClass;
}

export const COPY_REMOVAL_LEDGER: readonly RetiredExplainerEntry[] = Object.freeze([
  Object.freeze({
    id: 'scene3d-schema-prose',
    surface: 'Scene3DPanel',
    retiredPattern: /\bSceneDocumentV1\b|\bschema version\b|\bJSON document graph\b/iu,
    reason: 'Permanent internal schema explainer removed from 3D panel chrome.',
    preservedActionableClass: 'error',
  }),
  Object.freeze({
    id: 'canvas-format-codec-prose',
    surface: 'CanvasFormatMenu',
    retiredPattern: /\bH\.264\b.*\bexport delivery\b|\bbitrate\b.*\bcanvas format\b/iu,
    reason: 'Export delivery codec coaching retired from Canvas Format popover.',
    preservedActionableClass: 'lock-validation',
  }),
  Object.freeze({
    id: 'timeline-empty-strip-coaching',
    surface: 'TimelinePanel',
    retiredPattern: /\bNo animated properties\b|\bDrop media here to begin editing your timeline\b/iu,
    reason: 'Repeated empty-strip coaching retired in Owner UI Review 0af4b1cb.',
    preservedActionableClass: 'one-line-empty-state',
  }),
  Object.freeze({
    id: 'studio-authoring-coaching',
    surface: 'EnhanceHub',
    retiredPattern: /\bOpen Motion Studio\b|\bOpen Effect Studio\b|\bCreate new motion\b|\bMy Motions\b/iu,
    reason: 'Retired Studio authoring links and onboarding copy removed in 2A-03.',
    preservedActionableClass: 'recovery',
  }),
  Object.freeze({
    id: 'settings-raw-permission-slugs',
    surface: 'UnifiedSettingsDialog',
    retiredPattern: /\b(?:read-only-inspection|workspace-write-guarded|external-network-gated)\b/u,
    reason: 'Internal kebab-case permission slugs replaced with concise human labels.',
    preservedActionableClass: 'permission-scope',
  }),
  Object.freeze({
    id: 'joycode-speaker-header-coaching',
    surface: 'AgentPanel',
    retiredPattern: /\bAssistant is ready to help you edit\b|\bType a prompt below to get started\b/iu,
    reason: 'Permanent onboarding explainer retired from Joy Code transcript chrome.',
    preservedActionableClass: 'cost-scope',
  }),
]);

export const PRESERVED_ACTIONABLE_COPY_CLASSES: readonly ActionableCopyClass[] = Object.freeze([
  'error',
  'recovery',
  'permission-scope',
  'cost-scope',
  'destructive-warning',
  'one-line-empty-state',
  'accessible-name',
  'lock-validation',
]);

export interface SurfaceCopySample {
  readonly surface: string;
  readonly text: string;
  readonly actionableClass?: ActionableCopyClass;
  readonly accessibleName?: string;
}

export interface CopyAuditResult {
  readonly passed: boolean;
  readonly retiredMatches: readonly {
    readonly entryId: string;
    readonly surface: string;
    readonly excerpt: string;
  }[];
  readonly missingActionableClasses: readonly ActionableCopyClass[];
  readonly missingAccessibleNames: readonly string[];
}

/**
 * Verifies a set of rendered surface copy samples contains zero retired developer/schema
 * explainers while retaining required actionable classes and accessible names.
 */
export function auditSurfaceCopy(
  samples: readonly SurfaceCopySample[],
  requiredActionableClasses: readonly ActionableCopyClass[] = [],
): CopyAuditResult {
  const retiredMatches: Array<{ entryId: string; surface: string; excerpt: string }> = [];
  const observedClasses = new Set<ActionableCopyClass>();
  const missingAccessibleNames: string[] = [];

  for (const sample of samples) {
    if (sample.actionableClass) {
      observedClasses.add(sample.actionableClass);
    }
    if (
      sample.accessibleName !== undefined &&
      sample.accessibleName.trim().length === 0
    ) {
      missingAccessibleNames.push(sample.surface);
    }
    for (const entry of COPY_REMOVAL_LEDGER) {
      const match = entry.retiredPattern.exec(sample.text);
      if (match) {
        retiredMatches.push({
          entryId: entry.id,
          surface: sample.surface,
          excerpt: match[0],
        });
      }
    }
  }

  const missingActionableClasses = requiredActionableClasses.filter(
    (cls) => !observedClasses.has(cls),
  );

  return Object.freeze({
    passed:
      retiredMatches.length === 0 &&
      missingActionableClasses.length === 0 &&
      missingAccessibleNames.length === 0,
    retiredMatches: Object.freeze(retiredMatches),
    missingActionableClasses: Object.freeze(missingActionableClasses),
    missingAccessibleNames: Object.freeze(missingAccessibleNames),
  });
}

export type TechnicalTokenKind = 'timecode' | 'filename' | 'unit' | 'dimensions';

export interface IsolatedTokenAttributes {
  readonly dir: 'ltr';
  readonly unicodeBidi: 'isolate';
  readonly dataTokenKind: TechnicalTokenKind;
}

/**
 * Returns HTML/CSS bidi-isolation attributes for technical tokens (timecodes, filenames,
 * units, dimensions) so they stay readable in Persian/Arabic RTL contexts without forcing
 * layout direction onto surrounding user-authored content.
 */
export function getIsolatedTokenAttributes(kind: TechnicalTokenKind): IsolatedTokenAttributes {
  return Object.freeze({
    dir: 'ltr',
    unicodeBidi: 'isolate',
    dataTokenKind: kind,
  });
}

const PERSIAN_OR_ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/u;
const LATIN_RE = /[A-Za-z]/u;

/**
 * Resolves effective content direction: explicit user-authored direction ALWAYS wins;
 * otherwise returns `'auto'` for unstructured user text so browsers preserve natural bidi.
 */
export function resolveUserContentDirection(options: {
  readonly authoredDirection?: 'ltr' | 'rtl' | 'auto';
  readonly text?: string;
}): 'ltr' | 'rtl' | 'auto' {
  if (options.authoredDirection === 'ltr' || options.authoredDirection === 'rtl') {
    return options.authoredDirection;
  }
  return 'auto';
}

export function detectDominantScript(text: string): 'rtl' | 'ltr' | 'neutral' {
  const hasRtl = PERSIAN_OR_ARABIC_RE.test(text);
  const hasLtr = LATIN_RE.test(text);
  if (hasRtl && !hasLtr) return 'rtl';
  if (hasLtr && !hasRtl) return 'ltr';
  if (hasRtl) {
    const firstRtl = text.search(PERSIAN_OR_ARABIC_RE);
    const firstLtr = text.search(LATIN_RE);
    return firstRtl < firstLtr ? 'rtl' : 'ltr';
  }
  return 'neutral';
}
